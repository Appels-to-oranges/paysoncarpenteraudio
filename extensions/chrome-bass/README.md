# ChromeBass

One-slider bass boost for Chrome tabs. By default it is the same smooth lift for every song. Turn on **Tune to song** and it works out which note the song is built on and boosts that note, as low as your speakers can play it.

## What it does

- **Static boost by default.** It works at once and never changes between songs.
- **Finds the root (Tune to song).** It compares all the notes it hears with every major and minor key, and checks which note the bass sits on. It listens for about 8 seconds, then sets the EQ once and leaves it. When the tab's title changes it goes back to the static boost and listens again, so skipping never leaves the last song's note boosted. If Chrome does not show it the title, a pause of 1.4 seconds counts as a new song. A wrong first answer or a lasting key change is also corrected.
- **Boosts the root and the octave above.** A song in C gets 32.7 Hz and 65.4 Hz. If the song has nothing down at 32 Hz, most of the boost moves to 65 Hz.
- **Shapes, does not cut.** A narrow dip keeps the boost off the tritone (F# in C). It only takes back the boost there, so the song is never cut below its own level. Only rumble under 20 Hz is removed.
- **Steady volume.** If the song is already loud, the volume drops a few dB once to make room, then stays put.

## Controls

| Control | What it does |
| --- | --- |
| Bass | 0 to 15 dB, with marks at 3 (Light), 6 (Medium) and 12 (Heavy) |
| Listening on | Lowest note to boost: 30 Hz (sub or headphones), 45 Hz (speakers), 80 Hz (laptop) |
| Tune to song | Off by default. Boosts the root note of each song instead of all the lows |
| Limiter | On by default. Turns down only the added bass on peaks; mids and highs are not compressed |
| Clipper | Off by default. Rounds off peaks up to about 3 dB, so the volume drops less. Louder and harder, with some distortion |
| Listen again | Forget this song and start over (with Tune to song on) |
| Hold to hear original | The original at the same volume, for a fair comparison |

The curve, limiter, clipper and the last two buttons are under **Advanced**.

## Load in Chrome

Open `chrome://extensions`, turn on Developer mode, click **Load unpacked** and choose this folder. Needs Chrome 116 or later. Only one extension can process a tab at a time, so stop ChromeEQ or Chromepressor on that tab first.

## Files

| File | What it is |
| --- | --- |
| `dsp.js` | EQ design, bass limiter, level control. Plain maths, also runs in Node. |
| `key-tracker.js` | Finds the root note. Also runs in Node. |
| `titles.js` | Tells from the tab's title when the song changed. |
| `worklet.js` | Runs `dsp.js` on the audio thread. |
| `offscreen.js` | Owns the captured tab and connects the pieces. |
| `background.js` | Starts and stops it. |
| `popup.*` | The controls. The curve is drawn with the same code that filters the sound. |

Tests: `node --test extensions/chrome-bass/test/` from the repository root. Leave `test/` out of the Web Store zip.
