import { readdirSync } from 'node:fs';
import path from 'node:path';

/** A required or optional deliverable declared by a role card or node. */
export interface OutputSpec {
  name: string;
  glob: string;
  required: boolean;
}

export class ArtifactSpecError extends Error {}

export class ArtifactScanError extends Error {}

export const MAX_ARTIFACT_SCAN_FILES = 5000;
export const MAX_ARTIFACT_SCAN_DEPTH = 12;
/** Round history, platform metadata and harness config are not deliverables. */
const SKIPPED_DIRECTORIES = new Set(['.rounds', '.cowoker', '.pi']);

export function normalizeGlob(input: string): string {
  let glob = input.trim().replace(/\\/g, '/');
  while (glob.startsWith('./')) glob = glob.slice(2);
  if (!glob) throw new ArtifactSpecError('输出 glob 不能为空');
  if (glob.startsWith('/') || /^[A-Za-z]:/.test(glob)) {
    throw new ArtifactSpecError('输出 glob 必须是相对节点目录的路径');
  }
  if (glob.split('/').some((segment) => segment === '..')) {
    throw new ArtifactSpecError('输出 glob 不能包含 ..');
  }
  return glob;
}

/**
 * Validates a stored/API output declaration. `required` defaults to true so a
 * declaration without the flag still blocks completion.
 */
export function validateOutputSpecs(input: unknown): OutputSpec[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new ArtifactSpecError('输出声明必须是数组');

  return input.map((item, index) => {
    const where = `第 ${index + 1} 条输出声明`;
    if (!item || typeof item !== 'object') throw new ArtifactSpecError(`${where}非法`);
    const raw = item as Record<string, unknown>;
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name) throw new ArtifactSpecError(`${where}缺少名称`);
    if (typeof raw.glob !== 'string') throw new ArtifactSpecError(`${where}缺少 glob`);
    if (raw.required !== undefined && typeof raw.required !== 'boolean') {
      throw new ArtifactSpecError(`${where}的 required 必须是布尔值`);
    }
    return {
      name,
      glob: normalizeGlob(raw.glob),
      required: raw.required !== false,
    };
  });
}

/** Lenient parse for values read back from storage; invalid entries are dropped. */
export function parseOutputSpecs(input: unknown): OutputSpec[] {
  if (!Array.isArray(input)) return [];
  const specs: OutputSpec[] = [];
  for (const item of input) {
    try {
      specs.push(...validateOutputSpecs([item]));
    } catch {
      // A malformed historical entry must not break the run.
    }
  }
  return specs;
}

/**
 * Node override wins; otherwise the bound role card's declaration applies.
 * The spec names the node field `outputs`; `artifactSpecs` is accepted too.
 */
export function nodeArtifactSpecs(
  node: { artifactSpecs?: unknown; outputs?: unknown } | undefined | null,
): OutputSpec[] | undefined {
  if (!node) return undefined;
  if (node.artifactSpecs !== undefined) return parseOutputSpecs(node.artifactSpecs);
  if (Array.isArray(node.outputs) && node.outputs.some((item) => item && typeof item === 'object')) {
    return parseOutputSpecs(node.outputs);
  }
  return undefined;
}

export function resolveArtifactSpecs(
  nodeOverride: OutputSpec[] | undefined,
  roleCardSpecs: unknown,
): OutputSpec[] {
  return nodeOverride !== undefined ? nodeOverride : parseOutputSpecs(roleCardSpecs);
}

/**
 * `*` matches within one path segment, `**` crosses segments. Case-sensitive,
 * anchored to the full relative path; other characters match literally.
 */
export function globToRegExp(input: string): RegExp {
  const glob = normalizeGlob(input);
  let source = '^';
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    if (char === '*') {
      if (glob[index + 1] === '*') {
        index += 1;
        if (glob[index + 1] === '/') {
          index += 1;
          // `**/` also matches zero directories.
          source += '(?:.*/)?';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`${source}$`);
}

export function matchesGlob(glob: string, filePath: string): boolean {
  return globToRegExp(glob).test(filePath);
}

/**
 * Lists deliverable files under the node directory. Symlinks are skipped so a
 * link cannot satisfy an output spec; `.rounds/` and `.cowoker/` are history
 * and platform metadata, not deliverables.
 */
export function listArtifactFiles(root: string): string[] {
  const files: string[] = [];

  const walk = (directory: string, depth: number): void => {
    if (depth > MAX_ARTIFACT_SCAN_DEPTH) {
      throw new ArtifactScanError('节点目录层级过深，无法检查输出声明');
    }
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error: any) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        files.push(path.relative(root, full).split(path.sep).join('/'));
        if (files.length > MAX_ARTIFACT_SCAN_FILES) {
          throw new ArtifactScanError('节点目录文件过多，无法检查输出声明');
        }
      }
    }
  };

  walk(root, 0);
  return files;
}

/** Required specs with no matching file; empty means the node may complete. */
export function missingRequiredArtifacts(root: string, specs: OutputSpec[]): OutputSpec[] {
  const required = specs.filter((spec) => spec.required);
  if (!required.length) return [];
  const files = listArtifactFiles(root);
  return required.filter((spec) => {
    const pattern = globToRegExp(spec.glob);
    return !files.some((file) => pattern.test(file));
  });
}

export function describeOutputSpecs(specs: OutputSpec[]): string {
  return specs.map((spec) => `${spec.name}（${spec.glob}）`).join('、');
}
