/**
 * Batch helpers shared by stock allocation (create DO / edit pick list item).
 */

/** Normalise a batch number for comparison: trimmed, case-insensitive. Empty -> "". */
export function normalizeBatch(batch: string | null | undefined): string {
  return (batch ?? "").trim().toUpperCase();
}

/**
 * Does a stock batch match the batch requested on a pick list row?
 * - Exact match (trimmed, case-insensitive), or
 * - Jotun IFS lot format: pick list shows "4417003-1-*-1:3" while the stock
 *   batch was entered as "4417003" -> treated as the same batch.
 */
export function batchMatches(stockBatch: string | null | undefined, requested: string | null | undefined): boolean {
  const stock = normalizeBatch(stockBatch);
  const req = normalizeBatch(requested);
  if (!stock || !req) return false;
  return stock === req || req.startsWith(stock + "-");
}

/**
 * Re-order stock entries so that entries of the preferred batch come first.
 *
 * - The relative order inside each group is kept (so FIFO stays FIFO).
 * - If no batch is preferred, or no entry matches it, the original order is
 *   returned unchanged — i.e. exactly the previous FIFO behaviour.
 */
export function preferBatchFirst<T extends { batchNumber: string | null }>(
  entries: T[],
  preferredBatch: string | null | undefined
): T[] {
  const preferred = normalizeBatch(preferredBatch);
  if (!preferred) return entries;

  const first: T[] = [];
  const rest: T[] = [];
  for (const entry of entries) {
    if (batchMatches(entry.batchNumber, preferred)) first.push(entry);
    else rest.push(entry);
  }
  return first.length === 0 ? entries : [...first, ...rest];
}
