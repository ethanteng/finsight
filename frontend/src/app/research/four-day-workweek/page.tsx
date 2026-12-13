import Link from 'next/link';
import StructuredData from '@/components/StructuredData';
import { PageCta, SiteFooter, SiteHeader } from '@/components/marketing/SiteShell';
import { buildMarketingMetadata } from '@/lib/seo';
import WorkweekExplorer from './WorkweekExplorer';

const path = '/research/four-day-workweek';
const url = 'https://asklinc.com' + path;
const headline = 'How much does a four-day workweek cost at retirement?';
const description = 'We tested saving $1,000 less a month for five years or 20. Compare retirement balances and withdrawals across 541 historical US market windows.';
const summary = '/research/four-day-workweek.csv';
const histories = '/research/four-day-workweek-histories.csv';

export const metadata = buildMarketingMetadata({
  title: 'Four-Day Workweek and Retirement Savings | Ask Linc Research',
  description, path, imageAlt: 'Ask Linc four-day workweek retirement study',
});

const publisher = { '@type': 'Organization', name: 'Ask Linc', url: 'https://asklinc.com' };
const structuredData = {
  '@context': 'https://schema.org',
  '@type': 'Article',
  headline, description, url, mainEntityOfPage: url,
  datePublished: '2026-12-13', dateModified: '2026-12-13',
  author: { '@type': 'Person', name: 'Ethan Teng', url: 'https://asklinc.com/about' },
  publisher,
  hasPart: {
    '@type': 'Dataset', name: 'Four-day workweek retirement scenarios', description,
    creator: publisher, url, temporalCoverage: '1926-07/2026-06',
    distribution: [summary, histories].map(file => ({
      '@type': 'DataDownload', encodingFormat: 'text/csv', contentUrl: 'https://asklinc.com' + file,
    })),
  },
};

