// Editors that are their own page in a frame (the canvas) keep every key press to themselves: the app around them never
// hears about it. This passes keys and mouse presses on, so app shortcuts, system hotkeys and "click elsewhere closes
// the menu" work the same over any framed editor. Call it once per frame, after its page has loaded.
window.bridgeFrame = (frame) => {
  const w = frame.contentWindow;
  const key = (e) => {
    if (e.isComposing && e.key !== "Dead" && e.key !== "Process") return; // dead keys (´) can be part of a hotkey
    // Plain typing in a text box is nobody else's business; Ctrl/Alt combos, F-keys and Print Screen still are.
    if (e.target.closest?.("input, textarea, select") && !e.ctrlKey && !e.altKey && !/^(F\d+|PrintScreen)$/.test(e.key)) return;
    const copy = new KeyboardEvent(e.type, {
      key: e.key, code: e.code, location: e.location, repeat: e.repeat, keyCode: e.keyCode, isComposing: e.isComposing, bubbles: true, cancelable: true,
      ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey,
    });
    document.body.dispatchEvent(copy);
    if (copy.defaultPrevented) { e.preventDefault(); e.stopImmediatePropagation(); } // the app used it
  };
  w.addEventListener("keydown", key, true);
  w.addEventListener("keyup", key, true);
  w.addEventListener("pointerdown", () => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })), true);
};
