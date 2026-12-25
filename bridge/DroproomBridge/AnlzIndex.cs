using System.Buffers.Binary;
using System.Diagnostics;
using System.Globalization;
using System.Text;

namespace DroproomBridge;

/// <summary>
/// Background, cached indexer and parser for rekordbox USBANLZ analysis files (.DAT, .EXT, .2EX).
/// Indexes track metadata in low-priority background mode with a disk cache invalidated by mtime+size,
/// and parses full beat grids, phrases, cues, 600-point waveform overview, and per-beat 3-band energy on lookup.
/// </summary>
public sealed class AnlzIndex : IDisposable
{
    private const uint CacheMagic = 0x58444E41; // "ANDX"
    private const uint CacheVersion = 1;
    private const int OverviewPoints = 600;
    private const double DetailEntriesPerSec = 150.0;

    // Standard Pioneer XOR unmask key for masked PSSI tags (rekordbox 6+).
    private static readonly byte[] PssiMaskKey =
    [
        0xCB, 0xE1, 0xEE, 0xFA, 0xE5, 0xEE, 0xAD, 0xEE, 0xE9, 0xD2,
        0xE9, 0xEB, 0xE1, 0xE9, 0xF3, 0xE8, 0xE9, 0xF4, 0xE1
    ];

    private static readonly string[] AudioExtensions = [".mp3", ".flac", ".wav", ".aiff", ".aif", ".m4a", ".aac", ".ogg", ".opus", ".alac", ".mp4"];

    private readonly string _anlzRoot;
    private readonly string _cachePath;
    private readonly Action<LibraryStatus> _onStatus;
    private readonly CancellationTokenSource _cts = new();
    private readonly object _gate = new();
    private readonly Thread _thread;

    private List<IndexEntry> _entries = [];
    private LibraryStatus _status = new("indexing", 0, 0);
    private double _indexElapsedMs;
    private bool _loadedFromCache;
    private bool _disposed;
    private readonly ManualResetEventSlim _built = new(false);
    private readonly AutoResetEvent _again = new(false);

    public LibraryStatus CurrentStatus { get { lock (_gate) return _status; } }
    public double IndexElapsedMs => Volatile.Read(ref _indexElapsedMs);
    public bool LoadedFromCache => _loadedFromCache;

    /// <summary>%APPDATA%\Pioneer on Windows, ~/Library/Pioneer on a Mac. Inside, both look the same.</summary>
    public static string DefaultAnlzRoot => Path.Combine(
        OperatingSystem.IsMacOS()
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Library")
            : Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
        "Pioneer", "rekordbox", "share", "PIONEER", "USBANLZ");

