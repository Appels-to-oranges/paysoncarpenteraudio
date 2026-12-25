// Service worker: starts and stops the offscreen audio page and stores settings.
// Chrome puts it to sleep after 30 idle seconds, so "is it on?" is always asked of
// the audio page itself, never remembered here.
const warn = (...args) => console.warn("[SimpleChromepressor]", ...args);

const STORAGE_KEY = "compressorSettings";
const DEFAULT_COMPRESSOR_SETTINGS = {
  threshold: -24,
  ratio: 20,
  attack: 0.001,
  release: 0.01,
  gain: 1.1,
};
let currentCompressorSettings = { ...DEFAULT_COMPRESSOR_SETTINGS };

const settingsLoaded = chrome.storage.local.get(STORAGE_KEY).then((stored) => {
  if (stored[STORAGE_KEY] && typeof stored[STORAGE_KEY] === "object") {
    currentCompressorSettings = { ...DEFAULT_COMPRESSOR_SETTINGS, ...stored[STORAGE_KEY] };
  }
});

async function updateSettings(data) {
  await settingsLoaded;
  currentCompressorSettings = { ...DEFAULT_COMPRESSOR_SETTINGS, ...data };
  chrome.storage.local.set({ [STORAGE_KEY]: currentCompressorSettings });
  return forward("update-compressor-settings", currentCompressorSettings);
}

const AUTO_THRESHOLD_MEASURE_MS = 5000;
const TARGET_REDUCTION_DB = 6;

/**
 * Listen, then set the threshold for about 6 dB of reduction. Done here rather than in
 * the popup, which closes (and used to abandon the tuning) as soon as you click away.
 */
async function autoTune() {
  await updateSettings(DEFAULT_COMPRESSOR_SETTINGS);
  const measured = await forward("measure-input-level", { durationMs: AUTO_THRESHOLD_MEASURE_MS });
  if (!measured?.success) return { success: true, tuned: false };
  const { ratio } = DEFAULT_COMPRESSOR_SETTINGS;
  const offsetDb = (TARGET_REDUCTION_DB * ratio) / (ratio - 1) + 10;
  const threshold = Math.max(-100, Math.min(0, measured.averageInputLevelDb - offsetDb));
  await updateSettings({ ...DEFAULT_COMPRESSOR_SETTINGS, threshold });
  return { success: true, tuned: true };
}

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    // Not AUDIO_PLAYBACK: Chrome closes those pages after 30 s of silence, which
    // switched the effect off whenever the music was paused.
    reasons: ["USER_MEDIA"],
    justification: "Required for audio compression.",
  });
}

const toOffscreen = (type, data) => chrome.runtime.sendMessage({ target: "offscreen", type, data });

async function getStatus() {
  if (!(await chrome.offscreen.hasDocument())) return { active: false };
  return (await toOffscreen("get-status").catch(() => null)) || { active: false };
}

async function startStreaming({ targetTabId }) {
  if (targetTabId == null) return { success: false, error: "Missing targetTabId" };
  await settingsLoaded;
  const status = await getStatus();
  if (status.active && status.tabId === targetTabId) return { success: true };
  const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId });
  await ensureOffscreen();
  return toOffscreen("process-stream", { streamId, tabId: targetTabId, settings: currentCompressorSettings });
}

async function stopStreaming() {
  if (await chrome.offscreen.hasDocument()) {
    await toOffscreen("stop-streaming").catch(() => {});
    await chrome.offscreen.closeDocument().catch(() => {});
  }
  return { success: true };
}

/** Pass a change on if the audio page is open; it is fine if it is not. */
async function forward(type, data) {
  if (!(await chrome.offscreen.hasDocument())) return { success: false, error: "Not capturing." };
  return toOffscreen(type, data);
}

// Starting and stopping run one at a time, so quick clicks cannot start two captures.
let queue = Promise.resolve();
const inTurn = (job) => (queue = queue.then(job, job));

const handlers = {
  "start-streaming": (data) => inTurn(() => startStreaming(data)),
  "stop-streaming": () => inTurn(stopStreaming),
  "capture-ended": () => inTurn(stopStreaming),
  "update-compressor-settings": updateSettings,
  "get-compressor-settings": async () => {
    await settingsLoaded;
    return { settings: { ...currentCompressorSettings }, streamActive: (await getStatus()).active };
  },
  "auto-tune": autoTune,
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target === "offscreen") return false;
  const handler = handlers[message?.type];
  if (!handler) return false;
  Promise.resolve(handler(message.data || {})).then(sendResponse, (err) => {
    warn(message.type, err);
    sendResponse({ success: false, error: err?.message || String(err) });
  });
  return true;
});
