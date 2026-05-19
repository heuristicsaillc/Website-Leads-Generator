/**
 * Bounded concurrency pool — deterministic parallelism without agent frameworks.
 */
export async function mapPool(limit, items, iterator) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  const cap = Math.max(1, Math.min(limit, items.length));

  async function worker() {
    for (;;) {
      const i = nextIndex++;
      if (i >= items.length) break;
      results[i] = await iterator(items[i], i);
    }
  }

  await Promise.all(Array.from({ length: cap }, () => worker()));
  return results;
}
