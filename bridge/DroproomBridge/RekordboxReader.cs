using System.Diagnostics;
using System.Globalization;
using System.Text.RegularExpressions;

namespace DroproomBridge;

/// <summary>
/// Strictly read-only reader for the rekordbox window (tested on 7.3.0, Windows 11 and macOS 27), over the interface every system
/// has for screen readers. Never invokes buttons, toggles, sets values, focuses, or sends input.
/// rekordbox (JUCE) does not announce changed values on either system, so this reader asks again and again, in three tiers
/// (fast/medium/slow), and looks at the whole window again in the background when something was rearranged.
/// This file is the part for every system. RekordboxReader.Windows.cs and RekordboxReader.Mac.cs talk to the system: both show the
/// same controls with the same help texts at the same places.
/// </summary>
public sealed partial class RekordboxReader : IDisposable
{
    private const double MediumIntervalMs = 120.0;   // ~8.3 Hz: EQ/STEM, CFX, FX depth, elapsed whole
    private const double SlowIntervalMs = 600.0;     // ~1.7 Hz: titles, BPM, Beat Sync
    private const double MetaIntervalMs = 1200.0;    // ~0.8 Hz: top-bar toggles, layout/mode, FX/CFX names, remaining check
    private const double FirstRescanDelayMs = 1500.0;
    private const double KeepReportingMs = 1500.0;   // an unchanged time is repeated this long: it proves that the deck stopped
    private const double WindowIntervalMs = 100.0;   // 10 Hz: where the window is
    private const int LooksForMissing = 5;           // so often the window is searched for controls that should be there
    private const double RepairDelayMs = 1200.0;     // a control does not answer any more: look at the window again, but less and less
    private const double MostRepairDelayMs = 60_000.0; // often while that does not help

    private readonly Action<RbMsg> _onRbDelta;
    private readonly Action<RekordboxStatus> _onStatus;
    private readonly Action<WindowMsg> _onWindow;
    private readonly Action<int, string, string, double, double, double> _onDeckTrackChanged;

    private readonly CancellationTokenSource _cts = new();
    private readonly AutoResetEvent _scanTrigger = new(false);
    private readonly Thread _pollThread;
    private readonly Thread _scanThread;
    private readonly object _stateLock = new();

    private ControlMap? _activeMap;
    private ControlMap? _pendingMap;
    private volatile IntPtr _targetHwnd;
    private volatile int _targetPid;
    private volatile bool _scanRequested;
    private volatile bool _windowMinimized;
    private bool _disposed;

    // Latest full state snapshot (protected by _stateLock).
    private RekordboxStatus _status = new(false, null, null, false, null, null, null, null, "Open rekordbox to connect.");
    private WindowMsg? _lastWindow;
    private readonly DeckState[] _decks = [new(), new()];
    private readonly MixerState _mixer = new();
    private readonly string[] _lastLookupKey = ["", ""];
    private readonly double[] _lookupDueMs = [double.PositiveInfinity, double.PositiveInfinity];
    private volatile bool _lookupAgain;
    private int _looksLeft = LooksForMissing;
    private bool _rearranged;                        // a panel was opened or closed, and the window has not been looked at since
    private ulong _known;                            // the controls that were there before (ControlMap.Found)
    private readonly int[] _silentRounds = new int[4]; // rounds in a row in which a control did not answer, for each tier
    private readonly bool[] _bpmSilent = new bool[2];
    private double _repairDelayMs = RepairDelayMs;
    private bool? _fxVisible;

    // Pending coalesced delta for 60 Hz output cap.
    private RbDeckDelta[] _pendingDecks = [new(), new()];
    private RbMixerDelta _pendingMixer = new();
    private double _lastEmitMs;

    public RekordboxStatus CurrentStatus { get { lock (_stateLock) return _status; } }
    public WindowMsg? CurrentWindow { get { lock (_stateLock) return _lastWindow; } }

    public RekordboxReader(
        Action<RbMsg> onRbDelta,
        Action<RekordboxStatus> onStatus,
        Action<WindowMsg> onWindow,
        Action<int, string, string, double, double, double> onDeckTrackChanged)
    {
        _onRbDelta = onRbDelta;
        _onStatus = onStatus;
        _onWindow = onWindow;
        _onDeckTrackChanged = onDeckTrackChanged;

        _pollThread = new Thread(PollThreadMain) { Name = "DroproomPoll", IsBackground = true };
        _scanThread = new Thread(ScanThreadMain) { Name = "DroproomScan", IsBackground = true };
        PrepareThread(_pollThread);
        PrepareThread(_scanThread);
    }

    public void Start()
    {
        _scanThread.Start();
        _pollThread.Start();
    }

    public RbMsg GetFullSnapshot()
    {
        lock (_stateLock)
        {
            var d0 = _decks[0].ToFullDelta();
            var d1 = _decks[1].ToFullDelta();
            var mx = _mixer.ToFullDelta();
            return new RbMsg
            {
                Type = "rb",
                Full = true,
                Decks = [d0, d1],
                Mixer = mx.IsEmpty ? null : mx
            }.Stamp();
        }
    }

    /// <summary>The library changed: look up the loaded tracks once more.</summary>
    public void LookupAgain() => _lookupAgain = true;

    private void RequestScan()
    {
        _scanRequested = true;
        _scanTrigger.Set();
    }

    // ───────────── Poll Thread ─────────────

