async function setPanelBehavior() {
  await chrome.sidePanel.setPanelBehavior({
    openPanelOnActionClick: true
  });
}

chrome.runtime.onInstalled.addListener(() => {
  setPanelBehavior().catch((error) => {
    console.error("Failed to configure the side panel:", error);
  });
});

chrome.runtime.onStartup.addListener(() => {
  setPanelBehavior().catch((error) => {
    console.error("Failed to configure the side panel:", error);
  });
});
