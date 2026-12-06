// LibraryTests.swift — the first launch opens the bundled Songs folder; a tap on a row plays that song.
import XCTest

final class LibraryTests: UITestCase {
    func testFirstLaunchListsTheBundledSongs() {
        step("first launch: the Songs folder is open, nothing plays") {
            for title in ["Happy Code,", "Ichirin Final,"] {
                waitFor(30, "\(title) is not listed") { self.app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", title)).firstMatch.exists }
            }
            XCTAssertEqual(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", ", Kolaa feat. 熊子")).count, 3, "three songs by Kolaa feat. 熊子")
            XCTAssertFalse(text("No Songs").exists, "the list is not empty")
            wait(notPlaying)
            XCTAssertEqual(slider("Speed").value as? String, "×1.00")
            XCTAssertEqual(slider("Pitch").value as? String, "0 semitones")
            XCTAssertEqual(button("Play mode: Repeat All").exists, true)
        }
    }

    func testTappingASongPlaysIt() {
        step("tap a song") { loadSampleSong() }
        step("the song is marked as playing, with its BPM measured") {
            waitFor(30, "the row did not mark the song as playing") { self.sampleRow.label.contains("Now Playing") }
            waitFor(30, "no BPM measured") { self.text(containing: "BPM").exists }
            XCTAssertTrue(button("Pause").exists)
            XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Happy Code Sig9h")).firstMatch.exists, "the now-playing bar names the song")
        }
        step("expand the list") {
            tap(app.switches["Expand list"])
            waitFor { self.app.switches["Collapse list"].exists }
        }
        step("collapse it again") {
            tap(app.switches["Collapse list"])
            waitFor { self.app.switches["Expand list"].exists }
        }
    }
}
