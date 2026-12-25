/**
 * Answers a question of macOS on GitHub's throw-away build machine, where nobody sits who could click. Never use it on a real Mac.
 *   press "Allow" 60        waits up to 60 seconds for a button with this name and presses it
 *   press "?" 10            only prints what the questions on the screen say
 */
import AppKit
import ApplicationServices

let wanted = CommandLine.arguments[1], patience = Double(CommandLine.arguments[2]) ?? 30
func read(_ e: AXUIElement, _ a: String) -> CFTypeRef? { var v: CFTypeRef?; return AXUIElementCopyAttributeValue(e, a as CFString, &v) == .success ? v : nil }
func plain(_ v: CFTypeRef?) -> String { (v as? String ?? "").replacingOccurrences(of: "\u{2019}", with: "'") }
func find(_ e: AXUIElement, _ depth: Int) -> AXUIElement? {
    if plain(read(e, kAXRoleAttribute)) == kAXButtonRole, [plain(read(e, kAXTitleAttribute)), plain(read(e, kAXDescriptionAttribute))].contains(wanted) { return e }
    guard depth < 14 else { return nil }
    for child in (read(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] { if let found = find(child, depth + 1) { return found } }
    return nil
}
/// every sentence and every [button] in a window
func words(_ e: AXUIElement, _ depth: Int) -> [String] {
    let role = plain(read(e, kAXRoleAttribute)), title = plain(read(e, kAXTitleAttribute))
    var all = role == kAXStaticTextRole ? [plain(read(e, kAXValueAttribute))] : role == kAXButtonRole && !title.isEmpty ? ["[\(title)]"] : []
    if depth < 14 { for child in (read(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] { all += words(child, depth + 1) } }
    return all.filter { !$0.isEmpty }
}
let end = Date(timeIntervalSinceNow: patience)
var owners: [pid_t: String] = [:]
while Date() < end {
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    owners = [:]
    for w in windows { if let pid = w[kCGWindowOwnerPID as String] as? pid_t { owners[pid] = w[kCGWindowOwnerName as String] as? String ?? "?" } }
    for (pid, name) in owners where name != "Droproom" && name != "Dock" && name != "Finder" {
        if wanted == "?" {
            let said = ["CoreServicesUIAgent", "UserNotificationCenter", "universalAccessAuthWarn"].contains(name) ? words(AXUIElementCreateApplication(pid), 0) : []
            if said.isEmpty { continue }
            print("\(name) says: \(said.joined(separator: " | "))")
            exit(0)
        }
        guard let button = find(AXUIElementCreateApplication(pid), 0) else { continue }
        let pressed = AXUIElementPerformAction(button, kAXPressAction as CFString)
        print("pressed \"\(wanted)\" in \(name): \(pressed == .success ? "ok" : "error \(pressed.rawValue)")")
        Thread.sleep(forTimeInterval: 1)
        // some questions do not accept this kind of press: then a click with the mouse
        if let again = find(AXUIElementCreateApplication(pid), 0), let p = read(again, kAXPositionAttribute), let s = read(again, kAXSizeAttribute) {
            var point = CGPoint.zero, size = CGSize.zero
            AXValueGetValue(p as! AXValue, .cgPoint, &point); AXValueGetValue(s as! AXValue, .cgSize, &size)
            let middle = CGPoint(x: point.x + size.width / 2, y: point.y + size.height / 2)
            for type in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] { CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: middle, mouseButton: .left)?.post(tap: .cghidEventTap); Thread.sleep(forTimeInterval: 0.15) }
            Thread.sleep(forTimeInterval: 1)
            print("clicked at \(Int(middle.x)),\(Int(middle.y)): \(find(AXUIElementCreateApplication(pid), 0) == nil ? "gone" : "still there")")
        }
        exit(0)
    }
    Thread.sleep(forTimeInterval: 0.5)
}
print("no button \"\(wanted)\". On the screen: \(Set(owners.values).sorted().joined(separator: ", "))")
exit(1)
