// SettingsTests.swift — every page of Settings, and Settings → "Open a Single Song to Process…" (asks Export or Separate & Export, and never replaces the song list).
import XCTest

final class SettingsTests: UITestCase {
    /// the settings pages reached from the main page on a phone (Keyboard Shortcuts only shows with a hardware keyboard); each page's title repeats the row's name
    let pages = ["Speed & Pitch", "Metronome", "Equalizer", "Compressor", "Models", "Diagnostic Log", "Open Source Licenses"]

    func testEverySettingsPage() {
        step("open Settings") { openSettings() }
        for page in pages {
            step("Settings › \(page)") {
                tap(reveal(navRow(page)))
                let back = waitHittable(button("Back to settings"))
                waitFor(5, "the page title \(page) is not shown") { self.text(page).exists && self.text(page).isHittable }
                snap(page)
                tap(back)
                waitHittable(navRow(page))
            }
        }
        step("close Settings") { closeSettings() }
    }

    func testProcessSingleSongWithNothingPlayingLoadsNothing() throws {
        step("first launch: nothing plays") {
            waitFor(30, "the bundled songs are not listed") { self.sampleRow.exists }
            wait(notPlaying)
        }
        let rows = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", ", Kolaa")).count
        try pickSampleToProcess()
        step("the app asks how to process it") {
            wait(text("How would you like to process this song?"))
            waitHittable(button("Export"))
            waitHittable(button("Separate & Export"))
        }
        step("Separate & Export: the separation panel opens for that song") {
            tap(button("Separate & Export"))
            waitHittable(button("Separate"), 15)
            wait(text(containing: "Happy Code"))
        }
        step("cancel: the same list, still nothing loaded") {
            tap(button("Cancel"))
            waitGone(button("Separate"))
            waitHittable(sampleRow)
            XCTAssertEqual(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", ", Kolaa")).count, rows, "the list was not replaced")
            XCTAssertTrue(notPlaying.exists, "the processed song was not loaded into the player")
        }
    }

    func testProcessSingleSongKeepsTheSongPlaying() throws {
        step("play a song and pause it") {
            loadSampleSong()
            tap(button("Pause"))
            waitFor { self.button("Play").exists }
        }
        let rows = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Happy Code,")).count
        let now = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Happy Code Sig9h")).firstMatch.label
        try pickSampleToProcess()
        step("Export: the export panel opens") {
            wait(text("How would you like to process this song?"))
            tap(button("Export"))
            waitHittable(button("Export WAV"), 15)
        }
        step("cancel: the same list, the same song paused where it was") {
            tap(button("Cancel"))
            waitGone(button("Export WAV"))
            XCTAssertEqual(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Happy Code,")).count, rows, "the list was not replaced")
            XCTAssertEqual(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Happy Code Sig9h")).firstMatch.label, now, "the now-playing song and position are unchanged")
            XCTAssertTrue(button("Play").exists, "still paused")
        }
    }

    /// Settings → Open a Single Song to Process… → the system file picker → On My iPhone › ProStretch › Songs (installed at first launch) → a song
    func pickSampleToProcess() throws {
        step("Settings › Open a Single Song to Process…") {
            openSettings()
            tap(reveal(button("Open a Single Song to Process…")))
        }
        try step("the system file picker: On My iPhone › ProStretch › Songs › a song") {
            try FilePicker(app: app, test: self).pick(path: ["ProStretch", "Songs"], file: "Happy Code")
        }
    }
}
