# ProStretch

The player. You pick a folder and it plays the songs in order, with speed, pitch and formants set independently. Optionally it syncs every song to the same BPM: when the next song starts, it reads that song's BPM and sets the matching speed multiplier.

**On this computer:** `npm run serve`, then open `http://127.0.0.1:8123/player/`. The server listens on this computer only.

**From a phone or tablet on the same network:** `npm run serve:lan`, then open the `https://<LAN IP>:8123/player/` address it prints. It has to be HTTPS: AudioWorklet only works over HTTPS or on localhost, so `http://<LAN IP>:8123` opened from a phone plays nothing.

- In LAN mode the one port (8123) answers both HTTP and HTTPS: the server looks at the first byte of each connection and hands TLS handshakes to HTTPS. This computer keeps using `http://localhost:8123`.
- The certificate is self-signed (made with openssl on first start, kept in `.cert/`, remade when the LAN address changes), so the first visit shows a privacy warning: choose "Advanced → Proceed".
- Requests from other devices cannot read files or folders whose names start with a dot (such as the certificate key), or files reached through a symlink that leaves the project.

**As an app:** `../app` wraps this page as an iOS / Android app (Capacitor); see `app/README.md`.

## Devices

One page serves every screen. Nearly all of the adaptation is CSS media queries in `styles/responsive.css`. The two exceptions are classes that `shell.js` puts on `<html>`: `small-phone` (from the screen size) and `side-dock` (from the safe areas the app reports).

There are two basic arrangements:

- **One column** (phones and tablets held upright): everything is stacked. See "Layout" below.
- **Two columns** (width ≥ 960 px, or width ≥ 640 px with an aspect ratio of at least 4:5: phones and tablets on their side, unfolded folding phones, computers): now playing, the wave, the knob row and the player on the left; search, sort and the song list on the right. The list is always visible and drawn as an opaque card, so there is no Files button and no expanded list, and the detail page replaces only the wave.

On top of these, some screens get adjustments:

| Screen | Condition | What changes |
|---|---|---|
| Narrow phone | width ≤ 430 px, and again ≤ 360 px | Smaller playback buttons and steppers; at 360 px smaller knobs too |
| Short phone | portrait, height ≤ 680 px | A shorter wave (13% of the height), smaller knobs, cover and BPM number, so the list has more room |
| Small phone | `html.small-phone`: the screen's longer side ≤ 760 px and its shorter side < 640 px (`smallPhone` in `core.js`) | The knob row is the slim slider strip all the time (see "Knobs"), and the wave defaults to the Scroll style |
| Tablet portrait | portrait, width 640–959 px, narrower than 4:5 | Still one column; larger knobs, covers and song rows; the bottom controls are centred, at most 560 px wide |
| Large window | width ≥ 1200 px and height ≥ 760 px | Two columns with a larger cover, title, knobs and BPM number |
| Phone landscape | landscape, height ≤ 520 px | Two columns compressed for the height: smaller knobs, buttons and rows; the detail page scrolls as a whole |
| Side strip | `html.side-dock`: folding phones whose system strip runs down one side of the screen | The knob row stands vertically in that strip, with a second Settings button in it (the one in the player hides). Panels slide in from the right |

With no songs loaded, the list area shows the empty screen: "Choose Folder", "Open Songs" and "Try Sample Songs". On phones up to 760 px high the wave is flattened to make room for the buttons, and up to 600 px high the empty waveform progress bar is hidden as well.

`npm run audit:screens` checks 22 sizes (iPad split-view and window sizes included) from 320×568 to 2200×1100 (see Testing). Safe areas are handled: the notch and rounded corners in landscape, and the home bar at the bottom.

**How songs get in on each device:**
- **PC Chrome / Edge:** "Choose Folder" uses the system folder picker (`showDirectoryPicker`), and the folder is remembered. After a refresh, an "Open last folder" button appears; one click and a permission prompt reopen it.
- **PC / tablet:** you can drag a folder or songs straight into the window. Folders are opened recursively.
- **Phones and other browsers:** `<input webkitdirectory>` chooses a folder. If that isn't supported, the folder button is hidden and "Open Songs" picks files.
- **Inside the app:** the native folder picker; the folder is remembered and reopened at launch.
- **Everywhere:** "Try Sample Songs" loads the songs in `samples/` (listed in `samples/index.json`).

**Mouse and keyboard devices** (`hover: hover` and `pointer: fine`): rows and buttons react on hover, and Settings → Miscellaneous has a Keyboard Shortcuts page. Tablets and phones without a mouse don't show it.

**Shortcuts** (`ui/shortcuts.js`):

| Key | Action |
|---|---|
| Space | Play / pause |
| ← → | Rewind / skip ahead 5 s |
| Shift + ← → | Previous / next song |
| S | Toggle BPM sync |
| ↑ ↓ | Target BPM ±1 |
| - = | Speed ±0.01 |
| [ ] | Pitch ±1 |
| 0 | Reset speed and pitch |
| M | Play mode |
| L | Expand / collapse the list |
| D | Detail page |
| , | Open / close the settings panel |
| Esc | Close whatever is on top, one layer per press: a value or language menu, a sheet, the song or sort menu, the settings panel, the detail page, the expanded list |

Media keys and headset buttons work through Media Session.

Where the keys go:

- **Typing:** in a text or number field, every key belongs to the field.
- **Sliders and knobs:** with one focused, the arrow keys adjust it.
- **Sheets:** while the export, Separate & Export or batch sheet is open, only Esc is handled.
- **Space is play / pause even when a control still has the focus from a mouse click.** A browser would otherwise press that control again: the song row clicked a while ago would start over, or the mode button would change mode. There are two exceptions. While moving through the controls with Tab (`html.tabbing`), Space presses the focused control, as keyboard users expect. And inside an open menu, the settings panel or a sheet, Space stays with the controls there.

**Keyboard focus:** Tab moves through the controls, song rows included, and Enter presses the focused control or plays the focused row. Focus rings appear only during Tab navigation: pressing Tab sets `html.tabbing`, and any click or touch clears it.

## Layout (phone portrait)

The one-column layout, top to bottom. `index.html` lists the blocks in this order, with a comment above each.

```
┌────────────────────────────────────────────┐
│ ╭────────────────────────────────────────╮ │
│ │ [cover]  Title            0:42 / 3:15 ⌄ │ │  now-playing bar (glass)
│ │          Artist                        │ │
│ ╰────────────────────────────────────────╯ │
│  128 BPM                          status   │  wave area: BPM badge on the left,
│  original 140                              │  status line on the right,
│≈≈≈≈≈≈≈≈≈≈≈≈≈≈≈ colour wave ≈≈≈≈≈≈≈≈≈≈≈≈≈≈≈≈│  the wave from edge to edge
│  61 songs                                  │
│  [cover]  Title                  128 BPM   │  song list: it scrolls under the
│           Artist                           │  two glass surfaces below and
│  [cover]  Title                140 ×0.91   │  fades out behind them
│           Artist                           │
│ ╭────────────────────────────────────────╮ │
│ │    (speed)     (pitch)     (Files)     │ │  knob row (glass)
│ ╰────────────────────────────────────────╯ │
│ ╭────────────────────────────────────────╮ │
│ │ ▁▃▅▇▅▃▂▄▆▄▂▁▃▅▇▅▃▂▄▆▄▂▁▃▅▇▅▃▂▄▆▄▂▁▃▅▇ │ │  player (glass): the waveform
│ │ (Order)      ⏮   ⏯   ⏭     (Settings) │ │  progress bar and the buttons
│ ╰────────────────────────────────────────╯ │
└────────────────────────────────────────────┘
```

| Part | Element | What it holds |
|---|---|---|
| Now-playing bar | `#nowBar` (`.top`) | Cover, title (a long one scrolls), artist, the time as `current / total`, and a chevron. Tapping the bar opens the detail page. While a knob is being turned, the title gives way to a large read-out of the value (`.now-big`, drawn by `tune-meter.js`). |
| Wave area | `#spectrum` | The colour wave, or the scrolling waveform if Settings → Waveform says so. At the top left sits the BPM badge: the BPM being played in large digits, and under it the song's original BPM when sync or the speed knob has changed it, plus the meter when it isn't 4/4. At the top right is a one-line status (loading, measuring BPM, errors). Tapping the area is play / pause. |
| Song list | `#list` | A header line (song count, or analysis progress), then one row per song: cover, title, artist, and the BPM on the right. While sync is on, the row shows the song's multiplier next to the BPM. The playing row is highlighted, with bouncing bars on its cover; a separated song has a "Separated" badge. A long press opens the song's menu. |
| Knob row | `.bottom` | Speed knob, pitch knob and the Files button, which expands the list. The knobs show only their value (×1.00, +7 st). |
| Player | `#deck`, `#scrubber`, `#bar` | The waveform progress bar, and under it the buttons: play mode on the left, previous / play / next in the middle, Settings on the right. |

The same screen in its other states:

- **Expanded list** (the Files button, or `L`): the now-playing bar and the wave collapse, a search field and the sort / filter button drop in at the top, and the list takes the freed height. The knob row and the player stay where they are, so the same button collapses the list again.
- **Detail page** (tap the now-playing bar, or `D`): the wave and the list give way to the fine waveform and the loop controls, and the knob row shrinks to a slim strip of two sliders. See "Detail page and loops".
- **Settings panel** (the Settings button, or `,`): floats up above the knob row. See "Settings button".
- **Batch separation:** while "Separate All Songs…" runs, a progress bar (`#batchBar`) sits above the now-playing bar.

## Design (Apple HIG + Liquid Glass)

- **Two layers:**
  - **Content layer:** the wave and the song list sit directly on the background. In two columns the song list is a content card: more opaque, and not blurred.
  - **Control layer:** the now-playing bar, the knob row, the player, search and sort, menus and the settings panel are Liquid Glass (see "Liquid Glass engine" below). The edges bend what's behind them, with rim highlights and sheen.
  - Glass is used only for controls, and never stacked (Liquid Glass is for navigation and controls, not content).
- **Background:** the current song's cover, heavily blurred across the whole page (`.ambient`); its colours show through the glass. Songs without a cover get a tint gradient.
  - The cover colours keep only their hue: `ambientTone` in `core.js` sets lightness and colourfulness for the mode (light: pale; dark: deep).
  - In light mode, greyish colours (beige, brown, grey) are lifted toward white, and the veil over them is a cool near-white, not the system grey, so the lower half doesn't turn a muddy grey-beige. The light-mode gradient for songs without a cover uses cool tints only (periwinkle, sky, lavender, aqua).
- **Bottom controls:** two glass surfaces, following Apple's Liquid Glass guidance (few glass surfaces, no glass on glass, one margin):
  - Top: the knob row (`.bottom`, a capsule): speed, pitch, Files.
  - Bottom: the player (`.deck`), one panel holding the waveform progress bar (`.scrubber`) and the row of buttons (`.bar`: play mode · previous / play / next · Settings, play in the centre). Its corners are concentric with the screen's and it sits 16 pt from the left, right and bottom. `.deck` is an empty glass backing; the progress bar and the row of buttons are siblings laid over it, so the loupe can stick out and no glass is nested in glass.
  - Both surfaces use `--dock-in` (16 pt) at the sides and `--stack-gap` (8 pt) between them. With the list expanded the knob row stays, so the Files button can collapse it again from the same place.
  - Previous / play / next share one capsule (`.tp-group`); play has its own rim inside it. The mode and settings buttons are capsules with an icon and a short label (Order / Loop / One / Shuffle, Settings). Both capsules get the same width, computed from the widest possible label (`fitBar()`), with icon and label as a tight group in the middle. The bar is a `1fr auto 1fr` grid, so the play group stays centred. When the labels don't fit, `.compact` shows icons only in 44 px circles (English from 375 px down, Chinese from 320 px down); it is re-checked on resize, language and text-size changes.
  - The chevron on the now-playing header sits in a small rimmed circle, so it reads as a button that opens the detail page.
- **Colours:** a light and a dark set (`styles/tokens.css`), named after the system's roles. Settings → Theme follows the system or fixes one of them.
  - Text and lines: `label`, `secondaryLabel`, `separator`, `fill`.
  - Tint is indigo, with white on it in light mode and dark text on it in dark mode (`--on-tint`); greys lean slightly towards it; switches are systemGreen.
- **Type:** the system font (SF Pro / PingFang), with Dynamic Type default sizes (Body 17, Subheadline 15, Footnote 13, Caption 12), scaled with the system text size (`--ts`). Numbers (BPM, knob values) use SF Pro Rounded.
- **Controls:**
  - Tap targets are at least 44×44, and corner radii are concentric.
  - Switches are the iOS 26 shape (64×28 track, capsule thumb that swells and turns into translucent glass while pressed).
  - Segmented controls have a floating thumb (`.seg::before`) that slides with a soft spring and swells while pressed; the selected button is measured into `--sx` / `--sw`.
  - Filled buttons carry a thin specular rim: bright along the top, a faint dark line at the bottom, no solid outline (`--btn-rim`, `--btn-rim-on` for tinted buttons; light and dark values). Text-only buttons have none.
  - Tapping a settings row or a saved-loop row flashes the row's background and fades back; text buttons dip and spring.
  - Settings are inset grouped lists: groups use a 22 px radius, concentric with the 30 px sheet at an 8 px inset; rows are 52 px.
