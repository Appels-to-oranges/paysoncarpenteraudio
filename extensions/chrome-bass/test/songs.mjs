// Small synthesised songs in a known key, with drums, for the detector and limiter.
export const SR = 48000;
const midi = (m) => 440 * Math.pow(2, (m - 69) / 12);
function rng(seed) { return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// Progressions as [semitones above tonic, chord quality]
export const PROGRESSIONS = {
  major: [[0, "M"], [5, "M"], [7, "M"], [0, "M"]],
  pop: [[0, "M"], [7, "M"], [9, "m"], [5, "M"]], // I V vi IV
  minor: [[0, "m"], [8, "M"], [10, "M"], [0, "m"]],
  vampMinor: [[0, "m"], [0, "m"], [5, "m"], [0, "m"]],
  // Even split between a minor key and its relative major: people disagree on these too.
  ambiguous: [[0, "m"], [8, "M"], [3, "M"], [7, "m"]],
};

export function song({ tonic = 0, mode = "major", secs = 14, bpm = 100, cents = 0, drums = true, peak = 0.98, bassOctave = 24, seed = 1, sr = SR }) {
  const n = Math.floor(secs * sr), out = new Float32Array(n), rnd = rng(seed);
  const beat = 60 / bpm, prog = PROGRESSIONS[mode], det = cents / 100;
  const tone = (start, len, m, amp, harm) => {
    const f = midi(m + det), a = Math.floor(start * sr), b = Math.min(n, Math.floor((start + len) * sr));
    for (let i = a; i < b; i++) {
      const t = (i - a) / sr, env = Math.min(1, t / 0.008) * Math.min(1, (b - i) / (0.02 * sr)) * Math.exp(-t * 0.8);
      let v = 0; for (let h = 0; h < harm.length; h++) if (f * (h + 1) < 9000) v += harm[h] * Math.sin(2 * Math.PI * f * (h + 1) * t);
      out[i] += amp * env * v;
    }
  };
  for (let bar = 0; bar * 4 * beat < secs; bar++) {
    const [deg, q] = prog[bar % prog.length], t0 = bar * 4 * beat, root = tonic + deg;
    const third = q === "m" ? 3 : 4;
    for (const iv of [0, third, 7]) tone(t0, 4 * beat, 60 + ((root + iv) % 12), 0.10, [1, 0.5, 0.33, 0.2, 0.12, 0.08]);
    const b = bassOctave + (root % 12);
    for (const [at, len, iv] of [[0, 1.4, 0], [1.5, 0.9, 0], [2.5, 0.5, 7], [3, 0.9, 0]]) tone(t0 + at * beat, len * beat, b + iv, 0.34, [1, 0.45, 0.2, 0.1]);
    if (drums) for (let k = 0; k < 4; k++) {
      const a = Math.floor((t0 + k * beat) * sr); let ph = 0;
      if (k % 2 === 0) for (let i = 0; i < 0.22 * sr && a + i < n; i++) { const t = i / sr; ph += (2 * Math.PI * (52 + 110 * Math.exp(-t * 45))) / sr; out[a + i] += 0.55 * Math.exp(-t * 16) * Math.sin(ph); }
      else for (let i = 0; i < 0.16 * sr && a + i < n; i++) out[a + i] += 0.35 * Math.exp((-i / sr) * 28) * (rnd() * 2 - 1);
      for (const h of [0, 0.5]) { const c = Math.floor((t0 + (k + h) * beat) * sr); for (let i = 0; i < 0.05 * sr && c + i < n; i++) out[c + i] += 0.12 * Math.exp((-i / sr) * 90) * (rnd() * 2 - 1); }
    }
  }
  let p = 0; for (const v of out) p = Math.max(p, Math.abs(v));
  // Drive slightly into a clipper, like a loud commercial master.
  for (let i = 0; i < n; i++) out[i] = peak * Math.max(-1, Math.min(1, (out[i] / p) * 1.4));
  return out;
}
