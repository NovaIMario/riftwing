# Riftwing audio: the contract

Everything is synthesized with WebAudio: no sound files. `js/audio.js` exports one function,
`createAudio()`, that returns the object below. The game only ever calls these methods, so the
audio engine can change freely behind them.

```js
import { createAudio } from "./audio.js";
const audio = createAudio();
```

| Call | When | What it should sound like |
|---|---|---|
| `audio.unlock()` | the first click, key or touch (browsers block sound before one); returns a Promise | nothing; starts the context |
| `audio.update(s)` | every frame | the continuous layers: wind, wall whoosh, music |
| `audio.ring(combo)` | the player flew through a ring; `combo` = 1, 2, 3, ... | a bright chime; each combo step climbs the current scale |
| `audio.nearMiss(level)` | a graze bonus; `level` 1, 2 or 3 (3 = closest) | a short airy zip, sharper with level |
| `audio.boost()` | boost starts | a rising swell |
| `audio.crash()` | the run ends against rock | a heavy impact; the music stops or ducks |
| `audio.milestone(km)` | every full kilometre | a short two-note sting |
| `audio.setMuted(bool)`, `audio.setVolume(0..1)` | the settings | |
| `audio.muted`, `audio.volume` | read by the settings UI | |

`update(s)` gets:

```js
{
  state,      // "title" | "play" | "crash" | "paused"
  speed,      // metres per second, about 40 to 150
  speedNorm,  // 0..1 from the slowest to the fastest speed
  proximity,  // 0..1: 0 = no rock within 12 m, 1 = brushing it (under 1.5 m)
  pan,        // -1..1: which side the nearest rock is on (-1 left, +1 right)
  boosting,   // true while boost is on
  biome,      // 0 desert, 1 glacier, 2 dusk, 3 volcanic, 4 neon night; fractional while crossfading,
              // in [0, 5): the canyon cycles, so 4..5 crossfades neon night back into desert
  dt,         // seconds since the last frame
}
```

Rules:

- `createAudio()` and every method must work when WebAudio is missing (node tests, old browsers):
  they become no-ops and never throw.
- No allocation-heavy work in `update()`: it runs 60 times a second. Ramp parameters
  (`setTargetAtTime`), don't rebuild nodes.
- The title screen (`state: "title"`) plays the music quietly under the wind; `"paused"` fades
  everything down; `"crash"` lets the impact ring out.
- Keep it musical: the ring chimes and stings use the current biome's scale, so a long combo
  plays a melody.
