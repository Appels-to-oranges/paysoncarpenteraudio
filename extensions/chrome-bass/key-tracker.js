// Works out which note a song is built on, from the ~3 kHz feed in dsp.js.
//
// Two clues are combined:
//   1. harmony   - which major or minor scale fits all the notes heard
//   2. bassline  - which note the bass actually sits on
// Harmony alone confuses C major with A minor (same notes); the bassline settles it.
//
// No Web Audio or chrome.* calls, so it also runs in Node (see test/).

export const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

const FFT_SIZE = 8192; // window zero-padded 2x, about 0.37 Hz per bin
const WINDOW = 4096; // about 1.4 s: needed to tell C1 from C#1 (2 Hz apart)
const FINE = 10; // tallies keep 10 bins per semitone, so tuning can be corrected afterwards
const HOP_S = 0.34;
const MEMORY_S = 24;
const SILENCE_RMS = 0.0008;
const SILENCE_RESET_S = 1.4; // a gap this long usually means a new song
const SURE_BY_S = 8; // one good answer beats several quick ones
const SECOND_THOUGHTS_S = 20; // a wrong first answer may still be corrected until here
const SWITCH_AFTER_S = 12; // later on, only a lasting key change counts
const SWITCH_MARGIN = 0.12;

// How strongly each scale step belongs to a key. These are Ibrahim Sha'ath's KeyFinder
// weights, which scored best on the ten chord progressions tried (see test/).
const MAJOR = [6.6, 2.0, 3.5, 2.3, 4.6, 4.0, 2.5, 5.2, 2.4, 3.7, 2.3, 3.4];
const MINOR = [6.5, 2.7, 3.5, 5.4, 2.6, 3.5, 2.5, 5.2, 4.0, 2.7, 4.3, 3.2];

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, half = len >> 1;
    for (let k = 0; k < half; k++) {
      const wr = Math.cos(ang * k), wi = Math.sin(ang * k);
      for (let i = k; i < n; i += len) {
        const j = i + half;
        const xr = re[j] * wr - im[j] * wi, xi = re[j] * wi + im[j] * wr;
        re[j] = re[i] - xr; im[j] = im[i] - xi;
        re[i] += xr; im[i] += xi;
      }
    }
  }
}

function correlate(chroma, profile, tonic) {
  let mx = 0, my = 0;
  for (let i = 0; i < 12; i++) { mx += chroma[i] / 12; my += profile[i] / 12; }
  let xy = 0, xx = 0, yy = 0;
  for (let i = 0; i < 12; i++) {
    const x = chroma[(i + tonic) % 12] - mx, y = profile[i] - my;
    xy += x * y; xx += x * x; yy += y * y;
  }
  return xx > 0 ? xy / Math.sqrt(xx * yy) : 0;
}

const smoothstep = (lo, hi, x) => { const t = Math.max(0, Math.min(1, (x - lo) / (hi - lo))); return t * t * (3 - 2 * t); };

