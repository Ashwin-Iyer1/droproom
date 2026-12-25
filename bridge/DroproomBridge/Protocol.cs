using System.Buffers.Binary;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.Json.Serialization.Metadata;
using System.Threading.Channels;

namespace DroproomBridge;

/// <summary>
/// Monotonic high-resolution bridge clock in milliseconds: QueryPerformanceCounter on Windows, mach_absolute_time on a Mac.
/// </summary>
public static class Clock
{
    private static readonly double TicksToMs = 1000.0 / Stopwatch.Frequency;

    public static double NowMs() => Stopwatch.GetTimestamp() * TicksToMs;

    /// <summary>
    /// Converts a WASAPI QPC position (always in 100-nanosecond units) to bridge milliseconds.
    /// </summary>
    public static double Qpc100NsToMs(ulong qpc100Ns) => qpc100Ns / 10_000.0;
}

public static class Protocol
{
    public const int Version = 1;
    public const int AudioHeaderBytes = 24;
    public const byte AudioKind = 1;
    public const ushort AudioFlagDiscontinuity = 1;
    public const ushort AudioFlagSilent = 2;

    public static string Serialize<T>(T msg) => JsonSerializer.Serialize(msg, TypeOf<T>());
    public static T? Deserialize<T>(string json) => JsonSerializer.Deserialize(json, TypeOf<T>());
    private static JsonTypeInfo<T> TypeOf<T>() => (JsonTypeInfo<T>)Messages.Default.GetTypeInfo(typeof(T))!;

    /// <summary>
    /// Encodes an interleaved stereo float32 audio frame into the 24-byte LE header + payload wire format.
    /// </summary>
    public static byte[] EncodeAudioFrame(
        ReadOnlySpan<float> interleavedStereo,
        uint sampleRate,
        uint sequence,
        double captureTimeMs,
        bool discontinuity,
        bool silent,
        byte channels = 2)
    {
        uint frameCount = (uint)(interleavedStereo.Length / channels);
        int totalBytes = AudioHeaderBytes + interleavedStereo.Length * sizeof(float);
        byte[] packet = new byte[totalBytes];
        Span<byte> span = packet.AsSpan();

        span[0] = AudioKind;
        span[1] = channels;
        ushort flags = 0;
        if (discontinuity) flags |= AudioFlagDiscontinuity;
        if (silent) flags |= AudioFlagSilent;
        BinaryPrimitives.WriteUInt16LittleEndian(span.Slice(2, 2), flags);
        BinaryPrimitives.WriteUInt32LittleEndian(span.Slice(4, 4), sampleRate);
        BinaryPrimitives.WriteUInt32LittleEndian(span.Slice(8, 4), sequence);
        BinaryPrimitives.WriteUInt32LittleEndian(span.Slice(12, 4), frameCount);
        BinaryPrimitives.WriteDoubleLittleEndian(span.Slice(16, 8), captureTimeMs);

        if (!silent && interleavedStereo.Length > 0)
        {
            var srcBytes = System.Runtime.InteropServices.MemoryMarshal.AsBytes(interleavedStereo);
            srcBytes.CopyTo(span.Slice(AudioHeaderBytes));
        }

        return packet;
    }

    /// <summary>
    /// Encodes a silent stereo float32 audio frame without allocating a float buffer.
    /// </summary>
    public static byte[] EncodeSilentAudioFrame(
        uint frameCount,
        uint sampleRate,
        uint sequence,
        double captureTimeMs,
        bool discontinuity,
        byte channels = 2)
    {
        int totalBytes = AudioHeaderBytes + (int)frameCount * channels * sizeof(float);
        byte[] packet = new byte[totalBytes]; // zero-initialized
        Span<byte> span = packet.AsSpan();

        span[0] = AudioKind;
        span[1] = channels;
        ushort flags = AudioFlagSilent;
        if (discontinuity) flags |= AudioFlagDiscontinuity;
        BinaryPrimitives.WriteUInt16LittleEndian(span.Slice(2, 2), flags);
        BinaryPrimitives.WriteUInt32LittleEndian(span.Slice(4, 4), sampleRate);
        BinaryPrimitives.WriteUInt32LittleEndian(span.Slice(8, 4), sequence);
        BinaryPrimitives.WriteUInt32LittleEndian(span.Slice(12, 4), frameCount);
        BinaryPrimitives.WriteDoubleLittleEndian(span.Slice(16, 8), captureTimeMs);
        return packet;
    }

