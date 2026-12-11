import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import Ajv, { type ErrorObject } from 'ajv';
import { parse as parseYaml } from 'yaml';

export class PluginManifestError extends Error {}

export type ExecutorType = 'subprocess' | 'http';

/** One declared deliverable; `path` may be a glob or a directory ending in `/`. */
export interface PluginArtifact {
  name: string;
  path: string;
  required: boolean;
}

export interface PluginExecutor {
  type: ExecutorType;
  /** subprocess only. */
  command?: string;
  args?: string[];
  /** http only. */
  endpoint?: string;
  /** http only; values may reference declared secrets as `${NAME}`. */
  headers?: Record<string, string>;
  timeoutSeconds?: number;
  pollIntervalMs?: number;
}

export interface PluginOperation {
  id: string;
  name?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  executor: PluginExecutor;
  artifacts: PluginArtifact[];
  secrets: string[];
}

export interface PluginPermissions {
  network: string[];
  filesystem: string[];
}

export interface PluginManifest {
  id: string;
  name?: string;
  version: string;
  operations: PluginOperation[];
  permissions: PluginPermissions;
}

export interface ResolvedOperation {
  manifest: PluginManifest;
  operation: PluginOperation;
}

/** Plugin and operation ids share one shape. */
export const PLUGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MANIFEST_EXTENSIONS = new Set(['.yaml', '.yml', '.json']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** A JSON Schema is an object or a boolean (§10.2). */
function isSchema(value: unknown): value is boolean | Record<string, unknown> {
  return typeof value === 'boolean' || isRecord(value);
}

function jsonTypeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function childPath(path: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
    ? `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`;
}

/** Walks a JSON-Schema instance path like `/a/0/b` back to a value. */
function valueAtPath(value: unknown, instancePath: string): unknown {
  if (!instancePath) return value;
  return instancePath
    .split('/')
    .slice(1)
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'))
    .reduce<unknown>((current, segment) => {
      if (Array.isArray(current)) return current[Number(segment)];
      if (isRecord(current)) return current[segment];
      return undefined;
    }, value);
}

function describePath(instancePath: string): string {
  if (!instancePath) return '$';
  return instancePath
    .split('/')
    .slice(1)
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'))
    .reduce((path, segment) => childPath(path, segment), '$');
}

function describeAllowed(values: unknown[]): string {
  return values
    .map((item) => (typeof item === 'string' ? item : JSON.stringify(item) ?? String(item)))
    .join('、');
}

/** Ajv errors in the operator-facing language the rest of the API uses. */
function describeSchemaError(error: ErrorObject, value: unknown): string {
  const path = describePath(error.instancePath);
  const params = (error.params ?? {}) as Record<string, unknown>;
  switch (error.keyword) {
    case 'required':
      return `${childPath(path, String(params.missingProperty))} 缺少必填字段`;
    case 'type':
      return `${path} 应为 ${String(params.type)}，实际是 ${jsonTypeName(valueAtPath(value, error.instancePath))}`;
    case 'enum':
      return `${path} 不在允许值中：${describeAllowed(
        Array.isArray(params.allowedValues) ? params.allowedValues : [],
      )}`;
    case 'const':
      return `${path} 必须等于 ${describeAllowed([params.allowedValue])}`;
    case 'additionalProperties':
      return `${childPath(path, String(params.additionalProperty))} 不是允许的字段`;
    case 'minimum':
      return `${path} 小于最小值 ${String(params.limit)}`;
    case 'maximum':
      return `${path} 大于最大值 ${String(params.limit)}`;
    case 'exclusiveMinimum':
      return `${path} 必须大于 ${String(params.limit)}`;
    case 'exclusiveMaximum':
      return `${path} 必须小于 ${String(params.limit)}`;
    case 'multipleOf':
      return `${path} 必须是 ${String(params.multipleOf)} 的倍数`;
    case 'minLength':
      return `${path} 长度小于 ${String(params.limit)}`;
    case 'maxLength':
      return `${path} 长度大于 ${String(params.limit)}`;
    case 'minItems':
      return `${path} 元素过少（至少 ${String(params.limit)}）`;
    case 'maxItems':
      return `${path} 元素过多（最多 ${String(params.limit)}）`;
    case 'pattern':
      return `${path} 不匹配模式 ${String(params.pattern)}`;
    case 'anyOf':
    case 'oneOf':
      return `${path} 不满足 ${error.keyword} 的任一分支`;
    case 'not':
      return `${path} 命中了禁止的 schema`;
    default:
      return `${path} 不符合 ${error.keyword}`;
  }
}

const schemaValidator = new Ajv({ allErrors: true, strict: false });
const schemaDefinitionValidator = new Ajv({ strict: false, addUsedSchema: false });
const compiledSchemas = new WeakMap<object, ReturnType<typeof schemaValidator.compile>>();

/**
 * JSON Schema validation for plugin `inputSchema` / `outputSchema` (v1 spec
 * §4.6). ajv implements the full keyword set (including integer-as-number and
 * anyOf/oneOf/not); messages are rewritten into readable Chinese.
 */
export function validateJsonSchema(value: unknown, schema: unknown): string[] {
  if (schema === undefined || schema === null || schema === true) return [];
  if (schema === false) return ['$ 不允许任何值'];
  if (!isRecord(schema)) return [];

  let validate = compiledSchemas.get(schema);
  try {
    if (!validate) {
      validate = schemaValidator.compile(schema);
      compiledSchemas.set(schema, validate);
    }
  } catch (error) {
    return [`inputSchema 非法：${error instanceof Error ? error.message : String(error)}`];
  }

  if (validate(value)) return [];
  return (validate.errors ?? []).map((error) => describeSchemaError(error, value));
}

/** Input problems for one operation; an empty list means the input is valid. */
export function validateOperationInput(
  operation: PluginOperation,
  input: unknown,
): string[] {
  return validateJsonSchema(input, operation.inputSchema);
}

/**
 * Compile-check a JSON Schema definition without validating an instance.
 * Returns readable problems for malformed schemas; an empty list is valid.
 */
export function validateJsonSchemaDefinition(schema: unknown): string[] {
  if (schema === undefined || schema === null) return ['schema 不能为空'];
  if (!isSchema(schema)) return ['schema 必须是对象或布尔值'];
  if (typeof schema === 'boolean') return [];
  try {
    // A separate instance keeps saved schemas from registering an $id that
    // would collide with a later save or with plugin instance validation.
    schemaDefinitionValidator.compile(schema);
    return [];
  } catch (error) {
    return [`schema 非法：${error instanceof Error ? error.message : String(error)}`];
  }
}


function fail(message: string): never {
  throw new PluginManifestError(message);
}

function assertString(value: unknown, where: string): string {
  if (typeof value !== 'string' || !value.trim()) fail(`${where}必须是非空字符串`);
  return value.trim();
}

function parseArtifactPath(input: unknown, where: string): string {
  const raw = assertString(input, where).replace(/\\/g, '/');
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) fail(`${where}必须是相对节点目录的路径`);
  if (raw.split('/').some((segment) => segment === '..')) fail(`${where}不能包含 ..`);
  const normalized = raw.replace(/^\.\//, '');
  // A directory declaration covers everything below it.
  return normalized.endsWith('/') ? `${normalized}**` : normalized;
}

function parseExecutor(input: unknown, where: string): PluginExecutor {
  if (!input || typeof input !== 'object') fail(`${where}非法`);
  const raw = input as Record<string, unknown>;
  const type = raw.type;
  if (type !== 'subprocess' && type !== 'http') {
    fail(`${where}类型无效：${String(type)}（只支持 subprocess 或 http）`);
  }

  const executor: PluginExecutor = { type };
  if (type === 'subprocess') {
    executor.command = assertString(raw.command, `${where} 的 command`);
    if (raw.args !== undefined) {
      if (!Array.isArray(raw.args) || raw.args.some((arg) => typeof arg !== 'string')) {
        fail(`${where} 的 args 必须是字符串数组`);
      }
      executor.args = [...(raw.args as string[])];
    }
  } else {
    const endpoint = assertString(raw.endpoint, `${where} 的 endpoint`);
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      fail(`${where} 的 endpoint 不是合法 URL`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      fail(`${where} 的 endpoint 只支持 http/https`);
    }
    executor.endpoint = endpoint;
    if (raw.headers !== undefined) {
      if (!raw.headers || typeof raw.headers !== 'object' || Array.isArray(raw.headers)) {
        fail(`${where} 的 headers 必须是对象`);
      }
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(raw.headers as Record<string, unknown>)) {
        headers[key] = assertString(value, `${where} 的 header ${key}`);
      }
      executor.headers = headers;
    }
  }

  if (raw.timeoutSeconds !== undefined) {
    if (typeof raw.timeoutSeconds !== 'number' || !Number.isFinite(raw.timeoutSeconds)
      || raw.timeoutSeconds <= 0) {
      fail(`${where} 的 timeoutSeconds 必须是正数`);
    }
    executor.timeoutSeconds = raw.timeoutSeconds;
  }
  if (raw.pollIntervalMs !== undefined) {
    if (typeof raw.pollIntervalMs !== 'number' || !Number.isFinite(raw.pollIntervalMs)
      || raw.pollIntervalMs <= 0) {
      fail(`${where} 的 pollIntervalMs 必须是正数`);
    }
    executor.pollIntervalMs = raw.pollIntervalMs;
  }
  return executor;
}

