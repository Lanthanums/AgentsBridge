import { EventEmitter } from "node:events";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Engine } from "../../src/bridge/engine.mjs";
import { Journal } from "../../src/bridge/journal.mjs";
import { withAsyncCleanup } from "../../src/bridge/system-errors.mjs";

export async function startDaemon({ home }) {
  if (process.env.AGENTSBRIDGE_NO_UI !== "1") throw new Error("fixture launched without suppressing UI");
  const scenario = process.env.FIXTURE_LIVE;
  if (scenario === "setup") throw new Error("fixture startup failed");
  function replaceHome() {
    renameSync(home, home + "-prior");
    mkdirSync(home);
    writeFileSync(join(home, "marker"), "other");
  }
  if (scenario === "startup-replaced") {
    replaceHome();
    return {
      engine: { create() { throw new Error("Unexpected creation after directory replacement"); } },
      async close() { writeFileSync(home + "-closed", "yes"); },
    };
  }
  let serial = 0;
  class Worker extends EventEmitter {
    async start({ env }) {
      this.collab = env.AGENTSBRIDGE_COLLAB_ID;
      this.agent = env.AGENTSBRIDGE_AGENT;
      this.sessionId = scenario === "reused" ? this.agent : "session-" + ++serial;
      if (scenario === "reused-older" && engine.get(this.collab).upstream) this.sessionId = "session-1";
      if (scenario === "same-id-per-round") this.sessionId = this.collab;
      this.emit("event", { type: "session", data: { session_id: this.sessionId } });
      return this.sessionId;
    }
    async send(prompt) {
      const current = engine.get(this.collab);
      const targets = /Targets: (.*?)\. /.exec(prompt);
      let text;
      if (current.upstream) {
        if (scenario === "handoff-failure") throw new Error("fixture handoff failure");
        const facts = JSON.parse(prompt.split("\n").find((line) => line.startsWith("{")));
        if (scenario === "extra-handoff" && !this.sent) {
          this.sent = true;
          if (this.agent !== "codex")
            engine.send({ collab_id: current.id, from: this.agent, to: "codex", body: "Unexpected extra task" });
        }
        const ack = scenario === "wrong-code" ? "NOT_HANDOFF_OK" : "HANDOFF_OK";
        const goal = scenario === "wrong-goal" ? "something else" : facts.goal;
        const source = scenario === "wrong-id" ? facts.collab_id + "1" : facts.collab_id;
        text = scenario === "unread" ? ack : ack + " " + source + " " + goal;
        if (scenario === "formatted") text = [ack, "Source: " + source, "Goal: " + goal].join("\n");
      } else if (targets) {
        if (scenario === "task" || scenario === "both") throw new Error("fixture model failure");
        const recipients = targets[1].split(", ").filter(Boolean);
        if (scenario === "extra") recipients.push("codex");
        if (scenario === "duplicate") recipients.push(recipients[0]);
        for (const to of recipients) {
          if (scenario === "missing") continue;
          engine.send({ collab_id: current.id, from: this.agent, to, body: "Reply ACK_TO_" + this.agent.toUpperCase() });
        }
        text = "SENT_" + this.agent.toUpperCase();
      } else {
        if (scenario === "extra-wake" && this.agent === "kimi" && !this.sent) {
          this.sent = true;
          engine.send({ collab_id: current.id, from: this.agent, to: "dsh", type: "result", body: "Extra wakeup" });
        }
        if (scenario === "extra-child" && this.agent === "kimi" && !this.sent) {
          this.sent = true;
          engine.send({ collab_id: current.id, from: this.agent, to: "codex", body: "Unexpected extra task" });
        }
        text = scenario === "no-ack" ? "ok" : /ACK_TO_\w+/.exec(prompt)?.[0] ?? "RECEIVED";
      }
      return { text, session_id: this.sessionId };
    }
    async interrupt() {}
    async destroy() {}
  }

  const resources = new DisposableStack();
  const journal = resources.use(new Journal(home));
  let engine;
  function release() {
    return withAsyncCleanup(() => engine?.destroy(), () => resources.dispose());
  }

  try {
    engine = new Engine(journal, { factory: () => new Worker() });
    if (scenario === "clock") {
      const now = Date.now;
      const timer = Object.getOwnPropertyDescriptor(performance, "now");
      resources.defer(() => {
        Date.now = now;
        if (timer) Object.defineProperty(performance, "now", timer);
        else delete performance.now;
      });
      let wall = now(), elapsed = 0;
      Date.now = () => wall += 3600000;
      performance.now = () => elapsed;
      const waits = new Map();
      const wait = engine.wait.bind(engine);
      engine.wait = (id, ms, options) => {
        const { collabId } = engine.resolveTask(id);
        const count = waits.get(collabId) ?? 0;
        // Each wait takes 1.5 ms. Keep the fraction until the next timeout is requested.
        if (ms !== 360000 - Math.floor(count * 1.5)) throw new Error("Invalid wait interval");
        waits.set(collabId, count + 1);
        elapsed += 1.5;
        return wait(id, ms, options);
      };
    }
    // Simulate a full global page before this round. The indexed per-round
    // iterator can still return the actual delivery events.
    if (scenario === "paged") journal.events = () => [];
    if (scenario === "wrong-task") {
      const scan = journal.scan.bind(journal);
      journal.scan = function* (options) {
        for (const event of scan(options)) {
          if (event.data?.from === "dsh" && event.data?.type === "request") {
            const target = Object.values(engine.get(event.collab_id).tasks)
              .find((task) => task.message_type === "result" && task.reply_to === event.task_id);
            if (target) {
              // A different task carrying the correct text is still not this request.
              target.summary = "ACK_TO_DSH";
              yield { ...event, task_id: target.id };
              continue;
            }
          }
          yield event;
        }
      };
    }
  } catch (failure) {
    return withAsyncCleanup(() => { throw failure; }, release);
  }
  return {
    engine, journal,
    async close() {
      await release();
      if (scenario === "close-replaced") replaceHome();
      if (scenario === "close" || scenario === "both") throw new Error("fixture shutdown failed");
    },
  };
}
