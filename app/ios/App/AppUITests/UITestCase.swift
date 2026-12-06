// UITestCase.swift — what every UI test shares: launching the app muted and from a first launch, finding the page's controls by their accessible names,
// tapping like a finger, and a screenshot attachment at each step.
//
// The app is started with -UITestMode (the page gets ?mute=1&fakesep=1: silent, and "Separate" runs no model) and -UITestReset (settings, page storage
// and the remembered folder are forgotten); see App/UITestHooks.swift. The page language is pinned to English and the device to the light appearance.
// The page lives in a WKWebView: its buttons, sliders and texts reach XCUITest through WebKit's accessibility, named by their aria-label or text.
import XCTest

class UITestCase: XCTestCase {
    var app: XCUIApplication!
    private var step = 0

    override func setUpWithError() throws {
        continueAfterFailure = false
        XCUIDevice.shared.orientation = .portrait
        XCUIDevice.shared.appearance = .light
        app = XCUIApplication()
        app.launchArguments = ["-UITestMode", "-UITestReset", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        waitForPage()
    }

    override func tearDownWithError() throws {
        if let app, app.state == .runningForeground { snap("end") }
        XCUIDevice.shared.appearance = .light
        app?.terminate()
    }

    // MARK: finding

    /// the page's web view (everything the page draws is inside it)
    var web: XCUIElement { app.webViews.firstMatch }
    func button(_ label: String) -> XCUIElement { app.buttons[label].firstMatch }
    func text(_ label: String) -> XCUIElement { app.staticTexts[label].firstMatch }
    func slider(_ label: String) -> XCUIElement { app.sliders[label].firstMatch }
    /// a settings row that opens a page: its name, followed by its current value when it shows one ("Speed & Pitch 0.5 · ±12", "Equalizer Off")
    func navRow(_ name: String) -> XCUIElement { app.buttons.matching(NSPredicate(format: "label == %@ OR label BEGINSWITH %@", name, name + " ")).firstMatch }
    /// one choice of a segmented control in Settings (the page's role=radio buttons reach XCUITest as plain elements whose value is 1 when chosen)
    func segment(_ group: String, _ choice: String) -> XCUIElement { app.otherElements[group].otherElements[choice].firstMatch }
    /// a static text whose label contains `part`
    func text(containing part: String) -> XCUIElement { app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch }
    /// any element whose label contains `part`
    func any(containing part: String) -> XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch }

    // MARK: waiting

    /// the splash has gone and the page's controls answer (the settings button is the last thing the splash reveals)
    func waitForPage(file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(web.waitForExistence(timeout: 30), "the web view did not appear", file: file, line: line)
        // nothing is tapped before the page itself says it is muted and will not run a separation model (App/UITestHooks.swift)
        XCTAssertTrue(app.webViews["prostretch-muted"].waitForExistence(timeout: 30), "the page did not confirm it is muted with separation faked", file: file, line: line)
        waitHittable(button("Settings"), 30, file: file, line: line)
        sleep(1)
    }

    @discardableResult
    func wait(_ element: XCUIElement, _ timeout: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        XCTAssertTrue(element.waitForExistence(timeout: timeout), "not found: \(element)", file: file, line: line)
        return element
    }

    @discardableResult
    func waitHittable(_ element: XCUIElement, _ timeout: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        waitFor(timeout, "not on screen: \(element)", file: file, line: line) { element.exists && element.isHittable }
        return element
    }

    func waitGone(_ element: XCUIElement, _ timeout: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line) {
        waitFor(timeout, "still on screen: \(element)", file: file, line: line) { !element.exists || !element.isHittable }
    }

