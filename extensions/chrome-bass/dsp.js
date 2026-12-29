// ChromeBass audio engine. Pure maths with no Web Audio or chrome.* calls, so the
// same file runs in the AudioWorklet and in Node (see test/).
//
//   input -> 20 Hz high-pass + shaping dips = base
//   base  -> two bells on the root          = base + boost
//   output = clipper(trim * (base + g * boost))
//
// The limiter (g) only ever turns down `boost`, which is low frequencies by
// construction, so mids and highs keep their dynamics. The clipper is optional.

export const dbToLin = (db) => Math.pow(10, db / 20);
export const linToDb = (x) => 20 * Math.log10(Math.max(x, 1e-9));
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

export const CEILING = dbToLin(-0.3);
const SUBSONIC_HZ = 20;
const Q_BOOST = 1.4;
const Q_CUT = 9; // narrow: the fifth is only a semitone away from the tritone
const SECOND_BELL_MAX_HZ = 170; // above this a bell sounds like mud, not bass

// ---------------------------------------------------------------- filters

/** RBJ cookbook coefficients, normalised so a0 = 1. */
export function biquadCoefs(type, freq, q, gainDb, sampleRate) {
  const w = (2 * Math.PI * clamp(freq, 5, sampleRate * 0.45)) / sampleRate;
  const cos = Math.cos(w);
  const alpha = Math.sin(w) / (2 * q);
  let b0, b1, b2, a0, a1, a2;
  if (type === "peaking") {
    const A = Math.pow(10, gainDb / 40);
    b0 = 1 + alpha * A; b1 = -2 * cos; b2 = 1 - alpha * A;
    a0 = 1 + alpha / A; a1 = -2 * cos; a2 = 1 - alpha / A;
  } else {
    const s = type === "highpass" ? 1 : -1;
    b1 = -s * (1 + s * cos);
    b0 = b2 = Math.abs(b1) / 2;
    a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
  }
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}

export function responseDb([b0, b1, b2, a1, a2], freq, sampleRate) {
  const w = (2 * Math.PI * freq) / sampleRate;
  const c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const num = (b0 + b1 * c1 + b2 * c2) ** 2 + (b1 * s1 + b2 * s2) ** 2;
  const den = (1 + a1 * c1 + a2 * c2) ** 2 + (a1 * s1 + a2 * s2) ** 2;
  return 10 * Math.log10(Math.max(num / den, 1e-12));
}

class Biquad {
  constructor() {
    this.c = [1, 0, 0, 0, 0];
    this.z = [0, 0, 0, 0]; // two state values per channel
  }
  run(x, ch) {
    const c = this.c, z = this.z, i = ch * 2;
    const y = c[0] * x + z[i];
    z[i] = c[1] * x - c[3] * y + z[i + 1];
    z[i + 1] = c[2] * x - c[4] * y;
    return y;
  }
}

// ---------------------------------------------------------------- tuning

/**
 * Lowest octave of a pitch class the listener's speakers can play.
 * C with a 30 Hz floor is 32.7 Hz; with a 45 Hz floor it is 65.4 Hz.
 */
export function fundamentalFor(pitchClass, floorHz, tuningCents = 0) {
  let f = 16.3516 * Math.pow(2, (pitchClass + tuningCents / 100) / 12); // C0
  while (f < floorHz) f *= 2;
  return f;
}

/**
 * Decide the EQ. `root` is null until a key is known: then it is one broad bell
 * and no cuts, which is safe in any key.
 * `subPresence` (0..1): how much of the music really lives in the lowest octave.
 * `tritoneUse` (0..1): how much the bassline plays the note we want to cut.
 */
