import { PLUGIN_ID_PATTERN, type PluginOperation } from './plugins';

export class ToolNodeConfigError extends Error {}

const DEFAULT_POLL_INTERVAL_MS = 3000;
const MAX_POLL_INTERVAL_MS = 60_000;
const POLL_BACKOFF_FACTOR = 1.5;

/** Node-level binding to one plugin operation (v1 spec §4.2, §10.2). */
export interface ToolNodeConfig {
  pluginId: string;
  /** Pinned manifest version; omitted means the newest installed version. */
  pluginVersion?: string;
  operationId: string;
  /** Static operation input; passed to the executor as JSON. */
  inputs: Record<string, unknown>;
  /** Extra environment for subprocess executors. */
  env: Record<string, string>;
  /** Overrides the operation's executor timeout. */
  timeoutSeconds?: number;
  /** Plugin secret name → project credential provider; defaults to the name. */
  secrets: Record<string, string>;
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ToolNodeConfigError(`${label}必须是对象`);
  }
  return value as Record<string, unknown>;
}

function asStringRecord(value: unknown, label: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(asObject(value, label))) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new ToolNodeConfigError(`${label}.${key} 必须是非空字符串`);
    }
    result[key] = item;
  }
  return result;
}

function asName(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ToolNodeConfigError(`${label}必须是非空字符串`);
  }
  return value.trim();
}

/** Validates a `tool` graph node; a bad binding fails draft save and run start. */
export function parseToolNodeConfig(node: unknown): ToolNodeConfig {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    throw new ToolNodeConfigError('工具节点必须是对象');
  }
  const raw = node as Record<string, unknown>;

  const pluginId = asName(raw.pluginId, 'pluginId');
  if (!PLUGIN_ID_PATTERN.test(pluginId)) {
    throw new ToolNodeConfigError(`pluginId 非法：${pluginId}`);
  }
  const operationId = asName(raw.operationId, 'operationId');

  let pluginVersion: string | undefined;
  if (raw.pluginVersion !== undefined && raw.pluginVersion !== null) {
    pluginVersion = asName(raw.pluginVersion, 'pluginVersion');
  }

  const inputs = asObject(raw.inputs, 'inputs');
  const env = asStringRecord(raw.env, 'env');
  const secrets = asStringRecord(raw.secrets, 'secrets');

  let timeoutSeconds: number | undefined;
  if (raw.timeoutSeconds !== undefined && raw.timeoutSeconds !== null) {
    if (
      typeof raw.timeoutSeconds !== 'number' ||
      !Number.isFinite(raw.timeoutSeconds) ||
      raw.timeoutSeconds <= 0
    ) {
      throw new ToolNodeConfigError('timeoutSeconds 必须是正数');
    }
    timeoutSeconds = raw.timeoutSeconds;
  }

  return {
    pluginId,
    ...(pluginVersion === undefined ? {} : { pluginVersion }),
    operationId,
    inputs,
    env,
    ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }),
    secrets,
  };
}

/**
 * Shape validation for a draft graph: binding, inputs, env, timeout and
 * secrets are all checked, but a tool node reports what it needs instead of
 * failing. The run-start check decides whether the plugin is installed.
 */
export function validateToolNodeBinding(node: unknown): string[] {
  try {
    parseToolNodeConfig(node);
    return [];
  } catch (error) {
    if (error instanceof ToolNodeConfigError) return [error.message];
    throw error;
  }
}

/** The node timeout wins; otherwise the operation's declared timeout applies. */
export function withNodeTimeout(
  operation: PluginOperation,
  timeoutSeconds: number | undefined,
): PluginOperation {
  if (timeoutSeconds === undefined) return operation;
  return {
    ...operation,
    executor: { ...operation.executor, timeoutSeconds },
  };
}

/**
 * Poll cadence for an accepted external job: the declared interval, growing
 * 1.5x per still-running poll up to a minute so long jobs do not hammer the
 * runner.
 */
export function toolPollDelayMs(
  operation: PluginOperation,
  previousDelayMs?: number,
): number {
  const base = operation.executor.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  if (previousDelayMs === undefined) return base;
  return Math.min(MAX_POLL_INTERVAL_MS, Math.round(previousDelayMs * POLL_BACKOFF_FACTOR));
}
