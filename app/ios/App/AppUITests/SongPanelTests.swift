// SongPanelTests.swift — the long-press menu of a song, its export panel (open, preview, cancel) and "Separate & Export" with separation faked (no model runs).
import XCTest

final class SongPanelTests: UITestCase {
    override func setUpWithError() throws {
        try super.setUpWithError()
        loadSampleSong()
        tap(button("Pause"))
        waitFor { self.button("Play").exists }
    }

    func openRowMenu() {
        longPress(sampleRow, 1.0)
        waitHittable(button("Export…"))
    }

    func testRowMenu() {
        step("long-press the song: its menu") {
            openRowMenu()
            for label in ["Adjust BPM", "Adjust Beat", "Separate & Export…"] { wait(any(containing: label)) }
        }
        step("Adjust BPM: the BPM page with steps and tap tempo") {
            tap(any(containing: "Adjust BPM"))
            waitHittable(button("Tap Tempo"))
            wait(app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "BPM of this song")).firstMatch)
        }
        step("back to the menu") {
            tap(button("Back"))
            waitHittable(button("Export…"))
        }
        step("Adjust Beat: time signature and downbeat") {
            tap(any(containing: "Adjust Beat"))
            waitHittable(button("Set Downbeat Here"))
            wait(text("4/4"))
            tap(button("Back"))
            waitHittable(button("Export…"))
        }
        step("tap outside: the menu closes") {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12)).tap()
            waitGone(button("Export…"))
        }
    }

    func testExportPanelPreviewAndCancel() {
        step("long-press › Export…: the export panel") {
            openRowMenu()
            tap(button("Export…"))
            waitHittable(button("Export WAV"), 15)
            waitHittable(button("Cancel"))
        }
        step("Preview: plays the processed sound (muted)") {
            tap(waitHittable(button("Preview")))
            waitHittable(button("Stop Preview"), 15)
        }
        step("Stop Preview") {
            tap(button("Stop Preview"))
            waitHittable(button("Preview"))
        }
        step("Cancel: the panel closes, nothing exported") {
            tap(button("Cancel"))
            waitGone(button("Export WAV"))
            waitHittable(button("Play"))
        }
    }

    /// With ?fakesep=1 the page only animates the progress bar (about eight seconds) and then shows stems separated earlier. A fresh install has none,
    /// so the result stage cannot be reached here; this covers choosing the model and stems, starting, the running stage, and cancelling it.
    func testSeparateAndExportWithSeparationFaked() {
        step("long-press › Separate & Export…: model and stems") {
            openRowMenu()
            tap(any(containing: "Separate & Export…"))
            waitHittable(button("Separate"), 15)
            waitHittable(button("Cancel"))
            wait(any(containing: "SCNet-Tran"))
            for stem in ["Drums", "Bass", "Other", "Vocals"] { XCTAssertEqual(app.switches[stem].value as? String, "1", "\(stem) is chosen") }
        }
        step("untick Vocals, tick it again") {
            tap(app.switches["Vocals"])
            waitFor { self.app.switches["Vocals"].value as? String == "0" }
            tap(app.switches["Vocals"])
            waitFor { self.app.switches["Vocals"].value as? String == "1" }
        }
        step("Separate: the stand-in run counts up (no model runs)") {
            tap(button("Separate"))
            waitFor(10, "the separation did not start") { !self.button("Separate").exists }
            waitFor(10, "no progress shown") { self.text(containing: "% · ~").exists }
        }
        step("Cancel while it runs: the run stops and the panel is back at its first step") {
            tap(button("Cancel"))
            wait(text("Cancelled"))
            waitHittable(button("Separate"))
        }
        step("Cancel again: the panel closes, the song stays paused") {
            tap(button("Cancel"))
            waitGone(button("Separate"))
            waitHittable(button("Play"))
            XCTAssertTrue(sampleRow.exists)
        }
    }
}
