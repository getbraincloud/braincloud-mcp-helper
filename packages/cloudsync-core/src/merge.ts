import { merge } from 'node-diff3';

export interface Merge3Labels {
  /** Label for the local side in conflict markers (default "local"). */
  local?: string;
  /** Label for the brainCloud side in conflict markers (default "brainCloud"). */
  remote?: string;
}

export interface Merge3Result {
  /** The merged text. On conflict, contains git-style `<<<<<<< / ======= / >>>>>>>` markers. */
  merged: string;
  /** True if any hunk overlapped and could not be auto-merged. */
  conflict: boolean;
}

/**
 * Three-way merge of cloud-code script bodies:
 *   local  — the working-tree body
 *   base   — the last-synced body (recovered from brainCloud version history)
 *   remote — the current brainCloud body
 *
 * Non-overlapping edits on each side merge cleanly. Identical edits on both sides collapse to one
 * (no false conflict). Only genuinely overlapping hunks become conflicts, marked git-style for the
 * developer to resolve. Comparison is line-based, CRLF-normalised, and ignores trailing blank lines
 * and whitespace at the end of each body, so cosmetic differences don't manufacture conflicts. That
 * matters because the three bodies come from different places: a parsed .ccjs body has its trailing
 * blank lines stripped, while a version fetched from brainCloud's history keeps its final newline,
 * which diff3 would otherwise read as both sides deleting the last line. The merged text ends with
 * no trailing whitespace: the same trim `parseCcjs` and `buildCcjs` apply to a body and
 * `computeSyncHash` ignores, so a merge result written back through `buildCcjs` loses nothing it
 * would have kept.
 */
export function merge3(
  local: string,
  base: string,
  remote: string,
  labels: Merge3Labels = {}
): Merge3Result {
  const result = merge(toLines(local), toLines(base), toLines(remote), {
    excludeFalseConflicts: true,
    label: { a: labels.local ?? 'local', b: labels.remote ?? 'brainCloud' },
  });
  return { merged: result.result.join('\n'), conflict: result.conflict };
}

function toLines(text: string): string[] {
  return text.replace(/\r\n/g, '\n').replace(/\s+$/, '').split('\n');
}
