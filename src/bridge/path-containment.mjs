import { isAbsolute, relative, sep } from "node:path";

export function containsPath(root, candidate) {
  const subpath = relative(root, candidate);
  return (
    !isAbsolute(subpath) && subpath !== ".." && !subpath.startsWith(`..${sep}`)
  );
}
