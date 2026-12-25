using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

namespace DroproomBridge;

/// <summary>
/// Strictly read-only UI Automation reader for rekordbox (tested on 7.3.0).
/// Never invokes buttons, toggles, sets values, focuses, or sends input.
/// Empirical testing confirmed JUCE does not fire UIA property-changed events, so this reader
/// polls cached COM elements in three tiers (fast/medium/slow) while background-rescanning on
/// structural changes so fast reads stay responsive and added CPU in rekordbox.exe stays low.
/// </summary>
public sealed partial class RekordboxReader : IDisposable
{
    private const double FastIntervalMs = 40.0;      // ~25 Hz: crossfader, channel faders, elapsed tenths
    private const double MediumIntervalMs = 120.0;   // ~8.3 Hz: EQ/STEM, CFX, FX depth, elapsed whole
    private const double SlowIntervalMs = 600.0;     // ~1.7 Hz: titles, BPM, Beat Sync
    private const double MetaIntervalMs = 1200.0;    // ~0.8 Hz: top-bar toggles, layout/mode, FX/CFX names, remaining check
    private const double FirstRescanDelayMs = 1500.0;
    private const double KeepReportingMs = 1500.0;   // an unchanged time is repeated this long: it proves that the deck stopped
    private const double WindowIntervalMs = 100.0;   // 10 Hz: Win32 GetWindowRect/IsIconic (zero UIA cost)
    private const double MinEmitIntervalMs = 16.5;   // <= ~60 messages/sec cap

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

        _pollThread = new Thread(PollThreadMain) { Name = "DroproomUiaPoll", IsBackground = true };
        _pollThread.SetApartmentState(ApartmentState.MTA);

        _scanThread = new Thread(ScanThreadMain) { Name = "DroproomUiaScan", IsBackground = true };
        _scanThread.SetApartmentState(ApartmentState.MTA);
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
        int consecutiveFailures = 0;
        double lastRescanTriggerMs = 0;
        double rescanDelayMs = FirstRescanDelayMs;

