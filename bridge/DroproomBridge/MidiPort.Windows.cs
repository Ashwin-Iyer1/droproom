using System.Runtime.InteropServices;

namespace DroproomBridge;

/// <summary>
/// WinMM MIDI port manager for the Pioneer DDJ-FLX4.
/// Strictly NEVER opens the FLX4 MIDI port while rekordbox.exe is running, and releases the port
/// within &lt; 100 ms (target &lt; 300 ms) of a rekordbox process appearing.
/// Sends the documented FLX4 SysEx keep-alive every 200 ms while holding the port.
/// </summary>
public sealed class MidiPort : IDisposable
{
    public static readonly byte[] Flx4KeepAliveSysEx =
    [
        0xF0, 0x00, 0x40, 0x05, 0x00, 0x00, 0x04, 0x05, 0x00, 0x50, 0x02, 0xF7
    ];

    private const uint MMSYSERR_NOERROR = 0;
    private const uint MMSYSERR_ALLOCATED = 4;
    private const uint CALLBACK_NULL = 0;
    private const uint CALLBACK_FUNCTION = 0x00030000;
    private const uint MIM_DATA = 0x3C3;
    private const uint MIM_CLOSE = 0x3C2;
    private const uint TH32CS_SNAPPROCESS = 0x00000002;

    private readonly Action<MidiMsg> _onMidiIn;
    private readonly Action<MidiStatus> _onStatus;
    private readonly CancellationTokenSource _cts = new();
    private readonly object _gate = new();
    private readonly Thread _thread;
    private readonly MidiInProc _callbackDelegate; // Rooted to prevent GC collection while WinMM holds function pointer.

    private IntPtr _hMidiIn;
    private IntPtr _hMidiOut;
    private volatile bool _enabled = true;
    private volatile bool _deviceLost;
    private MidiStatus _status = new(false, false, false, null);
    private bool _disposed;

    public MidiStatus CurrentStatus { get { lock (_gate) return _status; } }

    public MidiPort(Action<MidiMsg> onMidiIn, Action<MidiStatus> onStatus)
    {
        _onMidiIn = onMidiIn;
        _onStatus = onStatus;
        _callbackDelegate = OnWinMmMidiIn;
        _thread = new Thread(RunLoop) { Name = "DroproomMidi", IsBackground = true };
    }

    public void Start() => _thread.Start();

    public void SetEnabled(bool enabled)
    {
        _enabled = enabled;
        if (!enabled)
        {
            ClosePorts();
        }
    }

    /// <summary>
    /// Sends a short MIDI message (1..3 bytes) or SysEx message (starting with 0xF0) if the bridge owns the FLX4 port.
    /// </summary>
    public bool SendMidiOut(int[] data)
    {
        if (data is null || data.Length == 0) return false;
        lock (_gate)
        {
            if (_hMidiOut == IntPtr.Zero) return false;
            if ((data[0] & 0xFF) == 0xF0)
            {
                byte[] sysex = new byte[data.Length];
                for (int i = 0; i < data.Length; i++) sysex[i] = (byte)(data[i] & 0xFF);
                return SendSysExLocked(sysex);
            }
            if (TryPackShortMessage(data, out uint packed))
            {
                return midiOutShortMsg(_hMidiOut, packed) == MMSYSERR_NOERROR;
            }
            return false;
        }
    }

