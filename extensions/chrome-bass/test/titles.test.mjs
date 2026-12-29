import test from "node:test";
import assert from "node:assert/strict";
import { TitleWatch } from "../titles.js";

test("a new title is a new song; counters, play symbols and scrolling are not", () => {
  const w = new TitleWatch("Song One - YouTube");
  assert.equal(w.update("(3) Song One - YouTube", 0), false);
  assert.equal(w.update("▶ Song One - YouTube", 0), false);
  assert.equal(w.update("One - YouTube Song ", 0), false);
  assert.equal(w.update("(3) Song Two - YouTube", 0), true);
  assert.equal(w.update("(3) Song Two - YouTube", 0), false);
  assert.equal(w.update("夜に駆ける - YouTube", 0), true);
});

test("an animated title stops counting, quick skipping does not", () => {
  const w = new TitleWatch("a"); let hits = 0;
  for (let i = 0; i < 100; i++) hits += w.update(`frame ${i}`, i * 300);
  assert.ok(hits <= 10, `${hits}`);
  const s = new TitleWatch("a");
  for (let i = 0; i < 20; i++) assert.equal(s.update(`song ${i}`, i * 2000), true);
});

test("losing sight of the title counts once", () => {
  const w = new TitleWatch("a");
  assert.equal(w.canSee, true);
  assert.equal(w.update(null, 0), true);
  assert.equal(w.update(undefined, 0), false);
  assert.equal(w.canSee, false);
});
