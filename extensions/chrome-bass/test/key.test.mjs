import test from "node:test";
import assert from "node:assert/strict";
import { track, name } from "./helpers.mjs";
import { song, SR } from "./songs.mjs";

test("recordings tuned 35 cents off are still right, and the offset is found", () => {
  for (const cents of [-35, 35]) {
    const tr = track(song({ tonic: 9, mode: "minor", cents }));
    assert.equal(name(tr), "A");
    assert.ok(Math.abs(tr.tuningCents() - cents) < 12, `${tr.tuningCents()} vs ${cents}`);
  }
});

test("a new song after a gap is picked up; a short pause keeps the answer", () => {
  const tr = track(song({ tonic: 0, mode: "vampMinor" }));
  assert.equal(name(tr), "C");
  track(new Float32Array(SR * 3), tr);
  assert.equal(name(tr), "C", "held through silence");
  track(song({ tonic: 5, mode: "vampMinor" }), tr);
  assert.equal(name(tr), "F");
});

test("a new song without a gap is picked up within 30 s", () => {
  const tr = track(song({ tonic: 0, mode: "vampMinor", secs: 20 }));
  track(song({ tonic: 6, mode: "vampMinor", secs: 30 }), tr);
  assert.equal(name(tr), "F#");
});

test("knows when a song has no sub-bass", () => {
  const f0 = 32.7;
  const deep = track(song({ tonic: 0, mode: "vampMinor", drums: false, bassOctave: 24 })); // C1
  const high = track(song({ tonic: 0, mode: "vampMinor", drums: false, bassOctave: 36 })); // C2
  assert.ok(deep.subPresence(f0) > 0.9, `deep ${deep.subPresence(f0)}`);
  assert.ok(high.subPresence(f0) < 0.3, `high ${high.subPresence(f0)}`);
});

test("silence and noise do not crash it", () => {
  const tr = track(new Float32Array(SR * 4));
  assert.equal(tr.current, null);
  track(Float32Array.from({ length: SR * 12 }, () => Math.random() - 0.5), tr);
});
