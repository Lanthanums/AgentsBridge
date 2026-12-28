import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { isDirectRun } from "../src/bridge/entrypoint.mjs";
import { publishFile } from "../src/bridge/file-publication.mjs";
import { avatarPreviewInputs } from "./source-files.mjs";
import { ensureGeneratedDirectory } from "./generated-directory.mjs";

// The preview shares its directory with independent screenshots and reports.
// Publish the whole page in one rename, without replacing that directory.
async function buildAvatarPreview() {
  const stage = ensureGeneratedDirectory(process.cwd(), "outputs/avatar-preview");
  let page = readFileSync(avatarPreviewInputs.page, "utf8");
  const script = "avatar-preview.js";
  const { outputFiles } = await build({
    entryPoints: [avatarPreviewInputs.entry],
    outfile: script,
    write: false,
    bundle: true,
    jsx: "automatic",
    loader: { ".woff2": "dataurl" },
  });

  if (outputFiles.length !== 2) throw new Error("Expected only preview CSS and JavaScript");
  /** @param {string} filename @param {string} type @param {string} attribute */
  function embed(filename, type, attribute) {
    const file = outputFiles.find((output) => basename(output.path) === filename);
    const reference = `${attribute}="${filename}"`;
    if (!file || page.split(reference).length !== 2)
      throw new Error("Expected a single asset in the preview template: " + filename);
    const data = Buffer.from(file.contents).toString("base64");
    page = page.replace(reference, `${attribute}="data:text/${type};charset=utf-8;base64,${data}"`);
  }
  embed("avatar-preview.css", "css", "href");
  embed(script, "javascript", "src");
  publishFile(join(stage.path, "index.html"), page, undefined, { checkOutput: stage.assertCurrent });
}

if (isDirectRun(import.meta)) {
  parseArgs();
  await buildAvatarPreview();
}
