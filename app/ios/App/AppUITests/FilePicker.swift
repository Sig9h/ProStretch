// FilePicker.swift — finds its way through the system file picker (UIDocumentPickerViewController) as a person would: to "On My iPhone", into folders, then a file.
// The picker is the system's own screen and opens wherever it was last (Recents, a place, a folder). Folders and files are its cells ("ProStretch, 1 item"),
// and its controls sit in navigation and tab bars; the page behind it has none of those, though it has texts with the same names (such as "ProStretch"),
// so only cells and bars are searched.
import XCTest

struct FilePicker {
    let app: XCUIApplication
    let test: UITestCase

    /// the picker's tab bar (Recents / Shared / Browse): there while the picker is open
    private var tabs: XCUIElement { app.tabBars["DOC.browsingModeTabBar"] }

    /// a folder or file cell whose name is `name` (cells read "<name>, <n> items" or "<name>, <kind>, <date>…")
    private func cell(_ name: String) -> XCUIElement {
        app.cells.matching(NSPredicate(format: "label == %@ OR label BEGINSWITH %@", name, name + ",")).firstMatch
    }
    private func file(_ part: String) -> XCUIElement { app.cells.matching(NSPredicate(format: "label CONTAINS %@", part)).firstMatch }
    private func visible(_ e: XCUIElement) -> Bool { e.exists && e.isHittable }

    /// Opens On My iPhone › `path` and taps the file whose name contains `part`; the picker closes and hands it to the app.
    /// Skips the test when Files lists the app's folder as empty although it holds files (the iOS 27.2 simulator does this for app folders; see README).
    func pick(path: [String], file part: String) throws {
        test.waitFor(20, "the file picker did not open") { self.tabs.exists }
        let places = [["On My iPhone", "On My iPad"]] + path.map { [$0] }
        var next = 0
        for _ in 0..<16 {
            if visible(file(part)) { break }
            // the furthest step of the path already on screen (the picker may open part-way along it)
            if let step = (next..<places.count).reversed().first(where: { places[$0].contains { visible(cell($0)) } }) {
                places[step].map(cell).first(where: visible)!.tap()
                next = step + 1
                test.pause(1.5)
                if next == places.count { try waitForFile(part, in: path.last ?? "") }
                continue
            }
            if next > 0 { try waitForFile(part, in: places[next - 1].first!) }
            // nothing on the path in sight: go up, to the list of places
            let browse = app.tabBars.buttons["Browse"], back = app.navigationBars.buttons["BackButton"]
            if visible(browse) && !browse.isSelected { browse.tap() }
            else if visible(back) { back.tap() }
            else if visible(app.navigationBars.buttons["Back"]) && app.navigationBars.buttons["Back"].isEnabled { app.navigationBars.buttons["Back"].tap() }
            else if visible(browse) { browse.tap() }      // tapping the chosen tab again goes back to its top
            test.pause(1)
            next = 0
        }
        guard visible(file(part)) else { return fail("could not find \(path.joined(separator: " › ")) › \(part) in the file picker") }
        file(part).tap()
        // some versions ask to confirm with Open
        let open = app.navigationBars.buttons["Open"]
        if open.waitForExistence(timeout: 2), open.isHittable, open.isEnabled { open.tap() }
        test.waitFor(15, "the file picker did not close") { !self.tabs.exists }
    }

    /// Inside a folder that should hold the file: wait for it to be listed. The iOS 27.2 simulator's Files lists every folder inside an app's Documents
    /// as empty ("Folder is Empty", then it goes back by itself): there the test is skipped rather than failed.
    private func waitForFile(_ part: String, in folder: String) throws {
        let empty = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Folder is Empty")).firstMatch
        let end = Date(timeIntervalSinceNow: 15)
        while Date() < end && !visible(file(part)) && !empty.exists { test.pause(0.5) }
        if visible(file(part)) { return }
        if empty.exists || Self.brokenSimulatorFiles {
            test.snap("folder listed as empty")
            throw XCTSkip("Files lists \(folder) as empty although the app has written into it (an iOS 27.2 simulator problem with app folders; run the file-picker tests on an iOS 26 simulator or a device)")
        }
    }

    /// the iOS 27.2 simulator, whose Files cannot list folders inside an app's Documents
    static var brokenSimulatorFiles: Bool {
        #if targetEnvironment(simulator)
        return UIDevice.current.systemVersion.hasPrefix("27.2")
        #else
        return false
        #endif
    }

    private func fail(_ message: String) {
        test.snap("file picker")
        print("UI TREE AT FAILURE\n\(app.debugDescription)")
        XCTFail(message)
    }
}
