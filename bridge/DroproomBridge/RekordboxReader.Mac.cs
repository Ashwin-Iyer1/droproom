global using Element = DroproomBridge.AxElement;

using System.Globalization;
using System.Text.Json;

namespace DroproomBridge;

/// <summary>The rekordbox window on a Mac, over the Accessibility interface. The logic is in RekordboxReader.cs.</summary>
public sealed partial class RekordboxReader
{
    private const double FastIntervalMs = 16.0;      // ~60 Hz: one answer takes about 0.03 ms here, on Windows 3 ms
    private const double MinEmitIntervalMs = 12.0;
    /// <summary>The app hears rekordbox on every output, also when it only plays through the controller.</summary>
    private const bool NeedsPcMasterOut = false;

    private const string ProgramFile = "/rekordbox.app/Contents/MacOS/rekordbox";
    private const double WindowCheckMs = 250.0;
    private const int MostElements = 5000;

    // rekordbox as it was found last. Windows are never released: there is one per start of rekordbox, and both threads use it
    private static int s_pid;
    private static nint s_app, s_window;
    private static string? s_version;
    private static double s_checkedMs;
    private static bool s_windowThere;

    private static bool? MayRead() => Ax.Allowed;

    private static void PrepareThread(Thread thread) { }

    private static (int Pid, IntPtr Hwnd, string? Version) FindRekordboxProcess()
    {
        if (s_pid == 0 || Ax.PathOf(s_pid) is not { } running || !running.EndsWith(ProgramFile, StringComparison.Ordinal))
        {
            Ax.Release(s_app);
            s_app = s_window = 0;
            s_pid = Ax.FindProcess(ProgramFile, out string path);
            s_version = s_pid == 0 ? null : Ax.VersionOf(path[..^"/Contents/MacOS/rekordbox".Length]);
            if (s_pid != 0) s_app = Ax.Application(s_pid);
        }
        if (s_pid == 0) return (0, IntPtr.Zero, null);

        nint window = FindMainWindow(s_app);
        // every question gives a new reference: the same window has to keep its number
        if (Ax.Same(window, s_window)) Ax.Release(window);
        else s_window = window;
        (s_windowThere, s_checkedMs) = (s_window != 0, Clock.NowMs());
        return (s_pid, s_window, s_version);
    }

    /// <summary>
    /// rekordbox also opens dialogs and an extra browser window, so it is the largest window with its name. While it is on another
    /// desktop (Droproom in full screen!) the list of windows is empty, but macOS still names it as the main one.
    /// </summary>
    private static nint FindMainWindow(nint app)
    {
        nint best = 0;
        double bestSize = 0;
        foreach (nint window in (nint[])[.. Ax.Elements(app, Ax.MainWindow), .. Ax.Elements(app, Ax.Windows), .. Ax.Elements(app, Ax.FocusedWindow)])
        {
            Ax.Read(window, Ax.Role, out string? role);
            Ax.Read(window, Ax.Subrole, out string? kind);
            Ax.Read(window, Ax.Title, out string? title);
            double size = role == "AXWindow" && Ax.TryReadBox(window, out _, out _, out double w, out double h) && w >= 200 && h >= 200 ? w * h : 0;
            if (title?.Trim() == "rekordbox") size *= 100;
            else if (kind != "AXStandardWindow") size = 0;
            if (size > bestSize) { Ax.Release(best); (best, bestSize) = (window, size); }
            else Ax.Release(window);
        }
        return best;
    }

    /// <summary>Is asked many times a second. No answer is not the end: loading a track can keep rekordbox busy for a moment.</summary>
    private static bool IsWindow(IntPtr window)
    {
        double now = Clock.NowMs();
        if (now - s_checkedMs < WindowCheckMs) return s_windowThere;
        s_checkedMs = now;
        int error = Ax.Read(window, Ax.Role, out _);
        return s_windowThere = error == Ax.Ok || (error == Ax.NoAnswer && Ax.PathOf(s_pid) is not null);
    }