    /// polls a condition (the page animates most changes, so a check right after a tap would race it)
    func waitFor(_ timeout: TimeInterval = 10, _ message: @autoclosure () -> String = "condition not met", file: StaticString = #filePath, line: UInt = #line, _ condition: () -> Bool) {
        let end = Date(timeIntervalSinceNow: timeout)
        while Date() < end {
            if condition() { return }
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.25))
        }
        if condition() { return }
        snap("failed")
        print("UI TREE AT FAILURE\n\(app.debugDescription)")
        XCTFail(message(), file: file, line: line)
    }

    func pause(_ seconds: TimeInterval) { RunLoop.current.run(until: Date(timeIntervalSinceNow: seconds)) }

    // MARK: touching

    /// a tap at the element's centre, as a finger would (web elements are not always reported hittable while they animate in)
    func tap(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        wait(element, file: file, line: line)
        element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }

    func longPress(_ element: XCUIElement, _ seconds: TimeInterval = 1.0, file: StaticString = #filePath, line: UInt = #line) {
        wait(element, file: file, line: line)
        element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(forDuration: seconds)
    }

    /// drags from the element's centre by (dx, dy) points, slowly enough to count as a drag and not a swipe
    func drag(_ element: XCUIElement, dx: CGFloat, dy: CGFloat) {
        let from = element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: dx, dy: dy)), withVelocity: 300, thenHoldForDuration: 0.2)
    }

    // MARK: steps

    /// a screenshot of the whole screen, kept with the test result (xcresult) under "<n> <name>"
    func snap(_ name: String) {
        step += 1
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.name = String(format: "%02d %@", step, name)
        shot.lifetime = .keepAlways
        add(shot)
    }

    /// runs one step of a test as a named activity (shown in the test report) and screenshots its end state
    func step(_ name: String, _ body: () throws -> Void) rethrows {
        try XCTContext.runActivity(named: name) { _ in
            try body()
            snap(name)
        }
    }

    // MARK: shared flows

    /// the first launch opens the bundled Songs folder; a tap on one of its rows loads that song and starts it (muted)
    func loadSampleSong(file: StaticString = #filePath, line: UInt = #line) {
        waitFor(30, "the bundled songs are not listed", file: file, line: line) { self.sampleRow.exists && self.sampleRow.isHittable }
        tap(sampleRow, file: file, line: line)
        waitFor(30, "the song did not start playing", file: file, line: line) { self.button("Pause").exists }
    }

    /// the now-playing bar while no song is loaded ("Not Playing", followed by "0:00 / 0:00" once the list has songs)
    var notPlaying: XCUIElement { app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Not Playing")).firstMatch }

    /// one bundled song's row in the list ("Happy Code, Sig9h, 150 BPM, …"; the now-playing bar above reads "Happy Code Sig9h 0:31 / 2:35")
    var sampleRow: XCUIElement { app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Happy Code,")).firstMatch }

    /// scrolls the open settings card until `element` lies wholly inside the card's visible part (the main settings page is taller than the card,
    /// and WebKit reports rows scrolled under the card's edge as hittable, so a tap there would land on the card below)
    @discardableResult
    func reveal(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        let card = app.otherElements["Settings"].firstMatch
        for _ in 0..<12 {
            let box = card.exists ? card.frame.insetBy(dx: 0, dy: 12) : app.windows.firstMatch.frame.insetBy(dx: 0, dy: 120)
            if element.exists, element.isHittable, box.contains(element.frame) { return element }
            // below the visible part: drag the card's content up; above it: down
            let up = !element.exists || element.frame.midY > box.midY
            let area = card.exists ? card : app.windows.firstMatch
            let from = area.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: up ? 0.75 : 0.25))
            from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: (up ? -1 : 1) * box.height * 0.4)), withVelocity: 600, thenHoldForDuration: 0.3)
        }
        snap("not revealed")
        print("UI TREE AT FAILURE\n\(app.debugDescription)")
        XCTFail("could not scroll to \(element)", file: file, line: line)
        return element
    }

    func openSettings(file: StaticString = #filePath, line: UInt = #line) {
        tap(button("Settings"), file: file, line: line)
        waitHittable(navRow("Speed & Pitch"), file: file, line: line)
    }

    func closeSettings(file: StaticString = #filePath, line: UInt = #line) {
        tap(button("Settings"), file: file, line: line)
        waitGone(navRow("Speed & Pitch"), file: file, line: line)
    }
}
