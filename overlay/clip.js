// Putting text on the clipboard, and saying whether it actually happened.
//
// The preload used to do this itself, taking `clipboard` from the electron
// module inside the renderer process. In the installed Electron that export is
// not present there, so the call threw -- before the status line was written
// and before any navigation -- and the control did nothing at all. The write
// belongs in the main process, and the renderer must not say "copied" until
// the main process says it did.
//
// No Electron in this file. `deps.writeText` is the only capability, injected,
// so the decision and the wording can be tested against a stand-in that
// succeeds, fails, or throws, without a real clipboard anywhere near the test.

'use strict';

function copyText(text, deps) {
  const t = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text));
  if (!deps || typeof deps.writeText !== 'function') {
    return { ok: false, length: t.length, error: 'no clipboard capability' };
  }
  try {
    deps.writeText(t);
    return { ok: true, length: t.length };
  } catch (e) {
    return { ok: false, length: t.length, error: (e && e.message) || String(e) };
  }
}

module.exports = { copyText };