    private static bool IsMinimized(IntPtr window) =>
        (Ax.Read(window, Ax.Minimized, out string? inDock) == Ax.Ok && inDock == "On") || (Ax.Read(s_app, Ax.Hidden, out string? hidden) == Ax.Ok && hidden == "On");

    private static bool TryGetWindowBox(IntPtr window, out Box box)
    {
        bool ok = Ax.TryReadBox(window, out double x, out double y, out double w, out double h);
        box = ok ? new Box((int)Math.Round(x), (int)Math.Round(y), (int)Math.Round(w), (int)Math.Round(h)) : default;
        return ok;
    }

    /// <summary>Reads the whole window at once. About 300 elements in 13 ms.</summary>
    private sealed class Scanner : IDisposable
    {
        /// <summary>Lists and menus can be endless, and nothing in them is needed.</summary>
        private static readonly HashSet<string> Closed = ["AXTable", "AXOutline", "AXList", "AXBrowser", "AXWebArea", "AXMenuBar", "AXMenu", "AXScrollBar"];

        /// <summary>Every control of the window that a reader could need. Null = nothing to see at the moment.</summary>
        public List<ScannedItem>? Read(IntPtr window, out int winW, out int winH)
        {
            winW = winH = 0;
            if (!TryGetWindowBox(window, out Box box) || box.W < 200 || box.H < 200) return null;
            (winW, winH) = (box.W, box.H);

            var items = new List<ScannedItem>(400);
            var waiting = new Stack<nint>();
            void Wait(nint[] children) { for (int i = children.Length - 1; i >= 0; i--) waiting.Push(children[i]); }
            Wait(Ax.Elements(window, Ax.Children));
            for (int seen = 0; waiting.TryPop(out nint element); seen++)
            {
                if (seen >= MostElements || Ax.ReadAll(element) is not { } shown) { Ax.Release(element); continue; }
                if (Closed.Contains(shown.Role)) foreach (nint child in shown.Children) Ax.Release(child);
                else Wait(shown.Children);

                var control = new MacElement(element);
                if (ToItem(control, shown, box.X, box.Y) is { } item) items.Add(item);
                else control.Dispose();
            }
            return items;
        }

        public void Dispose() { }
    }

    private static Kind? KindOf(string role) => role switch
    {
        "AXSlider" => Kind.Slider,
        "AXStaticText" => Kind.Text,
        "AXTextArea" or "AXTextField" => Kind.Edit,
        "AXButton" or "AXCheckBox" or "AXRadioButton" => Kind.Button,
        "AXPopUpButton" or "AXComboBox" or "AXMenuButton" => Kind.Combo,
        _ => null,
    };

    /// <summary>One control the way the shared code wants it. rekordbox does not say here how far its sliders go, so min and max stay empty.</summary>
    private static ScannedItem? ToItem(Element element, Ax.Shown s, double windowX, double windowY)
    {
        if (KindOf(s.Role) is not { } kind || s.W <= 0 || s.H <= 0) return null;
        string value = s.Value ?? "";
        string name = s.Title.Trim();
        if (name.Length == 0 && kind == Kind.Text) name = value.Trim();
        return new ScannedItem(element, kind, (int)Math.Round(s.X - windowX), (int)Math.Round(s.Y - windowY), (int)Math.Round(s.W), (int)Math.Round(s.H),
            s.Help.Split('\n')[0].Trim(), name, value, HasRangeValue: kind == Kind.Slider, HasValue: s.Value is not null, HasToggle: kind == Kind.Button && AsSwitch(value) is not null, 0, 0);
    }

    private static bool? AsSwitch(string? value) => value switch { "On" or "1" => true, "Off" or "0" => false, _ => null };

    // ───────────── Safe property readers ─────────────

