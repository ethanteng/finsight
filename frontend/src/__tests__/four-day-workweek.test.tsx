import { fireEvent, render, screen } from '@testing-library/react';
import WorkweekExplorer from '@/app/research/four-day-workweek/WorkweekExplorer';
import rows from '@/data/four-day-workweek.json';

it('pairs every schedule with the same historical window as its control', () => {
  expect(rows).toHaveLength(381);
  const keys = new Set<string>();
  for (const row of rows) {
    const {age, assets, retire, monthlySavingReduction, yearsReduced, windows, lasted, medianPairedLoss} = row;
    keys.add([age, assets, retire, monthlySavingReduction, yearsReduced].join('-'));
    const control = rows.find(r => r.age === age && r.assets === assets && r.retire === retire && !r.yearsReduced)!;
    expect(windows).toBe(1201 - (95-age)*12);
    expect(lasted).toBeLessThanOrEqual(control.lasted);
    expect(yearsReduced).toBeLessThanOrEqual(retire-age);
    expect(medianPairedLoss === 0).toBe(monthlySavingReduction === 0);
    expect(medianPairedLoss).toBeGreaterThanOrEqual(0);
  }
  expect(keys.size).toBe(rows.length);
});

it('shows matched differences and switches to the smaller portfolio and later retirement', () => {
  render(<WorkweekExplorer />);
  expect(screen.getByText('$125,109')).toBeInTheDocument();
  expect(screen.getByText('$391,800')).toBeInTheDocument();
  const change = (label: string, value: number) => fireEvent.change(screen.getByLabelText(label), {target: {value}});
  change('Invested today', 300000);
  for (const count of [504,439,95]) expect(screen.getByText(count+'/541')).toBeInTheDocument();
  change('Retirement age', 62);
  expect(screen.getByText('279/541')).toBeInTheDocument();
  change('Age today', 50);
  change('Retirement age', 60);
  change('Monthly savings cut', 1500);
  expect(screen.getByText('10 years')).toBeInTheDocument();
  expect(screen.getByText(/Invest \$0 a month/)).toBeInTheDocument();
  expect(screen.getAllByRole('row')).toHaveLength(5);
});
