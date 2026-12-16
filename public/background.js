// Focuses an existing dashboard tab or opens a new one when the toolbar icon is clicked.
chrome.action.onClicked.addListener(async () => {
  const baseUrl = chrome.runtime.getURL('index.html');
  const existing = await chrome.tabs.query({ url: `${baseUrl}*` });
  const target = existing.find((t) => t.id !== undefined);
  if (target?.id !== undefined) {
    await chrome.tabs.update(target.id, { active: true });
    if (target.windowId !== undefined) {
      await chrome.windows.update(target.windowId, { focused: true });
    }
    return;
  }
  await chrome.tabs.create({ url: baseUrl });
});
