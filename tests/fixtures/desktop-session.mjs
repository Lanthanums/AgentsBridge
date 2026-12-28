import { addAbortListener } from "node:events";
import { createDesktopSession } from "../../src/desktop/collaboration-session.mjs";

// Own the session across setup, assertions and early returns. Tests can
// still exercise close or reportWindowClose explicitly before teardown.
export function fixtureDesktopSession(t, options) {
  const session = createDesktopSession(options);
  t.after(session.close);
  return session;
}

// onOpen may close the session synchronously, before subscribe returns.
// addAbortListener also delivers an abort that has already happened.
export function holdSubscription(signal) {
  return new Promise(resolve => addAbortListener(signal, resolve));
}
