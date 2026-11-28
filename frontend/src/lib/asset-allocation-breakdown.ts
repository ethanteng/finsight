/**
 * What each asset-allocation bucket is made of, as the server counted it.
 * Mirrors `AssetAllocationMember` / `AssetAllocationBreakdownEntry` in
 * src/services/canonical-financial-snapshot.ts.
 */

import { normalizeAssetType } from './asset-class';

export interface AssetAllocationMember {
  /**
   * `holding`: a position the provider itemized. `not-itemized`: the part of an
   * account's reported balance that no position explains. `manual-account`: a
   * balance the user entered.
   */
  kind: 'holding' | 'not-itemized' | 'manual-account';
  /** The security's name for a holding; the account's for the other two kinds. */
  name: string | null;
  ticker: string | null;
  /** The account a holding sits in. Null for the account-level kinds. */
  accountName: string | null;
  quantity: number | null;
  value: number;
  /** Not itemized only: the balance the institution reports for the account. */
  reportedBalance?: number;
  /** Not itemized only: what the account's itemized positions add up to. */
  holdingsValue?: number;
}

export interface AssetAllocationBreakdownEntry {
  type: string;
  value: number;
  members: AssetAllocationMember[];
}

/** Half a cent: anything closer is the same figure summed in another order. */
const SAME_FIGURE_TOLERANCE = 0.005;

/**
 * The breakdown for each displayed allocation row, keyed by the row's label.
 *
 * A row gets one only when its members add up to the figure the row shows. The
 * breakdown is rebuilt when it is served while the row's figure was stored with
 * the snapshot, so a classification change in between could put a holding in
 * another bucket than the stored figure counted it in. Such a row is left
 * without a breakdown rather than shown a list that does not add up to it.
 */
export function breakdownByAllocationRow(
  rows: ReadonlyArray<{ type: string; value: number }>,
  breakdown: ReadonlyArray<AssetAllocationBreakdownEntry> | null | undefined
): Map<string, AssetAllocationMember[]> {
  const result = new Map<string, AssetAllocationMember[]>();
  if (!Array.isArray(breakdown) || breakdown.length === 0) return result;

  // Merge the same way the rows are merged, so a bucket the API spells two ways
  // lines up with the single row it is shown as.
  const membersByType = new Map<string, AssetAllocationMember[]>();
  for (const entry of breakdown) {
    if (!entry || !Array.isArray(entry.members)) continue;
    const type = normalizeAssetType(entry.type);
    membersByType.set(type, [...(membersByType.get(type) || []), ...entry.members]);
  }

  for (const row of rows) {
    const members = membersByType.get(row.type);
    if (!members || members.length === 0) continue;
    const total = members.reduce((sum, member) => sum + (Number.isFinite(member.value) ? member.value : NaN), 0);
    if (!Number.isFinite(total) || Math.abs(total - row.value) > SAME_FIGURE_TOLERANCE) continue;
    result.set(row.type, [...members].sort((a, b) => b.value - a.value));
  }
  return result;
}
