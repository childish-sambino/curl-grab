// Service workers have no clipboard, so copying goes through this hidden page.
// navigator.clipboard needs a focused document, which an offscreen page never
// is, so it uses execCommand instead.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen' || msg.type !== 'copy') return;
  const box = document.getElementById('clip');
  box.value = msg.text;
  box.select();
  const ok = document.execCommand('copy');
  box.value = '';
  sendResponse({ ok });
});
