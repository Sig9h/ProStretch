// PlaybackTests.swift — the transport (play / pause / previous / next) and the tempo and pitch knobs, with a bundled song.
import XCTest

final class PlaybackTests: UITestCase {
    /// seconds into the song, read from the progress bar's spoken value ("1 min 4 s of 2 min 35 s")
    func position() -> Int {
        let value = slider("Playback position").value as? String ?? ""
        let head = value.components(separatedBy: " of ").first ?? ""
        var total = 0
        if let m = head.range(of: #"(\d+) min"#, options: .regularExpression) { total += 60 * (Int(head[m].split(separator: " ")[0]) ?? 0) }
        if let s = head.range(of: #"(\d+) s"#, options: .regularExpression) { total += Int(head[s].split(separator: " ")[0]) ?? 0 }
        return total
    }

    func testPlayPausePreviousNext() {
        step("tap a song: it plays") { loadSampleSong() }
        step("pause: the button turns to Play and the position stops") {
            tap(button("Pause"))
            waitFor { self.button("Play").exists }
            let at = position()
            pause(2)
            XCTAssertEqual(position(), at, "the position does not move while paused")
        }
        step("play again: the position moves on") {
            tap(button("Play"))
            waitFor { self.button("Pause").exists }
            let at = position()
            waitFor(10, "the position did not advance") { self.position() >= at + 3 }
        }
        step("previous, after a few seconds in: back to the start of the song") {
            waitFor(15) { self.position() >= 5 }
            tap(button("Previous"))
            waitFor(10, "previous did not go back to the start") { self.position() <= 2 }
            XCTAssertTrue(sampleRow.label.contains("Now Playing"))
        }
        step("next, from the last song with Repeat All: the first song of the list, from its start") {
            waitFor(15) { self.position() >= 4 }
            tap(button("Next"))
            let first = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Ichirin Final,")).firstMatch
            waitFor(20, "next did not move to the first song") { first.label.contains("Now Playing") }
            waitFor(15, "the next song did not start from its beginning") { self.position() <= 3 }
            XCTAssertFalse(sampleRow.label.contains("Now Playing"))
        }
        step("pause to finish") {
            tap(button("Pause"))
            waitFor { self.button("Play").exists }
        }
    }

    func testTempoAndPitchKnobs() {
        step("tap a song and pause") {
            loadSampleSong()
            tap(button("Pause"))
            waitFor { self.button("Play").exists }
        }
        let speed = slider("Speed"), pitch = slider("Pitch")
        step("drag the tempo knob to the right: faster") {
            drag(speed, dx: 90, dy: 0)
            waitFor(5, "the tempo did not rise: \(speed.value ?? "")") { (Double((speed.value as? String ?? "").dropFirst()) ?? 1) > 1.0 }
        }
        step("double tap the tempo knob: back to ×1.00") {
            speed.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).doubleTap()
            waitFor(5, "the tempo was not reset: \(speed.value ?? "")") { speed.value as? String == "×1.00" }
        }
        step("drag the pitch knob up: higher") {
            drag(pitch, dx: 0, dy: -90)
            waitFor(5, "the pitch did not rise: \(pitch.value ?? "")") { (pitch.value as? String ?? "").hasPrefix("+") }
        }
        step("tap the pitch knob: its menu, then Reset") {
            tap(pitch)
            let reset = waitHittable(button("Reset"))
            snap("knob menu")
            tap(reset)
            waitFor(5, "the pitch was not reset: \(pitch.value ?? "")") { pitch.value as? String == "0 semitones" }
        }
    }
}
