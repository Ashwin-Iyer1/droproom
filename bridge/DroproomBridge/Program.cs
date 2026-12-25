using System.Buffers.Binary;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

namespace DroproomBridge;

public static class Program
{
#if WINDOWS
    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    private static readonly IntPtr PerMonitorAwareV2 = new(-4);
#endif

    public static async Task<int> Main(string[] args)
    {
#if WINDOWS
        // window rectangles must be real pixels, not scaled ones
        SetProcessDpiAwarenessContext(PerMonitorAwareV2);
#endif

        int? parentPid = null;
        double? probeSec = null;
        bool selftest = false;
        string? recordedWindow = null;
        string? recordPath = null;
        string? replayPath = null;

        for (int i = 0; i < args.Length; i++)
        {
            switch (args[i])
            {
                case "--selftest":
                    selftest = true;
                    if (i + 1 < args.Length && !args[i + 1].StartsWith('-')) recordedWindow = args[++i];
                    break;
                case "--parent":
                    if (i + 1 >= args.Length || !int.TryParse(args[++i], out int pid))
                    {
                        Console.Error.WriteLine("Usage: --parent <pid>");
                        return 2;
                    }
                    parentPid = pid;
                    break;
                case "--probe":
                    if (i + 1 < args.Length && double.TryParse(args[i + 1], System.Globalization.CultureInfo.InvariantCulture, out double sec))
                    {
                        probeSec = Math.Clamp(sec, 0.5, 300.0);
                        i++;
                    }
                    else
                    {
                        probeSec = 5.0;
                    }
                    break;
                case "--record":
                    if (i + 1 >= args.Length) { Console.Error.WriteLine("Usage: --record <file>"); return 2; }
                    recordPath = args[++i];
                    break;
                case "--replay":
                    if (i + 1 >= args.Length) { Console.Error.WriteLine("Usage: --replay <file>"); return 2; }
                    replayPath = args[++i];
                    break;
                default:
                    Console.Error.WriteLine($"Unknown argument: {args[i]}");
                    return 2;
            }
        }

        if (selftest) return RunSelfTests(recordedWindow);
        if (probeSec is not null) return await RunProbeAsync(probeSec.Value);
        if (replayPath is not null) return await RunReplayServerAsync(replayPath, parentPid);

        return await RunLiveServerAsync(parentPid, recordPath);
    }

    // ───────────── Live Bridge Server ─────────────

    private static async Task<int> RunLiveServerAsync(int? parentPid, string? recordPath)
    {
        using var cts = new CancellationTokenSource();
        SetupShutdownWatchdogs(cts, parentPid);

        await using var server = new BridgeServer();
        using var recorder = recordPath is not null ? new SessionRecorder(recordPath) : null;
        server.AttachRecorder(recorder);

        object stateGate = new();
        TrackMsg?[] lastTracks = [null, null];
        string? lastStatusJson = null;

        AnlzIndex? library = null;
        RekordboxReader? rbReader = null;
        AudioCapture? audio = null;
        MidiPort? midi = null;

        void BroadcastStatus()
        {
            if (rbReader is null || audio is null || midi is null || library is null) return;
            var msg = new StatusMsg(
                "status",
                Clock.NowMs(),
                rbReader.CurrentStatus,
                audio.CurrentStatus,
                midi.CurrentStatus,
                library.CurrentStatus);
            string json = Protocol.Serialize(msg);
            lock (stateGate)
            {
                // Avoid duplicate broadcasts if two subsystems fired concurrently with identical state.
                if (lastStatusJson == json) return;
                lastStatusJson = json;
            }
            server.BroadcastText(json);
        }

        int[] lookupNumber = [0, 0];
        void LookUpAndBroadcastTrack(int deck, string title, string artist, double durationSec, double bpm, double tempo)
        {
            int number;
            lock (stateGate) number = ++lookupNumber[deck];
            Task.Run(async () =>
            {
                try
                {
                    var track = library!.Lookup(deck, title, artist, durationSec, bpm, tempo);
                    lock (stateGate)
                    {
                        if (lookupNumber[deck] != number) return; // another track was loaded in the meantime
                        lastTracks[deck] = track;
                        server.BroadcastText(Protocol.Serialize(track));
                    }
                    if (track.Confidence > 0.0 || title.Length == 0) return;

                    // rekordbox may still be analysing it: look at the library again now and a little later
                    foreach (int seconds in (int[])[0, 15, 45])
                    {
                        await Task.Delay(TimeSpan.FromSeconds(seconds), cts.Token);
                        lock (stateGate) if (lookupNumber[deck] != number) return;
                        library.Refresh();
                    }
                }
                catch (OperationCanceledException) { }
                catch (Exception ex)
                {
                    Console.Error.WriteLine($"[library] lookup failed for deck {deck}: {ex.Message}");
                }
            });
        }

        library = new AnlzIndex(libStatus =>
        {
            BroadcastStatus();
            if (libStatus.State == "ready") rbReader?.LookupAgain();
        });

        rbReader = new RekordboxReader(
            onRbDelta: rb => server.BroadcastText(Protocol.Serialize(rb)),
            onStatus: _ => BroadcastStatus(),
            onWindow: win => server.BroadcastText(Protocol.Serialize(win)),
            onDeckTrackChanged: LookUpAndBroadcastTrack);

        audio = new AudioCapture(
            onFrame: pkt => server.BroadcastAudio(pkt),
            onStatus: _ => BroadcastStatus());

        midi = new MidiPort(
            onMidiIn: m => server.BroadcastText(Protocol.Serialize(m)),
            onStatus: _ => BroadcastStatus());

        void SendClientSnapshot(BridgeServer.ClientSession client)
        {
            client.EnqueueStateText(Protocol.Serialize(new HelloMsg("hello", Protocol.Version, GetOsString(), Clock.NowMs())));
            var status = new StatusMsg("status", Clock.NowMs(), rbReader.CurrentStatus, audio.CurrentStatus, midi.CurrentStatus, library.CurrentStatus);
            client.EnqueueStateText(Protocol.Serialize(status));
            client.EnqueueStateText(Protocol.Serialize(rbReader.GetFullSnapshot()));
            var win = rbReader.CurrentWindow;
            if (win is not null) client.EnqueueStateText(Protocol.Serialize(win));
            lock (stateGate)
            {
                for (int d = 0; d < 2; d++)
                {
                    if (lastTracks[d] is not null)
                        client.EnqueueStateText(Protocol.Serialize(lastTracks[d]!));
                }
            }
        }

        server.OnClientConnected = SendClientSnapshot;
        server.OnClientRefresh = client =>
        {
            audio.RefreshDevices();
            SendClientSnapshot(client);
        };
        server.OnAudioSource = (src, devId, procName) => audio.SetSource(src, devId, procName);
        server.OnMidiOut = data => midi.SendMidiOut(data);
        server.OnMidiEnable = enabled => midi.SetEnabled(enabled);

        server.Start();
        library.Start();
        rbReader.Start();
        audio.Start();
        midi.Start();

        // Print exactly one ready JSON line on stdout; everything else goes to stderr.
        Console.Out.WriteLine(Protocol.Serialize(new BridgeReady(true, Protocol.Version, server.Port, server.Token)));
        Console.Out.Flush();

        try
        {
            await Task.Delay(Timeout.Infinite, cts.Token);
        }
        catch (OperationCanceledException) { }

        midi.Dispose();
        audio.Dispose();
        rbReader.Dispose();
        library.Dispose();
        return 0;
    }