    private void PollThreadMain()
    {
        double nextFastMs = Clock.NowMs();
        double nextMedMs = nextFastMs;
        double nextSlowMs = nextFastMs;
        double nextMetaMs = nextFastMs;
        double nextWinMs = nextFastMs;
        double nextProcMs = nextFastMs;

        string? procVersion = null;
        int currentPid = 0;
        IntPtr currentHwnd = IntPtr.Zero;
        double lastRescanTriggerMs = 0;
        double rescanDelayMs = FirstRescanDelayMs;

        try
        {
            while (!_cts.IsCancellationRequested)
            {
                using var round = new ReadRound();
                double now = Clock.NowMs();

                // Swap in any newly scanned ControlMap cleanly at tick boundary and dispose the old one.
                ControlMap? incoming = Interlocked.Exchange(ref _pendingMap, null);
                if (incoming is not null)
                {
                    ControlMap? old = _activeMap;
                    _activeMap = incoming;
                    old?.Dispose();
                    _known |= incoming.Found;
                    ForgetSilence();
                    rescanDelayMs = FirstRescanDelayMs;
                    // Force immediate full read of all tiers on the new control map.
                    nextFastMs = now;
                    nextMedMs = now;
                    nextSlowMs = now;
                    nextMetaMs = now;
                }

                // 1. Look for the rekordbox window. Once its controls can be read it is kept until it closes: dialogs and pop-ups of
                //    rekordbox can also be reported as its "main window" and must not throw everything away.
                bool windowGone = currentHwnd != IntPtr.Zero && !IsWindow(currentHwnd);
                bool windowFine = currentHwnd != IntPtr.Zero && !windowGone && _activeMap is { Readable: true } && _activeMap.Hwnd == currentHwnd;
                if (windowGone || (now >= nextProcMs && !windowFine))
                {
                    nextProcMs = now + 400.0;
                    var found = FindRekordboxProcess();
                    if (found.Pid != currentPid || found.Hwnd != currentHwnd)
                    {
                        currentPid = found.Pid;
                        currentHwnd = found.Hwnd;
                        procVersion = found.Version;
                        _targetPid = currentPid;
                        _targetHwnd = currentHwnd;

                        _activeMap?.Dispose();
                        _activeMap = null;
                        _looksLeft = LooksForMissing;
                        _known = 0;
                        _rearranged = false;
                        _fxVisible = null;
                        _repairDelayMs = RepairDelayMs;
                        ForgetSilence();
                        ResetDeckAndMixerState();

                        if (currentPid == 0)
                        {
                            UpdateStatus(false, null, null, false, null, null, null, null);
                        }
                        else if (currentHwnd == IntPtr.Zero)
                        {
                            UpdateStatus(true, procVersion, currentPid, false, null, null, null, null);
                        }
                        else
                        {
                            UpdateStatus(true, procVersion, currentPid, false, null, null, null, null);
                            lastRescanTriggerMs = now;
                            RequestScan();
                        }
                    }
                    else if (MayRead() != _status.Allowed)
                    {
                        // the owner has just allowed it (or taken it back)
                        UpdateStatus(_status.Running, _status.Version, _status.Pid, _status.Readable, _status.MixerVisible, _status.PcMasterOut, _status.Layout, _status.Mode);
                    }
                }

                // 2. Window rectangle & minimized state (10 Hz).
                if (currentHwnd != IntPtr.Zero && now >= nextWinMs)
                {
                    nextWinMs = now + WindowIntervalMs;
                    PollWindowRect(currentHwnd);
                }

                // 3. Read the known controls, each tier in its own rhythm.
                ControlMap? map = _activeMap;
                if (currentPid != 0 && currentHwnd != IntPtr.Zero && map is not null && map.Hwnd == currentHwnd)
                {
                    if (now >= nextFastMs)
                    {
                        nextFastMs = now + FastIntervalMs;
                        bool silent = false;
                        PollFastTier(map, now, ref silent);
                        CountSilence(0, silent);
                    }

                    if (now >= nextMedMs)
                    {
                        nextMedMs = now + MediumIntervalMs;
                        bool silent = false;
                        PollMediumTier(map, now, ref silent);
                        CountSilence(1, silent);
                    }

                    if (now >= nextSlowMs)
                    {
                        nextSlowMs = now + SlowIntervalMs;
                        bool silent = false;
                        PollSlowTier(map, now, ref silent);
                        CountSilence(2, silent);
                    }

                    if (now >= nextMetaMs)
                    {
                        nextMetaMs = now + MetaIntervalMs;
                        bool silent = false, structuralChange = false;
                        PollMetaTier(map, procVersion, currentPid, ref silent, ref structuralChange);
                        CountSilence(3, silent);
                        if (structuralChange)
                        {
                            _rearranged = true;
                            _looksLeft = LooksForMissing;
                            _known = 0; // what has gone with its panel is not missed
                        }
                    }

                    if (_rearranged && now - lastRescanTriggerMs >= 800.0)
                    {
                        _rearranged = false;
                        lastRescanTriggerMs = now;
                        RequestScan();
                    }
                    else if (_looksLeft > 0 && now - lastRescanTriggerMs >= 1200.0 && IsMissingControls(map))
                    {
                        // rekordbox has just been started, a deck that was empty got its BPM display with the first track, or the last
                        // look came while rekordbox was busy
                        if (--_looksLeft == 0) _known = map.Found;
                        lastRescanTriggerMs = now;
                        RequestScan();
                    }
                    else if (HasSilentControl())
                    {
                        // rekordbox throws controls away and makes them anew, and the old ones never answer again
                        if (!_windowMinimized && now - lastRescanTriggerMs >= _repairDelayMs)
                        {
                            _repairDelayMs = Math.Min(MostRepairDelayMs, _repairDelayMs * 2.0);
                            _looksLeft = Math.Max(_looksLeft, 2);
                            lastRescanTriggerMs = now;
                            ForgetSilence();
                            RequestScan();
                        }
                    }
                    else if (now - lastRescanTriggerMs >= 10_000.0)
                    {
                        _repairDelayMs = RepairDelayMs;
                    }

                    FlushPendingDelta(now);
                }
                else if (currentPid != 0 && currentHwnd != IntPtr.Zero && map is null && !_windowMinimized && now - lastRescanTriggerMs >= rescanDelayMs)
                {
                    // a scan costs rekordbox time, so do not insist while it is busy
                    lastRescanTriggerMs = now;
                    rescanDelayMs = Math.Min(10_000.0, rescanDelayMs * 1.6);
                    RequestScan();
                }

                // Sleep cleanly until the next scheduled tier (<= 15 ms granularity).
                double nextWake = Math.Min(Math.Min(nextFastMs, nextWinMs), nextProcMs);
                int sleepMs = (int)Math.Clamp(nextWake - Clock.NowMs(), 2.0, 20.0);
                if (_cts.Token.WaitHandle.WaitOne(sleepMs)) break;
            }
        }
        finally
        {
            _activeMap?.Dispose();
            _activeMap = null;
            Interlocked.Exchange(ref _pendingMap, null)?.Dispose();
        }
    }

    private bool IsMissingControls(ControlMap map)
    {
        if (!map.Complete || (_known & ~map.Found) != 0) return true;
        for (int d = 0; d < 2; d++) if ((map.Decks[d].Bpm is null || _bpmSilent[d]) && _decks[d].Loaded == true) return true;
        return false;
    }

    private void CountSilence(int tier, bool silent) => _silentRounds[tier] = silent ? _silentRounds[tier] + 1 : 0;

    /// <summary>One missing answer is nothing: rekordbox may be busy. Every tier counts for itself, because most rounds only read the first.</summary>
    private bool HasSilentControl() => _silentRounds[0] >= 3 || _silentRounds[1] >= 3 || _silentRounds[2] >= 2 || _silentRounds[3] >= 2;

    private void ForgetSilence()
    {
        Array.Clear(_silentRounds);
        Array.Clear(_bpmSilent);
    }

    private void PollWindowRect(IntPtr hwnd)
    {
        bool minimized = IsMinimized(hwnd);
        bool wasMin = _windowMinimized;
        _windowMinimized = minimized;

        // If the window just un-minimized and we don't have a valid map yet, trigger a scan.
        if (wasMin && !minimized && (_activeMap is null || !_activeMap.Readable))
        {
            RequestScan();
        }

        int x = 0, y = 0, w = 0, h = 0;
        if (!minimized && TryGetWindowBox(hwnd, out Box r))
        {
            x = r.X;
            y = r.Y;
            w = r.W;
            h = r.H;
        }

        var msg = new WindowMsg("window", hwnd.ToInt64(), x, y, w, h, minimized);
        bool changed;
        lock (_stateLock)
        {
            changed = _lastWindow is null ||
                      _lastWindow.Hwnd != msg.Hwnd ||
                      _lastWindow.X != msg.X ||
                      _lastWindow.Y != msg.Y ||
                      _lastWindow.W != msg.W ||
                      _lastWindow.H != msg.H ||
                      _lastWindow.Minimized != msg.Minimized;
            if (changed) _lastWindow = msg;
        }
        if (changed) _onWindow(msg);
    }

    private void PollFastTier(ControlMap map, double nowMs, ref bool silent)
    {
        // Crossfader
        if (map.Crossfader is not null)
        {
            if (TryReadRange(map.Crossfader, out double raw))
            {
                double v = Normalization.Crossfader(raw, map.Crossfader.Min, map.Crossfader.Max);
                SetMixerValue(ref _mixer.Crossfader, v, (d, val) => d.Crossfader = val);
            }
            else silent = true;
        }

        // Channel faders + elapsed time (tenths-first optimization)
        for (int d = 0; d < 2; d++)
        {
            var dm = map.Decks[d];
            if (dm.Fader is not null)
            {
                if (TryReadRange(dm.Fader, out double raw))
                {
                    double v = Normalization.Fader(raw, dm.Fader.Min, dm.Fader.Max);
                    SetDeckValue(d, ref _decks[d].Fader, v, (delta, val) => delta.Fader = val);
                }
                else silent = true;
            }

            if (!ReadElapsed(d, dm, checkWhole: false)) silent = true;
        }
    }

