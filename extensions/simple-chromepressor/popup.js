const statusText = document.getElementById("status-text");
const toggleButton = document.getElementById("toggle-compression");

let streamActive = false;
let activeTabId = null;

function renderState() {
  if (streamActive) {
    statusText.textContent = "Compression is ON.";
    toggleButton.textContent = "Stop Capture";
    toggleButton.classList.remove("btn-start");
    toggleButton.classList.add("btn-stop");
  } else {
    statusText.textContent = "Compression is OFF.";
    toggleButton.textContent = "Add Compression";
    toggleButton.classList.remove("btn-stop");
    toggleButton.classList.add("btn-start");
  }
}

async function loadInitialState() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const activeTab = tabs[0];
  if (!activeTab?.id) {
    statusText.textContent = "No active tab found.";
    toggleButton.disabled = true;
    return;
  }

  activeTabId = activeTab.id;

  try {
    const response = await chrome.runtime.sendMessage({ type: "get-compressor-settings" });
    streamActive = !!response?.streamActive;
  } catch (_) {
    streamActive = false;
  }

  renderState();
}

async function toggleCompression() {
  if (activeTabId == null) return;

  toggleButton.disabled = true;
  statusText.textContent = "Working...";

  try {
    if (!streamActive) {
      const startResponse = await chrome.runtime.sendMessage({
        type: "start-streaming",
        data: { targetTabId: activeTabId },
      });
      if (!startResponse?.success) {
        statusText.textContent = "Could not start compression.";
        return;
      }
      statusText.textContent = "Listening for 5 seconds...";
      const tuned = await chrome.runtime.sendMessage({ type: "auto-tune" });
      if (!tuned?.success) {
        statusText.textContent = "Started, but tuning failed.";
        return;
      }

      streamActive = true;
    } else {
      const stopResponse = await chrome.runtime.sendMessage({ type: "stop-streaming" });
      if (!stopResponse?.success) {
        statusText.textContent = "Could not stop capture.";
        return;
      }
      streamActive = false;
    }

    renderState();
  } catch (_) {
    statusText.textContent = "Something went wrong.";
  } finally {
    toggleButton.disabled = false;
  }
}

toggleButton.addEventListener("click", toggleCompression);
document.addEventListener("DOMContentLoaded", loadInitialState);
