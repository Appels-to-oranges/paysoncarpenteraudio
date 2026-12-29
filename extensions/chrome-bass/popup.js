import { planBands, planResponseDb } from "./dsp.js";
import { NOTE_NAMES } from "./key-tracker.js";

const VIEW_MIN = 20, VIEW_MAX = 400; // same range as the spectrum from offscreen.js
const STORE = "chromeBass";
const DEFAULTS = { on: true, boostDb: 6, floorHz: 30, limiter: true, clipper: false, auto: false, advanced: false };

const $ = (id) => document.getElementById(id);
const ui = Object.fromEntries(["power", "error", "main", "tuning", "auto", "advanced", "chart", "boost", "boost-value", "limiter", "clipper", "relisten", "levels", "compare"].map((id) => [id, $(id)]));

const marks = [...document.querySelectorAll("[data-db]")];
for (const m of marks) m.style.setProperty("--at", m.dataset.db / 15);

let settings = { ...DEFAULTS };
let tabId = null;
let port = null;
let last = { running: false };
let worst = { limit: 0, clip: 0 }; // since the readout last changed
let readoutAt = 0;

// ------------------------------------------------------------------ settings

function readStored(raw) {
  const s = { ...DEFAULTS, ...(raw && typeof raw === "object" ? raw : {}) };
  s.boostDb = Math.max(0, Math.min(15, Number(s.boostDb) || 0));
  if (![30, 45, 80].includes(s.floorHz)) s.floorHz = 30;
  delete s.root; // from 1.0, which had a key menu
  s.limiter = s.limiter !== false;
  s.clipper = s.clipper === true;
  s.auto = s.auto === true;
  s.advanced = s.advanced === true;
  s.on = s.on !== false;
  return s;
}

const forEngine = () => ({ boostDb: settings.boostDb, floorHz: settings.floorHz, limiter: settings.limiter, clipper: settings.clipper, auto: settings.auto });

function change(patch) {
  settings = { ...settings, ...patch };
  chrome.storage.local.set({ [STORE]: settings });
  port?.postMessage({ settings: forEngine() });
  showSettings();
  if (!last.running) show(last);
}

function showSettings() {
  ui.boost.value = settings.boostDb;
  ui["boost-value"].textContent = `${settings.boostDb} dB`;
  ui.auto.checked = settings.auto;
  ui.relisten.hidden = !settings.auto;
  marks.forEach((m) => m.setAttribute("aria-pressed", String(Number(m.dataset.db) === settings.boostDb)));
  ui.limiter.checked = settings.limiter;
  ui.clipper.checked = settings.clipper;
  document.querySelectorAll('input[name="floor"]').forEach((r) => { r.checked = Number(r.value) === settings.floorHz; });
}

// ------------------------------------------------------------------ on / off

const ask = (msg) => chrome.runtime.sendMessage({ to: "background", ...msg });

function connect() {
  port = chrome.runtime.connect({ name: "view" });
  port.onMessage.addListener(show);
  port.onDisconnect.addListener(() => { void chrome.runtime.lastError; port = null; show({ running: false }); });
}

async function turn(on) {
  ui.power.disabled = true;
  ui.error.hidden = true;
  try {
    const res = on ? await ask({ type: "start", tabId, settings: forEngine() }) : await ask({ type: "stop" });
    if (!res?.ok) throw new Error(res?.error || "Something went wrong. Try again.");
    if (on) { if (!port) connect(); port.postMessage({ settings: forEngine() }); }
    else { port?.disconnect(); port = null; show({ running: false }); }
  } catch (err) {
    ui.error.textContent = err.message;
    ui.error.hidden = false;
    show({ running: false });
  } finally {
    ui.power.disabled = false;
  }
}

// ------------------------------------------------------------------ display

const noteAt = (hz) => {
  const n = Math.round(12 * Math.log2(hz / 16.3516));
  return NOTE_NAMES[((n % 12) + 12) % 12] + Math.floor(n / 12);
};
const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };

function show(frame) {
  last = frame;
  const { running, pitchClass } = frame;
  const known = running && settings.auto && pitchClass != null;
  ui.power.setAttribute("aria-checked", String(running));
  ui.main.classList.toggle("off", !running);
  ui.compare.disabled = ui.relisten.disabled = !running;

  if (!settings.auto) setText(ui.tuning, "Off: same boost for every song");
  else if (!running) setText(ui.tuning, "Boosts the notes this song is built on");
  else if (known) setText(ui.tuning, `Tuned to ${NOTE_NAMES[pitchClass]} ${frame.mode === "minor" ? "minor" : "major"}`);
  else setText(ui.tuning, frame.hearing ? "Listening for the key…" : "Waiting for sound");
  if (!running) setText(ui.levels, "");
  if (running && frame.meter) {
    const lost = (g) => Math.min(15, -20 * Math.log10(Math.max(g, 1e-3)));
    worst.limit = Math.max(worst.limit, lost(frame.meter.boostGain));
    worst.clip = Math.max(worst.clip, lost(frame.meter.clip));
    if (Date.now() - readoutAt > 1000) { // once a second is readable; every frame is not
      const active = [];
      if (settings.limiter && worst.limit > 0.3) active.push(`limiter ${worst.limit.toFixed(1)} dB`);
      if (settings.clipper && worst.clip > 0.1) active.push(`clipper ${worst.clip.toFixed(1)} dB`);
      const volume = `Volume ${Math.min(0, frame.meter.trimDb).toFixed(1).replace("-0.0", "0.0").replace("-", "−")} dB`;
      setText(ui.levels, [volume, active.length ? "On peaks: " + active.join(", ") : ""].join("\n"));
      worst = { limit: 0, clip: 0 };
      readoutAt = Date.now();
    }
  }
  draw();
}

