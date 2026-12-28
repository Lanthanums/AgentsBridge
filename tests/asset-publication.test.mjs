import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mockBuiltin, restoreBuiltins } from "./fixtures/builtin-mocks.mjs";
import { copyAssets, publishAppIcons, readAppIconSource } from "../scripts/asset-publication.mjs";
import { publishGeneratedFiles } from "../scripts/generated-files.mjs";
import fs, { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fixtureArtifactStage, fixtureDirectory } from "./fixtures/directory.mjs";

test("interruption between icon renames never stages a mixed pair and regeneration releases the gate", () => {
  const target = fixtureDirectory("ab-icon-crash-");
  const assets = join(target, "assets");
  mkdirSync(assets);
  writeFileSync(join(assets, "app-icon.svg"), "source");
  const png = join(assets, "app-icon.png");
  const ico = join(assets, "app-icon.ico");
  writeFileSync(png, "previous PNG");
  writeFileSync(ico, "previous ICO");
  const status = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === ${JSON.stringify(ico)}) process.exit(77);
    };
    syncBuiltinESMExports();
    const { publishAppIcons, readAppIconSource } = await import(${JSON.stringify(new URL("../scripts/asset-publication.mjs", import.meta.url).href)});
    publishAppIcons(readAppIconSource(${JSON.stringify(target)}), { png: Buffer.from("new PNG"), ico: Buffer.from("new ICO") });
  `], { windowsHide: true, timeout: 10000 });
  assert.equal(status.status, 77, status.stderr?.toString());
  assert.equal(readFileSync(png, "utf8"), "previous PNG");
  assert.equal(readFileSync(ico, "utf8"), "new ICO");
  const stage = fixtureArtifactStage();
  const destination = join(stage.path, "assets");
  const copy = () => copyAssets(target, stage, () => true);
  assert.throws(copy, /generate:icon/);
  assert.equal(fs.existsSync(destination), false);
  publishAppIcons(readAppIconSource(target), { png: Buffer.from("fixed PNG"), ico: Buffer.from("fixed ICO") });
  copy();
  assert.deepEqual(readdirSync(destination).sort(), ["app-icon.ico", "app-icon.png", "app-icon.svg"]);
  assert.equal(readFileSync(join(destination, "app-icon.png"), "utf8"), "fixed PNG");
  assert.equal(readFileSync(join(destination, "app-icon.ico"), "utf8"), "fixed ICO");
});

test("an interrupted first install removes its new ICO and a failed rollback stays visible", (t) => {
  const target = fixtureDirectory("ab-icon-recovery-");
  const assets = join(target, "assets");
  mkdirSync(assets);
  writeFileSync(join(assets, "app-icon.svg"), "source");
  const ico = join(assets, "app-icon.ico");
  const primary = new Error("cannot publish master");
  const rollback = new Error("restore failed");
  const replace = fs.renameSync;
  let writes = 0;
  mockBuiltin(t, fs, "renameSync", (from, to) => {
    if (to === ico && ++writes < 3) return replace(from, to);
    if (to === ico) throw rollback;
    throw primary;
  });
  const publish = () => publishAppIcons(readAppIconSource(target), { png: Buffer.from("master"), ico: Buffer.from("windows") });
  assert.throws(publish, (error) => error === primary);
  assert.deepEqual(readdirSync(assets), ["app-icon.svg"]);
  writeFileSync(ico, "previous");
  assert.throws(publish, (error) => {
    assert.deepEqual(error.errors, [primary, rollback]);
    return error.cause === primary;
  });
  assert.throws(() => copyAssets(target, fixtureArtifactStage(), () => true), /generate:icon/);
  restoreBuiltins(t);
  publish();
  assert.equal(readFileSync(ico, "utf8"), "windows");
});

for (const stale of ["png", "ico", "marker", "none"]) {
  test("checking committed icons cannot replace or repair " + stale, () => {
    const dir = fixtureDirectory("ab-icon-check-");
    const assets = join(dir, "assets");
    mkdirSync(assets);
    const pair = { svg: "source", png: Buffer.from("master"), ico: Buffer.from("windows") };
    writeFileSync(join(assets, "app-icon.svg"), pair.svg);
    for (const ext of ["png", "ico"])
      writeFileSync(join(assets, "app-icon." + ext), stale === ext ? "mismatch" : pair[ext]);
    const marker = join(dir, "outputs/app-icon.incomplete");
    if (stale === "marker") {
      mkdirSync(join(dir, "outputs"));
      writeFileSync(marker, "pending");
    }
    const snapshot = () => readdirSync(assets).map((name) => {
      const path = join(assets, name);
      const { ino, mtimeNs } = fs.statSync(path, { bigint: true });
      return [name, ino, mtimeNs, readFileSync(path)];
    });
    const before = snapshot();
    const check = () => publishAppIcons(readAppIconSource(dir), pair, { check: true });
    if (stale === "none") check();
    else assert.throws(check, /generate:icon/);
    assert.deepEqual(snapshot(), before);
    assert.equal(fs.existsSync(marker), stale === "marker");
  });
}

for (const race of ["before", "between", "same bytes", "rollback", "final"]) {
  test("icon publication preserves another interruption marker " + race, (t) => {
    const root = fixtureDirectory("ab-marker-conflict-");
    const assets = join(root, "assets");
    const marker = join(root, "outputs/app-icon.incomplete");
    mkdirSync(assets);
    mkdirSync(join(root, "outputs"));
    writeFileSync(join(assets, "app-icon.svg"), "source");
    const png = join(assets, "app-icon.png");
    const ico = join(assets, "app-icon.ico");
    for (const file of [png, ico]) writeFileSync(file, "old");
    if (race === "same bytes") writeFileSync(marker, "");
    let owner;
    function edit() {
      if (race === "same bytes") fs.renameSync(marker, marker + ".previous");
      writeFileSync(marker, race === "same bytes" ? "" : "changed");
      owner = fs.lstatSync(marker, { bigint: true }).ino;
    }
    const rename = fs.renameSync;
    const sync = fs.fsyncSync;
    if (race === "before") {
      mockBuiltin(t, fs, "fsyncSync", fd => {
        sync(fd);
        if (!owner) edit();
      });
    } else {
      mockBuiltin(t, fs, "renameSync", (from, to) => {
        if (race === "rollback" && to === png) {
          edit();
          throw new Error("image failed");
        }
        rename(from, to);
        if (!owner && to === (race === "final" ? png : ico) && race !== "rollback") edit();
      });
    }
    const pair = { png: Buffer.from("new"), ico: Buffer.from("new") };
    assert.throws(() => publishAppIcons(readAppIconSource(root), pair), error =>
      race === "rollback" ? error.cause?.message === "image failed" : /marker|rollback failed/i.test(error.message));
    restoreBuiltins(t);
    assert.ok(owner);
    assert.equal(fs.lstatSync(marker, { bigint: true }).ino, owner);
    assert.equal(readFileSync(marker, "utf8"), race === "same bytes" ? "" : "changed");
    const expected = race === "final" ? "new" : "old";
    assert.deepEqual([ico, png].map(file => readFileSync(file, "utf8")), [expected, expected]);
    assert.throws(() => copyAssets(root, fixtureArtifactStage(), () => true), /generate:icon/);
  });
}

for (const phase of ["first", "last"]) {
  test("a lost marker cannot make an edited icon pair installable after the " + phase + " rename", (t) => {
    const root = fixtureDirectory("ab-marker-missing-");
    const assets = join(root, "assets");
    const marker = join(root, "outputs/app-icon.incomplete");
    mkdirSync(assets);
    writeFileSync(join(assets, "app-icon.svg"), "source");
    const ico = join(assets, "app-icon.ico");
    const trigger = phase === "first" ? ico : join(assets, "app-icon.png");
    const rename = fs.renameSync;
    mockBuiltin(t, fs, "renameSync", (from, to) => {
      rename(from, to);
      if (to === trigger) {
        rename(marker, marker + ".saved");
        writeFileSync(ico, "edited");
      }
    });
    assert.throws(() => publishAppIcons(readAppIconSource(root), {
      png: Buffer.from("png"), ico: Buffer.from("ico"),
    }));
    restoreBuiltins(t);
    assert.equal(readFileSync(ico, "utf8"), "edited");
    assert.throws(() => copyAssets(root, fixtureArtifactStage(), () => true), /generate:icon/);
  });
}

test("packaging rechecks the icon marker after reading assets", () => {
  const root = fixtureDirectory("ab-marker-copy-");
  mkdirSync(join(root, "assets"));
  assert.throws(() => copyAssets(root, fixtureArtifactStage(), () => {
    writeFileSync(join(root, "outputs/app-icon.incomplete"), "");
    return true;
  }), /generate:icon/);
});

for (const kind of ["text", "directory", "hard link"]) {
  test("icon regeneration leaves an unrecognized marker intact for " + kind, () => {
    const root = fixtureDirectory("ab-marker-type-");
    mkdirSync(join(root, "assets"));
    writeFileSync(join(root, "assets/app-icon.svg"), "source");
    mkdirSync(join(root, "outputs"));
    const marker = join(root, "outputs/app-icon.incomplete");
    if (kind === "directory") mkdirSync(marker);
    else writeFileSync(marker, kind === "text" ? "keep" : "");
    if (kind === "hard link") fs.linkSync(marker, marker + ".other");
    const original = fs.lstatSync(marker, { bigint: true });
    assert.throws(() => publishAppIcons(readAppIconSource(root), {
      png: Buffer.from("master"), ico: Buffer.from("win"),
    }), /marker/i);
    assert.deepEqual(readdirSync(join(root, "assets")), ["app-icon.svg"]);
    assert.equal(fs.lstatSync(marker, { bigint: true }).ino, original.ino);
  });
}

for (const name of ["app-icon.png", "app-icon.ico", "app-icon.svg", "cli-capabilities.json"]) {
  test("packaging detects an edit or omission of " + name + " during the copy", () => {
    const root = fixtureDirectory("ab-asset-copy-");
    const assets = join(root, "assets");
    const file = join(assets, name);
    mkdirSync(assets);
    writeFileSync(file, "initial");
    assert.throws(() => copyAssets(root, fixtureArtifactStage(), path => {
      if (path === file) writeFileSync(file, "updated");
      return true;
    }), /asset.*changed/i);
    assert.equal(readFileSync(file, "utf8"), "updated");
    assert.throws(() => copyAssets(root, fixtureArtifactStage(), path => path !== file), /asset.*changed/i);
    const latest = fixtureArtifactStage();
    copyAssets(root, latest, () => true);
    assert.equal(readFileSync(join(latest.path, "assets", name), "utf8"), "updated");
  });
}

for (const obstacle of ["existing file", "junction", "replaced directory", "unexpected file"]) {
  test("asset staging detects a destination collision: " + obstacle, () => {
    const root = fixtureDirectory("ab-asset-collision-");
    const source = join(root, "assets");
    const stage = fixtureArtifactStage();
    const destination = join(stage.path, "assets");
    const nested = join(destination, "fonts");
    const other = join(root, "other");
    mkdirSync(join(source, "fonts"), { recursive: true });
    mkdirSync(other);
    writeFileSync(join(source, "fonts/a"), "new");
    let inserted = false;
    const copy = () => {
      copyAssets(root, stage, path => {
        if (path === join(source, "fonts") && obstacle === "junction") {
          fs.symlinkSync(other, nested, "junction");
          inserted = true;
        }
        if (path === join(source, "fonts/a") && obstacle !== "junction") {
          if (obstacle === "replaced directory") {
            assert.equal(fs.realpathSync.native(nested), nested);
            fs.renameSync(nested, join(root, "moved"));
            mkdirSync(nested);
          } else {
            writeFileSync(join(nested, obstacle === "unexpected file" ? "extra" : "a"), "keep");
          }
          inserted = true;
        }
        return true;
      });
      stage.files();
    };
    assert.throws(copy);
    assert.ok(inserted);
    assert.deepEqual(readdirSync(other), []);
    if (obstacle === "existing file") assert.equal(readFileSync(join(nested, "a"), "utf8"), "keep");
  });
}

test("the first capability publication cannot join an in-progress package", () => {
  const root = fixtureDirectory("ab-first-manifest-");
  const assets = join(root, "assets");
  mkdirSync(assets);
  const file = join(assets, "cli-capabilities.json");
  assert.throws(() => copyAssets(root, fixtureArtifactStage(), path => {
    if (path === assets) writeFileSync(file, "{}");
    return true;
  }), /asset.*changed/i);
  assert.equal(readFileSync(file, "utf8"), "{}");
});

test("packaging refuses a replaced asset directory even when neither has an icon cache", () => {
  const target = fixtureDirectory("ab-copy-owner-");
  const assets = join(target, "assets");
  mkdirSync(assets);
  writeFileSync(join(assets, "app-icon.png"), "old");
  assert.throws(() => copyAssets(target, fixtureArtifactStage(), (path) => {
    if (path === assets) {
      fs.renameSync(assets, join(target, "previous"));
      mkdirSync(assets);
      writeFileSync(join(assets, "app-icon.png"), "unrelated");
    }
    return true;
  }), /Asset directory changed/);
});

for (const edit of ["first before", "second before", "first between", "second between", "rollback"]) {
  test("publishing two images preserves external edits to " + edit, () => {
    const dir = fixtureDirectory("ab-edited-pair-");
    const first = join(dir, "first"), second = join(dir, "second");
    const marker = join(dir, "incomplete");
    const edited = edit.startsWith("second") ? second : first;
    const reason = new Error("source no longer current");
    const before = edit.endsWith("before");
    const changed = edit === "first between" ? "new" : "ext";
    for (const path of [first, second]) writeFileSync(path, "old");
    let checks = 0, owner;
    assert.throws(() => publishGeneratedFiles([
      { path: first, content: Buffer.from("new") },
      { path: second, content: Buffer.from("new") },
    ], {
      marker,
      checkSource() {
        if (++checks !== (before ? 1 : 2)) return;
        if (edit === "first between") fs.renameSync(first, join(dir, "moved"));
        writeFileSync(edited, changed);
        owner = fs.lstatSync(edited, { bigint: true }).ino;
        if (edit === "rollback") throw reason;
      },
    }), edit === "rollback" ? error => error.cause === reason : /changed|rollback failed/);
    assert.equal(fs.lstatSync(edited, { bigint: true }).ino, owner);
    assert.equal(readFileSync(edited, "utf8"), changed);
    assert.equal(readFileSync(edited === first ? second : first, "utf8"), "old");
    assert.equal(fs.existsSync(marker), !before && edited === first);
  });
}

test("a conflict after the second rename keeps the pair incomplete without a one-sided rollback", (t) => {
  const dir = fixtureDirectory("ab-pair-completed-");
  const first = join(dir, "first"), second = join(dir, "second");
  const marker = join(dir, "incomplete");
  const rename = fs.renameSync;
  mockBuiltin(t, fs, "renameSync", (from, to) => {
    rename(from, to);
    if (to === second) writeFileSync(first, "ext");
  });
  assert.throws(() => publishGeneratedFiles([
    { path: first, content: Buffer.from("one") },
    { path: second, content: Buffer.from("two") },
  ], { marker }), /Publication candidate changed/);
  restoreBuiltins(t);
  assert.equal(readFileSync(first, "utf8"), "ext");
  assert.equal(readFileSync(second, "utf8"), "two");
  assert.ok(fs.existsSync(marker));
});

test("regeneration never claims a pending icon just because its name is familiar", () => {
  const root = fixtureDirectory("ab-pending-icon-");
  const assets = join(root, "assets");
  mkdirSync(assets);
  writeFileSync(join(assets, "app-icon.svg"), "source");
  const pending = join(assets, ".app-icon.png.pending");
  writeFileSync(pending, "external contents");
  assert.throws(() => publishAppIcons(readAppIconSource(root), { png: Buffer.from("new"), ico: Buffer.from("new") }), { code: "EEXIST" });
  assert.equal(readFileSync(pending, "utf8"), "external contents");
});
