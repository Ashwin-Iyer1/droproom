global using Element = DroproomBridge.IUIAutomationElement;

using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;

namespace DroproomBridge;

/// <summary>The rekordbox window on Windows, over UI Automation. The logic is in RekordboxReader.cs.</summary>
public sealed partial class RekordboxReader
{
    private const double FastIntervalMs = 40.0;      // ~25 Hz: crossfader, channel faders, elapsed tenths
    private const double MinEmitIntervalMs = 16.5;   // <= ~60 messages/sec cap
    /// <summary>With an FLX4 rekordbox plays to the controller, and its sound can only be captured when it also plays to the PC.</summary>
    private const bool NeedsPcMasterOut = true;

    /// <summary>Windows lets every program read the windows of others and has no switch for it.</summary>
    private static bool? MayRead() => null;

    private static void PrepareThread(Thread thread) => thread.SetApartmentState(ApartmentState.MTA);

    private static bool IsMinimized(IntPtr hwnd) => IsIconic(hwnd);

    private static bool TryGetWindowBox(IntPtr hwnd, out Box box)
    {
        bool ok = GetWindowRect(hwnd, out RECT r);
        box = ok ? new Box(r.left, r.top, Math.Max(0, r.right - r.left), Math.Max(0, r.bottom - r.top)) : default;
        return ok;
    }

    /// <summary>Reads the whole window at once.</summary>
    private sealed class Scanner : IDisposable
    {
        private readonly IUIAutomation _uia = CreateUia();

        /// <summary>Every control of the window that a reader could need. Null = nothing to see at the moment.</summary>
        public List<ScannedItem>? Read(IntPtr hwnd, out int winW, out int winH)
        {
            winW = winH = 0;
            IUIAutomationElement? root = null;
            IUIAutomationCacheRequest? cr = null;
            IUIAutomationCondition? cond = null;
            IUIAutomationElementArray? arr = null;

            try
            {
                root = _uia.ElementFromHandle(hwnd);
                if (root is null) return null;

                RECT wr = root.CurrentBoundingRectangle;
                winW = wr.right - wr.left;
                winH = wr.bottom - wr.top;
                if (winW < 200 || winH < 200) return null;

                cr = _uia.CreateCacheRequest();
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
                var cSlider = _uia.CreatePropertyCondition(UIA_ControlTypePropertyId, UIA_SliderControlTypeId);
                var cText = _uia.CreatePropertyCondition(UIA_ControlTypePropertyId, UIA_TextControlTypeId);
                var cEdit = _uia.CreatePropertyCondition(UIA_ControlTypePropertyId, UIA_EditControlTypeId);
                var cButton = _uia.CreatePropertyCondition(UIA_ControlTypePropertyId, UIA_ButtonControlTypeId);
                var cCombo = _uia.CreatePropertyCondition(UIA_ControlTypePropertyId, UIA_ComboBoxControlTypeId);
                var or1 = _uia.CreateOrCondition(cSlider, cText);
                var or2 = _uia.CreateOrCondition(cEdit, cButton);
                var or3 = _uia.CreateOrCondition(or1, or2);
                cond = _uia.CreateOrCondition(or3, cCombo);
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

                        candidates.Add(new ScannedItem(el, KindOf(ct), rx, ry, rw, rh, help1, name, val, hasRv, hasVal, hasToggle, min, max));
                    }
                    catch
                    {
                        ReleaseCom(el);
                    }
                }

                return candidates;
            }
            finally
            {
                ReleaseCom(arr);
                ReleaseCom(cond);
                ReleaseCom(cr);
                ReleaseCom(root);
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

        private static Kind KindOf(int controlType) => controlType switch
        {
            UIA_SliderControlTypeId => Kind.Slider,
            UIA_TextControlTypeId => Kind.Text,
            UIA_EditControlTypeId => Kind.Edit,
            UIA_ComboBoxControlTypeId => Kind.Combo,
            _ => Kind.Button,
        };

        public void Dispose() => ReleaseCom(_uia);
    }

    // ───────────── Safe property readers ─────────────

    private static bool TryReadRange(RangeControl ctrl, out double value)
    {
        value = 0;
        long started = ReadStats.Start();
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
        finally { ReadStats.Call(started); }
    }

    private static bool TryReadValueString(Element el, out string? value)
    {
        value = null;
        long started = ReadStats.Start();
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
        finally { ReadStats.Call(started); }
    }

    private static bool TryReadName(Element el, out string? name)
    {
        name = null;
        long started = ReadStats.Start();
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
        finally { ReadStats.Call(started); }
    }

    private static bool TryReadTextOrName(Element el, out string? text)
    {
        if (TryReadValueString(el, out text) && !string.IsNullOrEmpty(text)) return true;
        return TryReadName(el, out text);
    }

    private static bool TryReadToggle(Element el, out bool isOn)
    {
        isOn = false;
        long started = ReadStats.Start();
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
        finally { ReadStats.Call(started); }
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

    private static void Release(Element element) => ReleaseCom(element);

    private static void ReleaseCom(object? obj)
    {
        if (obj is not null && Marshal.IsComObject(obj))
        {
            try { Marshal.ReleaseComObject(obj); } catch { }
        }
    }

    // ───────────── UI Automation numbers & Win32 ─────────────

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

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern bool IsWindow(IntPtr hWnd);
}

/// <summary>Only macOS needs to know where a round of reading ends.</summary>
internal readonly ref struct ReadRound
{
    public void Dispose() { }
}

// ───────────── UI Automation, as much of it as is needed ─────────────

[StructLayout(LayoutKind.Sequential)]
internal struct RECT { public int left, top, right, bottom; }

[ComImport, Guid("ff48dba4-60ef-4201-aa87-54103eef594e")]
internal class CUIAutomation { }

[ComImport, Guid("e22ad333-b25f-460c-83d0-0581107395c9")]
internal class CUIAutomation8 { }

[ComImport, Guid("30cbe57d-d9d0-452a-ab13-7ac5ac4825ee"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IUIAutomation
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
internal interface IUIAutomation2 : IUIAutomation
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
internal interface IUIAutomationElement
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
internal interface IUIAutomationElementArray
{
    int Length { get; }
    IUIAutomationElement GetElement(int index);
}

[ComImport, Guid("352ffba8-0973-437c-a61f-f64cafd81df9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IUIAutomationCondition { }

[ComImport, Guid("b32a92b5-bc25-4078-9c08-d7ee95c48e03"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IUIAutomationCacheRequest
{
    void AddProperty(int propertyId);
    void AddPattern(int patternId);
    IUIAutomationCacheRequest Clone();
    int TreeScope { get; set; }
    IUIAutomationCondition TreeFilter { get; set; }
    int AutomationElementMode { get; set; }
}
