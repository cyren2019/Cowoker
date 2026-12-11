import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';
import { globToRegExp, type OutputSpec } from './artifacts';
import { makeReadOnly, makeWritable } from './fs-permissions';

/** One archived file inside `.rounds/{round}/`; `path` is node-dir relative. */
export interface RoundArtifact {
  path: string;
  size: number;
  sha256: string;
}

/** Snapshot of one node directory at the end of a round. */
export interface RoundNodeManifest {
  artifacts: RoundArtifact[];
}

/** Files under `.cowoker/memory`; the memory model itself lands in M4. */
export interface RoundMemory {
  path: string;
  size: number;
  content: string;
}

/** Everything a returned round needs to seed the next round. */
export interface ReturnPackage {
  round: number;
  finishedRound: number;
  from: string;
  to: string;
  reason: string;
  nodes: Record<string, RoundNodeManifest>;
  /** Previous-round deliverables of the return target. */
  targetArtifacts: RoundArtifact[];
  /** Target node memory at the moment of the return. */
  memory: RoundMemory[];
}

export interface ReturnNodeInput {
  nodeId: string;
  dir: string;
  specs: OutputSpec[];
}

const MAX_MEMORY_FILE_CHARS = 16_384;
const HISTORY_DIR = '.rounds';
const PLATFORM_DIRS = new Set(['.rounds', '.cowoker', '.pi']);
/** Reserved hidden file recording which run owns a `.rounds/{round}` snapshot. */
const SNAPSHOT_OWNER_FILE = '.snapshot-run';

function sha256Of(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function relativePath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/');
}

function isInside(root: string, candidate: string): boolean {
  return candidate !== root && candidate.startsWith(root + path.sep);
}

function hasSymlinkAncestor(root: string, file: string): boolean {
  let current = root;
  for (const segment of path.relative(root, file).split(path.sep)) {
    current = path.join(current, segment);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function isAncestorPath(ancestor: string, descendant: string): boolean {
  const relative = path.relative(path.resolve(ancestor), path.resolve(descendant));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function copyTree(source: string, destination: string, excluded: string): void {
  let entries;
  try {
    entries = readdirSync(source, { withFileTypes: true });
  } catch (error: any) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const from = path.join(source, entry.name);
    if (path.resolve(from) === excluded) continue;
    // The owner marker is platform metadata, not a deliverable snapshot.
    if (entry.name === SNAPSHOT_OWNER_FILE) continue;
    const to = path.join(destination, entry.name);
    try {
      if (entry.isSymbolicLink()) {
        // Copy the link itself, never its target: an archive cannot expand
        // outside the node directory.
        symlinkSync(readlinkSync(from), to);
      } else if (entry.isDirectory()) {
        mkdirSync(to, { recursive: true });
        copyTree(from, to, excluded);
        // The just-created snapshot dir lives under `.rounds/`; do not leave
        // an empty `.rounds` shell when it held nothing but the archive.
        if (isAncestorPath(from, excluded) && readdirSync(to).length === 0) {
          try {
            rmdirSync(to);
          } catch {}
        }
      } else if (entry.isFile()) {
        copyFileSync(from, to);
      }
    } catch (error: any) {
      // A link the platform refuses to recreate must not abort the snapshot.
      if (entry.isSymbolicLink()) continue;
      throw error;
    }
  }
}

/** Manifest of the archived files; the run-owner marker is not a deliverable. */
function manifestOf(root: string): RoundArtifact[] {
  const artifacts: RoundArtifact[] = [];
  const walk = (directory: string): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.name === SNAPSHOT_OWNER_FILE) continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        artifacts.push({
          path: relativePath(root, full),
          size: statSync(full).size,
          sha256: sha256Of(full),
        });
      }
    }
  };
  walk(root);
  artifacts.sort((a, b) => a.path.localeCompare(b.path));
  return artifacts;
}

/**
 * Archives a node directory under `.rounds/{round}/` and returns the manifest
 * of the archived files. A snapshot is run-scoped: `.rounds/{round}` is used
 * for the first snapshot of that round, but a later run that reaches the same
 * round number is nested under `.rounds/{round}/{runId}` so it can never
 * overwrite another run's history. The destination itself is excluded, so a
 * re-run cannot nest the archive inside itself; the same run's retried return
 * reuses its snapshot so the operation stays idempotent.
 */
export function snapshotNodeRound(
  nodeDir: string,
  round: number,
  runId: string,
): RoundArtifact[] {
  const base = path.join(nodeDir, HISTORY_DIR, String(round));
  let snapshotDir = base;
  if (existsSync(base)) {
    if (snapshotOwner(base) === runId) return manifestOf(base);
    const scoped = path.join(base, runId);
    if (existsSync(scoped)) return manifestOf(scoped);
    // `.rounds/{round}` belongs to another run (or predates run-scoped
    // snapshots): keep it intact and nest this run's snapshot beside it.
    makeWritable(base);
    snapshotDir = scoped;
  }

  const sourceExists = existsSync(nodeDir);
  mkdirSync(snapshotDir, { recursive: true });
  // A run-scoped snapshot nests inside `.rounds/{round}`; exclude that whole
  // round directory so the other run's archive is not copied into this one.
  const excluded = snapshotDir === base ? path.resolve(snapshotDir) : path.resolve(base);
  if (sourceExists) copyTree(nodeDir, snapshotDir, excluded);
  try {
    writeFileSync(path.join(snapshotDir, SNAPSHOT_OWNER_FILE), runId, 'utf8');
  } catch {
    // The owner marker only affects idempotency; losing it still never
    // overwrites an existing archive, because the next attempt nests.
  }
  makeReadOnly(snapshotDir);
  if (snapshotDir !== base) makeReadOnly(base);
  return manifestOf(snapshotDir);
}

