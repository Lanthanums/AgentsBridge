/** @param {{ maxBytes?: number, onOverflow?: () => void }} [options] */
export function createLineFramer({ maxBytes, onOverflow } = {}) {
  let pending = "";
  let pendingBytes = 0;
  let overflowed = false;

  function takeTail() {
    const line = pending;
    pending = "";
    pendingBytes = 0;
    return line;
  }

  /** @param {string} fragment */
  function append(fragment) {
    if (maxBytes !== undefined) {
      pendingBytes += Buffer.byteLength(fragment);
      if (pendingBytes > maxBytes) {
        overflowed = true;
        takeTail();
        onOverflow?.();
        return false;
      }
    }
    pending += fragment;
    return true;
  }

  return {
    get overflowed() {
      return overflowed;
    },
    /** @param {string} text */
    *push(text) {
      if (overflowed) return;
      let start = 0;
      let newline;
      while ((newline = text.indexOf("\n", start)) >= 0) {
        if (!append(text.slice(start, newline))) return;
        yield takeTail();
        if (overflowed) return;
        start = newline + 1;
      }
      append(text.slice(start));
    },
    takeTail,
  };
}
