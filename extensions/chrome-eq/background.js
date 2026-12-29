// Service worker: starts and stops the offscreen audio page and stores settings.
// Chrome puts it to sleep after 30 idle seconds, so "is it on?" is always asked of
// the audio page itself, never remembered here.
const warn = (...args) => console.warn("[ChromeEQ]", ...args);

const STORAGE_KEY = "eqSettings";
const STORAGE_KEYS = [STORAGE_KEY, "eqSmoothing", "eqLimiter", "eqOutputGain"];
const DEFAULT_BANDS = [50, 100, 200, 2000].map((frequency) => ({ frequency, gainDb: 0, Q: 1 }));
let currentEqSettings = { bands: DEFAULT_BANDS, masterGain: 1 };

const number = (x, fallback) => (typeof x === "number" && Number.isFinite(x) ? x : fallback);

function mergeEqSettings(data) {
  if (Array.isArray(data?.bands) && data.bands.length > 0) {
    currentEqSettings.bands = data.bands.map((b) => ({
      frequency: number(b.frequency, 1000), gainDb: number(b.gainDb, 0), Q: number(b.Q, 1),
    }));
  }
  currentEqSettings.masterGain = number(data?.masterGain, currentEqSettings.masterGain);
}

const settingsLoaded = chrome.storage.local.get(STORAGE_KEY).then((stored) => mergeEqSettings(stored[STORAGE_KEY]));

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    // Not AUDIO_PLAYBACK: Chrome closes those pages after 30 s of silence, which
    // switched the effect off whenever the music was paused.
    reasons: ["USER_MEDIA"],
    justification: "Required for parametric EQ processing.",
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
  // Everything the sound depends on goes in before the first sample plays.
  const stored = await chrome.storage.local.get(STORAGE_KEYS);
  await toOffscreen("update-eq-settings", currentEqSettings);
  await toOffscreen("update-limiter", { enabled: stored.eqLimiter !== false });
  await toOffscreen("apply-gain-match", { gainMatchDb: number(stored.eqOutputGain, 0) });
  return toOffscreen("process-stream", { streamId, tabId: targetTabId, smoothing: number(stored.eqSmoothing, 0.3) });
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
  "update-eq-settings": async (data) => {
    await settingsLoaded;
    mergeEqSettings(data);
    chrome.storage.local.set({ [STORAGE_KEY]: currentEqSettings });
    return forward("update-eq-settings", currentEqSettings);
  },
  "get-eq-settings": async () => {
    await settingsLoaded;
    return { settings: currentEqSettings, streamActive: (await getStatus()).active };
  },
  "get-bypass": async () => ((await getStatus()).active ? toOffscreen("get-bypass") : { bypassed: false }),
  "set-bypass": async (data) => ((await getStatus()).active ? toOffscreen("set-bypass", data) : { success: false, bypassed: false }),
  "update-smoothing": (data) => forward("update-smoothing", data),
  "update-spectrum-bins": (data) => forward("update-spectrum-bins", data),
  "apply-gain-match": (data) => forward("apply-gain-match", data),
  "update-limiter": (data) => forward("update-limiter", data),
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
