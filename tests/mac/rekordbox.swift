/**
 * A pretended rekordbox, to try the input helper with the real Accessibility interface of macOS on a machine without rekordbox (GitHub's).
 * It shows the controls of a window that was written down on a Mac (tests/bridge/rekordbox-mac-window.jsonl): the same places, help texts
 * and values, as plain boxes. It plays nothing. tests/e2e/mac-decks.mjs builds it, starts it and turns its knobs.
 *   rekordbox <window.jsonl>
 * It takes one command per line on the standard input, and ends when the input is closed:
 *   {"deck":1,"help":"EQ/ISO (Low) knob","value":"-50"}               turns a control. Without "deck": the one in the middle
 *   {"deck":2,"title":"…","artist":"…","bpm":"128.00","length":200}   loads a track
 *   {"deck":2,"play":true,"at":12.5}                                   starts, stops or moves the record
 *   {"deck":2,"tell":true}                                             prints where the record is, and the time of day
 *   {"deck":2,"help":"EQ/ISO (Low) knob","anew":true}                  throws a control away and makes the same one anew, as rekordbox does
 *   {"panel":"FX"}                                                     opens the FX panel, with the filter knobs in it
 *   {"window":"dock"}   and "back", "hide", "show"
 */
import AppKit

struct Row: Decodable {
    var role: String, x, y, w, h: Double
    var subrole, title, help, value: String?
}

let rows = try String(contentsOfFile: CommandLine.arguments[1], encoding: .utf8).split(separator: "\n").map { try JSONDecoder().decode(Row.self, from: Data($0.utf8)) }
let place = rows[0], top = NSScreen.screens[0].frame.height

/// rekordbox gives every value as a text, also those of its sliders
final class Control: NSAccessibilityElement {
    let row: Row
    var text: String? { didSet { setAccessibilityValue(text) } }

    init(_ row: Row, on board: NSView) {
        self.row = row
        text = row.value
        super.init()
        setAccessibilityParent(board)
        setAccessibilityRole(NSAccessibility.Role(rawValue: row.role))
        if let kind = row.subrole { setAccessibilitySubrole(NSAccessibility.Subrole(rawValue: kind)) }
        setAccessibilityTitle(row.title)
        setAccessibilityHelp(row.help)
        setAccessibilityValue(row.value)
        // macOS counts from the bottom here, and from the top when somebody asks
        setAccessibilityFrame(NSRect(x: row.x, y: top - row.y - row.h, width: row.w, height: row.h))
    }

    var deck: Int { let middle = row.x + row.w / 2 - place.x - place.w / 2; return abs(middle) < 4 ? 0 : middle < 0 ? 1 : 2 }
    func has(_ help: String) -> Bool { (row.help ?? "").hasPrefix(help) }
}

final class Board: NSView {
    var controls: [Control] = []
    override var isFlipped: Bool { true }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityChildren() -> [Any]? { controls }
    override func draw(_ dirty: NSRect) {
        NSColor(white: 0.1, alpha: 1).setFill()
        bounds.fill()
        let style: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 9), .foregroundColor: NSColor(white: 0.8, alpha: 1)]
        for c in controls {
            let box = NSRect(x: c.row.x - place.x, y: c.row.y - place.y, width: c.row.w, height: c.row.h)
            NSColor(white: 0.3, alpha: 1).setStroke()
            NSBezierPath(rect: box).stroke()
            ((c.text ?? c.row.title ?? "") as NSString).draw(in: box, withAttributes: style)
        }
    }
}

/// may be larger than the screen
final class Window: NSWindow { override func constrainFrameRect(_ rect: NSRect, to screen: NSScreen?) -> NSRect { rect } }

