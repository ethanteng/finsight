/**
 * Asset-class label normalization.
 *
 * Holding/security types arrive from several providers with different casing and
 * wording for the same asset class: Plaid returns lowercase types ("etf",
 * "mutual fund", "cash"), SnapTrade returns human descriptions ("ETF",
 * "Common Stock", "Security type is not defined"), and manual accounts get their
 * own label. Bucketing allocation by the raw string therefore splits one asset
 * class into several rows (e.g. "etf" and "ETF" side by side).
 *
 * `normalizeAssetType` maps every raw value to a single display label. The label
 * is derived only from the case-folded value, so two spellings of the same type
 * always collapse to the same bucket regardless of the order they are seen in.
 */

import { labelKey, normalizeLabel } from './label-normalization';

const ASSET_TYPE_ALIASES: Record<string, string> = {
  // Cash
  'cash': 'Cash',
  'cash equivalent': 'Cash',
  'cash equivalents': 'Cash',
  'money market': 'Cash',
  'money market fund': 'Cash',

  // Equity
  'equity': 'Equity',
  'equities': 'Equity',
  'stock': 'Equity',
  'stocks': 'Equity',
  'common stock': 'Equity',
  'preferred stock': 'Equity',

  // ETF
  'etf': 'ETF',
  'etfs': 'ETF',
  'exchange traded fund': 'ETF',
  'exchange-traded fund': 'ETF',

  // Mutual fund
  'mutual fund': 'Mutual Fund',
  'mutual funds': 'Mutual Fund',

  // Fixed income
  'fixed income': 'Fixed Income',
  'bond': 'Fixed Income',
  'bonds': 'Fixed Income',
  'treasury': 'Fixed Income',

  // Derivatives
  'derivative': 'Derivative',
  'derivatives': 'Derivative',
  'option': 'Options',
  'options': 'Options',

  // Crypto
  'crypto': 'Cryptocurrency',
  'cryptocurrency': 'Cryptocurrency',
  'digital currency': 'Cryptocurrency',

  // Other provider buckets
  'loan': 'Loan',
  'other': 'Other',
  'manual investments': 'Manual Investments',

  // Target-date funds are a blend, not a single class, and deserve their own row.
  'target date fund': 'Target Date Fund',
  'target date': 'Target Date Fund',
  'target retirement': 'Target Date Fund',

  // Missing / undefined types.
  //
  // "Unrecognized holdings" rather than "Unknown": these are real positions
  // whose asset class we could not resolve, which is a different problem from
  // an account balance with no positions behind it at all. That one is "Not
  // itemized". Two labels that read as synonyms hid the distinction and, worse,
  // hid that one of them is fixable by better security metadata.
  'unknown': 'Unrecognized holdings',
  'unrecognized holdings': 'Unrecognized holdings',
  'security type is not defined': 'Unrecognized holdings',
  'not defined': 'Unrecognized holdings',
  'n/a': 'Unrecognized holdings',
  'none': 'Unrecognized holdings',

  // Value an account reports that no itemized holding explains. Aliased so a
  // snapshot written under the old label still renders under the new one.
  'unclassified': 'Not itemized',
  'not itemized': 'Not itemized',
};

/**
 * Canonical label for a position whose asset class could not be resolved.
 *
 * We hold the security -- ticker, quantity, value -- and only its category is
 * missing. Distinct from `Not itemized`, which is value with no security at all.
 */
export const UNKNOWN_ASSET_TYPE = 'Unrecognized holdings';

function caseFoldKey(value: unknown): string {
  // Separators fold too, so a provider sending "FIXED_INCOME" or "mutual-fund"
  // still matches the alias table rather than becoming its own bucket.
  return labelKey(value);
}

/**
 * Map a raw provider asset/security type to the label used for grouping and
 * display. Values that differ only by casing or whitespace always return the
 * same label, so allocation buckets never split on spelling.
 */
export function normalizeAssetType(rawType: unknown): string {
  const key = caseFoldKey(rawType);
  if (!key) return UNKNOWN_ASSET_TYPE;
  return ASSET_TYPE_ALIASES[key] || normalizeLabel(key, UNKNOWN_ASSET_TYPE);
}

/**
 * CUSIP issuer numbers (the first six characters) the US Treasury issues under:
 * bills (912795-912797), bonds (912810), notes (912827, 912828, 91282C),
 * STRIPS corpus (912803, 912820, 912821) and STRIPS interest (912833, 912834).
 * 912821 is the note-corpus root assigned in 2018 when 912820 started to run
 * out; corpus STRIPS issued since then use it. Callable corpus (912800) and
 * book-entry coupons (912815) are the other roots on TreasuryDirect's table.
 * An issuer number belongs to one issuer, so a match is the security's
 * identity, not a reading of its name. Exact six-character issuers rather
 * than a `912` prefix: 912909 is U.S. Steel.
 */
const US_TREASURY_CUSIP_ISSUERS = new Set([
  '912795', '912796', '912797',
  '912800', '912803', '912810',
  '912815', '912820', '912821',
  '912827', '912828', '91282C',
  '912833', '912834',
]);