    // ───────────── Session Replay Server ─────────────

    private static async Task<int> RunReplayServerAsync(string replayPath, int? parentPid)
    {
        List<SessionReplayer.RecordedItem> items;
        try
        {
            items = SessionReplayer.Load(replayPath);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[replay] failed to load '{replayPath}': {ex.Message}");
            return 1;
        }

        if (items.Count == 0)
        {
            Console.Error.WriteLine($"[replay] file '{replayPath}' has no records.");
            return 1;
        }

        using var cts = new CancellationTokenSource();
        SetupShutdownWatchdogs(cts, parentPid);

        await using var server = new BridgeServer();
        object snapGate = new();
        string? latestStatus = null;
        string? latestWindow = null;
        string?[] latestTracks = [null, null];
        RbDeckDelta[] latestDecks = [new(), new()];
        RbMixerDelta latestMixer = new();

        void SendReplaySnapshot(BridgeServer.ClientSession client)
        {
            double now = Clock.NowMs();
            client.EnqueueStateText(Protocol.Serialize(new HelloMsg("hello", Protocol.Version, GetOsString(), now)));
            lock (snapGate)
            {
                if (latestStatus is not null) client.EnqueueStateText(latestStatus);
                var rb = new RbMsg
                {
                    Type = "rb",
                    Time = now,
                    Full = true,
                    Decks = [latestDecks[0].Clone(), latestDecks[1].Clone()],
                    Mixer = latestMixer.IsEmpty ? null : latestMixer.Clone()
                };
                client.EnqueueStateText(Protocol.Serialize(rb));
                if (latestWindow is not null) client.EnqueueStateText(latestWindow);
                for (int d = 0; d < 2; d++)
                {
                    if (latestTracks[d] is not null) client.EnqueueStateText(latestTracks[d]!);
                }
            }
        }

        server.OnClientConnected = SendReplaySnapshot;
        server.OnClientRefresh = SendReplaySnapshot;
        server.Start();

        Console.Out.WriteLine(Protocol.Serialize(new BridgeReady(true, Protocol.Version, server.Port, server.Token)));
        Console.Out.Flush();

        // Wait for first client before starting the timeline so the client receives the beginning cleanly.
        try
        {
            await server.FirstClientConnected.WaitAsync(cts.Token);
        }
        catch (OperationCanceledException) { return 0; }

        uint seq = 0;
        bool loopBoundary = true;
        while (!cts.IsCancellationRequested)
        {
            double baseOffset = items[0].OffsetMs;
            double loopStartWall = Clock.NowMs();

            for (int i = 0; i < items.Count && !cts.IsCancellationRequested; i++)
            {
                var item = items[i];
                double targetWall = loopStartWall + Math.Max(0.0, item.OffsetMs - baseOffset);
                double waitMs = targetWall - Clock.NowMs();
                if (waitMs > 1.0)
                {
                    try { await Task.Delay(TimeSpan.FromMilliseconds(waitMs), cts.Token); }
                    catch (OperationCanceledException) { break; }
                }

                double now = Clock.NowMs();
                if (item.Kind == SessionRecorder.RecordAudio)
                {
                    byte[] pkt = SessionReplayer.RebaseAudioPacket(item.Payload, seq++, now, forceDiscontinuity: loopBoundary);
                    loopBoundary = false;
                    server.BroadcastAudio(pkt, record: false);
                }
                else if (item.Kind == SessionRecorder.RecordJson)
                {
                    string rebased = SessionReplayer.RebaseJsonTime(item.Payload, now);
                    UpdateReplayCache(rebased, snapGate, ref latestStatus, ref latestWindow, latestTracks, latestDecks, latestMixer);
                    server.BroadcastText(rebased, record: false);
                }
            }

            loopBoundary = true;
        }

        return 0;
    }

