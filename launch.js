// An explicit toolbar click is the only entry point. No persistent site access.
chrome.action.onClicked.addListener(async tab => {
  const page = new URL(chrome.runtime.getURL('index.html'));
  if (/^https:\/\/chatgpt\.com\/(library|space)([/?#]|$)/i.test(tab.url || '')) {
    page.searchParams.set('tab', String(tab.id));
  }
  await chrome.tabs.create({url: page.href});
});