struct Record { var playing = false, at = 0.0, length = 0.0, since = 0.0 }

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let window = Window(contentRect: NSRect(x: 0, y: 0, width: place.w, height: place.h), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
let board = Board()
board.controls = rows.dropFirst().map { Control($0, on: board) }
window.contentView = board
window.title = place.title ?? "rekordbox"
window.isReleasedWhenClosed = false
window.setFrame(NSRect(x: place.x, y: top - place.y - place.h, width: place.w, height: place.h), display: true)
window.orderFrontRegardless()

var records = [Record(), Record(), Record()]
func now() -> Double { ProcessInfo.processInfo.systemUptime }
func words(_ deck: Int, y: Double, w: Double) -> [Control] { board.controls.filter { $0.row.role == "AXStaticText" && $0.deck == deck && $0.row.y == y && $0.row.w == w } }

/// the four labels of the time: "-02:16" ".4" "01:13" ".6"
func timeLabels(_ deck: Int) -> [Control] {
    board.controls.filter { $0.row.role == "AXStaticText" && $0.deck == deck && $0.row.y == 227 && $0.row.h == 16 }.sorted { $0.row.x < $1.row.x }
}
func showTime(_ deck: Int) {
    let r = records[deck], at = min(r.length, max(0, r.at + (r.playing ? now() - r.since : 0))), labels = timeLabels(deck)
    for (i, seconds) in [r.length - at, at].enumerated() {
        let tenths = Int(seconds * 10 + 1e-6)
        let texts = [String(format: "%@%02d:%02d", i == 0 ? "-" : "", tenths / 600, tenths / 10 % 60), ".\(tenths % 10)"]
        for k in 0..<2 where labels[i * 2 + k].text != texts[k] { labels[i * 2 + k].text = texts[k] }
    }
}

// the records lie where they were when the window was written down
for deck in 1...2 {
    let shown = timeLabels(deck).map { $0.text ?? "" }
    func seconds(_ whole: String, _ tenths: String) -> Double {
        let parts = whole.trimmingCharacters(in: ["-"]).split(separator: ":").compactMap { Double($0) }
        return parts.count == 2 ? parts[0] * 60 + parts[1] + (Double("0" + tenths) ?? 0) : 0
    }
    guard shown.count == 4 else { print("no time labels on deck \(deck)"); exit(1) }
    records[deck].at = seconds(shown[2], shown[3])
    records[deck].length = records[deck].at + seconds(shown[0], shown[1])
}

func obey(_ line: String) {
    guard let c = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { print("not understood: \(line)"); return }
    let deck = c["deck"] as? Int ?? 0
    if let help = c["help"] as? String, c["anew"] != nil {
        for (i, old) in board.controls.enumerated() where old.has(help) && old.deck == deck {
            let new = Control(old.row, on: board)
            new.text = old.text
            board.controls[i] = new
            // whoever still holds the old one gets no answer any more
            old.text = nil
            old.setAccessibilityTitle(nil)
        }
    }
    if c["panel"] as? String == "FX" {
        board.controls.first { $0.has("Show/Hide FX panel") }?.text = "On"
        for x in [-60.0, 36.0] {
            var row = board.controls.first { $0.has("EQ/ISO (Low) knob") }!.row
            (row.x, row.y, row.help, row.value) = (place.x + place.w / 2 + x, place.y + 80, "COLOR Knob (Channel):", "0.5000000")
            board.controls.append(Control(row, on: board))
        }
    }
    if let help = c["help"] as? String, let value = c["value"] as? String {
        let found = board.controls.filter { $0.has(help) && $0.deck == deck }
        for control in found { control.text = value }
        if found.isEmpty { print("no control: \(line)") }
    }
    if let title = c["title"] as? String {
        let bpm = c["bpm"] as? String ?? "120.00"
        words(deck, y: 208, w: 450).first?.text = title
        words(deck, y: 229, w: 100).first?.text = c["artist"] as? String ?? ""
        words(deck, y: 229, w: 44).first?.text = bpm
        // an empty deck has no BPM display: it comes with the first track
        if let empty = words(deck, y: 341, w: 54).first, let other = board.controls.first(where: { $0.has("Deck BPM display") }) {
            var row = empty.row
            (row.role, row.help) = ("AXTextArea", other.row.help)
            board.controls.removeAll { $0 === empty }
            board.controls.append(Control(row, on: board))
        }
        board.controls.first { $0.has("Deck BPM display") && $0.deck == deck }?.text = " \(bpm)"
        records[deck] = Record(length: c["length"] as? Double ?? 200)
    }
    if let play = c["play"] as? Bool {
        let r = records[deck]
        records[deck].at = c["at"] as? Double ?? r.at + (r.playing ? now() - r.since : 0)
        records[deck].since = now()
        records[deck].playing = play
    }
    if c["tell"] != nil {
        let r = records[deck]
        print("{\"position\":\(r.at + (r.playing ? now() - r.since : 0)),\"at\":\(Date().timeIntervalSince1970 * 1000)}")
    }
    switch c["window"] as? String {
    case "dock": window.miniaturize(nil)
    case "back": window.deminiaturize(nil)
    case "hide": app.hide(nil)
    case "show": app.unhideWithoutActivation()
    default: break
    }
    if deck > 0 { showTime(deck) }
    board.needsDisplay = true
}

Timer.scheduledTimer(withTimeInterval: 1.0 / 60, repeats: true) { _ in for deck in 1...2 where records[deck].playing { showTime(deck) } }
Thread.detachNewThread {
    while let line = readLine() { DispatchQueue.main.async { obey(line) } }
    exit(0)
}
setvbuf(stdout, nil, _IOLBF, 0)
print("ready")
app.run()