    private void RunLoop()
    {
        double lastKeepAliveMs = 0;
        double lastEnumMs = 0;
        double nextRetryOpenMs = 0;
        bool busy = false;
        (int InId, int OutId, string? Name) found = (-1, -1, null);

        try
        {
            while (!_cts.IsCancellationRequested)
            {
                double now = Clock.NowMs();
                bool rbRunning = IsRekordboxProcessRunning();
                bool isOpen;
                lock (_gate) isOpen = _hMidiIn != IntPtr.Zero || _hMidiOut != IntPtr.Zero;

                // 1. Immediately yield port when rekordbox appears or direct MIDI is disabled.
                if (isOpen && (!ShouldHoldPort(rbRunning, _enabled, true) || _deviceLost))
                {
                    ClosePorts();
                    isOpen = false;
                    _deviceLost = false;
                    busy = rbRunning;
                }

                // 2. Enumerate devices read-only (every 500 ms when closed, every 1000 ms when open to detect unplug).
                double enumInterval = isOpen ? 1000.0 : 500.0;
                if (now - lastEnumMs >= enumInterval)
                {
                    lastEnumMs = now;
                    found = FindFlx4Devices();
                    if (isOpen && found.InId < 0 && found.OutId < 0)
                    {
                        ClosePorts();
                        isOpen = false;
                    }
                }

                bool present = found.InId >= 0 || found.OutId >= 0;

                // 3. Open only when rekordbox is NOT running, enabled, and FLX4 is present.
                if (!isOpen && ShouldHoldPort(rbRunning, _enabled, present) && now >= nextRetryOpenMs)
                {
                    var result = TryOpenPorts(found.InId, found.OutId);
                    isOpen = result.Opened;
                    busy = result.Busy;
                    if (isOpen)
                    {
                        // Immediately request full analog state snapshot on open.
                        lock (_gate)
                        {
                            if (_hMidiOut != IntPtr.Zero) SendSysExLocked(Flx4KeepAliveSysEx);
                        }
                        lastKeepAliveMs = now;
                    }
                    else
                    {
                        nextRetryOpenMs = now + 1000.0;
                    }
                }
                else if (rbRunning)
                {
                    busy = present;
                }
                else if (!present)
                {
                    busy = false;
                }

                // 4. Send documented FLX4 keep-alive SysEx every 200 ms while open.
                if (isOpen && now - lastKeepAliveMs >= 200.0)
                {
                    lastKeepAliveMs = now;
                    bool ok;
                    lock (_gate)
                    {
                        ok = _hMidiOut == IntPtr.Zero || SendSysExLocked(Flx4KeepAliveSysEx);
                    }
                    if (!ok)
                    {
                        // Device likely unplugged.
                        ClosePorts();
                        isOpen = false;
                        lastEnumMs = 0;
                    }
                }

                UpdateStatus(present, isOpen, busy, present ? found.Name : null);

                // Poll at 50 ms when holding the port so rekordbox startup causes release well under 300 ms.
                int sleepMs = isOpen ? 50 : 250;
                if (_cts.Token.WaitHandle.WaitOne(sleepMs)) break;
            }
        }
        finally
        {
            ClosePorts();
        }
    }

    private (bool Opened, bool Busy) TryOpenPorts(int inId, int outId)
    {
        // Final double-check right before opening WinMM handles.
        if (IsRekordboxProcessRunning() || !_enabled) return (false, false);

        lock (_gate)
        {
            if (_hMidiIn != IntPtr.Zero || _hMidiOut != IntPtr.Zero) return (true, false);

            IntPtr hIn = IntPtr.Zero;
            IntPtr hOut = IntPtr.Zero;
            try
            {
                if (inId >= 0)
                {
                    uint rIn = midiInOpen(out hIn, (uint)inId, _callbackDelegate, IntPtr.Zero, CALLBACK_FUNCTION);
                    if (rIn != MMSYSERR_NOERROR)
                    {
                        return (false, rIn == MMSYSERR_ALLOCATED);
                    }
                    uint rStart = midiInStart(hIn);
                    if (rStart != MMSYSERR_NOERROR)
                    {
                        midiInClose(hIn);
                        return (false, false);
                    }
                }

                if (outId >= 0)
                {
                    uint rOut = midiOutOpen(out hOut, (uint)outId, IntPtr.Zero, IntPtr.Zero, CALLBACK_NULL);
                    if (rOut != MMSYSERR_NOERROR)
                    {
                        if (hIn != IntPtr.Zero)
                        {
                            midiInStop(hIn);
                            midiInReset(hIn);
                            midiInClose(hIn);
                        }
                        return (false, rOut == MMSYSERR_ALLOCATED);
                    }
                }

                _hMidiIn = hIn;
                _hMidiOut = hOut;
                _deviceLost = false;
                return (true, false);
            }
            catch
            {
                if (hIn != IntPtr.Zero) { try { midiInStop(hIn); midiInReset(hIn); midiInClose(hIn); } catch { } }
                if (hOut != IntPtr.Zero) { try { midiOutReset(hOut); midiOutClose(hOut); } catch { } }
                return (false, false);
            }
        }
    }

    private void ClosePorts()
    {
        lock (_gate)
        {
            if (_hMidiIn != IntPtr.Zero)
            {
                IntPtr h = _hMidiIn;
                _hMidiIn = IntPtr.Zero;
                try { midiInStop(h); } catch { }
                try { midiInReset(h); } catch { }
                try { midiInClose(h); } catch { }
            }
            if (_hMidiOut != IntPtr.Zero)
            {
                IntPtr h = _hMidiOut;
                _hMidiOut = IntPtr.Zero;
                try { midiOutReset(h); } catch { }
                try { midiOutClose(h); } catch { }
            }
        }
    }

