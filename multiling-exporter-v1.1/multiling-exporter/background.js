// Clicking the toolbar icon opens the exporter in a full tab (so long scrapes aren't
// killed when a popup closes). If the active tab is /languages/<slug>, preselect it.
chrome.action.onClicked.addListener((tab) => {
  const m = (tab.url || "").match(/multiling\.cloud\/languages\/([^/?#]+)/);
  const q = m ? `?slug=${encodeURIComponent(m[1])}` : "";
  chrome.tabs.create({ url: chrome.runtime.getURL("scraper.html") + q });
});
