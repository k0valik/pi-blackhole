/**
 * Shared source-entry chunking helpers.
 *
 * Extracted from the legacy consolidation pipeline because they are generic,
 * branch/coverage-safe primitives used by the checkpoint observer too:
 * - capSourceEntriesToTokens keeps the oldest contiguous prefix (coverage may
 *   only advance over what was actually delivered);
 * - trimSerializedPrefix bisects source entries until their source-addressed
 *   serialization fits the worker input budget.
 */
import { estimateEntryTokens, estimateStringTokens } from "./tokens.js";
import {
  serializeSourceAddressedBranchEntries,
  type SerializeConversationOptions,
} from "./serialize.js";
import type { Entry } from "./ledger/types.js";

/**
 * Cap source entries to maxTokens by keeping the OLDEST contiguous prefix,
 * walking forward until the token budget is exceeded.
 * Reuses estimateEntryTokens (the same estimator rawTokensAfterIndex uses for
 * the trigger) so the cap and the trigger never drift apart (#110).
 *
 * The prefix direction is a correctness requirement, not a preference: the
 * stage's coversUpToId is the last kept entry, so a suffix cap (newest first)
 * would let coverage claim the branch tip while the older entries it skipped
 * were never sent to the model — and never observed again. With a prefix,
 * everything from the cursor up to coversUpToId has been delivered, and the
 * rest stays in the backlog for the drain batches.
 */
export function capSourceEntriesToTokens(entries: Entry[], maxTokens: number): Entry[] {
  let totalTokens = 0;
  const kept: Entry[] = [];
  for (const entry of entries) {
    const estTokens = estimateEntryTokens(entry);
    if (totalTokens + estTokens > maxTokens) {
      // Prefix walk stops as soon as the budget is exceeded — except for the
      // first entry itself: a single oversized first entry is still included
      // (kept.length === 0) so a model that can fit it still makes progress.
      if (kept.length > 0) break;
      kept.push(entry);
      break;
    }
    kept.push(entry);
    totalTokens += estTokens;
  }
  return kept;
}

/**
 * Trim source entries from the tail until the serialized chunk fits
 * maxTokens, keeping prefix order. Bisected (logarithmic serializations),
 * not one-entry-at-a-time: a backlog of many small entries would otherwise
 * re-serialize the whole retained prefix per peeled entry on the compaction
 * hot path. Always retains at least one entry — a single oversized head
 * entry still reaches the fit check, which then skips it and aborts with
 * the cursor unmoved rather than claiming progress it cannot make.
 */
export function trimSerializedPrefix(
  entries: Entry[],
  maxTokens: number,
  serializeOptions: SerializeConversationOptions = {},
): Entry[] {
  if (entries.length === 0) return entries;
  const fits = (count: number): boolean =>
    estimateStringTokens(
      serializeSourceAddressedBranchEntries(entries.slice(0, count), serializeOptions).text,
    ) <= maxTokens;
  if (fits(entries.length)) return entries;
  let lo = 1;
  let hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return entries.slice(0, lo);
}
