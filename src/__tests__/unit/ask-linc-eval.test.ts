import { runAskLincEvalSet, summarizeAskLincEval } from '../../evals/ask-linc-eval';

describe('Ask Linc evaluation set', () => {
  it('meets every deterministic correctness target through real pipeline scenarios', async () => {
    const summary = await summarizeAskLincEval(runAskLincEvalSet());
    expect(summary.total).toBe(20);
    expect(summary.score).toBe(1);
    expect(summary.results.filter(result => !result.passed)).toEqual([]);
  // Every case runs the real pipeline, and the calculator cases the real
  // historical engine -- several full simulations each -- so the set needs more
  // than Jest's default. Alone it takes about 10 seconds on a laptop; in CI,
  // beside three other engine-heavy files, it took 90. CI runners have varied by
  // a factor of two, so this leaves room for a slow one. If it times out, check
  // `sandboxInjectedGlobals` in jest.config.js before raising it: without that
  // setting the set takes several times as long.
  }, 300_000);
});