    /// <summary>
    /// Whole seconds and tenths are two separate labels. If the tenths change while the seconds are being read, the two may not belong
    /// together, so they are read again. The reading counts from the moment the tenths were first seen.
    /// </summary>
    private bool ReadElapsed(int d, DeckControlSet dm, bool checkWhole)
    {
        if (dm.ElapsedTenths is null || dm.ElapsedWhole is null) return true;
        var st = _decks[d];
        if (!TryReadValueString(dm.ElapsedTenths, out string? tenths)) return false;
        double readMs = Clock.NowMs();
        if (checkWhole || st.LastElapsedWhole is null || tenths != st.LastElapsedTenths)
        {
            for (int attempt = 0; attempt < 3; attempt++)
            {
                if (!TryReadValueString(dm.ElapsedWhole, out string? whole)) return false;
                if (!TryReadValueString(dm.ElapsedTenths, out string? again)) return false;
                st.LastElapsedWhole = whole;
                if (again == tenths) break;
                tenths = again;
                readMs = Clock.NowMs();
            }
            st.LastElapsedTenths = tenths;
        }
        if (Normalization.TryParseTimeSeconds(st.LastElapsedWhole, tenths, out double seconds, out _)) ReportElapsed(d, seconds, readMs);
        return true;
    }

    private void ReportElapsed(int d, double seconds, double readMs)
    {
        lock (_stateLock)
        {
            var st = _decks[d];
            st.ElapsedReadMs = readMs;
            bool moved = st.Elapsed is not double last || Math.Abs(last - seconds) >= 0.04;
            if (moved) { st.Elapsed = seconds; st.LastMoveMs = readMs; }
            else if (readMs - st.LastMoveMs > KeepReportingMs) return;
            _pendingDecks[d].Elapsed = seconds;
            _pendingDecks[d].ElapsedReadMs = readMs;
        }
    }

    private void ReadRemaining(int d, DeckControlSet dm)
    {
        if (dm.RemainingWhole is not null && dm.RemainingTenths is not null &&
            TryReadValueString(dm.RemainingWhole, out string? rw) &&
            TryReadValueString(dm.RemainingTenths, out string? rt) &&
            Normalization.TryParseTimeSeconds(rw, rt, out double remSec, out _))
        {
            SetDeckValue(d, ref _decks[d].Remaining, remSec, (delta, val) => delta.Remaining = val, eps: 0.04);
        }
    }

    private void PollMediumTier(ControlMap map, double nowMs, ref bool silent)
    {
        // FX depth
        if (map.FxDepth is not null)
        {
            if (TryReadRange(map.FxDepth, out double raw))
            {
                double v = Normalization.FxDepth(raw, map.FxDepth.Min, map.FxDepth.Max);
                SetMixerValue(ref _mixer.FxDepth, v, (delta, val) => delta.FxDepth = val);
            }
            else silent = true;
        }

        for (int d = 0; d < 2; d++)
        {
            var dm = map.Decks[d];

            if (dm.Hi is not null)
            {
                if (TryReadRange(dm.Hi, out double raw))
                {
                    double v = Normalization.Eq(raw, dm.Hi.Min, dm.Hi.Max);
                    SetDeckValue(d, ref _decks[d].Hi, v, (delta, val) => delta.Hi = val);
                }
                else silent = true;
            }

            if (dm.Mid is not null)
            {
                if (TryReadRange(dm.Mid, out double raw))
                {
                    double v = Normalization.Eq(raw, dm.Mid.Min, dm.Mid.Max);
                    SetDeckValue(d, ref _decks[d].Mid, v, (delta, val) => delta.Mid = val);
                }
                else silent = true;
            }

            if (dm.Low is not null)
            {
                if (TryReadRange(dm.Low, out double raw))
                {
                    double v = Normalization.Eq(raw, dm.Low.Min, dm.Low.Max);
                    SetDeckValue(d, ref _decks[d].Low, v, (delta, val) => delta.Low = val);
                }
                else silent = true;
            }

            if (dm.Cfx is not null)
            {
                if (TryReadRange(dm.Cfx, out double raw))
                {
                    double v = Normalization.Cfx(raw, dm.Cfx.Min, dm.Cfx.Max);
                    SetDeckValue(d, ref _decks[d].Cfx, v, (delta, val) => delta.Cfx = val);
                }
                else silent = true;
            }

            // a hot cue can jump by whole seconds: then only the other label changes
            if (!ReadElapsed(d, dm, checkWhole: true)) silent = true;
        }
    }

    private void PollSlowTier(ControlMap map, double nowMs, ref bool silent)
    {
        if (_lookupAgain)
        {
            _lookupAgain = false;
            for (int d = 0; d < 2; d++) if (_lastLookupKey[d].Length > 0) _lookupDueMs[d] = nowMs;
        }
        for (int d = 0; d < 2; d++)
        {
            var dm = map.Decks[d];

            // Title & loaded status
            bool titleChanged = false;
            if (dm.Title is not null)
            {
                if (TryReadValueString(dm.Title, out string? titleRaw))
                {
                    string title = (titleRaw ?? "").Trim();
                    bool loaded = !string.IsNullOrEmpty(title) && !title.Equals("Not Loaded.", StringComparison.OrdinalIgnoreCase);
                    string cleanTitle = loaded ? title : "";

                    if (_decks[d].Loaded != loaded || _decks[d].Title != cleanTitle)
                    {
                        titleChanged = true;
                        _looksLeft = LooksForMissing;
                        ForgetTrack(d);
                        SetDeckBool(d, ref _decks[d].Loaded, loaded, (delta, val) => delta.Loaded = val);
                        SetDeckString(d, ref _decks[d].Title, cleanTitle, (delta, val) => delta.Title = val);
                        _decks[d].SettleUntilMs = nowMs + 1500.0;
                    }
                }
                else silent = true;
            }

            // The labels of a new track do not all change at the same moment, so they are read for a while longer.
            if (titleChanged || _decks[d].Artist is null || nowMs < _decks[d].SettleUntilMs)
            {
                if (dm.Artist is not null)
                {
                    if (TryReadValueString(dm.Artist, out string? artistRaw))
                    {
                        string artist = _decks[d].Loaded == true ? (artistRaw ?? "").Trim() : "";
                        SetDeckString(d, ref _decks[d].Artist, artist, (delta, val) => delta.Artist = val);
                    }
                    else silent = true;
                }
                if (dm.Key is not null)
                {
                    if (TryReadTextOrName(dm.Key, out string? keyRaw))
                    {
                        string key = _decks[d].Loaded == true ? (keyRaw ?? "").Trim() : "";
                        SetDeckString(d, ref _decks[d].Key, key, (delta, val) => delta.Key = val);
                    }
                    else silent = true;
                }
                ReadRemaining(d, dm);
            }
            if (dm.TrackBpm is not null)
            {
                if (!TryReadValueString(dm.TrackBpm, out string? tbRaw)) silent = true;
                else if (double.TryParse(tbRaw?.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out double tb) && tb > 20 && tb < 300)
                {
                    SetDeckValue(d, ref _decks[d].TrackBpm, Protocol.Round2(tb), (delta, val) => delta.TrackBpm = val, eps: 0.005);
                }
            }

            // Current BPM (tempo fader applied)
            if (dm.Bpm is not null)
            {
                _bpmSilent[d] = !TryReadValueString(dm.Bpm, out string? bpmRaw);
                if (!_bpmSilent[d])
                {
                    if (double.TryParse(bpmRaw?.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out double bpm) && bpm > 20 && bpm < 300)
                    {
                        SetDeckValue(d, ref _decks[d].Bpm, Protocol.Round2(bpm), (delta, val) => delta.Bpm = val, eps: 0.005);
                    }
                }
                else if (_decks[d].Loaded == true) silent = true; // an empty deck has no BPM display
            }

            // Beat Sync toggle
            if (dm.BeatSync is not null)
            {
                if (TryReadToggle(dm.BeatSync, out bool sync))
                {
                    SetDeckBool(d, ref _decks[d].Sync, sync, (delta, val) => delta.Sync = val);
                }
                else silent = true;
            }

            // Pads (only if toggleable pads were discovered)
            if (dm.Pads is { Length: 8 })
            {
                double[] pads = new double[8];
                bool ok = true;
                for (int i = 0; i < 8; i++)
                {
                    if (TryReadToggle(dm.Pads[i], out bool on)) pads[i] = on ? 1.0 : 0.0;
                    else { ok = false; break; }
                }
                if (ok) SetDeckPads(d, pads);
            }

            LookUpTrackIfNeeded(d, dm, nowMs);
        }
    }

