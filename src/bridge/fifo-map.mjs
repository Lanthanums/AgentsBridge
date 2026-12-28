// Refreshing a key replaces its value without making it newer. Inserting
// into a full map evicts exactly one entry, in first-in order.
/**
 * @template K,V
 * @param {Map<K,V>} map @param {NoInfer<K>} key @param {NoInfer<V>} value @param {number} limit
 */
export function setWithFifoLimit(map, key, value, limit) {
  map.set(key, value);
  if (map.size <= limit) return;
  const oldest = map.keys().next();
  if (!oldest.done) map.delete(oldest.value);
}
