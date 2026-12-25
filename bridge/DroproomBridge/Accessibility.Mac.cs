using System.Globalization;
using System.Runtime.InteropServices;

namespace DroproomBridge;

/// <summary>
/// One control of another program, as macOS shows it to screen readers. Reading its texts is all that can be done with it here:
/// the calls that press, type or change something are not declared anywhere in this program.
/// </summary>
internal abstract class AxElement : IDisposable
{
    /// <summary>What it shows. rekordbox gives every value as a text: "100", "-01:41", "On".</summary>
    public abstract bool TryReadValue(out string? text);
    public abstract bool TryReadTitle(out string? text);
    public virtual void Dispose() { }
}

/// <summary>A control of the real rekordbox. Keeps one reference to it.</summary>
internal sealed class MacElement(nint element) : AxElement
{
    private nint _element = element;

    public override bool TryReadValue(out string? text) => Ax.Read(_element, Ax.Value, out text) == Ax.Ok && text is not null;
    public override bool TryReadTitle(out string? text) => Ax.Read(_element, Ax.Title, out text) == Ax.Ok && text is not null;

    public override void Dispose()
    {
        Ax.Release(Interlocked.Exchange(ref _element, 0));
        GC.SuppressFinalize(this);
    }

    ~MacElement() => Ax.Release(_element);
}

/// <summary>macOS puts small leftovers aside for the end of a round of work. A thread that never ends has to say where a round is over.</summary>
internal readonly ref struct ReadRound
{
    private readonly nint _pool;
    public ReadRound() => _pool = OperatingSystem.IsMacOS() ? Ax.PushPool() : 0;
    public void Dispose() { if (_pool != 0) Ax.PopPool(_pool); }
}

/// <summary>The Accessibility interface of macOS, as much of it as is needed.</summary>
internal static unsafe partial class Ax
{
    private const string Services = "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices";
    private const string Core = "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation";
    private const string ObjectiveC = "/usr/lib/libobjc.dylib";
    private const string Processes = "/usr/lib/libproc.dylib";

    public const int Ok = 0;
    /// <summary>rekordbox did not answer in time, or is gone.</summary>
    public const int NoAnswer = -25204;
    /// <summary>How long a program may take for one answer before it counts as busy.</summary>
    private const float AnswerSeconds = 1f;

    // names of the attributes. Made once, used all the time, never released
    public static readonly nint Role = Text("AXRole"), Subrole = Text("AXSubrole"), Title = Text("AXTitle"), Description = Text("AXDescription"), Help = Text("AXHelp"), Value = Text("AXValue"),
        Position = Text("AXPosition"), Size = Text("AXSize"), Children = Text("AXChildren"), Windows = Text("AXWindows"), MainWindow = Text("AXMainWindow"), FocusedWindow = Text("AXFocusedWindow"),
        Minimized = Text("AXMinimized"), Hidden = Text("AXHidden");
    private static readonly nint[] s_all = [Role, Position, Size, Title, Description, Help, Value, Children];
    private static readonly nint s_allNames = ListOf(s_all);

    public readonly record struct Shown(string Role, double X, double Y, double W, double H, string Title, string Help, string? Value, nint[] Children);

    static Ax()
    {
        nint everything = AXUIElementCreateSystemWide();
        AXUIElementSetMessagingTimeout(everything, AnswerSeconds);
        CFRelease(everything);
    }

    /// <summary>May this program read the windows of others? The owner decides that in System Settings → Privacy & Security → Accessibility. Asks nothing.</summary>
    public static bool Allowed => AXIsProcessTrusted();

    public static nint Application(int pid) => AXUIElementCreateApplication(pid);
    public static nint PushPool() => objc_autoreleasePoolPush();
    public static void PopPool(nint pool) => objc_autoreleasePoolPop(pool);
    public static void Release(nint thing) { if (thing != 0) CFRelease(thing); }
    public static bool Same(nint a, nint b) => a == b || (a != 0 && b != 0 && CFEqual(a, b) != 0);

    /// <summary>One attribute as a text. Returns the error number of macOS, 0 = fine.</summary>
    public static int Read(nint element, nint attribute, out string? text)
    {
        text = null;
        if (element == 0) return NoAnswer;
        int error = AXUIElementCopyAttributeValue(element, attribute, out nint value);
        if (error != Ok || value == 0) return error;
        text = TextOf(value);
        CFRelease(value);
        return Ok;
    }

