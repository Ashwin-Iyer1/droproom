using System.Diagnostics;
using System.Runtime.InteropServices;

namespace DroproomBridge;

/// <summary>
/// Pure COM WASAPI audio capture supporting process loopback (rekordbox or arbitrary process tree),
/// explicit user-selected line-in capture devices (never opened automatically), and 'off'.
/// Emits ~10 ms interleaved stereo float32 frames with monotonic sequence numbers, QPC capture times,
/// discontinuity flags, and silent keepalive frames when the source renders nothing.
/// </summary>
public sealed class AudioCapture : IDisposable
{
    private const int TargetSampleRate = 48000;
    private const int TargetChannels = 2;
    private const int TargetFrameCount = 480; // 10 ms at 48 kHz

    private const uint AUDCLNT_STREAMFLAGS_LOOPBACK = 0x00020000;
    private const uint AUDCLNT_STREAMFLAGS_EVENTCALLBACK = 0x00040000;
    private const uint AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM = 0x80000000;
    private const uint AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY = 0x08000000;
    private const uint AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY = 0x1;
    private const uint AUDCLNT_BUFFERFLAGS_SILENT = 0x2;
    private const int AUDCLNT_SHAREMODE_SHARED = 0;

    private readonly Action<byte[]> _onFrame;
    private readonly Action<AudioStatus> _onStatus;
    private readonly CancellationTokenSource _cts = new();
    private readonly AutoResetEvent _configChanged = new(false);
    private readonly object _cfgLock = new();
    private readonly Thread _thread;

    private string _source = "rekordbox";
    private string? _deviceId;
    private string? _processName;
    private int _configVersion;

    private AudioStatus _currentStatus;
    private bool _disposed;

    public AudioStatus CurrentStatus
    {
        get { lock (_cfgLock) return _currentStatus; }
    }

    public AudioCapture(Action<byte[]> onFrame, Action<AudioStatus> onStatus)
    {
        _onFrame = onFrame;
        _onStatus = onStatus;
        _currentStatus = new AudioStatus("rekordbox", "starting", null, TargetSampleRate, 0.0, null, []);

        _thread = new Thread(CaptureThreadMain)
        {
            Name = "DroproomAudioCapture",
            IsBackground = true,
            Priority = ThreadPriority.AboveNormal
        };
        _thread.SetApartmentState(ApartmentState.MTA);
    }

    public void Start() => _thread.Start();

    public void SetSource(string source, string? deviceId = null, string? processName = null)
    {
        string normalized = source is "rekordbox" or "linein" or "process" or "off" ? source : "rekordbox";
        lock (_cfgLock)
        {
            _source = normalized;
            _deviceId = deviceId;
            _processName = processName;
            _configVersion++;
        }
        _configChanged.Set();
    }

    public void RefreshDevices() => _configChanged.Set();