function cusipCharValue(char: string): number {
  if (char >= '0' && char <= '9') return Number(char);
  if (char >= 'A' && char <= 'Z') return char.charCodeAt(0) - 55;
  return { '*': 36, '@': 37, '#': 38 }[char] ?? NaN;
}

/** The CUSIP check digit: doubled every second character, digits summed, modulo 10. */
function cusipCheckDigitIsValid(cusip: string): boolean {
  let sum = 0;
  for (let index = 0; index < 8; index++) {
    let value = cusipCharValue(cusip[index]);
    if (index % 2 === 1) value *= 2;
    sum += Math.floor(value / 10) + (value % 10);
  }
  return (10 - (sum % 10)) % 10 === Number(cusip[8]);
}

/**
 * True when the value is the CUSIP of a US Treasury bill, note, bond or STRIP.
 *
 * Providers that cannot type a Treasury still identify it: SnapTrade and Public
 * use the CUSIP as its symbol, and Plaid sends it as `cusip`. The check digit
 * keeps an ordinary ticker or a mistyped id from passing for one.
 */
export function isUsTreasuryCusip(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const cusip = value.trim().toUpperCase();
  return /^[0-9A-Z*@#]{8}[0-9]$/.test(cusip)
    && US_TREASURY_CUSIP_ISSUERS.has(cusip.slice(0, 6))
    && cusipCheckDigitIsValid(cusip);
}

/**
 * `Fixed Income` for a security its provider left untyped (no type, or a
 * placeholder such as SnapTrade's "Security type is not defined") when one of
 * its identifiers is a US Treasury CUSIP; null otherwise.
 *
 * A type the provider did state is never overridden. Without this, every
 * Treasury SnapTrade could not type was counted under Unrecognized holdings,
 * while one it sent with no type at all happened to reach the account-name
 * fallback and land in Fixed Income -- the same security class split in two.
 */
export function assetTypeFromTreasuryCusip(
  rawType: unknown,
  identifiers: readonly unknown[]
): string | null {
  if (normalizeAssetType(rawType) !== UNKNOWN_ASSET_TYPE) return null;
  return identifiers.some(isUsTreasuryCusip) ? 'Fixed Income' : null;
}

/** True when the raw type maps to a known asset class rather than a passthrough label. */
export function hasAssetTypeAlias(rawType: unknown): boolean {
  const key = caseFoldKey(rawType);
  return Boolean(key) && key in ASSET_TYPE_ALIASES;
}

/**
 * Map a SnapTrade security-type description to a canonical asset class.
 *
 * Substring heuristics (e.g. any type containing "fund" -> Mutual Fund) are only
 * applied when the raw value has no alias entry. Otherwise "Money Market Fund"
 * would be mis-bucketed as Mutual Fund instead of Cash.
 */
export function resolveAssetTypeWithHeuristics(rawType: unknown): string {
  // Check the table directly rather than inferring an alias hit by comparing the
  // mapped value against the title-cased one: aliases that map to their own
  // title case ("cash" -> "Cash") look like misses under that comparison, and it
  // would break silently the moment such an alias also matched a heuristic.
  if (hasAssetTypeAlias(rawType)) return normalizeAssetType(rawType);

  let refined = String(rawType ?? '');
  const typeNormalized = refined.toLowerCase();
  if (typeNormalized.includes('stock') || typeNormalized.includes('equity')) {
    refined = 'Equity';
  } else if (
    typeNormalized.includes('bond') ||
    typeNormalized.includes('treasury') ||
    typeNormalized.includes('fixed income')
  ) {
    refined = 'Fixed Income';
  } else if (typeNormalized.includes('etf')) {
    refined = 'ETF';
  } else if (typeNormalized.includes('mutual fund') || typeNormalized.includes('fund')) {
    refined = 'Mutual Fund';
  } else if (typeNormalized.includes('option')) {
    refined = 'Options';
  } else if (typeNormalized.includes('crypto')) {
    refined = 'Cryptocurrency';
  }
  return normalizeAssetType(refined);
}

export interface AssetAllocationRow {
  type: string;
  value: number;
  percentage: number;
}

/**
 * Combine allocation rows that describe the same asset class.
 *
 * Consumers key allocation by type — canonical facts derive a fact id from it,
 * and a Map keyed on that id drops every row but the last. Merging first means a
 * snapshot persisted before types were normalized still yields one fact per
 * asset class carrying the full value, rather than silently reporting whichever
 * spelling happened to be written last.
 */
export function mergeAssetAllocation(
  rows: readonly Partial<AssetAllocationRow>[] | undefined | null
): AssetAllocationRow[] {
  const merged = new Map<string, AssetAllocationRow>();
  for (const row of rows || []) {
    const type = normalizeAssetType(row?.type);
    const value = Number.isFinite(row?.value) ? (row!.value as number) : 0;
    const percentage = Number.isFinite(row?.percentage) ? (row!.percentage as number) : 0;
    const existing = merged.get(type);
    if (existing) {
      existing.value += value;
      existing.percentage += percentage;
    } else {
      merged.set(type, { type, value, percentage });
    }
  }
  return Array.from(merged.values());
}
