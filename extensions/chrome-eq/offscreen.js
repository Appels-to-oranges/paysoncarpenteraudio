// Runs the sound: captured tab -> 4 peaking filters -> output gain -> limiter -> speakers.
// Only listens to messages marked target: "offscreen". Popup messages reach every page
// of the extension, so without that mark each one would be handled twice.
const warn = (...args) => console.warn("[ChromeEQ audio]", ...args);

const NUM_BANDS = 4;
const SPECTRUM_FREQ_MIN = 20;
const SPECTRUM_FREQ_MAX = 20000;
const GLIDE_S = 0.015; // short glide on every change, so dragging does not click

let audioContext = null;
let currentMediaStream = null;
let capturedTabId = null;
let source = null;
let analyserInput = null;
let analyserPreLimiter = null;
let analyserOutput = null;
let eqFilters = [];
let masterGainNode = null;
let gainMatchNode = null;
let limiterNode = null;

// Settings outlive the audio graph, so a new tab starts with the right sound.
let eqSettings = {
  bands: [50, 100, 200, 2000].map((frequency) => ({ frequency, gainDb: 0, Q: 1 })),
  masterGain: 1,
};
let outputGainDb = 0;
let limiterEnabled = true;
let bypassed = false;
let spectrumSmoothing = 0.3;
let spectrumBins = 128;

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

function setParam(param, value, instant) {
  if (instant) param.value = value;
  else param.setTargetAtTime(value, audioContext.currentTime, GLIDE_S);
}

function applyEqSettings(instant = false) {
  if (!audioContext) return;
  eqSettings.bands.slice(0, eqFilters.length).forEach((b, i) => {
    const f = eqFilters[i];
    setParam(f.frequency, clamp(Number(b.frequency) || 1000, 10, audioContext.sampleRate / 2), instant);
    setParam(f.gain, clamp(Number(b.gainDb) || 0, -24, 24), instant);
    setParam(f.Q, clamp(Number(b.Q) || 1, 0.1, 20), instant);
  });
  setParam(masterGainNode.gain, clamp(eqSettings.masterGain, 0, 4), instant);
}

function applyOutputGain(instant = false) {
  if (gainMatchNode) setParam(gainMatchNode.gain, Math.pow(10, clamp(outputGainDb, -40, 20) / 20), instant);
}

function applyLimiter() {
  if (!limiterNode) return;
  limiterNode.threshold.value = limiterEnabled ? -1 : 0;
  limiterNode.ratio.value = limiterEnabled ? 20 : 1;
}

/** Bypass: the filters stay connected to the meters, the speakers get the source. */
function applyBypass() {
  if (!source) return;
  try { limiterNode.disconnect(audioContext.destination); } catch (_) {}
  try { source.disconnect(audioContext.destination); } catch (_) {}
  (bypassed ? source : limiterNode).connect(audioContext.destination);
}

function makeAnalyser(fftSize, smoothing) {
  const a = audioContext.createAnalyser();
  a.fftSize = fftSize;
  a.smoothingTimeConstant = smoothing;
  return a;
}

function build(stream, tabId) {
  teardown(); // moving to another tab: hand the previous one its sound back
  currentMediaStream = stream;
  capturedTabId = tabId;
  audioContext = new AudioContext();
  source = audioContext.createMediaStreamSource(stream);
  analyserInput = makeAnalyser(8192, spectrumSmoothing);
  analyserPreLimiter = makeAnalyser(8192, 0);
  analyserOutput = makeAnalyser(8192, spectrumSmoothing);
  eqFilters = Array.from({ length: NUM_BANDS }, () => {
    const f = audioContext.createBiquadFilter();
    f.type = "peaking";
    return f;
  });
  masterGainNode = audioContext.createGain();
  gainMatchNode = audioContext.createGain();
  limiterNode = audioContext.createDynamicsCompressor();
  limiterNode.knee.value = 0;
  limiterNode.attack.value = 0.003;
  limiterNode.release.value = 0.25;

  source.connect(analyserInput);
  [source, ...eqFilters, masterGainNode, gainMatchNode, analyserPreLimiter, limiterNode, analyserOutput]
    .reduce((a, b) => { a.connect(b); return b; });

  applyEqSettings(true);
  applyOutputGain(true);
  applyLimiter();
  applyBypass();

  // The tab was closed, or Chrome ended the capture.
  stream.getAudioTracks()[0].addEventListener("ended", () => {
    if (currentMediaStream !== stream) return;
    teardown();
    chrome.runtime.sendMessage({ type: "capture-ended" }).catch(() => {});
  });
}

