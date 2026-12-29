// Decides from a tab's title whether a different song has started.

const BUSY_CHANGES = 10, BUSY_MS = 12000;

/** Same letters = same song: ignores "(3)" counters, play symbols and scrolling titles. */
const keyOf = (title) => [...title.replace(/^\s*\(\d+\+?\)/, "").toLowerCase()].filter((c) => /[\p{L}\p{N}]/u.test(c)).sort().join("");

export class TitleWatch {
  /** `title` may be null: Chrome does not always let us see it. */
  constructor(title = null) {
    this.key = title ? keyOf(title) : null;
    this.changes = [];
  }

  get canSee() { return this.key != null; }

  /** Returns true when the title says this is a different song or page. */
  update(title, now = Date.now()) {
    const key = title ? keyOf(title) : null;
    if (key === this.key) return false;
    this.key = key;
    this.changes = this.changes.filter((t) => now - t < BUSY_MS);
    this.changes.push(now);
    return this.changes.length <= BUSY_CHANGES; // faster than anyone skips: an animated title
  }
}
