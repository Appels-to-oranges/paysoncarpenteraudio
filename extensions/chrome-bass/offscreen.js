// Runs the sound. Owns the captured tab, the audio engine and the key detector,
// and is the single source of truth for whether the boost is on.
import { fundamentalFor, planBands } from "./dsp.js";
import { KeyTracker } from "./key-tracker.js";
import { TitleWatch } from "./titles.js";

const FRAME_MS = 50;
const POINTS = 120;
export const VIEW_MIN = 20, VIEW_MAX = 400;

let run = null; // everything that exists only while the boost is on
let settings = { boostDb: 6, floorHz: 30, limiter: true, clipper: false, auto: false };
const viewers = new Set(); // open popups

const protection = () => ({ limiter: settings.limiter, clipper: settings.clipper });

// ------------------------------------------------------------------ start / stop

async function start({ streamId, tabId, settings: s, title }) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } },
    video: false,
  });
  if (run) teardown(); // moving to another tab: release the old one
  if (s) settings = { ...settings, ...s };

  const ctx = new AudioContext({ latencyHint: "interactive" });
  try {
    await ctx.audioWorklet.addModule("worklet.js");
  } catch (err) {
    stream.getTracks().forEach((t) => t.stop());
    ctx.close();
    throw err;
  }
  const source = ctx.createMediaStreamSource(stream);
  const engine = new AudioWorkletNode(ctx, "chrome-bass", {
    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
    processorOptions: { trimDb: settings.clipper ? 0 : -0.35 * settings.boostDb, protection: protection() },
  });
  const analyser = () => {
    const a = ctx.createAnalyser();
    a.fftSize = 16384;
    a.smoothingTimeConstant = 0.7;
    return a;
  };
  const inView = analyser(), outView = analyser();
  source.connect(engine);
  source.connect(inView);
  engine.connect(outView);
  engine.connect(ctx.destination);

  const me = run = { stream, tabId, ctx, source, engine, inView, outView, titles: new TitleWatch(title), tracker: null, plan: null, basis: null, meter: null };
  engine.port.onmessage = ({ data }) => {
    if (run !== me) return;
    if (data.meter) me.meter = merge(me.meter, data.meter);
    if (data.samples && settings.auto) {
      const t = me.tracker ||= new KeyTracker(data.rate);
      if (!t.push(data.samples)) return;
      // Sound after a gap. Without a title to go by, it may well be another song.
      if (t.current && t.fresh && t.heard > 0 && !me.titles.canSee) newSong();
      else replan();
    }
  };
  // The tab was closed, or Chrome ended the capture.
  stream.getAudioTracks()[0].addEventListener("ended", () => {
    if (run !== me) return;
    teardown();
    chrome.runtime.sendMessage({ to: "background", type: "ended" }).catch(() => {});
  });
  replan(true);
}

function teardown() {
  if (!run) return;
  const { stream, ctx, source, engine } = run;
  run = null;
  stream.getTracks().forEach((t) => t.stop()); // hands the tab its own sound back
  source.disconnect();
  engine.disconnect();
  engine.port.onmessage = null;
  ctx.close().catch(() => {});
}

// ------------------------------------------------------------------ tuning

/** Back to the static boost until the new song's key is known. */
function newSong() {
  if (!run?.tracker) return;
  run.tracker.restart();
  run.basis = null;
  replan(true, 0.5);
}

/**
 * Set the EQ. With "Tune to song" off this is the static boost. With it on, once per
 * song: when the detector gives a new answer or a control is moved, never for small
 * changes in what is playing.
 */