export function planBands({ root, floorHz, boostDb, subPresence = 1, tritoneUse = 0 }, sampleRate = 48000) {
  const off = (freq) => ({ freq, q: Q_CUT, gainDb: 0 });
  if (!root) {
    const f = floorHz * 1.6;
    return {
      highpassHz: SUBSONIC_HZ,
      bells: [{ freq: f, q: 0.8, gainDb: boostDb }, { freq: f * 2, q: Q_BOOST, gainDb: 0 }],
      cuts: [off(f * Math.SQRT2), off(f * 2 * Math.SQRT2)],
    };
  }
  // Boosting an octave the song never uses only adds rumble, so lean on the one above.
  const useSecond = root * 2 <= SECOND_BELL_MAX_HZ;
  const want1 = boostDb * (useSecond ? 0.25 + 0.75 * subPresence : 1);
  const want2 = useSecond ? boostDb * (1 - 0.4 * subPresence) : 0;
  const freqs = [root, root * 2];

  // Tritone = root * sqrt(2): in neither the major nor the minor scale. The dip only
  // takes back the boost that spills onto it. It never cuts the song itself (net 0 dB),
  // and it eases off if the song does lean on that note.
  const net = 0;
  const cutFreqs = freqs.map((f) => f * Math.SQRT2);
  const cutScale = 1 - clamp(tritoneUse, 0, 1);

  // Every filter leaks into its neighbours. Go round a few times so the finished
  // curve really hits the dB figures asked for.
  const g = [want1, want2], cut = [0, 0];
  const bellAt = (i, f) => responseDb(biquadCoefs("peaking", freqs[i], Q_BOOST, g[i], sampleRate), f, sampleRate);
  const cutAt = (i, f) => responseDb(biquadCoefs("peaking", cutFreqs[i], Q_CUT, cut[i], sampleRate), f, sampleRate);
  for (let n = 0; n < 10; n++) {
    for (let i = 0; i < 2; i++) {
      if (i === 1 && !useSecond) continue;
      const j = 1 - i;
      cut[i] = clamp((net - bellAt(0, cutFreqs[i]) - bellAt(1, cutFreqs[i]) - cutAt(j, cutFreqs[i])) * cutScale, -15, 0);
      g[i] = clamp((i ? want2 : want1) - bellAt(j, freqs[i]) - cutAt(0, freqs[i]) - cutAt(1, freqs[i]), 0, 18);
    }
  }
  const cuts = cutFreqs.map((freq, i) => ({ freq, q: Q_CUT, gainDb: cut[i] }));
  return {
    highpassHz: SUBSONIC_HZ,
    bells: freqs.map((freq, i) => ({ freq, q: Q_BOOST, gainDb: g[i] })),
    cuts,
  };
}

/** Response of the whole curve, for drawing. */
export function planResponseDb(plan, freq, sampleRate = 48000) {
  let db = responseDb(biquadCoefs("highpass", plan.highpassHz, Math.SQRT1_2, 0, sampleRate), freq, sampleRate);
  for (const b of [...plan.cuts, ...plan.bells]) {
    db += responseDb(biquadCoefs("peaking", b.freq, b.q, b.gainDb, sampleRate), freq, sampleRate);
  }
  return db;
}

// ---------------------------------------------------------------- dynamics

/**
 * Look-ahead gain: never above the smallest gain requested for the sample it is
 * applied to. Sliding minimum (with hold) -> smooth release -> moving average.
 */
class LookaheadGain {
  constructor(look, hold, releaseSamples) {
    this.look = look;
    this.win = look + 1 + hold;
    this.rel = 1 - Math.exp(-1 / releaseSamples);
    this.val = new Float64Array(this.win + 1);
    this.idx = new Float64Array(this.win + 1);
    this.head = 0; this.tail = 0; this.n = 0;
    this.env = 1;
    this.box = new Float64Array(look).fill(1);
    this.pos = 0;
    this.sum = look;
  }
  next(req) {
    const size = this.val.length;
    while (this.tail !== this.head) {
      const last = (this.tail + size - 1) % size;
      if (this.val[last] < req) break;
      this.tail = last;
    }
    this.val[this.tail] = req; this.idx[this.tail] = this.n;
    this.tail = (this.tail + 1) % size;
    if (this.idx[this.head] <= this.n - this.win) this.head = (this.head + 1) % size;
    this.n++;
    const min = this.val[this.head];
    this.env = Math.min(min, this.env + (min - this.env) * this.rel);
    this.sum += this.env - this.box[this.pos];
    this.box[this.pos] = this.env;
    if (++this.pos === this.look) {
      this.pos = 0;
      let s = 0; // re-add once per lap so rounding never accumulates
      for (let i = 0; i < this.look; i++) s += this.box[i];
      this.sum = s;
    }
    return this.sum / this.look;
  }
}

