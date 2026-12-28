chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL("popup.html");
  const tabs = await chrome.tabs.query({ url });

  if (tabs.length > 0) {
    await chrome.windows.update(tabs[0].windowId, { focused: true });
    await chrome.tabs.update(tabs[0].id, { active: true });
  } else {
    const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const createOpts = { url, active: true };
    if (activeTab && typeof activeTab.windowId === "number") {
      createOpts.windowId = activeTab.windowId;
    }
    await chrome.tabs.create(createOpts);
  }
});

// Record the webpage URL where the download started (supports background tabs)
chrome.downloads.onCreated.addListener(async (downloadItem) => {
  try {
    let sourceUrl = "";

    // 1. Check the exact tabId that triggered the download (works even for background tabs)
    if (typeof downloadItem.tabId === "number" && downloadItem.tabId >= 0) {
      try {
        const originTab = await chrome.tabs.get(downloadItem.tabId);
        if (originTab && originTab.url && originTab.url.startsWith("http")) {
          sourceUrl = originTab.url;
        }
      } catch (e) {
        // Tab may have already closed
      }
    }

    // 2. Fallback to active tab or referrer
    if (!sourceUrl) {
      const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      sourceUrl = (tabs[0] && tabs[0].url && tabs[0].url.startsWith("http"))
        ? tabs[0].url
        : (downloadItem.referrer || "");
    }

    if (sourceUrl && sourceUrl.startsWith("http")) {
      const data = await chrome.storage.local.get("pageUrls");
      const pageUrls = data.pageUrls || {};
      pageUrls[downloadItem.id] = sourceUrl;
      await chrome.storage.local.set({ pageUrls });
    }
  } catch (err) {
    console.warn("Could not save source page URL:", err);
  }
});


// Close the Nexus Mods tab after auto-clicking Slow Download
chrome.runtime.onMessage.addListener((message, sender) => {
  if (message && message.action === "closeTab" && sender.tab && typeof sender.tab.id === "number") {
    chrome.tabs.remove(sender.tab.id);
  }
});