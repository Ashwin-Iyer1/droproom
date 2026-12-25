/**
 * Looks at rekordbox and the DDJ-FLX4 from the outside and prints what it finds. It only reads: nothing is clicked, set or sent.
 * Normally started by `npm run mac:check`. By hand:
 *
 *   swiftc -O tools/mac/probe.swift -o /tmp/droproom-probe
 *   /tmp/droproom-probe window [--app rekordbox] [--watch 15]     every control of the window; then which values change, and how fast they can be read
 *   /tmp/droproom-probe midi [--listen 10]                        MIDI devices, and what the FLX4 sends
 *   /tmp/droproom-probe files                                     where rekordbox keeps the analysis of the tracks
 */
import AppKit
import ApplicationServices
import CoreMIDI

func option(_ name: String) -> String? {
    guard let i = CommandLine.arguments.firstIndex(of: "--" + name), i + 1 < CommandLine.arguments.count else { return nil }
    return CommandLine.arguments[i + 1]
}
func seconds(_ since: UInt64) -> Double { Double(DispatchTime.now().uptimeNanoseconds - since) / 1e9 }
func warn(_ text: String) { FileHandle.standardError.write((text + "\n").data(using: .utf8)!) }

// ───────────── window ─────────────

func read(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success ? value : nil
}
/** a value as text, on one line */
func show(_ value: CFTypeRef?) -> String {
    guard let value else { return "" }
    if CFGetTypeID(value) == AXValueGetTypeID() {
        let v = value as! AXValue
        var point = CGPoint.zero, size = CGSize.zero
        if AXValueGetValue(v, .cgPoint, &point) { return "\(Int(point.x)),\(Int(point.y))" }
        if AXValueGetValue(v, .cgSize, &size) { return "\(Int(size.width))x\(Int(size.height))" }
        return ""
    }
    return String(describing: value).replacingOccurrences(of: "\n", with: " / ").replacingOccurrences(of: "\t", with: " ")
}

struct Control { let element: AXUIElement; let depth: Int; let role: String; let name: String; let help: String; let place: String }