const LOOKAHEAD_S = 0.01;
const LIMITER_SHARE = dbToLin(-1.5); // peaks the limiter may take; the volume trim covers the rest
const LIMITER_SHARE_SETTLED = dbToLin(-4); // once settled, late peaks are the limiter's job, not the volume's
const LIMITER_FLOOR = dbToLin(-6); // never pull the boost out completely for one peak
const LATE_MARGIN = dbToLin(-1); // rare last dB: a brief dip instead of a new volume
const CLIPPER_DRIVE = dbToLin(3); // how far peaks may run into the clipper
const CLIP_KNEE = 0.7 * CEILING;
// The volume finds its level once and then sits still. It only creeps back up after
// half a minute of not needing the room (or at once for a new song, see settle()).
const TRIM_HOLD_S = 30;
const TRIM_UP_DB_PER_S = 0.2;
const TRIM_UP_SETTLING_DB_PER_S = 8;
const TRIM_DOWN_DB_PER_S = 18;

export class BassEngine {
  constructor(sampleRate) {
    this.sr = sampleRate;
    this.look = Math.round(LOOKAHEAD_S * sampleRate);
    this.hp = new Biquad();
    this.cuts = [new Biquad(), new Biquad()];
    this.bells = [new Biquad(), new Biquad()];
    this.boostGain = new LookaheadGain(this.look, Math.round(0.02 * sampleRate), 0.4 * sampleRate);
    this.safety = new LookaheadGain(this.look, 0, 0.08 * sampleRate);
    this.delay = Array.from({ length: 6 }, () => new Float64Array(this.look)); // dry, base, boost x2
    this.scratch = new Float64Array(6);
    this.dpos = 0;
    this.trimDb = 0;
    this.trim = 1;
    this.holdLeft = 0;
    this.settling = 0;
    this.recent = new Float64Array(30); // loudest need in each of the last 30 half seconds
    this.recentLate = new Float64Array(30);
    this.recentAt = 0;
    this.recentS = 0;
    this.limiter = true;
    this.clipper = false;
    this.glideS = 0.12;
    this.wet = 1;
    this.wetTarget = 1;
    this.cur = null;
    this.target = null;
    this.meter = { boostGain: 1, inPeak: 0, outPeak: 0, safety: 1, clip: 1 };
    this.setPlan(planBands({ root: null, floorHz: 30, boostDb: 0 }, sampleRate));
  }

  setProtection({ limiter, clipper }) { this.limiter = limiter; this.clipper = clipper; }

  /** `glideS`: quick when a control is moved, slow when a new song retunes it. */
  setPlan(plan, glideS = 0.12) {
    this.glideS = glideS;
    const flat = [Math.log(plan.highpassHz)];
    for (const b of [...plan.cuts, ...plan.bells]) flat.push(Math.log(b.freq), b.gainDb);
    this.qs = [...plan.cuts, ...plan.bells].map((b) => b.q);
    this.target = flat;
    if (!this.cur) { this.cur = flat.slice(); this.applyCoefs(); }
  }

