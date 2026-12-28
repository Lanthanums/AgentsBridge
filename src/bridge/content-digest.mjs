import { createHash } from "node:crypto";

/** @param {string | Buffer} content */
export function contentSha256(content) {
  return createHash("sha256").update(content).digest("hex");
}