function replan(force = false, glideS = force ? 0.12 : 1) {
  if (!run) return;
  const t = run.tracker, answers = t?.answers ?? 0;
  if (!force && answers === run.answers) return;
  const news = answers !== run.answers;
  run.answers = answers;
  if (news || !run.basis || !t?.current) {
    const pitchClass = t?.current?.pitchClass ?? null;
    const root = pitchClass == null ? null : { cents: t.tuningCents(), tritone: t.tritoneUse(pitchClass) };
    run.basis = { pitchClass, ...root };
  }
  const { pitchClass, cents, tritone } = run.basis;
  const root = pitchClass == null ? null : fundamentalFor(pitchClass, settings.floorHz, cents);
  if (root && (news || run.basis.root !== root)) run.basis.sub = t.subPresence(root);
  run.basis.root = root;
  run.plan = planBands({ root, floorHz: settings.floorHz, boostDb: settings.boostDb, subPresence: run.basis.sub, tritoneUse: tritone }, run.ctx.sampleRate);
  run.engine.port.postMessage({ plan: run.plan, glideS });
  // After "Listen again", also find the volume afresh once the key is in.
  if (news && run.freshLevel) { run.freshLevel = false; run.engine.port.postMessage({ settle: true }); }
}

function applySettings(next) {
  const changed = (...keys) => keys.some((k) => k in next && next[k] !== settings[k]);
  const level = changed("boostDb", "floorHz", "limiter", "clipper", "auto"), eq = changed("boostDb", "floorHz", "auto");
  if (changed("auto") && run) run.tracker = run.basis = null;
  settings = { ...settings, ...next };
  if (!level || !run) return;
  run.engine.port.postMessage({ protection: protection(), settle: true });
  if (eq) replan(true);
}

// ------------------------------------------------------------------ what the popup sees

function merge(a, b) {
  if (!a) return b;
  return {
    trimDb: b.trimDb,
    boostGain: Math.min(a.boostGain, b.boostGain),
    safety: Math.min(a.safety, b.safety),
    clip: Math.min(a.clip, b.clip),
    inPeak: Math.max(a.inPeak, b.inPeak),
    outPeak: Math.max(a.outPeak, b.outPeak),
  };
}

function spectrum(node) {
  const bins = new Float32Array(node.frequencyBinCount);
  node.getFloatFrequencyData(bins);
  const hz = node.context.sampleRate / node.fftSize;
  return Array.from({ length: POINTS }, (_, i) => {
    const at = (VIEW_MIN * Math.pow(VIEW_MAX / VIEW_MIN, i / (POINTS - 1))) / hz;
    const lo = Math.floor(at), mix = at - lo;
    return Math.round(Math.max(-120, bins[lo] * (1 - mix) + bins[lo + 1] * mix) * 10) / 10;
  });
}

function frame() {
  if (!run) return { running: false };
  const t = run.tracker, m = run.meter;
  run.meter = null;
  return {
    running: true, auto: settings.auto, tabId: run.tabId, plan: run.plan, ...run.basis, meter: m,
    mode: t?.current?.mode ?? null,
    hearing: !!t?.sounding,
    before: spectrum(run.inView), after: spectrum(run.outView),
  };
}

let timer = null;
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "view") return;
  viewers.add(port);
  // Frames are only made while a popup is open to see them.
  timer ||= setInterval(() => { const f = frame(); viewers.forEach((v) => v.postMessage(f)); }, FRAME_MS);
  port.onMessage.addListener((msg) => {
    if (msg.settings) applySettings(msg.settings);
    if ("compare" in msg) run?.engine.port.postMessage({ compare: msg.compare });
    if (msg.relisten && run) { run.freshLevel = true; newSong(); }
  });
  port.onDisconnect.addListener(() => {
    viewers.delete(port);
    run?.engine.port.postMessage({ compare: false }); // never leave it stuck on the original
    if (!viewers.size) { clearInterval(timer); timer = null; }
  });
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.to !== "offscreen") return false;
  if (msg.type === "status") reply({ running: !!run, tabId: run?.tabId });
  else if (msg.type === "stop") { teardown(); reply({ ok: true }); }
  else if (msg.type === "title") { if (run?.tabId === msg.tabId && run.titles.update(msg.title)) newSong(); }
  else if (msg.type === "start") {
    start(msg).then(() => reply({ ok: true }), (err) => reply({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  return false;
});
