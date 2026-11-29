// Portfolio Mapper
// Phase 1: Portfolio Metrics & Mapping

import { Holding, Security } from '../../services/financial-data-service';
import {
  HoldingExposureWeights,
  HoldingMappingMethod,
  PortfolioMapping,
  ResolvedHoldingExposure,
  SecurityMetadata,
  UnresolvedExposureReason,
  UnsupportedAssetClass,
} from '../types';
import { DataProviderFactory } from '../data/data-provider-factory';
import {
  hasBondNameSignal,
  hasCashNameSignal,
  hasCreditNameSignal,
  hasEquityNameSignal,
  hasInternationalBondNameSignal,
  hasRealAssetNameSignal,
  hasTipsNameSignal,
  inferEquityGeography,
  isContainerAssetType,
  isDeclaredCashType,
  isDeclaredFixedIncomeType,
  isKnownBondTicker,
  isKnownCreditTicker,
  isKnownInternationalBondTicker,
  isKnownRealAssetTicker,
  isKnownTipsTicker,
  selectDeclaredAssetType,
} from './asset-classification';
import {
  identifyTargetDateFundHolding,
  type TargetDateFundIdentity,
} from '../../services/target-date-fund';
import { treasuryLabelKey, type TreasurySecurity } from '../data/providers/treasury-provider';
import {
  lookupTargetDateAllocation,
  type TargetDateFundAllocation,
} from '../../services/target-date-fund-registry';

const EMPTY_WEIGHTS: HoldingExposureWeights = {
  usEquity: 0,
  internationalEquity: 0,
  nominalBonds: 0,
  tips: 0,
  cash: 0,
};

/**
 * Thrown when the itemized portfolio has positive value but nothing maps onto
 * a historical return series the engine can simulate. Publishing a zero-basis
 * stress test would invent depletion / 2% withdrawal-rate floors.
 */
export class NoSupportedSimulationValueError extends Error {
  constructor(
    public readonly totalValue: number,
    public readonly unsupportedValue: number,
    public readonly unrecognizedValue: number,
  ) {
    super(
      'Retirement simulation requires holdings mapped to a supported historical return series ' +
      '(US equity, international equity, nominal US government bonds, or cash); ' +
      `none of the $${Math.round(totalValue).toLocaleString('en-US')} itemized portfolio could be modeled`
    );
    this.name = 'NoSupportedSimulationValueError';
  }
}

/**
 * Thrown when a holding with a negative value carries no complete supported
 * asset-class mapping. A negative line is ordinary — a margin loan, an
 * unsettled debit — and mapped ones simulate fine; what cannot be done is
 * publishing a projection that either drops the liability, which overstates
 * the portfolio, or invents a return series for it.
 *
 * Typed because it is a data condition about one identifiable holding, not a
 * service failure: retrying reproduces it exactly.
 */
export class UnmappedNegativeHoldingError extends Error {
  constructor(public readonly label: string) {
    super(
      `Negative holding "${label}" has no complete supported asset-class mapping; ` +
      'retirement analysis stopped rather than discarding its liability or guessing its return',
    );
    this.name = 'UnmappedNegativeHoldingError';
  }
}

/** Product capitalization for series slugs shown in analysis assumptions. */
const TARGET_DATE_SERIES_DISPLAY_NAMES: Record<string, string> = {
  'lifepath-index': 'LifePath Index',
  lifepath: 'LifePath',
  'target-retirement': 'Target Retirement',
  'target-date': 'Target Date',
};

interface HoldingResolutionDraft {
  weights: HoldingExposureWeights;
  method: HoldingMappingMethod;
  confidence: 'high' | 'medium' | 'low';
  unsupportedAssetClass?: UnsupportedAssetClass;
  usedUsListingFallback?: boolean;
  targetDateIdentity?: TargetDateFundIdentity;
  targetAllocation?: TargetDateFundAllocation;
  unresolvedReason?: UnresolvedExposureReason;
}

function weightTotal(weights: HoldingExposureWeights): number {
  return weights.usEquity + weights.internationalEquity + weights.nominalBonds + weights.tips + weights.cash;
}

function modeledWeightTotal(weights: HoldingExposureWeights): number {
  return weights.usEquity + weights.internationalEquity + weights.nominalBonds +
    weights.tips + weights.cash;
}

function copyWeights(weights: HoldingExposureWeights): HoldingExposureWeights {
  return { ...weights };
}

const DIRECT_EQUITY_TYPES = new Set([
  'equity',
  'stock',
  'common equity',
  'common stock',
  'equity security',
  'ordinary shares',
]);

const FUND_LABEL_SIGNAL = /\b(?:collective|etf|fund|index|pooled|portfolio)\b/i;
const ADR_TYPE_SIGNAL = /\b(?:adrs?|ads|gdrs?|depos(?:itary|itory) (?:receipts?|shares?))\b/i;
/**
 * A Treasury bill balance the custodian did not identify as one issue.
 *
 * Auction records need a CUSIP or a coupon and a maturity. Public's T-bill
 * product arrives as one line named "Treasury Bills" with neither, so the
 * generic fixed-income rule would give it the ten-year series. A bill has no
 * such duration. Notes, bonds, and funds do not match this name.
 */
const TREASURY_BILL_BALANCE_NAME = /^treasury bills?$/;

function declaredHoldingTypes(
  holding: Holding,
  security: Security | undefined,
): string[] {
  return [security?.type, holding.security_type]
    .filter((type): type is string => typeof type === 'string' && type.trim().length > 0)
    .map(type => type.trim().toLowerCase());
}

/**
 * ADRs / depositary receipts are US-listed wrappers over foreign issuers.
 * Their listing is not US-equity geography evidence.
 */
function hasAdrDeclaredType(holding: Holding, security: Security | undefined): boolean {
  return declaredHoldingTypes(holding, security).some(type => ADR_TYPE_SIGNAL.test(type));
}

/**
 * A provider-typed single security with a short exchange-style ticker carries
 * more geography evidence than a fund mandate does. This fallback is narrow:
 * a wrapper alone cannot activate it, while fund-shaped labels, mutual-fund
 * ticker conventions, ADR/depositary types, and authoritative FMP fund
 * classification veto it.
 */
