import { EventEmitter } from "node:events";
import { Engine } from "../../src/bridge/engine.mjs";
import { Journal } from "../../src/bridge/journal.mjs";
import { taskEvents } from "../../src/bridge/task-events.mjs";
import { fixtureDirectory } from "./directory.mjs";

// Seed finished work without dispatching a worker. An older event may
// address a recipient even when it did not record a reporting agent.
export function recordCompletedWork(engine, round, { to, ...task }) {
  engine.record(round, taskEvents.queued, { to: to ?? task.agent, message_type: "request" }, task);
  engine.record(round, taskEvents.completed, {}, task);
}

export function taskClock(t) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const clock = {
    elapsed: 0,
    wall: Date.now(),
    advance(ms) {
      clock.elapsed += ms;
      clock.wall += ms;
      t.mock.timers.tick(ms);
    },
  };
  t.mock.method(performance, "now", () => clock.elapsed);
  t.mock.method(Date, "now", () => clock.wall);
  return clock;
}

export class Controlled extends EventEmitter {
  async start({ sessionId }) {
    this.resumeSession = sessionId ?? null;
    this.sessionId = sessionId || "verified-session";
    this.emit("event", {
      type: "session",
      data: { session_id: this.sessionId },
    });
  }
  async send(prompt) {
    this.prompt = prompt;
    this.pending = true;
    return new Promise((resolve, reject) => {
      this.finish = (usage = { tokens: 1 }) => {
        this.pending = false;
        resolve({ text: "ok", usage });
      };
      this.reject = (error) => {
        this.pending = false;
        reject(error);
      };
    });
  }
  async destroy() {
    this.reject?.(new Error("closed"));
  }
  async interrupt() {
    this.interrupts = (this.interrupts || 0) + 1;
    await this.destroy();
  }
}

export function controlledWorkers() {
  const adapters = [];
  const engineOptions = {
    ui: async () => {},
    factory() {
      const adapter = new Controlled();
      adapters.push(adapter);
      return adapter;
    },
  };
  return { adapters, engineOptions };
}

// A factory exception can settle the task normally as "failed". Report it
// outside the engine too, after the fixture has released its resources.
export function noWorkerLaunch(t) {
  return function unexpectedWorker(agent) {
    const error = new Error("Unexpected worker launch for " + agent);
    t.after(() => { throw error; });
    throw error;
  };
}

// Acquire the journal first so constructor and collaboration setup failures
// have the same cleanup as a complete test. A cold reopen can close early.
export function fixtureEngine(t, {
  home = fixtureDirectory("ab-engine-"), journalOptions, seed, preserve = false, ...options
} = {}) {
  const journal = new Journal(home, journalOptions);
  let engine, released = false;
  async function close(mode = { preserve }) {
    if (released) return;
    released = true;
    try {
      await engine?.destroy(mode);
    } finally {
      // A refused preserve leaves the engine live. It still needs its journal.
      if (mode.preserve && engine && !engine.closed) released = false;
      else journal.close();
    }
  }
  // A fresh process can have different workers or journal hooks. When
  // supplied, the new configuration replaces the old one in the same home.
  async function reopen(next = { journalOptions, preserve, ...options }) {
    if (released) throw new Error("Cannot reopen a released test engine");
    await close({ preserve: true });
    return fixtureEngine(t, { ...next, home });
  }
  t.after(async () => {
    try {
      await close();
    } finally {
      if (!released) await close({ preserve: false });
    }
  });
  // Synchronous seed events must precede the constructor's recovery scan.
  seed?.(journal);
  engine = new Engine(journal, options);
  return { home, engine, journal, close, reopen };
}

export function controlledCollaboration(t, options) {
  const home = fixtureDirectory("ab-extreme-");
  const { adapters, engineOptions } = controlledWorkers();
  const fixture = fixtureEngine(t, { home, ...engineOptions, ...options });
  const c = fixture.engine.create({ cwd: home, goal: "Bounded fault injection" });
  return { ...fixture, adapters, c };
}
