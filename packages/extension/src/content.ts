// Page-side content script stub (milestone 2: DOM a11y tree, refs, form helpers).
browser.runtime.onMessage.addListener((message: unknown) => {
  if (
    typeof message === "object" &&
    message !== null &&
    "type" in message &&
    (message as { type: unknown }).type === "ping"
  ) {
    return Promise.resolve({ ok: true });
  }
  return undefined;
});
