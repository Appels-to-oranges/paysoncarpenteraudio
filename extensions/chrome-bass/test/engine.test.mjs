import test from "node:test";
import assert from "node:assert/strict";
import { BassEngine, CEILING, fundamentalFor, linToDb, planBands, planResponseDb } from "../dsp.js";
import { song, SR } from "./songs.mjs";

export function run(x, plan, { trimDb, protection, block = 128, sr = SR } = {}) {
  const e = new BassEngine(sr), y = new Float32Array(x.length), meters = [];
  if (plan) { e.setPlan(plan); e.cur = e.target.slice(); e.applyCoefs(); }
  if (protection) e.setProtection(protection);
  if (trimDb != null) e.presetTrim(trimDb);
  for (let i = 0; i + block <= x.length; i += block) {
    const a = x.subarray(i, i + block), o = y.subarray(i, i + block);
    e.process(a, a, o, new Float32Array(block));
    if ((i / block) % 40 === 0) meters.push(e.takeMeter());
  }
  return { y, e, meters };
}
const peak = (x, a = 0) => { let p = 0; for (let i = a; i < x.length; i++) p = Math.max(p, Math.abs(x[i])); return p; };
const sine = (f, amp, secs) => Float32Array.from({ length: secs * SR }, (_, i) => amp * Math.sin((2 * Math.PI * f * i) / SR));
const C = planBands({ root: 32.703, floorHz: 30, boostDb: 9 });

test("roots land in the lowest octave the speakers can play", () => {
  const f = (pc, floor) => +fundamentalFor(pc, floor).toFixed(1);
  assert.equal(f(0, 30), 32.7); assert.equal(f(0, 45), 65.4); assert.equal(f(4, 30), 41.2);
  assert.equal(f(9, 30), 55); assert.equal(f(11, 30), 30.9); assert.equal(f(0, 80), 130.8);
});

test("curve for C: boosts 32.7 and 65.4, dips at F#, leaves mids and highs alone", () => {
  assert.ok(Math.abs(planResponseDb({ ...C, highpassHz: 1 }, 32.7) - 9) < 0.6);
  assert.ok(planResponseDb(C, 65.4) > 5);
  for (const f of [46.25, 92.5]) assert.ok(Math.abs(planResponseDb(C, f)) < 0.5, `F# stays flat: ${planResponseDb(C, f)}`);
  for (let f = 28; f < 2000; f *= 1.01) assert.ok(planResponseDb(C, f) > -1.2, `never cuts the song: ${f.toFixed(0)} Hz ${planResponseDb(C, f)}`);
  assert.ok(planResponseDb(C, 49) > planResponseDb(C, 46.25) + 1.5, "the fifth survives the cut");
  for (const f of [500, 1000, 5000, 12000]) assert.ok(Math.abs(planResponseDb(C, f)) < 0.35, `${f}: ${planResponseDb(C, f)}`);
});

test("the running filters match the drawn curve", () => {
  for (const f of [32.7, 46.25, 65.4, 200, 1000]) {
    const { y } = run(sine(f, 0.02, 4), C);
    const got = linToDb(peak(y, SR * 2) / 0.02);
    assert.ok(Math.abs(got - planResponseDb(C, f)) < 0.3, `${f} Hz: ${got} vs ${planResponseDb(C, f)}`);
  }
});

test("never clips, whatever comes in", () => {
  const noise = Float32Array.from({ length: SR * 3 }, () => Math.sign(Math.random() - 0.5));
  const sq = Float32Array.from({ length: SR * 3 }, (_, i) => (Math.sin((2 * Math.PI * 32.7 * i) / SR) > 0 ? 1 : -1));
  const big = planBands({ root: 32.703, floorHz: 30, boostDb: 15 });
  for (const x of [noise, sq, sine(65.4, 1, 3), song({ secs: 6, peak: 1 })]) {
    const { y } = run(x, big); // starts with no trim at all: the hardest moment
    assert.ok(peak(y) <= CEILING + 1e-6, `peak ${linToDb(peak(y))} dB`);
  }
});