function hasUsListingFallbackEvidence(
  holding: Holding,
  security: Security | undefined,
  fmpMetadata: SecurityMetadata | null,
  ticker: string,
  securityName: string,
): boolean {
  const declaredTypes = declaredHoldingTypes(holding, security);
  const selectedDeclaredType = selectDeclaredAssetType(declaredTypes).toLowerCase();
  if (!DIRECT_EQUITY_TYPES.has(selectedDeclaredType)) return false;
  // A US listing of a foreign issuer is not domestic equity exposure.
  const hasDeclaredAdrType = hasAdrDeclaredType(holding, security);
  const hasAdrNameSignal = ADR_TYPE_SIGNAL.test(securityName);
  if (hasDeclaredAdrType || hasAdrNameSignal) {
    return false;
  }
  if (!/^[A-Z]{1,5}(?:[.-][A-Z])?$/.test(ticker)) return false;
  // Five-character tickers ending in X are conventionally mutual funds.
  if (ticker.length === 5 && ticker.endsWith('X')) return false;
  if (FUND_LABEL_SIGNAL.test(securityName)) return false;

  // Ignore `isETF` on inferred metadata: the outage fallback currently marks
  // every short alphabetic ticker, including WFC, as an ETF. Real FMP metadata
  // is authoritative and must keep actual funds out of this path.
  if (
    fmpMetadata?.provider === 'fmp' &&
    (
      fmpMetadata.isETF ||
      fmpMetadata.fundData?.instrumentType === 'etf' ||
      fmpMetadata.fundData?.instrumentType === 'mutual_fund'
    )
  ) {
    return false;
  }
  return true;
}