const W = 348, H = 116, PAD = { l: 30, r: 6, t: 8, b: 18 };
const DB_TOP = 17, DB_BOTTOM = -12;
const x = (f) => PAD.l + (Math.log(f / VIEW_MIN) / Math.log(VIEW_MAX / VIEW_MIN)) * (W - PAD.l - PAD.r);
const y = (db) => PAD.t + ((DB_TOP - Math.max(DB_BOTTOM, Math.min(DB_TOP, db))) / (DB_TOP - DB_BOTTOM)) * (H - PAD.t - PAD.b);

const scale = Math.max(2, Math.ceil(window.devicePixelRatio || 1));
ui.chart.width = W * scale; ui.chart.height = H * scale;
const g = ui.chart.getContext("2d");

function spectrumShape(data, fill) {
  const floor = H - PAD.b, top = PAD.t;
  g.beginPath(); g.moveTo(PAD.l, floor);
  data.forEach((db, i) => {
    const t = Math.max(0, Math.min(1, (db + 75) / 65));
    g.lineTo(PAD.l + (i / (data.length - 1)) * (W - PAD.l - PAD.r), floor - t * (floor - top));
  });
  g.lineTo(W - PAD.r, floor); g.closePath(); g.fillStyle = fill; g.fill();
}

function draw() {
  g.setTransform(scale, 0, 0, scale, 0, 0);
  g.clearRect(0, 0, W, H);
  if (last.after) { spectrumShape(last.after, "rgba(255,90,79,0.22)"); spectrumShape(last.before, "rgba(150,165,180,0.28)"); }

  g.font = "10px system-ui, sans-serif"; g.lineWidth = 1;
  g.textBaseline = "middle"; g.textAlign = "right";
  for (const db of [12, 6, 0, -6]) {
    g.strokeStyle = db ? "rgba(255,255,255,0.07)" : "rgba(255,255,255,0.22)";
    g.beginPath(); g.moveTo(PAD.l, y(db)); g.lineTo(W - PAD.r, y(db)); g.stroke();
    g.fillStyle = "#a8a8a8"; g.fillText((db > 0 ? "+" : "") + String(db).replace("-", "−"), PAD.l - 6, y(db));
  }
  g.textAlign = "center"; g.textBaseline = "alphabetic";
  for (const f of [30, 50, 100, 200, 400]) g.fillText(f === 400 ? "400 Hz" : String(f), f === 400 ? W - 20 : x(f), H - 4);

  const plan = last.plan || planBands({ root: null, floorHz: settings.floorHz, boostDb: settings.boostDb });
  g.strokeStyle = "#f2f2f2"; g.lineWidth = 2; g.lineJoin = "round"; g.beginPath();
  for (let i = 0; i <= 160; i++) {
    const f = VIEW_MIN * Math.pow(VIEW_MAX / VIEW_MIN, i / 160), py = y(planResponseDb(plan, f));
    i ? g.lineTo(x(f), py) : g.moveTo(x(f), py);
  }
  g.stroke();

  if (last.running && last.pitchClass != null) {
    g.font = "700 11px system-ui, sans-serif";
    for (const b of plan.bells) if (b.gainDb > 0.4) {
      const py = y(planResponseDb(plan, b.freq));
      g.fillStyle = "#ff5a4f"; g.beginPath(); g.arc(x(b.freq), py, 4.5, 0, 7); g.fill();
      g.fillStyle = "#f2f2f2"; g.fillText(noteAt(b.freq), x(b.freq), Math.max(12, py - 9));
    }
    for (const c of plan.cuts) if (c.gainDb < -0.4) {
      const py = y(planResponseDb(plan, c.freq));
      g.fillStyle = "#8fc7e8"; g.beginPath(); g.arc(x(c.freq), py, 3.5, 0, 7); g.fill();
      g.fillText(noteAt(c.freq), x(c.freq), py + 15);
    }
  }
}

// ------------------------------------------------------------------ wiring

for (const m of marks) m.addEventListener("click", () => change({ boostDb: Number(m.dataset.db) }));
ui.auto.addEventListener("change", () => change({ auto: ui.auto.checked }));
ui.advanced.addEventListener("toggle", () => { if (ui.advanced.open !== settings.advanced) change({ advanced: ui.advanced.open }); });
ui.boost.addEventListener("input", () => change({ boostDb: Number(ui.boost.value) }));
for (const id of ["limiter", "clipper"]) ui[id].addEventListener("change", () => change({ [id]: ui[id].checked }));
document.querySelectorAll('input[name="floor"]').forEach((r) => r.addEventListener("change", () => change({ floorHz: Number(r.value) })));
ui.relisten.addEventListener("click", () => { port?.postMessage({ relisten: true }); });
ui.power.addEventListener("click", () => {
  const on = ui.power.getAttribute("aria-checked") !== "true";
  change({ on });
  turn(on);
});

const compare = (on) => {
  if (ui.compare.classList.contains("held") === on) return;
  ui.compare.classList.toggle("held", on);
  port?.postMessage({ compare: on });
};
ui.compare.addEventListener("pointerdown", (e) => { ui.compare.setPointerCapture(e.pointerId); compare(true); });
for (const type of ["pointerup", "pointercancel", "lostpointercapture", "blur"]) ui.compare.addEventListener(type, () => compare(false));
ui.compare.addEventListener("keydown", (e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); compare(true); } });
ui.compare.addEventListener("keyup", () => compare(false));

const [stored, tabs] = await Promise.all([chrome.storage.local.get(STORE), chrome.tabs.query({ active: true, currentWindow: true })]);
settings = readStored(stored[STORE]);
tabId = tabs[0]?.id ?? null;
ui.advanced.open = settings.advanced;
showSettings();
show({ running: false });
if (settings.on && tabId != null) turn(true);