        try
        {
            while (!_cts.IsCancellationRequested)
            {
                double now = Clock.NowMs();

                // Swap in any newly scanned ControlMap cleanly at tick boundary and dispose the old one.
                ControlMap? incoming = Interlocked.Exchange(ref _pendingMap, null);
                if (incoming is not null)
                {
                    ControlMap? old = _activeMap;
                    _activeMap = incoming;
                    old?.Dispose();
                    consecutiveFailures = 0;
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
                }

                // 2. Win32 window rectangle & minimized state (zero UIA cost, 10 Hz).
                if (currentHwnd != IntPtr.Zero && now >= nextWinMs)
                {
                    nextWinMs = now + WindowIntervalMs;
                    PollWindowRect(currentHwnd);
                }

                // 3. Tiered UIA polling against cached COM elements.
                ControlMap? map = _activeMap;
                if (currentPid != 0 && currentHwnd != IntPtr.Zero && map is not null && map.Hwnd == currentHwnd)
                {
                    bool hadError = false;
                    bool structuralChange = false;

                    if (now >= nextFastMs)
                    {
                        nextFastMs = now + FastIntervalMs;
                        PollFastTier(map, now, ref hadError);
                    }

                    if (now >= nextMedMs)
                    {
                        nextMedMs = now + MediumIntervalMs;
                        PollMediumTier(map, now, ref hadError);
                    }

                    if (now >= nextSlowMs)
                    {
                        nextSlowMs = now + SlowIntervalMs;
                        PollSlowTier(map, now, ref hadError);
                    }

                    if (now >= nextMetaMs)
                    {
                        nextMetaMs = now + MetaIntervalMs;
                        PollMetaTier(map, procVersion, currentPid, ref hadError, ref structuralChange);
                    }

                    if (structuralChange && now - lastRescanTriggerMs >= 800.0)
                    {
                        lastRescanTriggerMs = now;
                        RequestScan();
                    }
                    else if (hadError)
                    {
                        consecutiveFailures++;
                        if (consecutiveFailures >= 3 && !_windowMinimized && now - lastRescanTriggerMs >= 1200.0)
                        {
                            consecutiveFailures = 0;
                            lastRescanTriggerMs = now;
                            RequestScan();
                        }
                    }
                    else
                    {
                        consecutiveFailures = 0;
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

    private void PollWindowRect(IntPtr hwnd)
    {
        bool minimized = IsIconic(hwnd);
        bool wasMin = _windowMinimized;
        _windowMinimized = minimized;

        // If the window just un-minimized and we don't have a valid map yet, trigger a scan.
        if (wasMin && !minimized && (_activeMap is null || !_activeMap.Readable))
        {
            RequestScan();
        }

        int x = 0, y = 0, w = 0, h = 0;
        if (!minimized && GetWindowRect(hwnd, out RECT r))
        {
            x = r.left;
            y = r.top;
            w = Math.Max(0, r.right - r.left);
            h = Math.Max(0, r.bottom - r.top);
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

    private void PollFastTier(ControlMap map, double nowMs, ref bool hadError)
    {
        // Crossfader
        if (map.Crossfader is not null)
        {
            if (TryReadRange(map.Crossfader, out double raw))
            {
                double v = Normalization.Crossfader(raw, map.Crossfader.Min, map.Crossfader.Max);
                SetMixerValue(ref _mixer.Crossfader, v, (d, val) => d.Crossfader = val);
            }
            else hadError = true;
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
                else hadError = true;
            }

            if (!ReadElapsed(d, dm, checkWhole: false)) hadError = true;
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

    private void PollMediumTier(ControlMap map, double nowMs, ref bool hadError)
    {
        // FX depth
        if (map.FxDepth is not null)
        {
            if (TryReadRange(map.FxDepth, out double raw))
            {
                double v = Normalization.FxDepth(raw, map.FxDepth.Min, map.FxDepth.Max);
                SetMixerValue(ref _mixer.FxDepth, v, (delta, val) => delta.FxDepth = val);
            }
            else hadError = true;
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
                else hadError = true;
            }

            if (dm.Mid is not null)
            {
                if (TryReadRange(dm.Mid, out double raw))
                {
                    double v = Normalization.Eq(raw, dm.Mid.Min, dm.Mid.Max);
                    SetDeckValue(d, ref _decks[d].Mid, v, (delta, val) => delta.Mid = val);
                }
                else hadError = true;
            }

            if (dm.Low is not null)
            {
                if (TryReadRange(dm.Low, out double raw))
                {
                    double v = Normalization.Eq(raw, dm.Low.Min, dm.Low.Max);
                    SetDeckValue(d, ref _decks[d].Low, v, (delta, val) => delta.Low = val);
                }
                else hadError = true;
            }

            if (dm.Cfx is not null)
            {
                if (TryReadRange(dm.Cfx, out double raw))
                {
                    double v = Normalization.Cfx(raw, dm.Cfx.Min, dm.Cfx.Max);
                    SetDeckValue(d, ref _decks[d].Cfx, v, (delta, val) => delta.Cfx = val);
                }
                else hadError = true;
            }

            // a hot cue can jump by whole seconds: then only the other label changes
            if (!ReadElapsed(d, dm, checkWhole: true)) hadError = true;
        }
    }

    private void PollSlowTier(ControlMap map, double nowMs, ref bool hadError)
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
                        ForgetTrack(d);
                        SetDeckBool(d, ref _decks[d].Loaded, loaded, (delta, val) => delta.Loaded = val);
                        SetDeckString(d, ref _decks[d].Title, cleanTitle, (delta, val) => delta.Title = val);
                        _decks[d].SettleUntilMs = nowMs + 1500.0;
                    }
                }
                else hadError = true;
            }

            // The labels of a new track do not all change at the same moment, so they are read for a while longer.
            if (titleChanged || _decks[d].Artist is null || nowMs < _decks[d].SettleUntilMs)
            {
                if (dm.Artist is not null && TryReadValueString(dm.Artist, out string? artistRaw))
                {
                    string artist = _decks[d].Loaded == true ? (artistRaw ?? "").Trim() : "";
                    SetDeckString(d, ref _decks[d].Artist, artist, (delta, val) => delta.Artist = val);
                }
                if (dm.Key is not null && TryReadTextOrName(dm.Key, out string? keyRaw))
                {
                    string key = _decks[d].Loaded == true ? (keyRaw ?? "").Trim() : "";
                    SetDeckString(d, ref _decks[d].Key, key, (delta, val) => delta.Key = val);
                }
                ReadRemaining(d, dm);
            }
            if (dm.TrackBpm is not null && TryReadValueString(dm.TrackBpm, out string? tbRaw) &&
                double.TryParse(tbRaw?.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out double tb) && tb > 20 && tb < 300)
            {
                SetDeckValue(d, ref _decks[d].TrackBpm, Protocol.Round2(tb), (delta, val) => delta.TrackBpm = val, eps: 0.005);
            }

            // Current BPM (tempo fader applied)
            if (dm.Bpm is not null)
            {
                if (TryReadValueString(dm.Bpm, out string? bpmRaw))
                {
                    if (double.TryParse(bpmRaw?.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out double bpm) && bpm > 20 && bpm < 300)
                    {
                        SetDeckValue(d, ref _decks[d].Bpm, Protocol.Round2(bpm), (delta, val) => delta.Bpm = val, eps: 0.005);
                    }
                }
                else hadError = true;
            }

            // Beat Sync toggle
            if (dm.BeatSync is not null)
            {
                if (TryReadToggle(dm.BeatSync, out bool sync))
                {
                    SetDeckBool(d, ref _decks[d].Sync, sync, (delta, val) => delta.Sync = val);
                }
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

    private void PollMetaTier(ControlMap map, string? version, int pid, ref bool hadError, ref bool structuralChange)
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
            else hadError = true;
        }
        else
        {
            // Fallback inference if the toggle wasn't found.
            mixerVisible = map.Crossfader is not null || map.Decks[0].Fader is not null;
        }

        if (map.PcMasterOutToggle is not null && TryReadToggle(map.PcMasterOutToggle, out bool pmo))
        {
            pcMasterOut = pmo;
        }

        if (map.LayoutCombo is not null && TryReadValueString(map.LayoutCombo, out string? lay) && !string.IsNullOrWhiteSpace(lay))
        {
            string trimmed = lay.Trim();
            if (layout is not null && layout != trimmed) structuralChange = true;
            layout = trimmed;
        }

        if (map.ModeCombo is not null && TryReadValueString(map.ModeCombo, out string? md) && !string.IsNullOrWhiteSpace(md))
        {
            string trimmed = md.Trim();
            if (mode is not null && mode != trimmed) structuralChange = true;
            mode = trimmed;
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
        string? problem = ComputeProblem(running, readable, mixerVisible, pcMasterOut, mode, _windowMinimized);
        var next = new RekordboxStatus(running, version, pid, readable, mixerVisible, pcMasterOut, layout, mode, problem);
        bool changed;
        lock (_stateLock)
        {
            changed = next != _status;
            if (changed) _status = next;
        }
        if (changed) _onStatus(next);
    }

    public static string? ComputeProblem(bool running, bool readable, bool? mixerVisible, bool? pcMasterOut, string? mode, bool minimized)
    {
        if (!running) return "Open rekordbox in Performance mode.";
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

    // ───────────── Background UIA Tree Scanner ─────────────

    private void ScanThreadMain()
    {
        IUIAutomation? uia = null;
        try
        {
            uia = CreateUia();
            while (!_cts.IsCancellationRequested)
            {
                WaitHandle.WaitAny([_scanTrigger, _cts.Token.WaitHandle]);
                if (_cts.IsCancellationRequested) break;
                if (!_scanRequested) continue;
                _scanRequested = false;

                IntPtr hwnd = _targetHwnd;
                if (hwnd == IntPtr.Zero || !IsWindow(hwnd) || IsIconic(hwnd)) continue;

                try
                {
                    long started = UiaStats.Start();
                    var map = ScanWindow(uia, hwnd);
                    UiaStats.Scan(started);
                    if (map is not null)
                    {
                        var stale = Interlocked.Exchange(ref _pendingMap, map);
                        stale?.Dispose();
                    }
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine($"[uia] background scan error: {ex.Message}");
                }
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[uia] fatal scan thread init error: {ex.Message}");
        }
        finally
        {
            ReleaseCom(uia);
        }
    }

    private static IUIAutomation CreateUia()
    {
        try
        {
            var uia8 = (IUIAutomation2)new CUIAutomation8();
            // reading the whole window takes rekordbox about 0.7 s, more when it is busy
            uia8.TransactionTimeout = 5000;
            uia8.ConnectionTimeout = 2000;
            return uia8;
        }
        catch
        {
            return (IUIAutomation)new CUIAutomation();
        }
    }

    private static ControlMap? ScanWindow(IUIAutomation uia, IntPtr hwnd)
    {
        IUIAutomationElement? root = null;
        IUIAutomationCacheRequest? cr = null;
        IUIAutomationCondition? cond = null;
        IUIAutomationElementArray? arr = null;
        var owned = new List<IUIAutomationElement>();

        try
        {
            root = uia.ElementFromHandle(hwnd);
            if (root is null) return null;

            RECT wr = root.CurrentBoundingRectangle;
            int winW = wr.right - wr.left;
            int winH = wr.bottom - wr.top;
            if (winW < 200 || winH < 200) return null;
            double winCenterX = winW * 0.5;

            cr = uia.CreateCacheRequest();
            cr.TreeScope = 1; // Element
            cr.AutomationElementMode = 1; // Full
            int[] cacheProps =
            [
                UIA_ControlTypePropertyId,
                UIA_BoundingRectanglePropertyId,
                UIA_NamePropertyId,
                UIA_HelpTextPropertyId,
                UIA_ValueValuePropertyId,
                UIA_RangeValueMinimumPropertyId,
                UIA_RangeValueMaximumPropertyId,
                UIA_IsRangeValuePatternAvailablePropertyId,
                UIA_IsValuePatternAvailablePropertyId,
                UIA_IsTogglePatternAvailablePropertyId
            ];
            foreach (int pid in cacheProps) cr.AddProperty(pid);

            // Filter strictly to the 5 control types we read so empty Panes and browser containers are skipped inside UIA.
            var cSlider = uia.CreatePropertyCondition(UIA_ControlTypePropertyId, UIA_SliderControlTypeId);
            var cText = uia.CreatePropertyCondition(UIA_ControlTypePropertyId, UIA_TextControlTypeId);
            var cEdit = uia.CreatePropertyCondition(UIA_ControlTypePropertyId, UIA_EditControlTypeId);
            var cButton = uia.CreatePropertyCondition(UIA_ControlTypePropertyId, UIA_ButtonControlTypeId);
            var cCombo = uia.CreatePropertyCondition(UIA_ControlTypePropertyId, UIA_ComboBoxControlTypeId);
            var or1 = uia.CreateOrCondition(cSlider, cText);
            var or2 = uia.CreateOrCondition(cEdit, cButton);
            var or3 = uia.CreateOrCondition(or1, or2);
            cond = uia.CreateOrCondition(or3, cCombo);
            ReleaseCom(cSlider); ReleaseCom(cText); ReleaseCom(cEdit); ReleaseCom(cButton); ReleaseCom(cCombo);
            ReleaseCom(or1); ReleaseCom(or2); ReleaseCom(or3);

            arr = root.FindAllBuildCache(4 /* TreeScope_Descendants */, cond, cr);
            if (arr is null) return null;

            int len = arr.Length;
            var candidates = new List<ScannedItem>(len);
            for (int i = 0; i < len; i++)
            {
                IUIAutomationElement? el = null;
                try
                {
                    el = arr.GetElement(i);
                    if (el is null) continue;
                    RECT r = el.CachedBoundingRectangle;
                    int rx = r.left - wr.left;
                    int ry = r.top - wr.top;
                    int rw = r.right - r.left;
                    int rh = r.bottom - r.top;
                    if (rw <= 0 || rh <= 0)
                    {
                        ReleaseCom(el);
                        continue;
                    }

                    int ct = el.CachedControlType;
                    string help1 = ((el.CachedHelpText ?? "").Split('\n')[0]).Trim();
                    string name = (el.CachedName ?? "").Trim();
                    bool hasRv = ToBool(el.GetCachedPropertyValue(UIA_IsRangeValuePatternAvailablePropertyId));
                    bool hasVal = ToBool(el.GetCachedPropertyValue(UIA_IsValuePatternAvailablePropertyId));
                    bool hasToggle = ToBool(el.GetCachedPropertyValue(UIA_IsTogglePatternAvailablePropertyId));
                    string val = hasVal ? (el.GetCachedPropertyValue(UIA_ValueValuePropertyId)?.ToString() ?? "") : "";
                    double min = hasRv ? ToDouble(el.GetCachedPropertyValue(UIA_RangeValueMinimumPropertyId), 0) : 0;
                    double max = hasRv ? ToDouble(el.GetCachedPropertyValue(UIA_RangeValueMaximumPropertyId), 1) : 1;

                    candidates.Add(new ScannedItem(el, ct, rx, ry, rw, rh, help1, name, val, hasRv, hasVal, hasToggle, min, max));
                }
                catch
                {
                    ReleaseCom(el);
                }
            }

            var map = BuildControlMap(hwnd, winW, winH, winCenterX, candidates, owned);
            // Release all COM elements we didn't retain in the ControlMap.
            var keptSet = new HashSet<IUIAutomationElement>(owned, ReferenceEqualityComparer.Instance);
            foreach (var item in candidates)
            {
                if (!keptSet.Contains(item.Element)) ReleaseCom(item.Element);
            }
            return map;
        }
        finally
        {
            ReleaseCom(arr);
            ReleaseCom(cond);
            ReleaseCom(cr);
            ReleaseCom(root);
        }
    }

    private static ControlMap BuildControlMap(
        IntPtr hwnd,
        int winW,
        int winH,
        double winCenterX,
        List<ScannedItem> items,
        List<IUIAutomationElement> kept)
    {
        var map = new ControlMap(hwnd);

        IUIAutomationElement Keep(ScannedItem item)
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
            else if (it.Help1.Equals("Change layout:", StringComparison.OrdinalIgnoreCase))
                map.LayoutCombo ??= Keep(it);
            else if (it.Help1.StartsWith("Change EXPORT/PERFORMANCE", StringComparison.OrdinalIgnoreCase))
                map.ModeCombo ??= Keep(it);
            else if (it.Help1.Equals("CFX On/Off button:", StringComparison.OrdinalIgnoreCase))
                map.CfxButton ??= Keep(it);
        }

        // 2. Crossfader & Channel Faders (also define mixer split X)
        var crossfaderItem = items.FirstOrDefault(i => i.ControlType == UIA_SliderControlTypeId && i.Help1.StartsWith("CROSSFADER", StringComparison.OrdinalIgnoreCase));
        if (crossfaderItem is not null)
            map.Crossfader = KeepRange(crossfaderItem, -10.0, 10.0);

        double mixerSplitX = crossfaderItem is not null ? crossfaderItem.Cx : winCenterX;

        var chFaders = items
            .Where(i => i.ControlType == UIA_SliderControlTypeId && i.Help1.StartsWith("Channel Fader", StringComparison.OrdinalIgnoreCase))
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
            .Where(i => i.ControlType == UIA_SliderControlTypeId && i.Help1.StartsWith("COLOR Knob (Channel)", StringComparison.OrdinalIgnoreCase))
            .OrderBy(i => i.Cx)
            .ToList();

        if (cfxKnobs.Count > 0)
        {
            var label1 = items.FirstOrDefault(i => i.ControlType == UIA_TextControlTypeId && i.Name == "1" && Math.Abs(i.Cy - cfxKnobs[0].Cy) < 25);
            var label2 = items.FirstOrDefault(i => i.ControlType == UIA_TextControlTypeId && i.Name == "2" && Math.Abs(i.Cy - cfxKnobs[0].Cy) < 25);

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
            .Where(i => i.ControlType == UIA_SliderControlTypeId && i.Help1.StartsWith("FX Level/Depth knob", StringComparison.OrdinalIgnoreCase))
            .OrderBy(i => i.Rx)
            .ToList();
        if (fxKnobs.Count > 0)
        {
            var primaryFx = fxKnobs[0];
            map.FxDepth = KeepRange(primaryFx, 0, 1);
            var fxBtn = items
                .Where(i => i.ControlType == UIA_ButtonControlTypeId && i.Help1.StartsWith("FX On/Off button", StringComparison.OrdinalIgnoreCase))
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
                .Where(i => InDeck(i) && i.ControlType == UIA_TextControlTypeId && i.Ry > 120 && i.Ry < winH * 0.65 && string.IsNullOrEmpty(i.Help1))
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
                var pads = new IUIAutomationElement[8];
                for (int i = 0; i < 8; i++) pads[i] = Keep(padBtns[i]);
                map.Decks[d].Pads = pads;
            }
        }

        // Readable if we found deck titles/times OR mixer controls OR top-bar controls.
        map.Readable =
            map.Decks[0].Title is not null || map.Decks[1].Title is not null ||
            map.Decks[0].ElapsedTenths is not null || map.Decks[1].ElapsedTenths is not null ||
            map.Crossfader is not null || map.MixerVisibleToggle is not null;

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
            .Where(i => i.ControlType == UIA_SliderControlTypeId &&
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

    // ───────────── Safe UIA Property Readers ─────────────

    private static bool TryReadRange(RangeControl ctrl, out double value)
    {
        value = 0;
        long started = UiaStats.Start();
        try
        {
            object? obj = ctrl.Element.GetCurrentPropertyValue(UIA_RangeValueValuePropertyId);
            if (obj is double d && double.IsFinite(d)) { value = d; return true; }
            if (obj is float f && float.IsFinite(f)) { value = f; return true; }
            if (obj is IConvertible c) { value = c.ToDouble(CultureInfo.InvariantCulture); return double.IsFinite(value); }
            return false;
        }
        catch
        {
            return false;
        }
        finally { UiaStats.Call(started); }
    }

    private static bool TryReadValueString(IUIAutomationElement el, out string? value)
    {
        value = null;
        long started = UiaStats.Start();
        try
        {
            object? obj = el.GetCurrentPropertyValue(UIA_ValueValuePropertyId);
            if (obj is string s) { value = s; return true; }
            object? nameObj = el.GetCurrentPropertyValue(UIA_NamePropertyId);
            if (nameObj is string n) { value = n; return true; }
            return false;
        }
        catch
        {
            return false;
        }
        finally { UiaStats.Call(started); }
    }

    private static bool TryReadName(IUIAutomationElement el, out string? name)
    {
        name = null;
        long started = UiaStats.Start();
        try
        {
            object? obj = el.GetCurrentPropertyValue(UIA_NamePropertyId);
            if (obj is string s) { name = s; return true; }
            return false;
        }
        catch
        {
            return false;
        }
        finally { UiaStats.Call(started); }
    }

    private static bool TryReadTextOrName(IUIAutomationElement el, out string? text)
    {
        if (TryReadValueString(el, out text) && !string.IsNullOrEmpty(text)) return true;
        return TryReadName(el, out text);
    }

    private static bool TryReadToggle(IUIAutomationElement el, out bool isOn)
    {
        isOn = false;
        long started = UiaStats.Start();
        try
        {
            object? obj = el.GetCurrentPropertyValue(UIA_ToggleToggleStatePropertyId);
            if (obj is int i) { isOn = i == 1; return true; }
            if (obj is IConvertible c) { isOn = c.ToInt32(CultureInfo.InvariantCulture) == 1; return true; }
            return false;
        }
        catch
        {
            return false;
        }
        finally { UiaStats.Call(started); }
    }

    private static (int Pid, IntPtr Hwnd, string? Version) FindRekordboxProcess()
    {
        var procs = Process.GetProcessesByName("rekordbox");
        int pid = 0;
        IntPtr hwnd = IntPtr.Zero;
        string? ver = null;
        try
        {
            foreach (var p in procs)
            {
                try
                {
                    IntPtr h = p.MainWindowHandle;
                    if (pid == 0 || (hwnd == IntPtr.Zero && h != IntPtr.Zero))
                    {
                        pid = p.Id;
                        hwnd = h;
                        try { ver = p.MainModule?.FileVersionInfo.FileVersion; } catch { }
                    }
                }
                catch { }
                finally { p.Dispose(); }
            }
        }
        catch { }
        return (pid, hwnd, ver);
    }

    private static bool ToBool(object? o) => o is bool b && b;
    private static double ToDouble(object? o, double fallback)
    {
        if (o is double d && double.IsFinite(d)) return d;
        if (o is IConvertible c)
        {
            try { double v = c.ToDouble(CultureInfo.InvariantCulture); return double.IsFinite(v) ? v : fallback; }
            catch { return fallback; }
        }
        return fallback;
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

    private sealed record ScannedItem(
        IUIAutomationElement Element,
        int ControlType,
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

    private sealed record RangeControl(IUIAutomationElement Element, double Min, double Max);

    private sealed class DeckControlSet
    {
        public RangeControl? Fader;
        public RangeControl? Hi;
        public RangeControl? Mid;
        public RangeControl? Low;
        public RangeControl? Cfx;
        public IUIAutomationElement? Title;
        public IUIAutomationElement? Artist;
        public IUIAutomationElement? Key;
        public IUIAutomationElement? Bpm;
        public IUIAutomationElement? TrackBpm;
        public IUIAutomationElement? ElapsedWhole;
        public IUIAutomationElement? ElapsedTenths;
        public IUIAutomationElement? RemainingWhole;
        public IUIAutomationElement? RemainingTenths;
        public IUIAutomationElement? BeatSync;
        public IUIAutomationElement[]? Pads;
    }

    private sealed class ControlMap(IntPtr hwnd) : IDisposable
    {
        private readonly List<IUIAutomationElement> _owned = [];
        public IntPtr Hwnd { get; } = hwnd;
        public bool Readable { get; set; }
        public RangeControl? Crossfader;
        public RangeControl? FxDepth;
        public IUIAutomationElement? FxButton;
        public bool FxButtonHasToggle;
        public IUIAutomationElement? CfxButton;
        public IUIAutomationElement? PcMasterOutToggle;
        public IUIAutomationElement? MixerVisibleToggle;
        public IUIAutomationElement? LayoutCombo;
        public IUIAutomationElement? ModeCombo;
        public DeckControlSet[] Decks { get; } = [new(), new()];

        public void TrackOwned(IUIAutomationElement el) => _owned.Add(el);

        public void Dispose()
        {
            foreach (var el in _owned) ReleaseCom(el);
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

    // ───────────── UIA COM Interop & Win32 P/Invoke ─────────────

    private const int UIA_BoundingRectanglePropertyId = 30001;
    private const int UIA_ControlTypePropertyId = 30003;
    private const int UIA_NamePropertyId = 30005;
    private const int UIA_HelpTextPropertyId = 30013;
    private const int UIA_IsRangeValuePatternAvailablePropertyId = 30033;
    private const int UIA_IsTogglePatternAvailablePropertyId = 30041;
    private const int UIA_IsValuePatternAvailablePropertyId = 30043;
    private const int UIA_ValueValuePropertyId = 30045;
    private const int UIA_RangeValueValuePropertyId = 30047;
    private const int UIA_RangeValueMinimumPropertyId = 30049;
    private const int UIA_RangeValueMaximumPropertyId = 30050;
    private const int UIA_ToggleToggleStatePropertyId = 30086;

    private const int UIA_ButtonControlTypeId = 50000;
    private const int UIA_ComboBoxControlTypeId = 50003;
    private const int UIA_EditControlTypeId = 50004;
    private const int UIA_SliderControlTypeId = 50015;
    private const int UIA_TextControlTypeId = 50020;

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int left, top, right, bottom; }

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool IsWindow(IntPtr hWnd);

    [ComImport, Guid("ff48dba4-60ef-4201-aa87-54103eef594e")]
    private class CUIAutomation { }

    [ComImport, Guid("e22ad333-b25f-460c-83d0-0581107395c9")]
    private class CUIAutomation8 { }

    [ComImport, Guid("30cbe57d-d9d0-452a-ab13-7ac5ac4825ee"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomation
    {
        int CompareElements(IUIAutomationElement el1, IUIAutomationElement el2);
        int CompareRuntimeIds(IntPtr r1, IntPtr r2);
        IUIAutomationElement GetRootElement();
        IUIAutomationElement ElementFromHandle(IntPtr hwnd);
        IUIAutomationElement ElementFromPoint(long pt);
        IUIAutomationElement GetFocusedElement();
        IUIAutomationElement GetRootElementBuildCache(IUIAutomationCacheRequest cr);
        IUIAutomationElement ElementFromHandleBuildCache(IntPtr hwnd, IUIAutomationCacheRequest cr);
        IUIAutomationElement ElementFromPointBuildCache(long pt, IUIAutomationCacheRequest cr);
        IUIAutomationElement GetFocusedElementBuildCache(IUIAutomationCacheRequest cr);
        IntPtr CreateTreeWalker(IUIAutomationCondition c);
        IntPtr ControlViewWalker { get; }
        IntPtr ContentViewWalker { get; }
        IntPtr RawViewWalker { get; }
        IUIAutomationCondition RawViewCondition { get; }
        IUIAutomationCondition ControlViewCondition { get; }
        IUIAutomationCondition ContentViewCondition { get; }
        IUIAutomationCacheRequest CreateCacheRequest();
        IUIAutomationCondition CreateTrueCondition();
        IUIAutomationCondition CreateFalseCondition();
        IUIAutomationCondition CreatePropertyCondition(int propertyId, [MarshalAs(UnmanagedType.Struct)] object value);
        IUIAutomationCondition CreatePropertyConditionEx(int propertyId, [MarshalAs(UnmanagedType.Struct)] object value, int flags);
        IUIAutomationCondition CreateAndCondition(IUIAutomationCondition c1, IUIAutomationCondition c2);
        IUIAutomationCondition CreateAndConditionFromArray(IUIAutomationCondition[] c);
        IUIAutomationCondition CreateAndConditionFromNativeArray(IntPtr c, int n);
        IUIAutomationCondition CreateOrCondition(IUIAutomationCondition c1, IUIAutomationCondition c2);
        IUIAutomationCondition CreateOrConditionFromArray(IUIAutomationCondition[] c);
        IUIAutomationCondition CreateOrConditionFromNativeArray(IntPtr c, int n);
        IUIAutomationCondition CreateNotCondition(IUIAutomationCondition c);
        void AddAutomationEventHandler(int eventId, IUIAutomationElement element, int scope, IUIAutomationCacheRequest cr, IntPtr handler);
        void RemoveAutomationEventHandler(int eventId, IUIAutomationElement element, IntPtr handler);
        void AddPropertyChangedEventHandlerNativeArray(IUIAutomationElement element, int scope, IUIAutomationCacheRequest cr, IntPtr handler, IntPtr props, int count);
        void AddPropertyChangedEventHandler(IUIAutomationElement element, int scope, IUIAutomationCacheRequest cr, IntPtr handler, IntPtr props);
        void RemovePropertyChangedEventHandler(IUIAutomationElement element, IntPtr handler);
        void AddStructureChangedEventHandler(IUIAutomationElement element, int scope, IUIAutomationCacheRequest cr, IntPtr handler);
        void RemoveStructureChangedEventHandler(IUIAutomationElement element, IntPtr handler);
        void AddFocusChangedEventHandler(IUIAutomationCacheRequest cr, IntPtr handler);
        void RemoveFocusChangedEventHandler(IntPtr handler);
        void RemoveAllEventHandlers();
        IntPtr IntNativeArrayToSafeArray(IntPtr array, int arrayCount);
        IntPtr IntSafeArrayToNativeArray(IntPtr intArray, out int arrayCount);
        int RectToVariant(RECT rc, out object var);
        int VariantToRect(object var, out RECT rc);
        IntPtr SafeArrayToRectNativeArray(IntPtr rects, out int rectArrayCount);
        IntPtr CreateProxyFactoryEntry(IntPtr factory);
        IntPtr ProxyFactoryMapping { get; }
        string GetPropertyProgrammaticName(int property);
        string GetPatternProgrammaticName(int pattern);
        void PollForPotentialSupportedPatterns(IUIAutomationElement pElement, out IntPtr patternIds, out IntPtr patternNames);
        void PollForPotentialSupportedProperties(IUIAutomationElement pElement, out IntPtr propertyIds, out IntPtr propertyNames);
        int CheckNotSupported(object value);
        object ReservedNotSupportedValue { [return: MarshalAs(UnmanagedType.IUnknown)] get; }
        object ReservedMixedAttributeValue { [return: MarshalAs(UnmanagedType.IUnknown)] get; }
        IUIAutomationElement ElementFromIAccessible(IntPtr accessible, int childId);
        IUIAutomationElement ElementFromIAccessibleBuildCache(IntPtr accessible, int childId, IUIAutomationCacheRequest cr);
    }

    [ComImport, Guid("34723aff-0c9d-49d0-9896-7ab52df8cd8a"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomation2 : IUIAutomation
    {
        // Redeclare base vtable slots for explicit COM inheritance in .NET interop.
        new int CompareElements(IUIAutomationElement el1, IUIAutomationElement el2);
        new int CompareRuntimeIds(IntPtr r1, IntPtr r2);
        new IUIAutomationElement GetRootElement();
        new IUIAutomationElement ElementFromHandle(IntPtr hwnd);
        new IUIAutomationElement ElementFromPoint(long pt);
        new IUIAutomationElement GetFocusedElement();
        new IUIAutomationElement GetRootElementBuildCache(IUIAutomationCacheRequest cr);
        new IUIAutomationElement ElementFromHandleBuildCache(IntPtr hwnd, IUIAutomationCacheRequest cr);
        new IUIAutomationElement ElementFromPointBuildCache(long pt, IUIAutomationCacheRequest cr);
        new IUIAutomationElement GetFocusedElementBuildCache(IUIAutomationCacheRequest cr);
        new IntPtr CreateTreeWalker(IUIAutomationCondition c);
        new IntPtr ControlViewWalker { get; }
        new IntPtr ContentViewWalker { get; }
        new IntPtr RawViewWalker { get; }
        new IUIAutomationCondition RawViewCondition { get; }
        new IUIAutomationCondition ControlViewCondition { get; }
        new IUIAutomationCondition ContentViewCondition { get; }
        new IUIAutomationCacheRequest CreateCacheRequest();
        new IUIAutomationCondition CreateTrueCondition();
        new IUIAutomationCondition CreateFalseCondition();
        new IUIAutomationCondition CreatePropertyCondition(int propertyId, [MarshalAs(UnmanagedType.Struct)] object value);
        new IUIAutomationCondition CreatePropertyConditionEx(int propertyId, [MarshalAs(UnmanagedType.Struct)] object value, int flags);
        new IUIAutomationCondition CreateAndCondition(IUIAutomationCondition c1, IUIAutomationCondition c2);
        new IUIAutomationCondition CreateAndConditionFromArray(IUIAutomationCondition[] c);
        new IUIAutomationCondition CreateAndConditionFromNativeArray(IntPtr c, int n);
        new IUIAutomationCondition CreateOrCondition(IUIAutomationCondition c1, IUIAutomationCondition c2);
        new IUIAutomationCondition CreateOrConditionFromArray(IUIAutomationCondition[] c);
        new IUIAutomationCondition CreateOrConditionFromNativeArray(IntPtr c, int n);
        new IUIAutomationCondition CreateNotCondition(IUIAutomationCondition c);
        new void AddAutomationEventHandler(int eventId, IUIAutomationElement element, int scope, IUIAutomationCacheRequest cr, IntPtr handler);
        new void RemoveAutomationEventHandler(int eventId, IUIAutomationElement element, IntPtr handler);
        new void AddPropertyChangedEventHandlerNativeArray(IUIAutomationElement element, int scope, IUIAutomationCacheRequest cr, IntPtr handler, IntPtr props, int count);
        new void AddPropertyChangedEventHandler(IUIAutomationElement element, int scope, IUIAutomationCacheRequest cr, IntPtr handler, IntPtr props);
        new void RemovePropertyChangedEventHandler(IUIAutomationElement element, IntPtr handler);
        new void AddStructureChangedEventHandler(IUIAutomationElement element, int scope, IUIAutomationCacheRequest cr, IntPtr handler);
        new void RemoveStructureChangedEventHandler(IUIAutomationElement element, IntPtr handler);
        new void AddFocusChangedEventHandler(IUIAutomationCacheRequest cr, IntPtr handler);
        new void RemoveFocusChangedEventHandler(IntPtr handler);
        new void RemoveAllEventHandlers();
        new IntPtr IntNativeArrayToSafeArray(IntPtr array, int arrayCount);
        new IntPtr IntSafeArrayToNativeArray(IntPtr intArray, out int arrayCount);
        new int RectToVariant(RECT rc, out object var);
        new int VariantToRect(object var, out RECT rc);
        new IntPtr SafeArrayToRectNativeArray(IntPtr rects, out int rectArrayCount);
        new IntPtr CreateProxyFactoryEntry(IntPtr factory);
        new IntPtr ProxyFactoryMapping { get; }
        new string GetPropertyProgrammaticName(int property);
        new string GetPatternProgrammaticName(int pattern);
        new void PollForPotentialSupportedPatterns(IUIAutomationElement pElement, out IntPtr patternIds, out IntPtr patternNames);
        new void PollForPotentialSupportedProperties(IUIAutomationElement pElement, out IntPtr propertyIds, out IntPtr propertyNames);
        new int CheckNotSupported(object value);
        new object ReservedNotSupportedValue { [return: MarshalAs(UnmanagedType.IUnknown)] get; }
        new object ReservedMixedAttributeValue { [return: MarshalAs(UnmanagedType.IUnknown)] get; }
        new IUIAutomationElement ElementFromIAccessible(IntPtr accessible, int childId);
        new IUIAutomationElement ElementFromIAccessibleBuildCache(IntPtr accessible, int childId, IUIAutomationCacheRequest cr);

        int AutoSetFocus { get; set; }
        uint ConnectionTimeout { get; set; }
        uint TransactionTimeout { get; set; }
    }

    [ComImport, Guid("d22108aa-8ac5-49a5-837b-37bbb3d7591e"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationElement
    {
        void SetFocus();
        IntPtr GetRuntimeId();
        IUIAutomationElement FindFirst(int scope, IUIAutomationCondition c);
        IUIAutomationElementArray FindAll(int scope, IUIAutomationCondition c);
        IUIAutomationElement FindFirstBuildCache(int scope, IUIAutomationCondition c, IUIAutomationCacheRequest cr);
        IUIAutomationElementArray FindAllBuildCache(int scope, IUIAutomationCondition c, IUIAutomationCacheRequest cr);
        IUIAutomationElement BuildUpdatedCache(IUIAutomationCacheRequest cr);
        [return: MarshalAs(UnmanagedType.Struct)] object GetCurrentPropertyValue(int propertyId);
        [return: MarshalAs(UnmanagedType.Struct)] object GetCurrentPropertyValueEx(int propertyId, int ignoreDefaultValue);
        [return: MarshalAs(UnmanagedType.Struct)] object GetCachedPropertyValue(int propertyId);
        [return: MarshalAs(UnmanagedType.Struct)] object GetCachedPropertyValueEx(int propertyId, int ignoreDefaultValue);
        [return: MarshalAs(UnmanagedType.IUnknown)] object GetCurrentPatternAs(int patternId, ref Guid riid);
        [return: MarshalAs(UnmanagedType.IUnknown)] object GetCachedPatternAs(int patternId, ref Guid riid);
        [return: MarshalAs(UnmanagedType.IUnknown)] object GetCurrentPattern(int patternId);
        [return: MarshalAs(UnmanagedType.IUnknown)] object GetCachedPattern(int patternId);
        IUIAutomationElement GetCachedParent();
        IUIAutomationElementArray GetCachedChildren();
        int CurrentProcessId { get; }
        int CurrentControlType { get; }
        string CurrentLocalizedControlType { [return: MarshalAs(UnmanagedType.BStr)] get; }
        string CurrentName { [return: MarshalAs(UnmanagedType.BStr)] get; }
        string CurrentAcceleratorKey { [return: MarshalAs(UnmanagedType.BStr)] get; }
        string CurrentAccessKey { [return: MarshalAs(UnmanagedType.BStr)] get; }
        int CurrentHasKeyboardFocus { get; }
        int CurrentIsKeyboardFocusable { get; }
        int CurrentIsEnabled { get; }
        string CurrentAutomationId { [return: MarshalAs(UnmanagedType.BStr)] get; }
        string CurrentClassName { [return: MarshalAs(UnmanagedType.BStr)] get; }
        string CurrentHelpText { [return: MarshalAs(UnmanagedType.BStr)] get; }
        int CurrentCulture { get; }
        int CurrentIsControlElement { get; }
        int CurrentIsContentElement { get; }
        int CurrentIsPassword { get; }
        IntPtr CurrentNativeWindowHandle { get; }
        string CurrentItemType { [return: MarshalAs(UnmanagedType.BStr)] get; }
        int CurrentIsOffscreen { get; }
        int CurrentOrientation { get; }
        string CurrentFrameworkId { [return: MarshalAs(UnmanagedType.BStr)] get; }
        int CurrentIsRequiredForForm { get; }
        string CurrentItemStatus { [return: MarshalAs(UnmanagedType.BStr)] get; }
        RECT CurrentBoundingRectangle { get; }
        IUIAutomationElement CurrentLabeledBy { get; }
        string CurrentAriaRole { [return: MarshalAs(UnmanagedType.BStr)] get; }
        string CurrentAriaProperties { [return: MarshalAs(UnmanagedType.BStr)] get; }
        int CurrentIsDataValidForForm { get; }
        IUIAutomationElementArray CurrentControllerFor { get; }
        IUIAutomationElementArray CurrentDescribedBy { get; }
        IUIAutomationElementArray CurrentFlowsTo { get; }
        string CurrentProviderDescription { [return: MarshalAs(UnmanagedType.BStr)] get; }
        int CachedProcessId { get; }
        int CachedControlType { get; }
        string CachedLocalizedControlType { [return: MarshalAs(UnmanagedType.BStr)] get; }
        string CachedName { [return: MarshalAs(UnmanagedType.BStr)] get; }
        string CachedAcceleratorKey { [return: MarshalAs(UnmanagedType.BStr)] get; }
        string CachedAccessKey { [return: MarshalAs(UnmanagedType.BStr)] get; }
        int CachedHasKeyboardFocus { get; }
        int CachedIsKeyboardFocusable { get; }
        int CachedIsEnabled { get; }
        string CachedAutomationId { [return: MarshalAs(UnmanagedType.BStr)] get; }
        string CachedClassName { [return: MarshalAs(UnmanagedType.BStr)] get; }
        string CachedHelpText { [return: MarshalAs(UnmanagedType.BStr)] get; }
        int CachedCulture { get; }
        int CachedIsControlElement { get; }
        int CachedIsContentElement { get; }
        int CachedIsPassword { get; }
        IntPtr CachedNativeWindowHandle { get; }
        string CachedItemType { [return: MarshalAs(UnmanagedType.BStr)] get; }
        int CachedIsOffscreen { get; }
        int CachedOrientation { get; }
        string CachedFrameworkId { [return: MarshalAs(UnmanagedType.BStr)] get; }
        int CachedIsRequiredForForm { get; }
        string CachedItemStatus { [return: MarshalAs(UnmanagedType.BStr)] get; }
        RECT CachedBoundingRectangle { get; }
    }

    [ComImport, Guid("14314595-b4bc-4055-95f2-58f2e42c9855"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationElementArray
    {
        int Length { get; }
        IUIAutomationElement GetElement(int index);
    }

    [ComImport, Guid("352ffba8-0973-437c-a61f-f64cafd81df9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationCondition { }

    [ComImport, Guid("b32a92b5-bc25-4078-9c08-d7ee95c48e03"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IUIAutomationCacheRequest
    {
        void AddProperty(int propertyId);
        void AddPattern(int patternId);
        IUIAutomationCacheRequest Clone();
        int TreeScope { get; set; }
        IUIAutomationCondition TreeFilter { get; set; }
        int AutomationElementMode { get; set; }
    }
}

/// <summary>How long rekordbox takes to answer. Only collected and printed by --probe.</summary>
internal static class UiaStats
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