- **Default cover:** `default-cover.svg`, a music note (two beamed eighth notes, light grey on a dark gradient). Songs without an embedded cover use it, and the lock screen gets a PNG version. Folder `Folder.jpg` / `cover.jpg` files are not used: in loose download folders that image often belongs to a single album.
- **Accessibility:**
  - "Reduce Transparency" makes the glass opaque and removes the blurred background. Browsers report it with the `prefers-reduced-transparency` media query (Chromium only). WebKit has no such query, so in the iOS app the plugin reports the system setting and its changes; `platform/transparency.js` puts `reduce-transparency` on `<html>` (`styles/accessibility.css` gives it the media query's rules) and tells the glass engines (`glass.js`).
  - "Increase Contrast" thickens the rims.
  - "Reduce Motion" turns off animations.
  - The waveform, knobs and song rows can all be operated from the keyboard.
- **Icons:** Apple's SF Symbols may not be used on the web (licence), so these are drawn to match their style (filled with rounded corners). Six are adapted from open icon sets: the repeat and repeat-one play modes and the detail page's loop button from Lucide's `repeat`, the in-order play mode from Lucide's `arrow-right-to-line` (ISC), and the shuffle mode and the empty-library note from Feather's `shuffle` and `music` (MIT); notices in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
- **Motion:** button, toggle, knob and loupe feedback all use the same spring curve (`--spring`). Pressing down is shortened to 80 ms so it feels immediate, and releasing springs back. The loupe springs when it appears and shrinks away quickly when it goes. The background is deliberately static: the glass refracts it, so moving it would make the browser re-run the refraction filter every frame. When the cover changes, three small background layers (a quarter of the size, scaled up) cross-fade by opacity, painted once per change.
- **Animation curves:** real damped springs, written as CSS `linear()` curves; browsers that don't support `linear()` fall back to an overshooting bezier.

  | Curve | Overshoot | Used on | Duration |
  |---|---|---|---|
  | `--spring` | about 27%, then bounces back once | buttons, toggles, knobs, the loupe | 0.55 s |
  | `--spring-soft` | about 13% | switch thumbs, segmented-control thumbs, the knob row and its mini strip, the search field dropping in, the detail page's parts | 0.6 s |
  | `--spring-panel` | about 2% | the notice that drops from the top of the screen (it travels far, so a bigger overshoot would show a gap) | 0.55 s |
  | `--spring-glass` | about 1% | menus and the settings panel appearing | 0.42 s |

  The durations are the `--spring-t`, `--spring-soft-t`, `--spring-panel-t` and `--spring-glass-t` variables in `styles/tokens.css`.
- **Launch:** opening the app (or the page installed to the home screen) shows only the background (light / dark already decided by `theme-boot.js`), the wave in its usual place, and the name "ProStretch" in the middle of the screen; the rest of the UI is hidden (`<html class="splashing">`, set by the inline script at the top of `index.html`). The wave starts as the still line it shows when paused and is fed made-up sound that gets louder (−46 → −9 dB, 128 BPM, a bass hit per beat) for 1.5 s. Then the UI comes in piece by piece (`.splash-out`), the name fades, the made-up sound stops and the wave settles back to the still line. Not shown in an ordinary browser tab; `?splash=1` forces it, `?splash=0` suppresses it. If `app.js` has not taken over after 4 s, the inline script shows the UI anyway. Without WebGL or with reduced motion the UI simply fades in. The native launch screen is a plain background that follows the system appearance (`systemGroupedBackground`: #f2f2f7 / #000).

## Colour wave

The wave area has two styles, chosen in Settings → Waveform: "Flow", the colour wave described here (the default except on small phones), and "Scroll", a scrolling bar waveform of the sound being played (`scope.js`).

The Flow wave is drawn with WebGL by `glow.js`: a glowing wave with rainbow dispersion edges that follows the sound and the beat. Its fragment shader is adapted from the wave demo in aaaa-zhen's [glsl-playground](https://github.com/aaaa-zhen/glsl-playground) (MIT), which aaaa-zhen presents as a recreation of an animation in Apple's iOS, restored from its compiled shader; the MIT grant can only cover aaaa-zhen's own work. The header of `glow.js` lists what was taken and what was added. Its default palette and motion were tuned by eye on the colour panel (`?colors=1`).

When WebGL cannot start, `aurora.js`, written from scratch, draws the wave in 2D instead. The rest of this section describes that fallback.

- **Shape:** three colours, each one mirrored, undulating contour along a thin line that runs from the left edge of the screen to the right. The colours are `--aurora-1`, `--aurora-2` and `--aurora-3` in `styles/tokens.css`: indigo, purple and pink, called the low, mid and high colour below after the band each one follows.
  - Each colour has 4 lobes of different width and height (`LOBES`). The low colour's lobes are wide and low, the high colour's narrow and tall; the widest lobe of all is more than twice the narrowest.
  - A lobe's contour is (1 − a²)², where a is the distance from the lobe's centre over its half-width: a round top with long thin tips that close onto the centre line.
  - A colour's lobes are summed into one contour. The three contours are then combined into a single silhouette (with a power of 1.6, between "take the tallest" and "sum"), the waists between lobes are filled in to at least 62% of the nearby height, and the silhouette is filled once.
  - The contour is sampled every 3 px and drawn with quadratic curves, and a soft limiter keeps tall sums from being cut flat.
  - The wave never rises more than 16% of its width above or below the centre line, so the lobes read as lying lenses.
- **Motion:** every lobe travels in one direction only, left to right.
  - A lobe enters from the left edge, grows as it nears the middle, shrinks towards the right edge and leaves; it re-enters on the left while it is off screen and has zero height, so the jump is never visible.
  - The three colours travel at different speeds (low slowest, high fastest), so they slide past one another and the white core keeps changing shape.
  - Speed follows the song's BPM after tempo changes: each beat moves the low colour 0.2, the mid colour 0.28 and the high colour 0.38 of the half-width (`PER_BEAT`). At 128 BPM that is about 0.43 to 0.81 half-widths a second. With no BPM it uses 120.
  - When the beat position is known, the distance of a beat is concentrated at its start: the wave surges on the beat and eases until the next. When it is not, each accent (drum hit) raises the speed by up to 50%, and it falls back in about 0.2 s.
  - A BPM change (next song, speed knob) is eased in over about 0.4 s. Paused, the lobes keep moving at 30% speed.
- **Sharp outside, blended inside:**
  - The silhouette is filled with one left-to-right gradient: at each position the three colours are mixed by how tall each one's contour is there, the taller colour dominating. The mixing is done in linear light, so mixes do not turn grey.
  - Nothing is added together or blurred, so the outline is one clean line and the colour inside shifts gradually along it.
  - A vertical gradient makes the fill solid at the centre line and 60% at the top and bottom, and a bright core runs along the middle.
- **Follows the sound:**
  - Low colour = bass (30–250 Hz), mid colour = 250–2500 Hz, high colour = 2500–14000 Hz (`AURORA_BANDS`).
  - Each band is split into 3 log-spaced sub-bands and each lobe follows one of them (4 lobes on 3 sub-bands: one sub-band drives two lobes), so each colour's outline shows its own band.
  - The sound is sampled 15 times a second, not every frame. Each sample sets a target height from the colour's overall level and from how loud the lobe's sub-band is relative to the band's loudest one (a quiet sub-band still keeps 40% of the height).
  - Heights glide to their targets through two smoothing stages in series: about 0.15 s to rise to 90%, about 0.47 s to fall to 10%, with no overshoot.
  - The overall level uses auto gain that tracks both the recent peak and the recent valley, so compressed songs still show their ups and downs. Bass uses a shorter memory and more contrast, because it is nearly always present.
- **Bright white point on accents:**
  - Each sample measures how much the spectrum rose over the previous one (spectral flux, with bass weighted ×3). A rise above the recent average by a margin counts as an accent, with at least 120 ms between accents.
  - On an accent every lobe swells by up to 25% (and by up to 16% on every beat when the beat position is known), and a white lens with a clean edge lights up in the middle, fading over about 0.22 s. There is no foggy halo.
- **Light:** a sharp layer plus a faint glow layer (a half-resolution copy blurred with CSS, at 40% opacity in dark mode and 26% in light mode). Paused, the lobes sink to a thin line through the middle.

For every style, the wave area stops drawing and idles while the detail page is open (it is hidden then). The WebGL wave also skips drawing for the first 0.7 s of a song load and fades out meanwhile (`LOAD_QUIET_MS` in `spectrum.js`).

## Liquid Glass engine

Uses [quick-liquid](https://github.com/amarnath3003/quickLiquid) 0.1.2 (MIT). Only its glass engine (45 KB) is vendored into `vendor/quick-liquid/`; the animation helpers and React parts aren't included. `glass.js` wraps it.

**How it was chosen:** GitHub projects for "liquid glass", sorted by stars, excluding mobile and native projects:

| Repo | Stars | Approach | Verdict |
|---|---|---|---|
| rdev/liquid-glass-react | 6.7k | SVG displacement + backdrop-filter | React only; not maintained |
| AndrewPrifer/liquid-dom | 2.6k | WebGPU renderer + React / Three.js | Heavy: needs WebGPU and its own scene graph |
| dashersw/liquid-glass-js | 1.8k | WebGL + html2canvas page screenshots | Screenshots don't track a live background, and it costs memory and CPU |
| shuding/liquid-glass | 1.2k | SVG filter, copy-and-paste demo | Clear approach, but a demo, not a library |
| naughtyduk/liquidGL | 1.1k | WebGPU/WebGL + page snapshots | Same snapshot problem; licence unclear |
| 0kzh/glisse | 0.6k | React component library | React only |
| **amarnath3003/quickLiquid** | 0.4k | **SVG displacement + backdrop-filter, framework-free engine** | **Chosen** |

The most-starred library (rdev) uses the SVG displacement approach. quickLiquid is the framework-free implementation of that approach, with caching built in.

**Why it's light:**
- Each glass element computes its refraction map once from its size and corner radius. Only the bevel band at the edge is computed: 0.1–2 ms per element. The map is encoded to PNG in the background (about 60 ms, once), and elements of the same size share a map.
- After that, the browser compositor applies the SVG `feDisplacementMap` inside `backdrop-filter`. There's no per-frame JS, no WebGL context, and no page screenshots, so the background (covers, list scrolling) stays live.
- Settings in `glass.js`: chromatic aberration is low, so every element needs only one displacement pass instead of three; phones use medium-resolution maps (384); pointer-following lighting is off.
- 6 glass elements while playing, list idle and while scrolling, hold a steady 120 fps with no dropped frames (Chromium, Apple M5 GPU).
- **Maps are cropped (`slimLens` in `glass.js`).** Chromium ships the bitmap of an SVG filter used in `backdrop-filter` to the GPU process with *every* composited frame; it isn't cached as a texture. So whenever anything on the page animates (the wave, even the three small bars on the playing row), each frame copies the maps of all visible glass.
  - The engine's map is the element's box plus a neutral margin on every side (about 2.5 × the blur radius: from 32 px for the loupe to 104 px for the panels). The 342 × 68 top bar, for example, has a 438 × 164 map, and for a small round button the margin is most of the map.
  - `slimLens` crops the map to the element's box and supplies the margin as a flat `feFlood` inside the filter (`feFlood` + cropped `feImage` → `feMerge`). The merged displacement input is identical, pixel for pixel, to the full map for every glass element.
  - Measured on a 120 Hz display while playing (per-thread busy time from `sample`, one core = 100%):

    | | Compositor thread | Renderer process |
    |---|---|---|
    | Full maps | 15–17% | 21% |
    | Cropped maps | 6–7% | 16% |
    | Plain blur, no SVG filter (for reference) | 2% | — |

  - With only the row's bars moving (phone, list expanded): compositor 17% → 4.5%, renderer 19% → 13%.
  - The vendored engine file is untouched. `slimLens` wraps two methods on each engine instance and rewrites the filter after the engine builds it. iOS isn't affected: WebKit uses the CSS glass.
- The bars on the playing row pause when the row scrolls out of the list (`.eq.off`). A running CSS animation makes the compositor redraw the page every frame even when the animated element is off screen.

**Materials:** popovers (settings sheet, formant card, value menu, row / sort / language menus, export sheet) use tint 0.62 and blur 38 (`SHEET_TINT` in `glass.js`), so they let the colours behind them through like the bars do, while the heavier blur keeps text behind from competing. `?sheettint=<n>` overrides the tint and `?sheetglass=0` turns the settings sheet into CSS glass, for comparison. Page changes inside the sheet freeze the engine during the height animation; opening, switching pages and closing produce no frame over 25 ms in desktop Chromium.

**Browser differences:**
- Chromium (Android Chrome, desktop Chrome / Edge) gets full refraction.
- Safari / Firefox don't support SVG filters inside `backdrop-filter`, so the engine falls back to CSS glass (blur + tint + rim light + sheen). iPhone sees this version.
- **WebKit (Safari and every browser on iPhone / iPad):** the engine's feature check says WebKit supports SVG filters in `backdrop-filter`, but it can't draw them, and it then drops the whole filter, blur included. `glass.js` therefore skips the check on WebKit and uses the CSS glass. On iPhone and iPad the visible difference between surfaces is the material (tint), not refraction.
- If the engine fails to load, the `.glass:not(.ql-on)` rules in `styles/glass.css` still give a plain CSS glass.

**How it's wired in:**
- `shell.js` turns the elements into glass at start-up with `glassify(el, kind)`.
- The corner radius of each glass element is in the CSS variable `--glass-r`, which can change per breakpoint. `glass.js` reads it (`radiusOf`), hands it to the engine, and reads it again when the window resizes (`syncRadii`).
- Layout lives on the inner `.ql-content`, which the engine uses as its content layer.
- The engine forces the element to `overflow: hidden`, so nothing can stick out of a glass element (the loupe is a sibling of its frame for this reason), and the settings sheet scrolls inside its pages (`.page.main`, `.page-body`), not as a whole.

## Controls

### Waveform progress bar and loupe

The waveform progress bar (`wave.js`, `WaveBar`) is the top half of the player. It shows the whole song as a row of bars: the played part in the tint colour, the rest in grey. A tap jumps there.

**Loading.** The waveform streams in from the left. The part that has arrived is drawn; the rest stays a flat row of short placeholder bars. A white light sits at the boundary and moves right as more arrives, so it looks as if the light is drawing the waveform out. Bars grow out of the placeholders as the light passes. In light mode the white light has a tint-coloured halo so it shows on the pale glass (`--wave-sheen`, `--wave-halo`).

- **Before anything has arrived** the light waits at the left end and pulses.
- **A second light on the loaded part**, dimmer (45% of the boundary light at its peak) and wider (σ 8% of the bar against 3%), shows that loading is still going: it runs once from the left end to the boundary (about 1.1 s for the full width), disappears, rests 0.7 s, and starts again from the left. It appears once 6% of the song has arrived and fades when loading ends.
- **Long songs.** A paged song is read block by block (30 seconds each in the browser) and each block is drawn as soon as it is read (`PeakStream` in `core.js`). Heights are normalised against the loudest block so far, so earlier bars can shrink a little when a louder part arrives; the finished waveform matches a whole-song computation. On a 62-minute, 150 MB MP3 in desktop Chrome the first bars appear after about 0.25 s and the whole bar is filled after about 6.6 s.
- **Ordinary songs** arrive all at once after decoding; the light then runs across once (about 0.8 s) and reveals the waveform.
- **Quick-start songs** (MP3 over 24 MB, opening decoded first) show the opening's waveform at once and the rest when the full decode lands.
- When everything has arrived the light reaches the right end and fades. With "reduce motion" on there is no light and bars jump into place.
- API: `wave.setLoading(on)` and `wave.setPeaks(peaks, ready)`, where `ready` is the fraction of the song that has a waveform.
- "Preview Waveform Loading" (debug builds only) replays it. A paged song is really re-read; other songs replay their existing waveform over 4 s; with nothing playing the light pulses at the left end for 3 s.

Pressing it brings up a loupe, like the one iOS shows when you long-press text:
- **Size and position:** it sits on the track and is bigger than the frame, sticking out above and below it. It follows your finger left and right and may go slightly past the frame at each end.
- **The loupe is a sibling of the frame, not inside it:** the frame is liquid glass, and the engine sets it to `overflow: hidden`, which would clip anything inside.
- **Magnification:** the bars are wider and about 2.1× taller; horizontally it's ×2.6, using the full 1024-section waveform data, so it reveals detail the full-width view doesn't show.
- **The lens itself is Liquid Glass:** its edges refract the frame below.
- **Readout:** the centre line marks where you'll land when you let go, and the time at top right updates as you drag.
- If the pointer is released outside the window, or the browser loses the pointer capture, it is treated as a release at the last position.

The frame glows in the tint colour while you're pressing, and the loupe springs in and out. It only seeks when you let go.

### Knobs

- **Drag** up or right to increase, down or left to decrease. The direction the finger moves first (after 8 px) is locked for the rest of the gesture (`lockAxis`), so drifting sideways or drawing a circle doesn't fight the value. Up-right and down-left mean the same thing, so the larger component decides; up-left and down-right disagree, so one has to clearly dominate. If the finger then moves steadily along the other axis (28 px almost entirely that way), the lock switches without lifting.
- **Diagonal swipes count:** a thumb swiping down-left or down-right draws an arc. As long as the locked axis carries at least 0.4 of the other axis, the full distance the finger travels counts, and only the locked axis decides the sign.
- **Slow drags are fine, fast swipes are coarse:** the same distance moves the value 0.4× when dragged slowly (under 80 px/s) and 1.5× when flicked (over 900 px/s), with a smooth transition (`dragGain`). On the ±12 pitch knob a slow 60 px drag is 2.5 semitones and a fast one is 7.
- **Tap** opens a small menu above the knob: − and + move one step (0.01 for speed, the pitch step for pitch) and can be tapped repeatedly, the field takes an exact value, and Reset returns to the default. Tapping the knob again closes it. A long press or right-click opens the same menu. When the keyboard comes up for the number field, the menu moves up above it.
- **Double-tap** returns to the default.
- On a computer the mouse wheel and arrow keys also work.
- **Speed knob:** ×1 in the middle, ×4 at the right end, and the left end at the current floor (×0.15, or ×0.05 with "Extra-Slow Speeds" on the Speed & Pitch page). The scale is not even: the log distance from ×1 is raised to the power `SPEED_CURVE` (0.6), which spreads out the common speeds near ×1 (×0.9 → 18% of the left half, ×0.5 → 55%, ×0.25 → 83%; right half ×1.25 → 34%, ×2 → 66%). Turning "Extra-Slow Speeds" off pulls a slower speed back to ×0.15. Song export stays at ×0.25 minimum (`EXPORT_TEMPO_MIN`); the Separate & Export sheet follows the playback floor.
- **Pitch knob:** ±12 semitones, or ±24 with the range option on the Speed & Pitch page.
- **Mini strip:** while the detail page is open the knob row shrinks to a 52 px strip (from 84 px on an ordinary phone) and shows `.mini` in place of the knobs: one pill each for speed and pitch, plus the Files button. A pill shows the value and is also the slider (tinted fill from the centre to the value, a 3 px position line, a centre tick). On small phones (`html.small-phone`) the row is this strip all the time; with the knobs at the side of the screen (`html.side-dock`) it is never used. The pills are a second view of the same `Knob` (`Knob.attach(el, render)`), so gestures, haptics and values are identical.

### Settings button

- **Tap:** the settings panel floats up above the knob row as two pieces of glass. The lower one is the sync and formant card: the Sync BPM switch with the target BPM, and the formant controls (keep timbre on / off, plus a formant shift of ±24 semitones). The upper one is the settings sheet, an inset grouped list:

  | Group | Rows |
  |---|---|
  | Playback & Metronome | Speed & Pitch (Speed Changes Pitch for a vinyl / nightcore effect, pitch step and range, Half / Double-Time Matching, Extra-Slow Speeds); Metronome (switch and volume) |
  | Sound Effects | Equalizer, Compressor, Normalize Volume, Balance |
  | Stem Separation | Models |
  | BPM Detection | Prefer BPM from File Tags, Double-Time Correction, Off-Beat Correction, Clear Analysis Cache |
  | Library | Change Folder (or reopen the last one), open single or multiple songs |
  | Display | Theme, Waveform (Flow or Scroll) |
  | Miscellaneous | Language, Keyboard Shortcuts (mouse devices only), Haptic Feedback, Diagnostic Log (app only), Open Source Licenses, the version line |

  Tapping a row with a chevron slides its sub-page in; ‹ Settings or a swipe from the left edge goes back.
- **With the knobs at the side** (folding phones) the panel slides in from the right: over the list column in two columns, above the player in one column. The wave on the left stays visible.
- **Drag up:** press the button and drag upward to pull the same panel out. It follows the finger; past halfway (55 px) it stays open on release, otherwise it springs back. Dragging down from the open state closes it the same way.
- **Dismiss:** tap the button again, tap anywhere outside the panel and the controls (that tap is swallowed, so it won't start a song underneath), or press Esc.
- The knobs stay usable while the panel is open, so pitch and formant can be adjusted together.
- The panel takes its position and width from the controls, so it lines up in every layout.
- Holding the formant slider (0.45 s) opens the same value menu the knobs use, without closing the panel. A typed value is not rounded to the slider's 0.5 grid.
- **Equalizer:** Simple (5 bands) or Detailed (10 bands, one per octave, 31 Hz – 16 kHz, Q 1.41, shelves at both ends). Each mode keeps its own gains (`settings.eq`, `settings.eqFull`, `settings.eqMode`); presets are interpolated onto the 10 bands (`expandEq`). The player keeps 10 filters in the chain and reconfigures type / frequency / Q when the mode changes. The export panel's own equalizer is 5 bands.
- **Sliders:** the thumb travels linearly from 5 px inside one end to 5 px inside the other (`--f`), and the fill's moving edge uses the same formula, so the two never come apart near the ends.

### Song list

- Only the rows within three screens above and below the viewport are rendered: rows are `content-visibility: hidden` by default and `updateNear` marks the nearby ones `.near`, computed from the scroll position because every row has the same height. Unrendered rows reserve the measured row height (`--row-h`), so the scroll height never changes. With 12,000 rows about 79 rows are rendered at any position and the list builds in 0.65 s. (The browser's own `content-visibility: auto` renders a row only when it is almost on screen, which leaves blank bands on a fast flick.)
- **Scroll-bar scrubbing:** while the list's scroll bar is visible, pressing and holding the right-hand edge (26 px) for 0.2 s grabs it (it thickens, with a medium haptic; a light one on release) and dragging moves the list in proportion. Moving before the hold completes scrolls normally; a plain tap on that strip goes to the row underneath. Touch only.
- Bringing the playing row into view (`scrollRowTo`) sets only the list's own scroll position and keeps the row clear of the floating controls and the top fade. `el.scrollIntoView()` would scroll every scrollable ancestor and nudge the whole page.
- Changing song touches only the two rows whose highlight changes.

### Haptics

`haptics.js`. Each kind is used only for what Apple's Human Interface Guidelines ("Playing haptics") define it for, and the same action always gives the same feel.

| Kind (HIG) | Meaning in the HIG | Where the player uses it |
|---|---|---|
| Selection | A control's value is changing | Each step while turning a knob or dragging a slider; target BPM −/+ (also while held); every 5% while scrubbing the waveform; picking one of several options (theme, waveform style, pitch step and range, EQ and compressor presets, sort key, language, formant scope, a model or stem in the separation sheets, solo / mute on a stem); loop length ÷2 / ×2; changing page inside the settings sheet; tap-tempo taps; crossing the drag threshold of the settings panel |
| Impact · light | Small, light objects collide | Buttons and switches: previous / next, pause, play mode, list, sync, tapping a song or folder, opening menus; letting go of the list's scroll bar or of a loop point |
| Impact · medium | Medium objects | Starting playback, long-press menus (song row, knob), "Set Downbeat Here", grabbing the list's scroll bar, a hold on a loop point taking effect, setting the out point, turning a loop on, starting an export |
| Impact · rigid | Hard, inflexible objects | A value hits its end stop (full intensity) or drops into its detent, i.e. the default in the middle such as pitch 0, speed ×1.00, formant 0, balance centre, EQ 0 dB (intensity 0.7) |
| Impact · soft | Soft, flexible objects | The settings panel floating up or settling back, the waveform loupe appearing |
| Notification · success | A task completed | Export finished, analysis cache cleared, a loop saved, a model installed, a separation finished |
| Notification · warning | Something needs attention | A loop action that can't be done (an out point before the in point, nothing to loop, a length that can't be halved or doubled) |
| Notification · error | An error occurred | A song can't be played; a model download, a separation or an export failed |

- **Value dragging** is decided in one place (`valueFeel`): end stop → rigid, landing on the detent → rigid (lighter), passing a step or sweeping across the detent without stopping → selection. `Knob`, `BarSlider` and the waveform scrubber all call it, so every knob and slider behaves the same. Step sizes: pitch 1 semitone, speed 0.05, formant 1 semitone, EQ 1 dB, beat offset 10 ms, other sliders about 1/24 of their range.
- **Not too dense:** a haptic within 30 ms of the previous one is dropped unless it is a stronger kind, so fast drags don't buzz and one gesture never fires two of the same.
- **Optional:** Settings → Miscellaneous → Haptic Feedback turns all of it off.
- **Inside the app** the native plugin plays the real system feedback. iOS: `UISelectionFeedbackGenerator`, `UIImpactFeedbackGenerator` (all five styles, with intensity) and `UINotificationFeedbackGenerator`, re-prepared after each use. Android: the system's `HapticFeedbackConstants` on the WebView, which follow the system touch-feedback setting.
- Android Chrome uses `navigator.vibrate`: durations only (6 to 26 ms, short groups for notifications), no shapes.
- iPhone and iPad Safari have no vibrate API, so it clicks a hidden system switch (`<input type="checkbox" switch>`), which makes the system tick once on iOS 17.4 to 26.4; the [README of ios-haptics 0.1.5](https://unpkg.com/ios-haptics@0.1.5/README.md) reports that iOS 26.5 and later no longer tick for a switch clicked from code. Not verified on a device.
- Computers do nothing.

## Detail page and loops

Tapping the now-playing bar (or `D`) opens the detail page: on a phone the song list and the wave give way to it; on the wide layout only the wave does. Tapping the bar again, `Esc`, or opening the full list closes it, and the list lands on the playing song. Opening drops the parts in one after another from under the header (`dt-drop`, staggered 30 ms); closing shrinks the page back toward the header for 190 ms (`dt-out`) before the list comes back up (`dt-back`).

- **Waveform** (`detail.js`, `DetailWave`): playhead fixed in the centre, about 6 s across a phone, pinch to zoom (6–480 px/s). Drag = scrub (the song keeps playing, seek on release), tap = jump there. The ruler shows beats when the song has a grid (bar lines longer), seconds otherwise. Position comes from the metronome's audio-clock extrapolation (`heardPos`), so it scrolls smoothly between the ~20 progress reports per second.
  - Each drawn column covers a fixed, whole number of bins (column `k` is always bins `k·m … (k+1)·m`), so scrolling only translates the shape. Only the visible span is drawn, whatever the song length.
  - The scroll offset is rounded once per frame to device pixels and every tick, flag and the waveform are placed from it, so neighbouring ticks keep a constant spacing.
  - The waveform is `clamp(92px, 17dvh, 160px)` tall; the rest goes to the loop list, which runs under the floating controls and fades out.
- **Fine peaks** (`track.detail`): about 50 bins/s, a multiple of 1024 (`detailBins`, at most 524288 = just under 3 hours at full resolution; longer songs get wider bins). Decoded songs: one extra `computePeaks` pass at load. Paged / native songs: `pagedPeaks` reads the file once at the fine resolution and derives the 1024-bin scrubber peaks from it (`PeakStream.coarse`).
- **Loop buttons:** **A** sets the in point at the current position, **B** sets the out point and starts looping at once (jumps back to A). With "Snap to Beat" on and a beat grid, points land on the nearest beat. **Loop** toggles; with no points set and a grid it loops one bar from the current beat. **÷2 / ×2** keep A and scale the length. **Clear** removes both points. **Save** stores A–B in the song's loop list; tapping a saved loop activates it (jumping to its in point when the playhead is outside the loop), tapping it again turns it off. Seeking past the out point turns the loop off; changing song clears A/B but keeps the saved list.
- **Adjusting A / B:** tap sets the point at the current position. Holding the A or B button for 0.4 s pauses the song, parks the waveform on that point (`DetailWave.peek`) and lets a sideways drag move it, finger distance = waveform distance. On the waveform itself, press and hold a flag (0.4 s, within 24 px of its line) and drag: the flag follows the finger while the waveform stays put. From the moment the finger lands near a flag the waveform stops scrolling and the flag grows over the hold (`DetailWave.grow`); releasing or moving early undoes both. A touch that starts on the A / B badge in the ruler strip starts the drag at once, without the hold; on the line below the ruler the hold is required, so the waveform can still be scrubbed from there. With "Snap to Beat" the point moves beat by beat. On release the flag shrinks back over 220 ms and playback resumes (if it was playing) from A, or from 2 s before B when B was adjusted. Haptics: medium when the hold takes effect, selection per beat / 0.05 s, rigid at a limit, light on release.
- **Loop length under a speed change:** when the effective tempo (knob × BPM sync) is not 1 and the length is shown in seconds, the Loop button and the list show the real playing time with the song-time length in parentheses, e.g. `15.9 s (3.97 s)`. Beat-aligned loops still show beats. A/B within ~3 ms of a whole beat count as beat-aligned (they are stored rounded to 1 ms).
- **Seamless looping** is done in the audio worklet (`{type:"loop", a, b}`, `player.setLoop`): when the feed head reaches B it continues feeding from A without resetting the engine, with a 256-sample crossfade into the audio before A at the seam. The heard position is computed on the unwrapped feed count and each wrap is subtracted once it has been heard (`_wraps`). The metronome knows the region (`metro.setLoop`) so clicks are scheduled across the wrap. An out point beyond the part of a long song that is loaded so far is kept as given, ignored until that audio arrives, and clamped on `extend`.
- **Deciding whether to jump to A** (`useLoop`, `toggleLoop`, `setLoopB`) uses `rawPos()`, the unfolded position, taken before the loop changes. `heardPos()` folds positions past the out point back into A–B for display, so it can't tell whether the playhead is really inside the new loop.
- **Loop guard** (`loopGuard`): while a loop is on and the song is playing, a reported position more than 0.3 s past the out point pulls playback back to the in point.
- **Saved loops** live in `localStorage["prostretch-loops"]` keyed by the file's cache key, and travel in the folder file with the other per-song edits (`loops` in `SongPrefs.record()`, `library/song-prefs.js`).
- Not done: loop shortcuts on the keyboard.

## Lock screen and system controls

Media Session sets the cover and title, the position (`setPositionState`: duration, position, tempo as the playback rate; re-sent on seeks, tempo changes and every 15 s while playing), and handles play/pause, previous/next and seeking.

- **Cover:** downscaled to 512 px wide, as a JPEG `data:` URL (the system can't fetch the page's `blob:` URLs). The full embedded image can be several MB of text and stalls the UI for hundreds of milliseconds when handed to the system.
- **Silent element:** while music plays, a silent `<audio>` element plays alongside it. Systems only offer lock-screen / notification buttons for a playing media element, and it also makes background suspension less likely. WebKit reads the lock-screen elapsed time from this element, so it must span the song: it is generated in the page, at least 10 minutes long (2.4 MB: 4 kHz, 8-bit mono; Chrome refuses audio below 3 kHz, and without a playing element the page has no media session, so the media keys go to another tab) and regenerated at the song's length when the song is longer, and it follows the position and rate. When it stands still while the song sounds, `keepSilent` starts it again, once a second in the foreground and on the next tap; outside iOS, when another app took the audio focus, only on the next tap or key.
- **Cost of telling the system:** updating the silent element's rate and position and the Media Session blocks the main thread for 0.8 to 1.6 s on an iPhone. So updates are queued and merged (`queueMediaSync`, `MediaControls.queue`): a tempo change is sent 0.5 s after the knob stops, on every platform; inside the app, pauses and seeks are also sent 0.3 s after the last change. Two things are never delayed: the update that starts playback (it must happen inside the tap, together with the audio output), and play / pause and seeks in a browser. The silent element does not use pitch-preserving rate changes, and `play()` / `playbackState` are skipped when nothing changed. Each sub-step is timed (`sil.rate`, `sil.seek`, `sil.play`, `sil.src`, `ms.state`, `ms.position`, `session`) and shown on the debug panel's `slow` line.
- While the element hasn't loaded, a seek waiting for it is remembered (`pendingSeek`) and applied by a single `loadedmetadata` handler.
- The native lock screen on Android is a separate `MediaSession` in `ProStretchMediaService.java`; buttons pressed there come back as the `prostretchmedia` window event.

## BPM sync

`core.js` `lockRatio`: the multiplier is `target BPM / song BPM`. On top of that, the speed knob multiplies it again.

| Original | Target 128 | Notes |
|---|---|---|
| 90 | ×1.42 | Used as is |
| 150 | ×0.85 | Used as is |
| 64 | ×1 | Counted as 128. Without alignment it would be ×2 |
| 75 | ×0.85 | Counted as 150 |

**Alignment rule:** the multiplier is used as is when it falls within 2/3 to 3/2. Outside that range, the app picks whichever of BPM×½, BPM and BPM×2 gives the multiplier closest to 1. Alignment can be turned off in the settings, in which case the multiplier is always used as is. The tempo is capped to the engine's range of ×0.05 to ×4.

**Timing of the BPM check:**
- When sync is on, the app needs a song's BPM before playing it. If the song hasn't been analysed yet, it measures it first using the data it just decoded (about 1 s on a computer), then starts. This avoids the speed jumping halfway through.
- The next song is decoded when about 30 s of the current one are left (in real playing time, after speed changes), and analysed then if the background queue hasn't reached it yet. Seeking back to more than 60 s before the end drops it again. So the change at the end of a song has almost no gap, and the decoded next song is not held in memory for the whole of the current one.
- A song whose BPM can't be detected plays at its original speed. The BPM badge shows "— BPM" and the status line at the top right of the wave says so.

## Analysis

**What it measures:**
- BPM and the beat grid: `analysis/beat-detect.js`
- Loudness: `analysis/loudness.js`

**How it runs:**
- Each file is decoded at 22050 Hz and analysed in a Worker.
- Workers: 2 on computers with at least 6 cores, 1 on phones, tablets and smaller computers.
- Decoding happens one file at a time, to save memory.
- Long files that can be paged (see Paged decoding) are analysed on their first 10 minutes; files over 150 MB that can't be paged (multi-hour mixes in other formats) are skipped. In the app, songs read through the system decoder (every song on iOS, long files on Android) are analysed on their first 10 minutes when they are longer than 15 minutes.
- Switching folders mid-analysis: the songs of the previous batch that were still being read or analysed finish and go into the cache, but the UI isn't notified about them, because track ids are list positions and collide with the new batch. Pending analyses are keyed by the track object for the same reason. The queue continues with the new batch whether or not the batch changed.
- Cost per song on a desktop (4–5 minute MP3): about 0.3 s decoding plus 0.6 s in the Worker. Half of the Worker time is the onset envelope (one FFT every 12 ms).

**Accuracy and speed:** on 28 real songs, 22050 Hz and 48 kHz gave the same BPM on 26, 85 vs 170 on 1 (with alignment on, both play at the same speed), and a 0.3% difference on 1. Loudness differed by at most 0.3 dB. On an M5 it takes about 0.5 s per song; a phone is several times slower.

**Detection options** (Settings → BPM Detection, both on by default). Changing either one invalidates every analysis, so the app asks first and then re-analyses.
- **Off-Beat Correction** checks whether the beat grid is half a beat off (syncopated songs) and shifts it.
- **Double-Time Correction** looks at songs measured below 110 BPM (drum & bass detected at half speed, for example): a small learned model (`analysis/tempo-octave.js`) decides whether the real tempo is twice that, and doubles only when it is confident.

**Cache:** results go in IndexedDB (`prostretch`), keyed by path + size + modified time. Opening the same folder again doesn't re-analyse anything. Tags and covers have their own cache version (`META_VERSION`): when the reading rules change, only tags are re-read and BPM is not re-measured.

**Per-song changes survive re-analysis.** They are stored in localStorage, separately from the analysis cache, under the same key (path + size + modified time). Clearing the cache, changing the correction options, or a new version that bumps `CACHE_VERSION` re-analyses songs but does not touch them:
- `prostretch-bpm-fix`: a BPM you typed or tapped.
- `prostretch-beat-offsets`: the metronome offset (ms), which beat is the downbeat (with the grid BPM it was chosen on, so it stays on the same beat when sync switches between half-, normal- and double-time alignment), beats per bar, and the off-beat switch (`half`: shift the detected grid by half a beat, or undo the Off-Beat Correction's shift; absent = follow detection).
- `prostretch-grid-pins`: the offset, the downbeat and the off-beat switch are relative to the detected grid (where beat 0 is, and the beat map). If a new detector moves that grid by even a little, your alignment would drift. So when you set any of them, the grid you set it against is saved here ("pinned"), and that song keeps using it however many times it is re-analysed. The Reset button clears your offset, downbeat, meter and off-beat setting and releases the pin, so the song follows detection again. A manual BPM and the meter are absolute values and don't need a pin.

Don't change `cacheKey` without migrating these three stores. A new key would leave every user's changes behind.

**Per-song beat settings live in the song's menu.** Long-press a song and choose Adjust Beat for the meter, downbeat, off-beat switch, offset and Reset. Any song can be edited, not only the one playing; Set Downbeat Here needs that song to be playing. The metronome page in Settings has only the global switch and volume.

**Library file in the folder (app only).** In the native app, the folder you pick also gets a hidden `.prostretch.json` (`folder-db.js`). It holds each song's analysis result and your per-song settings (manual BPM, metronome offset, downbeat, meter, off-beat, pinned grid, saved loops), so they travel with the folder. Move the folder, rename it, copy it to another phone, or reinstall the app, then pick the folder again: nothing is re-analysed and your adjustments come back.
- **How songs are matched:** by path inside the folder (without the folder's own name) plus file size. Modification time is ignored, because copies often change it. A song moved to another subfolder is found again by file name plus size, but only when exactly one file matches.
- **App storage stays primary.** IndexedDB and localStorage are what the app reads first, because they're fast and work offline. When a folder is opened, songs missing from app storage are filled in from the file, and anything the file lacks or has out of date is written back. Per-song settings carry their last-edit time, and the newer copy wins. A reset is stored as an empty record with a time, so an older copy from another device doesn't bring the old value back.
- **When it's written:** about 10 s after analysis results arrive, 1.5 s after you change a setting, and right away when the app goes to the background or you switch folders.
- **When it isn't written:** if the file exists but can't be read (for example, a cloud file that isn't downloaded yet), the app doesn't write it that session, so it can't overwrite what another device saved. If it is readable but corrupt, it's rebuilt. Each folder open gets a token, and a write left over from a folder you've switched away from is refused by the native side.
- **Android permissions:** writing needs write access, which the folder picker requests. A folder granted read access only fails with `DENIED`, and the app shows a one-line hint: picking the folder again grants write access.
- **Last folder missing:** on launch the native side checks whether the remembered folder still exists (`lastFolderName` → `{ name, exists, remembered }`; `reopenFolder` fails with `GONE`). If it doesn't, the empty screen says the last folder can't be found, may have been moved, renamed or deleted, and should be picked again at its new location. The data stored in the folder is then used automatically. iOS bookmarks follow a rename or a move on the same volume, so those cases just reopen. Android folder links are path-based, so a moved folder counts as missing.
- Unit tests in `test/player/player.test.mjs` cover matching, moved files, duplicates, read and write failures, corrupt files and folder switching.

**Reading the folder again, and new songs.** When you come back to the app (or to the browser window), the folder in the list is read again and the list takes in what changed. This works where the folder can be read without asking you: in the native app, and in browsers with the system folder picker (Chrome and Edge on computers). Elsewhere, choose the folder again.
- **What stays:** songs that are still there keep their place in memory, so playback, the queue, the search, the folder you're viewing and the scroll position carry on. In shuffle, added songs land at random places among what is still to come. The song playing stays in the list even if its file is gone, until a later reading.
- **When nothing is removed:** if the folder can't be read, has no songs at all (a drive that isn't connected), or could only be read in part, no song leaves the list.
- **New songs** (`new-songs.js`): a song that turned up since the folder was last opened gets a dot before its title, and so does the folder it is in. The dot goes away once the song has played. The first time a folder is opened, nothing is marked. What has been seen is stored per folder name in IndexedDB; clearing the analysis cache doesn't touch it.

**Tags:** `tags.js` reads only the file header: MP3 ID3v2 (2.2 / 2.3 / 2.4), FLAC (Vorbis comments + PICTURE), M4A (`ilst`). If a song has no embedded cover, it gets the default cover. If it has no title, the app guesses from the file name ("artist - title"), removing a trailing video ID in square brackets and double extensions (`xxx.mp3 [id].mp3`). A title tag that ends in a file extension (`.mp3`, `.m4a`, `.flac` …) has it removed. A BPM tag is read too, and is used in place of the measured BPM while "Prefer BPM from File Tags" is on.

## Metronome

Clicks are scheduled on the AudioContext clock from the position the worklet reports, which is the position you *hear*.

- **Speed changes:** after a speed change, the audio already rendered and buffered (a few hundred ms) still plays at the old speed. The render worker reports where in its output the new rate starts. The worklet converts each buffered stretch back to song time at the rate it was rendered with (`_rates`), and sends the heard rate plus the upcoming changes with every progress message. Converting the whole buffer at the new rate would make the reported position jump back by up to 50 ms on every knob move, and the metronome would treat each jump as a seek.
- **Seeks:** each seek or load is numbered, and progress sent before it is dropped. The render worker tags its output with a generation number, and the worklet ignores output from before a reset; otherwise a batch sent just before a seek but arriving after it would leave the playhead about one feed chunk (~85 ms) early. The metronome is also given the seek target, so it doesn't click for a beat just before the target, whose audio was never played.
- **Scheduled clicks** are kept and cancelled when they become wrong: on seek, song change, pause, an offset or grid change, or a timeline shift of more than 2 ms. Cancelled clicks are rescheduled at once. Nothing is scheduled past the end of the song.
- **Songs whose tempo drifts** have a beat map (every beat's time), and the metronome follows it.
- The clicks bypass the equalizer and the spectrum but go through the final limiter, so a click on top of a loud drum can't clip.

An end-to-end harness (real worklet, render worker and metronome in simulated time, click-track source) measures click error against the actual output. Steady speed, knob drags, speed jumps, seeks, and pause/resume all stay within 3 ms, with no doubled or missed beats. A 12-semitone pitch jump costs one beat about 15 ms, because the engine's latency itself changes. Twenty random seeks with slower thread messaging also stay within 3 ms.

## Playback chain

The engine is shared with the rest of the project: `audio/stretch-worklet.js` (audio thread) + `audio/render-worker.js` (phase vocoder in a Worker, preferring the wasm build). Speed, pitch and formant changes don't cut the sound. Signal path:

1. worklet: loudness levelling → compressor → look-ahead limiter
2. equalizer (pre-attenuation + filters)
3. left / right balance
4. fade in / out
5. spectrum (AnalyserNode)
6. output limiter, a second look-ahead limiter (the metronome's clicks join here, so a click on a loud drum can't clip)
7. mute switch (for testing; the spectrum still moves)
8. speakers

Loudness levelling only turns down, never up. The target is −13 LUFS, with at most 12 dB of reduction. It is applied before the limiter, so the limiter only handles occasional peaks. Both limiters are look-ahead limiters: they turn the level down and never clip the waveform.

**Export** doesn't use this graph. It streams the audio through `StemStream` in `stems/stem-stream.js`: engine → compressor (when it is on) → look-ahead limiter → equalizer → output limiter. The output limiter exists only when the equalizer is on with at least one band away from 0 dB, since only then can the level rise after the first limiter. There is no loudness levelling and no balance in export. The file is written as 24-bit WAV block by block (`audio/wav.js`) and handed over the way the platform saves files (`platform/save.js`: the share sheet or save picker in the app, a download in a browser).

**Pitch glide.** Changing the pitch while playing doesn't jump. `audio/render-worker.js` keeps the pitch the engine is using (`pitchNow`) apart from the requested one and moves it toward the target once per vocoder frame (exponential, time constant 45 ms of output audio, so ~0.13 s to arrive); a seek or track change starts at the target directly. Inside the engine (JS and C alike) the resampler step ramps linearly across each block instead of switching at the block edge; a freshly built engine does not ramp. On a 440 Hz sine through the worklet + worker chain, a 1-semitone step changes by at most 4.5 cents between neighbouring periods.

**Speed range.** ×0.05 to ×4 (`TEMPO_MIN` / `TEMPO_MAX` in `core.js`). The engine stretches up to 128× (`MAX_STRETCH` in `engine/pro-vocoder.js` and `engine/wasm/vocoder.h`), and above 7× the analysis hop is the largest power of two that keeps the synthesis hop at 256 samples or less (32 just above 7×, down to 2 above 64×; `SMOOTH_STRETCH`, `SMOOTH_HOP`), so neighbouring frames overlap enough that a stretched drum hit doesn't sound once per frame; this costs 2–4 times as many frames at those speeds and changes nothing at 7× and below. ×0.05 gives the right length (40.00 s from 2 s) at the same level as ×0.25, also with ±12 / +24 semitones, JS and wasm alike. The silent `<audio>` element behind the lock-screen progress can't play slower than ×0.25, so below that its rate stays at ×0.25 and its position is corrected by seeking whenever it is more than 0.75 s off. Song export has a ×0.25 minimum (Separate & Export follows the playback floor).

**Buffering.** The render thread renders ahead to a "water level" of 180 ms (120 ms while a parameter is changing, 350 ms for 6 s after any underrun, and 350 ms while the page is hidden and for 2 s after it becomes visible, `Player.setCushion`). In WebKit, messages between the render worker and the audio worklet are relayed through the main thread, so a busy main thread (turning a knob, opening a panel, analysing a folder, changing track) delays them; the margin covers that. The worklet acknowledges what it has played every 4 render quanta (about 11 ms), so the render thread always knows how much buffer is left. After a restart (load, seek) it waits for 80 ms of rendered audio before it starts, and the silence before that is not counted as an underrun. A foreground resume doesn't re-sync the silent element and the native session when everything is already running.

**Memory and sample rate:**
- The playing song is handed to the worklet as 16-bit samples, scaled to the song's own peak, so overs above 0 dBFS are kept. That halves its memory. The quantisation error is more than 90 dB below the signal. The worklet turns each chunk back into floats before the engine sees it.
- Packing runs in slices of about a million samples, so the page doesn't stall when a song starts. It takes about 0.1 s for a 7-minute song on a Mac.
- If the output device runs above 48 kHz (88.2 / 96 / 192 kHz interfaces), playback, preview and export run at 48 kHz, and the browser converts at the output. `?rate=96000` forces 96 kHz for testing.

## Memory, decoding and recovery

**Whole-song decoding** (browsers, and Android for ordinary files). A song is decoded whole, packed to 16-bit and handed to the audio thread: about 11.5 MB per minute at 48 kHz stereo. The previous song is dropped when the next one loads; nothing accumulates across songs.
- `Player.decode` returns the decoder's own arrays, without a copy.
- Decoded audio that is no longer referenced stays allocated until garbage collection, which WebKit runs late. `releaseBuffers` (in `core.js`) frees it at once by transferring the buffers into a message channel that is closed immediately. `playTrack` calls it as soon as the song is packed, and for prefetched songs that end up unused.
- The audio thread posts an old song's buffers back (`{type:"free"}`) and the main thread releases them.
- On a manual track change the old song is unloaded (`Player.unload`, after the pause fade) before the new one is decoded, so the two are not in memory together. A prefetched (gapless) change holds both for a moment.
- Measured on the WebContent process in the iOS simulator with 7.5 to 8.4 minute songs: 206 MB steady while playing, 476 MB peak loading the first song, 529 MB peak at a manual "next", 93 MB idle with 61 songs listed. The remaining peak is the decoder itself.

**Surround files** (3, 4, 5, 5.1 and 7.1 channels) are folded down to stereo wherever a song is decoded: playback, analysis, export and separation in the page (`downmixGains` in `core.js`), and the native decoders of both apps. The fold-down is ITU-R BS.775 (L′ = L + 0.7071·C + 0.7071·Ls, the LFE left out), each side divided by the sum of its coefficients, so a folded song never peaks above its loudest channel and a song read in pages folds exactly as one decoded whole. The page and Android take the channels in the WAVE order; iOS finds them by their Core Audio labels, since the order there depends on the format (5.1 AAC comes as C L R Ls Rs LFE). Surround AIFF in the page and channel counts with no agreed layout use the first two channels.

**Paged decoding in the browser** (`chunked.js`, `chunk-formats.js`). Long files are decoded on demand instead of whole: MP3, WAV / AIFF, FLAC, m4a (AAC-LC) and OGG (Vorbis / Opus), each cut by its own reader. Vorbis is not paged in Safari, whose decoder drops a varying number of samples at the start of a stream. MP3 over 40 MB is paged; MP3 over 24 MB starts with its opening decoded first.

**Native paged decoding on iOS.** Inside the iOS app songs are not decoded whole. The plugin opens the file with the system decoder (`AVAudioFile`) and decodes only the page the audio thread asks for (one page is 2^19 samples, about 11 s, 4 MB). See `native-pcm.js` and `ProStretchPcm` in `ProStretchFolderPlugin.swift`.
- Memory doesn't depend on the song's length: the audio thread keeps about five pages, the main thread two. On the same songs as above: 137 to 150 MB steady, 188 MB peak loading the first song, 201 MB at a manual "next"; the app (native) process 23 MB, peak 47 MB.
- All formats the system decodes: MP3, AAC / m4a, FLAC, ALAC, WAV. Seeking is sample-exact (random reads compared with a sequential decode of the whole file: difference 0 on MP3 44.1 kHz, m4a, FLAC and WAV).
- Resampling to the device rate is done natively with the same windowed sinc as `chunked.js` (32 taps, 512 phases, Blackman). Each output sample depends only on nearby input samples, so pages join without a seam.
- Speed on the Mac: 466× to 1,100× real time for compressed formats, 13 to 30 ms for the first page.
- Transport: the plugin writes each page as planar float32 to a temp file and the page reads it by URL, so nothing goes through the bridge as base64. The last twelve temp files are kept; the folder is emptied before the first page of each launch is written.
- Playback starts once the first page is decoded; there is no whole-song wait and no prefetch of the next song.
- Waveform peaks are computed natively (`pcmPeaks`), in pieces of at most 262 144 frames.
- **BPM analysis uses the same decoder** (`nativeAnalysisData` in `library.js`): the song is read natively at 22.05 kHz in 60-second pieces on a low-priority queue, so it doesn't delay the pages playback is waiting for. On 25 songs (MP3, WAV, FLAC) BPM, beats per bar and the downbeat were identical to a reference resampler; loudness differed by at most 0.1 LU. Playing while a 61-song folder is analysed for the first time gives no underruns, and memory stays between about 170 and 410 MB; the analysis data (10 MB per minute of song) is released as soon as each song is done.
- Fallbacks: if the system can't open a file, the whole-song or `chunked.js` path is used. `?pcm=0` disables native paging for comparison. Export reads a song the same way: paged in the app, chunked in the browser for formats that can be cut into frames, whole only when neither works.

**Native paged decoding on Android (long files only).** `app/android/…/ProStretchPcm.java` does the same job with `MediaExtractor` + `MediaCodec`; the samples are produced inside `shouldInterceptRequest` when the page fetches `https://localhost/_prostretch_pcm/?id=…` (no temp file, no bridge base64). It is used only when `isLong(file)` in `native-pcm.js` is true (lossy > 24 MB, FLAC / WAV / AIFF > 120 MB; `?pcm=1` forces it for every file, `?pcm=0` turns it off). The WebView's own `decodeAudioData` decodes a 6-minute MP3 in about 1.5 s, while the system codec manages 15–60× real time (0.2–0.7 s per 11-second page), so ordinary songs start and analyse faster whole. Long files are the opposite: a 62-minute, 150 MB MP3 decoded whole takes the WebView renderer to 1.5 GB and the system kills the app; paged it starts in about 2 s, seeks in about 1.7 s and the renderer stays near 200 MB. (`chunked.js` can't be used there: its calibration fails in the Android WebView.)
- MP3 seeking: `MediaExtractor.seekTo` on MP3 is an estimate (up to ±2800 samples off). `ProStretchPcm.Mp3Index` scans the frame headers once and each seek opens the extractor on `(fd, offset of frame k − 12, length)`, so positions are exact (random seek vs sequential read: max difference 0). m4a and FLAC seek exactly through the extractor's timestamps.
- Three decoders per open song: `play`, `side` (analysis reads, `bg=1`) and `wave` (waveform peaks). The two background ones wait while a playback read is running (`ProStretchPcm.playing`), and peaks run on their own low-priority thread so they never sit in front of opening the next song. Closing a song sets a flag that stops an in-flight decode.
- Self-test (debug builds only): `adb shell am start -n studio.stretch.prostretch/.MainActivity --es pcmtest <file inside the app's files dir>`, results under logcat tag `ProStretchPcmTest`.
- Measured in the emulator only (Android 16, arm64); decode speed on a real phone is not verified.

**Recovery when the page is killed.** iOS can kill the web process in the background. Capacitor then reloads the page: the song list comes back but the playing song would be lost.
- The current song and position are saved (`prostretch-session`) every 15 s while playing and on pause, seek and track change.
- If the page reloads within 45 s of the last save and it was playing, playback resumes from that position (in the simulator, after killing the WebContent process, it resumes at the right place after about 10 s).
- If more time has passed, pressing play resumes that song at that position.
- The record lives in `sessionStorage`, so it survives the reload after a web-process kill but a fresh launch of the app starts clean.

**Interruptions** (a call, an alarm, another app playing a video):
- The Media Session `play` handler calls `MediaControls.resume`, which resumes the audio context, the silent element and the player, so the lock-screen play button works after an interruption. The same runs when the app returns to the foreground.
- In the iOS app the app process's own audio session (used only for the plugin's silent keep-alive; set in `AppDelegate.swift`) is `.playback` with `.mixWithOthers`, so it and WebKit's session don't interrupt each other.
- When a call or alarm ends with "should resume", the plugin restarts the keep-alive and tells the page (`prostretchaudio` window event, `kind: "resume"`).
- The keep-alive can stop without anything being heard: an interruption that ends without "should resume", or a sound card closed by the page. Whether it is running when the user leaves the app during a song is written to the diagnostic log; it is not restarted at that moment, since starting it can make the page's sound drop out. It is rebuilt when the system restarts its audio service.
- While the app is visible and should be playing, the page checks once a second and resumes an AudioContext that is not running.
- **Plays only in the foreground:** WebKit plays sound in a GPU process of its own. When the system restarts that process, the new one starts with an ambient session, which iOS silences on leaving the app, while the page still believes in `navigator.audioSession.type = "playback"` and assigning it again is ignored ([WebKit bug 323104](https://bugs.webkit.org/show_bug.cgi?id=323104)). The only sign is that the silent element is emptied and loads again; `Player.renewSession` then goes through `"auto"` to send the session again. It also runs when a new sound card is opened after an outage, and on return when the sound card had stopped within 4 s of leaving. To check it: kill the simulator's `com.apple.WebKit.GPU` process while a song plays and look for `AudioSession::setCategory` in the new process's log.
- WebKit calls the Media Session `pause` handler for interruptions too, not only for keys; `_pauseKey` tells them apart, so an interrupted song still counts as playing.
- Unplugging headphones sends `kind: "pause"`, so music does not continue on the speaker.
- The player does not try to resume on its own while it is in the background and has not been told the interruption ended; that would cut off the other app's sound.
- After pause, the app's silent keep-alive engine keeps running for 1 minute (App Store guideline 2.5.4 allows background audio only for audible content). Within that minute the app is not suspended and lock-screen play / next respond at once; after a longer pause the system may suspend the app.

Apart from that check, none of the interruption handling can be exercised in the simulator; it needs a real iPhone.

## Stem separation

Long-press a song → **Separate & Export…** splits it into the stems the selected model produces (e.g. drums / bass / other / vocals). Models are installed from **Settings → Models**. Everything runs on the device.

Files (in `stems/`):
- `separate-core.js` — STFT / iSTFT and the chunked overlap-add driver (half-overlapping chunks, triangular window, results emitted block by block so a whole song's stems never sit in memory as floats). No third-party dependency (the FFT is the project's own `engine/fft.js`); tested in `test/player/separate.test.mjs`.
- `separate-worker.js` — module worker: loads ONNX Runtime Web (`vendor/ort/`, MIT, v1.30.0), uses the WebGPU execution provider when an adapter exists and falls back to WASM, posts 16-bit blocks back. When a WebGPU run throws (some large models exceed the shader's storage-buffer limit), it rebuilds the session on WASM and repeats that chunk.
- `stems.js` — model sources (catalog JSON), installed models, separated songs; all in IndexedDB `prostretch-stems` (`models`, `info`, `pcm`, and `parts` for models over 48 MB, since one record is limited to about 133 MB in Chromium). `decodeAt()` decodes a file straight to the model's sample rate.
- `stem-sheet.js` — the Separate & Export sheet (`StemPanel`); `stem-mix.js` — the separated stems as processed audio, fetched section by section for preview and export (`StemMix`); `stem-stream.js` / `stem-stream-worker.js` — one stem through the engine and the export chain, in a Worker; `stem-play.js` — the four-channel source for vocal-only formant; `mini-game.js` — the small game shown while a separation runs.
- `stems-ui.js` — the row-menu entry and the Models page. `DEFAULT_SOURCES` (online model sources built into the app) is empty: the apps ship their model inside the package instead (SCNet-Tran from `models/`, named by `<meta name="app-models">` and installed at first start by `installBundled()`), and a build of your own can list an online source there (see [models/README.md](../models/README.md)).

**Model sources.** A source is the URL of a JSON file (`format: "prostretch-models"`, see the header of `stems.js` for every field). Only https, plus http://localhost for development and same-origin addresses, which is how the apps read the model in their package (`?modelsrc=<url>` adds one for the session). A model file is verified before it is stored: by size, and by SHA-256 when the catalog gives one. The host must send CORS headers (GitHub Pages, raw.githubusercontent.com and Hugging Face `resolve` URLs do; GitHub release asset downloads do not). Models can also be imported from files (JSON + `.onnx`).

**Model format.** The model file is only the network between the spectrogram in and the spectrograms out: STFT / iSTFT stay outside (operators differ between runtimes) and the small FFT inside SCNet's dual-path blocks is replaced by matrix products at export. Chunk length is fixed at export (3 s = 132300 samples keeps peak memory near 0.5 GB; 11 s needs 1.5 GB).

**Codec layouts.** `SpecCodec` (JS), `ProStretchSpecCodec` (Swift) and `ProStretchStems.Codec` (Java) implement one parametrised STFT / iSTFT with three layouts — `scnet`, `center` (RoFormer: hann, not normalised, T = chunk/hop + 1) and `demucs` (HTDemucs: hann, normalised, extra reflect padding, first / last two frames and the top bin dropped). A model may have a second, time-domain branch (`wave` in, `wave_out` out; HTDemucs) and a catalog entry may ask for a `residual` stem (mix minus the model's sources; vocals-only models). Catalog: `"family": "spec"` with `layout`, optional `window`, `normalized`, `wave`, `residual`. All three implementations are checked against PyTorch on real audio (`tools/separate/codec-check.mjs`, `swift-check/main.swift`; the Java one end to end in the emulator). `tools/separate/export_spec.py` exports HTDemucs, BS-RoFormer and Mel-Band RoFormer in this format; none of them is bundled or listed in a source.

**Song start and silence.** Separation starts half a chunk before the song (zeros in front; that block is not emitted), so the first half chunk is covered by two chunks like the rest of the song. Every finished block passes through `silenceGate`: per 256 samples, peak of the original below −78 dBFS → stems are zero, above −66 dBFS → untouched, linear in dB between, interpolated between cells. Digital silence in gives exact zeros out. JS (`separate-core.js`), Swift (`ProStretchStemsCore.swift`) and Java (`ProStretchStems.java`) implement the same gate and give identical values on a test signal.

**Headroom.** The stems of a loud song can exceed full scale on their own (they only sum to the song). Stems are stored divided by `STEM_HEADROOM` (2, i.e. 6 dB) and `info.scale` records the factor; every reader multiplies it back (`stemUnit` in `stems.js`, `stem-play.js`, the waveform in `stem-sheet.js`). The native cores take `headroom` from `stemsRun` and report the factor they used as `scale`. A soloed stem that peaks above full scale clips at the sound card during preview. In export only adjusted stems pass a limiter (each on its own, in `stem-stream.js`); the 24-bit writer clamps whatever still exceeds full scale, including a sum of several stems.

**Speed** (Apple M5, 30 s clip; ×N = N times faster than real time, one chunk, no overlap; the app halves these because chunks overlap by half):

| model | params | PyTorch CPU | PyTorch GPU (MPS) | ONNX native 1 thread | ORT-Web WASM (Chromium / Safari) | ORT-Web WebGPU (Chromium) |
|---|---|---|---|---|---|---|
| SCNet | 10.6 M | ×4.3 | ×32 | ×11 | ×1.4 / ×1.45 | ×3.7 |
| SCNet-Tran | 10.4 M | ×3.1 | ×16 | ×5.8 | ×1.1 | ×10.2 |
| SCNet-large | 42.2 M | ×1.3 | ×8.4 | ×2.7 (4 GB RAM at 11 s chunks) | not run | not run |
| BS-RoFormer 4-stem | 131.7 M | ×1.6 | ×2.7 | — | — | — |
| Mel-Band RoFormer, vocals / rest (Kimberley Jensen) | 228.2 M | ×2.2 | ×3.4 | — | — | — |

End to end in the browser (decode, session start, half-overlap, storage): SCNet-Tran on WebGPU separates 30 s of audio in 7.5 s, SCNet in 16.5 s. The iOS simulator has no WebGPU adapter, so a model without a Core ML copy runs on WASM there (about real time); the bundled SCNet-Tran runs through Core ML. The RoFormers run far slower than real time on WASM: usable on a desktop for a single song; not measured on a phone.

**Where the models come from.** SCNet comes from its authors' repository [starrytong/SCNet](https://github.com/starrytong/SCNet) (MIT; W. Tong et al., ICASSP 2024), and the SCNet and SCNet-large checkpoints measured above are the authors' own, as re-hosted in the releases v.1.0.6 and v1.0.9 of [ZFTurbo/Music-Source-Separation-Training](https://github.com/ZFTurbo/Music-Source-Separation-Training). The SCNet-Tran (v1.0.14) and BS-RoFormer 4-stem (v1.0.12) checkpoints were trained and released there by Roman Solovyev (MIT), whose RoFormer code is Phil Wang's [lucidrains/BS-RoFormer](https://github.com/lucidrains/BS-RoFormer) (MIT). MIT is the repositories' code licence; no separate licence is stated for the weights. Those four were trained on MUSDB18-HQ, whose own terms restrict use, and the Models page shows "trained on" for that reason. The Mel-Band RoFormer vocal checkpoint is Kimberley Jensen's ([KimberleyJSN/melbandroformer](https://huggingface.co/KimberleyJSN/melbandroformer) on Hugging Face, tagged MIT), trained on a larger set than MUSDB18-HQ.

**Core ML on iOS.** In the iOS app a model that carries an Apple-format copy runs through Core ML instead of the WebView: `app/ios/App/App/ProStretchStems.swift` (plugin methods `stems*` on `ProStretchFolder`: install / compile, run, poll, drop, cancel) and `ProStretchStemsCore.swift` (the same STFT / iSTFT / overlap-add as `separate-core.js`; checked against PyTorch with `tools/separate/swift-check/main.swift`: encode −136 dB, decode −86 dB). Native decodes the file itself (`ProStretchPcmSource`), writes finished 16-bit blocks to temporary files, and the page polls, fetches and stores them in the same IndexedDB layout, so everything after separation is unchanged. No third-party native library is added.
- Catalog entries get an optional `"coreml": { "files": [{ "path", "url", "size", "sha256" }] }` listing the files inside the `.mlpackage` (it is a folder). Native downloads them with `URLSession` (so CORS does not apply), or copies them from the app package for the bundled model, verifies size and SHA-256, compiles with `MLModel.compileModel` and keeps the result in Application Support. Without a `coreml` entry, or outside iOS, the ONNX / WebView path is used. Import from files only handles the ONNX copy.
- Conversion: `tools/separate/export_coreml.py` (coremltools 9.0, traced PyTorch → ML Program). **Use FP32.** With FP16 the GPU / Neural Engine output is wrong although CPU-only is fine. coremltools 9.0 needs the small `_cast` patch at the top of that script.
- Speed on Apple M5, one 3-second chunk: SCNet-Tran FP32 ×25 on GPU, ×2.1 CPU-only; SCNet FP32 ×15 on GPU, ×6.8 CPU-only (accuracy vs PyTorch −101 to −105 dB on GPU). The iOS simulator runs Core ML on the CPU only.

**ONNX Runtime on Android.** `app/android/.../ProStretchStems.java` + `stems*` methods in `ProStretchFolderPlugin.java`, ONNX Runtime 1.31.1 (Gradle fetches `com.microsoft.onnxruntime:onnxruntime-android:1.31.1` from Maven Central; only `arm64-v8a` is packaged). The same `.onnx` as the web path is downloaded by native code, or copied from the package for the bundled model, into the app's files dir. Finished blocks are served to the page at `https://localhost/_prostretch_stems/<n>`. The AAR ships a telemetry component (a `ContentProvider` plus `ACCESS_NETWORK_STATE`): both are removed in `AndroidManifest.xml` and `setTelemetry(false)` is called. In the arm64 emulator SCNet separates 30 s of audio in about 20 s. Android skips asset folders whose names start with a dot, so bundled model files must not be placed in one (`build-web.mjs` copies them to `www/models/`).

**Separate & Export…** (row menu → `stem-sheet.js`, `#stemSheet`). Three stages: choose a model and the stems wanted → separation (playback is paused, a Screen Wake Lock keeps the display on, the sheet asks the user to stay in the foreground; cancel stops it) → one waveform per stem with solo (S) and mute (M) buttons, each expandable for its own volume, speed, pitch, formant, EQ and compressor; below them overall speed, pitch and formant, and "one file / one per stem". Export renders the stems heard in the preview (the soloed ones when any is soloed, otherwise those not muted) to 24-bit WAV: a stem with any adjustment goes through the same processing stream as normal export (`stem-stream.js`), the others are read as stored, and each is scaled by its volume. A song already separated with the same model and holding the wanted stems opens straight at the result. Stems are fetched and processed in 10-second sections (`StemMix` in `stem-mix.js`), each stem keeping only its two most recent sections, so a long four-stem song never sits in memory whole. Each adjusted stem has one continuous engine (`stem-stream.js`, run in `stem-stream-worker.js`), so the sections join without a seam.

**Separated songs:** a badge on list rows (`.t-stems`, from `Stems.keys()`); per-song delete in the row menu, delete-all on the Models page.

**Separate All Songs…** (Models page → `#batchSheet`). Model, what to keep (Compact = the vocal stem only, enough for vocal-only formant; Full Quality = every stem, 16-bit), storage estimate and a warning. While it runs a bar at the top (`#batchBar`) shows song n/N, percent and an ETA, a Full Speed / Low Power toggle and Stop. Low Power rests twice the compute time after every chunk, at most 5 s (`Stems.setRest`, worker message `rest`, native `stemsRest`). Songs already separated with that model (and holding enough) are skipped.

**Formant scope: Basic / Advanced** (`settings.formantMode`, shown under the formant bar only when the current song has a stored vocal stem). Advanced gives the playback thread four channels `[rest L, rest R, vocal L, vocal R]` (`stem-play.js`; rest = mix − vocal, the vocal resampled with the same windowed-sinc table as paged decoding so it cancels cleanly). `audio/render-worker.js` then runs two engines (`createDual`): tempo and pitch on both, formant only on the vocal one, outputs summed. The engines stay sample-locked (equal lengths, zero drift at several tempo / pitch settings). Changing the scope while the formant switch is on reloads the song at the current position. It costs about twice the render CPU. Export and the Separate & Export sheet do not apply vocal-only formant.

## App Store notes

- `app/ios/App/App/PrivacyInfo.xcprivacy` declares the two required-reason APIs the plugin uses (UserDefaults `CA92.1`; file timestamps `3B52.1`, `C617.1`), no tracking, no collected data; it is a resource of the App target.
- The debug rows in Settings ("Show Debug Info", "Preview Waveform Loading") carry `.debug-only` and appear only when the address has `?debug=1` (the `--debug` test bundle); the normal bundle ignores a saved `settings.debug`.
- Settings → Miscellaneous → Open Source Licenses lists, each with its licence text, the third-party code and artwork in the player (quick-liquid, ONNX Runtime with its own third-party notices from `vendor/ort/ThirdPartyNotices.txt`, libebur128's K-weighting, the glsl-playground wave, Feather and Lucide icons, wasm-feature-detect), the data the models were trained on (GiantSteps Tempo, GTZAN, MUSDB18-HQ), the sample songs and their authors, and then what only the apps add (the bundled SCNet-Tran model, Capacitor and the third-party files inside Capacitor for Android, including the react-native-image-crop-picker code in its FileUtils, Apache Cordova, and on Android AndroidX, the Kotlin libraries, JSpecify, Guava's ListenableFuture, FlatBuffers and Chromium files). [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) at the repository root has the same list for the whole repository.
- **Build stamp:** `app/scripts/build-web.mjs` writes `<meta name="app-build">` (packaging time) and `<meta name="app-version">` (from the Xcode project) into `www/player/index.html`; the last line of Settings shows them ("Version 1.0 (1) · Build …"). The same stamp is appended to the `app.js` and `player.css` URLs, so a device always loads the files of the package it runs.
- Stem separation works in the store build without any download: the package carries SCNet-Tran (Core ML on iOS), installed at first start. The app has no built-in online model source.

## Code structure

### Folders

Names in the rest of this README are given without the folder.

| Folder | What is in it |
|---|---|
| (root) | `index.html`, `player.css` (imports `styles/*.css`), `app.js` (builds the pieces and boots them), `core.js` (browser-free logic), `theme-boot.js`, `default-cover.svg`, `apple-touch-icon.png` (the app icon at 180 px, for a page added to the iOS home screen) |
| `ui/` | The pieces of the interface (`Part` subclasses listed in `app.js`), plus `part.js`, `dom.js`, `app-const.js`, `number-menu.js`, `exporter.js`, `color-panel.js`, `debug.js` |
| `widgets/` | Self-contained controls and drawings: `knob`, `slider`, `wave`, `detail`, `aurora`, `scope`, `glow`, `glass`, `tune-meter` |
| `audio/` | Playing and decoding: `player`, `metronome`, `latency`, `paged-source`, `chunked`, `chunk-formats`, `native-pcm`, `wav` |
| `library/` | Songs and what is remembered about them: `library`, `analysis-worker`, `tags`, `folder-db`, `sources`, `song-prefs`, `session` |
| `stems/` | Stem separation and stem playback: `stems`, `separate-core`, `separate-worker`, `stem-mix`, `stem-stream(-worker)`, `stem-play`, `stems-ui`, `stem-sheet`, `mini-game` |
| `platform/` | The device and the system: `native`, `haptics`, `diag`, `i18n`, `theme`, `transparency`, `media-controls`, `wake-lock`, `save` |
| `styles/` | The sixteen style sheets `player.css` imports in cascade order (tokens, glass, layout, list, dock, panel, detail, controls, list-tools, export, overlays, responsive, accessibility, splash, buttons, stems) |
| `samples/` | The songs "Try Sample Songs" loads, and the apps open on a device with none of its own (their own terms: see `samples/README.md`) |
| `vendor/` | Third-party code (quick-liquid, ONNX Runtime) |
| `licenses/` | Licence texts too long for the Open Source Licenses page, fetched when their section opens (`Apache-2.0.txt`; ONNX Runtime's notices are in `vendor/ort/`) |

CSS formatting is kept by `npm run format:css` (one rule per line up to 120 characters, otherwise one declaration per line); `npm run test:css` fails if a file needs formatting.

### Pieces

`app.js` is a composition root. It creates one object per concern (a "piece", a `Part` subclass in `ui/`), registers each on a plain `app` table, and runs their start-up steps in order (`BOOT`, 25 steps: three for the shell, at most two for any other piece). The objects every piece uses (`lib`, `player`, `metro`, `media`, `prefs`, `settings`, `session`) are put on the same table by the first steps.

`part.js` holds the base class: `Part` keeps `app`, binds methods to the instance, and `Part.link` adds the accessors a class declares, `X.uses` for other pieces (`this.playback`) and `X.shares` for the shared objects (`this.settings`).

| File | Class | Owns |
|---|---|---|
| `shell.js` | `Shell` | Settings load / save, safe area, text scale, language, the `small-phone` / `side-dock` / `tabbing` classes, glass, first render |
| `playback.js` | `Playback` | Transport: play / pause / next / previous, halting and resuming, pushing parameters to the engine, session resume, player callbacks |
| `track-loader.js` | `TrackLoader` | Which track is current, loading it (whole or paged), waveform peaks, prefetching the next one |
| `play-queue.js` | `PlayQueue` | Play order, the folder playback stays in, next / upcoming, the four play modes |
| `toast.js` | `Toast` | The short notice that drops from the top |
| `beats.js` | `Beats` | Which BPM a song uses and its beat grid |
| `picker.js` | `Picker` | Choosing a folder / songs, the sample songs, the remembered folder, the folder's library file |
| `now-bar.js` | `NowBar` | Now-playing bar, time, BPM badge, status line, waveform progress bar |
| `detail-view.js` | `DetailView` | Detail page and A-B loops |
| `track-list.js` | `TrackList` | The list, rows, folders, search / sort / filter, the expanded list |
| `tempo-controls.js` | `TempoControls` | BPM sync, the two knobs and their mini strip, the big read-out |
| `settings-panel.js` | `SettingsPanel` | The settings panel itself: open / close, placement, pages, focus, the plain switches, theme, the Speed & Pitch page |
| `beat-panel.js` | `BeatPanel` | Metronome switch and volume, the beat adjustment page |
| `sound-panel.js` | `SoundPanel` | Equalizer, compressor, formant slider, balance |
| `popups.js` | `Popups` | Confirm dialog, language menu, screen-reader announcements |
| `row-menu.js` | `RowMenu` | A song's long-press menu: BPM adjustment, beat adjustment |
| `sheets.js` | `Sheets` | The seam between the player and the export sheet, the Separate & Export sheet and the Models page; vocal-only formant |
| `spectrum.js` | `Spectrum` | The wave animation in the wave area (Flow or Scroll), and the launch animation |
| `shortcuts.js` | `Shortcuts` | Keyboard shortcuts |
| `drop-zone.js` | `DropZone` | Dragging folders and songs into the window |
| `diag-page.js` | `DiagPage` | The diagnostic log page |
| `dev-hooks.js` | `DevHooks` | `window.__player` for tests, the wave demo button, and the switches in the page URL (`?mute=1`, `?fakesep=1`, `?colors=1`, `?debug=1`) |

Classes that are not pieces:

| File | Class | What it is |
|---|---|---|
| `audio/player.js` | `Player` | Wraps the worklet and the render thread: load / play / pause / seek / setParams |
| `audio/metronome.js` | `Metronome` | Schedules the clicks |
| `audio/paged-source.js` | `PagedSource`, `MemorySource` | The "a song you can read a piece of" interface, and its in-memory form |
| `audio/chunked.js`, `audio/native-pcm.js` | `ChunkedSource`, `Mp3Reader`, `NativePcmSource` | The browser and native implementations of it |
| `audio/chunk-formats.js` | `SampleReader`, `PcmReader`, `FlacReader`, `Mp4AacReader`, `OggReader` | One reader per container format |
| `library/library.js` | `Library` | Scanning, the tag queue, the analysis queue (Worker pool), the IndexedDB cache |
| `library/folder-db.js` | `FolderDb` | The library file in the music folder (app only) |
| `library/new-songs.js` | `NewSongs` | Which songs turned up since the folder was last opened and haven't been played |
| `library/song-prefs.js`, `library/session.js` | `SongPrefs`, `PlaySession` | Per-song user settings; where playback was |
| `platform/media-controls.js` | `MediaControls` | Lock screen, media keys, the silent element |
| `platform/wake-lock.js` | `ScreenAwake` | Keeps the screen on during a separation |
| `ui/number-menu.js` | `NumberMenu` | The small menu for typing an exact value (knobs, formant slider) |
| `ui/exporter.js` | `ExportPanel` | The export sheet: section, preview, 24-bit WAV |
| `stems/stems.js`, `stems/stems-ui.js` | `Stems`, `StemsUi` | Model and stem storage; the Models page, separation runs, batch separation |
| `stems/stem-sheet.js`, `stems/stem-mix.js`, `stems/stem-stream.js` | `StemPanel`, `StemMix`, `StemStream` | The Separate & Export sheet; stems as processed audio in sections; one stem through the engine and the export chain |
| `stems/separate-core.js` | `SpecCodec`, `ScnetCodec` | The STFT / iSTFT in its layouts (see "Stem separation") |
| `widgets/*.js` | `Knob`, `BarSlider`, `EqBands`, `WaveBar`, `DetailWave`, `GlowWave`, `AuroraWave`, `ScrollWave`, `TuneMeter` | The controls and drawings; they know nothing about the player |
| `core.js` | `PeakStream` | Waveform peaks built block by block |
| `../audio/render-worker.js` | `RenderLoop` | The render thread's state (shared with the rest of the project) |

Plain modules: functions only (`tags.js`, `latency.js`, `sources.js`, `wav.js`, `save.js`, most of `core.js`) and small utilities with one module-level value (`i18n.js`, `haptics.js`, `glass.js`, `diag.js`, `native.js`).

**No piece touches another piece's fields.** A field another piece needs to read is private (`#current`) with a read-only accessor (`get current()`); changing it goes through a named method of the owner (`playback.halt()`, `queue.playWithin(dir, id)`, `trackList.resetView()`, `beatPanel.startBeatInfo()` …). `npm run test:structure` (`tools/cross-fields.cjs`, also part of `npm test`) lists any direct cross-piece field read or write and fails if there is one — run it after moving code.

Other files worth knowing:

| File | Contents |
|---|---|
| `core.js` | Browser-free logic: sync multiplier, engine parameters, play order, settings, surround fold-down, waveform peaks (tested in Node) |
| `wav.js` | WAV writing for the exports: the header (`wavHeader`) and 24-bit sample packing (`pcm24`), block by block; `WAV_MAX_BYTES` is the 4 GB limit of the format |
| `save.js` | Hands a finished file to the user: the share sheet or save picker in the app, a download in a browser |
| `analysis-worker.js` | Measures BPM and loudness in a Worker |
| `native.js` | Inside the iOS / Android app (see `../app`): native folder picker, remembered folder, file-like `NativeFile` that reads songs by URL, system haptics. Does nothing in a browser |
| `debug.js` | Test aid: `?debug=1` shows an on-screen panel (audio engine, playback position, tracks, errors, `stalls` = frame gaps over 120 ms, `slow` = steps of a track change over 12 ms); `?mute=1` starts muted |
| `vendor/quick-liquid/` | The vendored glass engine (MIT, LICENSE included; see VENDOR.md) |

## Testing

**Unit tests:** `npm run test:player` (`node test/player/player.test.mjs`, also part of `npm test`) runs 293 checks in Node, without a browser. They cover:

- **Playback logic:** the sync multiplier, engine parameters, volume levelling, play order and play modes, settings, equalizer, balance, metronome, list filters.
- **Drawing:** the waveform progress bar (also built block by block for long songs) and the colour wave (bands and sub-bands, lobe layout and shape, left-to-right travel, BPM speed and beat boost, 15 Hz sampling and smoothing, soft limiter, accent detection, flux, RMS, auto gain).
- **Files:** ID3 / FLAC / M4A tags and covers, UTF-16 tags, file-name title cleanup, surround files folded down to stereo, WAV writing (`wav.js`), seeking in compressed files, the paged sources and their page cache, native paged decoding in pieces, and the end of a shortened export.
- **What is remembered:** per-song settings (`song-prefs.js`) and pinned beat grids, the folder library file (matching, moved files, untrusted content, resets newer than the folder's copy), the last session (`session.js`), the diagnostic log.
- **The library:** a new batch of songs while analysis is halfway, several listeners, files that are too large, storage that fails, and BPM detection at the 22050 Hz analysis rate.
- **Haptics.**

`test/player/separate.test.mjs` covers the separation core and `test/player/metronome-e2e.mjs` is the metronome harness described under Metronome; both are in `npm test`. `test/loop.test.mjs` (in `npm test`) checks the loop seam: no energy above 8 kHz, no silent windows, no underruns, position stays in [A, B] and steps back by exactly B−A.

**End-to-end tests:** `npm run test:e2e` runs 134 cases in 13 spec files (`test/player/e2e/`). It starts `server.js` on a free port, launches headless Chrome with a throw-away profile and drives the page over the DevTools protocol using Node's built-in `WebSocket`, with no third-party packages. If Chrome is missing the run is skipped with a message (`CHROME_PATH` overrides the location). It is not part of `npm test`.

| Option | Effect |
|---|---|
| `node test/player/e2e/run.mjs [words…]` | Run only the cases whose file or name contains one of the words |
| `E2E_HEADED=1` | Show the browser window |
| `E2E_SHUFFLE=1` | Randomise the order (the cases don't depend on each other or leave anything behind) |
| `E2E_REPEAT=3` | Run the suite several times in a row |

The files:

- `harness.mjs` — server + browser + `Page` (`eval`, `waitFor`, real `click` / `longPress` / `drag` / `key`, `errors`). `center()` waits until the element stops moving before clicking.
- `in-page.js` — helpers the page imports as `window.T`: synthesised test songs (a click on every beat plus a tone, so BPM detection gives exactly 120 / 100 / 140), `load`, `analyzed`, `wavInfo`.
- `util.mjs` — shared steps (`boot`, `play`, `speed` = measured playback rate, `row`, `settled`).
- `run.mjs` — the runner: collects the `test("…", fn)` cases of every spec file and runs them one by one.
- `NN-*.spec.mjs` — the cases:

  | File | Covers |
  |---|---|
  | `01-library` | Loading songs, BPM, sorting, search, folders |
  | `02-playback` | Tapping a song, pause, next / previous, play modes, keyboard shortcuts |
  | `03-params` | Speed, pitch, sync, formant |
  | `04-song` | Per-song BPM and beat settings |
  | `05-detail` | Detail page and A-B loops |
  | `06-export` | Export sheet, preview, the WAV that comes out |
  | `07-stems` | Separate & Export sheet |
  | `08-session` | Session restore, corrupt storage |
  | `09-settings` | Settings panel |
  | `10-paged` | Paged playback, seeking and export |
  | `11-transitions` | Track changes, prefetch, unplayable songs |
  | `12-formats` | Converts a synthesised song to FLAC / m4a / MP3 / OGG / Opus with the local ffmpeg and compares chunked decoding with whole-file decoding sample by sample (skipped when ffmpeg is missing) |
  | `13-accessibility` | Reduce Transparency: the media query, and the iOS app's setting through a stand-in for the native bridge |

Every case gets a fresh page with storage cleared; an uncaught error or `console.error` on the page fails the case; a failure saves a screenshot. Assertions are on what the user gets (what is playing, how fast the position advances, what the exported WAV header says, what is stored), reached through the DOM and the `window.__player` test hook — keep that hook stable when moving code around.

Timing traps: the list header collapses about a second after analysis ends, and half a second after a song starts the list scrolls to the current row — a press that starts just before either is cancelled as "finger slid off" (`boot({ analyze: true })` and `settled()` wait for it). The stem sheet refuses to open without an installed model, so the cases install an empty placeholder and write four sine "stems" straight into IndexedDB. Not covered: anything native (system decoder, lock screen, haptics), WebKit-only layout, drag-and-drop, real separation.

**Loop stress test:** `test/player/loop-stress.js` is a browser harness (not in `npm test`): paste it into the console of `player/index.html?mute=1` with a song playing. It drives the loop through `window.__player.loop` (use / toggle / A / B / ÷2 / ×2 / seeks / pause / speed), then watches the worklet's progress messages and reports any stretch where the heard position or the feed head is past the out point, or the loop never wraps. `LoopStress.paged([lo, hi])` swaps in a paged source with a per-page delay — the path every song takes in the iOS app.

**iOS UI tests:** the `AppUITests` target drives the real app in the simulator (library, playback, settings, the song panel, appearance, accessibility names); how to run it and what it cannot cover is in [`test/player/ios-ui/README.md`](../test/player/ios-ui/README.md).

**Screen-size audit:** `npm run audit:screens -- <out-dir>` (`VP=se1,land` to pick sizes, `LANGS=zh,en`) opens the page in headless Chrome at 22 viewport sizes — 320×568 up to 2200×1100, phone landscape, iPad portrait / landscape / split view, the two screens of a folding phone — and walks 25 states in each: main, expanded list, sort menu, detail view, settings and every sub-page, knob and song menus, export sheet, the three stages of the separation sheet, then a live rotation and back without reloading. In every state it reports controls that are off-screen, covered by something that is not a sheet or menu, or smaller than 28 px; text that is cut off; and page-level scrolling (also sampled 90 ms into each transition). It writes `report.json` and one contact sheet per size (`sheet-<lang>-<size>.png`). It is not part of `npm test` (about a minute and a half per size). What it cannot see — safe areas, real corner radii, the folding phone's system strip — is checked by hand in the simulators with the muted test build (`node app/scripts/build-web.mjs --debug`) and a folder of test songs.

**iOS device family check:** `node test/player/ios-family/run.mjs <out-dir> build` makes a simulator build of the app with `test/player/ios-family/tour.js` added; `node test/player/ios-family/run.mjs <out-dir> <udid>…` then installs it fresh on each simulator in turn. In the real WebKit, with the device's own safe areas and corner radius, the tour walks: first launch with no songs, then (with synthetic songs, muted) every screen in Chinese light, the main ones in Chinese dark and English light, and optionally rotated and back. Each screen gets the same checks as the screen-size audit plus a screenshot with the screen's outline (`report.json`, one folder per device). It talks to the host over `127.0.0.1:8765`. Rotation is done by hand or with the simulator tool when it prints `ROTATE <udid>` (`ROTATE=0` skips it; `ONLY=rotate` runs only the rotated pass). `DISPLAY_ID=1` captures the outer screen of an iPhone Duo. Separation fails at once there (a stand-in model and no `?fakesep`), so its running and result stages are only covered by the browser audit. Rebuild the normal app afterwards (the build leaves the tour in `app/www`). iPad windows (iPadOS 26+) are resized by hand with the corner handle; the window controls in the top-left corner reach the page as `--win-l` / `--win-t` (from the native `safeArea()`).

**Soak tests:** `npm run test:soak` (`SOAK_MIN=30` for half an hour, `SOAK_SEED=n` to replay a run, `E2E_HEADED=1` to watch) drives the same headless page with a seeded stream of random actions: tapping rows, play / pause, next / previous (also in rapid bursts), jumping to just before the end, keyboard shortcuts for speed, pitch, sync, play order, detail view and settings, long-press menus, and an occasional full reload. After every action it checks that the page is alive and raised no error, that the interface agrees with the player (title shown = song playing, paused look = not playing), and — every few actions — that a song said to be playing really advances. Every 30 s it forces a garbage collection and records the JS heap, ArrayBuffer memory (decoded audio lives there), DOM node count and listener count, and prints them at the end; steady growth there is a leak. A problem prints the last eight actions and the seed.

`npm run test:idle` (`IDLE_MIN=20` per state, `ONLY=playing,detail`) is the companion for "left open in the foreground": six resting states — playing through the list, paused, detail view open, settings open, speed and pitch changed, list expanded — each held for a few minutes while the same memory figures are sampled every 20 s; it prints the growth per hour over the second half of each state.

**Before a release, by hand in the simulators:** repeated track changes with the WebContent footprint watched (`footprint <pid>`), 20 s in the background, killing the web process (`kill -9` of the WebContent pid on iOS, `adb shell su 0 kill -9` of the `sandboxed_process` on the Android emulator) and seeing the song resume, and swiping the app away from the app switcher followed by a clean start.

## Known limitations

- **iPhone browser:** pages that use Web Audio are usually paused by the system when the screen locks or you switch to another app. This is a browser limitation; the app doesn't have it. The page sets `navigator.audioSession.type = "playback"`, so the silent switch doesn't mute it.
- **Choosing a folder** depends on the browser supporting `webkitdirectory`. If it doesn't, the "Choose Folder" button is hidden and "Open Songs" and "Try Sample Songs" remain.
- **Folders aren't remembered in every browser:** on PC Chrome / Edge, the last folder can be reopened with one click. Other browsers (Safari, Firefox, phones) need the folder chosen again after a refresh. The analysis results are cached, so nothing is re-analysed.
- **Not tested automatically:** the system folder picker and dragging in a real folder (they need real system dialogs and drags), and anything native (see Testing).
- **Separate & Export** at ×0.05 (with Extra-Slow Speeds) makes a file 20 times as long and has no size guard; song export stops at ×0.25.