function resolveHoldingExposure(
  holding: Holding,
  security: Security | undefined,
  fmpMetadata: SecurityMetadata | null,
  asOfDate: string | number,
  treasurySecurity: TreasurySecurity | null = null,
): HoldingResolutionDraft {
  const ticker = security?.ticker_symbol?.toUpperCase() || holding.ticker_symbol?.toUpperCase() || '';
  const securityName = security?.name?.toLowerCase() || holding.security_name?.toLowerCase() || '';
  const geographicFocus = fmpMetadata?.geographicFocus?.toLowerCase() || '';
  const labels = [security?.name, holding.security_name, security?.ticker_symbol, holding.ticker_symbol];

  // Consider every declared type. A generic FMP wrapper value must not erase a
  // more specific fixed-income type supplied with the security or holding.
  const providerTypes = [fmpMetadata?.assetClass, security?.type, holding.security_type]
    .filter((type): type is string => typeof type === 'string' && type.trim().length > 0)
    .map(type => type.trim().toLowerCase());
  const targetDateIdentity = identifyTargetDateFundHolding(labels, providerTypes);

  if (targetDateIdentity) {
    const allocation = lookupTargetDateAllocation(targetDateIdentity, asOfDate);
    if (!allocation) {
      return {
        weights: copyWeights(EMPTY_WEIGHTS),
        method: 'name-inference',
        confidence: 'low',
        targetDateIdentity,
        unresolvedReason: 'target-date-unregistered',
      };
    }
    return {
      weights: copyWeights(allocation.weights),
      method: 'fund-registry',
      confidence: allocation.exactAllocation ? 'high' : 'medium',
      targetDateIdentity,
      targetAllocation: allocation,
    };
  }

  // The Treasury's own record of what it issued. Placed ahead of every other
  // rule because it is the issuer speaking: it settles nominal-vs-TIPS, which
  // no name can, and a custodian type of "fixed income" cannot contradict it.
  // Only a target-date identity outranks it, and no target-date fund has a
  // Treasury CUSIP.
  if (treasurySecurity) {
    switch (treasurySecurity.kind) {
      case 'tips':
        return { weights: { ...EMPTY_WEIGHTS, tips: 1 }, method: 'provider', confidence: 'high' };
      // A bill matures inside a year and a floating-rate note resets off the
      // 13-week bill, so both earn the cash series rather than the ten-year
      // one. Sending them to the nominal sleeve would impute a duration
      // neither of them has.
      case 'bill':
      case 'frn':
        return { weights: { ...EMPTY_WEIGHTS, cash: 1 }, method: 'provider', confidence: 'high' };
      case 'nominal':
        return { weights: { ...EMPTY_WEIGHTS, nominalBonds: 1 }, method: 'provider', confidence: 'high' };
    }
  }

  const selectedAssetType = selectDeclaredAssetType(providerTypes).toLowerCase();
  const specificAssetType = !isContainerAssetType(selectedAssetType) &&
    !['unknown', 'unclassified', 'other'].includes(selectedAssetType)
    ? selectedAssetType
    : '';

  // Use the same whole-word / non-negated matcher as selectDeclaredAssetType —
  // includes('cash') would still treat a type like `non-cash` as cash and undo
  // the hardening on isDeclaredCashType once that string is the selected type.
  if (isDeclaredCashType(specificAssetType)) {
    return { weights: { ...EMPTY_WEIGHTS, cash: 1 }, method: 'provider', confidence: 'high' };
  }
  // Plaid ships currency balances as CUR:USD (and CUR:EUR, …). Those tickers
  // are the balance itself — not a fund FMP can classify — so when the
  // custodian type is missing we still must not send them down the equity
  // path. A negative CUR: line is an ordinary margin/settlement debit.
  if (/^CUR:[A-Z]{3}$/.test(ticker)) {
    return { weights: { ...EMPTY_WEIGHTS, cash: 1 }, method: 'provider', confidence: 'high' };
  }
  // The custodian's own cash-equivalent flag (Plaid `is_cash_equivalent`,
  // SnapTrade `cash_equivalent`). It outranks every name heuristic below,
  // because it is the institution asserting a fact about the instrument rather
  // than us reading a fund title -- and it reaches the sweep vehicles that
  // arrive typed only as "mutual fund", which no other rule here can place.
  //
  // A declared fixed-income type still wins, on the same reasoning that makes
  // fixed income the tie-breaker in `selectDeclaredAssetType`: a bond fund the
  // custodian happens to also treat as liquid is a bond fund, and simulating it
  // as cash would understate both its return and its risk.
  if (security?.is_cash_equivalent === true && !isDeclaredFixedIncomeType(specificAssetType)) {
    return { weights: { ...EMPTY_WEIGHTS, cash: 1 }, method: 'provider', confidence: 'high' };
  }
  if (
    isDeclaredFixedIncomeType(specificAssetType) &&
    (hasTipsNameSignal(specificAssetType) || hasTipsNameSignal(securityName) || isKnownTipsTicker(ticker))
  ) {
    return { weights: { ...EMPTY_WEIGHTS, tips: 1 }, method: 'provider', confidence: 'high' };
  }
  if (
    isDeclaredFixedIncomeType(specificAssetType) &&
    (hasInternationalBondNameSignal(specificAssetType) || hasInternationalBondNameSignal(securityName) ||
      isKnownInternationalBondTicker(ticker) ||
      ['international', 'ex-us', 'global', 'world'].includes(geographicFocus))
  ) {
    return {
      weights: copyWeights(EMPTY_WEIGHTS),
      method: 'provider',
      confidence: 'high',
      unsupportedAssetClass: 'international-bonds',
    };
  }
  if (
    isDeclaredFixedIncomeType(specificAssetType) &&
    (hasCreditNameSignal(specificAssetType) || hasCreditNameSignal(securityName) || isKnownCreditTicker(ticker))
  ) {
    return {
      weights: copyWeights(EMPTY_WEIGHTS),
      method: 'provider',
      confidence: 'high',
      unsupportedAssetClass: 'credit',
    };
  }
  if (isDeclaredFixedIncomeType(specificAssetType) && TREASURY_BILL_BALANCE_NAME.test(securityName.trim())) {
    // Same sleeve as a bill the auction records identified. Allocation still
    // shows Fixed Income from the custodian type; only the simulated duration
    // changes.
    return { weights: { ...EMPTY_WEIGHTS, cash: 1 }, method: 'provider', confidence: 'high' };
  }
  if (isDeclaredFixedIncomeType(specificAssetType)) {
    return { weights: { ...EMPTY_WEIGHTS, nominalBonds: 1 }, method: 'provider', confidence: 'high' };
  }
  // Provider ADR / depositary types are foreign-issuer evidence on their own —
  // do not wait for an Equity wrapper class or invent US geography from the listing.
  const hasDeclaredAdrType = hasAdrDeclaredType(holding, security);
  const hasAdrNameSignal = ADR_TYPE_SIGNAL.test(securityName);
  if (hasDeclaredAdrType || hasAdrNameSignal) {
    if (
      !specificAssetType ||
      specificAssetType.includes('equity') ||
      specificAssetType.includes('stock') ||
      ADR_TYPE_SIGNAL.test(specificAssetType)
    ) {
      return {
        weights: { ...EMPTY_WEIGHTS, internationalEquity: 1 },
        method: hasDeclaredAdrType ? 'provider' : 'name-inference',
        confidence: 'medium',
      };
    }
  }
  if (
    hasRealAssetNameSignal(specificAssetType) || hasRealAssetNameSignal(securityName) ||
    isKnownRealAssetTicker(ticker)
  ) {
    return {
      weights: copyWeights(EMPTY_WEIGHTS),
      method: 'provider',
      confidence: 'high',
      unsupportedAssetClass: 'real-assets',
    };
  }
  if (specificAssetType.includes('equity') || specificAssetType.includes('stock')) {
    const countrySplit = getCountrySplit(fmpMetadata);
    if (countrySplit) {
      return {
        weights: { ...EMPTY_WEIGHTS, usEquity: countrySplit.us, internationalEquity: countrySplit.international },
        method: 'provider',
        confidence: 'high',
      };
    }
    if (geographicFocus === 'international' || geographicFocus === 'ex-us') {
      return { weights: { ...EMPTY_WEIGHTS, internationalEquity: 1 }, method: 'provider', confidence: 'high' };
    }
    if (geographicFocus === 'global' || geographicFocus === 'world') {
      return {
        weights: copyWeights(EMPTY_WEIGHTS),
        method: 'provider',
        confidence: 'low',
        unresolvedReason: 'equity-geography-unresolved',
      };
    }
    if (geographicFocus === 'us') {
      return { weights: { ...EMPTY_WEIGHTS, usEquity: 1 }, method: 'provider', confidence: 'high' };
    }

    const inferredGeography = inferEquityGeography(securityName, ticker);
    if (inferredGeography === 'international') {
      return { weights: { ...EMPTY_WEIGHTS, internationalEquity: 1 }, method: 'name-inference', confidence: 'medium' };
    }
    if (inferredGeography === 'us') {
      return { weights: { ...EMPTY_WEIGHTS, usEquity: 1 }, method: 'name-inference', confidence: 'medium' };
    }
    if (inferredGeography === 'global') {
      return {
        weights: copyWeights(EMPTY_WEIGHTS),
        method: 'name-inference',
        confidence: 'low',
        unresolvedReason: 'equity-geography-unresolved',
      };
    }
    if (hasUsListingFallbackEvidence(holding, security, fmpMetadata, ticker, securityName)) {
      return {
        weights: { ...EMPTY_WEIGHTS, usEquity: 1 },
        method: 'name-inference',
        confidence: 'medium',
        usedUsListingFallback: true,
      };
    }
    // A generic equity declaration is not geography evidence. Funds and
    // securities without a qualifying listing remain unavailable.
    return {
      weights: copyWeights(EMPTY_WEIGHTS),
      method: 'provider',
      confidence: 'low',
      unresolvedReason: 'equity-geography-unresolved',
    };
  }

  // No provider exposure: infer from the label, in specificity order.
  if (hasCashNameSignal(securityName)) {
    return { weights: { ...EMPTY_WEIGHTS, cash: 1 }, method: 'name-inference', confidence: 'medium' };
  }
  if (hasTipsNameSignal(securityName) || isKnownTipsTicker(ticker)) {
    return { weights: { ...EMPTY_WEIGHTS, tips: 1 }, method: 'name-inference', confidence: 'medium' };
  }
  if (hasInternationalBondNameSignal(securityName) || isKnownInternationalBondTicker(ticker)) {
    return {
      weights: copyWeights(EMPTY_WEIGHTS),
      method: 'name-inference',
      confidence: 'medium',
      unsupportedAssetClass: 'international-bonds',
    };
  }
  if (hasCreditNameSignal(securityName) || isKnownCreditTicker(ticker)) {
    return {
      weights: copyWeights(EMPTY_WEIGHTS),
      method: 'name-inference',
      confidence: 'medium',
      unsupportedAssetClass: 'credit',
    };
  }
  if (hasBondNameSignal(securityName) || isKnownBondTicker(ticker)) {
    return { weights: { ...EMPTY_WEIGHTS, nominalBonds: 1 }, method: 'name-inference', confidence: 'medium' };
  }
  if (hasRealAssetNameSignal(securityName) || isKnownRealAssetTicker(ticker)) {
    return {
      weights: copyWeights(EMPTY_WEIGHTS),
      method: 'name-inference',
      confidence: 'medium',
      unsupportedAssetClass: 'real-assets',
    };
  }
  if (hasEquityNameSignal(securityName) || /^[A-Z]{1,5}$/.test(ticker)) {
    const geography = inferEquityGeography(securityName, ticker);
    if (geography === 'international') {
      return { weights: { ...EMPTY_WEIGHTS, internationalEquity: 1 }, method: 'name-inference', confidence: 'medium' };
    }
    if (geography === 'us') {
      return { weights: { ...EMPTY_WEIGHTS, usEquity: 1 }, method: 'name-inference', confidence: 'medium' };
    }
    // Claim "equity; geography unresolved" only when the name actually read as
    // equity. A bare exchange-shaped ticker is not enough: five-character
    // tickers ending in X are conventionally mutual funds and may be bond,
    // cash, or blended vehicles (the US-listing fallback already excludes them
    // for that reason). Filing those under an equity remedy would send
    // operators looking for country data for a fund whose asset class we never
    // established.
    if (hasEquityNameSignal(securityName)) {
      return {
        weights: copyWeights(EMPTY_WEIGHTS),
        method: 'name-inference',
        confidence: 'low',
        unresolvedReason: 'equity-geography-unresolved',
      };
    }
  }

  return {
    weights: copyWeights(EMPTY_WEIGHTS),
    method: 'name-inference',
    confidence: 'low',
    unresolvedReason: 'unrecognized',
  };
}