function parseOperation(input: unknown, index: number): PluginOperation {
  const where = `第 ${index + 1} 个 operation`;
  if (!input || typeof input !== 'object') fail(`${where}非法`);
  const raw = input as Record<string, unknown>;
  const id = assertString(raw.id, `${where} 的 id`);
  if (!PLUGIN_ID_PATTERN.test(id)) fail(`${where} 的 id 非法：${id}`);

  const artifacts: PluginArtifact[] = [];
  if (raw.artifacts !== undefined) {
    if (!Array.isArray(raw.artifacts)) fail(`${where} 的 artifacts 必须是数组`);
    raw.artifacts.forEach((item, artifactIndex) => {
      const artifactWhere = `${where} 的第 ${artifactIndex + 1} 个产物`;
      if (!item || typeof item !== 'object') fail(`${artifactWhere}非法`);
      const artifact = item as Record<string, unknown>;
      if (artifact.required !== undefined && typeof artifact.required !== 'boolean') {
        fail(`${artifactWhere}的 required 必须是布尔值`);
      }
      artifacts.push({
        name: assertString(artifact.name, `${artifactWhere}的 name`),
        path: parseArtifactPath(artifact.path, `${artifactWhere}的 path`),
        required: artifact.required !== false,
      });
    });
  }

  const secrets: string[] = [];
  if (raw.secrets !== undefined) {
    if (!Array.isArray(raw.secrets)) fail(`${where} 的 secrets 必须是数组`);
    for (const secret of raw.secrets) {
      const name = assertString(secret, `${where} 的 secret`);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(`${where} 的 secret 名非法：${name}`);
      secrets.push(name);
    }
  }

  return {
    id,
    name: raw.name === undefined ? undefined : assertString(raw.name, `${where} 的 name`),
    inputSchema: raw.inputSchema,
    outputSchema: raw.outputSchema,
    executor: parseExecutor(raw.executor, `${where} 的 executor`),
    artifacts,
    secrets,
  };
}