    public static bool TryReadBox(nint element, out double x, out double y, out double w, out double h)
    {
        bool ok = TryReadPair(element, Position, out x, out y) & TryReadPair(element, Size, out w, out h);
        return ok;
    }

    private static bool TryReadPair(nint element, nint attribute, out double a, out double b)
    {
        a = b = 0;
        if (AXUIElementCopyAttributeValue(element, attribute, out nint value) != Ok || value == 0) return false;
        bool ok = TryGetPair(value, out a, out b);
        CFRelease(value);
        return ok;
    }

    /// <summary>The elements in an attribute that holds one or several. Every one has to be released.</summary>
    public static nint[] Elements(nint element, nint attribute)
    {
        if (AXUIElementCopyAttributeValue(element, attribute, out nint value) != Ok || value == 0) return [];
        nint[] found = CFGetTypeID(value) == AXUIElementGetTypeID() ? [CFRetain(value)] : ElementsOf(value);
        CFRelease(value);
        return found;
    }

    /// <summary>Everything a scan needs to know about one element, with a single question to rekordbox. The children have to be released.</summary>
    public static Shown? ReadAll(nint element)
    {
        if (AXUIElementCopyMultipleAttributeValues(element, s_allNames, 0, out nint values) != Ok || values == 0) return null;
        try
        {
            if (CFArrayGetCount(values) != s_all.Length) return null;
            nint At(int i) => CFArrayGetValueAtIndex(values, i);
            bool placed = TryGetPair(At(1), out double x, out double y) & TryGetPair(At(2), out double w, out double h);
            string title = TextOf(At(3)) ?? "";
            return new Shown(TextOf(At(0)) ?? "", x, y, placed ? w : 0, placed ? h : 0, title.Length > 0 ? title : TextOf(At(4)) ?? "", TextOf(At(5)) ?? "", TextOf(At(6)), ElementsOf(At(7)));
        }
        finally { CFRelease(values); }
    }

    /// <summary>The process whose program file ends like this, 0 = none.</summary>
    public static int FindProcess(string pathEnd, out string path)
    {
        path = "";
        int[] all = new int[8192];
        int n;
        fixed (int* p = all) n = proc_listallpids(p, all.Length * sizeof(int));
        for (int i = 0; i < Math.Min(n, all.Length); i++)
        {
            if (all[i] > 0 && PathOf(all[i]) is { } found && found.EndsWith(pathEnd, StringComparison.Ordinal)) { path = found; return all[i]; }
        }
        return 0;
    }

    /// <summary>null = this process has ended.</summary>
    public static string? PathOf(int pid)
    {
        byte* path = stackalloc byte[4096];
        int n = proc_pidpath(pid, path, 4096);
        return n > 0 ? System.Text.Encoding.UTF8.GetString(path, n) : null;
    }

    /// <summary>The version as Finder shows it, from the Info.plist of an app.</summary>
    public static string? VersionOf(string app)
    {
        nint path = Text(app), key = Text("CFBundleShortVersionString"), url = CFURLCreateWithFileSystemPath(0, path, 0, 1), bundle = url != 0 ? CFBundleCreate(0, url) : 0;
        string? version = bundle != 0 ? TextOf(CFBundleGetValueForInfoDictionaryKey(bundle, key)) : null;
        Release(bundle); Release(url); Release(key); Release(path);
        return version;
    }

    // ───────────── values of macOS ─────────────

    private static nint Text(string s) { fixed (char* p = s) return OperatingSystem.IsMacOS() ? CFStringCreateWithCharacters(0, p, s.Length) : 0; }

    /// <summary>The names in it live as long as the program, so the list does not have to keep them.</summary>
    private static nint ListOf(nint[] names) { fixed (nint* p = names) return OperatingSystem.IsMacOS() ? CFArrayCreate(0, p, names.Length, 0) : 0; }

    private static string? TextOf(nint value)
    {
        if (value == 0) return null;
        nuint type = CFGetTypeID(value);
        if (type == CFStringGetTypeID())
        {
            nint n = CFStringGetLength(value);
            return string.Create((int)n, value, static (chars, s) => { fixed (char* p = chars) CFStringGetCharacters(s, new CFRange(0, chars.Length), p); });
        }
        if (type == CFBooleanGetTypeID()) return CFBooleanGetValue(value) != 0 ? "On" : "Off";
        double number;
        if (type == CFNumberGetTypeID() && CFNumberGetValue(value, 13 /* double */, &number) != 0) return number.ToString("R", CultureInfo.InvariantCulture);
        return null;
    }

