import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Older installer runtimes may lack import.meta.main. An eval argument can
// name the imported file without making it the process entry point.
/** @param {{ main?: boolean, url: string }} meta */
export function isDirectRun({ main, url }) {
  if (typeof main === "boolean") return main;
  const entry = process.argv[1];
  const evaluatesSource = process.execArgv.some((arg) =>
    /^-(?:e|p|ep|pe)$/.test(arg) || /^--(?:eval|print)(?:=|$)/.test(arg),
  );
  if (!entry || evaluatesSource) return false;
  try {
    const executable = realpathSync(entry);
    const module = realpathSync(fileURLToPath(url));
    return process.platform === "win32"
      ? executable.toLowerCase() === module.toLowerCase()
      : executable === module;
  } catch {
    return false;
  }
}