    private void PollMetaTier(ControlMap map, string? version, int pid, ref bool silent, ref bool structuralChange)
    {
        bool? mixerVisible = _status.MixerVisible;
        bool? pcMasterOut = _status.PcMasterOut;
        string? layout = _status.Layout;
        string? mode = _status.Mode;

        if (map.MixerVisibleToggle is not null)
        {
            if (TryReadToggle(map.MixerVisibleToggle, out bool mv))
            {
                if (mixerVisible is not null && mixerVisible != mv) structuralChange = true;
                mixerVisible = mv;
            }
            else silent = true;
        }
        else
        {
            // Fallback inference if the toggle wasn't found.
            mixerVisible = map.Crossfader is not null || map.Decks[0].Fader is not null;
        }

        if (map.PcMasterOutToggle is not null)
        {
            if (TryReadToggle(map.PcMasterOutToggle, out bool pmo)) pcMasterOut = pmo;
            else silent = true;
        }

        // the filter knobs are in this panel: they come and go with it
        if (map.FxVisibleToggle is not null)
        {
            if (TryReadToggle(map.FxVisibleToggle, out bool fx))
            {
                if (_fxVisible is not null && _fxVisible != fx) structuralChange = true;
                _fxVisible = fx;
            }
            else silent = true;
        }

        if (map.LayoutCombo is not null)
        {
            if (!TryReadValueString(map.LayoutCombo, out string? lay)) silent = true;
            else if (!string.IsNullOrWhiteSpace(lay))
            {
                string trimmed = lay.Trim();
                if (layout is not null && layout != trimmed) structuralChange = true;
                layout = trimmed;
            }
        }

        if (map.ModeCombo is not null)
        {
            if (!TryReadValueString(map.ModeCombo, out string? md)) silent = true;
            else if (!string.IsNullOrWhiteSpace(md))
            {
                string trimmed = md.Trim();
                if (mode is not null && mode != trimmed) structuralChange = true;
                mode = trimmed;
            }
        }

        if (map.FxButton is not null && TryReadName(map.FxButton, out string? fxName) && !string.IsNullOrWhiteSpace(fxName))
        {
            SetMixerString(ref _mixer.FxName, fxName.Trim(), (delta, val) => delta.FxName = val);
            if (map.FxButtonHasToggle && TryReadToggle(map.FxButton, out bool fxOn))
            {
                SetMixerBool(ref _mixer.FxOn, fxOn, (delta, val) => delta.FxOn = val);
            }
        }

        if (map.CfxButton is not null && TryReadName(map.CfxButton, out string? cfxName) && !string.IsNullOrWhiteSpace(cfxName))
        {
            SetMixerString(ref _mixer.CfxName, cfxName.Trim(), (delta, val) => delta.CfxName = val);
        }

        for (int d = 0; d < 2; d++) ReadRemaining(d, map.Decks[d]);

        // If Mixer panel is toggled ON but our cached map has no fader/crossfader yet, trigger a rescan.
        if (mixerVisible == true && map.Crossfader is null && map.Decks[0].Fader is null)
        {
            structuralChange = true;
        }

        UpdateStatus(true, version, pid, map.Readable, mixerVisible, pcMasterOut, layout, mode);
    }

    /// <summary>Values that cannot be read for the new track must not keep the numbers of the old one.</summary>
    private void ForgetTrack(int d)
    {
        lock (_stateLock)
        {
            var st = _decks[d];
            st.Artist = st.Key = null;
            st.Bpm = st.TrackBpm = 0.0;
            st.Elapsed = st.Remaining = null;
            st.LastElapsedWhole = null;
            _pendingDecks[d].Bpm = _pendingDecks[d].TrackBpm = 0.0;
        }
    }

    private void LookUpTrackIfNeeded(int d, DeckControlSet dm, double nowMs)
    {
        var st = _decks[d];
        string key = st.Loaded == true && !string.IsNullOrEmpty(st.Title) ? $"{st.Title}\0{st.Artist}" : "";
        if (key != _lastLookupKey[d])
        {
            _lastLookupKey[d] = key;
            _lookupDueMs[d] = nowMs + (key.Length == 0 ? 0.0 : 350.0); // until the other labels have followed the title
        }
        if (nowMs < _lookupDueMs[d]) return;
        if ((dm.Bpm is null || _bpmSilent[d]) && key.Length > 0 && _looksLeft > 0) return; // the tempo helps to tell two versions apart, and its display is being looked for
        _lookupDueMs[d] = double.PositiveInfinity;

        ReadElapsed(d, dm, checkWhole: true);
        ReadRemaining(d, dm);
        double duration = (st.Elapsed ?? 0.0) + (st.Remaining ?? 0.0);
        double original = st.TrackBpm is > 0.0 ? st.TrackBpm.Value : st.Bpm ?? 0.0;
        double tempo = st.Bpm is > 0.0 && st.TrackBpm is > 0.0 ? st.Bpm.Value / st.TrackBpm.Value : 1.0;
        FlushPendingDelta(nowMs, force: true); // the app must know the title before the analysis arrives
        _onDeckTrackChanged(d, st.Title ?? "", st.Artist ?? "", duration, original, tempo);
    }

    private void UpdateStatus(bool running, string? version, int? pid, bool readable, bool? mixerVisible, bool? pcMasterOut, string? layout, string? mode)
    {
        bool? allowed = MayRead();
        string? problem = ComputeProblem(running, readable, mixerVisible, NeedsPcMasterOut ? pcMasterOut : null, mode, _windowMinimized, allowed);
        var next = new RekordboxStatus(running, version, pid, readable, mixerVisible, pcMasterOut, layout, mode, problem, allowed);
        bool changed;
        lock (_stateLock)
        {
            changed = next != _status;
            if (changed) _status = next;
        }
        if (changed) _onStatus(next);
    }