  /** First guess for the trim, so the opening seconds are not spent finding it. */
  presetTrim(db) { this.trimDb = Math.min(0, db); this.trim = dbToLin(this.trimDb); }
  /** A control was moved: listen for a bar, then go straight to the new level. */
  settle() { this.holdLeft = 2.5; this.settling = 6; this.recent.fill(0); this.recentLate.fill(0); }
  setCompare(on) { this.wetTarget = on ? 0 : 1; }

  applyCoefs() {
    const c = this.cur;
    this.hp.c = biquadCoefs("highpass", Math.exp(c[0]), Math.SQRT1_2, 0, this.sr);
    [...this.cuts, ...this.bells].forEach((f, i) => {
      f.c = biquadCoefs("peaking", Math.exp(c[1 + 2 * i]), this.qs[i], c[2 + 2 * i], this.sr);
    });
  }

  glide(n) {
    const k = 1 - Math.exp(-n / (this.glideS * this.sr));
    let moving = false;
    for (let i = 0; i < this.cur.length; i++) {
      const d = this.target[i] - this.cur[i];
      if (Math.abs(d) > 1e-5) { this.cur[i] += d * k; moving = true; }
    }
    if (moving) this.applyCoefs();
  }

  /** Stereo in, stereo out, any block length. inR/outR may equal inL/outL for mono. */
  process(inL, inR, outL, outR) {
    const n = inL.length, C = this.clipper ? CEILING * CLIPPER_DRIVE : CEILING, share = this.limiter ? LIMITER_SHARE : 1, late = this.limiter ? LIMITER_SHARE_SETTLED : 1, margin = this.limiter ? LATE_MARGIN : 1, D = this.delay, m = this.meter;
    this.glide(n);
    const wetStep = 1 / (0.02 * this.sr);
    const trimTarget = dbToLin(this.trimDb);
    const trimK = 1 - Math.exp(-1 / (0.03 * this.sr));
    const cur = this.scratch;
    let need = 0, needLate = 0;
    for (let i = 0; i < n; i++) {
      let gReq = 1;
      this.trim += (trimTarget - this.trim) * trimK;
      const p = this.dpos;
      for (let ch = 0; ch < 2; ch++) {
        let x = ch ? inR[i] : inL[i];
        if (!(x > -8 && x < 8)) x = 0; // NaN or runaway input must not poison the filters
        const ax = Math.abs(x);
        if (ax > m.inPeak) m.inPeak = ax;
        const base1 = this.cuts[1].run(this.cuts[0].run(this.hp.run(x, ch), ch), ch);
        const boost1 = this.bells[1].run(this.bells[0].run(base1, ch), ch) - base1;
        const want = Math.max(Math.abs(base1), Math.abs(base1 + share * boost1));
        if (want > need) need = want;
        const wantLate = Math.max(Math.abs(base1), Math.abs(base1 + late * boost1)) * margin;
        if (wantLate > needLate) needLate = wantLate;
        const base = base1 * this.trim, boost = boost1 * this.trim;
        const ab = Math.abs(boost);
        if (ab > 1e-9) gReq = Math.min(gReq, Math.max(0, C - base * Math.sign(boost)) / ab);
        cur[ch] = x * this.trim; cur[2 + ch] = base; cur[4 + ch] = boost;
      }
      gReq = this.limiter ? Math.max(LIMITER_FLOOR, gReq) : 1;
      // Whatever the floor leaves over the ceiling is a short dip of the whole signal.
      const over = Math.max(Math.abs(cur[2]), Math.abs(cur[3]), Math.abs(cur[2] + gReq * cur[4]), Math.abs(cur[3] + gReq * cur[5]));
      const g = this.boostGain.next(gReq);
      const s = this.safety.next(this.limiter && over > C ? C / over : 1);
      if (g < m.boostGain) m.boostGain = g;
      if (s < m.safety) m.safety = s;
      if (this.wet !== this.wetTarget) {
        this.wet = this.wetTarget > this.wet ? Math.min(1, this.wet + wetStep) : Math.max(0, this.wet - wetStep);
      }
      for (let ch = 0; ch < 2; ch++) {
        let wet = s * (D[2 + ch][p] + g * D[4 + ch][p]);
        const aw = Math.abs(wet);
        if (this.clipper && aw > CLIP_KNEE) {
          const c = CLIP_KNEE + (CEILING - CLIP_KNEE) * Math.tanh((aw - CLIP_KNEE) / (CEILING - CLIP_KNEE));
          if (c / aw < m.clip) m.clip = c / aw;
          wet = Math.sign(wet) * c;
        }
        const y = clamp(this.wet * wet + (1 - this.wet) * D[ch][p], -1, 1);
        if (ch) outR[i] = y; else outL[i] = y;
        const ay = Math.abs(y);
        if (ay > m.outPeak) m.outPeak = ay;
      }
      for (let k = 0; k < 6; k++) D[k][p] = cur[k];
      this.dpos = p + 1 === this.look ? 0 : p + 1;
    }
    this.updateTrim(need, needLate, n / this.sr);
  }