test("bass pressure does not turn the highs down", () => {
  // Quiet 6 kHz tone under pumping full-scale bass; its level must stay steady.
  const n = SR * 22, x = new Float32Array(n);
  for (let i = 0; i < n; i++) { const t = i / SR; x[i] = 0.05 * Math.sin(2 * Math.PI * 6000 * t) + 0.9 * Math.sin(2 * Math.PI * 65.4 * t) * Math.exp(-((t * 2) % 1) * 5) * Math.min(1, ((t * 2) % 1) * 60); }
  const { y, meters } = run(x, C, { trimDb: -1 });
  const lv = [];
  for (let s = SR * 16; s + 2400 < n; s += 2400) { let re = 0, im = 0; for (let i = 0; i < 2400; i++) { const v = y[s + i] * (1 - Math.cos((2 * Math.PI * i) / 2400)); re += v * Math.cos((2 * Math.PI * 6000 * i) / SR); im += v * Math.sin((2 * Math.PI * 6000 * i) / SR); } lv.push(linToDb(Math.hypot(re, im))); }
  const held = Math.min(...meters.filter((_, i) => i * 40 * 128 > SR * 16).map((m) => m.boostGain));
  assert.ok(held < 0.97, `the bass limiter must be working during the test (lowest gain ${held.toFixed(2)})`);
  const swing = Math.max(...lv) - Math.min(...lv);
  assert.ok(swing < 0.5, `highs moved ${swing.toFixed(2)} dB`);
});

test("quiet audio is boosted without losing any level", () => {
  const { e } = run(song({ secs: 8, peak: 0.2 }), C);
  assert.ok(e.trimDb > -0.01);
});

test("bad input (NaN, infinity) does not break it for good", () => {
  const x = sine(100, 0.3, 2); x[5000] = NaN; x[5001] = Infinity;
  const { y } = run(x, C);
  assert.ok(y.every(Number.isFinite)); assert.ok(peak(y, SR) > 0.2);
});

test("compare plays the untouched signal at the matched level", () => {
  const x = song({ secs: 6 }), e = new BassEngine(SR), y = new Float32Array(x.length);
  e.setPlan(C); e.presetTrim(-6); e.setCompare(true);
  for (let i = 0; i + 128 <= x.length; i += 128) e.process(x.subarray(i, i + 128), x.subarray(i, i + 128), y.subarray(i, i + 128), new Float32Array(128));
  // Over 5 ms the trim is constant, so output must be a pure scaled copy of input.
  for (let s = x.length - SR; s < x.length - 1024; s += 240) {
    let xy = 0, xx = 0, err = 0;
    for (let i = s; i < s + 240; i++) { xy += y[i] * x[i - e.look]; xx += x[i - e.look] ** 2; }
    if (xx < 1e-3) continue;
    const g = xy / xx;
    for (let i = s; i < s + 240; i++) err += (y[i] - g * x[i - e.look]) ** 2;
    assert.ok(10 * Math.log10(err / (g * g * xx)) < -50, "not a clean copy");
    assert.ok(Math.abs(linToDb(g) - e.trimDb) < 1.5, `level ${linToDb(g)} vs trim ${e.trimDb}`);
  }
});

test("changing key or boost mid-song does not click", () => {
  const x = sine(300, 0.3, 3), e = new BassEngine(SR), y = new Float32Array(x.length);
  e.setPlan(C);
  for (let i = 0; i + 128 <= x.length; i += 128) {
    if (i === 128 * 500) e.setPlan(planBands({ root: 55, floorHz: 30, boostDb: 12 }));
    e.process(x.subarray(i, i + 128), x.subarray(i, i + 128), y.subarray(i, i + 128), new Float32Array(128));
  }
  let jump = 0; for (let i = SR / 2; i < x.length - 256; i++) jump = Math.max(jump, Math.abs(y[i] - 2 * y[i - 1] + y[i - 2]));
  assert.ok(jump < 0.3 * (2 * Math.PI * 300 / SR) ** 2 * 1.6, `jump ${jump}`);
});

