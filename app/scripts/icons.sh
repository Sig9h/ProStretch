#!/bin/sh
# icons.sh — generates the Android splash screens from resources/splash.svg (needs rsvg-convert: brew install librsvg)
# iOS has no splash image: its launch screen is a plain background that follows the system appearance (LaunchScreen.storyboard).
# The app icon is not made here: iOS uses resources/ProStretch.icon (Icon Composer's format, compiled directly by Xcode, with the glass drawn by the system);
# Android's adaptive and legacy icons are drawn by resources/render-logo.mjs (node app/resources/render-logo.mjs)
set -e
cd "$(dirname "$0")/.."
TMP=$(mktemp -d)
RES=android/app/src/main/res
# splash screens: each image keeps its size (the template has different sizes for each orientation and density)
for f in $RES/drawable*/splash.png; do
  w=$(sips -g pixelWidth "$f" | awk '/pixelWidth/ {print $2}'); h=$(sips -g pixelHeight "$f" | awk '/pixelHeight/ {print $2}')
  s=$(( w > h ? w : h ))
  rsvg-convert -w "$s" -h "$s" resources/splash.svg -o "$TMP/splash.png"
  sips -c "$h" "$w" "$TMP/splash.png" --out "$f" >/dev/null       # crop from the centre back to the original width and height
done
rm -rf "$TMP"
echo "splash screens updated"
