using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

namespace QuietHub.TabFocus
{
    internal static class NativeMethods
    {
        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        public static IntPtr FindOrcaWindow()
        {
            IntPtr found = IntPtr.Zero;
            int currentSession = Process.GetCurrentProcess().SessionId;
            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                if (!IsWindowVisible(hWnd)) return true;
                StringBuilder title = new StringBuilder(256);
                GetWindowText(hWnd, title, title.Capacity);
                if (!string.Equals(title.ToString(), "Orca", StringComparison.Ordinal)) return true;
                StringBuilder cls = new StringBuilder(256);
                GetClassName(hWnd, cls, cls.Capacity);
                if (cls.ToString().IndexOf("Chrome_WidgetWin", StringComparison.Ordinal) < 0) return true;
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if (pid == 0) return true;
                try
                {
                    Process process = Process.GetProcessById((int)pid);
                    if (!string.Equals(process.ProcessName, "Orca", StringComparison.OrdinalIgnoreCase)) return true;
                    if (process.SessionId != currentSession) return true;
                    found = hWnd;
                    return false;
                }
                catch (Exception)
                {
                    return true;
                }
            }, IntPtr.Zero);
            return found;
        }
    }

    internal sealed class TabInfo
    {
        public string Name = "";
        public string CloseName = "";
        public string Title = "";
        public string OuterTitle = "";
        public string NormalizedTitle = "";
        public bool IsHome;
        public bool IsBrowser;
        public bool Offscreen;
        public AutomationElement Element;
    }

    internal sealed class FocusOutcome
    {
        public bool Ok;
        public bool Matched;
        public bool Invoked;
        public int DuplicateCount;
        public string Title = "";
        public bool IsHome;
        public string MatchKind = "";
        public string Source = "";
        public string Reason = "";
        public string Error = "";
        public int Scanned;
        public bool WindowFound;

        public static FocusOutcome Failure(string reason, string error)
        {
            FocusOutcome outcome = new FocusOutcome();
            outcome.Ok = false;
            outcome.Reason = reason;
            outcome.Error = error ?? "";
            return outcome;
        }
    }

    internal static class TabRules
    {
        private static readonly string[] ZhStatusPrefixes = { "工作中", "需要你", "已完成", "待处理", "进行中" };
        private static readonly string[] EnStatusPrefixes = { "Working", "Needs you", "Done", "Completed" };
        private static readonly string[] OuterTitleMarkers =
        {
            " 关闭选项卡",
            " Close tab",
            ", 支线聊天",
            "，支线聊天",
            "支线聊天：",
            "支线聊天:",
            ", Side chat",
            "，Side chat",
            "Side chat:",
            "Side chat："
        };

        public static string StripStatusPrefixes(string text)
        {
            string value = (text ?? "").Trim();
            for (int round = 0; round < 4; round++)
            {
                bool changed = false;
                for (int index = 0; index < ZhStatusPrefixes.Length; index++)
                {
                    string prefix = ZhStatusPrefixes[index];
                    if (value.StartsWith(prefix, StringComparison.Ordinal))
                    {
                        string rest = value.Substring(prefix.Length);
                        if (rest.Length == 0 || char.IsWhiteSpace(rest[0]))
                        {
                            value = rest.TrimStart();
                            changed = true;
                            break;
                        }
                    }
                }
                if (changed) continue;
                for (int index = 0; index < EnStatusPrefixes.Length; index++)
                {
                    string prefix = EnStatusPrefixes[index];
                    if (value.StartsWith(prefix, StringComparison.Ordinal))
                    {
                        string rest = value.Substring(prefix.Length);
                        if (rest.Length == 0 || char.IsWhiteSpace(rest[0]))
                        {
                            value = rest.TrimStart();
                            changed = true;
                            break;
                        }
                    }
                }
                if (!changed) break;
            }
            return value;
        }

        public static string NormalizeTabTitle(string raw)
        {
            string value = (raw ?? "").Trim();
            if (value.Length == 0) return "";
            int cut = -1;
            int index = value.IndexOf(" 关闭选项卡", StringComparison.Ordinal);
            if (index >= 0) cut = index;
            index = value.IndexOf(" Close tab", StringComparison.OrdinalIgnoreCase);
            if (index >= 0 && (cut < 0 || index < cut)) cut = index;
            if (cut >= 0) value = value.Substring(0, cut);
            return StripStatusPrefixes(value.Trim()).Trim();
        }

        public static bool IsCloseButtonName(string name)
        {
            string text = (name ?? "").Trim();
            if (text.Length == 0) return false;
            if (text.StartsWith("关闭选项卡", StringComparison.Ordinal)) return true;
            if (text.StartsWith("Close tab", StringComparison.OrdinalIgnoreCase))
            {
                if (text.Length == 9 || char.IsWhiteSpace(text[9])) return true;
            }
            return false;
        }

        public static bool ContainsBrowserClose(string name)
        {
            string text = name ?? "";
            int index = text.IndexOf("Browser", StringComparison.OrdinalIgnoreCase);
            while (index >= 0)
            {
                string rest = text.Substring(index + 7);
                if (rest.IndexOf("关闭选项卡", StringComparison.Ordinal) >= 0) return true;
                if (rest.TrimStart().StartsWith("close tab", StringComparison.OrdinalIgnoreCase)) return true;
                index = text.IndexOf("Browser", index + 7, StringComparison.OrdinalIgnoreCase);
            }
            return false;
        }

        public static string ExtractCloseTitle(string closeName)
        {
            string text = (closeName ?? "").Trim();
            if (text.StartsWith("关闭选项卡", StringComparison.Ordinal))
            {
                return text.Substring("关闭选项卡".Length).Trim();
            }
            if (text.StartsWith("Close tab", StringComparison.OrdinalIgnoreCase))
            {
                string rest = text.Substring(9);
                if (rest.Length == 0 || char.IsWhiteSpace(rest[0])) return rest.Trim();
            }
            return "";
        }

        public static bool IsHomeTabName(string name, bool hasClose)
        {
            if (hasClose) return false;
            string text = (name ?? "").Trim();
            if (text.Length == 0) return false;
            if (text.IndexOf("支线聊天", StringComparison.Ordinal) >= 0) return false;
            if (text.IndexOf("Side chat", StringComparison.OrdinalIgnoreCase) >= 0) return false;
            if (text.IndexOf("关闭选项卡", StringComparison.Ordinal) >= 0) return false;
            if (text.IndexOf("Close tab", StringComparison.OrdinalIgnoreCase) >= 0) return false;
            if (text == "主聊天") return true;
            if (text.StartsWith("主聊天", StringComparison.Ordinal) && text.Length > 3)
            {
                char next = text[3];
                if (next == ',' || next == '，' || next == ':' || next == '：') return true;
            }
            if (string.Equals(text, "Home", StringComparison.OrdinalIgnoreCase)) return true;
            if (text.StartsWith("Home", StringComparison.OrdinalIgnoreCase) && text.Length > 4)
            {
                char next = text[4];
                if (next == ',' || next == '，' || next == ':' || next == '：' || char.IsWhiteSpace(next)) return true;
            }
            return false;
        }

        public static string DeriveOuterTitle(string name)
        {
            string value = (name ?? "").Trim();
            int cut = -1;
            for (int index = 0; index < OuterTitleMarkers.Length; index++)
            {
                int found = value.IndexOf(OuterTitleMarkers[index], StringComparison.OrdinalIgnoreCase);
                if (found >= 0 && (cut < 0 || found < cut)) cut = found;
            }
            if (cut >= 0) value = value.Substring(0, cut);
            value = value.TrimEnd();
            while (value.EndsWith(",", StringComparison.Ordinal) || value.EndsWith("，", StringComparison.Ordinal))
            {
                value = value.Substring(0, value.Length - 1).TrimEnd();
            }
            return StripStatusPrefixes(value.Trim()).Trim();
        }

        public static TabInfo Classify(string name, string closeName, bool offscreen)
        {
            string outerName = (name ?? "").Trim();
            string close = (closeName ?? "").Trim();
            TabInfo info = new TabInfo();
            info.Name = outerName;
            info.CloseName = close;
            info.Offscreen = offscreen;
            info.IsBrowser = ContainsBrowserClose(outerName) || ContainsBrowserClose(close);
            if (info.IsBrowser) return info;
            bool hasClose = close.Length > 0;
            if (IsHomeTabName(outerName, hasClose))
            {
                info.IsHome = true;
                info.Title = "主聊天";
                info.OuterTitle = "主聊天";
                info.NormalizedTitle = "主聊天";
                return info;
            }
            string closeTitle = ExtractCloseTitle(close);
            string outerTitle = DeriveOuterTitle(outerName);
            string title = closeTitle.Length > 0 ? closeTitle : outerTitle;
            info.IsHome = false;
            info.Title = title;
            info.OuterTitle = outerTitle;
            info.NormalizedTitle = NormalizeTabTitle(title);
            return info;
        }

        private static bool IsExcluded(TabInfo tab, List<string> excludes)
        {
            if (excludes == null || excludes.Count == 0) return false;
            for (int index = 0; index < excludes.Count; index++)
            {
                string excluded = excludes[index];
                if (string.Equals(excluded, tab.NormalizedTitle, StringComparison.Ordinal)) return true;
                if (tab.IsHome && (string.Equals(excluded, "主聊天", StringComparison.Ordinal) || string.Equals(excluded, "Home", StringComparison.OrdinalIgnoreCase))) return true;
            }
            return false;
        }

        public static TabInfo SelectMatch(
            List<TabInfo> tabs,
            string title,
            bool isHome,
            List<string> excludeTitles,
            out int duplicateCount,
            out string matchKind)
        {
            duplicateCount = 0;
            matchKind = "";
            string rawTitle = (title ?? "").Trim();
            string normalizedRequest = NormalizeTabTitle(rawTitle);
            List<string> excludes = new List<string>();
            if (excludeTitles != null)
            {
                for (int index = 0; index < excludeTitles.Count; index++)
                {
                    string normalized = NormalizeTabTitle(excludeTitles[index]);
                    if (normalized.Length > 0) excludes.Add(normalized);
                }
            }
            List<TabInfo> exactTitle = new List<TabInfo>();
            List<TabInfo> exactOuter = new List<TabInfo>();
            List<TabInfo> normalizedMatches = new List<TabInfo>();
            if (tabs != null)
            {
                for (int index = 0; index < tabs.Count; index++)
                {
                    TabInfo tab = tabs[index];
                    if (tab == null || tab.IsBrowser) continue;
                    if (tab.IsHome != isHome) continue;
                    if (IsExcluded(tab, excludes)) continue;
                    if (isHome)
                    {
                        exactTitle.Add(tab);
                        continue;
                    }
                    if (rawTitle.Length > 0 && string.Equals(tab.Title, rawTitle, StringComparison.Ordinal))
                    {
                        exactTitle.Add(tab);
                        continue;
                    }
                    if (rawTitle.Length > 0 && string.Equals(tab.OuterTitle, rawTitle, StringComparison.Ordinal))
                    {
                        exactOuter.Add(tab);
                        continue;
                    }
                    if (normalizedRequest.Length > 0 && (string.Equals(tab.NormalizedTitle, normalizedRequest, StringComparison.Ordinal) || string.Equals(NormalizeTabTitle(tab.OuterTitle), normalizedRequest, StringComparison.Ordinal)))
                    {
                        normalizedMatches.Add(tab);
                    }
                }
            }
            if (exactTitle.Count > 0)
            {
                duplicateCount = exactTitle.Count;
                matchKind = isHome ? "home" : "exact";
                return exactTitle[0];
            }
            if (exactOuter.Count > 0)
            {
                duplicateCount = exactOuter.Count;
                matchKind = "exact";
                return exactOuter[0];
            }
            if (normalizedMatches.Count > 0)
            {
                duplicateCount = normalizedMatches.Count;
                matchKind = "normalized";
                return normalizedMatches[0];
            }
            return null;
        }
    }

    internal sealed class TabScanner
    {
        private const double MaxTabRowHeight = 100;
        private const int MaxTabRowDepth = 8;

        private IntPtr hwnd = IntPtr.Zero;
        private AutomationElement root;
        private AutomationElement doc;
        private AutomationElement tabGroup;
        private AutomationElement tabAnchorRow;
        private bool cacheValid;
        private List<TabInfo> cachedTabs;
        private string cachedSource = "none";
        private static readonly Condition SortableCondition =
            new PropertyCondition(AutomationElement.LocalizedControlTypeProperty, "sortable");
        private static readonly Condition ButtonCondition =
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button);

        public bool LastWindowFound { get; private set; }

        private static bool IsStale(Exception error)
        {
            return error is ElementNotAvailableException || error is ElementNotEnabledException || error is COMException;
        }

        private void Invalidate()
        {
            cacheValid = false;
            hwnd = IntPtr.Zero;
            root = null;
            doc = null;
            tabGroup = null;
            tabAnchorRow = null;
            cachedTabs = null;
            cachedSource = "none";
        }

        private static bool IsSortableButton(AutomationElement element)
        {
            if (element == null) return false;
            try
            {
                if (!element.Current.ControlType.Equals(ControlType.Button)) return false;
                return string.Equals(element.Current.LocalizedControlType ?? "", "sortable", StringComparison.OrdinalIgnoreCase);
            }
            catch (Exception)
            {
                return false;
            }
        }

        private static AutomationElement FindFirstSortable(AutomationElement scope)
        {
            if (scope == null) return null;
            AutomationElement first = scope.FindFirst(TreeScope.Descendants, SortableCondition);
            if (first != null) return first;
            // Some Chromium builds do not honor the LocalizedControlType condition
            // for sub-scopes; fall back to a single Button scan before giving up.
            AutomationElementCollection buttons = scope.FindAll(TreeScope.Descendants, ButtonCondition);
            if (buttons == null) return null;
            foreach (AutomationElement button in buttons)
            {
                if (IsSortableButton(button)) return button;
            }
            return null;
        }

        private static AutomationElement FindTabGroup(
            AutomationElement windowRoot,
            AutomationElement document,
            out AutomationElement anchorRow)
        {
            anchorRow = null;
            if (windowRoot == null) return null;
            AutomationElement scope = document ?? windowRoot;
            AutomationElement first = FindFirstSortable(scope);
            if (first != null)
            {
                TreeWalker walker = TreeWalker.RawViewWalker;
                AutomationElement current = first;
                AutomationElement highestRow = null;
                for (int depth = 0; depth < 12; depth++)
                {
                    current = walker.GetParent(current);
                    if (current == null) break;
                    string cls = current.Current.ClassName ?? "";
                    if (cls.IndexOf("tab-group", StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        anchorRow = highestRow;
                        return current;
                    }
                    try
                    {
                        System.Windows.Rect rect = current.Current.BoundingRectangle;
                        if (!rect.IsEmpty && rect.Width > 0 && rect.Height > 0 && rect.Height <= MaxTabRowHeight)
                        {
                            highestRow = current;
                        }
                    }
                    catch (ElementNotAvailableException)
                    {
                        throw;
                    }
                    catch (COMException)
                    {
                        throw;
                    }
                }
                anchorRow = highestRow;
            }
            Condition groupCondition = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Group);
            AutomationElementCollection groups = windowRoot.FindAll(TreeScope.Descendants, groupCondition);
            if (groups != null)
            {
                foreach (AutomationElement group in groups)
                {
                    string cls = group.Current.ClassName ?? "";
                    if (cls.IndexOf("tab-group", StringComparison.OrdinalIgnoreCase) >= 0) return group;
                }
            }
            return null;
        }

        private void EnsureCache(bool force)
        {
            if (!force && cacheValid && hwnd != IntPtr.Zero && root != null && NativeMethods.IsWindow(hwnd)) return;
            Invalidate();
            IntPtr found = NativeMethods.FindOrcaWindow();
            LastWindowFound = found != IntPtr.Zero;
            if (found == IntPtr.Zero) return;
            hwnd = found;
            root = AutomationElement.FromHandle(found);
            if (root == null)
            {
                hwnd = IntPtr.Zero;
                return;
            }
            try
            {
                Condition docCondition = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document);
                doc = root.FindFirst(TreeScope.Descendants, docCondition);
                tabGroup = FindTabGroup(root, doc, out tabAnchorRow);
            }
            catch (Exception error)
            {
                if (!IsStale(error)) throw;
                doc = null;
                tabGroup = null;
                tabAnchorRow = null;
            }
            cacheValid = true;
        }

        private static string ExtractCloseSuffix(string name)
        {
            string text = name ?? "";
            int zh = text.LastIndexOf("关闭选项卡 ", StringComparison.Ordinal);
            if (zh >= 0) return text.Substring(zh).Trim();
            int en = text.LastIndexOf("Close tab ", StringComparison.OrdinalIgnoreCase);
            if (en >= 0) return text.Substring(en).Trim();
            return "";
        }

        private static string FindCloseButtonName(AutomationElement outer)
        {
            AutomationElementCollection children = outer.FindAll(TreeScope.Children, ButtonCondition);
            if (children != null)
            {
                foreach (AutomationElement child in children)
                {
                    string childName = child.Current.Name ?? "";
                    if (TabRules.IsCloseButtonName(childName) || TabRules.ContainsBrowserClose(childName)) return childName;
                }
            }
            children = outer.FindAll(TreeScope.Descendants, ButtonCondition);
            if (children != null)
            {
                foreach (AutomationElement child in children)
                {
                    string childName = child.Current.Name ?? "";
                    if (TabRules.IsCloseButtonName(childName) || TabRules.ContainsBrowserClose(childName)) return childName;
                }
            }
            return "";
        }

        private static TabInfo BuildTabInfo(AutomationElement outer)
        {
            string name = outer.Current.Name ?? "";
            if (TabRules.IsCloseButtonName(name)) return null;
            if (TabRules.ContainsBrowserClose(name)) return null;
            string closeName = "";
            bool hasSideMarker = name.IndexOf("支线聊天", StringComparison.Ordinal) >= 0 ||
                name.IndexOf("Side chat", StringComparison.OrdinalIgnoreCase) >= 0;
            if (!hasSideMarker)
            {
                if (TabRules.IsHomeTabName(name, false))
                {
                    closeName = "";
                }
                else
                {
                    string suffix = ExtractCloseSuffix(name);
                    if (suffix.Length > 0) closeName = suffix;
                    else closeName = FindCloseButtonName(outer);
                }
            }
            TabInfo info = TabRules.Classify(name, closeName, outer.Current.IsOffscreen);
            if (info.IsBrowser) return null;
            if (!info.IsHome && info.Title.Length == 0) return null;
            info.Element = outer;
            return info;
        }

        private static bool IsTabRowCandidate(AutomationElement element, string className)
        {
            if (element == null) return false;
            if (className.IndexOf("tab-strip", StringComparison.OrdinalIgnoreCase) >= 0) return true;
            System.Windows.Rect rect = element.Current.BoundingRectangle;
            if (rect.IsEmpty) return false;
            if (rect.Width <= 0 || rect.Height <= 0) return false;
            return rect.Height <= MaxTabRowHeight;
        }

        private static bool IsRowContainerType(ControlType controlType)
        {
            return controlType.Equals(ControlType.Group) ||
                controlType.Equals(ControlType.Pane) ||
                controlType.Equals(ControlType.List) ||
                controlType.Equals(ControlType.Custom);
        }

        private static string RuntimeKey(AutomationElement element)
        {
            try
            {
                int[] id = element.GetRuntimeId();
                if (id == null || id.Length == 0) return "";
                return string.Join(",", id);
            }
            catch (Exception)
            {
                return "";
            }
        }

        private static void AddTabUnique(
            List<TabInfo> tabs,
            HashSet<string> seen,
            AutomationElement element)
        {
            if (element == null) return;
            string key = RuntimeKey(element);
            if (key.Length > 0 && !seen.Add(key)) return;
            TabInfo info = BuildTabInfo(element);
            if (info != null) tabs.Add(info);
        }

        private static void CollectTabRow(
            AutomationElement container,
            int depth,
            List<TabInfo> tabs,
            HashSet<string> seen,
            bool filterHeight)
        {
            if (container == null || depth > MaxTabRowDepth) return;
            TreeWalker walker = TreeWalker.RawViewWalker;
            AutomationElement child = walker.GetFirstChild(container);
            while (child != null)
            {
                ControlType controlType = child.Current.ControlType;
                if (controlType.Equals(ControlType.Button))
                {
                    // Never descend into a button: its close sub-button is not a tab.
                    string localized = child.Current.LocalizedControlType ?? "";
                    if (string.Equals(localized, "sortable", StringComparison.OrdinalIgnoreCase))
                    {
                        AddTabUnique(tabs, seen, child);
                    }
                }
                else if (depth < MaxTabRowDepth && IsRowContainerType(controlType))
                {
                    if (!filterHeight || IsTabRowCandidate(child, child.Current.ClassName ?? ""))
                    {
                        CollectTabRow(child, depth + 1, tabs, seen, filterHeight);
                    }
                }
                child = walker.GetNextSibling(child);
            }
        }

        private List<TabInfo> ScanTopRow(AutomationElement container)
        {
            List<TabInfo> tabs = new List<TabInfo>();
            if (container == null) return tabs;
            HashSet<string> seen = new HashSet<string>();
            TreeWalker walker = TreeWalker.RawViewWalker;
            List<AutomationElement> rowContainers = new List<AutomationElement>();
            HashSet<string> containerKeys = new HashSet<string>();
            if (tabAnchorRow != null && !IsSameElement(tabAnchorRow, container))
            {
                rowContainers.Add(tabAnchorRow);
                string anchorKey = RuntimeKey(tabAnchorRow);
                if (anchorKey.Length > 0) containerKeys.Add(anchorKey);
            }
            AutomationElement child = walker.GetFirstChild(container);
            while (child != null)
            {
                ControlType controlType = child.Current.ControlType;
                if (controlType.Equals(ControlType.Button))
                {
                    if (IsSortableButton(child)) AddTabUnique(tabs, seen, child);
                }
                else if (IsRowContainerType(controlType))
                {
                    string cls = child.Current.ClassName ?? "";
                    if (IsTabRowCandidate(child, cls))
                    {
                        string key = RuntimeKey(child);
                        if (key.Length == 0 || containerKeys.Add(key)) rowContainers.Add(child);
                    }
                }
                child = walker.GetNextSibling(child);
            }
            // Native C++ filter over each narrow top-row container.
            for (int index = 0; index < rowContainers.Count; index++)
            {
                AutomationElementCollection found = rowContainers[index].FindAll(TreeScope.Descendants, SortableCondition);
                if (found == null) continue;
                foreach (AutomationElement element in found) AddTabUnique(tabs, seen, element);
            }
            // Raw-walk the same narrow containers: catches Chromium FindAll omissions
            // (for example the fixed home tab under tab-group) without ever entering
            // the chat panel (height > MaxTabRowHeight).
            for (int index = 0; index < rowContainers.Count; index++)
            {
                CollectTabRow(rowContainers[index], 1, tabs, seen, false);
            }
            return tabs;
        }

        private static bool IsSameElement(AutomationElement left, AutomationElement right)
        {
            if (left == null || right == null) return false;
            if (ReferenceEquals(left, right)) return true;
            string lk = RuntimeKey(left);
            string rk = RuntimeKey(right);
            return lk.Length > 0 && lk == rk;
        }

        private static List<TabInfo> ScanByCondition(AutomationElement container)
        {
            List<TabInfo> tabs = new List<TabInfo>();
            if (container == null) return tabs;
            AutomationElementCollection sortables = container.FindAll(TreeScope.Descendants, SortableCondition);
            if (sortables != null && sortables.Count > 0)
            {
                foreach (AutomationElement outer in sortables)
                {
                    TabInfo info = BuildTabInfo(outer);
                    if (info != null) tabs.Add(info);
                }
                if (tabs.Count > 0) return tabs;
            }
            AutomationElementCollection buttons = container.FindAll(TreeScope.Descendants, ButtonCondition);
            if (buttons == null) return tabs;
            foreach (AutomationElement outer in buttons)
            {
                if (!IsSortableButton(outer)) continue;
                TabInfo info = BuildTabInfo(outer);
                if (info != null) tabs.Add(info);
            }
            return tabs;
        }

        private List<TabInfo> ScanWithFallback(out string source)
        {
            source = "none";
            List<TabInfo> result;
            if (tabGroup != null)
            {
                result = ScanTopRow(tabGroup);
                if (result.Count > 0)
                {
                    source = "tab-group";
                    return result;
                }
            }
            AutomationElement fallback = doc != null ? doc : root;
            result = ScanByCondition(fallback);
            source = doc != null ? "document" : "root";
            if (result.Count == 0 && fallback != root)
            {
                List<TabInfo> fromRoot = ScanByCondition(root);
                if (fromRoot.Count > 0)
                {
                    result = fromRoot;
                    source = "root";
                }
            }
            return result;
        }

        private bool TryRevalidateCached(out List<TabInfo> tabs)
        {
            tabs = null;
            if (!cacheValid || cachedTabs == null || hwnd == IntPtr.Zero || !NativeMethods.IsWindow(hwnd)) return false;
            List<TabInfo> result = new List<TabInfo>();
            try
            {
                for (int index = 0; index < cachedTabs.Count; index++)
                {
                    TabInfo old = cachedTabs[index];
                    AutomationElement element = old.Element;
                    if (element == null) return false;
                    string name = element.Current.Name ?? "";
                    bool offscreen = element.Current.IsOffscreen;
                    TabInfo info = TabRules.Classify(name, old.CloseName, offscreen);
                    if (info.IsBrowser) continue;
                    if (!info.IsHome && info.Title.Length == 0) continue;
                    info.Element = element;
                    result.Add(info);
                }
            }
            catch (Exception error)
            {
                if (!IsStale(error)) throw;
                return false;
            }
            tabs = result;
            return true;
        }

        public List<TabInfo> GetTabs(bool fullScan, bool freshContext, out string source)
        {
            source = "none";
            if (freshContext) Invalidate();
            if (!fullScan && !freshContext)
            {
                List<TabInfo> revalidated;
                if (TryRevalidateCached(out revalidated))
                {
                    source = cachedSource;
                    return revalidated;
                }
            }
            Exception lastError = null;
            for (int attempt = 0; attempt < 2; attempt++)
            {
                try
                {
                    EnsureCache(attempt > 0);
                    if (hwnd == IntPtr.Zero || root == null) return new List<TabInfo>();
                    string scanSource;
                    List<TabInfo> result = ScanWithFallback(out scanSource);
                    cachedTabs = result;
                    cachedSource = scanSource;
                    source = scanSource;
                    return result;
                }
                catch (Exception error)
                {
                    if (!IsStale(error)) throw;
                    lastError = error;
                    Invalidate();
                }
            }
            throw lastError ?? new InvalidOperationException("UIA scan failed");
        }

        private static bool TryInvoke(TabInfo match)
        {
            if (match == null || match.Element == null) return false;
            object patternObject;
            if (!match.Element.TryGetCurrentPattern(InvokePattern.Pattern, out patternObject)) return false;
            InvokePattern invoke = patternObject as InvokePattern;
            if (invoke == null) return false;
            invoke.Invoke();
            return true;
        }

        private static FocusOutcome Success(TabInfo match, int duplicateCount, string matchKind, string source)
        {
            FocusOutcome outcome = new FocusOutcome();
            outcome.Ok = true;
            outcome.Matched = true;
            outcome.Invoked = true;
            outcome.DuplicateCount = duplicateCount;
            outcome.Title = match.Title;
            outcome.IsHome = match.IsHome;
            outcome.MatchKind = matchKind ?? "";
            outcome.Source = source ?? "";
            outcome.WindowFound = true;
            return outcome;
        }

        public FocusOutcome FocusTab(string title, bool isHome, int timeoutMs, List<string> excludeTitles, bool fresh)
        {
            Stopwatch watch = Stopwatch.StartNew();
            bool firstIteration = true;
            bool freshContextDone = false;
            int scannedLast = 0;
            string sourceLast = "none";
            while (true)
            {
                if (HelperServer.InputClosed) return FocusOutcome.Failure("cancelled", "");
                string source = "none";
                List<TabInfo> tabs;
                bool fullScan = true;
                bool freshContext = false;
                if (firstIteration && !fresh)
                {
                    fullScan = false;
                }
                if (fresh && !freshContextDone)
                {
                    freshContext = true;
                    freshContextDone = true;
                    fullScan = true;
                }
                firstIteration = false;
                try
                {
                    tabs = GetTabs(fullScan, freshContext, out source);
                }
                catch (Exception error)
                {
                    if (!IsStale(error)) return FocusOutcome.Failure("scan_failed", error.Message);
                    try
                    {
                        tabs = GetTabs(true, true, out source);
                    }
                    catch (Exception retryError)
                    {
                        return FocusOutcome.Failure("scan_failed", retryError.Message);
                    }
                }
                scannedLast = tabs.Count;
                sourceLast = source;
                int duplicateCount;
                string matchKind;
                TabInfo match = TabRules.SelectMatch(tabs, title, isHome, excludeTitles, out duplicateCount, out matchKind);
                if (match != null)
                {
                    try
                    {
                        if (TryInvoke(match)) return Success(match, duplicateCount, matchKind, source);
                    }
                    catch (Exception error)
                    {
                        if (!IsStale(error)) return FocusOutcome.Failure("invoke_failed", error.Message);
                        Invalidate();
                        try
                        {
                            string retrySource;
                            List<TabInfo> retryTabs = GetTabs(true, true, out retrySource);
                            int retryDuplicate;
                            string retryKind;
                            TabInfo retryMatch = TabRules.SelectMatch(retryTabs, title, isHome, excludeTitles, out retryDuplicate, out retryKind);
                            if (retryMatch != null && TryInvoke(retryMatch))
                            {
                                return Success(retryMatch, retryDuplicate, retryKind, retrySource);
                            }
                        }
                        catch (Exception retryError)
                        {
                            if (!IsStale(retryError)) return FocusOutcome.Failure("invoke_failed", retryError.Message);
                        }
                    }
                }
                if (!fullScan)
                {
                    // Cached tab list had no match; do a full tab-row scan before asking for more time.
                    continue;
                }
                if (watch.ElapsedMilliseconds >= timeoutMs) break;
                int remaining = timeoutMs - (int)watch.ElapsedMilliseconds;
                int sleep = remaining < 60 ? remaining : 60;
                if (sleep > 0) Thread.Sleep(sleep);
            }
            FocusOutcome notFound = new FocusOutcome();
            notFound.Ok = false;
            notFound.Reason = "tab_not_found";
            notFound.Scanned = scannedLast;
            notFound.Source = sourceLast;
            notFound.WindowFound = LastWindowFound;
            return notFound;
        }
    }

    internal static class Json
    {
        private sealed class Parser
        {
            private readonly string text;
            private int position;

            public Parser(string source)
            {
                text = source;
                position = 0;
            }

            public bool AtEnd
            {
                get { return position >= text.Length; }
            }

            public void SkipWhitespace()
            {
                while (position < text.Length)
                {
                    char c = text[position];
                    if (c == ' ' || c == '\t' || c == '\r' || c == '\n') position++;
                    else break;
                }
            }

            public object ParseValue()
            {
                SkipWhitespace();
                if (position >= text.Length) throw new FormatException("unexpected end");
                char c = text[position];
                if (c == '{') return ParseObject();
                if (c == '[') return ParseArray();
                if (c == '"') return ParseString();
                if (c == 't') { Expect("true"); return true; }
                if (c == 'f') { Expect("false"); return false; }
                if (c == 'n') { Expect("null"); return null; }
                if (c == '-' || (c >= '0' && c <= '9')) return ParseNumber();
                throw new FormatException("unexpected character");
            }

            private void Expect(string literal)
            {
                if (position + literal.Length > text.Length || string.CompareOrdinal(text, position, literal, 0, literal.Length) != 0)
                {
                    throw new FormatException("invalid literal");
                }
                position += literal.Length;
            }

            private Dictionary<string, object> ParseObject()
            {
                Dictionary<string, object> result = new Dictionary<string, object>(StringComparer.Ordinal);
                position++;
                SkipWhitespace();
                if (position < text.Length && text[position] == '}')
                {
                    position++;
                    return result;
                }
                while (true)
                {
                    SkipWhitespace();
                    if (position >= text.Length || text[position] != '"') throw new FormatException("expected key");
                    string key = ParseString();
                    SkipWhitespace();
                    if (position >= text.Length || text[position] != ':') throw new FormatException("expected colon");
                    position++;
                    object value = ParseValue();
                    result[key] = value;
                    SkipWhitespace();
                    if (position >= text.Length) throw new FormatException("unterminated object");
                    char next = text[position++];
                    if (next == '}') return result;
                    if (next != ',') throw new FormatException("expected comma");
                }
            }

            private List<object> ParseArray()
            {
                List<object> result = new List<object>();
                position++;
                SkipWhitespace();
                if (position < text.Length && text[position] == ']')
                {
                    position++;
                    return result;
                }
                while (true)
                {
                    result.Add(ParseValue());
                    SkipWhitespace();
                    if (position >= text.Length) throw new FormatException("unterminated array");
                    char next = text[position++];
                    if (next == ']') return result;
                    if (next != ',') throw new FormatException("expected comma");
                }
            }

            private string ParseString()
            {
                if (text[position] != '"') throw new FormatException("expected string");
                position++;
                StringBuilder builder = new StringBuilder();
                while (position < text.Length)
                {
                    char c = text[position++];
                    if (c == '"') return builder.ToString();
                    if (c == '\\')
                    {
                        if (position >= text.Length) throw new FormatException("bad escape");
                        char escaped = text[position++];
                        switch (escaped)
                        {
                            case '"': builder.Append('"'); break;
                            case '\\': builder.Append('\\'); break;
                            case '/': builder.Append('/'); break;
                            case 'b': builder.Append('\b'); break;
                            case 'f': builder.Append('\f'); break;
                            case 'n': builder.Append('\n'); break;
                            case 'r': builder.Append('\r'); break;
                            case 't': builder.Append('\t'); break;
                            case 'u':
                                if (position + 4 > text.Length) throw new FormatException("bad unicode escape");
                                int code = int.Parse(text.Substring(position, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture);
                                builder.Append((char)code);
                                position += 4;
                                break;
                            default:
                                throw new FormatException("bad escape");
                        }
                    }
                    else
                    {
                        builder.Append(c);
                    }
                }
                throw new FormatException("unterminated string");
            }

            private double ParseNumber()
            {
                int start = position;
                if (text[position] == '-') position++;
                while (position < text.Length)
                {
                    char c = text[position];
                    if ((c >= '0' && c <= '9') || c == '.' || c == 'e' || c == 'E' || c == '+' || c == '-') position++;
                    else break;
                }
                string slice = text.Substring(start, position - start);
                double value;
                if (!double.TryParse(slice, NumberStyles.Float, CultureInfo.InvariantCulture, out value))
                {
                    throw new FormatException("bad number");
                }
                return value;
            }
        }

        public static bool TryParse(string text, out object value, out string error)
        {
            value = null;
            error = "";
            if (text == null)
            {
                error = "empty";
                return false;
            }
            try
            {
                Parser parser = new Parser(text);
                parser.SkipWhitespace();
                value = parser.ParseValue();
                parser.SkipWhitespace();
                if (!parser.AtEnd)
                {
                    error = "trailing characters";
                    value = null;
                    return false;
                }
                return true;
            }
            catch (Exception ex)
            {
                error = ex.Message;
                value = null;
                return false;
            }
        }

        public static string Quote(string value)
        {
            string text = value ?? "";
            StringBuilder builder = new StringBuilder(text.Length + 2);
            builder.Append('"');
            for (int index = 0; index < text.Length; index++)
            {
                char c = text[index];
                switch (c)
                {
                    case '"': builder.Append("\\\""); break;
                    case '\\': builder.Append("\\\\"); break;
                    case '\b': builder.Append("\\b"); break;
                    case '\f': builder.Append("\\f"); break;
                    case '\n': builder.Append("\\n"); break;
                    case '\r': builder.Append("\\r"); break;
                    case '\t': builder.Append("\\t"); break;
                    default:
                        if (c < ' ') builder.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                        else builder.Append(c);
                        break;
                }
            }
            builder.Append('"');
            return builder.ToString();
        }

        public static string SerializeValue(object value)
        {
            if (value == null) return "null";
            if (value is string) return Quote((string)value);
            if (value is bool) return ((bool)value) ? "true" : "false";
            if (value is double)
            {
                double number = (double)value;
                if (number == Math.Floor(number) && Math.Abs(number) < 1e15)
                {
                    return ((long)number).ToString(CultureInfo.InvariantCulture);
                }
                return number.ToString("R", CultureInfo.InvariantCulture);
            }
            return Quote(Convert.ToString(value, CultureInfo.InvariantCulture));
        }

        public static string GetString(Dictionary<string, object> record, string key)
        {
            object value;
            if (record != null && record.TryGetValue(key, out value))
            {
                string text = value as string;
                if (text != null) return text;
            }
            return "";
        }

        public static bool GetBool(Dictionary<string, object> record, string key, bool fallback)
        {
            object value;
            if (record != null && record.TryGetValue(key, out value) && value is bool) return (bool)value;
            return fallback;
        }

        public static double GetNumber(Dictionary<string, object> record, string key, double fallback)
        {
            object value;
            if (record != null && record.TryGetValue(key, out value) && value is double) return (double)value;
            return fallback;
        }

        public static List<string> GetStringList(Dictionary<string, object> record, string key)
        {
            List<string> result = new List<string>();
            object value;
            if (record == null || !record.TryGetValue(key, out value)) return result;
            List<object> items = value as List<object>;
            if (items == null) return result;
            for (int index = 0; index < items.Count; index++)
            {
                string text = items[index] as string;
                if (text != null) result.Add(text);
            }
            return result;
        }
    }

    internal sealed class HelperServer
    {
        public static volatile bool InputClosed;

        private readonly TabScanner scanner = new TabScanner();

        public string HandleLine(string line)
        {
            return this.Handle(line);
        }

        private string Handle(string line)
        {
            object parsed;
            string parseError;
            if (!Json.TryParse(line, out parsed, out parseError))
            {
                return "{\"id\":null,\"ok\":false,\"reason\":\"invalid_json\"}";
            }
            Dictionary<string, object> request = parsed as Dictionary<string, object>;
            if (request == null) return "{\"id\":null,\"ok\":false,\"reason\":\"invalid_request\"}";
            string idJson = "null";
            object idValue;
            if (request.TryGetValue("id", out idValue)) idJson = Json.SerializeValue(idValue);
            string action = Json.GetString(request, "action");
            if (action == "ping")
            {
                StringBuilder ping = new StringBuilder();
                ping.Append("{\"id\":").Append(idJson);
                ping.Append(",\"ok\":true,\"pong\":true,\"version\":1,\"pid\":").Append(Process.GetCurrentProcess().Id);
                ping.Append("}");
                return ping.ToString();
            }
            if (action == "list_tabs") return HandleListTabs(idJson);
            if (action == "focus_tab") return HandleFocusTab(idJson, request);
            StringBuilder unknown = new StringBuilder();
            unknown.Append("{\"id\":").Append(idJson).Append(",\"ok\":false,\"reason\":\"unknown_action\"}");
            return unknown.ToString();
        }

        private string HandleListTabs(string idJson)
        {
            try
            {
                string source;
                List<TabInfo> tabs = scanner.GetTabs(true, false, out source);
                if (!scanner.LastWindowFound)
                {
                    return "{\"id\":" + idJson + ",\"ok\":false,\"reason\":\"window_not_found\"}";
                }
                StringBuilder builder = new StringBuilder();
                builder.Append("{\"id\":").Append(idJson).Append(",\"ok\":true,\"source\":").Append(Json.Quote(source)).Append(",\"tabs\":[");
                for (int index = 0; index < tabs.Count; index++)
                {
                    if (index > 0) builder.Append(",");
                    TabInfo tab = tabs[index];
                    builder.Append("{\"name\":").Append(Json.Quote(tab.Name));
                    builder.Append(",\"closeName\":").Append(Json.Quote(tab.CloseName));
                    builder.Append(",\"title\":").Append(Json.Quote(tab.Title));
                    builder.Append(",\"outerTitle\":").Append(Json.Quote(tab.OuterTitle));
                    builder.Append(",\"normalizedTitle\":").Append(Json.Quote(tab.NormalizedTitle));
                    builder.Append(",\"isHome\":").Append(tab.IsHome ? "true" : "false");
                    builder.Append(",\"offscreen\":").Append(tab.Offscreen ? "true" : "false");
                    builder.Append(",\"controlType\":\"Button\",\"localizedControlType\":\"sortable\"}");
                }
                builder.Append("]}");
                return builder.ToString();
            }
            catch (Exception error)
            {
                StringBuilder failed = new StringBuilder();
                failed.Append("{\"id\":").Append(idJson).Append(",\"ok\":false,\"reason\":\"scan_failed\",\"error\":").Append(Json.Quote(error.Message)).Append("}");
                return failed.ToString();
            }
        }

        private string HandleFocusTab(string idJson, Dictionary<string, object> request)
        {
            string title = Json.GetString(request, "title");
            bool isHome = Json.GetBool(request, "isHome", false);
            double rawTimeout = Json.GetNumber(request, "timeoutMs", 1200);
            int timeoutMs = (int)rawTimeout;
            if (timeoutMs < 0) timeoutMs = 0;
            if (timeoutMs > 15000) timeoutMs = 15000;
            bool fresh = Json.GetBool(request, "fresh", false);
            List<string> excludes = Json.GetStringList(request, "excludeTitles");
            FocusOutcome outcome = scanner.FocusTab(title, isHome, timeoutMs, excludes, fresh);
            StringBuilder builder = new StringBuilder();
            builder.Append("{\"id\":").Append(idJson);
            builder.Append(",\"ok\":").Append(outcome.Ok ? "true" : "false");
            if (outcome.Ok)
            {
                builder.Append(",\"matched\":true,\"invoked\":").Append(outcome.Invoked ? "true" : "false");
                builder.Append(",\"duplicateCount\":").Append(outcome.DuplicateCount);
                builder.Append(",\"title\":").Append(Json.Quote(outcome.Title));
                builder.Append(",\"isHome\":").Append(outcome.IsHome ? "true" : "false");
                builder.Append(",\"matchKind\":").Append(Json.Quote(outcome.MatchKind));
                builder.Append(",\"source\":").Append(Json.Quote(outcome.Source));
            }
            else
            {
                builder.Append(",\"reason\":").Append(Json.Quote(outcome.Reason));
                builder.Append(",\"error\":").Append(Json.Quote(outcome.Error));
                builder.Append(",\"scanned\":").Append(outcome.Scanned);
                builder.Append(",\"windowFound\":").Append(outcome.WindowFound ? "true" : "false");
                builder.Append(",\"source\":").Append(Json.Quote(outcome.Source));
            }
            builder.Append("}");
            return builder.ToString();
        }
    }

    public static class Program
    {
        [STAThread]
        public static int Main(string[] args)
        {
            try
            {
                using (Stream stdin = Console.OpenStandardInput())
                using (Stream stdout = Console.OpenStandardOutput())
                using (StreamReader reader = new StreamReader(stdin, new UTF8Encoding(false), false, 8192))
                using (StreamWriter writer = new StreamWriter(stdout, new UTF8Encoding(false), 8192))
                {
                    writer.AutoFlush = false;
                    BlockingCollection<string> queue = new BlockingCollection<string>();
                    Thread readerThread = new Thread(delegate()
                    {
                        try
                        {
                            string line;
                            while ((line = reader.ReadLine()) != null)
                            {
                                if (line.Trim().Length == 0) continue;
                                queue.Add(line);
                            }
                        }
                        catch (Exception)
                        {
                        }
                        finally
                        {
                            HelperServer.InputClosed = true;
                            queue.CompleteAdding();
                        }
                    });
                    readerThread.IsBackground = true;
                    readerThread.Start();
                    HelperServer server = new HelperServer();
                    foreach (string line in queue.GetConsumingEnumerable())
                    {
                        string response = server.HandleLine(line);
                        writer.Write(response);
                        writer.Write('\n');
                        writer.Flush();
                        if (HelperServer.InputClosed) break;
                    }
                }
            }
            catch (Exception)
            {
            }
            return 0;
        }
    }
}
