namespace DroproomBridge;

// On a Mac the app listens by itself: it hears the sound of the computer, and macOS lets it use the FLX4 beside rekordbox.
// So the helper only reads the window and the library there, and these two say that they have nothing to do.

public sealed class AudioCapture : IDisposable
{
    public AudioStatus CurrentStatus { get; } = new("off", "off", null, 48000, 0, null, []);
    public AudioCapture(Action<byte[]> onFrame, Action<AudioStatus> onStatus) { }
    public void Start() { }
    public void SetSource(string source, string? deviceId = null, string? processName = null) { }
    public void RefreshDevices() { }
    public void Dispose() { }
}

public sealed class MidiPort : IDisposable
{
    public MidiStatus CurrentStatus { get; } = new(false, false, false, null);
    public MidiPort(Action<MidiMsg> onMidiIn, Action<MidiStatus> onStatus) { }
    public void Start() { }
    public void SetEnabled(bool enabled) { }
    public bool SendMidiOut(int[] data) => false;
    public void Dispose() { }
}