  /** Slow, whole-signal level: quick to make room, then holds, then creeps back. */
  updateTrim(need, needLate, dt) {
    const top = linToDb(this.clipper ? CEILING * CLIPPER_DRIVE : CEILING);
    if (this.settling > 0) this.settling -= dt;
    this.recentS += dt;
    if (this.recentS >= 0.5) { this.recentS = 0; this.recentAt = (this.recentAt + 1) % this.recent.length; this.recent[this.recentAt] = this.recentLate[this.recentAt] = 0; }
    if (this.settling < 5.4) { // not while the filters are still moving to the new setting
      this.recent[this.recentAt] = Math.max(this.recent[this.recentAt], need);
      this.recentLate[this.recentAt] = Math.max(this.recentLate[this.recentAt], needLate);
    }
    const upDb = Math.min(0, top - linToDb(Math.max(1e-6, ...this.recent))); // room left by the loudest recent peak
    const downDb = this.settling > 0 ? upDb : Math.min(0, top - linToDb(Math.max(1e-6, ...this.recentLate)));
    if (downDb < this.trimDb) {
      this.trimDb = Math.max(downDb, this.trimDb - TRIM_DOWN_DB_PER_S * dt);
      if (this.settling <= 0) this.holdLeft = TRIM_HOLD_S;
    } else if (this.holdLeft > 0) {
      this.holdLeft -= dt;
    } else if (need > 1e-4) { // do not creep up during silence
      this.trimDb = Math.max(this.trimDb, Math.min(upDb, this.trimDb + (this.settling > 0 ? TRIM_UP_SETTLING_DB_PER_S : TRIM_UP_DB_PER_S) * dt));
    }
  }

  takeMeter() {
    const m = this.meter;
    this.meter = { boostGain: 1, inPeak: 0, outPeak: 0, safety: 1, clip: 1 };
    return { ...m, trimDb: linToDb(this.trim) };
  }
}

// ---------------------------------------------------------------- analysis feed

/** Mono, low-passed, about 3 kHz copy of the input for the key detector. */
export class Decimator {
  constructor(sampleRate) {
    this.factor = Math.max(1, Math.round(sampleRate / 3000));
    this.rate = sampleRate / this.factor;
    this.lp = [0.5098, 0.6013, 0.9, 2.5629].map((q) => { // 8th-order Butterworth
      const f = new Biquad();
      f.c = biquadCoefs("lowpass", 1000, q, 0, sampleRate);
      return f;
    });
    this.phase = 0;
  }
  /** Calls emit(sample) at the reduced rate. */
  process(inL, inR, emit) {
    for (let i = 0; i < inL.length; i++) {
      let x = (inL[i] + inR[i]) * 0.5;
      if (!(x > -8 && x < 8)) x = 0;
      for (const f of this.lp) x = f.run(x, 0);
      if (++this.phase >= this.factor) { this.phase = 0; emit(x); }
    }
  }
}
