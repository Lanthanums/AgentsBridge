import assert from "node:assert/strict";

// Run the same listener contract against the emitted preload and the
// in-browser design fixture. Only the update payload reaches the subscriber.
export function checkSubscriptions(subscribe, update) {
  const received = [];
  function receive(...args) { received.push(args); }
  const first = subscribe(receive);
  const other = subscribe(receive);
  const initial = { type: "bootstrap", replay: false, connected: true, events: [] };
  update(initial);
  assert.deepEqual(received.splice(0), [[initial], [initial]]);
  assert.equal(first(), undefined);
  first();
  const later = { type: "events", events: [] };
  update(later);
  assert.deepEqual(received.splice(0), [[later]]);
  other();
  const current = subscribe(receive);
  other();
  update(later);
  assert.deepEqual(received.splice(0), [[later]]);
  current();

  // Listener changes during delivery apply on the next update.
  const calls = [];
  let cancelNext;
  const cancelFirst = subscribe(() => {
    calls.push("first");
    cancelFirst();
    cancelSecond();
    cancelNext = subscribe(() => calls.push("next"));
  });
  const cancelSecond = subscribe(() => calls.push("second"));
  update(initial);
  assert.deepEqual(calls, ["first", "second"]);
  update(later);
  assert.deepEqual(calls, ["first", "second", "next"]);
  cancelNext();
}
