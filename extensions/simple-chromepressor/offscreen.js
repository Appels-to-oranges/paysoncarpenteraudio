// Runs the sound: captured tab -> compressor -> makeup gain -> speakers.
// Only listens to messages marked target: "offscreen". Popup messages reach every page
// of the extension, so without that mark each one would be handled twice.
const warn = (...args) => console.warn("[SimpleChromepressor audio]", ...args);

const MEASURE_EVERY_MS = 25;
const MEASUREMENT_SILENCE_THRESHOLD_DB = -80;

let audioContext = null;
let currentMediaStream = null;
let capturedTabId = null;
let source = null;
let analyserNode = null;
let compressor = null;
let gainNode = null;
let settings = {}; // outlives the audio graph, so a new tab starts with the right sound

function applySettings(instant = false) {
  if (!compressor) return;
  for (const key of ["threshold", "ratio", "attack", "release"]) {
    if (typeof settings[key] === "number") compressor[key].value = settings[key];
  }
  if (typeof settings.gain === "number") {
    if (instant) gainNode.gain.value = settings.gain;
    else gainNode.gain.setTargetAtTime(settings.gain, audioContext.currentTime, 0.015);
  }
}

function build(stream, tabId) {
  teardown(); // moving to another tab: hand the previous one its sound back
  currentMediaStream = stream;
  capturedTabId = tabId;
  audioContext = new AudioContext();
  source = audioContext.createMediaStreamSource(stream);
  analyserNode = audioContext.createAnalyser();
  analyserNode.fftSize = 2048;
  compressor = audioContext.createDynamicsCompressor();
  gainNode = audioContext.createGain();
  source.connect(analyserNode);
  source.connect(compressor);
  compressor.connect(gainNode);
  gainNode.connect(audioContext.destination);
  applySettings(true);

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
  analyserNode = compressor = gainNode = null;
}

function peakDb(analyser) {
  const data = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(data);
  let peak = 0;
  for (const v of data) peak = Math.max(peak, Math.abs(v));
  return peak <= 0 ? -100 : Math.max(-100, 20 * Math.log10(peak));
}

/** Average input level over a few seconds, ignoring silence. */
async function measure(durationMs) {
  const samples = [];
  const until = Date.now() + durationMs;
  while (Date.now() < until && analyserNode) {
    const db = peakDb(analyserNode);
    if (db > MEASUREMENT_SILENCE_THRESHOLD_DB) samples.push(db);
    await new Promise((r) => setTimeout(r, MEASURE_EVERY_MS));
  }
  if (!samples.length) return { success: false, error: "No audible signal during measurement. Play audio and try again." };
  return { success: true, averageInputLevelDb: samples.reduce((a, b) => a + b, 0) / samples.length };
}

const handlers = {
  "get-status": () => ({ active: !!currentMediaStream, tabId: capturedTabId }),
  "update-compressor-settings": (data) => { settings = { ...settings, ...data }; applySettings(); },
  "stop-streaming": () => teardown(),
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== "offscreen") return false;
  const data = message.data || {};
  if (message.type === "process-stream") {
    navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: data.streamId } },
      video: false,
    }).then((stream) => { settings = { ...settings, ...data.settings }; build(stream, data.tabId); sendResponse({ success: true }); })
      .catch((err) => { warn("Capture failed:", err); sendResponse({ success: false, error: err.message }); });
    return true;
  }
  if (message.type === "measure-input-level") {
    if (!analyserNode) { sendResponse({ success: false, error: "No audio stream; apply capture first." }); return false; }
    measure(Math.max(1000, Math.min(10000, Number(data.durationMs) || 3000))).then(sendResponse);
    return true;
  }
  const handler = handlers[message.type];
  if (!handler) { warn("Unknown message:", message.type); return false; }
  sendResponse(handler(data) || { success: true });
  return false;
});
