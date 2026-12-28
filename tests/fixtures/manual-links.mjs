import { readFileSync } from "node:fs";
import { join, posix } from "node:path";

// Follow local links from each guide, including linked manuals.
// Unlinked historical reports refer to their original developer worktrees.
export function missingDocumentationLinks(root, entry, contains) {
  const missing = [];
  const manuals = new Set([entry]);
  const headings = new Set();
  const references = [];
  for (const file of manuals) {
    const text = readFileSync(join(root, file), "utf8");
    // Project links use plain ATX headings with words, spaces and punctuation.
    for (const [, title] of text.matchAll(/^#{1,6}[ \t]+(.+)$/gm)) {
      const slug = title.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replaceAll(" ", "-");
      headings.add(file + "#" + slug);
    }
    for (const [, link] of text.matchAll(/\[[^\]\n]*\]\(([^\s)]+)\)/g)) {
      if (/^(?:https?:|mailto:)/i.test(link)) continue;
      const target = decodeURIComponent(link.split(/[?#]/)[0]);
      const path = target ? posix.join(posix.dirname(file), target) : file;
      if (
        posix.isAbsolute(target) || /[\\:]/.test(target) ||
        path === ".." || path.startsWith("../") || !contains(path)
      ) {
        missing.push(`${file} -> ${link}`);
      } else if (path.endsWith(".md")) {
        manuals.add(path);
        const fragment = link.indexOf("#");
        if (fragment >= 0 && fragment + 1 < link.length) {
          references.push({ file, link, heading: path + decodeURIComponent(link.slice(fragment)) });
        }
      }
    }
  }
  for (const { file, link, heading } of references) {
    if (!headings.has(heading)) missing.push(`${file} -> ${link}`);
  }
  return missing;
}