    /// <summary>
    /// Enumerates active Windows capture endpoints read-only without opening any audio stream.
    /// </summary>
    public static AudioDeviceInfo[] EnumerateCaptureDevices()
    {
        var list = new List<AudioDeviceInfo>();
        IMMDeviceEnumerator? enumerator = null;
        IMMDeviceCollection? collection = null;
        try
        {
            enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
            int hr = enumerator.EnumAudioEndpoints(1 /* eCapture */, 1 /* DEVICE_STATE_ACTIVE */, out collection);
            if (hr < 0 || collection is null) return [];

            collection.GetCount(out uint count);
            var pkeyFriendly = new PROPERTYKEY
            {
                fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"),
                pid = 14
            };

            for (uint i = 0; i < count; i++)
            {
                IMMDevice? dev = null;
                IPropertyStore? store = null;
                try
                {
                    if (collection.Item(i, out dev) < 0 || dev is null) continue;
                    if (dev.GetId(out string id) < 0 || string.IsNullOrEmpty(id)) continue;
                    string name = id;
                    if (dev.OpenPropertyStore(0 /* STGM_READ */, out store) >= 0 && store is not null)
                    {
                        if (store.GetValue(ref pkeyFriendly, out var pv) >= 0)
                        {
                            try
                            {
                                if (pv.vt == 31 /* VT_LPWSTR */ && pv.pwszVal != IntPtr.Zero)
                                {
                                    name = Marshal.PtrToStringUni(pv.pwszVal) ?? id;
                                }
                            }
                            finally
                            {
                                PropVariantClear(ref pv);
                            }
                        }
                    }
                    list.Add(new AudioDeviceInfo(id, name));
                }
                catch { }
                finally
                {
                    ReleaseCom(store);
                    ReleaseCom(dev);
                }
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[audio] device enumeration failed: {ex.Message}");
        }
        finally
        {
            ReleaseCom(collection);
            ReleaseCom(enumerator);
        }
        return [.. list];
    }

    private void CaptureThreadMain()
    {
        uint sequence = 0;
        var peakTracker = new SlidingPeakTracker();
        AudioDeviceInfo[] lineInputs = EnumerateCaptureDevices();
        double lastDeviceRefreshMs = Clock.NowMs();
        double lastStatusEmitMs = 0;
        double lastRealPacketMs = 0;
        double nextSynthDeadlineMs = Clock.NowMs();
        double expectedNextCaptureMs = double.NaN;
        bool pendingDiscontinuity = true;
        bool wasSynthesizing = false;

        // Accumulator for exact ~10 ms chunks.
        float[] accum = new float[TargetFrameCount * TargetChannels * 4];
        int accumFrames = 0;
        double accumStartMs = 0;
        bool accumAllSilent = true;

        ActiveSession? active = null;
        int activeCfgVer = -1;
        uint activePid = 0;
        double retryAfterMs = 0;
        string lastState = "starting";
        string? lastDevice = null;
        string? lastError = null;
        int activeSampleRate = TargetSampleRate;
        int activeChunkFrames = TargetFrameCount;

        void ResetAccumulator(bool setDiscontinuity)
        {
            accumFrames = 0;
            accumAllSilent = true;
            expectedNextCaptureMs = double.NaN;
            if (setDiscontinuity) pendingDiscontinuity = true;
        }

        void EmitStatus(string source, string state, string? device, int sampleRate, string? error, bool force)
        {
            double now = Clock.NowMs();
            double peak = Protocol.Round4(Math.Clamp(peakTracker.GetPeak(now), 0.0, 1.0));
            bool structuralChange =
                force ||
                source != _currentStatus.Source ||
                state != _currentStatus.State ||
                device != _currentStatus.Device ||
                sampleRate != _currentStatus.SampleRate ||
                error != _currentStatus.Error ||
                !DevicesEqual(lineInputs, _currentStatus.LineInputs);

            bool peakChanged = Math.Abs(peak - _currentStatus.Peak) >= 0.015 || (peak == 0.0 && _currentStatus.Peak > 0.0);

            if (!structuralChange && (!peakChanged || now - lastStatusEmitMs < 250.0))
                return;

            var status = new AudioStatus(source, state, device, sampleRate, peak, error, lineInputs);
            lock (_cfgLock) _currentStatus = status;
            lastStatusEmitMs = now;
            _onStatus(status);
        }

        try
        {
            double nextPidCheckMs = 0.0;
            string checkedName = "";
            uint checkedPid = 0;
            while (!_cts.IsCancellationRequested)
            {
                string src;
                string? devId;
                string? procName;
                int cfgVer;
                lock (_cfgLock)
                {
                    src = _source;
                    devId = _deviceId;
                    procName = _processName;
                    cfgVer = _configVersion;
                }

                double now = Clock.NowMs();

                // Periodically refresh available capture endpoints (read-only).
                if (now - lastDeviceRefreshMs >= 3000.0 || cfgVer != activeCfgVer)
                {
                    lineInputs = EnumerateCaptureDevices();
                    lastDeviceRefreshMs = now;
                }

                // Tear down current session if config changed.
                if (cfgVer != activeCfgVer)
                {
                    active?.Dispose();
                    active = null;
                    activePid = 0;
                    activeCfgVer = cfgVer;
                    retryAfterMs = 0;
                    lastError = null;
                    lastDevice = null;
                    activeSampleRate = TargetSampleRate;
                    activeChunkFrames = TargetFrameCount;
                    ResetAccumulator(setDiscontinuity: true);
                    peakTracker.Reset();
                    nextSynthDeadlineMs = now;
                }

                if (src == "off")
                {
                    if (active is not null)
                    {
                        active.Dispose();
                        active = null;
                    }
                    lastState = "off";
                    lastDevice = null;
                    lastError = null;
                    EmitStatus("off", "off", null, TargetSampleRate, null, force: false);
                    WaitHandle.WaitAny([_cts.Token.WaitHandle, _configChanged], 200);
                    continue;
                }

                // Check if target process exited or restarted when using process loopback.
                if (src is "rekordbox" or "process")
                {
                    string targetName = src == "rekordbox" ? "rekordbox" : NormalizeProcessName(procName);
                    if (now >= nextPidCheckMs || targetName != checkedName)
                    {
                        // listing all processes is far too expensive for every 10 ms
                        nextPidCheckMs = now + 500.0;
                        checkedName = targetName;
                        checkedPid = FindPrimaryProcessPid(targetName);
                    }
                    uint livePid = checkedPid;

                    if (active is not null && (livePid == 0 || livePid != activePid))
                    {
                        Console.Error.WriteLine($"[audio] target process '{targetName}' changed ({activePid} -> {livePid}); reactivating");
                        active.Dispose();
                        active = null;
                        activePid = 0;
                        ResetAccumulator(setDiscontinuity: true);
                    }

                    if (active is null && livePid != 0 && now >= retryAfterMs)
                    {
                        try
                        {
                            active = ActivateProcessLoopback(livePid, targetName);
                            activePid = livePid;
                            activeSampleRate = active.SampleRate;
                            activeChunkFrames = Math.Max(64, activeSampleRate / 100);
                            lastDevice = $"{targetName} (pid {livePid})";
                            lastError = null;
                            lastState = "starting";
                            lastRealPacketMs = now;
                            ResetAccumulator(setDiscontinuity: true);
                        }
                        catch (Exception ex)
                        {
                            lastError = $"Process loopback failed: {ex.Message}";
                            lastState = "error";
                            retryAfterMs = now + 1500.0;
                            Console.Error.WriteLine($"[audio] {lastError}");
                        }
                    }
                    else if (active is null && livePid == 0)
                    {
                        lastDevice = null;
                        lastError = null;
                        lastState = "silent";
                    }
                }
                else if (src == "linein")
                {
                    if (active is null && now >= retryAfterMs)
                    {
                        if (string.IsNullOrWhiteSpace(devId))
                        {
                            lastState = "error";
                            lastDevice = null;
                            lastError = "No line-in deviceId specified";
                            retryAfterMs = now + 2000.0;
                        }
                        else
                        {
                            try
                            {
                                active = ActivateLineInDevice(devId);
                                activeSampleRate = active.SampleRate;
                                activeChunkFrames = Math.Max(64, activeSampleRate / 100);
                                lastDevice = active.DeviceName;
                                lastError = null;
                                lastState = "starting";
                                lastRealPacketMs = now;
                                ResetAccumulator(setDiscontinuity: true);
                            }
                            catch (Exception ex)
                            {
                                lastError = $"Line-in capture failed: {ex.Message}";
                                lastState = "error";
                                lastDevice = null;
                                retryAfterMs = now + 2000.0;
                                Console.Error.WriteLine($"[audio] {lastError}");
                            }
                        }
                    }
                }

                // Wait for WASAPI audio event or short 10 ms deadline so we can emit silent frames smoothly.
                if (active is not null)
                {
                    int waitMs = 10;
                    if (active.EventHandle is not null)
                    {
                        WaitHandle.WaitAny([active.EventHandle, _cts.Token.WaitHandle, _configChanged], waitMs);
                    }
                    else
                    {
                        WaitHandle.WaitAny([_cts.Token.WaitHandle, _configChanged], 5);
                    }

                    if (_cts.IsCancellationRequested) break;

                    bool captureFailed = false;
                    int drainedPackets = 0;

                    try
                    {
                        while (true)
                        {
                            // an unplugged device or a restarted audio service reports an error here, not "nothing to read"
                            if (active.CaptureClient.GetNextPacketSize(out uint nextFrames) < 0) { captureFailed = true; break; }
                            if (nextFrames == 0) break;
                            int hr = active.CaptureClient.GetBuffer(
                                out IntPtr dataPtr,
                                out uint numFrames,
                                out uint bflags,
                                out _,
                                out ulong qpc100Ns);

                            if (hr < 0)
                            {
                                captureFailed = true;
                                break;
                            }

                            try
                            {
                                if (numFrames == 0) continue;
                                drainedPackets++;
                                double recvNow = Clock.NowMs();
                                lastRealPacketMs = recvNow;

                                if (wasSynthesizing)
                                {
                                    wasSynthesizing = false;
                                    ResetAccumulator(setDiscontinuity: true);
                                }

                                double packetDurMs = numFrames * 1000.0 / active.SampleRate;
                                double pktTimeMs = qpc100Ns > 0
                                    ? Clock.Qpc100NsToMs(qpc100Ns)
                                    : recvNow - packetDurMs;
                                if (Math.Abs(pktTimeMs - recvNow) > 250.0)
                                    pktTimeMs = recvNow - packetDurMs;

                                bool bufDiscont = (bflags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY) != 0;
                                bool bufSilent = (bflags & AUDCLNT_BUFFERFLAGS_SILENT) != 0 || dataPtr == IntPtr.Zero;

                                if (!double.IsNaN(expectedNextCaptureMs))
                                {
                                    double gapMs = pktTimeMs - expectedNextCaptureMs;
                                    if (Math.Abs(gapMs) > 25.0)
                                    {
                                        // Flush partial accumulator cleanly and flag discontinuity before new data.
                                        accumFrames = 0;
                                        accumAllSilent = true;
                                        pendingDiscontinuity = true;
                                    }
                                }
                                if (bufDiscont) pendingDiscontinuity = true;

                                // Append incoming frames into exact ~10 ms chunk accumulator.
                                int srcOffset = 0;
                                int remaining = (int)numFrames;
                                while (remaining > 0)
                                {
                                    if (accumFrames == 0)
                                    {
                                        accumStartMs = pktTimeMs + srcOffset * 1000.0 / active.SampleRate;
                                        accumAllSilent = true;
                                    }

                                    int take = Math.Min(remaining, activeChunkFrames - accumFrames);
                                    Span<float> dst = accum.AsSpan(accumFrames * TargetChannels, take * TargetChannels);

                                    float chunkPeak = 0f;
                                    if (bufSilent)
                                    {
                                        dst.Clear();
                                    }
                                    else
                                    {
                                        chunkPeak = CopyToStereoFloat(dataPtr, srcOffset, take, active.Channels, active.BitsPerSample, active.IsFloat, dst);
                                        if (chunkPeak > 1e-6f) accumAllSilent = false;
                                    }

                                    peakTracker.Observe(recvNow, chunkPeak);
                                    accumFrames += take;
                                    srcOffset += take;
                                    remaining -= take;

                                    if (accumFrames == activeChunkFrames)
                                    {
                                        byte[] packet = accumAllSilent
                                            ? Protocol.EncodeSilentAudioFrame(
                                                (uint)activeChunkFrames,
                                                (uint)active.SampleRate,
                                                sequence++,
                                                accumStartMs,
                                                pendingDiscontinuity)
                                            : Protocol.EncodeAudioFrame(
                                                accum.AsSpan(0, activeChunkFrames * TargetChannels),
                                                (uint)active.SampleRate,
                                                sequence++,
                                                accumStartMs,
                                                pendingDiscontinuity,
                                                silent: false);

                                        pendingDiscontinuity = false;
                                        expectedNextCaptureMs = accumStartMs + activeChunkFrames * 1000.0 / active.SampleRate;
                                        nextSynthDeadlineMs = Math.Max(recvNow + 10.0, expectedNextCaptureMs + 10.0);
                                        accumFrames = 0;
                                        accumAllSilent = true;
                                        _onFrame(packet);
                                    }
                                }

                                if (accumFrames > 0)
                                {
                                    expectedNextCaptureMs = accumStartMs + accumFrames * 1000.0 / active.SampleRate;
                                }
                            }
                            finally
                            {
                                active.CaptureClient.ReleaseBuffer(numFrames);
                            }
                        }
                    }
                    catch (Exception ex)
                    {
                        Console.Error.WriteLine($"[audio] capture read error: {ex.Message}");
                        captureFailed = true;
                    }

                    if (captureFailed)
                    {
                        active.Dispose();
                        active = null;
                        activePid = 0;
                        lastError = "Audio capture device invalidated; retrying";
                        lastState = "error";
                        retryAfterMs = Clock.NowMs() + 1000.0;
                        ResetAccumulator(setDiscontinuity: true);
                    }
                    else
                    {
                        double tNow = Clock.NowMs();
                        if (drainedPackets > 0)
                        {
                            double pk = peakTracker.GetPeak(tNow);
                            lastState = pk > 1e-5 ? "ok" : "silent";
                        }
                        else if (tNow - lastRealPacketMs >= 35.0)
                        {
                            // Source is active but rendering zero packets right now -> emit timed silent keepalive frames.
                            EmitSynthesizedSilentFrames(tNow, ref nextSynthDeadlineMs, ref sequence, ref pendingDiscontinuity, ref wasSynthesizing, activeSampleRate, activeChunkFrames, peakTracker);
                            lastState = "silent";
                        }
                    }
                }
                else
                {
                    // No active WASAPI stream (e.g., rekordbox closed or starting) -> keep sending timed silent frames so the app clock continues.
                    WaitHandle.WaitAny([_cts.Token.WaitHandle, _configChanged], 8);
                    if (_cts.IsCancellationRequested) break;
                    double tNow = Clock.NowMs();
                    EmitSynthesizedSilentFrames(tNow, ref nextSynthDeadlineMs, ref sequence, ref pendingDiscontinuity, ref wasSynthesizing, activeSampleRate, activeChunkFrames, peakTracker);
                }

                EmitStatus(src, lastState, lastDevice, activeSampleRate, lastError, force: false);
            }
        }
        finally
        {
            active?.Dispose();
        }
    }

    private void EmitSynthesizedSilentFrames(
        double nowMs,
        ref double nextDeadlineMs,
        ref uint sequence,
        ref bool pendingDiscontinuity,
        ref bool wasSynthesizing,
        int sampleRate,
        int chunkFrames,
        SlidingPeakTracker peakTracker)
    {
        double frameDurMs = chunkFrames * 1000.0 / sampleRate;
        if (!wasSynthesizing)
        {
            wasSynthesizing = true;
            pendingDiscontinuity = true;
            nextDeadlineMs = nowMs;
        }

        // Catch up at most 3 frames if the OS thread briefly slept longer.
        if (nowMs - nextDeadlineMs > frameDurMs * 4)
        {
            nextDeadlineMs = nowMs;
            pendingDiscontinuity = true;
        }

        while (nowMs >= nextDeadlineMs)
        {
            double captureTime = nextDeadlineMs - frameDurMs;
            byte[] packet = Protocol.EncodeSilentAudioFrame(
                (uint)chunkFrames,
                (uint)sampleRate,
                sequence++,
                captureTime,
                pendingDiscontinuity);
            pendingDiscontinuity = false;
            peakTracker.Observe(nowMs, 0f);
            _onFrame(packet);
            nextDeadlineMs += frameDurMs;
        }
    }

    private static unsafe float CopyToStereoFloat(
        IntPtr dataPtr,
        int startFrame,
        int frameCount,
        int srcChannels,
        int bitsPerSample,
        bool isFloat,
        Span<float> dstStereo)
    {
        float peak = 0f;
        if (isFloat && bitsPerSample == 32 && srcChannels == 2)
        {
            float* src = (float*)dataPtr + startFrame * 2;
            int samples = frameCount * 2;
            for (int i = 0; i < samples; i++)
            {
                float v = src[i];
                dstStereo[i] = v;
                float a = MathF.Abs(v);
                if (a > peak) peak = a;
            }
            return peak;
        }

        if (isFloat && bitsPerSample == 32)
        {
            float* src = (float*)dataPtr + startFrame * srcChannels;
            for (int f = 0; f < frameCount; f++)
            {
                float l = src[f * srcChannels];
                float r = srcChannels > 1 ? src[f * srcChannels + 1] : l;
                dstStereo[f * 2] = l;
                dstStereo[f * 2 + 1] = r;
                float a = MathF.Max(MathF.Abs(l), MathF.Abs(r));
                if (a > peak) peak = a;
            }
            return peak;
        }

        if (!isFloat && bitsPerSample == 16)
        {
            short* src = (short*)dataPtr + startFrame * srcChannels;
            const float inv = 1.0f / 32768.0f;
            for (int f = 0; f < frameCount; f++)
            {
                float l = src[f * srcChannels] * inv;
                float r = (srcChannels > 1 ? src[f * srcChannels + 1] : src[f * srcChannels]) * inv;
                dstStereo[f * 2] = l;
                dstStereo[f * 2 + 1] = r;
                float a = MathF.Max(MathF.Abs(l), MathF.Abs(r));
                if (a > peak) peak = a;
            }
            return peak;
        }

        dstStereo.Clear();
        return 0f;
    }

    private static ActiveSession ActivateProcessLoopback(uint pid, string procLabel)
    {
        var actParams = new AUDIOCLIENT_ACTIVATION_PARAMS
        {
            ActivationType = 1, // AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK
            TargetProcessId = pid,
            ProcessLoopbackMode = 0 // PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
        };

        IntPtr pAct = Marshal.AllocHGlobal(Marshal.SizeOf<AUDIOCLIENT_ACTIVATION_PARAMS>());
        IntPtr pBlob = Marshal.AllocHGlobal(Marshal.SizeOf<PROPVARIANT_BLOB>());
        IActivateAudioInterfaceAsyncOperation? op = null;
        IAudioClient? audioClient = null;
        IAudioCaptureClient? captureClient = null;
        AutoResetEvent? ev = null;

        try
        {
            Marshal.StructureToPtr(actParams, pAct, false);
            var blob = new PROPVARIANT_BLOB
            {
                vt = 65, // VT_BLOB
                cbSize = (uint)Marshal.SizeOf<AUDIOCLIENT_ACTIVATION_PARAMS>(),
                pBlobData = pAct
            };
            Marshal.StructureToPtr(blob, pBlob, false);

            Guid iid = typeof(IAudioClient).GUID;
            var handler = new ActivationHandler();
            int hr = ActivateAudioInterfaceAsync(@"VAD\Process_Loopback", ref iid, pBlob, handler, out op);
            if (hr < 0) Marshal.ThrowExceptionForHR(hr);

            object obj = handler.Tcs.Task.WaitAsync(TimeSpan.FromSeconds(5)).GetAwaiter().GetResult();
            audioClient = (IAudioClient)obj;

            var fmt = new WAVEFORMATEX
            {
                wFormatTag = 3, // WAVE_FORMAT_IEEE_FLOAT
                nChannels = TargetChannels,
                nSamplesPerSec = TargetSampleRate,
                wBitsPerSample = 32,
                nBlockAlign = TargetChannels * 4,
                nAvgBytesPerSec = TargetSampleRate * TargetChannels * 4,
                cbSize = 0
            };

            uint flags = AUDCLNT_STREAMFLAGS_LOOPBACK
                       | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                       | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
                       | AUDCLNT_STREAMFLAGS_EVENTCALLBACK;

            // 200 ms shared buffer; event callback fires at the engine period (~10 ms).
            hr = audioClient.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 2_000_000, 0, ref fmt, IntPtr.Zero);
            if (hr < 0) Marshal.ThrowExceptionForHR(hr);

            ev = new AutoResetEvent(false);
            hr = audioClient.SetEventHandle(ev.SafeWaitHandle.DangerousGetHandle());
            if (hr < 0) Marshal.ThrowExceptionForHR(hr);

            Guid capIid = typeof(IAudioCaptureClient).GUID;
            hr = audioClient.GetService(ref capIid, out object capObj);
            if (hr < 0) Marshal.ThrowExceptionForHR(hr);
            captureClient = (IAudioCaptureClient)capObj;

            hr = audioClient.Start();
            if (hr < 0) Marshal.ThrowExceptionForHR(hr);

            var session = new ActiveSession(audioClient, captureClient, op, ev, $"{procLabel} (pid {pid})", TargetSampleRate, TargetChannels, 32, true);
            audioClient = null;
            captureClient = null;
            op = null;
            ev = null;
            return session;
        }
        finally
        {
            ev?.Dispose();
            ReleaseCom(captureClient);
            ReleaseCom(audioClient);
            ReleaseCom(op);
            Marshal.FreeHGlobal(pBlob);
            Marshal.FreeHGlobal(pAct);
        }
    }

