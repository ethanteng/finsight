'use client';

import { useState } from 'react';
import results from '@/data/four-day-workweek.json';
import styles from './study.module.css';

const dollars = (n: number) => '$' + n.toLocaleString('en-US');

export default function WorkweekExplorer() {
  const [age, setAge] = useState(40);
  const [assets, setAssets] = useState(600000);
  const [cut, setCut] = useState(1000);
  const [retire, setRetire] = useState(60);
  const rows = results.filter(row => row.age === age && row.assets === assets && row.retire === retire &&
    (row.monthlySavingReduction === 0 || row.monthlySavingReduction === cut));
  const maxLoss = Math.max(...rows.map(row => row.medianPairedLoss));
  const controls = [
    { label: 'Age today', value: age, set: setAge, options: [30,35,40,45,50] },
    { label: 'Invested today', value: assets, set: setAssets, options: [300000,600000,900000], currency: true },
    { label: 'Monthly savings cut', value: cut, set: setCut, options: [500,1000,1500], currency: true },
    { label: 'Retirement age', value: retire, set: setRetire, options: [60,62] },
  ];

  return (
    <div className={styles.explorer}>
      <div className={styles.controls}>
        {controls.map(({ label, value, set, options, currency }) => (
          <label key={label}>{label}
            <select value={value} onChange={event => set(Number(event.target.value))}>
              {options.map(n => <option key={n} value={n}>{currency ? dollars(n) : n}</option>)}
            </select>
          </label>
        ))}
      </div>
      <div aria-live="polite" aria-atomic="true">
        <p>Invest {dollars(1500 - cut)} a month during the four-day workweek, then $1,500 a month if you return to five days.
          Each row uses the same {rows[0].windows} overlapping histories from age {age} to 95.</p>
        <table className={styles.results}>
          <caption>Retirement outcomes at age {retire}</caption>
          <thead><tr><th scope="col">Time on four days</th><th scope="col">Median balance</th>
            <th scope="col">Median loss</th><th scope="col">Lasted to 95</th></tr></thead>
          <tbody>
            {rows.map(row => (
              <tr key={row.yearsReduced}>
                <th scope="row">{row.yearsReduced === 0 ? 'None' : row.yearsReduced + ' years'}</th>
                <td>{dollars(row.medianRetirementBalance)}</td>
                <td>{dollars(row.medianPairedLoss)}
                  <span aria-hidden="true" className={styles.track}>
                    <span style={{width: (100 * row.medianPairedLoss / maxLoss) + '%'}} />
                  </span>
                </td>
                <td>{row.lasted}/{row.windows}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className={styles.note}>The last row keeps the shorter week until retirement. Bars compare losses within this selection.
        We measure the loss against the five-day schedule in each history, then take the median. Subtracting two median balances can give a different answer.</p>
    </div>
  );
}
