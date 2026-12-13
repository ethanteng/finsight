// Run from repo root with npx ts-node scripts/four-day-workweek.ts.
// Fixed study vintage. Review copy and tests before changing market coverage.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { summarizeHoldingExposures } from '../src/retirement-analytics/engine/portfolio-mapper';
import { generateRollingSequences, sliceHistoricalSequence } from '../src/retirement-analytics/engine/stress-tester';
import { simulateWithdrawals } from '../src/retirement-analytics/engine/withdrawal-simulator';
import type { HistoricalSequence } from '../src/retirement-analytics/types';

const weights = { ...summarizeHoldingExposures([]), usEquityWeight: .60, nominalBondsWeight: .35, cashWeight: .05 };
const month = (date: Date) => date.toISOString().slice(0, 7);
const annualSaving = 18000;
const spending = 60000;
const endAge = 95;

// Split only at an annual rebalance. Passing the inflation-adjusted balance
// into the next segment resets its CPI base to the same purchasing power.
function segments(sequence: HistoricalSequence, years: number) {
  const months = years * 12;
  const tail = sliceHistoricalSequence(sequence, months);
  const head: HistoricalSequence = {
    ...sequence, endDate: new Date(Date.UTC(tail.startDate.getUTCFullYear(), tail.startDate.getUTCMonth()-1)),
    inflationRates: sequence.inflationRates.slice(0, months),
    assetBasketReturns: { ...sequence.assetBasketReturns },
  };
  for (const key of Object.keys(head.assetBasketReturns) as Array<keyof HistoricalSequence['assetBasketReturns']>) {
    head.assetBasketReturns[key] = head.assetBasketReturns[key].slice(0, months);
  }
  return { head, tail };
}

function run(sequence: HistoricalSequence, assets: number, years: number, saving: number) {
  return simulateWithdrawals(weights, assets, sequence, spending, {
    withdrawalDelayMonths: years * 12, annualContributionAmount: saving,
  });
}

function csv(name: string, records: Record<string, number | string>[]) {
  const columns = Object.keys(records[0]);
  const lines = records.map(row => columns.map(k => row[k]).join(','));
  writeFileSync('frontend/public/research/' + name + '.csv', [columns.join(','), ...lines].join('\n') + '\n');
}

async function generate() {
  const rows = [];
  const details = [];
  for (const age of [30,35,40,45,50]) {
    const { sequences } = await generateRollingSequences(endAge - age, weights);
    const count = sequences.length;
    assert.equal(count, 1201 - (endAge - age) * 12);
    assert.equal(month(sequences[0].startDate), '1926-07');
    assert.equal(month(sequences[count - 1].endDate), '2026-06');
    for (const sequence of sequences) {
      for (const series of [sequence.inflationRates, sequence.assetBasketReturns.usEquity,
        sequence.assetBasketReturns.nominalBonds, sequence.assetBasketReturns.cash]) {
        assert.equal(series.length, (endAge - age) * 12);
        assert(series.every(Number.isFinite));
      }
    }
    const splits = [3,5,10].map(years => ({ years, parts: sequences.map(s => segments(s, years)) }));
    for (const assets of [300000,600000,900000]) {
      const featured = age === 40 && assets <= 600000;
      for (const retire of [60,62]) {
        const years = retire - age;
        const baseline = sequences.map(s => run(s, assets, years, annualSaving));
        for (const cut of [0,500,1000,1500]) {
          const durations = cut === 0 ? [0] : [...new Set([3,5,10,years])];
          for (const duration of durations) {
            const parts = splits.find(split => split.years === duration)?.parts;
            const balances: number[] = [];
            const gaps: number[] = [];
            let lasted = 0;
            for (const [i, sequence] of sequences.entries()) {
              const saving = annualSaving - cut * 12;
              const base = baseline[i];
              let result = base;
              if (duration === years) {
                result = run(sequence, assets, years, saving);
              } else if (duration > 0) {
                assert(parts);
                const { head, tail } = parts[i];
                const first = run(head, assets, duration, saving);
                result = run(tail, first.realPortfolioValueAtWithdrawalStart, years-duration, annualSaving);
                if (featured && cut === 1000) {
                  // A split without a pay cut must match an uninterrupted run.
                  const control = run(head, assets, duration, annualSaving);
                  const joined = run(tail, control.realPortfolioValueAtWithdrawalStart, years-duration, annualSaving);
                  assert(Math.abs(joined.realPortfolioValueAtWithdrawalStart - base.realPortfolioValueAtWithdrawalStart) < .005);
                  assert.equal(joined.withdrawalSustainability, base.withdrawalSustainability);
                }
              }
              const balance = result.realPortfolioValueAtWithdrawalStart;
              const gap = base.realPortfolioValueAtWithdrawalStart - balance;
              assert(Number.isFinite(balance) && balance > 0 && Math.round(gap*100) >= 0);
              assert(!result.withdrawalSustainability || base.withdrawalSustainability);
              balances.push(balance);
              gaps.push(gap);
              lasted += Number(result.withdrawalSustainability);
              if (featured && (cut === 0 || cut === 1000)) {
                details.push({ start: month(sequence.startDate), end: month(sequence.endDate), assets, retire,
                  monthlySavingReduction: cut, yearsReduced: duration, retirementBalance: balance.toFixed(2),
                  pairedLoss: gap.toFixed(2), lasted: Number(result.withdrawalSustainability) });
              }
            }
            const median = (values: number[]) => Math.round(values.sort((a,b) => a-b)[(count-1)/2]);
            rows.push({ age, assets, retire, monthlySavingReduction: cut, yearsReduced: duration,
              windows: count, lasted, medianRetirementBalance: median(balances), medianPairedLoss: median(gaps) });
          }
        }
      }
    }
  }
  csv('four-day-workweek', rows);
  csv('four-day-workweek-histories', details);
  writeFileSync('frontend/src/data/four-day-workweek.json', '[\n'+rows.map(row=>'  '+JSON.stringify(row)).join(',\n')+'\n]\n');
}
generate().catch(error => { console.error(error); process.exitCode = 1; });
