// AccessibilityTests.swift — every control the page shows reaches iOS accessibility with a name (what VoiceOver says and what these tests find it by).
// Walks the main screens and fails, listing them, if any button, slider, switch, text field or link in the web view has an empty label.
import XCTest

final class AccessibilityTests: UITestCase {
    /// controls in the web view without a name, on the screen as it is now
    func unnamed(_ screen: String) -> [String] {
        let kinds: [XCUIElement.ElementType] = [.button, .slider, .switch, .textField, .searchField, .link, .radioButton, .checkBox]
        var found: [String] = []
        for kind in kinds {
            for e in web.descendants(matching: kind).allElementsBoundByIndex where e.exists && e.frame.width > 1 && e.label.trimmingCharacters(in: .whitespaces).isEmpty {
                found.append("\(screen): \(kind.rawValue) at \(e.frame.integral) value \(String(describing: e.value ?? ""))")
            }
        }
        return found
    }

    func testEveryControlHasAName() {
        var missing: [String] = []
        step("first launch") { missing += unnamed("first launch") }
        step("a song loaded and paused") {
            loadSampleSong()
            tap(button("Pause"))
            waitFor { self.button("Play").exists }
            missing += unnamed("main")
        }
        step("Settings") {
            openSettings()
            missing += unnamed("settings")
            closeSettings()
        }
        step("song menu") {
            longPress(sampleRow, 1.0)
            waitHittable(button("Export…"))
            missing += unnamed("song menu")
        }
        step("export panel") {
            tap(button("Export…"))
            waitHittable(button("Export WAV"), 15)
            missing += unnamed("export panel")
            tap(button("Cancel"))
            waitGone(button("Export WAV"))
        }
        step("separation panel") {
            longPress(sampleRow, 1.0)
            tap(any(containing: "Separate & Export…"))
            waitHittable(button("Separate"), 15)
            missing += unnamed("separation panel")
            tap(button("Cancel"))
            waitGone(button("Separate"))
        }
        let report = XCTAttachment(string: missing.isEmpty ? "every control has a name" : missing.joined(separator: "\n"))
        report.name = "unnamed controls"
        report.lifetime = .keepAlways
        add(report)
        XCTAssertTrue(missing.isEmpty, "controls without an accessible name:\n" + missing.joined(separator: "\n"))
    }
}