    private static ActiveSession ActivateLineInDevice(string deviceId)
    {
        IMMDeviceEnumerator? enumerator = null;
        IMMDevice? device = null;
        IPropertyStore? store = null;
        IAudioClient? audioClient = null;
        IAudioCaptureClient? captureClient = null;
        AutoResetEvent? ev = null;

        try
        {
            enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
            int hr = enumerator.GetDevice(deviceId, out device);
            if (hr < 0 || device is null) Marshal.ThrowExceptionForHR(hr < 0 ? hr : unchecked((int)0x80070490));
            ArgumentNullException.ThrowIfNull(device);

            string devName = deviceId;
            if (device.OpenPropertyStore(0, out store) >= 0 && store is not null)
            {
                var pkey = new PROPERTYKEY { fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), pid = 14 };
                if (store.GetValue(ref pkey, out var pv) >= 0)
                {
                    try
                    {
                        if (pv.vt == 31 && pv.pwszVal != IntPtr.Zero)
                            devName = Marshal.PtrToStringUni(pv.pwszVal) ?? deviceId;
                    }
                    finally { PropVariantClear(ref pv); }
                }
            }

            Guid iid = typeof(IAudioClient).GUID;
            hr = device.Activate(ref iid, 23 /* CLSCTX_ALL */, IntPtr.Zero, out object obj);
            if (hr < 0) Marshal.ThrowExceptionForHR(hr);
            audioClient = (IAudioClient)obj;

            // Prefer 48 kHz stereo float via WASAPI autoconvert; fall back to device mix format if rejected.
            var fmt = new WAVEFORMATEX
            {
                wFormatTag = 3,
                nChannels = TargetChannels,
                nSamplesPerSec = TargetSampleRate,
                wBitsPerSample = 32,
                nBlockAlign = TargetChannels * 4,
                nAvgBytesPerSec = TargetSampleRate * TargetChannels * 4,
                cbSize = 0
            };

            uint flags = AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                       | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY
                       | AUDCLNT_STREAMFLAGS_EVENTCALLBACK;

            int sr = TargetSampleRate;
            int ch = TargetChannels;
            int bits = 32;
            bool isFloat = true;

            hr = audioClient.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 2_000_000, 0, ref fmt, IntPtr.Zero);
            if (hr < 0)
            {
                IntPtr mixPtr = IntPtr.Zero;
                try
                {
                    hr = audioClient.GetMixFormat(out mixPtr);
                    if (hr < 0) Marshal.ThrowExceptionForHR(hr);
                    var mix = Marshal.PtrToStructure<WAVEFORMATEX>(mixPtr);
                    sr = (int)mix.nSamplesPerSec;
                    ch = mix.nChannels;
                    bits = mix.wBitsPerSample;
                    isFloat = mix.wFormatTag == 3 || (mix.wFormatTag == 0xFFFE && bits == 32);
                    hr = audioClient.InitializeRaw(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK, 2_000_000, 0, mixPtr, IntPtr.Zero);
                    if (hr < 0) Marshal.ThrowExceptionForHR(hr);
                }
                finally
                {
                    if (mixPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(mixPtr);
                }
            }

            ev = new AutoResetEvent(false);
            hr = audioClient.SetEventHandle(ev.SafeWaitHandle.DangerousGetHandle());
            if (hr < 0) Marshal.ThrowExceptionForHR(hr);

            Guid capIid = typeof(IAudioCaptureClient).GUID;
            hr = audioClient.GetService(ref capIid, out object capObj);
            if (hr < 0) Marshal.ThrowExceptionForHR(hr);
            captureClient = (IAudioCaptureClient)capObj;

            hr = audioClient.Start();
            if (hr < 0) Marshal.ThrowExceptionForHR(hr);

            var session = new ActiveSession(audioClient, captureClient, null, ev, devName, sr, ch, bits, isFloat);
            audioClient = null;
            captureClient = null;
            ev = null;
            return session;
        }
        finally
        {
            ev?.Dispose();
            ReleaseCom(captureClient);
            ReleaseCom(audioClient);
            ReleaseCom(store);
            ReleaseCom(device);
            ReleaseCom(enumerator);
        }
    }

    private static string NormalizeProcessName(string? name)
    {
        if (string.IsNullOrWhiteSpace(name)) return "";
        string n = name.Trim();
        if (n.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)) n = n[..^4];
        return n;
    }

    private static uint FindPrimaryProcessPid(string processName)
    {
        if (string.IsNullOrWhiteSpace(processName)) return 0;
        var procs = Process.GetProcessesByName(processName);
        uint fallbackPid = 0;
        uint withWindowPid = 0;
        try
        {
            foreach (var p in procs)
            {
                try
                {
                    uint pid = (uint)p.Id;
                    if (fallbackPid == 0) fallbackPid = pid;
                    if (withWindowPid == 0 && p.MainWindowHandle != IntPtr.Zero) withWindowPid = pid;
                }
                catch { }
                finally { p.Dispose(); }
            }
        }
        catch { }
        return withWindowPid != 0 ? withWindowPid : fallbackPid;
    }

    private static bool DevicesEqual(AudioDeviceInfo[] a, AudioDeviceInfo[] b)
    {
        if (a.Length != b.Length) return false;
        for (int i = 0; i < a.Length; i++)
        {
            if (a[i].Id != b[i].Id || a[i].Name != b[i].Name) return false;
        }
        return true;
    }

    private static void ReleaseCom(object? obj)
    {
        if (obj is not null && Marshal.IsComObject(obj))
        {
            try { Marshal.ReleaseComObject(obj); } catch { }
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _cts.Cancel();
        _configChanged.Set();
        if (_thread.IsAlive) _thread.Join(TimeSpan.FromSeconds(3));
        _configChanged.Dispose();
        _cts.Dispose();
    }

    private sealed class ActiveSession : IDisposable
    {
        public IAudioClient AudioClient { get; }
        public IAudioCaptureClient CaptureClient { get; }
        private readonly IActivateAudioInterfaceAsyncOperation? _op;
        public AutoResetEvent? EventHandle { get; }
        public string DeviceName { get; }
        public int SampleRate { get; }
        public int Channels { get; }
        public int BitsPerSample { get; }
        public bool IsFloat { get; }

        public ActiveSession(
            IAudioClient audioClient,
            IAudioCaptureClient captureClient,
            IActivateAudioInterfaceAsyncOperation? op,
            AutoResetEvent? ev,
            string deviceName,
            int sampleRate,
            int channels,
            int bitsPerSample,
            bool isFloat)
        {
            AudioClient = audioClient;
            CaptureClient = captureClient;
            _op = op;
            EventHandle = ev;
            DeviceName = deviceName;
            SampleRate = sampleRate;
            Channels = channels;
            BitsPerSample = bitsPerSample;
            IsFloat = isFloat;
        }

        public void Dispose()
        {
            try { AudioClient.Stop(); } catch { }
            EventHandle?.Dispose();
            ReleaseCom(CaptureClient);
            ReleaseCom(AudioClient);
            ReleaseCom(_op);
        }
    }

    /// <summary>
    /// Tracks peak sample magnitude over a trailing 1.0 second window in 10 x 100 ms buckets.
    /// </summary>
    private sealed class SlidingPeakTracker
    {
        private readonly float[] _buckets = new float[10];
        private readonly long[] _bucketIds = new long[10];

        public void Reset()
        {
            Array.Clear(_buckets);
            Array.Clear(_bucketIds);
        }

        public void Observe(double nowMs, float peak)
        {
            long id = (long)(nowMs / 100.0);
            int idx = (int)(id % _buckets.Length);
            if (idx < 0) idx += _buckets.Length;
            if (_bucketIds[idx] != id)
            {
                _bucketIds[idx] = id;
                _buckets[idx] = peak;
            }
            else if (peak > _buckets[idx])
            {
                _buckets[idx] = peak;
            }
        }

        public float GetPeak(double nowMs)
        {
            long curId = (long)(nowMs / 100.0);
            float max = 0f;
            for (int i = 0; i < _buckets.Length; i++)
            {
                if (curId - _bucketIds[i] <= 10 && _buckets[i] > max)
                    max = _buckets[i];
            }
            return max;
        }
    }

    // ───────────── COM Interop Definitions ─────────────

    [StructLayout(LayoutKind.Sequential)]
    private struct WAVEFORMATEX
    {
        public ushort wFormatTag;
        public ushort nChannels;
        public uint nSamplesPerSec;
        public uint nAvgBytesPerSec;
        public ushort nBlockAlign;
        public ushort wBitsPerSample;
        public ushort cbSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct AUDIOCLIENT_ACTIVATION_PARAMS
    {
        public int ActivationType;
        public uint TargetProcessId;
        public int ProcessLoopbackMode;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROPVARIANT_BLOB
    {
        public ushort vt, r1, r2, r3;
        public uint cbSize;
        public IntPtr pBlobData;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROPERTYKEY
    {
        public Guid fmtid;
        public uint pid;
    }

    [StructLayout(LayoutKind.Explicit, Size = 24)]
    private struct PROPVARIANT
    {
        [FieldOffset(0)] public ushort vt;
        [FieldOffset(8)] public IntPtr pwszVal;
    }

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class MMDeviceEnumeratorCom { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceEnumerator
    {
        [PreserveSig] int EnumAudioEndpoints(int dataFlow, uint dwStateMask, out IMMDeviceCollection ppDevices);
        [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
        [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string pwstrId, out IMMDevice ppDevice);
    }

    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceCollection
    {
        [PreserveSig] int GetCount(out uint pcDevices);
        [PreserveSig] int Item(uint nDevice, out IMMDevice ppDevice);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDevice
    {
        [PreserveSig] int Activate(ref Guid iid, uint dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
        [PreserveSig] int OpenPropertyStore(uint stgmAccess, out IPropertyStore ppProperties);
        [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
        [PreserveSig] int GetState(out uint pdwState);
    }

    [ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPropertyStore
    {
        [PreserveSig] int GetCount(out uint cProps);
        [PreserveSig] int GetAt(uint iProp, out PROPERTYKEY pkey);
        [PreserveSig] int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
    }

    [ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IActivateAudioInterfaceCompletionHandler
    {
        void ActivateCompleted(IActivateAudioInterfaceAsyncOperation activateOperation);
    }

    [ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IActivateAudioInterfaceAsyncOperation
    {
        void GetActivateResult(out int activateResult, [MarshalAs(UnmanagedType.IUnknown)] out object activatedInterface);
    }

    [ComImport, Guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAgileObject { }

    [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioClient
    {
        [PreserveSig] int Initialize(int shareMode, uint streamFlags, long hnsBufferDuration, long hnsPeriodicity, ref WAVEFORMATEX pFormat, IntPtr audioSessionGuid);
        [PreserveSig] int GetBufferSize(out uint pNumBufferFrames);
        [PreserveSig] int GetStreamLatency(out long phnsLatency);
        [PreserveSig] int GetCurrentPadding(out uint pNumPaddingFrames);
        [PreserveSig] int IsFormatSupported(int shareMode, ref WAVEFORMATEX pFormat, out IntPtr ppClosestMatch);
        [PreserveSig] int GetMixFormat(out IntPtr ppDeviceFormat);
        [PreserveSig] int GetDevicePeriod(out long phnsDefaultDevicePeriod, out long phnsMinimumDevicePeriod);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr eventHandle);
        [PreserveSig] int GetService(ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object ppv);
    }

    [ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioCaptureClient
    {
        [PreserveSig] int GetBuffer(out IntPtr ppData, out uint pNumFramesToRead, out uint pdwFlags, out ulong pu64DevicePosition, out ulong pu64QPCPosition);
        [PreserveSig] int ReleaseBuffer(uint numFramesRead);
        [PreserveSig] int GetNextPacketSize(out uint pNumFramesInNextPacket);
    }

    private sealed class ActivationHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject
    {
        public readonly TaskCompletionSource<object> Tcs = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation op)
        {
            try
            {
                op.GetActivateResult(out int hr, out object obj);
                if (hr < 0) Tcs.TrySetException(Marshal.GetExceptionForHR(hr) ?? new COMException("Activate failed", hr));
                else Tcs.TrySetResult(obj);
            }
            catch (Exception ex)
            {
                Tcs.TrySetException(ex);
            }
        }
    }

    [DllImport("Mmdevapi.dll", ExactSpelling = true)]
    private static extern int ActivateAudioInterfaceAsync(
        [MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
        ref Guid riid,
        IntPtr activationParams,
        IActivateAudioInterfaceCompletionHandler completionHandler,
        out IActivateAudioInterfaceAsyncOperation activationOperation);

    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern int PropVariantClear(ref PROPVARIANT pvar);
}

internal static class AudioClientExtensions
{
    public static int InitializeRaw(this object audioClient, int shareMode, uint streamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr pFormat, IntPtr audioSessionGuid)
    {
        // Invoke slot 3 of IAudioClient via QI on matching IID.
        var raw = (IAudioClientInitRaw)audioClient;
        return raw.Initialize(shareMode, streamFlags, hnsBufferDuration, hnsPeriodicity, pFormat, audioSessionGuid);
    }

    [ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioClientInitRaw
    {
        [PreserveSig] int Initialize(int shareMode, uint streamFlags, long hnsBufferDuration, long hnsPeriodicity, IntPtr pFormat, IntPtr audioSessionGuid);
    }
}