function snapshotOwner(snapshotDir: string): string | null {
  try {
    return readFileSync(path.join(snapshotDir, SNAPSHOT_OWNER_FILE), 'utf8').trim();
  } catch {
    return null;
  }
}

/**
 * Deletes files matching any declared output spec (required or optional) from
 * the node workspace tree. Auxiliary files, round history and platform
 * metadata stay; symlinks are never followed, so nothing outside the node
 * directory can be removed.
 */
export function cleanupDeclaredArtifacts(nodeDir: string, specs: OutputSpec[]): string[] {
  const patterns = specs.map((spec) => globToRegExp(spec.glob));
  if (!patterns.length) return [];
  const root = path.resolve(nodeDir);
  const deleted: string[] = [];

  const walk = (directory: string): void => {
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
        if (PLATFORM_DIRS.has(entry.name)) continue;
        walk(full);
      } else if (entry.isFile()) {
        const relative = relativePath(root, full);
        if (!patterns.some((pattern) => pattern.test(relative))) continue;
        const resolved = path.resolve(full);
        // Defense in depth: a manifest path can never escape the node dir.
        if (!isInside(root, resolved) || hasSymlinkAncestor(root, resolved)) continue;
        try {
          unlinkSync(resolved);
          deleted.push(relative);
        } catch (error: any) {
          if (error?.code !== 'ENOENT') throw error;
        }
      }
    }
  };

  walk(root);
  deleted.sort();
  return deleted;
}

/** Node memory files, or an empty list when the M4 memory dir does not exist. */
export function readNodeMemory(nodeDir: string): RoundMemory[] {
  const memoryRoot = path.join(nodeDir, '.cowoker', 'memory');
  const memory: RoundMemory[] = [];

  const walk = (directory: string): void => {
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
        walk(full);
      } else if (entry.isFile()) {
        let content = '';
        try {
          content = readFileSync(full, 'utf8').slice(0, MAX_MEMORY_FILE_CHARS);
        } catch {
          content = '';
        }
        memory.push({
          path: relativePath(memoryRoot, full),
          size: statSync(full).size,
          content,
        });
      }
    }
  };

  walk(memoryRoot);
  memory.sort((a, b) => a.path.localeCompare(b.path));
  return memory;
}

function isPlatformPath(relative: string): boolean {
  return PLATFORM_DIRS.has(relative.split('/')[0]);
}

/**
 * The file work a return does before the engine increments the round: archive
 * and clean every reset node, then compose the target's return package.
 */
export function archiveReturnRound({
  runId,
  nodes,
  finishedRound,
  from,
  to,
  reason,
}: {
  runId: string;
  nodes: ReturnNodeInput[];
  finishedRound: number;
  from: string;
  to: string;
  reason: string;
}): ReturnPackage {
  const manifests: Record<string, RoundNodeManifest> = {};
  for (const node of nodes) {
    const artifacts = snapshotNodeRound(node.dir, finishedRound, runId);
    cleanupDeclaredArtifacts(node.dir, node.specs);
    manifests[node.nodeId] = { artifacts };
  }

  const target = nodes.find((node) => node.nodeId === to);
  return {
    round: finishedRound + 1,
    finishedRound,
    from,
    to,
    reason,
    nodes: manifests,
    targetArtifacts: (manifests[to]?.artifacts ?? []).filter(
      (artifact) => !isPlatformPath(artifact.path),
    ),
    memory: target ? readNodeMemory(target.dir) : [],
  };
}

export interface RunRoundRow {
  run_id: string;
  round: number | string;
  finished_round: number | string;
  from_node: string;
  to_node: string;
  reason: string;
  package: ReturnPackage | string;
  created_at?: string;
}

/** Persist (or refresh) the return package for run+round; keyed and idempotent. */
export async function persistReturnPackage(
  pool: Pool,
  runId: string,
  pkg: ReturnPackage,
): Promise<void> {
  await pool.query(
    `insert into run_rounds
       (run_id, round, finished_round, from_node, to_node, reason, package)
     values ($1,$2,$3,$4,$5,$6,$7)
     on conflict (run_id, round) do update
       set finished_round = excluded.finished_round,
           from_node = excluded.from_node,
           to_node = excluded.to_node,
           reason = excluded.reason,
           package = excluded.package`,
    [
      runId,
      pkg.round,
      pkg.finishedRound,
      pkg.from,
      pkg.to,
      pkg.reason,
      JSON.stringify(pkg),
    ],
  );
}

/** Removes a package written for a round that never started. */
export async function removeReturnPackage(
  pool: Pool,
  runId: string,
  round: number,
): Promise<void> {
  await pool.query('delete from run_rounds where run_id = $1 and round = $2', [runId, round]);
}

function parsePackage(value: ReturnPackage | string): ReturnPackage {
  return typeof value === 'string' ? (JSON.parse(value) as ReturnPackage) : value;
}

export async function loadReturnPackage(
  pool: Pool,
  runId: string,
  round: number,
): Promise<ReturnPackage | null> {
  const { rows } = await pool.query(
    'select package from run_rounds where run_id = $1 and round = $2',
    [runId, round],
  );
  const row = rows[0] as { package?: ReturnPackage | string } | undefined;
  return row?.package ? parsePackage(row.package) : null;
}

export async function loadRunRoundRows(pool: Pool, runId: string): Promise<RunRoundRow[]> {
  const { rows } = await pool.query(
    `select run_id, round, finished_round, from_node, to_node, reason, package, created_at
       from run_rounds
      where run_id = $1
      order by round`,
    [runId],
  );
  return rows as RunRoundRow[];
}