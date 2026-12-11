import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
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

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MANIFEST_EXTENSIONS = new Set(['.yaml', '.yml', '.json']);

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
  if (!ID_PATTERN.test(id)) fail(`${where} 的 id 非法：${id}`);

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
  if (!ID_PATTERN.test(id)) fail(`id 非法：${id}`);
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
