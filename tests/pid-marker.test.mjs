import assert from "node:assert/strict";
import { linkSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { readPidMarker, waitForPidMarker } from "../scripts/pid-marker.mjs";
import { fixtureDirectory } from "./fixtures/directory.mjs";

test("a PID marker is one bounded positive decimal usable by the process observer", () => {
  const path = join(fixtureDirectory("ab-pid-"), "worker.pid");
  assert.equal(readPidMarker(path), undefined);
  for (const value of ["", " \t\n", "\uFEFF"]) {
    writeFileSync(path, value);
    assert.equal(readPidMarker(path), undefined);
  }
  for (const value of ["123", "\uFEFF 123 \r\n", "123".padStart(64)]) {
    writeFileSync(path, value);
    const marker = readPidMarker(path);
    assert.equal(marker.pid, 123);
    marker.assertCurrent();
  }
  for (const value of ["0", "-1", "+1", "01", "1.0", "1e2", "0x20", "123\n123", "123".padStart(65), "2147483648"]) {
    writeFileSync(path, value);
    assert.throws(() => readPidMarker(path), /INVALID_PID_MARKER/, value);
  }
});

test("fixture polling waits for content, and rejects changes before returning a PID", async () => {
  const root = fixtureDirectory("ab-pid-wait-");
  const path = join(root, "worker.pid");
  writeFileSync(path, "");
  await assert.rejects(waitForPidMarker(path, { timeout: 0 }), /PID_MARKER_TIMEOUT/);
  const waiting = waitForPidMarker(path, { timeout: 1000 });
  writeFileSync(path, "123");
  assert.equal(await waiting, 123);

  const stale = new Error("no longer this run");
  await assert.rejects(waitForPidMarker(path, {
    timeout: 1000,
    assertCurrent() { throw stale; },
  }), error => error === stale);

  let checks = 0;
  await assert.rejects(waitForPidMarker(path, {
    timeout: 1000,
    assertCurrent() {
      if (++checks === 2) {
        renameSync(path, join(root, "former"));
        writeFileSync(path, "123");
      }
    },
  }), /INVALID_PID_MARKER/);
  const marker = readPidMarker(path);
  writeFileSync(path, "124");
  assert.throws(marker.assertCurrent, /INVALID_PID_MARKER/);
});

test("PID publication waits the elapsed timeout across clock changes", async (t) => {
  const root = fixtureDirectory("ab-pid-clock-");
  let wall = Date.now(), elapsed = 0;
  t.mock.method(Date, "now", () => wall);
  t.mock.method(performance, "now", () => elapsed);

  for (const expired of [false, true]) {
    const path = join(root, expired ? "late.pid" : "early.pid");
    let samples = 0;
    const pid = waitForPidMarker(path, {
      timeout: 10, interval: 1,
      assertCurrent() {
        if (++samples === 1) {
          wall += expired ? -3600000 : 3600000;
          elapsed += expired ? 10 : 9;
        } else if (samples === 2) writeFileSync(path, "123");
      },
    });
    if (expired) await assert.rejects(pid, /PID_MARKER_TIMEOUT/);
    else assert.equal(await pid, 123);
  }
});

test("a directory or a hard-linked file cannot stand in for a PID marker", () => {
  const root = fixtureDirectory("ab-pid-link-");
  const path = join(root, "worker.pid");
  mkdirSync(join(root, "directory"));
  assert.throws(() => readPidMarker(join(root, "directory")), /INVALID_PID_MARKER/);
  writeFileSync(path, "123");
  linkSync(path, join(root, "other"));
  assert.throws(() => readPidMarker(path), /INVALID_PID_MARKER/);
});
