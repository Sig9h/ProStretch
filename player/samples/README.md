# Songs

The songs that come with ProStretch. `index.json` lists the files; `app/scripts/build-web.mjs` copies the folder (all but this file) into the web build and the apps.

- In the browser and on Android, **Try Sample Songs** on the empty screen loads them.
- On iOS, the first launch copies them into **On My iPhone › ProStretch › Songs** and opens that folder, so the app starts with songs to play.

| File | Title | Artist |
| --- | --- | --- |
| `Sig9h - Happy Code.mp3` | Happy Code (album *HappyCat*, cover art included) | Sig9h |
| `Kolaa - Ichirin Final.mp3` | Ichirin Final | Kolaa feat. 熊子 |
| `Kolaa - お待たせさよなら（໒꒱）.mp3` | お待たせさよなら（໒꒱） | Kolaa feat. 熊子 |
| `Kolaa - ひカリモノあツメ（ノ）すゝめ知り鳥げー夢.mp3` | ひカリモノあツメ（ノ）すゝめ知り鳥げー夢 | Kolaa feat. 熊子 |

These recordings are © their artists (Sig9h, [Kolaa](https://github.com/tatsu68), 熊子), are included with their permission, and are not covered by the MPL-2.0 license of the code. They may be shared together with ProStretch, unchanged, so the player can be tried without songs of your own.

To add a song: put the file here (MP3 at 320 kbps keeps the apps small) and add its name to `index.json`.