    public static string? ComputeProblem(bool running, bool readable, bool? mixerVisible, bool? pcMasterOut, string? mode, bool minimized, bool? allowed = null)
    {
        if (!running) return "Open rekordbox in Performance mode.";
        if (allowed == false) return "Allow Droproom to read rekordbox: System Settings, Privacy & Security, Accessibility.";
        if (!readable)
        {
            return minimized
                ? "Restore the rekordbox window so Droproom can read its controls."
                : "Could not read rekordbox controls; make sure the main window is open.";
        }
        if (!string.IsNullOrEmpty(mode) && !mode.Equals("PERFORMANCE", StringComparison.OrdinalIgnoreCase))
            return $"Switch rekordbox from {mode} to PERFORMANCE mode.";
        if (mixerVisible == false && pcMasterOut == false)
            return "Show the Mixer panel and turn on PC MASTER OUT in rekordbox.";
        if (mixerVisible == false)
            return "Show the Mixer panel in rekordbox so faders, EQ and crossfader can be read.";
        if (pcMasterOut == false)
            return "Turn on PC MASTER OUT in rekordbox (top right) for clean audio.";
        return null;
    }

    // ───────────── Delta Tracking & Coalescing ─────────────

    private void SetDeckValue(int d, ref double? field, double value, Action<RbDeckDelta, double> setDelta, double eps = 0.0005)
    {
        lock (_stateLock)
        {
            if (field is double cur && Math.Abs(cur - value) < eps) return;
            field = value;
            setDelta(_pendingDecks[d], value);
        }
    }

    private void SetDeckBool(int d, ref bool? field, bool value, Action<RbDeckDelta, bool> setDelta)
    {
        lock (_stateLock)
        {
            if (field == value) return;
            field = value;
            setDelta(_pendingDecks[d], value);
        }
    }

    private void SetDeckString(int d, ref string? field, string value, Action<RbDeckDelta, string> setDelta)
    {
        lock (_stateLock)
        {
            if (string.Equals(field, value, StringComparison.Ordinal)) return;
            field = value;
            setDelta(_pendingDecks[d], value);
        }
    }

    private void SetDeckPads(int d, double[] pads)
    {
        lock (_stateLock)
        {
            if (_decks[d].Pads is double[] cur && cur.Length == pads.Length)
            {
                bool same = true;
                for (int i = 0; i < pads.Length; i++)
                {
                    if (Math.Abs(cur[i] - pads[i]) >= 0.01) { same = false; break; }
                }
                if (same) return;
            }
            _decks[d].Pads = pads;
            _pendingDecks[d].Pads = (double[])pads.Clone();
        }
    }

    private void SetMixerValue(ref double? field, double value, Action<RbMixerDelta, double> setDelta, double eps = 0.0005)
    {
        lock (_stateLock)
        {
            if (field is double cur && Math.Abs(cur - value) < eps) return;
            field = value;
            setDelta(_pendingMixer, value);
        }
    }

    private void SetMixerBool(ref bool? field, bool value, Action<RbMixerDelta, bool> setDelta)
    {
        lock (_stateLock)
        {
            if (field == value) return;
            field = value;
            setDelta(_pendingMixer, value);
        }
    }

    private void SetMixerString(ref string? field, string value, Action<RbMixerDelta, string> setDelta)
    {
        lock (_stateLock)
        {
            if (string.Equals(field, value, StringComparison.Ordinal)) return;
            field = value;
            setDelta(_pendingMixer, value);
        }
    }

    private void ResetDeckAndMixerState()
    {
        lock (_stateLock)
        {
            for (int i = 0; i < 2; i++)
            {
                _decks[i].Reset();
                _lastLookupKey[i] = "";
                _lookupDueMs[i] = double.PositiveInfinity;
                _pendingDecks[i] = new RbDeckDelta();
            }
            _mixer.Reset();
            _pendingMixer = new RbMixerDelta();
        }
    }

    private void FlushPendingDelta(double nowMs, bool force = false)
    {
        if (!force && nowMs - _lastEmitMs < MinEmitIntervalMs) return;

        RbMsg? msg = null;
        lock (_stateLock)
        {
            if (_pendingDecks[0].IsEmpty && _pendingDecks[1].IsEmpty && _pendingMixer.IsEmpty)
                return;

            msg = new RbMsg
            {
                Type = "rb",
                Decks = [_pendingDecks[0], _pendingDecks[1]],
                Mixer = _pendingMixer.IsEmpty ? null : _pendingMixer
            };
            _pendingDecks = [new(), new()];
            _pendingMixer = new();
        }

        _lastEmitMs = nowMs;
        _onRbDelta(msg.Stamp());
    }

    // ───────────── Background scan of the whole window ─────────────