    public readonly record struct AudioFrameHeader(
        byte Kind,
        byte Channels,
        ushort Flags,
        uint SampleRate,
        uint Sequence,
        uint FrameCount,
        double CaptureTimeMs)
    {
        public bool Discontinuity => (Flags & AudioFlagDiscontinuity) != 0;
        public bool Silent => (Flags & AudioFlagSilent) != 0;
    }

    public static bool TryDecodeAudioHeader(ReadOnlySpan<byte> packet, out AudioFrameHeader header)
    {
        if (packet.Length < AudioHeaderBytes)
        {
            header = default;
            return false;
        }
        byte kind = packet[0];
        byte channels = packet[1];
        ushort flags = BinaryPrimitives.ReadUInt16LittleEndian(packet.Slice(2, 2));
        uint sampleRate = BinaryPrimitives.ReadUInt32LittleEndian(packet.Slice(4, 4));
        uint sequence = BinaryPrimitives.ReadUInt32LittleEndian(packet.Slice(8, 4));
        uint frameCount = BinaryPrimitives.ReadUInt32LittleEndian(packet.Slice(12, 4));
        double captureTimeMs = BinaryPrimitives.ReadDoubleLittleEndian(packet.Slice(16, 8));
        header = new AudioFrameHeader(kind, channels, flags, sampleRate, sequence, frameCount, captureTimeMs);
        return kind == AudioKind && channels > 0 && packet.Length == AudioHeaderBytes + frameCount * channels * sizeof(float);
    }

    public static double Round4(double v) => Math.Round(v, 4, MidpointRounding.AwayFromZero);
    public static double Round3(double v) => Math.Round(v, 3, MidpointRounding.AwayFromZero);
    public static double Round2(double v) => Math.Round(v, 2, MidpointRounding.AwayFromZero);
}

/// <summary>
/// How the messages are written as JSON, worked out while building: the Mac's helper is machine code and cannot look at types while
/// it runs. Every type that is sent on its own has to be listed.
/// </summary>
[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, GenerationMode = JsonSourceGenerationMode.Metadata)]
[JsonSerializable(typeof(BridgeReady))]
[JsonSerializable(typeof(HelloMsg))]
[JsonSerializable(typeof(StatusMsg))]
[JsonSerializable(typeof(RbMsg))]
[JsonSerializable(typeof(TrackMsg))]
[JsonSerializable(typeof(WindowMsg))]
[JsonSerializable(typeof(MidiMsg))]
[JsonSerializable(typeof(PongMsg))]
[JsonSerializable(typeof(LogMsg))]
internal sealed partial class Messages : JsonSerializerContext;

// ───────────── Ready line ─────────────

public sealed record BridgeReady(bool Ready, int Version, int Port, string Token);

// ───────────── bridge -> app ─────────────

public sealed record AudioDeviceInfo(string Id, string Name);

public sealed record HelloMsg(string Type, int Version, string Os, double Time);

public sealed record RekordboxStatus(
    bool Running,
    string? Version,
    int? Pid,
    bool Readable,
    bool? MixerVisible,
    bool? PcMasterOut,
    string? Layout,
    string? Mode,
    string? Problem,
    // only on a Mac: may Droproom read other windows (System Settings, Privacy & Security, Accessibility)?
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] bool? Allowed = null);

public sealed record AudioStatus(
    string Source,
    string State,
    string? Device,
    int SampleRate,
    double Peak,
    string? Error,
    AudioDeviceInfo[] LineInputs);

public sealed record MidiStatus(
    bool Present,
    bool Open,
    bool Busy,
    string? Device);

