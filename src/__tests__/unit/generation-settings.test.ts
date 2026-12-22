import {
  OMIT_SETTING,
  generationSettingsForSlot,
  getActiveGenerationSetting,
  getActiveGenerationSettings,
  getActiveNumericGenerationSetting,
  isGenerationSettingId,
  isValidGenerationSettingValue,
  loadModelConfig,
  resetModelConfigCache,
  setActiveGenerationSettings,
  setActiveModelOverrides,
} from '../../openai/model-config';
import { openAIGenerationParams } from '../../openai/openai-generation-params';

const findUnique = jest.fn();

jest.mock('../../prisma-client', () => ({
  getPrismaClient: () => ({ aiPromptConfig: { findUnique } }),
}));

describe('generation settings', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    findUnique.mockResolvedValue(null);
    resetModelConfigCache();
    delete process.env.ASK_LINC_MAX_OUTPUT_TOKENS;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('shipped defaults preserve the behaviour they replaced', () => {
    it('keeps the primary path on adaptive thinking at medium effort', () => {
      expect(getActiveGenerationSetting('analysis', 'thinking')).toBe('adaptive');
      expect(getActiveGenerationSetting('analysis', 'effort')).toBe('medium');
      expect(getActiveNumericGenerationSetting('analysis', 'maxOutputTokens')).toBe(16_000);
    });

    it('keeps each OpenAI call on the temperature it was hardcoded with', () => {
      expect(openAIGenerationParams('fallback', 'gpt-4o')).toEqual({ temperature: 0.2, max_tokens: 16_000 });
      expect(openAIGenerationParams('profile', 'gpt-4o')).toEqual({ temperature: 0.1 });
      expect(openAIGenerationParams('contextPlanner', 'gpt-4o')).toEqual({ temperature: 0, max_tokens: 4000 });
      expect(openAIGenerationParams('transactionCategorization', 'gpt-4o')).toEqual({ temperature: 0.1, max_tokens: 500 });
    });

    it('sends Gemini nothing, as the validator did before these settings existed', () => {
      expect(getActiveNumericGenerationSetting('validation', 'temperature')).toBeNull();
      expect(getActiveNumericGenerationSetting('validation', 'maxOutputTokens')).toBeNull();
    });
  });

  describe('resolution order', () => {
    it('prefers the environment variable over the shipped default', () => {
      process.env.ASK_LINC_MAX_OUTPUT_TOKENS = '32000';
      expect(getActiveNumericGenerationSetting('analysis', 'maxOutputTokens')).toBe(32_000);
    });

    it('ignores an environment value outside the setting range', () => {
      // A misconfigured env var is not an instruction to break the pipeline.
      process.env.ASK_LINC_MAX_OUTPUT_TOKENS = '999999';
      expect(getActiveNumericGenerationSetting('analysis', 'maxOutputTokens')).toBe(16_000);
    });

    it('prefers an admin override over the environment variable', () => {
      process.env.ASK_LINC_MAX_OUTPUT_TOKENS = '32000';
      setActiveGenerationSettings({ analysis: { maxOutputTokens: '8192' } });
      expect(getActiveNumericGenerationSetting('analysis', 'maxOutputTokens')).toBe(8_192);
    });

    it('returns to the environment variable when an override is cleared', () => {
      process.env.ASK_LINC_MAX_OUTPUT_TOKENS = '32000';
      setActiveGenerationSettings({ analysis: { maxOutputTokens: '8192' } });
      setActiveGenerationSettings({});
      expect(getActiveNumericGenerationSetting('analysis', 'maxOutputTokens')).toBe(32_000);
    });
  });

  describe('parameter names the selected model accepts', () => {
    // A slot pointed at gpt-5 used to 400 on every call, which turned context
    // planning into "include every pack" until someone read the logs.
    it('renames the ceiling for models that only take max_completion_tokens', () => {
      expect(openAIGenerationParams('contextPlanner', 'gpt-5.6-sol'))
        .toEqual({ max_completion_tokens: 4000, reasoning_effort: 'low' });
      expect(openAIGenerationParams('fallback', 'o3-mini'))
        .toEqual({ max_completion_tokens: 16_000 });
    });

    it('adapts prefixed and fine-tuned ids the same way as a bare family id', () => {
      // Model ids accept `:` and `/` (see MODEL_ID_PATTERN). A prefixed GPT-5
      // id used to keep sending max_tokens and 400 every call.
      expect(openAIGenerationParams('contextPlanner', 'ft:gpt-5-mini:org:label:abc123'))
        .toEqual({ max_completion_tokens: 4000, reasoning_effort: 'low' });
      expect(openAIGenerationParams('fallback', 'openai/o3-mini'))
        .toEqual({ max_completion_tokens: 16_000 });
      expect(openAIGenerationParams('contextPlanner', 'openai/gpt-4.1'))
        .toEqual({ temperature: 0, max_tokens: 4000 });
    });

    it('drops a temperature those models cannot honour instead of failing the call', () => {
      expect(openAIGenerationParams('contextPlanner', 'gpt-5.6-sol')).not.toHaveProperty('temperature');
      expect(openAIGenerationParams('profile', 'gpt-5-mini')).toEqual({ reasoning_effort: 'low' });
    });

    it('leaves the older models on the names they take', () => {
      expect(openAIGenerationParams('contextPlanner', 'gpt-4.1'))
        .toEqual({ temperature: 0, max_tokens: 4000 });
    });

    it('still omits a ceiling set to off on a renamed model', () => {
      setActiveGenerationSettings({ contextPlanner: { maxOutputTokens: OMIT_SETTING } });
      expect(openAIGenerationParams('contextPlanner', 'gpt-5.6-sol')).toEqual({ reasoning_effort: 'low' });
    });
  });

  describe('what the admin panel reports as the wire form', () => {
    // The stored value is not always what the request carries. Saying
    // "Sending 0" while the model refuses temperature is how a slot 400s on
    // every call with the panel looking correctly configured.
    const settingsFor = (slotId: string) =>
      getActiveGenerationSettings().find(entry => entry.slotId === slotId)!.settings;
    const setting = (slotId: string, settingId: string) =>
      settingsFor(slotId).find(entry => entry.id === settingId)!;

    it('names the renamed ceiling and flags the refused temperature', () => {
      setActiveModelOverrides({ contextPlanner: 'gpt-5.6-sol' });
      expect(setting('contextPlanner', 'maxOutputTokens')).toMatchObject({
        wireParameter: 'max_completion_tokens',
      });
      expect(setting('contextPlanner', 'temperature')).toMatchObject({ droppedByModel: true });
      expect(setting('contextPlanner', 'temperature').wireParameter).toBeUndefined();
    });

    it('reports the older names for a model that still takes them', () => {
      setActiveModelOverrides({ contextPlanner: 'gpt-4o' });
      expect(setting('contextPlanner', 'maxOutputTokens')).toMatchObject({
        wireParameter: 'max_tokens',
      });
      expect(setting('contextPlanner', 'temperature')).toMatchObject({ wireParameter: 'temperature' });
      expect(setting('contextPlanner', 'temperature').droppedByModel).toBeUndefined();
    });

    it('says nothing about the wire for providers that need no adaptation', () => {
      // Anthropic and Gemini are not adapted, so the panel reads as before
      // rather than asserting a parameter name this code does not own.
      expect(setting('analysis', 'maxOutputTokens').wireParameter).toBeUndefined();
      expect(setting('validation', 'temperature').wireParameter).toBeUndefined();
      expect(setting('validation', 'temperature').droppedByModel).toBeUndefined();
    });
  });

  describe('reasoning effort and thinking level', () => {
    it('ships a low level for the small structured calls and leaves the rest to the model', () => {
      // These models default to medium, whose reasoning is billed against the
      // same ceiling as the reply and can leave a short JSON answer truncated.
      expect(openAIGenerationParams('profile', 'gpt-6-luna')).toEqual({ reasoning_effort: 'low' });
      expect(openAIGenerationParams('contextPlanner', 'gpt-6.2-sol')).toMatchObject({ reasoning_effort: 'low' });
      expect(openAIGenerationParams('transactionCategorization', 'gpt-6-luna'))
        .toEqual({ max_completion_tokens: 500, reasoning_effort: 'none' });
      expect(openAIGenerationParams('fallback', 'gpt-6.2-sol')).not.toHaveProperty('reasoning_effort');
      expect(getActiveGenerationSetting('validation', 'thinkingLevel')).toBe(OMIT_SETTING);
    });

    it('sends a chosen effort to a reasoning model, including levels newer than the SDK types', () => {
      setActiveGenerationSettings({ profile: { reasoningEffort: 'none' }, fallback: { reasoningEffort: 'xhigh' } });
      expect(openAIGenerationParams('profile', 'gpt-6-luna')).toEqual({ reasoning_effort: 'none' });
      expect(openAIGenerationParams('fallback', 'gpt-6.2-astra')).toMatchObject({ reasoning_effort: 'xhigh' });
    });

    it('does not send effort to a model that does not reason', () => {
      setActiveGenerationSettings({ contextPlanner: { reasoningEffort: 'low' } });
      expect(openAIGenerationParams('contextPlanner', 'gpt-4o')).not.toHaveProperty('reasoning_effort');
    });

    it('drops a stored level the setting does not offer', () => {
      setActiveGenerationSettings({ profile: { reasoningEffort: 'turbo' }, validation: { thinkingLevel: 'max' } });
      expect(getActiveGenerationSetting('profile', 'reasoningEffort')).toBe('low');
      expect(getActiveGenerationSetting('validation', 'thinkingLevel')).toBe(OMIT_SETTING);
    });

    it('reports the wire form to the panel', () => {
      const setting = (slotId: string, settingId: string) =>
        getActiveGenerationSettings().find(entry => entry.slotId === slotId)!.settings
          .find(entry => entry.id === settingId)!;
      setActiveModelOverrides({ contextPlanner: 'gpt-6.2-sol', profile: 'gpt-4o' });
      expect(setting('contextPlanner', 'reasoningEffort')).toMatchObject({ wireParameter: 'reasoning_effort' });
      expect(setting('profile', 'reasoningEffort')).toMatchObject({ droppedByModel: true });
      expect(setting('validation', 'thinkingLevel')).toMatchObject({ wireParameter: 'thinkingConfig.thinkingLevel' });
    });
  });

  describe('omission', () => {
    it('drops a parameter set to off rather than sending a default', () => {
      setActiveGenerationSettings({ contextPlanner: { temperature: OMIT_SETTING, maxOutputTokens: OMIT_SETTING } });
      expect(openAIGenerationParams('contextPlanner', 'gpt-4o')).toEqual({});
    });

    it('adds a parameter that ships omitted once a value is set', () => {
      setActiveGenerationSettings({ profile: { maxOutputTokens: '2048' } });
      expect(openAIGenerationParams('profile', 'gpt-4o')).toEqual({ temperature: 0.1, max_tokens: 2048 });
    });

    it('refuses to omit a parameter the provider requires', () => {
      // Anthropic rejects a request with no max_tokens, so there is no provider
      // default to fall back to and `off` must not be storable.
      const setting = generationSettingsForSlot('analysis').find(s => s.id === 'maxOutputTokens')!;
      expect(setting.omittable).toBe(false);
      expect(isValidGenerationSettingValue(setting, OMIT_SETTING)).toBe(false);

      setActiveGenerationSettings({ analysis: { maxOutputTokens: OMIT_SETTING } });
      expect(getActiveNumericGenerationSetting('analysis', 'maxOutputTokens')).toBe(16_000);
    });
  });

  describe('normalization', () => {
    it('drops unknown slots, unknown settings, non-strings and out-of-range values', () => {
      setActiveGenerationSettings({
        analysis: { effort: 'high', thinking: 'sideways', maxOutputTokens: 4096 },
        nonsense: { effort: 'low' },
        profile: { effort: 'high' },
        fallback: { temperature: '9' },
      });

      expect(getActiveGenerationSetting('analysis', 'effort')).toBe('high');
      // Invalid enum value, wrong type, and a setting the slot does not expose.
      expect(getActiveGenerationSetting('analysis', 'thinking')).toBe('adaptive');
      expect(getActiveNumericGenerationSetting('analysis', 'maxOutputTokens')).toBe(16_000);
      expect(getActiveNumericGenerationSetting('fallback', 'temperature')).toBe(0.2);
    });

    it('rejects a setting a slot does not expose', () => {
      // Claude's effort has no meaning for an OpenAI call, so it has no call
      // site to reach; OpenAI's own reasoning effort is a separate setting.
      expect(generationSettingsForSlot('profile').map(s => s.id)).toEqual([
        'temperature',
        'maxOutputTokens',
        'reasoningEffort',
      ]);
      expect(() => getActiveGenerationSetting('profile', 'effort')).toThrow();
      expect(() => getActiveGenerationSetting('analysis', 'reasoningEffort')).toThrow();
    });

    it('recognises exactly the shipped setting ids', () => {
      for (const id of ['thinking', 'effort', 'maxOutputTokens', 'temperature', 'reasoningEffort', 'thinkingLevel']) {
        expect(isGenerationSettingId(id)).toBe(true);
      }
      expect(isGenerationSettingId('top_p')).toBe(false);
    });

    it('accepts a decimal temperature but not a decimal token count', () => {
      const temperature = generationSettingsForSlot('fallback').find(s => s.id === 'temperature')!;
      const tokens = generationSettingsForSlot('fallback').find(s => s.id === 'maxOutputTokens')!;

      expect(isValidGenerationSettingValue(temperature, '0.35')).toBe(true);
      expect(isValidGenerationSettingValue(temperature, '2.1')).toBe(false);
      expect(isValidGenerationSettingValue(tokens, '4096.5')).toBe(false);
      expect(isValidGenerationSettingValue(tokens, '4096')).toBe(true);
    });
  });

  describe('cache freshness', () => {
    it('still loads settings after a save that carried only models', async () => {
      // A client from before generation settings existed, or one mid-rolling
      // deploy, PUTs models alone. That save must not mark the settings cache
      // current: on a cold instance it is empty, and suppressing the reload
      // would run every request on defaults while overrides sat in the row.
      findUnique.mockResolvedValue({
        models: {},
        generationSettings: { analysis: { effort: 'xhigh' } },
      });

      setActiveModelOverrides({ analysis: 'claude-opus-5' });
      await loadModelConfig();

      expect(findUnique).toHaveBeenCalled();
      expect(getActiveGenerationSetting('analysis', 'effort')).toBe('xhigh');
    });

    it('does not re-read the row when both halves are fresh', async () => {
      findUnique.mockResolvedValue({ models: {}, generationSettings: {} });
      await loadModelConfig(true);
      findUnique.mockClear();

      await loadModelConfig();

      expect(findUnique).not.toHaveBeenCalled();
    });
  });

  describe('getActiveGenerationSettings', () => {
    it('reports which settings an admin has actually overridden', () => {
      process.env.ASK_LINC_MAX_OUTPUT_TOKENS = '32000';
      setActiveGenerationSettings({ analysis: { effort: 'xhigh' } });

      const analysis = getActiveGenerationSettings().find(entry => entry.slotId === 'analysis')!;
      const byId = Object.fromEntries(analysis.settings.map(setting => [setting.id, setting]));

      expect(byId.effort).toMatchObject({ value: 'xhigh', isOverridden: true });
      // Env-configured but not admin-overridden: the panel must not show this as
      // a local edit, or clearing it looks like a no-op.
      expect(byId.maxOutputTokens).toMatchObject({
        value: '32000',
        defaultValue: '32000',
        isOverridden: false,
      });
    });
  });
});