export class KeyTracker {
  constructor(rate) {
    this.rate = rate;
    this.ring = new Float32Array(WINDOW);
    this.pos = 0;
    this.sinceHop = 0;
    this.hop = Math.round(HOP_S * rate);
    this.hann = Float64Array.from({ length: WINDOW }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WINDOW - 1)));
    this.re = new Float64Array(FFT_SIZE);
    this.im = new Float64Array(FFT_SIZE);
    this.mag = new Float64Array(FFT_SIZE / 2);
    this.answers = 0; // goes up with every new decision, so the EQ is set once per answer
    this.sounding = false; // is anything playing right now
    this.current = null; // { pitchClass, mode }
    this.reset();
  }

  /** Forget the evidence but keep the present answer until a better one arrives. */
  reset() {
    this.chroma = new Float64Array(12 * FINE);
    this.bass = new Float64Array(12 * FINE);
    this.power = new Float64Array(FFT_SIZE / 2);
    this.tuneX = 0; this.tuneY = 0;
    this.heard = 0;
    this.silent = 0;
    this.filled = 0;
    this.rivalFor = 0;
    this.fresh = true; // next confident answer is taken without the switching delay
  }

  /** User pressed "listen again". */
  restart() { this.reset(); this.current = null; }

  /** Feed samples. Returns true when the analysis moved on. */
  push(samples) {
    let updated = false;
    for (let i = 0; i < samples.length; i++) {
      this.ring[this.pos] = samples[i];
      this.pos = (this.pos + 1) % WINDOW;
      if (this.filled < WINDOW) this.filled++;
      if (++this.sinceHop >= this.hop) { this.sinceHop = 0; this.frame(); updated = true; }
    }
    return updated;
  }

  frame() {
    // Loudness of the newest hop only, so a pause is noticed at once.
    let e = 0;
    for (let i = 1; i <= this.hop; i++) e += this.ring[(this.pos - i + WINDOW) % WINDOW] ** 2;
    if (Math.sqrt(e / this.hop) < SILENCE_RMS) {
      this.sounding = false;
      this.silent += HOP_S;
      if (this.silent >= SILENCE_RESET_S && this.heard > 0) this.reset();
      return;
    }
    this.sounding = true;
    this.silent = 0;
    if (this.filled < WINDOW * 0.6) return;

    const { re, im, mag } = this;
    re.fill(0); im.fill(0);
    for (let i = 0; i < WINDOW; i++) re[i] = this.ring[(this.pos + i) % WINDOW] * this.hann[i];
    fft(re, im);
    let top = 0;
    for (let k = 0; k < mag.length; k++) { mag[k] = Math.hypot(re[k], im[k]); if (mag[k] > top) top = mag[k]; }
    if (top <= 0) return;

    const keep = Math.exp(-HOP_S / MEMORY_S);
    for (let i = 0; i < 12 * FINE; i++) { this.chroma[i] *= keep; this.bass[i] *= keep; }
    this.tuneX *= keep; this.tuneY *= keep;
    for (let k = 0; k < mag.length; k++) this.power[k] = this.power[k] * keep + mag[k] * mag[k];
    this.heard += HOP_S;

    this.collect(28, 160, true);
    this.collect(80, 1000, false);
    this.decide();
  }

  /** Add spectral peaks between lo and hi Hz to the bass or harmony tally. */
  collect(lo, hi, isBass) {
    const { mag } = this, hz = this.rate / FFT_SIZE;
    const a = Math.max(4, Math.floor(lo / hz)), b = Math.min(mag.length - 5, Math.ceil(hi / hz));
    let top = 0;
    for (let k = a; k <= b; k++) if (mag[k] > top) top = mag[k];
    if (top <= 0) return;
    const add = new Float64Array(12 * FINE);
    let total = 0;
    for (let k = a; k <= b; k++) {
      const m = mag[k];
      if (m < top * 0.06 || m < mag[k - 1] || m <= mag[k + 1]) continue;
      // A held note is a narrow spike; a kick drum is a wide hump. Favour spikes.
      const side = (mag[k - 8 < 0 ? 0 : k - 8] + mag[Math.min(mag.length - 1, k + 8)]) / 2;
      const spike = 1 - Math.min(1, side / m);
      if (spike < 0.25) continue;
      const l = Math.log(mag[k - 1] + 1e-12), c = Math.log(m), r = Math.log(mag[k + 1] + 1e-12);
      const f = (k + (0.5 * (l - r)) / (l - 2 * c + r || 1)) * hz;
      const semis = 12 * Math.log2(f / 16.3516);
      let w = Math.sqrt(m / top) * spike * spike;
      if (isBass) w *= f < 100 ? 1 : 100 / f; // upper bass is often overtones
      else {
        const off = (semis - Math.round(semis)) * 2 * Math.PI;
        this.tuneX += w * Math.cos(off); this.tuneY += w * Math.sin(off);
      }
      add[((Math.round(semis * FINE) % (12 * FINE)) + 12 * FINE) % (12 * FINE)] += w;
      total += w;
    }
    if (total <= 0) return;
    const tally = isBass ? this.bass : this.chroma;
    const vol = isBass ? Math.min(1, total) : 1;
    for (let i = 0; i < add.length; i++) tally[i] += (add[i] / total) * vol;
  }

  /** How far the recording sits from A = 440 tuning. */
  tuningCents() {
    const r = Math.hypot(this.tuneX, this.tuneY);
    if (this.heard < 2 || r === 0) return 0;
    return (Math.atan2(this.tuneY, this.tuneX) / (2 * Math.PI)) * 100;
  }

  /** Fine tally -> 12 notes, allowing for the recording's tuning. */
  fold(fine) {
    const out = new Float64Array(12), shift = this.tuningCents() / 100;
    for (let i = 0; i < fine.length; i++) {
      const at = i / FINE - shift, near = Math.round(at), d = at - near;
      out[((near % 12) + 12) % 12] += fine[i] * Math.exp(-(d * d) / 0.08);
    }
    return out;
  }

  scores() {
    const chroma = this.fold(this.chroma), low = this.fold(this.bass);
    const bassTop = Math.max(...low, 1e-9);
    return Array.from({ length: 12 }, (_, t) => {
      const major = correlate(chroma, MAJOR, t), minor = correlate(chroma, MINOR, t);
      // Bass on the fifth also points at this root.
      const bass = (low[t] + 0.5 * low[(t + 7) % 12]) / (1.5 * bassTop);
      return { pitchClass: t, mode: major >= minor ? "major" : "minor", score: 0.5 * Math.max(major, minor) + 0.5 * bass };
    });
  }

  decide() {
    const all = this.scores();
    const ranked = all.slice().sort((x, y) => y.score - x.score);
    const best = ranked[0];
    const ready = this.heard >= SURE_BY_S;

    if (!this.current || this.fresh) {
      if (ready) { this.current = best; this.fresh = false; this.rivalFor = 0; this.answers++; }
      return;
    }
    const held = all[this.current.pitchClass];
    if (best.pitchClass === held.pitchClass) { this.rivalFor = 0; this.current = best; return; }
    // Do not chase every chord: a rival must stay clearly ahead for a while.
    const early = this.heard < SECOND_THOUGHTS_S;
    this.rivalFor = best.score - held.score > (early ? 0.05 : SWITCH_MARGIN) ? this.rivalFor + HOP_S : 0;
    if (this.rivalFor >= (early ? 3 : SWITCH_AFTER_S)) { this.current = best; this.rivalFor = 0; this.answers++; }
  }

  bandPower(lo, hi) {
    const hz = this.rate / FFT_SIZE;
    let p = 0;
    for (let k = Math.max(1, Math.round(lo / hz)); k <= hi / hz && k < this.power.length; k++) p += this.power[k];
    return p;
  }

  /** 0..1: is there real content in the octave around `root`, next to the one above? */
  subPresence(root) {
    if (this.heard < 2) return 1;
    const low = this.bandPower(root / Math.SQRT2, root * Math.SQRT2);
    const high = this.bandPower(root * Math.SQRT2, root * 2 * Math.SQRT2);
    return smoothstep(-24, -9, 10 * Math.log10((low + 1e-12) / (high + 1e-12)));
  }

  /** 0..1: how much the bassline uses the tritone of `pitchClass`. */
  tritoneUse(pitchClass) {
    const low = this.fold(this.bass), top = Math.max(...low);
    return top > 0 ? smoothstep(0.35, 0.8, low[(pitchClass + 6) % 12] / top) : 0;
  }
}