public sealed record LibraryStatus(
    string State,
    int Tracks,
    int WithPhrases);

public sealed record StatusMsg(
    string Type,
    double Time,
    RekordboxStatus Rekordbox,
    AudioStatus Audio,
    MidiStatus Midi,
    LibraryStatus Library);

public sealed class RbDeckDelta
{
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public bool? Loaded { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public string? Title { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public string? Artist { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public string? Key { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public double? Bpm { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public double? TrackBpm { get; set; }
    /// <summary>Repeated with every reading until 1.5 s after the last change, so that the app can tell a stopped deck from a late reading.</summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public double? Elapsed { get; set; }
    /// <summary>How old that reading was when the message was sent, milliseconds.</summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public double? ElapsedAge { get; set; }
    /// <summary>Clock time of that reading. Becomes ElapsedAge when the message leaves.</summary>
    [JsonIgnore] public double ElapsedReadMs { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public double? Remaining { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public double? Hi { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public double? Mid { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public double? Low { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public double? Fader { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public double? Cfx { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public bool? Sync { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public double[]? Pads { get; set; }

    [JsonIgnore]
    public bool IsEmpty =>
        Loaded is null && Title is null && Artist is null && Key is null &&
        Bpm is null && TrackBpm is null && Elapsed is null && Remaining is null &&
        Hi is null && Mid is null && Low is null &&
        Fader is null && Cfx is null && Sync is null && Pads is null;

    public void MergeFrom(RbDeckDelta other)
    {
        if (other.Loaded is not null) Loaded = other.Loaded;
        if (other.Title is not null) Title = other.Title;
        if (other.Artist is not null) Artist = other.Artist;
        if (other.Key is not null) Key = other.Key;
        if (other.Bpm is not null) Bpm = other.Bpm;
        if (other.TrackBpm is not null) TrackBpm = other.TrackBpm;
        if (other.Elapsed is not null) { Elapsed = other.Elapsed; ElapsedAge = other.ElapsedAge; ElapsedReadMs = other.ElapsedReadMs; }
        if (other.Remaining is not null) Remaining = other.Remaining;
        if (other.Hi is not null) Hi = other.Hi;
        if (other.Mid is not null) Mid = other.Mid;
        if (other.Low is not null) Low = other.Low;
        if (other.Fader is not null) Fader = other.Fader;
        if (other.Cfx is not null) Cfx = other.Cfx;
        if (other.Sync is not null) Sync = other.Sync;
        if (other.Pads is not null) Pads = other.Pads;
    }

    public RbDeckDelta Clone() => new()
    {
        Loaded = Loaded,
        Title = Title,
        Artist = Artist,
        Key = Key,
        Bpm = Bpm,
        TrackBpm = TrackBpm,
        Elapsed = Elapsed,
        ElapsedAge = ElapsedAge,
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

public sealed class RbMixerDelta
{
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public double? Crossfader { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public double? FxDepth { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public bool? FxOn { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public string? FxName { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public string? CfxName { get; set; }

    [JsonIgnore]
    public bool IsEmpty =>
        Crossfader is null && FxDepth is null && FxOn is null && FxName is null && CfxName is null;

    public void MergeFrom(RbMixerDelta other)
    {
        if (other.Crossfader is not null) Crossfader = other.Crossfader;
        if (other.FxDepth is not null) FxDepth = other.FxDepth;
        if (other.FxOn is not null) FxOn = other.FxOn;
        if (other.FxName is not null) FxName = other.FxName;
        if (other.CfxName is not null) CfxName = other.CfxName;
    }

    public RbMixerDelta Clone() => new()
    {
        Crossfader = Crossfader,
        FxDepth = FxDepth,
        FxOn = FxOn,
        FxName = FxName,
        CfxName = CfxName
    };
}

public sealed class RbMsg
{
    public string Type { get; set; } = "rb";
    public double Time { get; set; }
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public bool? Full { get; set; }
    public RbDeckDelta[] Decks { get; set; } = [new(), new()];
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public RbMixerDelta? Mixer { get; set; }

    /// <summary>Sets the time of the message to now and says how old the time readings in it are.</summary>
    public RbMsg Stamp()
    {
        Time = Clock.NowMs();
        foreach (var d in Decks) d.ElapsedAge = d.Elapsed is null ? null : Protocol.Round2(Math.Max(0.0, Time - d.ElapsedReadMs));
        return this;
    }
}

public sealed record TrackBeats(double[] T, int[] N);
public sealed record TrackPhrase(int Beat, int EndBeat, string Kind, string Label);
/// <summary>End = where the loop ends, null for a cue without a loop.</summary>
public sealed record TrackCue(int Index, double T, bool Hot, string? Color, bool Loop, double? End = null);
public sealed record TrackWave(double[] Level, double[] Low);
public sealed record TrackPerBeat(double[] Low, double[] Level, double[] High);
/// <summary>Waveform over time. Low and Level are base64, one byte per value.</summary>
public sealed record TrackEnvelope(int Rate, string Low, string Level);

public sealed record TrackMsg(
    string Type,
    double Time,
    int Deck,
    string Title,
    string Artist,
    double Confidence,
    double DurationSec,
    TrackBeats Beats,
    string? Mood,
    TrackPhrase[] Phrases,
    TrackCue[] Cues,
    TrackWave Wave,
    TrackPerBeat PerBeat,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] TrackEnvelope? Env = null);

public sealed record MidiMsg(string Type, double Time, int[] Data);
public sealed record PongMsg(string Type, int Id, double Time);
public sealed record LogMsg(string Type, string Level, string Msg);
public sealed record WindowMsg(string Type, long Hwnd, int X, int Y, int W, int H, bool Minimized);

// ───────────── Normalisation ─────────────

public static class Normalization
{
    /// <summary>
    /// Normalises a bipolar control (such as EQ -50..50 or crossfader -10..10) into [-1, 1] with a small center deadzone.
    /// </summary>
    public static double Bipolar(double raw, double min, double max, double centerSnap = 0.002)
    {
        if (max <= min) return 0.0;
        double mid = (min + max) * 0.5;
        double half = (max - min) * 0.5;
        double v = Math.Clamp((raw - mid) / half, -1.0, 1.0);
        if (Math.Abs(v) < centerSnap) v = 0.0;
        return Protocol.Round4(v);
    }

    /// <summary>
    /// Normalises a unipolar control (such as channel fader 0..100 or FX depth 0..1) into [0, 1].
    /// </summary>
    public static double Unipolar(double raw, double min, double max)
    {
        if (max <= min) return 0.0;
        double v = Math.Clamp((raw - min) / (max - min), 0.0, 1.0);
        return Protocol.Round4(v);
    }

    public static double Crossfader(double raw, double min = -10.0, double max = 10.0) => Bipolar(raw, min, max);
    public static double Eq(double raw, double min = -50.0, double max = 50.0) => Bipolar(raw, min, max);
    public static double Cfx(double raw, double min = 0.0, double max = 1.0) => Bipolar(raw, min, max);
    public static double Fader(double raw, double min = 0.0, double max = 100.0) => Unipolar(raw, min, max);
    public static double FxDepth(double raw, double min = 0.0, double max = 1.0) => Unipolar(raw, min, max);

    /// <summary>
    /// Parses rekordbox time parts such as ("02:16", ".6") or ("-02:14", ".7") into non-negative seconds.
    /// </summary>
    public static bool TryParseTimeSeconds(string? wholePart, string? tenthsPart, out double seconds, out bool isNegative)
    {
        seconds = 0;
        isNegative = false;
        if (string.IsNullOrWhiteSpace(wholePart)) return false;

        ReadOnlySpan<char> s = wholePart.AsSpan().Trim();
        if (s.Length > 0 && s[0] == '-')
        {
            isNegative = true;
            s = s[1..];
        }

        int colon1 = s.IndexOf(':');
        if (colon1 <= 0) return false;

        int colon2 = s[(colon1 + 1)..].IndexOf(':');
        double totalWhole;
        if (colon2 < 0)
        {
            if (!int.TryParse(s[..colon1], NumberStyles.Integer, CultureInfo.InvariantCulture, out int mins)) return false;
            if (!int.TryParse(s[(colon1 + 1)..], NumberStyles.Integer, CultureInfo.InvariantCulture, out int secs)) return false;
            if (mins < 0 || secs < 0 || secs >= 60) return false;
            totalWhole = mins * 60 + secs;
        }
        else
        {
            var rest = s[(colon1 + 1)..];
            if (!int.TryParse(s[..colon1], NumberStyles.Integer, CultureInfo.InvariantCulture, out int hrs)) return false;
            if (!int.TryParse(rest[..colon2], NumberStyles.Integer, CultureInfo.InvariantCulture, out int mins)) return false;
            if (!int.TryParse(rest[(colon2 + 1)..], NumberStyles.Integer, CultureInfo.InvariantCulture, out int secs)) return false;
            if (hrs < 0 || mins < 0 || mins >= 60 || secs < 0 || secs >= 60) return false;
            totalWhole = hrs * 3600 + mins * 60 + secs;
        }

        double frac = 0.0;
        if (!string.IsNullOrWhiteSpace(tenthsPart))
        {
            ReadOnlySpan<char> t = tenthsPart.AsSpan().Trim();
            if (t.Length > 0 && t[0] == '.') t = t[1..];
            if (t.Length > 0 && int.TryParse(t, NumberStyles.Integer, CultureInfo.InvariantCulture, out int d))
            {
                double scale = Math.Pow(10, t.Length);
                frac = d / scale;
            }
        }

        seconds = Math.Round(totalWhole + frac, 1, MidpointRounding.AwayFromZero);
        return true;
    }
}

// ───────────── Session Record & Replay (.drrec) ─────────────

public sealed class SessionRecorder : IDisposable
{
    public static readonly byte[] Magic = "DRRC"u8.ToArray();
    public const uint FormatVersion = 1;
    public const byte RecordJson = 1;
    public const byte RecordAudio = 2;

    private readonly record struct Entry(double OffsetMs, byte Kind, byte[] Payload);

    private readonly Channel<Entry> _channel;
    private readonly double _startMs;
    private readonly Task _writerTask;
    private readonly FileStream _stream;
    private volatile bool _disposed;

    public SessionRecorder(string path)
    {
        string? dir = Path.GetDirectoryName(Path.GetFullPath(path));
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        _stream = new FileStream(path, FileMode.Create, FileAccess.Write, FileShare.Read, 65536);
        _stream.Write(Magic);
        Span<byte> ver = stackalloc byte[4];
        BinaryPrimitives.WriteUInt32LittleEndian(ver, FormatVersion);
        _stream.Write(ver);

        _startMs = Clock.NowMs();
        _channel = Channel.CreateBounded<Entry>(new BoundedChannelOptions(2048)
        {
            SingleReader = true,
            SingleWriter = false,
            FullMode = BoundedChannelFullMode.DropOldest
        });
        _writerTask = Task.Run(WriteLoopAsync);
    }

    public void RecordText(string json)
    {
        if (_disposed) return;
        _channel.Writer.TryWrite(new Entry(Clock.NowMs() - _startMs, RecordJson, Encoding.UTF8.GetBytes(json)));
    }

    public void RecordAudioFrame(byte[] audioPacket)
    {
        if (_disposed) return;
        _channel.Writer.TryWrite(new Entry(Clock.NowMs() - _startMs, RecordAudio, audioPacket));
    }

    private async Task WriteLoopAsync()
    {
        byte[] header = new byte[13];
        try
        {
            await foreach (var entry in _channel.Reader.ReadAllAsync())
            {
                BinaryPrimitives.WriteDoubleLittleEndian(header.AsSpan(0, 8), Math.Max(0, entry.OffsetMs));
                header[8] = entry.Kind;
                BinaryPrimitives.WriteUInt32LittleEndian(header.AsSpan(9, 4), (uint)entry.Payload.Length);
                await _stream.WriteAsync(header);
                await _stream.WriteAsync(entry.Payload);
            }
            await _stream.FlushAsync();
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[record] write error: {ex.Message}");
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _channel.Writer.TryComplete();
        try { _writerTask.Wait(TimeSpan.FromSeconds(3)); } catch { }
        _stream.Dispose();
    }
}

public static class SessionReplayer
{
    public readonly record struct RecordedItem(double OffsetMs, byte Kind, byte[] Payload);

    public static List<RecordedItem> Load(string path)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 65536);
        Span<byte> hdr = stackalloc byte[8];
        fs.ReadExactly(hdr);
        if (!hdr[..4].SequenceEqual(SessionRecorder.Magic))
            throw new InvalidDataException("Not a Droproom recording file (bad magic).");
        uint ver = BinaryPrimitives.ReadUInt32LittleEndian(hdr[4..8]);
        if (ver != SessionRecorder.FormatVersion)
            throw new InvalidDataException($"Unsupported recording version {ver}.");

        var list = new List<RecordedItem>();
        byte[] recHdr = new byte[13];
        while (true)
        {
            int read = ReadUpTo(fs, recHdr);
            if (read == 0) break;
            if (read < 13) break; // truncated trailing record
            double offsetMs = BinaryPrimitives.ReadDoubleLittleEndian(recHdr.AsSpan(0, 8));
            byte kind = recHdr[8];
            uint len = BinaryPrimitives.ReadUInt32LittleEndian(recHdr.AsSpan(9, 4));
            if (len > 16 * 1024 * 1024) throw new InvalidDataException($"Record too large: {len}");
            byte[] payload = new byte[len];
            int pRead = ReadUpTo(fs, payload);
            if (pRead < len) break;
            list.Add(new RecordedItem(offsetMs, kind, payload));
        }
        return list;
    }

    private static int ReadUpTo(Stream s, byte[] buf)
    {
        int total = 0;
        while (total < buf.Length)
        {
            int n = s.Read(buf, total, buf.Length - total);
            if (n == 0) break;
            total += n;
        }
        return total;
    }

    /// <summary>
    /// Rewrites timestamps (and sequence numbers on audio frames) so replayed frames align with the live bridge clock.
    /// </summary>
    public static byte[] RebaseAudioPacket(byte[] original, uint sequence, double nowMs, bool forceDiscontinuity)
    {
        byte[] copy = (byte[])original.Clone();
        if (copy.Length >= Protocol.AudioHeaderBytes)
        {
            if (forceDiscontinuity)
            {
                ushort flags = BinaryPrimitives.ReadUInt16LittleEndian(copy.AsSpan(2, 2));
                flags |= Protocol.AudioFlagDiscontinuity;
                BinaryPrimitives.WriteUInt16LittleEndian(copy.AsSpan(2, 2), flags);
            }
            BinaryPrimitives.WriteUInt32LittleEndian(copy.AsSpan(8, 4), sequence);
            BinaryPrimitives.WriteDoubleLittleEndian(copy.AsSpan(16, 8), nowMs);
        }
        return copy;
    }

    /// <summary>
    /// Updates the top-level "time" field in a recorded JSON message to match the live bridge clock.
    /// </summary>
    public static string RebaseJsonTime(byte[] utf8Json, double nowMs)
    {
        using var doc = JsonDocument.Parse(utf8Json);
        using var ms = new MemoryStream(utf8Json.Length + 32);
        using (var writer = new Utf8JsonWriter(ms))
        {
            writer.WriteStartObject();
            foreach (var prop in doc.RootElement.EnumerateObject())
            {
                if (prop.NameEquals("time"))
                {
                    writer.WriteNumber("time", nowMs);
                }
                else
                {
                    prop.WriteTo(writer);
                }
            }
            writer.WriteEndObject();
        }
        return Encoding.UTF8.GetString(ms.ToArray());
    }
}
