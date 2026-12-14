// Riftwing audio. This is the silent stand-in: it keeps the contract in docs/AUDIO.md so the game
// runs before the real synthesizer lands. Replace the body of createAudio(), keep the shape.

export function createAudio() {
  const a = {
    muted: false,
    volume: 0.8,
    async unlock() {},
    update(_s) {},
    ring(_combo) {},
    nearMiss(_level) {},
    boost() {},
    crash() {},
    milestone(_km) {},
    setMuted(m) { a.muted = !!m; },
    setVolume(v) { a.volume = Math.max(0, Math.min(1, Number(v) || 0)); },
  };
  return a;
}