test("turning the boost down gives the level back within a few seconds", () => {
  const x = song({ secs: 14 }), e = new BassEngine(SR), y = new Float32Array(x.length);
  e.setPlan(planBands({ root: 32.703, floorHz: 30, boostDb: 15 }));
  let low;
  for (let i = 0; i + 128 <= x.length; i += 128) {
    if (Math.floor(i / 128) === Math.floor((6 * SR) / 128)) { low = e.trimDb; e.setPlan(planBands({ root: 32.703, floorHz: 30, boostDb: 0 })); e.settle(); }
    e.process(x.subarray(i, i + 128), x.subarray(i, i + 128), y.subarray(i, i + 128), new Float32Array(128));
  }
  assert.ok(low < -2.5, `trim while boosted ${low}`);
  assert.ok(e.trimDb > low + 1, `${low} -> ${e.trimDb}`);
});

test("the clipper keeps peaks under the ceiling, with or without the limiter, and is louder", () => {
  const x = song({ secs: 10 }), big = planBands({ root: 32.703, floorHz: 30, boostDb: 12 });
  for (const limiter of [true, false]) {
    const plain = run(x, big, { protection: { limiter, clipper: false } });
    const { y, e, meters } = run(x, big, { protection: { limiter, clipper: true } });
    assert.ok(peak(y) <= CEILING + 1e-6);
    assert.ok(e.trimDb > plain.e.trimDb + 1.5, `${e.trimDb} vs ${plain.e.trimDb}`);
    assert.ok(meters.some((m) => m.clip < 0.95), "it was clipping");
  }
});

test("with both off nothing is limited or shaped once the volume has settled", () => {
  const { y, meters } = run(song({ secs: 20 }), C, { protection: { limiter: false, clipper: false } });
  assert.ok(meters.every((m) => m.boostGain === 1 && m.clip === 1));
  // The chords repeat every 9.6 s, so by then the volume has met every peak.
  assert.ok(peak(y, SR * 10) <= CEILING + 0.03, `${peak(y, SR * 10)}`);
});

test("volume holds still through a song", () => {
  const { meters } = run(song({ secs: 24 }), C);
  const t = meters.filter((_, i) => i * 40 * 128 > SR * 8).map((m) => m.trimDb);
  assert.ok(Math.max(...t) - Math.min(...t) < 0.5, `moved ${Math.max(...t) - Math.min(...t)} dB`);
});

test("one peak never empties the boost, and finding the key does not bump the volume", () => {
  const x = song({ secs: 24 }), e = new BassEngine(SR), b = new Float32Array(128), trims = [];
  e.presetTrim(-2);
  e.setPlan(planBands({ root: null, floorHz: 30, boostDb: 6 }));
  for (let i = 0, k = 0; i + 128 <= x.length; i += 128, k++) {
    if (k === 3000) e.setPlan(planBands({ root: 32.703, floorHz: 30, boostDb: 6 }), 1);
    e.process(x.subarray(i, i + 128), x.subarray(i, i + 128), b, new Float32Array(128));
    if (k % 40 === 0) { const m = e.takeMeter(); assert.ok(m.boostGain > 0.49, `${m.boostGain}`); trims.push(m.trimDb); }
  }
  for (let i = 1; i < trims.length; i++) assert.ok(trims[i] <= trims[i - 1] + 0.05, "volume rose mid-song");
});

test("turning the boost down brings the volume back within a few seconds", () => {
  const x = song({ secs: 24 }), e = new BassEngine(SR), b = new Float32Array(128);
  e.setPlan(planBands({ root: 32.703, floorHz: 30, boostDb: 15 }));
  let before;
  for (let i = 0, k = 0; i + 128 <= x.length; i += 128, k++) {
    if (k === 4500) { before = e.trimDb; e.setPlan(planBands({ root: 32.703, floorHz: 30, boostDb: 3 })); e.settle(); }
    if (k === 7000) assert.ok(e.trimDb > before + 2, `${before} -> ${e.trimDb}`);
    e.process(x.subarray(i, i + 128), x.subarray(i, i + 128), b, new Float32Array(128));
  }
});
