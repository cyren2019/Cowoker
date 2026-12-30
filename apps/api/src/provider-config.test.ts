import { describe, expect, it } from 'vitest';
import {
  buildPiAgentConfig,
  HarnessConfigError,
  parseModelReference,
  type ResolvedProjectCredential,
} from './provider-config';

const credential = (
  overrides: Partial<ResolvedProjectCredential> = {},
): ResolvedProjectCredential => ({
  provider: 'deepseek',
  format: 'api_key',
  secret: 'sk-test-key',
  ...overrides,
});

describe('parseModelReference', () => {
  it('splits a provider-qualified model', () => {
    expect(parseModelReference('deepseek/deepseek-flash')).toEqual({
      provider: 'deepseek',
      modelId: 'deepseek-flash',
    });
  });

  it('rejects a model without a provider prefix', () => {
    expect(() => parseModelReference('deepseek-v4-flash')).toThrow(HarnessConfigError);
    expect(() => parseModelReference('deepseek-v4-flash')).toThrow(/provider\/model/);
  });

  it('rejects an empty or malformed reference', () => {
    expect(() => parseModelReference('')).toThrow(/模型/);
    expect(() => parseModelReference('DeepSeek/Model')).toThrow(/模型引用非法/);
    expect(() => parseModelReference('deepseek/')).toThrow(/模型引用非法/);
  });
});

describe('buildPiAgentConfig', () => {
  it('turns an api key into a pi models.json provider entry', () => {
    const config = buildPiAgentConfig({
      model: parseModelReference('deepseek/deepseek-flash'),
      credential: credential(),
    });

    expect(config.auth).toBeUndefined();
    expect(config.settings).toEqual({
      quietStartup: true,
      defaultProjectTrust: 'never',
    });
    expect(config.models).toMatchObject({
      providers: {
        deepseek: {
          baseUrl: 'https://api.deepseek.com/v1',
          api: 'openai-completions',
          apiKey: 'sk-test-key',
          authHeader: true,
          models: [
            expect.objectContaining({
              id: 'deepseek-flash',
              contextWindow: 128000,
              maxTokens: 8192,
            }),
          ],
        },
      },
    });
  });

  it('passes auth.json credentials through without inventing a provider config', () => {
    const config = buildPiAgentConfig({
      model: parseModelReference('custom/custom-model'),
      credential: credential({
        provider: 'custom',
        format: 'auth_json',
        secret: '{"custom":{"type":"api_key","key":"abc"}}',
      }),
    });

    expect(config.auth).toEqual({ custom: { type: 'api_key', key: 'abc' } });
    expect(config.models).toBeUndefined();
    expect(config.settings.defaultProjectTrust).toBe('never');
  });

  it('uses an auth_json credential as models.json when it defines pi providers', () => {
    const models = {
      $schema: 'https://pi.dev/schemas/models.schema.json',
      providers: {
        tokenplus: {
          baseUrl: 'https://gateway.example.test/v1',
          api: 'openai-completions',
          apiKey: 'sk-test-key',
          authHeader: true,
          models: [{ id: 'hy4.1-flash', name: 'hy4.1-flash' }],
        },
      },
    };
    const config = buildPiAgentConfig({
      model: parseModelReference('tokenplus/hy4.1-flash'),
      credential: credential({
        provider: 'tokenplus',
        format: 'auth_json',
        secret: JSON.stringify(models),
      }),
    });

    expect(config.auth).toBeUndefined();
    expect(config.models).toEqual(models);
    expect(config.settings.defaultProjectTrust).toBe('never');
  });

  it('rejects a models.json credential missing the selected provider or model', () => {
    const baseUrl = 'https://gateway.example.test/v1';
    expect(() =>
      buildPiAgentConfig({
        model: parseModelReference('tokenplus/hy4.1-flash'),
        credential: credential({
          provider: 'tokenplus',
          format: 'auth_json',
          secret: JSON.stringify({
            providers: { other: { baseUrl, models: [{ id: 'hy4.1-flash' }] } },
          }),
        }),
      }),
    ).toThrow(/tokenplus/);
    expect(() =>
      buildPiAgentConfig({
        model: parseModelReference('tokenplus/hy4.1-flash'),
        credential: credential({
          provider: 'tokenplus',
          format: 'auth_json',
          secret: JSON.stringify({
            providers: { tokenplus: { baseUrl, models: [{ id: 'other-model' }] } },
          }),
        }),
      }),
    ).toThrow(/hy4\.1-flash/);
  });

  it('rejects an api key for a provider without a built-in connector', () => {
    expect(() =>
      buildPiAgentConfig({
        model: parseModelReference('acme/acme-1'),
        credential: credential({ provider: 'acme' }),
      }),
    ).toThrow(/acme/);
    expect(() =>
      buildPiAgentConfig({
        model: parseModelReference('acme/acme-1'),
        credential: credential({ provider: 'acme' }),
      }),
    ).toThrow(/auth_json/);
  });
});
