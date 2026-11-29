import { claudeRequestProfile, supportsAdaptiveThinking } from '../../openai/claude-client';

/**
 * The analysis slot is admin-selectable from the provider's live model list, so
 * these ids are not hypothetical: picking one that rejects adaptive thinking
 * would take the primary provider out of service and route every answer through
 * the OpenAI fallback while the panel still named the Claude model.
 */
describe('supportsAdaptiveThinking', () => {
  it('accepts the 5 series', () => {
    for (const model of ['claude-opus-5', 'claude-sonnet-5', 'claude-fable-5', 'claude-mythos-5']) {
      expect(supportsAdaptiveThinking(model)).toBe(true);
    }
  });

  it('accepts 4.6 and later, where adaptive thinking was introduced', () => {
    for (const model of ['claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-4-8', 'claude-sonnet-4-6']) {
      expect(supportsAdaptiveThinking(model)).toBe(true);
    }
  });

  it('rejects the pre-4.6 models the provider still serves', () => {
    for (const model of ['claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-opus-4-5', 'claude-opus-4-1', 'claude-sonnet-4-0']) {
      expect(supportsAdaptiveThinking(model)).toBe(false);
    }
  });

  it('reads the version out of a dated snapshot id', () => {
    expect(supportsAdaptiveThinking('claude-haiku-4-5-20251001')).toBe(false);
    expect(supportsAdaptiveThinking('claude-sonnet-4-5-20250929')).toBe(false);
  });

  it('does not read a snapshot date as a minor version', () => {
    // Sonnet 4 and Opus 4 put the date straight after the major version; read
    // as 4.20250514 they would look newer than 4.6 and get parameters they reject.
    expect(supportsAdaptiveThinking('claude-sonnet-4-20250514')).toBe(false);
    expect(supportsAdaptiveThinking('claude-opus-4-20250514')).toBe(false);
  });

  it('rejects the older family-last naming scheme', () => {
    // `claude-3-7-sonnet` puts the version first; nothing in that generation
    // takes these parameters, so failing to parse it must not read as support.
    expect(supportsAdaptiveThinking('claude-3-7-sonnet-20250219')).toBe(false);
    expect(supportsAdaptiveThinking('claude-3-opus-20240229')).toBe(false);
  });

  it('treats anything it cannot parse as unsupported', () => {
    for (const model of ['', 'gpt-4o', 'claude', 'claude-opus', 'some-future-thing']) {
      expect(supportsAdaptiveThinking(model)).toBe(false);
    }
  });

  it('assumes support for a later generation of a known family', () => {
    // A model newer than this code should get the modern parameters rather than
    // silently dropping to the legacy request shape.
    expect(supportsAdaptiveThinking('claude-opus-6')).toBe(true);
    expect(supportsAdaptiveThinking('claude-sonnet-6-2')).toBe(true);
  });
});

/**
 * Opus 5.5 and Sonnet 5.5 reject `thinking: { type: 'disabled' }` and a forced
 * `tool_choice`, both of which this client used to send. A wrong entry here is
 * a 400 on every call to that model, so each known model is pinned.
 */
describe('claudeRequestProfile', () => {
  it('turns thinking off with disabled and forces tools on the models that accept both', () => {
    for (const model of [
      'claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-4-8', 'claude-sonnet-4-6',
      'claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5-5',
    ]) {
      expect(claudeRequestProfile(model)).toEqual({ thinking: 'toggleable', forcedToolChoice: true });
    }
  });

  it('uses between_tools and no forced tool on Sonnet 5.5', () => {
    expect(claudeRequestProfile('claude-sonnet-5-5')).toEqual({ thinking: 'between_tools', forcedToolChoice: false });
  });

  it('cannot turn thinking off on Opus 5.5, Fable or Mythos', () => {
    for (const model of ['claude-opus-5-5', 'claude-fable-5-1', 'claude-fable-5-2', 'claude-mythos-5-1', 'claude-mythos-5-2']) {
      expect(claudeRequestProfile(model)).toEqual({ thinking: 'always_on', forcedToolChoice: false });
    }
    // Fable 5 and Mythos 5 still accept a forced tool.
    for (const model of ['claude-fable-5', 'claude-mythos-5']) {
      expect(claudeRequestProfile(model)).toEqual({ thinking: 'always_on', forcedToolChoice: true });
    }
  });

  it('treats a model newer than this code as rejecting both', () => {
    for (const model of ['claude-opus-6', 'claude-sonnet-6-2', 'claude-haiku-6', 'claude-opus-5-7']) {
      expect(claudeRequestProfile(model)).toEqual({ thinking: 'always_on', forcedToolChoice: false });
    }
  });

  it('keeps the legacy request shape for pre-4.6 and unparseable ids', () => {
    for (const model of ['claude-haiku-4-5-20251001', 'claude-sonnet-4-20250514', 'claude-3-7-sonnet-20250219', 'gpt-4o', '']) {
      expect(claudeRequestProfile(model)).toEqual({ thinking: 'unsupported', forcedToolChoice: true });
    }
  });
});