export default function FourDayWorkweekPage() {
  return (
    <main className="marketing-site subpage research-article">
      <StructuredData data={structuredData} />
      <SiteHeader />
      <section className="subhero centered-subhero shell">
        <p className="section-kicker">ASK LINC RESEARCH · DECEMBER 13, 2026</p>
        <h1>What does a four-day workweek <em>cost at retirement?</em></h1>
        <p className="subhero-copy">
          At 40, a household trades $1,000 a month in savings for Fridays off. Five years on that schedule
          left them with a median of <strong>$125,109 less</strong> at 60. Keeping Fridays off for all 20 years
          raised the gap to <strong>$391,800</strong> across the same 541 market histories.
        </p>
      </section>

      <section className="page-section shell">
        <div className="editorial-heading">
          <p className="section-kicker">THE HOUSEHOLD</p>
          <h2>What changes when Friday comes off the calendar?</h2>
        </div>
        <p>Imagine your take-home pay falls by $1,200 a month. One less day of commuting and child care saves
          $200. You can still cover the bills, but your monthly investment drops from $1,500 to $500.
          If your hours change and your savings stay the same, the modeled cost is zero.</p>
        <p>We took the fictional household from our <Link href="/blog/ask-linc-vs-projectionlab">four-day workweek example</Link> and
          replaced constant growth and annual deposits with historical monthly returns and monthly deposits.</p>
        <div className="belief-grid">
          <article><span>AT AGE 40</span><h3>$600,000 invested</h3><p>The household starts with 60% in US stocks, 35% in government bonds and 5% in Treasury bills. We rebalance annually.</p></article>
          <article><span>AT AGE 60</span><h3>$60,000 a year</h3><p>Investments cover $5,000 a month in today’s dollars for 35 years. We deliberately exclude pensions and Social Security to isolate the portfolio.</p></article>
        </div>
      </section>

      <section className="page-section values-band">
        <div className="shell">
          <div className="editorial-heading">
            <p className="section-kicker">THE COST OF TIME OFF</p>
            <h2>Five years of Fridays cost more than five years of deposits.</h2>
          </div>
          <div className="belief-grid">
            <article><span>RETURN TO FIVE DAYS AT 45</span><h3>$125,109 less at 60</h3>
              <p>Reducing 60 monthly deposits by $1,000 adds up to $60,000. The other $65,109 is the median growth those deposits would have earned by 60.</p></article>
            <article><span>WORK FOUR DAYS UNTIL 60</span><h3>$391,800 less at 60</h3>
              <p>The household invests $240,000 less over 20 years. The remaining $151,800 comes from missed growth in the median comparison.</p></article>
          </div>
          <p>All three schedules, including the original five-day week, funded every withdrawal in all 541 histories.
            The first five years span a quarter of the working period, yet their median cost is about 32% of the
            full 20-year gap. Those early deposits have the longest to grow.</p>
        </div>
      </section>

      <section className="page-section shell">
        <div className="editorial-heading">
          <p className="section-kicker">EXPLORE THE STUDY</p>
          <h2>How much room does your starting balance give you?</h2>
        </div>
        <p>Try changing the starting balance to $300,000. Then move retirement from 60 to 62.
          The spending target stays fixed across all 381 scenarios.</p>
        <WorkweekExplorer />
      </section>

      <section className="page-section values-band">
        <div className="shell">
          <div className="editorial-heading">
            <p className="section-kicker">A SMALLER STARTING PORTFOLIO</p>
            <h2>With $300,000 at 40, the return to full-time work matters.</h2>
          </div>
          <p>Cutting deposits by the same amount still costs a median $125,109 over the five-year schedule.
            But now the difference determines whether the portfolio can cover all 35 years of spending in some histories.</p>
          <div className="belief-grid">
            <article><span>FIVE DAYS THROUGHOUT</span><h3>504 of 541 lasted</h3><p>The smaller portfolio already ran out in 37 histories before we reduced saving.</p></article>
            <article><span>FIVE YEARS OF FRIDAYS OFF</span><h3>439 of 541 lasted</h3><p>Restoring savings to $1,500 a month at 45 still left 65 more histories short than the five-day schedule.</p></article>
            <article><span>FOUR DAYS UNTIL 60</span><h3>95 of 541 lasted</h3><p>Keeping monthly savings at $500 throughout left a median retirement balance of $920,713.</p></article>
            <article><span>FOUR DAYS UNTIL 62</span><h3>279 of 541 lasted</h3><p>Two more years of $500 deposits and two fewer years of withdrawals improved the count by 184. In 262 histories, the portfolio still ran out.</p></article>
          </div>
          <p>For this household, the most useful question to ask an employer might be whether the option to return to five days is guaranteed.
            Going back at 45 and retiring at 60 funded more histories than staying on four days and retiring at 62.</p>
        </div>
      </section>

      <section className="page-section shell">
        <div className="editorial-heading">
          <p className="section-kicker">METHODOLOGY &amp; LIMITS</p>
          <h2>How we priced a Friday.</h2>
        </div>
        <p>For each starting month, we ran Ask Linc’s retirement engine twice, once at full savings and once with lower deposits.
          We subtracted the second balance at retirement from the first in today’s dollars. We sorted those differences
          and took the middle one. For the 40-year-old, that’s the 271st of 541 differences.</p>
        <p>Each 55-year history starts one month later than the last, from July 1926 through July 1971.
          The last ends in June 2026. Ages 30 through 50 use every complete window to age 95, so different ages
          include different market periods. Compare schedules within an age. These overlapping windows share many of the same years.
          Their counts cannot predict an individual household’s odds.</p>
        <p>We use <a href="https://mba.tuck.dartmouth.edu/pages/faculty/ken.french/data_library/f-f_factors.html">Kenneth French’s US market and Treasury bill series</a> and
          {' '}<a href="https://shillerdata.com/">Robert Shiller’s interest rate and inflation data</a> for synthetic 10-year government bond returns and purchasing power.
          Returns apply before each month’s deposit or withdrawal. Contributions and spending rise or fall with historical inflation.</p>
        <p>A history lasts when a positive balance remains after every withdrawal up to the 95th birthday.
          This model assumes living costs are covered while working. It omits taxes, investment fees, changes in benefits,
          and the possibility that a shorter schedule affects future earnings. A household drawing on savings before retirement needs a different calculation.</p>
        <p><a href={summary} download>Download all 381 scenarios (CSV)</a> or <a href={histories} download>download the individual histories (CSV)</a>.
          The second file covers both age-40 starting balances discussed here, both retirement ages, and a $1,000 monthly reduction alongside the full-saving control.
          A 1 in the lasted column means the portfolio funded the full period. Balances and losses are in today’s US dollars.</p>
        <p>Try the <Link href="/retirement-calculator">retirement calculator</Link> with your own spending and benefit dates,
          read our <Link href="/research/coast-fire-contributions">Coast FIRE contribution study</Link> or <Link href="/research">browse all research</Link>.</p>
      </section>
      <PageCta title="What would a shorter week change for you?" label="Explore my plan" csOverrideId="cta-start-free-trial-research-workweek" />
      <SiteFooter />
    </main>
  );
}