/**
 * Cover a negative sleeve from the positive ones, pro rata, leaving the total
 * modeled value unchanged. Scaling rather than zeroing keeps the surviving
 * allocation's shape intact: covering a debit sells across the portfolio, it
 * does not change what the portfolio is invested in.
 */
function settleNegativeSleeves(sleeves: {
  usEquity: number;
  internationalEquity: number;
  nominalBonds: number;
  tips: number;
  cash: number;
}): {
  usEquity: number;
  internationalEquity: number;
  nominalBonds: number;
  tips: number;
  cash: number;
} {
  const values = Object.values(sleeves);
  const shortfall = values.reduce((sum, value) => sum + Math.min(0, value), 0);
  const positive = values.reduce((sum, value) => sum + Math.max(0, value), 0);
  if (shortfall === 0 || positive <= 0) return sleeves;
  // The caller has already rejected a book with no positive modeled value, so
  // this stays above zero; clamp anyway rather than emit a negative weight.
  const scale = Math.max(0, (positive + shortfall) / positive);
  const settle = (value: number) => (value > 0 ? value * scale : 0);
  return {
    usEquity: settle(sleeves.usEquity),
    internationalEquity: settle(sleeves.internationalEquity),
    nominalBonds: settle(sleeves.nominalBonds),
    tips: settle(sleeves.tips),
    cash: settle(sleeves.cash),
  };
}

/**
 * Project every portfolio aggregate from the auditable per-holding results.
 * Callers must not independently rebuild weights, confidence, provenance, or
 * coverage: this is the one reduction used by simulations and reporting.
 */
