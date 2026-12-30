/**
 * pi agent configuration built from a project credential (ADR-0011).
 *
 * `api_key` credentials are expanded into a `models.json` provider entry for
 * providers the platform knows how to reach. `auth_json` credentials are
 * written to `auth.json` unchanged, unless the JSON is a pi `models.json`
 * document (top-level `providers`), which is written to `models.json` so
 * operators can configure custom OpenAI-compatible endpoints.
 */

import type { ResolvedCredential } from './credentials';

export class HarnessConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HarnessConfigError';
  }
}

/** The project credential shape resolved by ProjectCredentialsService. */
export type ResolvedProjectCredential = ResolvedCredential;

export interface ModelReference {
  provider: string;
  modelId: string;
}

export interface PiAgentConfig {
  /** Contents for `auth.json` (auth_json credentials that are auth JSON). */
  auth?: unknown;
  /** Contents for `models.json` (built-in connectors or imported models JSON). */
  models?: Record<string, unknown>;
  settings: Record<string, unknown>;
}

interface ProviderConnector {
  name: string;
  baseUrl: string;
  api: string;
  contextWindow: number;
  maxTokens: number;
}

const PROVIDER_CONNECTORS: Record<string, ProviderConnector> = {
  deepseek: {
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    api: 'openai-completions',
    contextWindow: 128000,
    maxTokens: 8192,
  },
  openai: {
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    api: 'openai-completions',
    contextWindow: 128000,
    maxTokens: 8192,
  },
};

const MODEL_PATTERN = /^([a-z][a-z0-9_-]{0,63})\/([A-Za-z0-9._:-]{1,128})$/;

/** Role cards store models as `provider/model`, matching pi's configOptions. */
export function parseModelReference(input: string | null | undefined): ModelReference {
  const model = (input ?? '').trim();
  if (!model) {
    throw new HarnessConfigError('角色卡未配置模型，无法启动 harness 会话。');
  }
  const match = MODEL_PATTERN.exec(model);
  if (!match) {
    throw new HarnessConfigError(
      `模型引用非法：${model}。请使用 provider/model 格式，例如 deepseek/deepseek-flash。`,
    );
  }
  return { provider: match[1], modelId: match[2] };
}

export interface BuildPiAgentConfigInput {
  model: ModelReference;
  credential: ResolvedProjectCredential;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isModelsJson(
  value: unknown,
): value is Record<string, unknown> & { providers: Record<string, unknown> } {
  if (!isRecord(value) || !isRecord(value.providers)) return false;
  return Object.values(value.providers).some(
    (provider) =>
      isRecord(provider) &&
      (Array.isArray(provider.models) ||
        'baseUrl' in provider ||
        'apiKey' in provider ||
        'api' in provider),
  );
}

function validateModelsJson(
  models: Record<string, unknown> & { providers: Record<string, unknown> },
  model: ModelReference,
): void {
  const provider = models.providers[model.provider];
  if (!isRecord(provider)) {
    throw new HarnessConfigError(
      `models.json 中缺少与凭据 provider「${model.provider}」匹配的 providers 条目。`,
    );
  }
  if (
    Array.isArray(provider.models) &&
    !provider.models.some((entry) => isRecord(entry) && entry.id === model.modelId)
  ) {
    throw new HarnessConfigError(
      `models.json 中 provider「${model.provider}」的 models 不包含模型「${model.modelId}」。`,
    );
  }
}

export function buildPiAgentConfig({
  model,
  credential,
}: BuildPiAgentConfigInput): PiAgentConfig {
  if (credential.provider !== model.provider) {
    throw new HarnessConfigError(
      `凭据 provider「${credential.provider}」与模型「${model.provider}/${model.modelId}」不一致。`,
    );
  }

  const settings = {
    quietStartup: true,
    defaultProjectTrust: 'never',
  };

  if (credential.format === 'auth_json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(credential.secret);
    } catch {
      throw new HarnessConfigError('JSON 凭据不是合法 JSON，无法写入 pi 配置。');
    }
    if (isModelsJson(parsed)) {
      validateModelsJson(parsed, model);
      return { models: parsed, settings };
    }
    return { auth: parsed, settings };
  }

  const connector = PROVIDER_CONNECTORS[credential.provider];
  if (!connector) {
    throw new HarnessConfigError(
      `provider「${credential.provider}」没有内置接入配置。` +
        '请把凭据改为 auth_json 格式并粘贴完整的 pi models.json，' +
        '或使用已支持的 provider（deepseek、openai）。',
    );
  }

  return {
    settings,
    models: {
      $schema: 'https://pi.dev/schemas/models.schema.json',
      providers: {
        [credential.provider]: {
          name: connector.name,
          baseUrl: connector.baseUrl,
          api: connector.api,
          apiKey: credential.secret,
          authHeader: true,
          models: [
            {
              id: model.modelId,
              name: model.modelId,
              reasoning: false,
              input: ['text'],
              // M1 does not ship provider pricing: tokens are always recorded,
              // cost only when the adapter can price the model.
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: connector.contextWindow,
              maxTokens: connector.maxTokens,
            },
          ],
        },
      },
    },
  };
}