    /// <summary>A point (type 1) or a size (type 2).</summary>
    private static bool TryGetPair(nint value, out double a, out double b)
    {
        a = b = 0;
        if (value == 0 || CFGetTypeID(value) != AXValueGetTypeID()) return false;
        uint type = AXValueGetType(value);
        double* pair = stackalloc double[2];
        if (type is not (1 or 2) || AXValueGetValue(value, type, pair) == 0) return false;
        (a, b) = (pair[0], pair[1]);
        return true;
    }

    private static nint[] ElementsOf(nint list)
    {
        if (list == 0 || CFGetTypeID(list) != CFArrayGetTypeID()) return [];
        var found = new nint[CFArrayGetCount(list)];
        for (int i = 0; i < found.Length; i++) found[i] = CFRetain(CFArrayGetValueAtIndex(list, i));
        return found;
    }

    private readonly record struct CFRange(nint Start, nint Length);

    [LibraryImport(Services)] [return: MarshalAs(UnmanagedType.U1)] private static partial bool AXIsProcessTrusted();
    [LibraryImport(Services)] private static partial nint AXUIElementCreateApplication(int pid);
    [LibraryImport(Services)] private static partial nint AXUIElementCreateSystemWide();
    [LibraryImport(Services)] private static partial int AXUIElementSetMessagingTimeout(nint element, float seconds);
    [LibraryImport(Services)] private static partial int AXUIElementCopyAttributeValue(nint element, nint attribute, out nint value);
    [LibraryImport(Services)] private static partial int AXUIElementCopyMultipleAttributeValues(nint element, nint attributes, uint options, out nint values);
    [LibraryImport(Services)] private static partial nuint AXUIElementGetTypeID();
    [LibraryImport(Services)] private static partial nuint AXValueGetTypeID();
    [LibraryImport(Services)] private static partial uint AXValueGetType(nint value);
    [LibraryImport(Services)] private static partial byte AXValueGetValue(nint value, uint type, void* result);

    [LibraryImport(Core)] private static partial nint CFRetain(nint thing);
    [LibraryImport(Core)] private static partial void CFRelease(nint thing);
    [LibraryImport(Core)] private static partial byte CFEqual(nint a, nint b);
    [LibraryImport(Core)] private static partial nuint CFGetTypeID(nint thing);
    [LibraryImport(Core)] private static partial nuint CFStringGetTypeID();
    [LibraryImport(Core)] private static partial nuint CFNumberGetTypeID();
    [LibraryImport(Core)] private static partial nuint CFBooleanGetTypeID();
    [LibraryImport(Core)] private static partial nuint CFArrayGetTypeID();
    [LibraryImport(Core)] private static partial nint CFStringCreateWithCharacters(nint allocator, char* characters, nint length);
    [LibraryImport(Core)] private static partial nint CFStringGetLength(nint text);
    [LibraryImport(Core)] private static partial void CFStringGetCharacters(nint text, CFRange range, char* buffer);
    [LibraryImport(Core)] private static partial byte CFBooleanGetValue(nint value);
    [LibraryImport(Core)] private static partial byte CFNumberGetValue(nint number, nint type, void* result);
    [LibraryImport(Core)] private static partial nint CFArrayCreate(nint allocator, nint* values, nint count, nint callbacks);
    [LibraryImport(Core)] private static partial nint CFArrayGetCount(nint list);
    [LibraryImport(Core)] private static partial nint CFArrayGetValueAtIndex(nint list, nint index);
    [LibraryImport(Core)] private static partial nint CFURLCreateWithFileSystemPath(nint allocator, nint path, nint style, byte isFolder);
    [LibraryImport(Core)] private static partial nint CFBundleCreate(nint allocator, nint url);
    [LibraryImport(Core)] private static partial nint CFBundleGetValueForInfoDictionaryKey(nint bundle, nint key);

    [LibraryImport(ObjectiveC)] private static partial nint objc_autoreleasePoolPush();
    [LibraryImport(ObjectiveC)] private static partial void objc_autoreleasePoolPop(nint pool);

    [LibraryImport(Processes)] private static partial int proc_listallpids(int* buffer, int bytes);
    [LibraryImport(Processes)] private static partial int proc_pidpath(int pid, byte* buffer, uint bytes);
}
