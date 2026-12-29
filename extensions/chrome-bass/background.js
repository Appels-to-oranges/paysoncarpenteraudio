// Service worker: starts and stops the offscreen audio page. It keeps no state of
// its own, because Chrome puts it to sleep after 30 idle seconds.

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    // Not AUDIO_PLAYBACK: Chrome closes those pages after 30 s of silence, which
    // would switch the boost off whenever the music is paused.
    reasons: ["USER_MEDIA"],
    justification: "Processes the sound of the tab you turned the boost on for.",
  });
}

const toOffscreen = (msg) => chrome.runtime.sendMessage({ ...msg, to: "offscreen" });

function badge(on) {
  chrome.action.setBadgeBackgroundColor({ color: "#e02020" });
  chrome.action.setBadgeText({ text: on ? "ON" : "" });
}

function explain(err) {
  const text = err?.message || String(err);
  if (/active stream/i.test(text)) return "Another extension is using this tab's sound. Stop it there first.";
  if (/chrome:\/\/|cannot be captured|chrome pages/i.test(text)) return "Chrome doesn't let extensions hear this page. Try a tab playing music.";
  if (/not been invoked/i.test(text)) return "Click the ChromeBass icon on the tab you want to boost.";
  return text;
}

async function start({ tabId, settings }) {
  await ensureOffscreen();
  const now = await toOffscreen({ type: "status" });
  if (now?.running && now.tabId === tabId) return { ok: true };
  try {
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    const { title } = await chrome.tabs.get(tabId); // readable because the icon was clicked on this tab
    const res = await toOffscreen({ type: "start", streamId, tabId, settings, title });
    if (!res?.ok) throw new Error(res?.error || "The audio engine did not start.");
    badge(true);
    return { ok: true };
  } catch (err) {
    // A failed move to a new tab must not kill a boost still running elsewhere.
    const after = await toOffscreen({ type: "status" });
    if (!after?.running) await stop();
    return { ok: false, error: explain(err) };
  }
}

async function stop() {
  badge(false);
  if (await chrome.offscreen.hasDocument()) {
    await toOffscreen({ type: "stop" }).catch(() => {});
    await chrome.offscreen.closeDocument().catch(() => {});
  }
  return { ok: true };
}

async function status() {
  if (!(await chrome.offscreen.hasDocument())) return { running: false };
  return (await toOffscreen({ type: "status" })) || { running: false };
}

// One request at a time, so quick clicks cannot start two captures.
let queue = Promise.resolve();
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.to !== "background") return false;
  const job = { start: () => start(msg), stop, status, ended: stop }[msg.type];
  if (!job) return false;
  queue = queue.then(job).catch((err) => ({ ok: false, error: explain(err) })).then(reply);
  return true;
});

// A new title usually means a new song. Chrome only shows us the title of the tab
// the icon was clicked on, and the offscreen page ignores every tab but its own.
chrome.tabs.onUpdated.addListener(async (tabId, change, tab) => {
  if (change.title == null && !(change.status === "complete" && tab.title == null)) return;
  if (await chrome.offscreen.hasDocument()) toOffscreen({ type: "title", tabId, title: tab.title ?? null }).catch(() => {});
});