    private bool SendSysExLocked(byte[] sysex)
    {
        if (_hMidiOut == IntPtr.Zero || sysex.Length == 0) return false;
        IntPtr dataPtr = Marshal.AllocHGlobal(sysex.Length);
        IntPtr hdrPtr = Marshal.AllocHGlobal(Marshal.SizeOf<MIDIHDR>());
        bool prepared = false;
        try
        {
            Marshal.Copy(sysex, 0, dataPtr, sysex.Length);
            var hdr = new MIDIHDR
            {
                lpData = dataPtr,
                dwBufferLength = (uint)sysex.Length,
                dwBytesRecorded = (uint)sysex.Length
            };
            Marshal.StructureToPtr(hdr, hdrPtr, false);

            uint hr = midiOutPrepareHeader(_hMidiOut, hdrPtr, (uint)Marshal.SizeOf<MIDIHDR>());
            if (hr != MMSYSERR_NOERROR) return false;
            prepared = true;

            hr = midiOutLongMsg(_hMidiOut, hdrPtr, (uint)Marshal.SizeOf<MIDIHDR>());
            return hr == MMSYSERR_NOERROR;
        }
        finally
        {
            if (prepared && _hMidiOut != IntPtr.Zero)
            {
                // Spin briefly if driver is still completing SysEx transmission before unpreparing.
                for (int i = 0; i < 20; i++)
                {
                    uint uhr = midiOutUnprepareHeader(_hMidiOut, hdrPtr, (uint)Marshal.SizeOf<MIDIHDR>());
                    if (uhr == MMSYSERR_NOERROR) break;
                    Thread.Sleep(1);
                }
            }
            Marshal.FreeHGlobal(hdrPtr);
            Marshal.FreeHGlobal(dataPtr);
        }
    }

    private void OnWinMmMidiIn(IntPtr hMidiIn, uint wMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2)
    {
        if (wMsg == MIM_CLOSE)
        {
            _deviceLost = true;
            return;
        }
        if (wMsg != MIM_DATA) return;

        int[]? bytes = DecodeShortMessage(unchecked((uint)dwParam1.ToInt64()));
        if (bytes is not null)
        {
            _onMidiIn(new MidiMsg("midi", Clock.NowMs(), bytes));
        }
    }

    private void UpdateStatus(bool present, bool open, bool busy, string? device)
    {
        var next = new MidiStatus(present, open, busy, device);
        bool changed;
        lock (_gate)
        {
            changed = next != _status;
            if (changed) _status = next;
        }
        if (changed) _onStatus(next);
    }

    // ───────────── Pure Helpers (covered by --selftest) ─────────────

    public static bool IsFlx4DeviceName(string? name) =>
        !string.IsNullOrEmpty(name) && name.Contains("FLX4", StringComparison.OrdinalIgnoreCase);

    public static bool ShouldHoldPort(bool rekordboxRunning, bool midiEnabled, bool devicePresent) =>
        !rekordboxRunning && midiEnabled && devicePresent;

    public static int[]? DecodeShortMessage(uint dwParam1)
    {
        int status = (int)(dwParam1 & 0xFF);
        int d1 = (int)((dwParam1 >> 8) & 0xFF);
        int d2 = (int)((dwParam1 >> 16) & 0xFF);

        if (status < 0x80) return null;

        int len = (status & 0xF0) switch
        {
            0x80 or 0x90 or 0xA0 or 0xB0 or 0xE0 => 3,
            0xC0 or 0xD0 => 2,
            0xF0 => status switch
            {
                0xF1 or 0xF3 => 2,
                0xF2 => 3,
                0xF6 or 0xF8 or 0xFA or 0xFB or 0xFC or 0xFE or 0xFF => 1,
                _ => 0
            },
            _ => 0
        };

        return len switch
        {
            1 => [status],
            2 => [status, d1],
            3 => [status, d1, d2],
            _ => null
        };
    }

    public static bool TryPackShortMessage(int[] data, out uint packed)
    {
        packed = 0;
        if (data.Length is < 1 or > 3) return false;
        int status = data[0] & 0xFF;
        if (status < 0x80 || status == 0xF0) return false;
        uint p = (uint)status;
        if (data.Length >= 2) p |= (uint)((data[1] & 0xFF) << 8);
        if (data.Length >= 3) p |= (uint)((data[2] & 0xFF) << 16);
        packed = p;
        return true;
    }

    /// <summary>
    /// Fast, allocation-free check for whether any rekordbox.exe process exists.
    /// </summary>
    public static bool IsRekordboxProcessRunning()
    {
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return true; // Fail safe: assume running if snapshot fails.
        try
        {
            var entry = new PROCESSENTRY32W { dwSize = (uint)Marshal.SizeOf<PROCESSENTRY32W>() };
            if (!Process32FirstW(snap, ref entry)) return false;
            do
            {
                if (entry.szExeFile.Equals("rekordbox.exe", StringComparison.OrdinalIgnoreCase))
                    return true;
            } while (Process32NextW(snap, ref entry));
            return false;
        }
        finally
        {
            CloseHandle(snap);
        }
    }