    private static void UpdateReplayCache(
        string json,
        object gate,
        ref string? latestStatus,
        ref string? latestWindow,
        string?[] latestTracks,
        RbDeckDelta[] latestDecks,
        RbMixerDelta latestMixer)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            if (!doc.RootElement.TryGetProperty("type", out var tp)) return;
            string? type = tp.GetString();
            lock (gate)
            {
                if (type == "status") latestStatus = json;
                else if (type == "window") latestWindow = json;
                else if (type == "track" && doc.RootElement.TryGetProperty("deck", out var dp) && dp.TryGetInt32(out int d) && d is 0 or 1)
                    latestTracks[d] = json;
                else if (type == "rb")
                {
                    var parsed = Protocol.Deserialize<RbMsg>(json);
                    if (parsed is not null)
                    {
                        if (parsed.Decks is { Length: >= 2 })
                        {
                            latestDecks[0].MergeFrom(parsed.Decks[0]);
                            latestDecks[1].MergeFrom(parsed.Decks[1]);
                        }
                        if (parsed.Mixer is not null) latestMixer.MergeFrom(parsed.Mixer);
                    }
                }
            }
        }
        catch { }
    }

    // ───────────── Probe Mode (--probe <seconds>) ─────────────

    private static async Task<int> RunProbeAsync(double seconds)
    {
        long rbEvents = 0;
        long audioPackets = 0;
        long audioFramesTotal = 0;
        long audioDisconts = 0;
        long audioSilent = 0;
        float maxPeak = 0;
        TrackMsg?[] foundTracks = [null, null];

        ReadStats.Enabled = true;
        var sw = Stopwatch.StartNew();
        static double CpuMs(string name) { double sum = 0; foreach (var p in Process.GetProcessesByName(name)) using (p) try { sum += p.TotalProcessorTime.TotalMilliseconds; } catch { } return sum; }
        double rbCpu = CpuMs("rekordbox"), ownCpu = Process.GetCurrentProcess().TotalProcessorTime.TotalMilliseconds;

        using var library = new AnlzIndex(_ => { });
        using var rbReader = new RekordboxReader(
            onRbDelta: _ => Interlocked.Increment(ref rbEvents),
            onStatus: _ => { },
            onWindow: _ => { },
            onDeckTrackChanged: (deck, title, artist, dur, bpm, tempo) =>
            {
                Task.Run(() =>
                {
                    library.WaitReady(TimeSpan.FromSeconds(5));
                    foundTracks[deck] = library.Lookup(deck, title, artist, dur, bpm, tempo);
                });
            });

        using var audio = new AudioCapture(
            onFrame: pkt =>
            {
                Interlocked.Increment(ref audioPackets);
                if (Protocol.TryDecodeAudioHeader(pkt, out var hdr))
                {
                    Interlocked.Add(ref audioFramesTotal, hdr.FrameCount);
                    if (hdr.Discontinuity) Interlocked.Increment(ref audioDisconts);
                    if (hdr.Silent) Interlocked.Increment(ref audioSilent);
                    else
                    {
                        var floats = MemoryMarshal.Cast<byte, float>(pkt.AsSpan(Protocol.AudioHeaderBytes));
                        for (int i = 0; i < floats.Length; i++)
                        {
                            float a = MathF.Abs(floats[i]);
                            if (a > maxPeak) maxPeak = a;
                        }
                    }
                }
            },
            onStatus: _ => { });

        using var midi = new MidiPort(_ => { }, _ => { });

        library.Start();
        rbReader.Start();
        audio.Start();
        midi.Start();

        await Task.Delay(TimeSpan.FromSeconds(seconds));
        sw.Stop();
        rbCpu = (CpuMs("rekordbox") - rbCpu) / sw.ElapsedMilliseconds * 100;
        ownCpu = (Process.GetCurrentProcess().TotalProcessorTime.TotalMilliseconds - ownCpu) / sw.ElapsedMilliseconds * 100;

        var rbSt = rbReader.CurrentStatus;
        var auSt = audio.CurrentStatus;
        var miSt = midi.CurrentStatus;
        var libSt = library.CurrentStatus;
        var snap = rbReader.GetFullSnapshot();
        var win = rbReader.CurrentWindow;

        // Also perform a final lookup if tracks weren't resolved yet.
        library.WaitReady(TimeSpan.FromSeconds(3));
        for (int d = 0; d < 2; d++)
        {
            if (foundTracks[d] is null && snap.Decks[d].Loaded == true && !string.IsNullOrEmpty(snap.Decks[d].Title))
            {
                double dur = (snap.Decks[d].Elapsed ?? 0) + (snap.Decks[d].Remaining ?? 0);
                double bpm = snap.Decks[d].TrackBpm ?? snap.Decks[d].Bpm ?? 0;
                foundTracks[d] = library.Lookup(d, snap.Decks[d].Title!, snap.Decks[d].Artist ?? "", dur, bpm);
            }
        }

        double effRate = sw.Elapsed.TotalSeconds > 0 ? audioFramesTotal / sw.Elapsed.TotalSeconds : 0;
        Console.WriteLine($"=== DroproomBridge Probe ({sw.Elapsed.TotalSeconds:F2}s) ===");
        Console.WriteLine($"rekordbox : running={rbSt.Running} ver={rbSt.Version ?? "null"} pid={rbSt.Pid?.ToString() ?? "null"} readable={rbSt.Readable} mixerVisible={rbSt.MixerVisible} pcMasterOut={rbSt.PcMasterOut} layout={rbSt.Layout ?? "null"} mode={rbSt.Mode ?? "null"} problem={rbSt.Problem ?? "none"}{(rbSt.Allowed is bool may ? $" allowed={may}" : "")}");
        if (win is not null)
            Console.WriteLine($"window    : hwnd=0x{win.Hwnd:X} rect=({win.X},{win.Y} {win.W}x{win.H}) minimized={win.Minimized}");
        Console.WriteLine($"rb updates: {rbEvents} deltas | crossfader={snap.Mixer?.Crossfader} fxDepth={snap.Mixer?.FxDepth} fxName={snap.Mixer?.FxName} cfxName={snap.Mixer?.CfxName}");
        for (int d = 0; d < 2; d++)
        {
            var dk = snap.Decks[d];
            // Privacy: never print raw track title/artist strings in probe output.
            Console.WriteLine($"deck {d + 1}    : loaded={dk.Loaded} titleLen={dk.Title?.Length ?? 0} artistLen={dk.Artist?.Length ?? 0} key={dk.Key ?? "-"} bpm={dk.Bpm} trackBpm={dk.TrackBpm} elapsed={dk.Elapsed} rem={dk.Remaining} fader={dk.Fader} eq=({dk.Hi},{dk.Mid},{dk.Low}) cfx={dk.Cfx} sync={dk.Sync}");
            var tr = foundTracks[d];
            if (tr is not null)
                Console.WriteLine($"  track   : confidence={tr.Confidence:F3} dur={tr.DurationSec:F1}s beats={tr.Beats.T.Length} mood={tr.Mood ?? "null"} phrases={tr.Phrases.Length} cues={tr.Cues.Length} wave={tr.Wave.Level.Length} perBeat={tr.PerBeat.Low.Length}");
        }
        Console.WriteLine($"window    : {ReadStats.Report(sw.Elapsed.TotalSeconds)}");
        Console.WriteLine($"cpu       : rekordbox {rbCpu:F0} %, bridge {ownCpu:F0} % of one core");
        Console.WriteLine($"audio     : source={auSt.Source} state={auSt.State} device={auSt.Device ?? "null"} sr={auSt.SampleRate} peak={auSt.Peak:F4} maxPeak={maxPeak:F4} packets={audioPackets} frames={audioFramesTotal} effRate={effRate:F1}Hz silent={audioSilent} discont={audioDisconts} lineInputs={auSt.LineInputs.Length}");
        Console.WriteLine($"midi      : present={miSt.Present} open={miSt.Open} busy={miSt.Busy} device={miSt.Device ?? "null"}");
        Console.WriteLine($"library   : state={libSt.State} tracks={libSt.Tracks} withPhrases={libSt.WithPhrases} indexMs={library.IndexElapsedMs:F0} fromCache={library.LoadedFromCache}");
        return 0;
    }

    // ───────────── Built-in Self-Tests (--selftest) ─────────────

    private static int RunSelfTests(string? recordedWindow)
    {
        int passed = 0;
        int failed = 0;

        void Run(string name, Action test)
        {
            try
            {
                test();
                Console.WriteLine($"[PASS] {name}");
                passed++;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[FAIL] {name}: {ex.Message}");
                failed++;
            }
        }

        void Assert(bool cond, string msg)
        {
            if (!cond) throw new Exception(msg);
        }

        // 1. Normalisation
        Run("Normalisation ranges and deadzone", () =>
        {
            Assert(Normalization.Crossfader(-10) == -1.0, "xfader left");
            Assert(Normalization.Crossfader(10) == 1.0, "xfader right");
            Assert(Normalization.Crossfader(0.01) == 0.0, "xfader deadzone");
            Assert(Normalization.Fader(0) == 0.0 && Normalization.Fader(100) == 1.0 && Math.Abs(Normalization.Fader(50) - 0.5) < 0.001, "fader");
            Assert(Normalization.Eq(-50) == -1.0 && Normalization.Eq(50) == 1.0 && Normalization.Eq(0) == 0.0, "eq");
            Assert(Normalization.Cfx(0.0) == -1.0 && Normalization.Cfx(1.0) == 1.0 && Normalization.Cfx(0.5000305) == 0.0, "cfx deadzone");
            Assert(Normalization.FxDepth(0.4309) == 0.4309, "fxDepth");
            Assert(Normalization.TryParseTimeSeconds("02:16", ".6", out double e, out bool neg1) && Math.Abs(e - 136.6) < 0.001 && !neg1, "elapsed parse");
            Assert(Normalization.TryParseTimeSeconds("-02:14", ".7", out double r, out bool neg2) && Math.Abs(r - 134.7) < 0.001 && neg2, "remaining parse");
            Assert(Normalization.TryParseTimeSeconds("01:02:03", ".4", out double h, out _) && Math.Abs(h - 3723.4) < 0.001, "hh:mm:ss parse");
            Assert(!Normalization.TryParseTimeSeconds("--:--", ".-", out _, out _), "unloaded time rejected");
        });

        // 3. Protocol binary AudioFrame + JSON null semantics + constant-time token + SessionRecorder/Replayer
        Run("Protocol encoding, JSON schema, token check & record/replay", () =>
        {
            // an old reading says how old it is, and nothing internal reaches the app
            var aged = new RbMsg { Decks = [new RbDeckDelta { Elapsed = 12.3, ElapsedReadMs = Clock.NowMs() - 25.0 }, new RbDeckDelta()] }.Stamp();
            Assert(aged.Decks[0].ElapsedAge is >= 24.9 and < 60.0 && aged.Decks[1].ElapsedAge is null, "age of the time reading");
            string agedJson = Protocol.Serialize(aged);
            Assert(agedJson.Contains("\"elapsedAge\":") && !agedJson.Contains("isEmpty") && !agedJson.Contains("elapsedReadMs"), $"rb JSON: {agedJson}");

            float[] stereo = new float[480 * 2];
            stereo[0] = 0.25f;
            stereo[1] = -0.5f;
            byte[] pkt = Protocol.EncodeAudioFrame(stereo, 48000, 42, 12345.678, discontinuity: true, silent: false);
            Assert(pkt.Length == 24 + 480 * 2 * 4, "audio packet byte length");
            Assert(Protocol.TryDecodeAudioHeader(pkt, out var hdr), "audio header decode");
            Assert(hdr.Kind == 1 && hdr.Channels == 2 && hdr.SampleRate == 48000 && hdr.Sequence == 42 && hdr.FrameCount == 480, "audio header fields");
            Assert(hdr.Discontinuity && !hdr.Silent, "audio flags");
            Assert(Math.Abs(hdr.CaptureTimeMs - 12345.678) < 1e-6, "capture time");
            float s0 = BitConverter.ToSingle(pkt, 24);
            float s1 = BitConverter.ToSingle(pkt, 28);
            Assert(Math.Abs(s0 - 0.25f) < 1e-6 && Math.Abs(s1 + 0.5f) < 1e-6, "float samples");

            // Silent packet must be zeroed and have bit 1 set.
            byte[] sil = Protocol.EncodeSilentAudioFrame(480, 48000, 43, 12355.678, discontinuity: false);
            Assert(Protocol.TryDecodeAudioHeader(sil, out var shdr) && shdr.Silent && !shdr.Discontinuity, "silent flags");

            // StatusMsg must preserve explicit nulls, while RbDeckDelta must omit unset optional properties.
            var st = new StatusMsg(
                "status", 100.0,
                new RekordboxStatus(false, null, null, false, null, null, null, null, null),
                new AudioStatus("rekordbox", "silent", null, 48000, 0, null, []),
                new MidiStatus(false, false, false, null),
                new LibraryStatus("ready", 10, 8));
            string stJson = Protocol.Serialize(st);
            Assert(stJson.Contains("\"version\":null") && stJson.Contains("\"problem\":null"), "status preserves explicit nulls");

            var rb = new RbMsg { Type = "rb", Time = 100.0, Decks = [new RbDeckDelta { Fader = 0.75 }, new RbDeckDelta()] };
            string rbJson = Protocol.Serialize(rb);
            Assert(rbJson.Contains("\"fader\":0.75") && !rbJson.Contains("\"title\"") && !rbJson.Contains("\"full\""), "rb delta omits unchanged nulls");

            // Constant-time token validation.
            var srv = new BridgeServer("0123456789abcdef0123456789abcdef");
            try
            {
                Assert(srv.ValidateToken("0123456789abcdef0123456789abcdef"), "valid token");
                Assert(!srv.ValidateToken("0123456789abcdef0123456789abcde0"), "wrong token same len");
                Assert(!srv.ValidateToken("short"), "wrong token short");
                Assert(!srv.ValidateToken(null), "null token");
            }
            finally
            {
                srv.DisposeAsync().AsTask().GetAwaiter().GetResult();
            }

            // SessionRecorder / SessionReplayer roundtrip.
            string tmpRec = Path.Combine(Path.GetTempPath(), $"droproom-selftest-{Guid.NewGuid():N}.drrec");
            try
            {
                using (var rec = new SessionRecorder(tmpRec))
                {
                    rec.RecordText(stJson);
                    rec.RecordAudioFrame(pkt);
                }
                var loaded = SessionReplayer.Load(tmpRec);
                Assert(loaded.Count == 2 && loaded[0].Kind == SessionRecorder.RecordJson && loaded[1].Kind == SessionRecorder.RecordAudio, "record/replay count & kinds");
                string rebased = SessionReplayer.RebaseJsonTime(loaded[0].Payload, 99999.5);
                Assert(rebased.Contains("99999.5"), "rebased JSON time");
                byte[] rebasedAudio = SessionReplayer.RebaseAudioPacket(loaded[1].Payload, 777, 88888.25, forceDiscontinuity: true);
                Assert(Protocol.TryDecodeAudioHeader(rebasedAudio, out var rh) && rh.Sequence == 777 && rh.Discontinuity && Math.Abs(rh.CaptureTimeMs - 88888.25) < 1e-6, "rebased audio");
            }
            finally
            {
                try { File.Delete(tmpRec); } catch { }
            }
        });

        // 4. Synthetic ANLZ parsing (PPTH, PQTZ, PSSI unmasked + masked, PCO2 cues + RGB color + loop, PWV7 perBeat formula, PWV6 wave, PWV5/PWV3 fallback)
        Run("Synthetic ANLZ parsing (PQTZ, PSSI, PCO2, PWV7 perBeat, PWV6, fallbacks)", () =>
        {
            byte[] dat = BuildSyntheticDat();
            byte[] ext = BuildSyntheticExt(maskPssi: false);
            byte[] extMasked = BuildSyntheticExt(maskPssi: true);
            byte[] twoEx = BuildSynthetic2Ex();

            var track = AnlzIndex.ParseFullTrack(500.0, 0, "Synth Track", "Synth Artist", 0.98, 0, dat, ext, twoEx);
            Assert(track.Beats.T.Length == 8 && track.Beats.N[0] == 1 && track.Beats.N[3] == 4, "PQTZ beat count & bar numbers");
            Assert(Math.Abs(track.Beats.T[1] - 0.5) < 0.001, "PQTZ 120 BPM beat spacing");
            Assert(track.Mood == "high" && track.Phrases.Length == 3, "PSSI high mood & 3 phrases");
            Assert(track.Phrases[0].Kind == "intro" && track.Phrases[1].Kind == "up" && track.Phrases[2].Kind == "chorus", "PSSI phrase kind mapping");
            Assert(track.Phrases[0].Beat == 1 && track.Phrases[0].EndBeat == 3 && track.Phrases[2].EndBeat == 9, "PSSI beat boundaries");
            Assert(track.Cues.Length == 2, $"expected 2 cues, got {track.Cues.Length}");
            Assert(track.Cues[0].Hot && track.Cues[0].Index == 0 && track.Cues[0].Color == "#FF2244" && !track.Cues[0].Loop && track.Cues[0].End is null, "PCO2 hot cue color");
            Assert(track.Cues[1].Loop && Math.Abs(track.Cues[1].T - 2.0) < 0.001 && track.Cues[1].End is 4.0, "PCO2 loop cue");
            Assert(track.Wave.Level.Length == 600 && track.Wave.Low.Length == 600, "PWV6 600-pt overview");
            Assert(track.PerBeat.Low.Length == 8 && track.PerBeat.Level.Length == 8 && track.PerBeat.High.Length == 8, "PWV7 perBeat length matches grid");
            Assert(track.Env is { Rate: 75 } env && Convert.FromBase64String(env.Low).Length == 300 && Convert.FromBase64String(env.Level).Length == 300, "waveform over time: 75 values per second");
            // Beat 4..7 in synthetic PWV7 has a loud kick burst in low (byte 0), whereas beat 0..3 is quiet.
            Assert(track.PerBeat.Low[4] > 0.9 && track.PerBeat.Low[0] < 0.3, $"perBeat low contrast failed: b0={track.PerBeat.Low[0]} b4={track.PerBeat.Low[4]}");
            Assert(track.PerBeat.High[2] > 0.8 && track.PerBeat.High[0] < 0.3, $"perBeat high contrast failed: b0={track.PerBeat.High[0]} b2={track.PerBeat.High[2]}");

            // Verify masked PSSI decodes identically.
            var maskedTrack = AnlzIndex.ParseFullTrack(500.0, 0, "Synth Track", "Synth Artist", 0.98, 0, dat, extMasked, twoEx);
            Assert(maskedTrack.Mood == "high" && maskedTrack.Phrases.Length == 3 && maskedTrack.Phrases[2].Kind == "chorus", "masked PSSI decode");

            // Verify fallback when .2EX (PWV7/PWV6) is missing -> falls back cleanly to PWV5 / PWV3.
            var fallbackTrack = AnlzIndex.ParseFullTrack(500.0, 0, "Synth Track", "Synth Artist", 0.98, 0, dat, ext, twoExBytes: null);
            Assert(fallbackTrack.PerBeat.Low.Length == 8 && fallbackTrack.Wave.Level.Length > 0, "PWV5/PWV3 fallback");
        });

        // 5. Name + Duration + BPM matching
        Run("Library name, duration and BPM matching", () =>
        {
            static AnlzIndex.IndexEntry MakeEntry(string rel, string file, double bpm, double dur)
            {
                string stem = AnlzIndex.NormalizeText(file);
                string art = "", tit = "";
                int d = file.IndexOf(" - ", StringComparison.Ordinal);
                if (d > 0) { art = AnlzIndex.NormalizeText(file[..d]); tit = AnlzIndex.NormalizeText(file[(d + 3)..]); }
                return new AnlzIndex.IndexEntry(rel, 0, 0, 0, 0, 0, 0, stem, art, tit, stem.Split(' ', StringSplitOptions.RemoveEmptyEntries), bpm, dur, true);
            }

            var entries = new List<AnlzIndex.IndexEntry>
            {
                MakeEntry("a/1", "Alpha Artist - Midnight Pulse (Radio Edit).mp3", 128.0, 195.0),
                MakeEntry("a/2", "Alpha Artist - Midnight Pulse (Extended Mix).mp3", 128.0, 340.0),
                MakeEntry("b/1", "03 - Beta Duo - Solar Flare.flac", 124.0, 240.0),
                MakeEntry("c/1", "Gamma - Completely Different Song.wav", 140.0, 210.0)
            };

            var m1 = AnlzIndex.MatchBestEntry(entries, "Midnight Pulse (Extended Mix)", "Alpha Artist", 340.2, 128.0);
            Assert(m1.Entry?.RelDatPath == "a/2" && m1.Confidence >= 0.92, $"exact extended match failed: {m1}");

            // Disambiguate radio vs extended using duration when title omits mix name.
            var m2 = AnlzIndex.MatchBestEntry(entries, "Midnight Pulse", "Alpha Artist", 195.4, 128.0);
            Assert(m2.Entry?.RelDatPath == "a/1" && m2.Confidence >= 0.75, $"duration disambiguation failed: {m2}");

            // Match track with leading track number in filename.
            var m3 = AnlzIndex.MatchBestEntry(entries, "Solar Flare", "Beta Duo", 240.0, 124.0);
            Assert(m3.Entry?.RelDatPath == "b/1" && m3.Confidence >= 0.85, $"numbered filename match failed: {m3}");

            // A third version that is not in the library: its beat grid would be wrong, so no match at all.
            Assert(AnlzIndex.MatchBestEntry(entries, "Midnight Pulse", "Alpha Artist", 260.0, 128.0).Entry is null, "other versions of the title must not match");
            Assert(AnlzIndex.MatchBestEntry(entries, "Midnight Pulse", "Alpha Artist", 340.0 / 1.06, 128.0, 1.06).Entry?.RelDatPath == "a/2", "length with the tempo slider applied");
            // The same file imported twice is not a doubtful match.
            var twice = AnlzIndex.MatchBestEntry([.. entries, MakeEntry("a/3", "Alpha Artist - Midnight Pulse (Extended Mix).mp3", 128.0, 340.0)], "Midnight Pulse (Extended Mix)", "Alpha Artist", 340.0, 128.0);
            Assert(twice.Confidence >= 0.92, $"duplicate file must stay certain, got {twice}");

            // Non-existent track returns confidence 0.
            var m4 = AnlzIndex.MatchBestEntry(entries, "Nonexistent Track XYZ", "Unknown Artist", 200.0, 120.0);
            Assert(m4.Entry is null && m4.Confidence == 0.0, $"non-match must return 0 confidence, got {m4}");
        });

#if !WINDOWS
        // 6. The controls of rekordbox in a window that was written down on a Mac
        if (recordedWindow is not null) Run("Reading a recorded Mac window", () =>
        {
            string[] seen = RekordboxReader.DescribeRecorded(recordedWindow).Split('\n');
            string[] want =
            [
                "readable=True complete=True layout=2Deck Horizontal mode=PERFORMANCE mixer=on master=on crossfader=0.508",
                "title=Not Loaded. artist= key= trackBpm=missing bpm=missing sync=off elapsed=00:00.0 remaining=-00:00.0 fader=1 eq=0,0,0 color=missing",
                "title=PAPER LIGHTS artist=MIRA VOLTA key=Ebm trackBpm=108.00 bpm=108.00 sync=on elapsed=01:56.7 remaining=-00:25.5 fader=1 eq=0,0,0 color=missing",
            ];
            for (int i = 0; i < want.Length; i++) Assert(i < seen.Length && seen[i] == want[i], $"\n  expected {want[i]}\n  found    {(i < seen.Length ? seen[i] : "nothing")}");
        });
#else
        // 6. MIDI protocol helpers & rekordbox exclusivity guard (never touches live port)
        Run("MIDI short message codec, SysEx keep-alive & rekordbox yield guard", () =>
        {
            Assert(MidiPort.IsFlx4DeviceName("DDJ-FLX4"), "FLX4 match");
            Assert(!MidiPort.IsFlx4DeviceName("Microsoft GS Wavetable Synth"), "non-FLX4 reject");
            Assert(!MidiPort.ShouldHoldPort(rekordboxRunning: true, midiEnabled: true, devicePresent: true), "NEVER hold while rekordbox runs");
            Assert(!MidiPort.ShouldHoldPort(rekordboxRunning: false, midiEnabled: false, devicePresent: true), "respect midiEnable=false");
            Assert(MidiPort.ShouldHoldPort(rekordboxRunning: false, midiEnabled: true, devicePresent: true), "hold when rekordbox closed");

            Assert(MidiPort.TryPackShortMessage([0x90, 0x0B, 0x7F], out uint packed) && packed == 0x007F0B90u, "pack 3-byte NoteOn");
            int[]? dec = MidiPort.DecodeShortMessage(packed);
            Assert(dec is [0x90, 0x0B, 0x7F], "decode 3-byte NoteOn");

            int[]? dec2 = MidiPort.DecodeShortMessage(0x000012C0u);
            Assert(dec2 is [0xC0, 0x12], "decode 2-byte ProgramChange");

            int[]? dec1 = MidiPort.DecodeShortMessage(0x000000F8u);
            Assert(dec1 is [0xF8], "decode 1-byte TimingClock");

            Assert(MidiPort.Flx4KeepAliveSysEx[0] == 0xF0 && MidiPort.Flx4KeepAliveSysEx[^1] == 0xF7 && MidiPort.Flx4KeepAliveSysEx.Length == 12, "FLX4 keep-alive SysEx");
        });
#endif

        Console.WriteLine($"Selftest summary: {passed} passed, {failed} failed.");
        return failed == 0 ? 0 : 1;
    }

    // ───────────── Synthetic ANLZ Builders for --selftest ─────────────

    private static byte[] BuildSyntheticDat()
    {
        using var ms = new MemoryStream();
        // PPTH
        byte[] pathBytes = Encoding.BigEndianUnicode.GetBytes("?/Synth Artist - Synth Track.mp3\0");
        byte[] ppth = WrapTag("PPTH", 16, w =>
        {
            WriteBE32(w, (uint)pathBytes.Length);
            w.Write(pathBytes);
        });
        // PQTZ: 8 beats at 120 BPM (0.0s, 0.5s, ..., 3.5s)
        byte[] pqtz = WrapTag("PQTZ", 24, w =>
        {
            WriteBE32(w, 0);
            WriteBE32(w, 0x00080000);
            WriteBE32(w, 8); // beat count at +20
            for (int i = 0; i < 8; i++)
            {
                WriteBE16(w, (ushort)((i % 4) + 1)); // beat in bar 1..4
                WriteBE16(w, 12000);                  // 120.00 BPM
                WriteBE32(w, (uint)(i * 500));        // time ms
            }
        });
        return WrapPmai([ppth, pqtz]);
    }

    private static byte[] BuildSyntheticExt(bool maskPssi)
    {
        // PSSI: 3 phrases (High mood: 1=Intro @beat 1, 2=Up @beat 3, 5=Chorus @beat 5, endBeat=9)
        byte[] pssi = WrapTag("PSSI", 32, w =>
        {
            WriteBE32(w, 24); // entrySize
            WriteBE16(w, 3);  // count
            WriteBE16(w, 1);  // mood = High
            w.Write(new byte[6]);
            WriteBE16(w, 9);  // endBeat at +26
            w.Write(new byte[4]); // pad to header length 32
            (ushort idx, ushort beat, ushort kind)[] ph = [(1, 1, 1), (2, 3, 2), (3, 5, 5)];
            foreach (var (idx, beat, kind) in ph)
            {
                WriteBE16(w, idx);
                WriteBE16(w, beat);
                WriteBE16(w, kind);
                w.Write(new byte[18]);
            }
        });
        if (maskPssi)
        {
            byte[] key = [0xCB, 0xE1, 0xEE, 0xFA, 0xE5, 0xEE, 0xAD, 0xEE, 0xE9, 0xD2, 0xE9, 0xEB, 0xE1, 0xE9, 0xF3, 0xE8, 0xE9, 0xF4, 0xE1];
            for (int i = 18; i < pssi.Length; i++)
                pssi[i] ^= (byte)((key[(i - 18) % key.Length] + 3) & 0xFF);
        }

        // PCO2: 2 cues (hot cue A at 1.0s with color #FF2244, loop at 2.0s)
        byte[] pcp2a = WrapTag("PCP2", 44, w =>
        {
            WriteBE32(w, 1);    // hot cue A
            w.WriteByte(1);     // single cue
            w.Write(new byte[3]);
            WriteBE32(w, 1000); // 1.0s
            WriteBE32(w, 0);    // loop time
            w.Write(new byte[12]);
            WriteBE32(w, 0);    // comment length = 0 at +40
            w.Write([0x01, 0xFF, 0x22, 0x44]); // colorId + RGB
        });
        byte[] pcp2b = WrapTag("PCP2", 44, w =>
        {
            WriteBE32(w, 0);    // memory loop
            w.WriteByte(2);     // loop
            w.Write(new byte[3]);
            WriteBE32(w, 2000); // 2.0s
            WriteBE32(w, 4000); // loop end 4.0s
            w.Write(new byte[12]);
            WriteBE32(w, 0);
            w.Write([0x00, 0x00, 0x00, 0x00]);
        });
        byte[] pco2 = WrapTag("PCO2", 20, w =>
        {
            WriteBE32(w, 1); // type = hot cues
            WriteBE16(w, 2); // count
            WriteBE16(w, 0);
            w.Write(pcp2a);
            w.Write(pcp2b);
        });

        // PWV3: 600 samples = 4.0s at 150/s
        byte[] pwv3 = WrapTag("PWV3", 24, w =>
        {
            WriteBE32(w, 1);
            WriteBE32(w, 600);
            WriteBE32(w, 0x00960000);
            for (int i = 0; i < 600; i++) w.WriteByte((byte)((i >= 300 ? 25 : 8) | (2 << 5)));
        });

        // PWV5: 600 samples at 150/s
        byte[] pwv5 = WrapTag("PWV5", 24, w =>
        {
            WriteBE32(w, 2);
            WriteBE32(w, 600);
            WriteBE32(w, 0x00960000);
            for (int i = 0; i < 600; i++)
            {
                ushort r = (ushort)(i >= 300 ? 7 : 1);
                ushort g = 3;
                ushort b = 2;
                ushort h = (ushort)(i >= 300 ? 28 : 10);
                WriteBE16(w, (ushort)((r << 13) | (g << 10) | (b << 7) | (h << 2)));
            }
        });

        return WrapPmai([pssi, pco2, pwv3, pwv5]);
    }

    private static byte[] BuildSynthetic2Ex()
    {
        // PWV7: 600 entries (4.0s @ 150/s), 3 bytes: low, mid, high
        byte[] pwv7 = WrapTag("PWV7", 24, w =>
        {
            WriteBE32(w, 3);
            WriteBE32(w, 600);
            WriteBE32(w, 0x00960000);
            for (int s = 0; s < 600; s++)
            {
                int beatIdx = s / 75; // 75 samples per 0.5 s beat
                int inBeat = s % 75;
                byte mid = 40;
                byte hi = (byte)(beatIdx is 2 or 3 ? 100 : 10);
                byte lo = (byte)(beatIdx >= 4 && inBeat < 25 ? 110 : 10);
                w.Write([lo, mid, hi]);
            }
        });

        // PWV6: 1200 entries x 3 bytes (low, mid, high)
        byte[] pwv6 = WrapTag("PWV6", 20, w =>
        {
            WriteBE32(w, 3);
            WriteBE32(w, 1200);
            for (int i = 0; i < 1200; i++)
            {
                w.Write([(byte)(i > 600 ? 80 : 15), (byte)(i % 50), (byte)(i % 40)]);
            }
        });

        return WrapPmai([pwv7, pwv6]);
    }

    private static byte[] WrapTag(string tag, uint hlen, Action<MemoryStream> writeBody)
    {
        using var body = new MemoryStream();
        writeBody(body);
        byte[] bodyBytes = body.ToArray();
        uint totalLen = (uint)(12 + bodyBytes.Length);
        using var ms = new MemoryStream((int)totalLen);
        ms.Write(Encoding.ASCII.GetBytes(tag));
        WriteBE32(ms, hlen);
        WriteBE32(ms, totalLen);
        ms.Write(bodyBytes);
        return ms.ToArray();
    }

    private static byte[] WrapPmai(byte[][] tags)
    {
        uint total = 28;
        foreach (var t in tags) total += (uint)t.Length;
        using var ms = new MemoryStream((int)total);
        ms.Write("PMAI"u8);
        WriteBE32(ms, 28);
        WriteBE32(ms, total);
        ms.Write(new byte[16]);
        foreach (var t in tags) ms.Write(t);
        return ms.ToArray();
    }

    private static void WriteBE32(Stream s, uint v)
    {
        Span<byte> b = stackalloc byte[4];
        BinaryPrimitives.WriteUInt32BigEndian(b, v);
        s.Write(b);
    }

    private static void WriteBE16(Stream s, ushort v)
    {
        Span<byte> b = stackalloc byte[2];
        BinaryPrimitives.WriteUInt16BigEndian(b, v);
        s.Write(b);
    }

    // ───────────── Lifecycle Watchdogs ─────────────

    private static void SetupShutdownWatchdogs(CancellationTokenSource cts, int? parentPid)
    {
        Console.CancelKeyPress += (_, e) =>
        {
            e.Cancel = true;
            cts.Cancel();
        };

        // Exit cleanly when stdin closes (EOF).
        _ = Task.Run(async () =>
        {
            try
            {
                using Stream stdin = Console.OpenStandardInput();
                byte[] buf = new byte[256];
                while (!cts.IsCancellationRequested)
                {
                    int n = await stdin.ReadAsync(buf, cts.Token);
                    if (n == 0)
                    {
                        cts.Cancel();
                        break;
                    }
                }
            }
            catch (OperationCanceledException) { }
            catch
            {
                cts.Cancel();
            }
        });

        // Exit cleanly when the parent PID exits.
        if (parentPid is int pid)
        {
            _ = Task.Run(async () =>
            {
                try
                {
                    using var proc = Process.GetProcessById(pid);
                    await proc.WaitForExitAsync(cts.Token);
                    cts.Cancel();
                }
                catch (OperationCanceledException) { }
                catch (ArgumentException)
                {
                    // Parent already exited before watchdog started.
                    cts.Cancel();
                }
                catch
                {
                    cts.Cancel();
                }
            });
        }
    }

    private static string GetOsString() =>
        $"{(OperatingSystem.IsMacOS() ? "macOS" : "Windows")} {Environment.OSVersion.Version} ({RuntimeInformation.OSArchitecture})";
}