    private static bool TryReadRange(RangeControl ctrl, out double value)
    {
        value = 0;
        return TryAsk(ctrl.Element, title: false, out string? text) &&
               double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out value) && double.IsFinite(value);
    }

    private static bool TryReadValueString(Element el, out string? value) => TryAsk(el, title: false, out value) || TryAsk(el, title: true, out value);

    private static bool TryReadName(Element el, out string? name) => TryAsk(el, title: true, out name);

    private static bool TryReadTextOrName(Element el, out string? text) =>
        (TryAsk(el, title: false, out text) && !string.IsNullOrEmpty(text)) || TryAsk(el, title: true, out text);

    private static bool TryReadToggle(Element el, out bool isOn)
    {
        bool? on = TryAsk(el, title: false, out string? value) ? AsSwitch(value) : null;
        isOn = on == true;
        return on is not null;
    }

    private static bool TryAsk(Element el, bool title, out string? text)
    {
        long started = ReadStats.Start();
        try { return title ? el.TryReadTitle(out text) : el.TryReadValue(out text); }
        finally { ReadStats.Call(started); }
    }

    private static void Release(Element element) => element.Dispose();

    // ───────────── For the self test: a window that was written down on a Mac ─────────────

    private sealed class RecordedElement(string? value, string title) : AxElement
    {
        public override bool TryReadValue(out string? text) { text = value; return value is not null; }
        public override bool TryReadTitle(out string? text) { text = title; return true; }
    }

    /// <summary>What the reader finds in a recorded window (tests/bridge/rekordbox-mac-window.jsonl, one element per line, the window first).</summary>
    internal static string DescribeRecorded(string file)
    {
        var items = new List<ScannedItem>();
        Ax.Shown? window = null;
        foreach (string line in File.ReadLines(file))
        {
            using var doc = JsonDocument.Parse(line);
            var e = doc.RootElement;
            string? Get(string name) => e.TryGetProperty(name, out var p) ? p.GetString() : null;
            double Number(string name) => e.GetProperty(name).GetDouble();
            var shown = new Ax.Shown(Get("role") ?? "", Number("x"), Number("y"), Number("w"), Number("h"), Get("title") ?? "", Get("help") ?? "", Get("value"), []);
            if (window is null) window = shown;
            else if (ToItem(new RecordedElement(shown.Value, shown.Title), shown, window.Value.X, window.Value.Y) is { } item) items.Add(item);
        }
        if (window is not { } w) return "empty";

        using var map = BuildControlMap(1, (int)w.W, (int)w.H, w.W * 0.5, items, []);
        static string Text(Element? e) => e is null ? "missing" : TryReadTextOrName(e, out string? s) ? s!.Trim() : "unreadable";
        static string Switch(Element? e) => e is null ? "missing" : TryReadToggle(e, out bool on) ? (on ? "on" : "off") : "unreadable";
        static string Slider(RangeControl? c, Func<double, double, double, double> normal) =>
            c is null ? "missing" : TryReadRange(c, out double raw) ? normal(raw, c.Min, c.Max).ToString(CultureInfo.InvariantCulture) : "unreadable";
        var found = new List<string>
        {
            $"readable={map.Readable} complete={map.Complete} layout={Text(map.LayoutCombo)} mode={Text(map.ModeCombo)} mixer={Switch(map.MixerVisibleToggle)} master={Switch(map.PcMasterOutToggle)} crossfader={Slider(map.Crossfader, Normalization.Crossfader)}",
        };
        foreach (var d in map.Decks)
        {
            found.Add($"title={Text(d.Title)} artist={Text(d.Artist)} key={Text(d.Key)} trackBpm={Text(d.TrackBpm)} bpm={Text(d.Bpm)} sync={Switch(d.BeatSync)} " +
                $"elapsed={Text(d.ElapsedWhole)}{Text(d.ElapsedTenths)} remaining={Text(d.RemainingWhole)}{Text(d.RemainingTenths)} fader={Slider(d.Fader, Normalization.Fader)} " +
                $"eq={Slider(d.Hi, Normalization.Eq)},{Slider(d.Mid, Normalization.Eq)},{Slider(d.Low, Normalization.Eq)} color={Slider(d.Cfx, Normalization.Cfx)}");
        }
        return string.Join('\n', found);
    }
}