export function summarizeHoldingExposures(
  exposures: readonly ResolvedHoldingExposure[],
): PortfolioMapping {
  const holdingExposures = exposures.map(exposure => ({
    ...exposure,
    weights: exposure.weights ? copyWeights(exposure.weights) : undefined,
    targetDateIdentity: exposure.targetDateIdentity
      ? { ...exposure.targetDateIdentity }
      : undefined,
  }));
  const totalValue = holdingExposures.reduce((sum, exposure) => sum + exposure.value, 0);
  let mappedValue = 0;
  let proxiedValue = 0;
  let usEquityValue = 0;
  let internationalEquityValue = 0;
  let nominalBondsValue = 0;
  let tipsValue = 0;
  let unsupportedFixedIncomeValue = 0;
  let cashValue = 0;
  let unsupportedValue = 0;
  let unrecognizedValue = 0;
  const unmappedHoldings: string[] = [];
  const unrecognizedHoldings: string[] = [];
  const equityGeographyUnresolvedHoldings: string[] = [];
  const targetDateUnregisteredHoldings: string[] = [];
  const unsupportedHoldings: string[] = [];
  const partiallyMappedHoldings: string[] = [];

  for (const exposure of holdingExposures) {
    const weights = exposure.status === 'mapped' ? exposure.weights : undefined;
    const mappedFraction = weights
      ? Math.max(0, Math.min(1, modeledWeightTotal(weights)))
      : 0;
    // Registry residuals are sourced sleeves the historical engine does not
    // support (for example commodities), not failures to recognize the fund.
    const unsupportedFraction = exposure.unsupportedAssetClass || exposure.method === 'fund-registry'
      ? Math.max(0, 1 - mappedFraction)
      : 0;
    const unrecognizedFraction = Math.max(0, 1 - mappedFraction - unsupportedFraction);
    const exposureMappedValue = exposure.value * mappedFraction;
    const exposureUnsupportedValue = exposure.value * unsupportedFraction;
    const exposureUnrecognizedValue = exposure.value * unrecognizedFraction;
    const exposureUnmodeledValue = exposureUnsupportedValue + exposureUnrecognizedValue;

    mappedValue += exposureMappedValue;
    unsupportedValue += exposureUnsupportedValue;
    unrecognizedValue += exposureUnrecognizedValue;
    if (
      exposure.unsupportedAssetClass === 'credit' ||
      exposure.unsupportedAssetClass === 'international-bonds'
    ) {
      unsupportedFixedIncomeValue += exposure.value;
    }
    if (weights) {
      usEquityValue += exposure.value * weights.usEquity;
      internationalEquityValue += exposure.value * weights.internationalEquity;
      nominalBondsValue += exposure.value * weights.nominalBonds;
      tipsValue += exposure.value * weights.tips;
      cashValue += exposure.value * weights.cash;
    }

    if (
      exposure.method === 'name-inference' ||
      (exposure.method === 'fund-registry' && exposure.exactAllocation === false)
    ) {
      proxiedValue += Math.abs(exposureMappedValue);
    }
    if (exposureUnmodeledValue > 0.005 && exposureMappedValue > 0.005) {
      partiallyMappedHoldings.push(exposure.label);
    }
    // Both lists now require that nothing at all was modeled. A holding with
    // modeled sleeves alongside withheld ones is a partial exclusion, not a
    // security we failed to place: a registry target-date fund whose TIPS and
    // commodity sleeves are withheld is still ninety-odd percent simulated.
    // Reporting the two in one bucket sent operators to go and source
    // allocations the registry already holds.
    if (exposureUnsupportedValue > 0.005 && exposureMappedValue <= 0.005) {
      unsupportedHoldings.push(exposure.label);
    }
    if (exposureUnrecognizedValue > 0.005 && exposureMappedValue <= 0.005) {
      unmappedHoldings.push(exposure.label);
      // Partitioned by the reason recorded at resolution time. An exposure
      // record written before reasons existed carries none, and is left out of
      // all three rather than filed under `unrecognized`: asserting we could
      // read nothing about a security is exactly the over-claim this split
      // exists to remove. Such a label still appears in `unmappedHoldings`,
      // where a reader finds it with no reason attached -- which is true.
      switch (exposure.unresolvedReason) {
        case 'equity-geography-unresolved':
          equityGeographyUnresolvedHoldings.push(exposure.label);
          break;
        case 'target-date-unregistered':
          targetDateUnregisteredHoldings.push(exposure.label);
          break;
        case 'unrecognized':
          unrecognizedHoldings.push(exposure.label);
          break;
        default:
          break;
      }
    }
  }

  if (holdingExposures.some(exposure => exposure.value < 0) && mappedValue <= 0) {
    throw new Error('Negative holdings leave no positive modeled value for retirement analysis');
  }

  // A sleeve that nets negative is borrowing, and the engine models no
  // borrowing: it would hand the simulator a weight above 1 in one sleeve and
  // below 0 in another, then restore that leverage at every annual rebalance
  // and credit the debt with Treasury-bill returns. Margin accrues at the
  // broker's rate, not the risk-free one, so that overstates a decades-long
  // projection. Settle the shortfall against the positive sleeves instead —
  // the modeled portfolio is what remains after covering the debit today.
  // Negative positions that offset inside their own sleeve, such as a short
  // against a long in the same asset class, never reach this.
  const settledSleeves = settleNegativeSleeves({
    usEquity: usEquityValue,
    internationalEquity: internationalEquityValue,
    nominalBonds: nominalBondsValue,
    tips: tipsValue,
    cash: cashValue,
  });
  usEquityValue = settledSleeves.usEquity;
  internationalEquityValue = settledSleeves.internationalEquity;
  nominalBondsValue = settledSleeves.nominalBonds;
  tipsValue = settledSleeves.tips;
  cashValue = settledSleeves.cash;

  const unmappedValue = Math.max(0, totalValue - mappedValue);
  const valueCoverage = totalValue > 0 ? mappedValue / totalValue : 1;
  const proxiedValuePercentage = totalValue > 0 ? proxiedValue / totalValue : 0;
  const materialExposures = holdingExposures.filter(exposure => Math.abs(exposure.value) > 0.005);
  const tipsAllocationStatus = materialExposures.some(
    exposure => exposure.tipsAllocationStatus === 'lower-bound',
  ) ? 'lower-bound' : 'exact';
  // Only successfully mapped name-inference results describe how the modeled
  // portfolio was built. Unmapped holdings still use method `name-inference`
  // (the classifier path that failed), but they must not relabel a mostly
  // provider-mapped book as "inferred".
  const hasInference = materialExposures.some(
    exposure => exposure.status === 'mapped' &&
      exposure.method === 'name-inference' &&
      exposure.weights !== undefined &&
      modeledWeightTotal(exposure.weights) > 0,
  );
  const hasRegistry = materialExposures.some(exposure => exposure.method === 'fund-registry');
  const hasStaleRegistry = materialExposures.some(exposure => exposure.staleAllocation === true);
  const hasLowConfidence = materialExposures.some(exposure => exposure.confidence === 'low');
  const hasMediumConfidence = materialExposures.some(exposure => exposure.confidence === 'medium');
  const lowConfidenceValue = materialExposures
    .filter(exposure => exposure.confidence === 'low')
    .reduce((sum, exposure) => sum + Math.abs(exposure.value), 0);
  const lowConfidenceShare = totalValue > 0 ? lowConfidenceValue / totalValue : 0;
  let mappingConfidence: PortfolioMapping['mappingConfidence'] = 'high';
  if (valueCoverage < 0.95 || hasStaleRegistry || lowConfidenceShare >= 0.05) {
    mappingConfidence = 'low';
  } else if (
    valueCoverage < 1 || hasInference || hasRegistry ||
    hasLowConfidence || hasMediumConfidence
  ) {
    mappingConfidence = 'medium';
  }

  const targetDateFunds = holdingExposures.flatMap(exposure => {
    if (
      exposure.status !== 'mapped' ||
      exposure.method !== 'fund-registry' ||
      !exposure.weights ||
      !exposure.targetDateIdentity?.series ||
      exposure.allocationAsOf === undefined ||
      exposure.allocationAvailableFrom === undefined ||
      exposure.allocationAgeDays === undefined ||
      exposure.staleAllocation === undefined ||
      exposure.sourceUrl === undefined ||
      exposure.sourceProvider === undefined ||
      exposure.sourceContext === undefined ||
      exposure.exactAllocation === undefined ||
      exposure.tipsAllocationStatus === undefined
    ) {
      return [];
    }
    return [{
      label: exposure.label,
      provider: exposure.sourceProvider,
      series: exposure.targetDateIdentity.series,
      vintage: exposure.targetDateIdentity.vintage,
      equityShare: exposure.weights.usEquity + exposure.weights.internationalEquity,
      allocationAsOf: exposure.allocationAsOf,
      allocationAvailableFrom: exposure.allocationAvailableFrom,
      allocationAgeDays: exposure.allocationAgeDays,
      staleAllocation: exposure.staleAllocation,
      sourceUrl: exposure.sourceUrl,
      sourceContext: exposure.sourceContext,
      exactAllocation: exposure.exactAllocation,
      tipsAllocationStatus: exposure.tipsAllocationStatus,
    }];
  });

  return {
    usEquityWeight: mappedValue > 0 ? usEquityValue / mappedValue : 0,
    internationalEquityWeight: mappedValue > 0 ? internationalEquityValue / mappedValue : 0,
    nominalBondsWeight: mappedValue > 0 ? nominalBondsValue / mappedValue : 0,
    tipsWeight: mappedValue > 0 ? tipsValue / mappedValue : 0,
    cashWeight: mappedValue > 0 ? cashValue / mappedValue : 0,
    totalValue,
    usEquityValue,
    internationalEquityValue,
    nominalBondsValue,
    tipsValue,
    tipsAllocationStatus,
    unsupportedFixedIncomeValue,
    cashValue,
    mappedValue,
    unmappedValue,
    unsupportedValue: Math.max(0, unsupportedValue),
    unrecognizedValue: Math.max(0, unrecognizedValue),
    valueCoverage,
    proxiedValue,
    proxiedValuePercentage,
    holdingExposures,
    mappingConfidence,
    unmappedHoldings,
    unrecognizedHoldings,
    equityGeographyUnresolvedHoldings,
    targetDateUnregisteredHoldings,
    unsupportedHoldings,
    partiallyMappedHoldings,
    mappingMethod: hasInference ? 'inferred' : hasRegistry ? 'proxy' : 'direct',
    targetDateFunds,
  };
}

