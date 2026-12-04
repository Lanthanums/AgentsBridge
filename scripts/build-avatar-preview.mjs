import { build } from "esbuild";
import { copyFileSync } from "node:fs";

await build({
  entryPoints: ["src/ui/avatar-preview.tsx"],
  outfile: "outputs/avatar-preview/avatar-preview.js",
  bundle: true,
  jsx: "automatic",
  loader: { ".woff2": "file" },
  assetNames: "fonts/[name]",
});
copyFileSync("src/ui/avatar-preview.html", "outputs/avatar-preview/index.html");
