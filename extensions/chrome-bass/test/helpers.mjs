import { Decimator } from "../dsp.js";
import { KeyTracker, NOTE_NAMES } from "../key-tracker.js";
import { song, SR } from "./songs.mjs";
import assert from "node:assert/strict";

export function track(x, tr, onFrame, sr = SR) {
  const dec = new Decimator(sr);
  tr = tr || new KeyTracker(dec.rate);
  const buf = [];
  dec.process(x, x, (v) => buf.push(v));
  for (let i = 0; i < buf.length; i += 256) if (tr.push(buf.slice(i, i + 256)) && onFrame) onFrame(i / dec.rate, tr);
  return tr;
}
export const name = (tr) => (tr.current ? NOTE_NAMES[tr.current.pitchClass] : "none");

export function allKeys(mode) {
  const wrong = [];
  for (let k = 0; k < 12; k++) {
    let first = null;
    const tr = track(song({ tonic: k, mode, secs: 14, seed: k + 1, sr: 24000 }), null, (t, x) => { if (first === null && x.current) first = t; }, 24000);
    const got = tr.current?.pitchClass, low = tr.fold(tr.bass);
    const right = got === k || (mode === "ambiguous" && got === (k + 3) % 12);
    if (!right) wrong.push(`${NOTE_NAMES[k]} heard as ${name(tr)}`);
    assert.ok(low[got] > 0.5 * Math.max(...low), "must boost a note the bass really plays");
    assert.ok(first < 11, `took ${first}s`);
  }
  assert.deepEqual(wrong, []);
}
