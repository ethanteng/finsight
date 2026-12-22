import { runAskLincEvalSet, summarizeAskLincEval } from '../../evals/ask-linc-eval';

describe('Ask Linc evaluation set', () => {
  it('meets every deterministic correctness target through real pipeline scenarios', async () => {
    const summary = await summarizeAskLincEval(runAskLincEvalSet());
    expect(summary.total).toBe(20);
    expect(summary.score).toBe(1);
    expect(summary.results.filter(result => !result.passed)).toEqual([]);
  // Every case runs the real pipeline, and the calculator cases the real
  // historical engine -- several full simulations each -- so the set needs more
  // than Jest's default. Alone it takes about 10 seconds, and CI's full parallel
  // run has taken up to five times as long as a run alone. If this times out,
  // check `sandboxInjectedGlobals` in jest.config.js before raising it: without
  // that setting the set takes ten times as long.
  }, 120_000);
});