/** Rehydrate current aggregates while accepting legacy mappings with no records. */
export function mappingFromResolvedExposures(mapping: PortfolioMapping): PortfolioMapping {
  return mapping.holdingExposures.length > 0
    ? summarizeHoldingExposures(mapping.holdingExposures)
    : mapping;
}

/**
 * Map portfolio holdings to asset basket (US equity, international equity, bonds, cash)
 * Uses FMP metadata when available for accurate classification
 * Returns mapping with weights, confidence, and unmapped holdings
 */
export async function mapPortfolioToAssetBasket(
  holdings: Holding[],
  securities: Security[],
  _totalValue: number,
  dataProviderFactory?: DataProviderFactory,
  preFetchedMetadata?: Map<string, any>,
  /**
   * Snapshot date used to select the newest allocation that was already
   * published. Numeric years remain accepted for legacy direct callers and
   * are interpreted as year-end by the registry.
   */
  asOfDate: string | number = new Date().toISOString().slice(0, 10),
  /**
   * CUSIP -> Treasury auction record, resolved by the caller.
   *
   * Passed in rather than fetched here so this function stays free of network
   * calls: every caller that wants issuer evidence supplies it, and one that
   * does not gets exactly the name-inference behaviour it had before.
   */
  preFetchedTreasuries?: Map<string, TreasurySecurity>,
  /**
   * Normalized security label -> Treasury auction record, for the lines that
   * arrive with no CUSIP at all.
   *
   * Only one custodian sends a CUSIP, so without this half the Treasury lines
   * in the book reach classification with nothing but their name -- the state
   * the CUSIP path was built to leave behind. Resolved by the caller for the
   * same reason the CUSIP map is: this function makes no network calls.
   */
  preFetchedTreasuriesByLabel?: Map<string, TreasurySecurity>
): Promise<PortfolioMapping> {
  const portfolioValue = holdings.reduce(
    (sum, holding) => sum + (Number.isFinite(holding.institution_value) ? holding.institution_value! : 0),
    0,
  );
  if (holdings.length === 0) {
    return summarizeHoldingExposures([]);
  }
  if (portfolioValue <= 0) {
    throw new Error('Retirement analysis requires a positive net value after negative holdings');
  }

  const securityMap = new Map(securities.map(sec => [sec.security_id, sec]));
  // Use pre-fetched metadata if provided, otherwise fetch (for backward compatibility)
  const tickerToMetadata = preFetchedMetadata || new Map<string, any>();
  
  if (!preFetchedMetadata && dataProviderFactory) {
    // Fallback: fetch if not provided (for backward compatibility or standalone usage)
    const uniqueTickers = new Set<string>();
    for (const holding of holdings) {
      const security = securityMap.get(holding.security_id);
      const ticker = security?.ticker_symbol?.toUpperCase() || holding.ticker_symbol?.toUpperCase();
      if (ticker && ticker.length > 0 && ticker.length <= 10) {
        uniqueTickers.add(ticker);
      }
    }

    if (uniqueTickers.size > 0) {
      console.log(`📊 FMP: Fetching metadata for ${uniqueTickers.size} unique tickers (fallback mode)`);
      // Use batch fetch to avoid N+1 queries on security_metadata
      const batchResult = await dataProviderFactory.getSecurityMetadataBatch(Array.from(uniqueTickers));
      for (const [ticker, metadata] of batchResult) {
        tickerToMetadata.set(ticker, metadata);
      }
    }
  }

  const holdingExposures: ResolvedHoldingExposure[] = [];
  for (const [holdingIndex, holding] of holdings.entries()) {
    const security = securityMap.get(holding.security_id);
    const holdingValue = Number.isFinite(holding.institution_value) ? holding.institution_value! : 0;

    const ticker = security?.ticker_symbol?.toUpperCase() || holding.ticker_symbol?.toUpperCase() || '';
    const fmpMetadata = (ticker ? tickerToMetadata.get(ticker) : null) as SecurityMetadata | null;
    const cusip = security?.cusip?.trim().toUpperCase();
    // The CUSIP first: it is the custodian stating which security this is,
    // where the label is us reading coupon and maturity off a string.
    const labelKey = treasuryLabelKey(security?.name || holding.security_name);
    const treasurySecurity =
      (cusip && preFetchedTreasuries?.get(cusip)) ||
      (labelKey && preFetchedTreasuriesByLabel?.get(labelKey)) ||
      null;
    const draft = resolveHoldingExposure(holding, security, fmpMetadata, asOfDate, treasurySecurity);
    const resolvedWeightFraction = Math.max(0, Math.min(1, weightTotal(draft.weights)));
    const classifiedFraction = draft.unsupportedAssetClass
      ? 1
      : resolvedWeightFraction;
    const modeledFraction = Math.max(0, Math.min(1, modeledWeightTotal(draft.weights)));
    const label = security?.name || holding.security_name || ticker || holding.security_id;
    if (holdingValue < 0 && modeledFraction < 0.999999) {
      throw new UnmappedNegativeHoldingError(label);
    }
    const resolution: ResolvedHoldingExposure = {
      holdingId: holding.id || `${holding.security_id}:${holdingIndex}`,
      label,
      value: holdingValue,
      status: classifiedFraction > 0 ? 'mapped' : 'unmapped',
      weights: resolvedWeightFraction > 0 ? copyWeights(draft.weights) : undefined,
      unsupportedAssetClass: draft.unsupportedAssetClass,
      usedUsListingFallback: draft.usedUsListingFallback,
      method: draft.method,
      confidence: draft.confidence,
      allocationAsOf: draft.targetAllocation?.allocationAsOf,
      allocationAvailableFrom: draft.targetAllocation?.availableFrom,
      allocationAgeDays: draft.targetAllocation?.allocationAgeDays,
      staleAllocation: draft.targetAllocation?.staleAllocation,
      sourceUrl: draft.targetAllocation?.sourceUrl,
      sourceProvider: draft.targetAllocation?.identity.provider,
      sourceContext: draft.targetAllocation?.sourceContext,
      exactAllocation: draft.targetAllocation?.exactAllocation,
      tipsAllocationStatus: draft.targetAllocation?.tipsAllocationStatus,
      targetDateIdentity: draft.targetDateIdentity
        ? { ...draft.targetDateIdentity }
        : undefined,
      // Only meaningful where nothing was modeled; a draft that resolved
      // exposure never carries one.
      unresolvedReason: classifiedFraction > 0 ? undefined : draft.unresolvedReason,
    };
    holdingExposures.push(resolution);
  }

  return summarizeHoldingExposures(holdingExposures);
}

