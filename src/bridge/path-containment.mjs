import { isAbsolute, relative, sep } from "node:path";

/**
 * Includes the root itself. Canonicalize paths first for physical containment.
 * @param {string} root
 * @param {string} candidate
 */
export function containsPath(root, candidate) {
  const subpath = relative(root, candidate);
  return (
    !isAbsolute(subpath) && subpath !== ".." && !subpath.startsWith(`..${sep}`)
  );
}