function parsePermissions(input: unknown): PluginPermissions {
  const permissions: PluginPermissions = { network: [], filesystem: [] };
  if (input === undefined) return permissions;
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('permissions 必须是对象');
  const raw = input as Record<string, unknown>;
  for (const key of ['network', 'filesystem'] as const) {
    if (raw[key] === undefined) continue;
    if (!Array.isArray(raw[key]) || (raw[key] as unknown[]).some((item) => typeof item !== 'string')) {
      fail(`permissions.${key} 必须是字符串数组`);
    }
    permissions[key] = [...(raw[key] as string[])];
  }
  return permissions;
}

function parseManifest(input: unknown, file: string): PluginManifest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail(`${file}: manifest 必须是对象`);
  }
  const raw = input as Record<string, unknown>;
  const id = assertString(raw.id, 'id');
  if (!PLUGIN_ID_PATTERN.test(id)) fail(`id 非法：${id}`);
  const version = assertString(raw.version, 'version');

  if (!Array.isArray(raw.operations) || raw.operations.length === 0) {
    fail('operations 必须是非空数组');
  }
  const operations = raw.operations.map(parseOperation);
  const operationIds = new Set<string>();
  for (const operation of operations) {
    if (operationIds.has(operation.id)) fail(`operation id 重复：${operation.id}`);
    operationIds.add(operation.id);
  }

  return {
    id,
    name: raw.name === undefined ? undefined : assertString(raw.name, 'name'),
    version,
    operations,
    permissions: parsePermissions(raw.permissions),
  };
}

/** Numeric-segment comparison; `1.10.0` sorts above `1.9.0`. */
function compareVersions(a: string, b: string): number {
  const left = a.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const right = b.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b);
}

export class PluginRegistry {
  private constructor(private readonly manifests: PluginManifest[]) {}

  /** Loads every manifest directly under `dir`; a missing directory is empty. */
  static load(dir: string): PluginRegistry {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error: any) {
      if (error?.code === 'ENOENT') return new PluginRegistry([]);
      throw error;
    }

    const manifests: PluginManifest[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const extension = path.extname(entry.name).toLowerCase();
      if (!MANIFEST_EXTENSIONS.has(extension)) continue;

      let raw: unknown;
      try {
        raw = parseYaml(readFileSync(path.join(dir, entry.name), 'utf8'));
      } catch (error: any) {
        throw new PluginManifestError(`${entry.name}: ${error?.message ?? '无法解析'}`);
      }
      const manifest = (() => {
        try {
          return parseManifest(raw, entry.name);
        } catch (error: any) {
          throw new PluginManifestError(`${entry.name}: ${error?.message ?? 'manifest 非法'}`);
        }
      })();
      const key = `${manifest.id}@${manifest.version}`;
      if (seen.has(key)) fail(`插件重复：${key}`);
      seen.add(key);
      manifests.push(manifest);
    }
    return new PluginRegistry(manifests);
  }

  list(): PluginManifest[] {
    return [...this.manifests];
  }

  get(id: string, version?: string): PluginManifest {
    const candidates = this.manifests.filter((manifest) => manifest.id === id);
    if (candidates.length === 0) fail(`未找到插件：${id}`);
    if (version) {
      const exact = candidates.find((manifest) => manifest.version === version);
      if (!exact) fail(`插件 ${id} 没有版本 ${version}`);
      return exact;
    }
    return [...candidates].sort((a, b) => compareVersions(a.version, b.version))[candidates.length - 1];
  }

  operation(id: string, operationId: string, version?: string): ResolvedOperation {
    const manifest = this.get(id, version);
    const operation = manifest.operations.find((item) => item.id === operationId);
    if (!operation) fail(`插件 ${manifest.id}@${manifest.version} 没有 operation：${operationId}`);
    return { manifest, operation };
  }
}