    /// <summary>%LOCALAPPDATA% on Windows, ~/Library/Application Support on a Mac.</summary>
    public static string DefaultCachePath => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "Droproom", "anlz-index-v1.bin");

    public AnlzIndex(Action<LibraryStatus> onStatus, string? anlzRoot = null, string? cachePath = null)
    {
        _onStatus = onStatus;
        _anlzRoot = anlzRoot ?? DefaultAnlzRoot;
        _cachePath = cachePath ?? DefaultCachePath;
        _thread = new Thread(IndexThread)
        {
            Name = "DroproomAnlzIndex",
            IsBackground = true,
            Priority = ThreadPriority.BelowNormal
        };
    }

    public void Start() => _thread.Start();

    public void WaitReady(TimeSpan timeout) => _built.Wait(timeout);

    /// <summary>Looks for tracks that were analysed since the last time. Calls onStatus only when something changed.</summary>
    public void Refresh() => _again.Set();

    private void IndexThread()
    {
        BuildIndex();
        _built.Set();
        while (!_cts.IsCancellationRequested)
        {
            if (WaitHandle.WaitAny([_again, _cts.Token.WaitHandle]) != 0) return;
            BuildIndex();
        }
    }

    private void BuildIndex()
    {
        bool first = !_built.IsSet;
        var sw = Stopwatch.StartNew();
        try
        {
            if (!Directory.Exists(_anlzRoot))
            {
                SetStatus(new LibraryStatus("missing", 0, 0));
                return;
            }

            if (first) SetStatus(new LibraryStatus("indexing", 0, 0));

            Dictionary<string, IndexEntry> cached = LoadCache(_cachePath);
            var fresh = new List<IndexEntry>(Math.Max(256, cached.Count));
            int cacheHits = 0;
            int parsedCount = 0;
            int withPhrases = 0;

            foreach (string datPath in Directory.EnumerateFiles(_anlzRoot, "ANLZ0000.DAT", SearchOption.AllDirectories))
            {
                if (_cts.IsCancellationRequested) return;

                string relKey = Path.GetRelativePath(_anlzRoot, datPath);
                string extPath = Path.ChangeExtension(datPath, ".EXT");
                string twoExPath = Path.ChangeExtension(datPath, ".2EX");

                GetFileStamp(datPath, out long datTicks, out long datSize);
                GetFileStamp(extPath, out long extTicks, out long extSize);
                GetFileStamp(twoExPath, out long twoExTicks, out long twoExSize);

                if (cached.TryGetValue(relKey, out var existing) &&
                    existing.DatTicks == datTicks && existing.DatSize == datSize &&
                    existing.ExtTicks == extTicks && existing.ExtSize == extSize &&
                    existing.TwoExTicks == twoExTicks && existing.TwoExSize == twoExSize)
                {
                    fresh.Add(existing);
                    if (existing.HasPhrases) withPhrases++;
                    cacheHits++;
                    continue;
                }

                IndexEntry? parsed = ScanEntryQuick(relKey, datPath, extPath, datTicks, datSize, extTicks, extSize, twoExTicks, twoExSize);
                if (parsed is not null)
                {
                    fresh.Add(parsed);
                    if (parsed.HasPhrases) withPhrases++;
                    parsedCount++;
                }
            }

            sw.Stop();
            Volatile.Write(ref _indexElapsedMs, sw.Elapsed.TotalMilliseconds);
            _loadedFromCache = parsedCount == 0 && cacheHits > 0;

            lock (_gate) _entries = fresh;
            SetStatus(new LibraryStatus("ready", fresh.Count, withPhrases), force: !first && parsedCount > 0);

            if (parsedCount > 0 || fresh.Count != cached.Count)
            {
                SaveCache(_cachePath, fresh);
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[library] indexing failed: {ex.Message}");
            SetStatus(new LibraryStatus("missing", 0, 0));
        }
    }

    private void SetStatus(LibraryStatus next, bool force = false)
    {
        bool changed;
        lock (_gate)
        {
            changed = next != _status;
            if (changed) _status = next;
        }
        if (changed || force) _onStatus(next);
    }

    /// <summary>
    /// Looks up a deck's track by title, artist, duration, and BPM, returning a populated TrackMsg
    /// (or confidence = 0 with empty arrays if no reliable match exists).
    /// </summary>
    public TrackMsg Lookup(int deck, string title, string artist, double durationSec, double bpm, double tempo = 1.0)
    {
        double now = Clock.NowMs();
        if (string.IsNullOrWhiteSpace(title))
            return EmptyTrackMsg(now, deck, "", "", durationSec);

        List<IndexEntry> snapshot;
        lock (_gate) snapshot = _entries;
        if (snapshot.Count == 0)
            return EmptyTrackMsg(now, deck, title, artist, durationSec);

        var match = MatchBestEntry(snapshot, title, artist, durationSec, bpm, tempo);
        if (match.Entry is null || match.Confidence <= 0.0)
            return EmptyTrackMsg(now, deck, title, artist, durationSec);

        try
        {
            string datPath = Path.Combine(_anlzRoot, match.Entry.RelDatPath);
            string extPath = Path.ChangeExtension(datPath, ".EXT");
            string twoExPath = Path.ChangeExtension(datPath, ".2EX");

            byte[]? datBytes = File.Exists(datPath) ? File.ReadAllBytes(datPath) : null;
            byte[]? extBytes = File.Exists(extPath) ? File.ReadAllBytes(extPath) : null;
            byte[]? twoExBytes = File.Exists(twoExPath) ? File.ReadAllBytes(twoExPath) : null;

            return ParseFullTrack(now, deck, title, artist, match.Confidence, match.Entry.DurationSec > 0 ? match.Entry.DurationSec : durationSec, datBytes, extBytes, twoExBytes);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[library] parse error on lookup: {ex.Message}");
            return EmptyTrackMsg(now, deck, title, artist, durationSec);
        }
    }

    public static TrackMsg EmptyTrackMsg(double timeMs, int deck, string title, string artist, double durationSec) =>
        new(
            "track",
            timeMs,
            deck,
            title,
            artist,
            0.0,
            Math.Max(0.0, Protocol.Round2(durationSec)),
            new TrackBeats([], []),
            null,
            [],
            [],
            new TrackWave([], []),
            new TrackPerBeat([], [], []));

    // ───────────── Matching Engine ─────────────

    public readonly record struct MatchResult(IndexEntry? Entry, double Confidence);

    public static MatchResult MatchBestEntry(
        IReadOnlyList<IndexEntry> entries,
        string title,
        string artist,
        double durationSec,
        double bpm,
        double tempo = 1.0)
    {
        string normTitle = NormalizeText(title);
        if (string.IsNullOrEmpty(normTitle)) return new(null, 0.0);

        string normArtist = NormalizeText(artist);
        string[] titleTokens = Tokenize(normTitle);
        string[] artistTokens = Tokenize(normArtist);
        string[] combinedTokens = artistTokens.Length > 0 ? [.. artistTokens, .. titleTokens] : titleTokens;

        IndexEntry? best = null;
        double bestScore = 0.0;
        double secondScore = 0.0;
        double bestNameScore = 0.0;

        for (int i = 0; i < entries.Count; i++)
        {
            var e = entries[i];
            double nameScore = ScoreNameMatch(normTitle, normArtist, titleTokens, artistTokens, combinedTokens, e);
            if (nameScore < 0.42) continue;

            double bonus = 0.0;
            bool hasDur = durationSec > 5.0 && e.DurationSec > 5.0;
            if (hasDur)
            {
                // The length decides: a radio edit and an extended mix share their name but not their beat grid.
                double diff = Math.Min(Math.Abs(durationSec - e.DurationSec), Math.Abs(durationSec * tempo - e.DurationSec));
                if (diff > 4.0) continue;
                bonus += diff <= 1.5 ? 0.16 : 0.09;
            }

            bool hasBpm = bpm > 40.0 && e.Bpm > 40.0;
            if (hasBpm)
            {
                double diff = Math.Min(
                    Math.Abs(bpm - e.Bpm),
                    Math.Min(Math.Abs(bpm - e.Bpm * 2.0), Math.Abs(bpm * 2.0 - e.Bpm)));
                if (diff <= 0.6) bonus += 0.10;
                else if (diff <= 2.0) bonus += 0.05;
                else if (diff > 8.0) bonus -= 0.16;
            }

            double score = nameScore + bonus;
            if (score > bestScore)
            {
                secondScore = bestScore;
                bestScore = score;
                best = e;
                bestNameScore = nameScore;
            }
            else if (score > secondScore)
            {
                secondScore = score;
            }
        }

        if (best is null || bestNameScore < 0.45 || bestScore < 0.45)
            return new(null, 0.0);

        // Calibrate into honest [0, 1] confidence.
        double conf = Math.Clamp(bestScore * 0.86, 0.0, 1.0);
        if (bestNameScore >= 0.96 && bestScore >= 1.12) conf = 1.0;
        else if (bestNameScore >= 0.92 && bestScore >= 1.04) conf = Math.Min(1.0, 0.95);

        // Two tracks with the same name: without the length it is a guess. With the same length it is the same music twice in the library.
        bool lengthKnown = durationSec > 5.0 && best.DurationSec > 5.0;
        if (!lengthKnown && secondScore > 0 && bestScore - secondScore < 0.04)
        {
            conf = Math.Min(conf, 0.65);
        }

        conf = Protocol.Round3(conf);
        return conf >= 0.35 ? new(best, conf) : new(null, 0.0);
    }

    private static double ScoreNameMatch(
        string normTitle,
        string normArtist,
        string[] titleTokens,
        string[] artistTokens,
        string[] combinedTokens,
        IndexEntry cand)
    {
        if (string.IsNullOrEmpty(cand.NormStem)) return 0.0;

        string fullQuery = string.IsNullOrEmpty(normArtist) ? normTitle : $"{normArtist} {normTitle}";
        string revQuery = string.IsNullOrEmpty(normArtist) ? normTitle : $"{normTitle} {normArtist}";

        // Exact normalized filename match (or exact title part after "Artist - ").
        if (cand.NormStem == fullQuery || cand.NormStem == revQuery) return 1.0;
        if (!string.IsNullOrEmpty(cand.NormTitlePart) && cand.NormTitlePart == normTitle)
        {
            if (string.IsNullOrEmpty(normArtist) || string.IsNullOrEmpty(cand.NormArtistPart)) return 0.95;
            double artOverlap = TokenRecall(artistTokens, cand.Tokens);
            return 0.84 + 0.16 * artOverlap;
        }
        if (cand.NormStem == normTitle) return 0.95;

        // Exact word-boundary containment of the title inside the filename stem.
        double score = 0.0;
        if (normTitle.Length >= 3 && ContainsWholePhrase(cand.NormStem, normTitle))
        {
            double lengthRatio = (double)normTitle.Length / Math.Max(normTitle.Length, cand.NormStem.Length);
            double artBoost = artistTokens.Length > 0 ? TokenRecall(artistTokens, cand.Tokens) : 0.5;
            score = 0.72 + 0.15 * artBoost + 0.10 * lengthRatio;
        }

        // Token-based F1 / recall similarity (handles word reordering, feat., remixes, slashes in artist names).
        double titleRec = TokenRecall(titleTokens, cand.Tokens);
        if (titleRec >= 0.5)
        {
            double combRec = TokenRecall(combinedTokens, cand.Tokens);
            double prec = TokenRecall(cand.Tokens, combinedTokens);
            double f1 = (combRec + prec) > 0 ? 2.0 * combRec * prec / (combRec + prec) : 0.0;
            double tokScore = 0.55 * titleRec + 0.25 * combRec + 0.20 * f1;
            if (tokScore > score) score = tokScore;
        }

        return Math.Clamp(score, 0.0, 1.0);
    }

    private static bool ContainsWholePhrase(string haystack, string needle)
    {
        int idx = haystack.IndexOf(needle, StringComparison.Ordinal);
        while (idx >= 0)
        {
            bool leftOk = idx == 0 || haystack[idx - 1] == ' ';
            int end = idx + needle.Length;
            bool rightOk = end == haystack.Length || haystack[end] == ' ';
            if (leftOk && rightOk) return true;
            idx = haystack.IndexOf(needle, idx + 1, StringComparison.Ordinal);
        }
        return false;
    }

    private static double TokenRecall(string[] queryTokens, string[] targetTokens)
    {
        if (queryTokens.Length == 0 || targetTokens.Length == 0) return 0.0;
        int hits = 0;
        for (int i = 0; i < queryTokens.Length; i++)
        {
            string q = queryTokens[i];
            for (int j = 0; j < targetTokens.Length; j++)
            {
                if (targetTokens[j] == q) { hits++; break; }
            }
        }
        return (double)hits / queryTokens.Length;
    }

    public static string NormalizeText(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return "";
        string s = raw.Trim();

        // Strip known audio extension if present.
        foreach (string ext in AudioExtensions)
        {
            if (s.EndsWith(ext, StringComparison.OrdinalIgnoreCase))
            {
                s = s[..^ext.Length];
                break;
            }
        }

        // Strip leading track numbers like "01 - " or "02. ".
        int p = 0;
        while (p < s.Length && char.IsDigit(s[p])) p++;
        if (p is >= 1 and <= 3 && p < s.Length)
        {
            int q = p;
            while (q < s.Length && s[q] == ' ') q++;
            if (q < s.Length && (s[q] == '-' || s[q] == '.' || s[q] == ')'))
            {
                q++;
                while (q < s.Length && s[q] == ' ') q++;
                if (q < s.Length) s = s[q..];
            }
        }

        // Fold diacritics and convert all non-alphanumeric separators to single spaces.
        string decomposed = s.Normalize(NormalizationForm.FormD);
        var sb = new StringBuilder(decomposed.Length);
        bool prevSpace = true;
        foreach (char ch in decomposed)
        {
            var cat = CharUnicodeInfo.GetUnicodeCategory(ch);
            if (cat == UnicodeCategory.NonSpacingMark) continue;
            if (char.IsLetterOrDigit(ch))
            {
                sb.Append(char.ToLowerInvariant(ch));
                prevSpace = false;
            }
            else if (!prevSpace)
            {
                sb.Append(' ');
                prevSpace = true;
            }
        }
        if (sb.Length > 0 && sb[^1] == ' ') sb.Length--;
        return sb.ToString();
    }

    private static string[] Tokenize(string normalized) =>
        string.IsNullOrEmpty(normalized) ? [] : normalized.Split(' ', StringSplitOptions.RemoveEmptyEntries);

    private static (string Stem, string ArtistPart, string TitlePart) SplitPathStem(string rawPath)
    {
        string file = rawPath.Replace('\\', '/');
        int slash = file.LastIndexOf('/');
        if (slash >= 0) file = file[(slash + 1)..];

        foreach (string ext in AudioExtensions)
        {
            if (file.EndsWith(ext, StringComparison.OrdinalIgnoreCase))
            {
                file = file[..^ext.Length];
                break;
            }
        }

        string artistPart = "";
        string titlePart = "";
        int dash = file.IndexOf(" - ", StringComparison.Ordinal);
        if (dash > 0 && dash + 3 < file.Length)
        {
            artistPart = NormalizeText(file[..dash]);
            titlePart = NormalizeText(file[(dash + 3)..]);
        }

        return (NormalizeText(file), artistPart, titlePart);
    }

    // ───────────── Fast Header-Only Index Scanner ─────────────

    private static IndexEntry? ScanEntryQuick(
        string relDatPath,
        string datPath,
        string extPath,
        long datTicks,
        long datSize,
        long extTicks,
        long extSize,
        long twoExTicks,
        long twoExSize)
    {
        string? ppth = null;
        double bpm = 0.0;
        double datDurationFallback = 0.0;
        double extDuration = 0.0;
        bool hasPhrases = false;

        try
        {
            // .DAT files are small (~3-6 KB): read in one shot for PPTH and PQTZ.
            byte[] dat = File.ReadAllBytes(datPath);
            if (!IsPmai(dat, out int pos)) return null;

            while (pos + 12 <= dat.Length)
            {
                uint th = U32(dat, pos + 4);
                uint tt = U32(dat, pos + 8);
                if (tt < 12 || pos + tt > dat.Length) break;

                if (MatchTag(dat, pos, "PPTH"))
                {
                    ppth = ReadPpth(dat, pos, (int)th, (int)tt);
                }
                else if (MatchTag(dat, pos, "PQTZ") && pos + 24 <= dat.Length)
                {
                    int cnt = (int)U32(dat, pos + 20);
                    int start = pos + (int)th;
                    if (cnt > 0 && start + 8 <= pos + tt)
                    {
                        bpm = U16(dat, start + 2) / 100.0;
                        int lastIdx = Math.Min(cnt - 1, (int)((pos + tt - start) / 8) - 1);
                        if (lastIdx >= 0)
                        {
                            datDurationFallback = U32(dat, start + lastIdx * 8 + 4) / 1000.0;
                        }
                    }
                }
                pos += (int)tt;
            }
        }
        catch
        {
            return null;
        }

        // .EXT files can be ~90 KB: seek past large waveform bodies and inspect only tag headers!
        if (extSize > 12 && File.Exists(extPath))
        {
            try
            {
                using var fs = new FileStream(extPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 4096);
                Span<byte> hdr = stackalloc byte[24];
                if (fs.Read(hdr[..12]) == 12 && hdr[0] == 'P' && hdr[1] == 'M' && hdr[2] == 'A' && hdr[3] == 'I')
                {
                    long fpos = U32(hdr, 4);
                    long flen = fs.Length;
                    while (fpos + 12 <= flen)
                    {
                        fs.Seek(fpos, SeekOrigin.Begin);
                        if (fs.Read(hdr[..12]) < 12) break;
                        uint tt = U32(hdr, 8);
                        if (tt < 12 || fpos + tt > flen) break;

                        if (hdr[0] == 'P' && hdr[1] == 'W' && hdr[2] == 'V' && hdr[3] == '3' && tt >= 20)
                        {
                            if (fs.Read(hdr[12..20]) == 8)
                            {
                                uint entries = U32(hdr, 16);
                                if (entries > 0) extDuration = entries / DetailEntriesPerSec;
                            }
                        }
                        else if (hdr[0] == 'P' && hdr[1] == 'S' && hdr[2] == 'S' && hdr[3] == 'I' && tt >= 20)
                        {
                            if (fs.Read(hdr[12..20]) == 8)
                            {
                                ushort pcnt = U16(hdr, 16);
                                if (pcnt > 0) hasPhrases = true;
                            }
                        }
                        else if (string.IsNullOrEmpty(ppth) && hdr[0] == 'P' && hdr[1] == 'P' && hdr[2] == 'T' && hdr[3] == 'H' && tt <= 4096)
                        {
                            byte[] buf = new byte[tt];
                            fs.Seek(fpos, SeekOrigin.Begin);
                            if (fs.Read(buf, 0, (int)tt) == tt)
                                ppth = ReadPpth(buf, 0, (int)U32(buf, 4), (int)tt);
                        }

                        fpos += tt;
                    }
                }
            }
            catch { }
        }

        if (string.IsNullOrWhiteSpace(ppth)) return null;

        double dur = extDuration > 0 ? extDuration : datDurationFallback;
        var (stem, artPart, titlePart) = SplitPathStem(ppth);
        return new IndexEntry(
            relDatPath,
            datTicks, datSize,
            extTicks, extSize,
            twoExTicks, twoExSize,
            stem,
            artPart,
            titlePart,
            Tokenize(stem),
            Protocol.Round2(bpm),
            Protocol.Round2(dur),
            hasPhrases);
    }

    // ───────────── Full ANLZ Binary Parser (Pure, tested in --selftest) ─────────────

    public static TrackMsg ParseFullTrack(
        double timeMs,
        int deck,
        string title,
        string artist,
        double confidence,
        double fallbackDurationSec,
        byte[]? datBytes,
        byte[]? extBytes,
        byte[]? twoExBytes)
    {
        double[] beatT = [];
        int[] beatN = [];
        double durationSec = fallbackDurationSec;
        string? mood = null;
        TrackPhrase[] phrases = [];
        List<TrackCue> cues = [];

        byte[]? pwv7 = null; int pwv7H = 0;
        byte[]? pwv6 = null; int pwv6H = 0;
        byte[]? pwv5 = null; int pwv5H = 0;
        byte[]? pwv3 = null; int pwv3H = 0;
        byte[]? pwav = null; int pwavH = 0;

        // 1. Parse .DAT (PQTZ beat grid, fallback PCOB cues, fallback PWAV overview)
        if (datBytes is not null && IsPmai(datBytes, out int dpos))
        {
            while (dpos + 12 <= datBytes.Length)
            {
                int th = (int)U32(datBytes, dpos + 4);
                int tt = (int)U32(datBytes, dpos + 8);
                if (tt < 12 || dpos + tt > datBytes.Length) break;

                if (MatchTag(datBytes, dpos, "PQTZ"))
                {
                    (beatT, beatN) = ParsePqtz(datBytes, dpos, th, tt);
                }
                else if (MatchTag(datBytes, dpos, "PCOB"))
                {
                    ParsePcob(datBytes, dpos, th, tt, cues);
                }
                else if (MatchTag(datBytes, dpos, "PWAV"))
                {
                    pwav = datBytes.AsSpan(dpos, tt).ToArray();
                    pwavH = th;
                }
                dpos += tt;
            }
        }

        // 2. Parse .EXT (PSSI phrases, PCO2/PCOB cues, PWV3 duration + mono fallback, PWV5 color fallback)
        var pco2Cues = new List<TrackCue>();
        if (extBytes is not null && IsPmai(extBytes, out int epos))
        {
            while (epos + 12 <= extBytes.Length)
            {
                int th = (int)U32(extBytes, epos + 4);
                int tt = (int)U32(extBytes, epos + 8);
                if (tt < 12 || epos + tt > extBytes.Length) break;

                if (MatchTag(extBytes, epos, "PSSI"))
                {
                    (mood, phrases) = ParsePssi(extBytes, epos, th, tt);
                }
                else if (MatchTag(extBytes, epos, "PCO2"))
                {
                    ParsePco2(extBytes, epos, th, tt, pco2Cues);
                }
                else if (MatchTag(extBytes, epos, "PCOB") && cues.Count == 0)
                {
                    ParsePcob(extBytes, epos, th, tt, cues);
                }
                else if (MatchTag(extBytes, epos, "PWV3"))
                {
                    pwv3 = extBytes.AsSpan(epos, tt).ToArray();
                    pwv3H = th;
                    if (tt >= 20)
                    {
                        uint cnt3 = U32(extBytes, epos + 16);
                        if (cnt3 > 0) durationSec = cnt3 / DetailEntriesPerSec;
                    }
                }
                else if (MatchTag(extBytes, epos, "PWV5"))
                {
                    pwv5 = extBytes.AsSpan(epos, tt).ToArray();
                    pwv5H = th;
                }
                epos += tt;
            }
        }

        if (pco2Cues.Count > 0) cues = pco2Cues;

        // 3. Parse .2EX (PWV7 3-band detail at 150/s, PWV6 3-band preview 1200 pts)
        if (twoExBytes is not null && IsPmai(twoExBytes, out int xPos))
        {
            while (xPos + 12 <= twoExBytes.Length)
            {
                int th = (int)U32(twoExBytes, xPos + 4);
                int tt = (int)U32(twoExBytes, xPos + 8);
                if (tt < 12 || xPos + tt > twoExBytes.Length) break;

                if (MatchTag(twoExBytes, xPos, "PWV7"))
                {
                    pwv7 = twoExBytes.AsSpan(xPos, tt).ToArray();
                    pwv7H = th;
                    if (durationSec <= 0 && tt >= 20)
                    {
                        uint cnt7 = U32(twoExBytes, xPos + 16);
                        if (cnt7 > 0) durationSec = cnt7 / DetailEntriesPerSec;
                    }
                }
                else if (MatchTag(twoExBytes, xPos, "PWV6"))
                {
                    pwv6 = twoExBytes.AsSpan(xPos, tt).ToArray();
                    pwv6H = th;
                }
                xPos += tt;
            }
        }

        if (durationSec <= 0 && beatT.Length > 0) durationSec = beatT[^1];

        TrackWave wave = BuildWaveformOverview(pwv6, pwv6H, pwv7, pwv7H, pwv5, pwv5H, pwv3, pwv3H, pwav, pwavH);
        var detail = DecodeDetail(pwv7, pwv7H, pwv5, pwv5H, pwv3, pwv3H);
        TrackPerBeat perBeat = BuildPerBeatEnergy(beatT, detail);

        return new TrackMsg(
            "track",
            timeMs,
            deck,
            title,
            artist,
            confidence,
            Protocol.Round2(Math.Max(0.0, durationSec)),
            new TrackBeats(beatT, beatN),
            mood,
            phrases,
            [.. cues],
            wave,
            perBeat,
            BuildEnvelope(detail));
    }

    private static (double[] T, int[] N) ParsePqtz(byte[] data, int pos, int hlen, int tlen)
    {
        if (tlen < 24 || hlen < 24) return ([], []);
        int count = (int)U32(data, pos + 20);
        int start = pos + hlen;
        int avail = (pos + tlen - start) / 8;
        int n = Math.Min(count, avail);
        if (n <= 0) return ([], []);

        double[] t = new double[n];
        int[] beatNum = new int[n];
        for (int i = 0; i < n; i++)
        {
            int ep = start + i * 8;
            beatNum[i] = U16(data, ep);
            t[i] = Protocol.Round3(U32(data, ep + 4) / 1000.0);
        }
        return (t, beatNum);
    }

    public static (string? Mood, TrackPhrase[] Phrases) ParsePssi(byte[] data, int pos, int hlen, int tlen)
    {
        if (tlen < 32 || hlen < 32) return (null, []);
        int entrySize = (int)U32(data, pos + 12);
        int count = U16(data, pos + 16);
        if (count <= 0 || entrySize < 6) return (null, []);

        // Work on a local slice so unmasking never mutates caller's buffer.
        byte[] tag = data.AsSpan(pos, tlen).ToArray();
        int moodRaw = U16(tag, 18);
        if (moodRaw is < 1 or > 3)
        {
            // Attempt standard rekordbox PSSI unmask from offset 18 onwards.
            for (int i = 18; i < tag.Length; i++)
            {
                byte mask = (byte)((PssiMaskKey[(i - 18) % PssiMaskKey.Length] + count) & 0xFF);
                tag[i] ^= mask;
            }
            moodRaw = U16(tag, 18);
        }

        string? mood = moodRaw switch
        {
            1 => "high",
            2 => "mid",
            3 => "low",
            _ => null
        };

        int endBeatTotal = U16(tag, 26);
        int maxCount = Math.Min(count, (tlen - hlen) / entrySize);
        if (maxCount <= 0) return (mood, []);

        var starts = new int[maxCount];
        var kinds = new int[maxCount];
        for (int i = 0; i < maxCount; i++)
        {
            int ep = hlen + i * entrySize;
            starts[i] = U16(tag, ep + 2);
            kinds[i] = U16(tag, ep + 4);
        }

        var list = new TrackPhrase[maxCount];
        for (int i = 0; i < maxCount; i++)
        {
            int beat = starts[i];
            int endBeat = (i + 1 < maxCount) ? starts[i + 1] : Math.Max(beat, endBeatTotal);
            var (kind, label) = MapPhraseKind(moodRaw, kinds[i]);
            list[i] = new TrackPhrase(beat, endBeat, kind, label);
        }

        return (mood, list);
    }

    public static (string Kind, string Label) MapPhraseKind(int mood, int kindId)
    {
        if (mood == 1) // High
        {
            return kindId switch
            {
                1 => ("intro", "Intro"),
                2 => ("up", "Up"),
                3 => ("down", "Down"),
                5 => ("chorus", "Chorus"),
                6 => ("outro", "Outro"),
                _ => ("unknown", $"Unknown ({kindId})")
            };
        }
        if (mood == 2) // Mid
        {
            return kindId switch
            {
                1 => ("intro", "Intro"),
                >= 2 and <= 7 => ("verse", $"Verse {kindId - 1}"),
                8 => ("bridge", "Bridge"),
                9 => ("chorus", "Chorus"),
                10 => ("outro", "Outro"),
                _ => ("unknown", $"Unknown ({kindId})")
            };
        }
        if (mood == 3) // Low
        {
            return kindId switch
            {
                1 => ("intro", "Intro"),
                >= 2 and <= 4 => ("verse", "Verse 1"),
                >= 5 and <= 7 => ("verse", "Verse 2"),
                8 => ("bridge", "Bridge"),
                9 => ("chorus", "Chorus"),
                10 => ("outro", "Outro"),
                _ => ("unknown", $"Unknown ({kindId})")
            };
        }
        return ("unknown", $"Unknown ({kindId})");
    }

    private static void ParsePcob(byte[] data, int pos, int hlen, int tlen, List<TrackCue> cues)
    {
        if (tlen <= hlen || hlen < 20) return;
        uint cueListType = U32(data, pos + 12); // 0 = memory, 1 = hot
        int count = (int)U32(data, pos + 16);
        int cur = pos + hlen;
        int end = pos + tlen;

        for (int i = 0; i < count && cur + 12 <= end; i++)
        {
            if (!MatchTag(data, cur, "PCPT")) break;
            int ch = (int)U32(data, cur + 4);
            int ct = (int)U32(data, cur + 8);
            if (ct < 36 || cur + ct > end) break;

            int hotIdx = (int)U32(data, cur + 12);
            uint status = U32(data, cur + 16);
            byte type = data[cur + 28]; // 1 = single cue, 2 = loop
            uint timeMs = U32(data, cur + 32);

            if (status != 0)
            {
                bool isHot = cueListType == 1 || hotIdx > 0;
                int index = isHot ? Math.Max(0, hotIdx - 1) : i;
                cues.Add(new TrackCue(index, Protocol.Round3(timeMs / 1000.0), isHot, null, type == 2, LoopEnd(type, timeMs, ct >= 40 ? U32(data, cur + 36) : 0)));
            }
            cur += ct;
        }
    }

    /// <summary>A cue that is no loop holds FFFFFFFF or 0 here.</summary>
    private static double? LoopEnd(byte type, uint startMs, uint endMs) =>
        type == 2 && endMs > startMs && endMs != uint.MaxValue ? Protocol.Round3(endMs / 1000.0) : null;

    private static void ParsePco2(byte[] data, int pos, int hlen, int tlen, List<TrackCue> cues)
    {
        if (tlen <= hlen || hlen < 20) return;
        uint cueListType = U32(data, pos + 12);
        int count = U16(data, pos + 16);
        int cur = pos + hlen;
        int end = pos + tlen;

        for (int i = 0; i < count && cur + 12 <= end; i++)
        {
            if (!MatchTag(data, cur, "PCP2")) break;
            int ct = (int)U32(data, cur + 8);
            if (ct < 28 || cur + ct > end) break;

            int hotIdx = (int)U32(data, cur + 12);
            byte type = data[cur + 16]; // 1 = cue, 2 = loop
            uint timeMs = U32(data, cur + 20);

            string? colorHex = null;
            if (ct >= 44)
            {
                int commentLen = (int)U32(data, cur + 40);
                int rgbOff = cur + 44 + commentLen;
                if (commentLen >= 0 && rgbOff + 4 <= cur + ct)
                {
                    byte r = data[rgbOff + 1];
                    byte g = data[rgbOff + 2];
                    byte b = data[rgbOff + 3];
                    if (r != 0 || g != 0 || b != 0)
                        colorHex = $"#{r:X2}{g:X2}{b:X2}";
                }
            }

            bool isHot = cueListType == 1 || hotIdx > 0;
            int index = isHot ? Math.Max(0, hotIdx - 1) : i;
            cues.Add(new TrackCue(index, Protocol.Round3(timeMs / 1000.0), isHot, colorHex, type == 2, LoopEnd(type, timeMs, U32(data, cur + 24))));
            cur += ct;
        }
    }

    private static TrackWave BuildWaveformOverview(
        byte[]? pwv6, int pwv6H,
        byte[]? pwv7, int pwv7H,
        byte[]? pwv5, int pwv5H,
        byte[]? pwv3, int pwv3H,
        byte[]? pwav, int pwavH)
    {
        // Primary: PWV6 (1200 entries x 3 bytes: low, mid, high) -> downsampled cleanly to 600 points.
        if (pwv6 is not null && pwv6.Length >= pwv6H + 6)
        {
            int es = Math.Max(3, (int)U32(pwv6, 12));
            int cnt = Math.Min((int)U32(pwv6, 16), (pwv6.Length - pwv6H) / es);
            if (cnt > 0)
            {
                int pts = Math.Min(OverviewPoints, cnt);
                double[] lvl = new double[pts];
                double[] low = new double[pts];
                for (int i = 0; i < pts; i++)
                {
                    int s0 = (int)((long)i * cnt / pts);
                    int s1 = Math.Max(s0 + 1, (int)((long)(i + 1) * cnt / pts));
                    double maxL = 0, maxLow = 0;
                    for (int s = s0; s < s1 && s < cnt; s++)
                    {
                        int o = pwv6H + s * es;
                        double lo = pwv6[o];
                        double v = 0.40 * lo + 0.35 * pwv6[o + 1] + 0.25 * pwv6[o + 2];
                        if (v > maxL) maxL = v;
                        if (lo > maxLow) maxLow = lo;
                    }
                    lvl[i] = maxL;
                    low[i] = maxLow;
                }
                return new TrackWave(NormalizeArray(lvl, 0.98), NormalizeArray(low, 0.98));
            }
        }

        // Secondary: PWV7 (150/s x 3 bytes: low, mid, high)
        if (pwv7 is not null && pwv7.Length >= pwv7H + 6)
        {
            int es = Math.Max(3, (int)U32(pwv7, 12));
            int cnt = Math.Min((int)U32(pwv7, 16), (pwv7.Length - pwv7H) / es);
            if (cnt > 0)
            {
                int pts = Math.Min(OverviewPoints, cnt);
                double[] lvl = new double[pts];
                double[] low = new double[pts];
                for (int i = 0; i < pts; i++)
                {
                    int s0 = (int)((long)i * cnt / pts);
                    int s1 = Math.Max(s0 + 1, (int)((long)(i + 1) * cnt / pts));
                    double sumL = 0, sumLow = 0;
                    int k = 0;
                    for (int s = s0; s < s1 && s < cnt; s++)
                    {
                        int o = pwv7H + s * es;
                        double lo = pwv7[o];
                        sumL += 0.40 * lo + 0.35 * pwv7[o + 1] + 0.25 * pwv7[o + 2];
                        sumLow += lo;
                        k++;
                    }
                    if (k > 0) { lvl[i] = sumL / k; low[i] = sumLow / k; }
                }
                return new TrackWave(NormalizeArray(lvl, 0.98), NormalizeArray(low, 0.98));
            }
        }

        // Fallback: PWV5 (150/s x 2 bytes RGB+height)
        if (pwv5 is not null && pwv5.Length >= pwv5H + 4)
        {
            int es = Math.Max(2, (int)U32(pwv5, 12));
            int cnt = Math.Min((int)U32(pwv5, 16), (pwv5.Length - pwv5H) / es);
            if (cnt > 0)
            {
                int pts = Math.Min(OverviewPoints, cnt);
                double[] lvl = new double[pts];
                double[] low = new double[pts];
                for (int i = 0; i < pts; i++)
                {
                    int s0 = (int)((long)i * cnt / pts);
                    int s1 = Math.Max(s0 + 1, (int)((long)(i + 1) * cnt / pts));
                    double sumL = 0, sumLow = 0;
                    int k = 0;
                    for (int s = s0; s < s1 && s < cnt; s++)
                    {
                        ushort v = U16(pwv5, pwv5H + s * es);
                        double r = (v >> 13) & 7;
                        double h = (v >> 2) & 31;
                        sumL += h;
                        sumLow += h * (r / 7.0);
                        k++;
                    }
                    if (k > 0) { lvl[i] = sumL / k; low[i] = sumLow / k; }
                }
                return new TrackWave(NormalizeArray(lvl, 0.98), NormalizeArray(low, 0.98));
            }
        }

        // Fallback: PWV3 (150/s x 1 byte height+whiteness)
        if (pwv3 is not null && pwv3.Length > pwv3H)
        {
            int cnt = Math.Min((int)U32(pwv3, 16), pwv3.Length - pwv3H);
            if (cnt > 0)
            {
                int pts = Math.Min(OverviewPoints, cnt);
                double[] lvl = new double[pts];
                double[] low = new double[pts];
                for (int i = 0; i < pts; i++)
                {
                    int s0 = (int)((long)i * cnt / pts);
                    int s1 = Math.Max(s0 + 1, (int)((long)(i + 1) * cnt / pts));
                    double sumL = 0, sumLow = 0;
                    int k = 0;
                    for (int s = s0; s < s1 && s < cnt; s++)
                    {
                        byte v = pwv3[pwv3H + s];
                        double h = v & 0x1F;
                        double w = (v >> 5) & 7;
                        sumL += h;
                        sumLow += h * ((7.0 - w) / 7.0);
                        k++;
                    }
                    if (k > 0) { lvl[i] = sumL / k; low[i] = sumLow / k; }
                }
                return new TrackWave(NormalizeArray(lvl, 0.98), NormalizeArray(low, 0.98));
            }
        }

        // Final fallback: PWAV (400-byte mono preview)
        if (pwav is not null && pwav.Length > pwavH)
        {
            int cnt = Math.Min(OverviewPoints, pwav.Length - pwavH);
            double[] lvl = new double[cnt];
            double[] low = new double[cnt];
            for (int i = 0; i < cnt; i++)
            {
                byte v = pwav[pwavH + i];
                double h = v & 0x1F;
                double w = (v >> 5) & 7;
                lvl[i] = h;
                low[i] = h * ((7.0 - w) / 7.0);
            }
            return new TrackWave(NormalizeArray(lvl, 0.98), NormalizeArray(low, 0.98));
        }

        return new TrackWave([], []);
    }

    /// <summary>The best available 150 Hz waveform of the track as heights per band, or null.</summary>
    private static (double[] Mid, double[] High, double[] Low)? DecodeDetail(
        byte[]? pwv7, int pwv7H,
        byte[]? pwv5, int pwv5H,
        byte[]? pwv3, int pwv3H)
    {
        double[]? midArr = null;
        double[]? highArr = null;
        double[]? lowArr = null;

        if (pwv7 is not null && pwv7.Length >= pwv7H + 3)
        {
            int es = Math.Max(3, (int)U32(pwv7, 12));
            int cnt = Math.Min((int)U32(pwv7, 16), (pwv7.Length - pwv7H) / es);
            if (cnt > 0)
            {
                midArr = new double[cnt];
                highArr = new double[cnt];
                lowArr = new double[cnt];
                for (int i = 0; i < cnt; i++)
                {
                    int o = pwv7H + i * es;
                    lowArr[i] = pwv7[o];       // follows the bass that is really heard (r = 0.9) and the red of PWV5
                    midArr[i] = pwv7[o + 1];   // the green of PWV5
                    highArr[i] = pwv7[o + 2];  // short clicks, the blue of PWV5
                }
            }
        }
        else if (pwv5 is not null && pwv5.Length >= pwv5H + 2)
        {
            int es = Math.Max(2, (int)U32(pwv5, 12));
            int cnt = Math.Min((int)U32(pwv5, 16), (pwv5.Length - pwv5H) / es);
            if (cnt > 0)
            {
                midArr = new double[cnt];
                highArr = new double[cnt];
                lowArr = new double[cnt];
                for (int i = 0; i < cnt; i++)
                {
                    ushort v = U16(pwv5, pwv5H + i * es);
                    double r = (v >> 13) & 7;
                    double g = (v >> 10) & 7;
                    double b = (v >> 7) & 7;
                    double h = (v >> 2) & 31;
                    double rgbSum = r + g + b;
                    if (rgbSum > 0)
                    {
                        lowArr[i] = h * (r / rgbSum);
                        midArr[i] = h * (g / rgbSum);
                        highArr[i] = h * (b / rgbSum);
                    }
                    else
                    {
                        lowArr[i] = h / 3.0;
                        midArr[i] = h / 3.0;
                        highArr[i] = h / 3.0;
                    }
                }
            }
        }
        else if (pwv3 is not null && pwv3.Length > pwv3H)
        {
            int cnt = Math.Min((int)U32(pwv3, 16), pwv3.Length - pwv3H);
            if (cnt > 0)
            {
                midArr = new double[cnt];
                highArr = new double[cnt];
                lowArr = new double[cnt];
                for (int i = 0; i < cnt; i++)
                {
                    byte v = pwv3[pwv3H + i];
                    double h = v & 0x1F;
                    double w = (v >> 5) & 7;
                    lowArr[i] = h * ((7.0 - w) / 7.0);
                    midArr[i] = h * 0.5;
                    highArr[i] = h * (w / 7.0);
                }
            }
        }

        return midArr is null || highArr is null || lowArr is null ? null : (midArr, highArr, lowArr);
    }

    /// <summary>
    /// The waveform at 75 values per second, one byte each: the app compares it with the sound to find out how late the sound arrives.
    /// Each value is the higher one of two entries, divided by the track's 99th percentile.
    /// </summary>
    private static TrackEnvelope? BuildEnvelope((double[] Mid, double[] High, double[] Low)? detail)
    {
        if (detail is not { } d || d.Mid.Length < 300 || d.Mid.Length > DetailEntriesPerSec * 7200) return null;
        int n = d.Mid.Length / 2;
        double[] low = new double[n], level = new double[n];
        double Level(int i) => 0.40 * d.Low[i] + 0.35 * d.Mid[i] + 0.25 * d.High[i];
        for (int i = 0; i < n; i++)
        {
            low[i] = Math.Max(d.Low[2 * i], d.Low[2 * i + 1]);
            level[i] = Math.Max(Level(2 * i), Level(2 * i + 1));
        }
        return new TrackEnvelope(75, Pack(low), Pack(level));

        static string Pack(double[] values)
        {
            double[] sorted = (double[])values.Clone();
            Array.Sort(sorted);
            double top = Math.Max(sorted[(int)(0.99 * (sorted.Length - 1))], 1e-9);
            return Convert.ToBase64String(Array.ConvertAll(values, v => (byte)Math.Round(255 * Math.Min(1.0, v / top))));
        }
    }

    /// <summary>
    /// Computes per-beat { low, level, high } per bridge-protocol.ts:
    ///   low   = mean of `low` squared: a lone kick counts little, a running bass line counts fully, just as the sound engine hears it
    ///   level = mean of 0.40 low + 0.35 mid + 0.25 high
    ///   high  = mean of `high`
    /// Each array is divided by its own 90th percentile across the track and clamped to [0, 1].
    /// </summary>
    private static TrackPerBeat BuildPerBeatEnergy(double[] beatT, (double[] Mid, double[] High, double[] Low)? detail)
    {
        int nBeats = beatT.Length;
        if (nBeats == 0) return new TrackPerBeat([], [], []);
        if (detail is not { } d || d.Mid.Length == 0)
        {
            return new TrackPerBeat(new double[nBeats], new double[nBeats], new double[nBeats]);
        }

        var (midArr, highArr, lowArr) = d;
        int totalSamples = midArr.Length;
        double[] rawLow = new double[nBeats];
        double[] rawLevel = new double[nBeats];
        double[] rawHigh = new double[nBeats];

        double defaultBeatDur = nBeats >= 2 ? Math.Max(0.15, beatT[1] - beatT[0]) : 0.5;

        for (int i = 0; i < nBeats; i++)
        {
            double t0 = beatT[i];
            double t1 = (i + 1 < nBeats)
                ? beatT[i + 1]
                : (i > 0 ? t0 + Math.Max(0.15, beatT[i] - beatT[i - 1]) : t0 + defaultBeatDur);

            int s0 = Math.Clamp((int)Math.Round(t0 * DetailEntriesPerSec), 0, totalSamples - 1);
            int s1 = Math.Clamp((int)Math.Round(t1 * DetailEntriesPerSec), s0 + 1, totalSamples);
            int len = s1 - s0;
            if (len <= 0) continue;

            double sumLow = 0.0;
            double sumLevel = 0.0;
            double sumHigh = 0.0;
            for (int s = s0; s < s1; s++)
            {
                double m = midArr[s];
                double hi = highArr[s];
                double lo = lowArr[s];
                sumLow += lo * lo;
                sumHigh += hi;
                sumLevel += 0.40 * lo + 0.35 * m + 0.25 * hi;
            }

            rawLow[i] = sumLow / len;
            rawLevel[i] = sumLevel / len;
            rawHigh[i] = sumHigh / len;
        }

        return new TrackPerBeat(
            NormalizeArray(rawLow, 0.90),
            NormalizeArray(rawLevel, 0.90),
            NormalizeArray(rawHigh, 0.90));
    }

    private static double[] NormalizeArray(double[] values, double percentile)
    {
        int n = values.Length;
        if (n == 0) return [];

        double[] sorted = (double[])values.Clone();
        Array.Sort(sorted);
        int idx = Math.Clamp((int)Math.Floor(percentile * (n - 1)), 0, n - 1);
        double denom = sorted[idx];
        if (denom <= 1e-9) denom = sorted[^1];
        if (denom <= 1e-9) return new double[n];

        double[] outArr = new double[n];
        for (int i = 0; i < n; i++)
        {
            outArr[i] = Protocol.Round4(Math.Clamp(values[i] / denom, 0.0, 1.0));
        }
        return outArr;
    }

    // ───────────── Binary Cache Persistence ─────────────

    private static Dictionary<string, IndexEntry> LoadCache(string path)
    {
        var map = new Dictionary<string, IndexEntry>(StringComparer.OrdinalIgnoreCase);
        if (!File.Exists(path)) return map;

        try
        {
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 65536);
            using var br = new BinaryReader(fs, Encoding.UTF8);
            uint magic = br.ReadUInt32();
            uint ver = br.ReadUInt32();
            if (magic != CacheMagic || ver != CacheVersion) return map;

            int count = br.ReadInt32();
            if (count < 0 || count > 500_000) return map;

            for (int i = 0; i < count; i++)
            {
                string relDat = br.ReadString();
                long datTicks = br.ReadInt64();
                long datSize = br.ReadInt64();
                long extTicks = br.ReadInt64();
                long extSize = br.ReadInt64();
                long twoExTicks = br.ReadInt64();
                long twoExSize = br.ReadInt64();
                string stem = br.ReadString();
                string artPart = br.ReadString();
                string titlePart = br.ReadString();
                double bpm = br.ReadDouble();
                double dur = br.ReadDouble();
                bool hasPhrases = br.ReadBoolean();

                map[relDat] = new IndexEntry(
                    relDat, datTicks, datSize, extTicks, extSize, twoExTicks, twoExSize,
                    stem, artPart, titlePart, Tokenize(stem), bpm, dur, hasPhrases);
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[library] cache load ignored ({ex.Message}); rebuilding");
            map.Clear();
        }
        return map;
    }

    private static void SaveCache(string path, List<IndexEntry> entries)
    {
        try
        {
            string? dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            string tmp = path + ".tmp";

            using (var fs = new FileStream(tmp, FileMode.Create, FileAccess.Write, FileShare.None, 65536))
            using (var bw = new BinaryWriter(fs, Encoding.UTF8))
            {
                bw.Write(CacheMagic);
                bw.Write(CacheVersion);
                bw.Write(entries.Count);
                foreach (var e in entries)
                {
                    bw.Write(e.RelDatPath);
                    bw.Write(e.DatTicks);
                    bw.Write(e.DatSize);
                    bw.Write(e.ExtTicks);
                    bw.Write(e.ExtSize);
                    bw.Write(e.TwoExTicks);
                    bw.Write(e.TwoExSize);
                    bw.Write(e.NormStem);
                    bw.Write(e.NormArtistPart);
                    bw.Write(e.NormTitlePart);
                    bw.Write(e.Bpm);
                    bw.Write(e.DurationSec);
                    bw.Write(e.HasPhrases);
                }
            }
            File.Move(tmp, path, overwrite: true);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[library] cache save failed: {ex.Message}");
        }
    }

    // ───────────── Low-level Helpers ─────────────

    private static void GetFileStamp(string path, out long ticks, out long size)
    {
        if (!File.Exists(path)) { ticks = 0; size = -1; return; }
        var fi = new FileInfo(path);
        ticks = fi.LastWriteTimeUtc.Ticks;
        size = fi.Length;
    }

    private static bool IsPmai(byte[] b, out int firstTagOffset)
    {
        firstTagOffset = 0;
        if (b.Length < 12 || b[0] != 'P' || b[1] != 'M' || b[2] != 'A' || b[3] != 'I') return false;
        firstTagOffset = (int)U32(b, 4);
        return firstTagOffset >= 12 && firstTagOffset <= b.Length;
    }

    private static bool MatchTag(byte[] b, int pos, string tag) =>
        b[pos] == tag[0] && b[pos + 1] == tag[1] && b[pos + 2] == tag[2] && b[pos + 3] == tag[3];

    private static string ReadPpth(byte[] b, int pos, int hlen, int tlen)
    {
        int start = pos + hlen;
        int len = Math.Max(0, pos + tlen - start);
        if (len < 2) return "";
        // PPTH stores length in bytes at +12 (u32), followed by UTF-16BE null-terminated string.
        if (hlen >= 16)
        {
            int declared = (int)U32(b, pos + 12);
            if (declared > 0 && declared <= len) len = declared;
        }
        string s = Encoding.BigEndianUnicode.GetString(b, start, len);
        int nul = s.IndexOf('\0');
        return nul >= 0 ? s[..nul] : s;
    }

    private static uint U32(ReadOnlySpan<byte> b, int o) => BinaryPrimitives.ReadUInt32BigEndian(b.Slice(o, 4));
    private static ushort U16(ReadOnlySpan<byte> b, int o) => BinaryPrimitives.ReadUInt16BigEndian(b.Slice(o, 2));

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _cts.Cancel();
        if (_thread.IsAlive) _thread.Join(TimeSpan.FromSeconds(2));
        _cts.Dispose();
    }

    public sealed record IndexEntry(
        string RelDatPath,
        long DatTicks,
        long DatSize,
        long ExtTicks,
        long ExtSize,
        long TwoExTicks,
        long TwoExSize,
        string NormStem,
        string NormArtistPart,
        string NormTitlePart,
        string[] Tokens,
        double Bpm,
        double DurationSec,
        bool HasPhrases);
}
