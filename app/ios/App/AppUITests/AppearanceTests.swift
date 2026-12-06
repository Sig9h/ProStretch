// AppearanceTests.swift — light and dark: following the system (Theme: Auto) and the app's own Theme choice in Settings.
import XCTest

final class AppearanceTests: UITestCase {
    /// mean brightness (0…1) of the screen's empty middle band, where the page background shows
    func backgroundBrightness() -> Double {
        let image = XCUIScreen.main.screenshot().image
        guard let cg = image.cgImage else { return -1 }
        let w = cg.width, h = cg.height
        let band = CGRect(x: w / 8, y: h * 45 / 100, width: w * 3 / 4, height: h / 20)
        guard let crop = cg.cropping(to: band) else { return -1 }
        var px = [UInt8](repeating: 0, count: 16 * 4 * 4)
        let ctx = CGContext(data: &px, width: 16, height: 4, bitsPerComponent: 8, bytesPerRow: 64, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        ctx.interpolationQuality = .medium
        ctx.draw(crop, in: CGRect(x: 0, y: 0, width: 16, height: 4))
        var sum = 0.0
        for i in stride(from: 0, to: px.count, by: 4) { sum += 0.2126 * Double(px[i]) + 0.7152 * Double(px[i + 1]) + 0.0722 * Double(px[i + 2]) }
        return sum / Double(px.count / 4) / 255
    }

    func expect(dark: Bool, _ what: String) {
        waitFor(12, "\(what): device appearance \(XCUIDevice.shared.appearance.rawValue), background brightness \(backgroundBrightness())") { dark ? self.backgroundBrightness() < 0.35 : self.backgroundBrightness() > 0.65 }
    }

    func testLightAndDarkAppearance() {
        step("system light, Theme Auto: a light page") { expect(dark: false, "light system") }
        step("system dark: the page follows") {
            XCUIDevice.shared.appearance = .dark
            expect(dark: true, "dark system")
        }
        step("Settings › Theme: Light overrides the dark system") {
            openSettings()
            tap(reveal(segment("Theme", "Light")))
            waitFor { (self.segment("Theme", "Light").value as? String) == "1" }
            closeSettings()
            expect(dark: false, "Theme Light")
        }
        step("Settings › Theme: Dark under a light system") {
            XCUIDevice.shared.appearance = .light
            openSettings()
            tap(reveal(segment("Theme", "Dark")))
            waitFor { (self.segment("Theme", "Dark").value as? String) == "1" }
            closeSettings()
            expect(dark: true, "Theme Dark")
        }
        step("Theme Auto again: light, like the system") {
            openSettings()
            tap(reveal(segment("Theme", "Auto")))
            closeSettings()
            expect(dark: false, "Theme Auto, light system")
        }
    }
}
