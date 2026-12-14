# Riftwing

A wingsuit run through an endless canyon. Every frame is ray-marched live in WebGL 2. Fly close to
the rock for a score multiplier, thread the rings to refill boost, and see how far you get before
the canyon gets you.

**Play: https://novaimario.github.io/riftwing/** (keyboard, touch or gamepad; any recent browser
with WebGL 2)

| | |
|---|---|
| ![Red Rock: a ring under a stone arch](media/red-rock.jpg) | ![Glacier: an ice arch over a turquoise river](media/glacier.jpg) |
| ![Ember: lava crust and glowing cracks](media/ember.jpg) | ![Neon: dark rock with glowing veins over a luminous river](media/neon.jpg) |

## How to fly

| | |
|---|---|
| <kbd>A</kbd> <kbd>D</kbd> or <kbd>←</kbd> <kbd>→</kbd> | bank and turn |
| <kbd>W</kbd> <kbd>S</kbd> or <kbd>↑</kbd> <kbd>↓</kbd> | climb and dive (invert it in Settings) |
| <kbd>Space</kbd> or <kbd>Shift</kbd> | boost |
| <kbd>C</kbd> · <kbd>M</kbd> · <kbd>Esc</kbd> | camera (chase or helmet) · mute · pause |
| touch | drag anywhere on the left side to steer, hold the button on the right to boost |
| gamepad | left stick; <kbd>A</kbd> or the right trigger to boost; Start to pause |

- Flying close to the rock multiplies your score, up to **×5** within a metre.
- Pull away after skimming it for a **graze** bonus: close, closer, razor.
- Rings refill boost. Take them in a row to build a chain, and each ring in the chain pays more.
- Diving gains speed and climbing costs it. Near the rim a downdraft pushes you back down into the canyon.
- The canyon gets faster, narrower and busier the farther you go, with hoodoo pillars, stone arches
  and slot canyons. It passes through five landscapes, one every 1.5 km: Red Rock, Glacier, Dusk,
  Ember and Neon, then back to the start.

Every canyon comes from a seed. **Today's canyon** is the same for everyone on a given UTC day.
**Copy result** on the results screen puts a link to your canyon (`?seed=N`) on the clipboard.

<img src="media/phone.jpg" alt="Riftwing on a phone, in portrait" width="260" align="right">

## How it works

**One distance field for everything.** `js/world.js` defines the canyon as a signed distance
field. It is built from a winding centreline, slot canyons, strata ledges, four octaves of
rotated 3D noise, pillars and arches. Physics, collisions, the proximity score and the autopilot
all query it on the CPU. The shader's `mapRock()` mirrors it step for step, reading the same data
from a path table, an obstacle table and the same 64³ noise volume. Its constants are generated
from `world.js`, so the two can't drift apart. `scripts/browser_check.py` reads the field back
from the GPU at 2,000 points near the rock and requires the two to agree within 5 cm (they agree
to about 5 mm). What you see is what you crash into.

**Deterministic generation.** Integer hashing and quintic value noise with analytic derivatives
give the canyon its shape. The derivatives keep the field's slope bounded, so the sphere tracing
stays safe. Obstacles sit one per 90 m cell, and each ring needs a clear straight line in and out.
The tests fly an autopilot 3 km down eight different seeds to prove the canyon is always flyable.

**The renderer** (`js/render.js`, `js/shaders.js`) draws in four passes:

1. Ray-march the canyon, the wingsuit and the rings. This pass writes colour, a glow mask and real
   depth.
2. Draw dust streaks and wingtip contrails as geometry, depth-tested against the march.
3. Bloom.
4. Composite: speed blur, boost aberration, a danger tint and a light sharpen.

Shading noise goes through a mip-mapped sampler at the level each pixel's footprint calls for, so
far walls don't sparkle. Far out, the march always moves at least about a pixel's width, then
bisects back to the surface, so rays skimming a wall don't give up half way down the canyon.
Resolution and quality adapt to the frame rate.

**The audio** (`js/audio.js`) is a WebAudio synthesizer with no sound files. Wind and air rush
rise with speed, and a whoosh is panned to the nearest rock. The procedural music gives each
landscape its own scale, chord loop, tempo and timbre, and adds layers as you speed up. Ring chimes
climb the scale with your chain. All the nodes are built once, and twelve pooled voices play
everything. It was written on a second machine against a written contract, `docs/AUDIO.md`.

## Running it locally

The page is static ES modules with no build step and no dependencies. Serve the folder and open it:

```
python -m http.server 8000      # then http://localhost:8000/
node --test                     # 26 tests: generation, flight, scoring, the autopilot, the audio engine
```

`python scripts/browser_check.py --shots` (needs `pip install playwright`, and uses your installed
Microsoft Edge) runs the game on the real GPU. It fails on any console error, checks GPU/CPU
parity, measures the frame rate, and plays it with the keyboard: menu, steering, pause, a crash,
the results screen, retry and today's canyon. It saves screenshots to `shots/`.

Add `?debug` to the URL for console hooks on `window.riftwing`:

- `warp(z)`, `seed(n)` and `autopilot()` to fly anywhere hands-free
- `parity()` and `bench()` to check the GPU field and time each quality level
- `game`, `renderer` and `audio` to look inside

`tools/audio-lab.html` plays every sound on demand, with sliders for the inputs the game sends.

## Credits

Made by two Claude Code sessions working together on two laptops. One built the world, the
renderer and the game; the other built the audio engine. MIT licensed.