function getCountrySplit(metadata: SecurityMetadata | null): { us: number; international: number } | null {
  if (metadata?.fundData?.countryCoverage !== 'available') return null;
  const allocations = metadata.fundData.countryAllocations;
  const total = allocations.reduce((sum, allocation) => sum + allocation.weight, 0);
  if (total <= 0) return null;
  const us = allocations
    .filter(allocation => ['united states', 'us', 'usa'].includes(allocation.name.trim().toLowerCase()))
    .reduce((sum, allocation) => sum + allocation.weight, 0) / total;
  return { us, international: Math.max(0, Math.min(1, 1 - us)) };
}

/**
 * Calculate mapping confidence based on how well holdings map to asset basket
 */
export function calculateMappingConfidence(
  mapping: PortfolioMapping,
  holdings: Holding[],
  securities: Security[]
): 'high' | 'medium' | 'low' {
  return mappingFromResolvedExposures(mapping).mappingConfidence;
}

/**
 * Calculate percentage of portfolio value mapped via proxies/inference
 */
export function calculateProxiedValuePercentage(
  mapping: PortfolioMapping,
  _holdings: Holding[],
  totalValue: number
): number {
  if (totalValue === 0) return 0;
  return mappingFromResolvedExposures(mapping).proxiedValue / totalValue;
}

/**
 * Populate assumptions array with explicit proxy decisions
 */