    private void ScanThreadMain()
    {
        Scanner? scanner = null;
        try
        {
            scanner = new Scanner();
            while (!_cts.IsCancellationRequested)
            {
                WaitHandle.WaitAny([_scanTrigger, _cts.Token.WaitHandle]);
                if (_cts.IsCancellationRequested) break;
                if (!_scanRequested) continue;
                _scanRequested = false;

                IntPtr hwnd = _targetHwnd;
                if (hwnd == IntPtr.Zero || !IsWindow(hwnd) || IsMinimized(hwnd)) continue;

                try
                {
                    using var round = new ReadRound();
                    long started = ReadStats.Start();
                    var map = ScanWindow(scanner, hwnd);
                    ReadStats.Scan(started);
                    if (map is not null)
                    {
                        var stale = Interlocked.Exchange(ref _pendingMap, map);
                        stale?.Dispose();
                    }
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine($"[reader] background scan error: {ex.Message}");
                }
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[reader] fatal scan thread init error: {ex.Message}");
        }
        finally
        {
            scanner?.Dispose();
        }
    }

    private static ControlMap? ScanWindow(Scanner scanner, IntPtr hwnd)
    {
        var items = scanner.Read(hwnd, out int winW, out int winH);
        if (items is null) return null;
        var owned = new List<Element>();
        var map = BuildControlMap(hwnd, winW, winH, winW * 0.5, items, owned);
        // Release all elements we didn't retain in the ControlMap.
        var keptSet = new HashSet<Element>(owned, ReferenceEqualityComparer.Instance);
        foreach (var item in items)
        {
            if (!keptSet.Contains(item.Element)) Release(item.Element);
        }
        if (map.Readable) return map;
        map.Dispose(); // still starting: there is a window, but nothing in it that is known
        return null;
    }

    private static ControlMap BuildControlMap(
        IntPtr hwnd,
        int winW,
        int winH,
        double winCenterX,
        List<ScannedItem> items,
        List<Element> kept)
    {
        var map = new ControlMap(hwnd);

        Element Keep(ScannedItem item)
        {
            kept.Add(item.Element);
            map.TrackOwned(item.Element);
            return item.Element;
        }

        RangeControl KeepRange(ScannedItem item, double defMin, double defMax)
        {
            double min = item.Max > item.Min ? item.Min : defMin;
            double max = item.Max > item.Min ? item.Max : defMax;
            return new RangeControl(Keep(item), min, max);
        }

        // 1. Top bar status & mode controls
        foreach (var it in items)
        {
            if (it.Help1.Equals("PC MASTER OUT:", StringComparison.OrdinalIgnoreCase) && it.HasToggle)
                map.PcMasterOutToggle ??= Keep(it);
            else if (it.Help1.Equals("Show/Hide Mixer panel", StringComparison.OrdinalIgnoreCase) && it.HasToggle)
                map.MixerVisibleToggle ??= Keep(it);
            else if (it.Help1.Equals("Show/Hide FX panel", StringComparison.OrdinalIgnoreCase) && it.HasToggle)
                map.FxVisibleToggle ??= Keep(it);
            else if (it.Help1.Equals("Change layout:", StringComparison.OrdinalIgnoreCase))
                map.LayoutCombo ??= Keep(it);
            else if (it.Help1.StartsWith("Change EXPORT/PERFORMANCE", StringComparison.OrdinalIgnoreCase))
                map.ModeCombo ??= Keep(it);
            else if (it.Help1.Equals("CFX On/Off button:", StringComparison.OrdinalIgnoreCase))
                map.CfxButton ??= Keep(it);
        }

        // 2. Crossfader & Channel Faders (also define mixer split X)
        var crossfaderItem = items.FirstOrDefault(i => i.Kind == Kind.Slider && i.Help1.StartsWith("CROSSFADER", StringComparison.OrdinalIgnoreCase));
        if (crossfaderItem is not null)
            map.Crossfader = KeepRange(crossfaderItem, -10.0, 10.0);

        double mixerSplitX = crossfaderItem is not null ? crossfaderItem.Cx : winCenterX;

        var chFaders = items
            .Where(i => i.Kind == Kind.Slider && i.Help1.StartsWith("Channel Fader", StringComparison.OrdinalIgnoreCase))
            .OrderBy(i => i.Cx)
            .ToList();

        double[] deckStripX = [mixerSplitX - 35.0, mixerSplitX + 35.0];
        if (chFaders.Count == 2)
        {
            map.Decks[0].Fader = KeepRange(chFaders[0], 0, 100);
            map.Decks[1].Fader = KeepRange(chFaders[1], 0, 100);
            deckStripX[0] = chFaders[0].Cx;
            deckStripX[1] = chFaders[1].Cx;
            mixerSplitX = (chFaders[0].Cx + chFaders[1].Cx) * 0.5;
        }
        else if (chFaders.Count == 4)
        {
            // 4-deck layout orders channels 3, 1, 2, 4 from left to right.
            map.Decks[0].Fader = KeepRange(chFaders[1], 0, 100);
            map.Decks[1].Fader = KeepRange(chFaders[2], 0, 100);
            deckStripX[0] = chFaders[1].Cx;
            deckStripX[1] = chFaders[2].Cx;
            mixerSplitX = (chFaders[1].Cx + chFaders[2].Cx) * 0.5;
        }
        else if (chFaders.Count == 1)
        {
            int d = chFaders[0].Cx < mixerSplitX ? 0 : 1;
            map.Decks[d].Fader = KeepRange(chFaders[0], 0, 100);
            deckStripX[d] = chFaders[0].Cx;
        }

        // 3. EQ / STEM ISO knobs (High/Mid/Low or VOCAL/INST/DRUMS per channel)
        AssignEqSlot(items, "EQ/ISO (High) knob:", "STEM ISO (VOCAL) Knob:", deckStripX, mixerSplitX, (d, it) => map.Decks[d].Hi = KeepRange(it, -50, 50));
        AssignEqSlot(items, "EQ/ISO (Mid) knob:", "STEM ISO (INST) Knob:", deckStripX, mixerSplitX, (d, it) => map.Decks[d].Mid = KeepRange(it, -50, 50));
        AssignEqSlot(items, "EQ/ISO (Low) knob:", "STEM ISO (DRUMS) Knob:", deckStripX, mixerSplitX, (d, it) => map.Decks[d].Low = KeepRange(it, -50, 50));

        // 4. CFX (COLOR Knob (Channel):) — prefer matching adjacent '1' / '2' label, fallback to sorted order (3,1,2,4 or 1,2).
        var cfxKnobs = items
            .Where(i => i.Kind == Kind.Slider && i.Help1.StartsWith("COLOR Knob (Channel)", StringComparison.OrdinalIgnoreCase))
            .OrderBy(i => i.Cx)
            .ToList();

        if (cfxKnobs.Count > 0)
        {
            var label1 = items.FirstOrDefault(i => i.Kind == Kind.Text && i.Name == "1" && Math.Abs(i.Cy - cfxKnobs[0].Cy) < 25);
            var label2 = items.FirstOrDefault(i => i.Kind == Kind.Text && i.Name == "2" && Math.Abs(i.Cy - cfxKnobs[0].Cy) < 25);

            ScannedItem? cfx1 = label1 is not null
                ? cfxKnobs.FirstOrDefault(k => k.Rx > label1.Rx && k.Rx - label1.Rx < 100)
                : null;
            ScannedItem? cfx2 = label2 is not null
                ? cfxKnobs.FirstOrDefault(k => k.Rx > label2.Rx && k.Rx - label2.Rx < 100)
                : null;

            if (cfx1 is null && cfx2 is null)
            {
                if (cfxKnobs.Count >= 4) { cfx1 = cfxKnobs[1]; cfx2 = cfxKnobs[2]; }
                else if (cfxKnobs.Count == 2) { cfx1 = cfxKnobs[0]; cfx2 = cfxKnobs[1]; }
            }
            if (cfx1 is not null) map.Decks[0].Cfx = KeepRange(cfx1, 0, 1);
            if (cfx2 is not null) map.Decks[1].Cfx = KeepRange(cfx2, 0, 1);
        }

        // 5. FX Level/Depth & FX On/Off name
        var fxKnobs = items
            .Where(i => i.Kind == Kind.Slider && i.Help1.StartsWith("FX Level/Depth knob", StringComparison.OrdinalIgnoreCase))
            .OrderBy(i => i.Rx)
            .ToList();
        if (fxKnobs.Count > 0)
        {
            var primaryFx = fxKnobs[0];
            map.FxDepth = KeepRange(primaryFx, 0, 1);
            var fxBtn = items
                .Where(i => i.Kind == Kind.Button && i.Help1.StartsWith("FX On/Off button", StringComparison.OrdinalIgnoreCase))
                .OrderBy(i => Math.Abs(i.Rx - primaryFx.Rx) + Math.Abs(i.Ry - primaryFx.Ry))
                .FirstOrDefault();
            if (fxBtn is not null)
            {
                map.FxButton = Keep(fxBtn);
                map.FxButtonHasToggle = fxBtn.HasToggle;
            }
        }

        // 6. Per-deck controls (Deck 0 = left half, Deck 1 = right half)
        for (int d = 0; d < 2; d++)
        {
            bool InDeck(ScannedItem it) => d == 0 ? it.Cx < winCenterX : it.Cx >= winCenterX;

            // Current BPM ("Deck BPM display:")
            var bpmEl = items.FirstOrDefault(i => InDeck(i) && i.Help1.StartsWith("Deck BPM display", StringComparison.OrdinalIgnoreCase));
            if (bpmEl is not null) map.Decks[d].Bpm = Keep(bpmEl);

            // Beat Sync toggle
            var syncEl = items.FirstOrDefault(i => InDeck(i) && i.HasToggle && i.Help1.StartsWith("Beat Sync", StringComparison.OrdinalIgnoreCase));
            if (syncEl is not null) map.Decks[d].BeatSync = Keep(syncEl);

            // Key ("Current Key." preferred, else "Key:")
            var keyEl = items.FirstOrDefault(i => InDeck(i) && i.Help1.Equals("Current Key.", StringComparison.OrdinalIgnoreCase))
                     ?? items.FirstOrDefault(i => InDeck(i) && i.Help1.Equals("Key:", StringComparison.OrdinalIgnoreCase));
            if (keyEl is not null) map.Decks[d].Key = Keep(keyEl);

            // Time labels: locate remaining "-MM:SS" + ".d" and elapsed "MM:SS" + ".d" in the upper deck area.
            var deckTexts = items
                .Where(i => InDeck(i) && i.Kind == Kind.Text && i.Ry > 120 && i.Ry < winH * 0.65 && string.IsNullOrEmpty(i.Help1))
                .ToList();

            var tenthsCandidates = deckTexts.Where(i => TenthsRegex().IsMatch(i.Val.Trim()) || TenthsRegex().IsMatch(i.Name)).ToList();

            // Remaining whole: matches -MM:SS (or ---/--) immediately to the left of a tenths element.
            var remWhole = deckTexts.FirstOrDefault(i =>
                RemainingRegex().IsMatch(i.Val.Trim()) &&
                tenthsCandidates.Any(t => Math.Abs(t.Cy - i.Cy) <= 10 && t.Rx >= i.Rx + i.Rw - 8 && t.Rx <= i.Rx + i.Rw + 30));

            if (remWhole is not null)
            {
                map.Decks[d].RemainingWhole = Keep(remWhole);
                var remTenths = tenthsCandidates
                    .Where(t => Math.Abs(t.Cy - remWhole.Cy) <= 10 && t.Rx >= remWhole.Rx + remWhole.Rw - 8 && t.Rx <= remWhole.Rx + remWhole.Rw + 30)
                    .OrderBy(t => t.Rx)
                    .FirstOrDefault();
                if (remTenths is not null) map.Decks[d].RemainingTenths = Keep(remTenths);

                // Elapsed whole sits on the same row to the right of remaining.
                var elapWhole = deckTexts
                    .Where(i => Math.Abs(i.Cy - remWhole.Cy) <= 10 && i.Rx > remWhole.Rx && ElapsedRegex().IsMatch(i.Val.Trim()))
                    .OrderBy(i => i.Rx)
                    .FirstOrDefault();
                if (elapWhole is not null)
                {
                    map.Decks[d].ElapsedWhole = Keep(elapWhole);
                    var elapTenths = tenthsCandidates
                        .Where(t => Math.Abs(t.Cy - elapWhole.Cy) <= 10 && t.Rx >= elapWhole.Rx + elapWhole.Rw - 8 && t.Rx <= elapWhole.Rx + elapWhole.Rw + 30)
                        .OrderBy(t => t.Rx)
                        .FirstOrDefault();
                    if (elapTenths is not null) map.Decks[d].ElapsedTenths = Keep(elapTenths);
                }
            }
            else
            {
                // Fallback if only elapsed time is displayed (no remaining time visible).
                var elapWhole = deckTexts.FirstOrDefault(i =>
                    ElapsedRegex().IsMatch(i.Val.Trim()) &&
                    tenthsCandidates.Any(t => Math.Abs(t.Cy - i.Cy) <= 10 && t.Rx >= i.Rx + i.Rw - 8 && t.Rx <= i.Rx + i.Rw + 30));
                if (elapWhole is not null)
                {
                    map.Decks[d].ElapsedWhole = Keep(elapWhole);
                    var elapTenths = tenthsCandidates
                        .Where(t => Math.Abs(t.Cy - elapWhole.Cy) <= 10 && t.Rx >= elapWhole.Rx + elapWhole.Rw - 8 && t.Rx <= elapWhole.Rx + elapWhole.Rw + 30)
                        .OrderBy(t => t.Rx)
                        .FirstOrDefault();
                    if (elapTenths is not null) map.Decks[d].ElapsedTenths = Keep(elapTenths);
                }
            }

            // Title: widest unlabeled Text element in the deck header (above time / Key row).
            int headerAnchorY = remWhole?.Ry ?? keyEl?.Ry ?? (int)(winH * 0.28);
            var titleEl = deckTexts
                .Where(i => i.Rw >= Math.Max(220, winW * 0.14) && i.Ry >= headerAnchorY - 60 && i.Ry <= headerAnchorY + 15)
                .OrderByDescending(i => i.Rw)
                .FirstOrDefault();

            if (titleEl is not null)
            {
                map.Decks[d].Title = Keep(titleEl);

                // Artist: directly underneath Title at the same X edge.
                var artistEl = deckTexts
                    .Where(i => !ReferenceEquals(i.Element, titleEl.Element) &&
                                Math.Abs(i.Rx - titleEl.Rx) <= 20 &&
                                i.Ry >= titleEl.Ry + titleEl.Rh - 4 &&
                                i.Ry <= titleEl.Ry + titleEl.Rh + 22 &&
                                !BpmRegex().IsMatch(i.Val.Trim()))
                    .OrderBy(i => i.Ry)
                    .FirstOrDefault();
                if (artistEl is not null) map.Decks[d].Artist = Keep(artistEl);

                // Original Track BPM: same row as Artist/Key, numeric, between Artist and time display.
                int metaRowY = artistEl?.Ry ?? (titleEl.Ry + titleEl.Rh + 4);
                var trackBpmEl = deckTexts
                    .Where(i => Math.Abs(i.Ry - metaRowY) <= 8 &&
                                i.Rx > titleEl.Rx + 30 &&
                                (remWhole is null || i.Rx < remWhole.Rx) &&
                                BpmRegex().IsMatch(i.Val.Trim()))
                    .OrderBy(i => i.Rx)
                    .FirstOrDefault();
                if (trackBpmEl is not null) map.Decks[d].TrackBpm = Keep(trackBpmEl);
            }

            // Optional toggleable performance pads (e.g. PadFxPad)
            var padBtns = items
                .Where(i => InDeck(i) && i.HasToggle &&
                            (i.Name.Contains("PadFxPad", StringComparison.OrdinalIgnoreCase) ||
                             i.Help1.Contains("PadFxPad", StringComparison.OrdinalIgnoreCase)))
                .OrderBy(i => i.Ry / 25)
                .ThenBy(i => i.Rx)
                .ToList();
            if (padBtns.Count >= 8)
            {
                var pads = new Element[8];
                for (int i = 0; i < 8; i++) pads[i] = Keep(padBtns[i]);
                map.Decks[d].Pads = pads;
            }
        }

        // Readable if we found deck titles/times OR mixer controls OR top-bar controls.
        map.Readable =
            map.Decks[0].Title is not null || map.Decks[1].Title is not null ||
            map.Decks[0].ElapsedTenths is not null || map.Decks[1].ElapsedTenths is not null ||
            map.Crossfader is not null || map.MixerVisibleToggle is not null;
        map.Found = map.CountControls();

        return map;
    }

    private static void AssignEqSlot(
        List<ScannedItem> items,
        string eqHelp,
        string stemHelp,
        double[] deckStripX,
        double mixerSplitX,
        Action<int, ScannedItem> assign)
    {
        var matches = items
            .Where(i => i.Kind == Kind.Slider &&
                        (i.Help1.StartsWith(eqHelp, StringComparison.OrdinalIgnoreCase) ||
                         i.Help1.StartsWith(stemHelp, StringComparison.OrdinalIgnoreCase)))
            .ToList();

        if (matches.Count == 0) return;

        // If 4 channels exist (3, 1, 2, 4), narrow to the two closest to deckStripX[0] and deckStripX[1].
        for (int d = 0; d < 2; d++)
        {
            var side = matches.Where(m => d == 0 ? m.Cx < mixerSplitX : m.Cx >= mixerSplitX).ToList();
            if (side.Count == 0) continue;
            var best = side
                .OrderBy(m => Math.Abs(m.Cx - deckStripX[d]))
                .ThenByDescending(m => m.Help1.StartsWith(eqHelp, StringComparison.OrdinalIgnoreCase) ? 1 : 0)
                .First();
            assign(d, best);
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _cts.Cancel();
        _scanTrigger.Set();
        if (_pollThread.IsAlive) _pollThread.Join(TimeSpan.FromSeconds(2));
        if (_scanThread.IsAlive) _scanThread.Join(TimeSpan.FromSeconds(2));
        _scanTrigger.Dispose();
        _cts.Dispose();
    }

    // ───────────── Regex Patterns ─────────────

    [GeneratedRegex(@"^\.[\d\-]$")]
    private static partial Regex TenthsRegex();

    [GeneratedRegex(@"^-[\d\-]{1,2}:[\d\-]{2}$")]
    private static partial Regex RemainingRegex();

    [GeneratedRegex(@"^[\d\-]{1,2}:[\d\-]{2}$")]
    private static partial Regex ElapsedRegex();

    [GeneratedRegex(@"^\d{2,3}(\.\d{1,2})?$")]
    private static partial Regex BpmRegex();

    // ───────────── Internal Data Models ─────────────

    /// <summary>The five kinds of controls that are read. Everything else in the window is skipped.</summary>
    private enum Kind { Slider, Text, Edit, Button, Combo }

    private readonly record struct Box(int X, int Y, int W, int H);

    private sealed record ScannedItem(
        Element Element,
        Kind Kind,
        int Rx,
        int Ry,
        int Rw,
        int Rh,
        string Help1,
        string Name,
        string Val,
        bool HasRangeValue,
        bool HasValue,
        bool HasToggle,
        double Min,
        double Max)
    {
        public double Cx => Rx + Rw * 0.5;
        public double Cy => Ry + Rh * 0.5;
    }

    private sealed record RangeControl(Element Element, double Min, double Max);

    private sealed class DeckControlSet
    {
        public RangeControl? Fader;
        public RangeControl? Hi;
        public RangeControl? Mid;
        public RangeControl? Low;
        public RangeControl? Cfx;
        public Element? Title;
        public Element? Artist;
        public Element? Key;
        public Element? Bpm;
        public Element? TrackBpm;
        public Element? ElapsedWhole;
        public Element? ElapsedTenths;
        public Element? RemainingWhole;
        public Element? RemainingTenths;
        public Element? BeatSync;
        public Element[]? Pads;
    }

    private sealed class ControlMap(IntPtr hwnd) : IDisposable
    {
        private readonly List<Element> _owned = [];
        public IntPtr Hwnd { get; } = hwnd;
        public bool Readable { get; set; }
        /// <summary>Everything a normal window has. BPM displays do not count: a deck has none before its first track.</summary>
        public bool Complete => Crossfader is not null && Decks.All(d => d is { Title: not null, ElapsedWhole: not null, ElapsedTenths: not null, Fader: not null });
        public RangeControl? Crossfader;
        public RangeControl? FxDepth;
        public Element? FxButton;
        public bool FxButtonHasToggle;
        public Element? CfxButton;
        public Element? PcMasterOutToggle;
        public Element? MixerVisibleToggle;
        public Element? FxVisibleToggle;
        public Element? LayoutCombo;
        public Element? ModeCombo;
        public DeckControlSet[] Decks { get; } = [new(), new()];

        /// <summary>One bit for every control that was found. Without the BPM displays and pads: they come and go in a normal evening.</summary>
        public ulong Found { get; set; }

        public ulong CountControls()
        {
            object?[] all =
            [
                Crossfader, FxDepth, FxButton, CfxButton, PcMasterOutToggle, MixerVisibleToggle, FxVisibleToggle, LayoutCombo, ModeCombo,
                .. Decks.SelectMany(d => new object?[] { d.Fader, d.Hi, d.Mid, d.Low, d.Cfx, d.Title, d.Artist, d.Key, d.TrackBpm, d.ElapsedWhole, d.ElapsedTenths, d.RemainingWhole, d.RemainingTenths, d.BeatSync }),
            ];
            ulong found = 0;
            for (int i = 0; i < all.Length; i++) if (all[i] is not null) found |= 1UL << i;
            return found;
        }

        public void TrackOwned(Element el) => _owned.Add(el);

        public void Dispose()
        {
            foreach (var el in _owned) Release(el);
            _owned.Clear();
        }
    }

    private sealed class DeckState
    {
        public bool? Loaded;
        public string? Title;
        public string? Artist;
        public string? Key;
        public double? Bpm;
        public double? TrackBpm;
        public double? Elapsed;
        public double? Remaining;
        public double? Hi;
        public double? Mid;
        public double? Low;
        public double? Fader;
        public double? Cfx;
        public bool? Sync;
        public double[]? Pads;
        public string? LastElapsedWhole;
        public string? LastElapsedTenths;
        /// <summary>When the time was last read, and when it last changed.</summary>
        public double ElapsedReadMs, LastMoveMs;
        public double SettleUntilMs;

        public void Reset()
        {
            Loaded = null; Title = null; Artist = null; Key = null;
            Bpm = null; TrackBpm = null; Elapsed = null; Remaining = null;
            Hi = null; Mid = null; Low = null;
            Fader = null; Cfx = null; Sync = null; Pads = null;
            LastElapsedWhole = null; LastElapsedTenths = null;
            ElapsedReadMs = LastMoveMs = SettleUntilMs = 0.0;
        }

        public RbDeckDelta ToFullDelta() => new()
        {
            Loaded = Loaded,
            Title = Title,
            Artist = Artist,
            Key = Key,
            Bpm = Bpm,
            TrackBpm = TrackBpm,
            Elapsed = Elapsed,
            ElapsedReadMs = ElapsedReadMs,
            Remaining = Remaining,
            Hi = Hi,
            Mid = Mid,
            Low = Low,
            Fader = Fader,
            Cfx = Cfx,
            Sync = Sync,
            Pads = Pads is null ? null : (double[])Pads.Clone()
        };
    }

    private sealed class MixerState
    {
        public double? Crossfader;
        public double? FxDepth;
        public bool? FxOn;
        public string? FxName;
        public string? CfxName;

        public void Reset()
        {
            Crossfader = null; FxDepth = null; FxOn = null; FxName = null; CfxName = null;
        }

        public RbMixerDelta ToFullDelta() => new()
        {
            Crossfader = Crossfader,
            FxDepth = FxDepth,
            FxOn = FxOn,
            FxName = FxName,
            CfxName = CfxName
        };
    }
}

/// <summary>How long rekordbox takes to answer. Only collected and printed by --probe.</summary>
internal static class ReadStats
{
    public static bool Enabled;
    private static readonly List<double> Calls = [];
    private static readonly List<double> Scans = [];

    public static long Start() => Enabled ? Stopwatch.GetTimestamp() : 0;
    public static void Call(long started) { if (started != 0) lock (Calls) Calls.Add(Stopwatch.GetElapsedTime(started).TotalMilliseconds); }
    public static void Scan(long started) { if (started != 0) lock (Calls) Scans.Add(Stopwatch.GetElapsedTime(started).TotalMilliseconds); }

    public static string Report(double seconds)
    {
        lock (Calls)
        {
            if (Calls.Count == 0) return "no reads";
            var c = Calls.OrderBy(v => v).ToArray();
            double Q(double q) => c[Math.Min(c.Length - 1, (int)(c.Length * q))];
            return $"reads={c.Length} ({c.Length / seconds:F0}/s) median={Q(0.5):F2} p95={Q(0.95):F1} max={c[^1]:F1} ms, busy={c.Sum() / seconds / 10:F0} %, scans=[{string.Join(", ", Scans.Select(v => v.ToString("F0")))}] ms";
        }
    }
}
