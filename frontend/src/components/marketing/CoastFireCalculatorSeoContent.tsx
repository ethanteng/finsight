import Link from "next/link";
import { COAST_FIRE_FAQ } from "@/lib/coast-fire";

export function CoastFireCalculatorSeoContent() {
  return (
    <>
      <section className="shell cf-faq">
        <div className="cf-section-heading">
          <p className="section-kicker">COAST FIRE, PLAINLY</p>
          <h2>Common Coast FIRE questions.</h2>
        </div>
        <div className="cf-faq-list">
          {COAST_FIRE_FAQ.map((item) => (
            <details key={item.question}>
              <summary><h3>{item.question}</h3><span aria-hidden="true">+</span></summary>
              <p>{item.answer}</p>
            </details>
          ))}
        </div>
      </section>

      <section className="shell cf-guides" aria-labelledby="coast-fire-guides-title">
        <div>
          <p className="section-kicker">CONTINUE WITH THE CONCEPT</p>
          <h2 id="coast-fire-guides-title">More about Coast FIRE.</h2>
        </div>
        <ul>
          <li><Link href="/blog/coast-fire"><strong>What is Coast FIRE?</strong><span>The number, the formula, and what coasting really means.</span></Link></li>
          <li><Link href="/blog/coast-fire-by-age"><strong>Coast FIRE by age</strong><span>Why the target changes so much in your 30s, 40s, and 50s.</span></Link></li>
          <li><Link href="/blog/coast-fire-vs-fire-vs-barista-fire"><strong>Coast FIRE vs FIRE vs Barista FIRE</strong><span>Compare how much each approach relies on work income and investments.</span></Link></li>
          <li><Link href="/blog/after-coast-fire-stop-contributing"><strong>Can you stop contributing?</strong><span>What has to be true before easing off retirement savings.</span></Link></li>
          <li><Link href="/blog/best-coast-fire-calculator"><strong>Compare Coast FIRE calculators</strong><span>Try the same household in two calculators and trace differences in their results.</span></Link></li>
          <li><Link href="/blog/best-coast-fire-planning-tools"><strong>Coast FIRE planning tools</strong><span>Choose a tool to explore a pay cut, continued saving or a change in retirement date.</span></Link></li>
        </ul>
      </section>
    </>
  );
}