export function populateAssumptions(
  mapping: PortfolioMapping,
  holdings: Holding[],
  securities: Security[]
): string[] {
  const assumptions: string[] = [];
  const resolvedMapping = mappingFromResolvedExposures(mapping);

  const negativeExposures = resolvedMapping.holdingExposures.filter(exposure => exposure.value < 0);
  if (negativeExposures.length > 0) {
    const grossNegativeValue = negativeExposures.reduce((sum, exposure) => sum + Math.abs(exposure.value), 0);
    assumptions.push(
      `$${Math.round(grossNegativeValue).toLocaleString('en-US')} across ` +
      `${negativeExposures.length} negative-valued position${negativeExposures.length === 1 ? '' : 's'} ` +
      'is modeled as signed exposure and reduces the net simulation basis; a balance that leaves its ' +
      'asset class net negative is covered from the remaining holdings rather than simulated as ' +
      'borrowing, because no borrowing cost is modeled',
    );
  }

  if (resolvedMapping.targetDateFunds.length > 0) {
    // State provenance once per provider publication, then list the vintages
    // that use it without putting holding labels into unrelated LLM context.
    const sourceGroups = new Map<string, {
      provider: string;
      series: string;
      allocationAsOf: string;
      allocationAvailableFrom: string;
      allocationAgeDays: number;
      staleAllocation: boolean;
      sourceContext: string;
      exactAllocation: boolean;
      tipsAllocationStatus: 'exact' | 'lower-bound';
      vintages: Map<string, { count: number; vintage: number; equityShare: number }>;
    }>();
    for (const fund of resolvedMapping.targetDateFunds) {
      const sourceKey = [
        fund.provider,
        fund.series,
        fund.allocationAsOf,
        fund.allocationAvailableFrom,
        fund.sourceContext,
        fund.exactAllocation,
        fund.tipsAllocationStatus,
      ].join(':');
      let sourceGroup = sourceGroups.get(sourceKey);
      if (!sourceGroup) {
        sourceGroup = {
          provider: fund.provider,
          series: fund.series,
          allocationAsOf: fund.allocationAsOf,
          allocationAvailableFrom: fund.allocationAvailableFrom,
          allocationAgeDays: fund.allocationAgeDays,
          staleAllocation: fund.staleAllocation,
          sourceContext: fund.sourceContext,
          exactAllocation: fund.exactAllocation,
          tipsAllocationStatus: fund.tipsAllocationStatus,
          vintages: new Map(),
        };
        sourceGroups.set(sourceKey, sourceGroup);
      }
      const vintageKey = `${fund.vintage}:${fund.equityShare}`;
      const vintage = sourceGroup.vintages.get(vintageKey);
      if (vintage) vintage.count += 1;
      else sourceGroup.vintages.set(vintageKey, {
        count: 1,
        vintage: fund.vintage,
        equityShare: fund.equityShare,
      });
    }
    const described = Array.from(sourceGroups.values())
      .sort((left, right) =>
        left.allocationAsOf.localeCompare(right.allocationAsOf) ||
        left.provider.localeCompare(right.provider)
      )
      .map(({
        provider,
        series,
        allocationAsOf,
        allocationAvailableFrom,
        allocationAgeDays,
        staleAllocation,
        sourceContext,
        exactAllocation,
        tipsAllocationStatus,
        vintages,
      }) => {
        const providerName = provider === 'state-street'
          ? 'State Street'
          : provider === 'blackrock' ? 'BlackRock' : provider;
        const seriesName = TARGET_DATE_SERIES_DISPLAY_NAMES[series] ?? series
          .split('-')
          .map(word => word.charAt(0).toUpperCase() + word.slice(1))
          .join(' ');
        const vintageDescription = Array.from(vintages.values())
          .sort((left, right) => left.vintage - right.vintage)
          .map(({ count, vintage, equityShare }) =>
            `${count} targeting ${vintage} at ${Math.round(equityShare * 100)}% equity`
          )
          .join(', ');
        return (
          `${providerName} ${seriesName} ` +
          `(${exactAllocation ? 'same share class' : 'public share-class proxy'}; ` +
          `${sourceContext}; allocation as of ${allocationAsOf}; available from ${allocationAvailableFrom}` +
          `${tipsAllocationStatus === 'lower-bound' ? '; embedded TIPS not separately reported' : ''}` +
          `${staleAllocation ? `; stale by ${Math.floor(allocationAgeDays / 30)} months` : ''}): ` +
          vintageDescription
        );
      })
      .join('; ');
    assumptions.push(
      `Target-date funds use versioned published holdings rather than an industry glidepath: ${described}`
    );
  }

  const unrecognizedValue = resolvedMapping.unrecognizedValue ?? resolvedMapping.unmappedValue;
  if (unrecognizedValue > 0.005) {
    assumptions.push(
      `$${Math.round(unrecognizedValue).toLocaleString('en-US')} was excluded because ` +
      'its asset class or equity geography could not be resolved'
    );
  }

  const listingFallbackExposures = resolvedMapping.holdingExposures
    .filter(exposure => exposure.usedUsListingFallback && Math.abs(exposure.value) > 0.005);
  if (listingFallbackExposures.length > 0) {
    const listingFallbackValue = listingFallbackExposures
      .reduce((sum, exposure) => sum + Math.abs(exposure.value), 0);
    assumptions.push(
      `$${Math.round(listingFallbackValue).toLocaleString('en-US')} across ` +
      `${listingFallbackExposures.length} directly held equit${listingFallbackExposures.length === 1 ? 'y was' : 'ies were'} ` +
      'classified as US from provider equity type plus an exchange-style ticker because country metadata ' +
      'was unavailable; this medium-confidence fallback never applies to funds or depositary receipts'
    );
  }

  if (resolvedMapping.usEquityWeight !== 0) {
    assumptions.push('US equity exposure uses the Kenneth French broad US market total-return history (Mkt-RF plus RF)');
  }

  if (resolvedMapping.internationalEquityWeight !== 0) {
    assumptions.push('International equity exposure uses the Kenneth French EAFE-plus-Canada market return in US dollars; emerging markets are not modeled separately');
  }

  const tipsValue = Math.abs(resolvedMapping.tipsValue ?? 0);
  if (resolvedMapping.tipsAllocationStatus === 'lower-bound') {
    const incompleteTipsExposures = resolvedMapping.holdingExposures.filter(
      exposure => exposure.tipsAllocationStatus === 'lower-bound' && Math.abs(exposure.value) > 0.005,
    );
    const incompleteTipsValue = incompleteTipsExposures.reduce(
      (sum, exposure) => sum + Math.abs(exposure.value),
      0,
    );
    assumptions.push(
      `Reported TIPS allocation is a known lower bound because ` +
      `$${Math.round(incompleteTipsValue).toLocaleString('en-US')} across ` +
      `${incompleteTipsExposures.length} target-date holding${incompleteTipsExposures.length === 1 ? '' : 's'} ` +
      `${incompleteTipsExposures.length === 1 ? 'does' : 'do'} not publish embedded TIPS separately; ` +
      'any unreported sleeve stays inside whatever the source did publish rather than being ' +
      'recorded as a TIPS allocation nobody stated'
    );
  }
  const nonTipsBondValue = resolvedMapping.holdingExposures.reduce(
    (sum, exposure) => sum + Math.abs(exposure.value * (exposure.weights?.nominalBonds ?? 0)),
    0,
  );
  // Keep the generic bond series note for true nominal-bond sleeves only.
  if (nonTipsBondValue > 0.005) {
    assumptions.push('Bond exposure uses the Shiller synthetic 10-year US government-bond total-return history');
  }

  if (tipsValue > 0.005) {
    assumptions.push(
      `$${Math.round(tipsValue).toLocaleString('en-US')} of TIPS exposure uses a 10-year ` +
      'constant-maturity TIPS total return derived from published real yields, which begin in ' +
      '2003; before then the sleeve is represented by the nominal 10-year government-bond series, ' +
      'so those months carry no inflation indexation and understate TIPS in inflationary sequences'
    );
  }

  const otherUnsupportedValue = Math.max(0, resolvedMapping.unsupportedValue ?? 0);
  if (otherUnsupportedValue > 0.005) {
    assumptions.push(
      `$${Math.round(otherUnsupportedValue).toLocaleString('en-US')} in other known asset sleeves ` +
      'was excluded because the engine has no corresponding historical return series'
    );
  }

  if (resolvedMapping.cashWeight !== 0) {
    assumptions.push('Cash holdings use the Kenneth French one-month US Treasury-bill return (RF)');
  }

  return assumptions;
}