func windowReport(_ appName: String, watch: Double) -> Int32 {
    guard AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary) else {
        warn("NO PERMISSION. Allow your terminal in System Settings > Privacy & Security > Accessibility, then start this again.")
        return 2
    }
    let running = NSWorkspace.shared.runningApplications.filter { ($0.localizedName ?? "").lowercased().hasPrefix(appName.lowercased()) && $0.activationPolicy == .regular }
    guard let app = running.first else { warn("\(appName) is not running."); return 3 }
    let version = app.bundleURL.flatMap { Bundle(url: $0)?.infoDictionary?["CFBundleShortVersionString"] as? String } ?? "unknown"
    print("# \(app.localizedName ?? appName) \(version), \(app.bundleIdentifier ?? "no bundle id"), process \(app.processIdentifier)")

    let root = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(root, 2)
    var controls: [Control] = []
    let start = DispatchTime.now().uptimeNanoseconds
    print(["depth", "role", "subrole", "title", "description", "help", "value", "type", "min", "max", "position", "size", "actions"].joined(separator: "\t"))
    func walk(_ element: AXUIElement, _ depth: Int) {
        guard depth < 40, controls.count < 5000 else { return }
        let role = show(read(element, kAXRoleAttribute)), title = show(read(element, kAXTitleAttribute)), description = show(read(element, kAXDescriptionAttribute))
        let help = show(read(element, kAXHelpAttribute)), value = read(element, kAXValueAttribute)
        var actions: CFArray?
        AXUIElementCopyActionNames(element, &actions)
        let type = value.map { CFCopyTypeIDDescription(CFGetTypeID($0)) as String } ?? ""
        let place = show(read(element, kAXPositionAttribute))
        print([String(depth), role, show(read(element, kAXSubroleAttribute)), title, description, help, show(value), type, show(read(element, kAXMinValueAttribute)), show(read(element, kAXMaxValueAttribute)),
               place, show(read(element, kAXSizeAttribute)), ((actions as? [String]) ?? []).joined(separator: ",")].joined(separator: "\t"))
        controls.append(Control(element: element, depth: depth, role: role, name: title.isEmpty ? description : title, help: help, place: place))
        for child in (read(element, kAXChildrenAttribute) as? [AXUIElement]) ?? [] { walk(child, depth + 1) }
    }
    // only the windows: the menu bar holds the user's name and the last files they opened. A window on another desktop is missing in the list, but it is still the main window
    var windows = (read(root, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    for name in [kAXMainWindowAttribute, kAXFocusedWindowAttribute] {
        if let w = read(root, name), CFGetTypeID(w) == AXUIElementGetTypeID(), !windows.contains(where: { CFEqual($0, w) }) { windows.append(w as! AXUIElement) }
    }
    for w in windows { walk(w, 0) }
    print("# \(controls.count) elements, read in \(String(format: "%.2f", seconds(start))) s")
    guard watch > 0 else { return 0 }

    // which values change while somebody plays, and how long does one round take?
    let live = controls.compactMap { c -> (Control, CFTypeRef)? in read(c.element, kAXValueAttribute).map { (c, $0) } }
    var last = live.map { show($0.1) }, rounds = 0, changes = 0, slowest = 0.0
    print("# watching \(live.count) values for \(Int(watch)) s: move faders and knobs, play a track")
    print(["seconds", "role", "position", "help", "name", "value"].joined(separator: "\t"))
    let began = DispatchTime.now().uptimeNanoseconds
    while seconds(began) < watch {
        let round = DispatchTime.now().uptimeNanoseconds
        for (i, item) in live.enumerated() {
            let now = show(read(item.0.element, kAXValueAttribute))
            if now != last[i] {
                last[i] = now
                changes += 1
                print([String(format: "%.3f", seconds(began)), item.0.role, item.0.place, item.0.help, item.0.name, now].joined(separator: "\t"))
            }
        }
        rounds += 1
        slowest = max(slowest, seconds(round))
    }
    print("# \(changes) changes, \(rounds) rounds, \(String(format: "%.1f", watch * 1000 / Double(max(1, rounds)))) ms per round, slowest \(String(format: "%.1f", slowest * 1000)) ms")
    return 0
}

// ───────────── MIDI ─────────────

func name(_ object: MIDIObjectRef) -> String {
    var value: Unmanaged<CFString>?
    return MIDIObjectGetStringProperty(object, kMIDIPropertyDisplayName, &value) == noErr ? (value?.takeRetainedValue() as String? ?? "?") : "?"
}

func midiReport(listen: Double) -> Int32 {
    var client = MIDIClientRef(), port = MIDIPortRef()
    guard MIDIClientCreateWithBlock("Droproom probe" as CFString, &client, nil) == noErr else { warn("CoreMIDI does not answer."); return 4 }
    let sources = (0..<MIDIGetNumberOfSources()).map { MIDIGetSource($0) }
    print("# MIDI inputs: \(sources.isEmpty ? "none" : sources.map(name).joined(separator: ", "))")
    guard let flx4 = sources.first(where: { name($0).uppercased().contains("FLX4") }) else { warn("No DDJ-FLX4. Connect it with the USB cable."); return 5 }
    let lock = NSLock()
    var messages: [(Double, [UInt8])] = []
    let began = DispatchTime.now().uptimeNanoseconds
    MIDIInputPortCreateWithBlock(client, "in" as CFString, &port) { list, _ in
        for packet in list.unsafeSequence() { lock.lock(); messages.append((seconds(began), Array(packet.sequence()))); lock.unlock() }
    }
    let status = MIDIPortConnectSource(port, flx4, nil)
    print("# listening to \(name(flx4)): \(status == noErr ? "ok" : "FAILED with \(status)"). rekordbox is \(NSWorkspace.shared.runningApplications.contains { ($0.localizedName ?? "").lowercased().hasPrefix("rekordbox") } ? "running" : "not running")")
    RunLoop.current.run(until: Date(timeIntervalSinceNow: 3))
    lock.lock(); let untouched = messages.count; lock.unlock()
    print("# \(untouched) packets in the first 3 seconds, before anything was touched (many = the positions are reported all the time)")
    RunLoop.current.run(until: Date(timeIntervalSinceNow: max(0, listen - 3)))
    lock.lock(); defer { lock.unlock() }
    print(["seconds", "bytes"].joined(separator: "\t"))
    for (at, bytes) in messages.prefix(4000) { print(String(format: "%.3f", at) + "\t" + bytes.map { String(format: "%02X", $0) }.joined(separator: " ")) }
    print("# \(messages.count) packets in \(Int(listen)) s")
    return status == noErr ? 0 : 6
}

// ───────────── files ─────────────

func filesReport() -> Int32 {
    let home = FileManager.default.homeDirectoryForCurrentUser
    let library = home.appendingPathComponent("Library/Pioneer/rekordbox"), options = home.appendingPathComponent("Library/Application Support/Pioneer/rekordboxAgent/storage/options.json")
    for url in [library, library.appendingPathComponent("share/PIONEER/USBANLZ"), options] { print("\(FileManager.default.fileExists(atPath: url.path) ? "found  " : "missing") ~\(url.path.dropFirst(home.path.count))") }
    if let data = try? Data(contentsOf: options), let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let pairs = json["options"] as? [[Any]] {
        for pair in pairs where (pair.first as? String) == "db-path" { print("the library is at \(String(describing: pair.last ?? "?").replacingOccurrences(of: home.path, with: "~"))") }
    }
    var count: [String: Int] = [:]
    let anlz = library.appendingPathComponent("share/PIONEER/USBANLZ")
    if let all = FileManager.default.enumerator(at: anlz, includingPropertiesForKeys: nil) { for case let file as URL in all where !file.hasDirectoryPath { count[file.pathExtension, default: 0] += 1 } }
    print("analysis files: \(count.isEmpty ? "none" : count.sorted { $0.key < $1.key }.map { ".\($0.key) \($0.value)" }.joined(separator: ", "))")
    return count.isEmpty ? 7 : 0
}

switch CommandLine.arguments.dropFirst().first {
case "window": exit(windowReport(option("app") ?? "rekordbox", watch: Double(option("watch") ?? "0") ?? 0))
case "midi": exit(midiReport(listen: Double(option("listen") ?? "10") ?? 10))
case "files": exit(filesReport())
default: warn("Use: window, midi or files. See the top of tools/mac/probe.swift"); exit(1)
}