function teardown() {
  if (currentMediaStream) currentMediaStream.getTracks().forEach((t) => t.stop());
  if (audioContext) audioContext.close().catch((e) => warn("AudioContext close error:", e));
  audioContext = currentMediaStream = capturedTabId = source = null;
  analyserInput = analyserPreLimiter = analyserOutput = null;
  masterGainNode = gainMatchNode = limiterNode = null;
  eqFilters = [];
}

// ---------------------------------------------------------------- what the popup shows
// Worked out only when the popup asks, so nothing runs while it is closed.

function peakDb(analyser) {
  const data = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(data);
  let peak = 0;
  for (const v of data) peak = Math.max(peak, Math.abs(v));
  return peak <= 0 ? -100 : Math.max(-100, 20 * Math.log10(peak));
}

function logSpectrum(analyser) {
  const data = new Float32Array(analyser.frequencyBinCount);
  analyser.getFloatFrequencyData(data);
  const nyquist = audioContext.sampleRate / 2;
  return Array.from({ length: spectrumBins }, (_, i) => {
    const freq = SPECTRUM_FREQ_MIN * Math.pow(SPECTRUM_FREQ_MAX / SPECTRUM_FREQ_MIN, (i + 0.5) / spectrumBins);
    const center = (freq / nyquist) * data.length;
    const half = freq < 80 ? 3 : freq < 200 ? 2 : freq < 500 ? 1 : 0.5;
    const lo = Math.max(0, Math.floor(center - half));
    const hi = Math.min(data.length - 1, Math.ceil(center + half));
    let sum = 0;
    for (let b = lo; b <= hi; b++) sum += Math.pow(10, Math.max(-100, data[b]) / 20);
    return Math.round(10 * Math.max(-100, 20 * Math.log10(sum / (hi - lo + 1)))) / 10;
  });
}

const handlers = {
  "get-status": () => ({ active: !!currentMediaStream, tabId: capturedTabId }),
  "get-eq-stats": () => (audioContext
    ? { inputLevelDb: peakDb(analyserInput), outputLevelDb: peakDb(bypassed ? analyserInput : analyserOutput), preLimiterLevelDb: peakDb(analyserPreLimiter) }
    : { inputLevelDb: null, outputLevelDb: null, preLimiterLevelDb: null }),
  "get-eq-spectrum": () => (audioContext
    ? { spectrumDb: logSpectrum(analyserOutput), spectrumInputDb: logSpectrum(analyserInput) }
    : { spectrumDb: null, spectrumInputDb: null }),
  "update-eq-settings": ({ bands, masterGain }) => {
    if (Array.isArray(bands) && bands.length) eqSettings.bands = bands;
    if (typeof masterGain === "number") eqSettings.masterGain = masterGain;
    applyEqSettings();
  },
  "update-smoothing": ({ value }) => {
    // 1 would freeze the display for good, so stop just short of it.
    spectrumSmoothing = clamp(typeof value === "number" ? value : 0.5, 0, 0.99);
    for (const a of [analyserInput, analyserOutput]) if (a) a.smoothingTimeConstant = spectrumSmoothing;
  },
  "update-spectrum-bins": ({ value }) => { spectrumBins = clamp(Math.round(Number(value)) || 128, 32, 1024); },
  "apply-gain-match": ({ gainMatchDb }) => {
    if (typeof gainMatchDb !== "number") return;
    outputGainDb = Math.round(gainMatchDb * 10) / 10;
    applyOutputGain();
  },
  "update-limiter": ({ enabled }) => { limiterEnabled = !!enabled; applyLimiter(); },
  "set-bypass": ({ enabled }) => { bypassed = !!enabled; applyBypass(); return { success: true, bypassed }; },
  "get-bypass": () => ({ bypassed }),
  "stop-streaming": () => { teardown(); bypassed = false; },
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== "offscreen") return false;
  const data = message.data || {};
  if (message.type === "process-stream") {
    if (typeof data.smoothing === "number") handlers["update-smoothing"]({ value: data.smoothing });
    navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: data.streamId } },
      video: false,
    }).then((stream) => { build(stream, data.tabId); sendResponse({ success: true }); })
      .catch((err) => { warn("Capture failed:", err); sendResponse({ success: false, error: err.message }); });
    return true;
  }
  const handler = handlers[message.type];
  if (!handler) { warn("Unknown message:", message.type); return false; }
  sendResponse(handler(data) || { success: true });
  return false;
});
