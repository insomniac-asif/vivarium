// Where a click goes, and what may honestly be said about it afterwards.
//
// This file has no Electron in it and no side effects. That is the point: the
// decision of where to send someone, and the decision of whether a late answer
// is still worth showing, are the two places this overlay has been wrong in
// ways nothing could catch, because they lived inside a main process that
// cannot be run under test.
//
// Two independent pieces:
//
//   chooseTarget  -- an explicit click beats the pet's own idea of what it is
//                    speaking for. It used to fall through to that idea, so a
//                    clicked terminal row could open the desktop app instead.
//   activate      -- every target produces exactly one outcome, and no outcome
//                    claims more than the evidence supports.
//   createLedger  -- a request belongs to the surface that made it. If that
//                    surface is gone by the time the answer arrives, the answer
//                    is dropped rather than written where nobody will read it
//                    and shown later as though it were current.

'use strict';

// ---- where a click goes -----------------------------------------------------

// `explicit` is a row the user actually clicked: {pid, ccd}. `pet` is what a tap
// on the pet itself means: {focusPid, focusCcd, focusApp}, recomputed once a
// second from whichever session the pet is speaking for.
//
// An explicit target is never mixed with the pet's globals. That mixing is the
// defect: clicking a terminal row set focusPid but left focusApp true from the
// last tick, and the raise then took the app branch and opened the Claude
// desktop app -- a different session entirely, silently, with the card still
// saying it was going to the terminal.
function chooseTarget(explicit, pet) {
  if (explicit !== undefined && explicit !== null) {
    const ccd = typeof explicit.ccd === 'string' && explicit.ccd.trim() ? explicit.ccd : null;
    const rawPid = typeof explicit.pid === 'number' || typeof explicit.pid === 'string'
      ? Number(explicit.pid) : null;
    const pid = Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null;
    if (ccd || pid) return { kind: 'explicit', ccd, pid, app: false };
    // A clicked row with no usable ID must not activate the pet's session.
    return { kind: 'none', ccd: null, pid: null, app: false };
  }

  const p = pet || {};
  if (p.focusCcd) return { kind: 'pet', ccd: String(p.focusCcd), pid: p.focusPid || null, app: false };
  if (p.focusApp) return { kind: 'pet', ccd: null, pid: p.focusPid || null, app: true };
  if (p.focusPid) return { kind: 'pet', ccd: null, pid: Number(p.focusPid), app: false };
  return { kind: 'none', ccd: null, pid: null, app: false };
}

// ---- what may be said about it ----------------------------------------------

// The vocabulary, and what each word is allowed to mean:
//
//   already there  the app was already showing the asked-for session
//   switched       the app's own record now names the asked-for session
//   not verified   it was asked, and the app reports something else
//   requested      an activation was asked for, and nothing here can see where
//                  it landed. This is the honest ceiling for a terminal
//                  session: there is no supported way to ask a terminal window
//                  which conversation it is showing, so "now showing" would be
//                  a claim with no evidence behind it.
//   unsupported    this platform has no way to raise that window at all
//   unavailable    there is nothing to act on -- no handle, or the process is
//                  gone
//
// `done` is called exactly once, with a verdict that always carries the request
// number it answers.
const CONFIRMED = ['already there', 'switched'];
const ATTEMPTED = ['requested'];
const FAILED = ['not verified', 'unsupported', 'unavailable'];

function activate(target, req, deps, done) {
  const finish = (outcome, showing, detail) => {
    done({
      req,
      ccd: target.ccd || null,
      pid: target.pid || null,
      outcome,
      showing: showing || null,
      detail: detail || '',
    });
  };

  if (target.kind === 'none' || (!target.ccd && !target.pid && !target.app)) {
    finish('unavailable', null, 'That session has no window this can reach.');
    return;
  }

  // A session the desktop app knows by name. The app's own record of what it is
  // showing is the only evidence worth reporting, so it is read after the ask.
  if (target.ccd) {
    deps.openSession(target.ccd, (how) => {
      const shown = deps.displayedSession ? deps.displayedSession() : null;
      const landed = !!(shown && shown.ccdSessionId === target.ccd);
      if (landed) {
        finish(how === 'already showing' ? 'already there' : 'switched',
               (shown && shown.title) || null, '');
      } else {
        finish('not verified', (shown && shown.title) || null,
               'The app reports a different session.');
      }
    });
    return;
  }

  // A terminal session, or the app itself. There is no handle here that can be
  // asked where it ended up.
  if (target.app) {
    deps.openSession(null, () => {
      finish('requested', null, 'Asked Claude to come forward.');
    });
    return;
  }

  if (deps.pidAlive && !deps.pidAlive(target.pid)) {
    finish('unavailable', null, 'That process is no longer running.');
    return;
  }
  const attempt = deps.activatePid ? deps.activatePid(target.pid) : { ok: false, reason: 'unsupported' };
  if (attempt && attempt.ok) {
    // Asked, not confirmed, and the wording has to say so: nothing here can see
    // which window came forward.
    finish('requested', null, 'Asked its window to come forward; this cannot confirm it did.');
    return;
  }
  if (attempt && attempt.reason === 'unsupported') {
    finish('unsupported', null, 'Raising a terminal window is not supported on this platform.');
    return;
  }
  finish('unavailable', null, (attempt && attempt.detail) || 'That window could not be raised.');
}

// ---- whether the answer is still worth delivering ---------------------------

// A request belongs to the surface that made it. The hover card is hidden the
// moment a row is activated, while the answer can take seconds to arrive, so an
// answer would be written into a window nobody is looking at -- and shown as
// current the next time that window opened. Requests made by a hidden surface
// are abandoned, and their answers are dropped.
//
// Keyed by surface as well as number, because each window numbers its own
// requests from one and the two would otherwise collide.
function createLedger() {
  const live = new Set();
  const key = (surface, req) => String(surface) + ':' + String(req);
  return {
    open(surface, req) {
      if (req === undefined || req === null) return;
      live.add(key(surface, req));
    },
    // Everything this surface is waiting on is no longer wanted.
    abandon(surface) {
      const prefix = String(surface) + ':';
      let dropped = 0;
      for (const k of Array.from(live)) {
        if (k.indexOf(prefix) === 0) { live.delete(k); dropped++; }
      }
      return dropped;
    },
    // True once, for an answer that is still wanted.
    accept(surface, req) {
      if (req === undefined || req === null) return false;
      const k = key(surface, req);
      if (!live.has(k)) return false;
      live.delete(k);
      return true;
    },
    pending(surface) {
      const prefix = String(surface) + ':';
      let n = 0;
      for (const k of live) if (k.indexOf(prefix) === 0) n++;
      return n;
    },
  };
}

module.exports = { chooseTarget, activate, createLedger, CONFIRMED, ATTEMPTED, FAILED };