    /// <summary>
    /// Read-only WinMM device enumeration for the FLX4 (never opens any port).
    /// </summary>
    public static (int InId, int OutId, string? Name) FindFlx4Devices()
    {
        int inId = -1, outId = -1;
        string? name = null;

        uint nIn = midiInGetNumDevs();
        uint inCapsSize = (uint)Marshal.SizeOf<MIDIINCAPS>();
        for (uint i = 0; i < nIn; i++)
        {
            if (midiInGetDevCapsW((UIntPtr)i, out var caps, inCapsSize) == MMSYSERR_NOERROR &&
                IsFlx4DeviceName(caps.szPname))
            {
                inId = (int)i;
                name = caps.szPname;
                break;
            }
        }

        uint nOut = midiOutGetNumDevs();
        uint outCapsSize = (uint)Marshal.SizeOf<MIDIOUTCAPS>();
        for (uint i = 0; i < nOut; i++)
        {
            if (midiOutGetDevCapsW((UIntPtr)i, out var caps, outCapsSize) == MMSYSERR_NOERROR &&
                IsFlx4DeviceName(caps.szPname))
            {
                outId = (int)i;
                name ??= caps.szPname;
                break;
            }
        }

        return (inId, outId, name);
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _cts.Cancel();
        if (_thread.IsAlive) _thread.Join(TimeSpan.FromSeconds(2));
        ClosePorts();
        _cts.Dispose();
    }

    // ───────────── WinMM & Kernel32 P/Invoke ─────────────

    private delegate void MidiInProc(IntPtr hMidiIn, uint wMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct MIDIINCAPS
    {
        public ushort wMid, wPid;
        public uint vDriverVersion;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szPname;
        public uint dwSupport;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct MIDIOUTCAPS
    {
        public ushort wMid, wPid;
        public uint vDriverVersion;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szPname;
        public ushort wTechnology, wVoices, wNotes, wChannelMask;
        public uint dwSupport;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MIDIHDR
    {
        public IntPtr lpData;
        public uint dwBufferLength;
        public uint dwBytesRecorded;
        public IntPtr dwUser;
        public uint dwFlags;
        public IntPtr lpNext;
        public IntPtr reserved;
        public uint dwOffset;
        public IntPtr dwReserved0;
        public IntPtr dwReserved1;
        public IntPtr dwReserved2;
        public IntPtr dwReserved3;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PROCESSENTRY32W
    {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [DllImport("winmm.dll")] private static extern uint midiInGetNumDevs();
    [DllImport("winmm.dll", CharSet = CharSet.Unicode)] private static extern uint midiInGetDevCapsW(UIntPtr uDeviceID, out MIDIINCAPS caps, uint cbCaps);
    [DllImport("winmm.dll")] private static extern uint midiInOpen(out IntPtr phmi, uint uDeviceID, MidiInProc dwCallback, IntPtr dwInstance, uint fdwOpen);
    [DllImport("winmm.dll")] private static extern uint midiInStart(IntPtr hmi);
    [DllImport("winmm.dll")] private static extern uint midiInStop(IntPtr hmi);
    [DllImport("winmm.dll")] private static extern uint midiInReset(IntPtr hmi);
    [DllImport("winmm.dll")] private static extern uint midiInClose(IntPtr hmi);

    [DllImport("winmm.dll")] private static extern uint midiOutGetNumDevs();
    [DllImport("winmm.dll", CharSet = CharSet.Unicode)] private static extern uint midiOutGetDevCapsW(UIntPtr uDeviceID, out MIDIOUTCAPS caps, uint cbCaps);
    [DllImport("winmm.dll")] private static extern uint midiOutOpen(out IntPtr phmo, uint uDeviceID, IntPtr dwCallback, IntPtr dwInstance, uint fdwOpen);
    [DllImport("winmm.dll")] private static extern uint midiOutShortMsg(IntPtr hmo, uint dwMsg);
    [DllImport("winmm.dll")] private static extern uint midiOutPrepareHeader(IntPtr hmo, IntPtr lpMidiOutHdr, uint cbMidiOutHdr);
    [DllImport("winmm.dll")] private static extern uint midiOutUnprepareHeader(IntPtr hmo, IntPtr lpMidiOutHdr, uint cbMidiOutHdr);
    [DllImport("winmm.dll")] private static extern uint midiOutLongMsg(IntPtr hmo, IntPtr lpMidiOutHdr, uint cbMidiOutHdr);
    [DllImport("winmm.dll")] private static extern uint midiOutReset(IntPtr hmo);
    [DllImport("winmm.dll")] private static extern uint midiOutClose(IntPtr hmo);

    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr hObject);
}
