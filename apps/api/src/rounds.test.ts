import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { OutputSpec } from './artifacts';
import {
  archiveReturnRound,
  cleanupDeclaredArtifacts,
  readNodeMemory,
  snapshotNodeRound,
} from './rounds';

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cowoker-rounds-'));
  roots.push(root);
  return root;
}

function write(root: string, relative: string, content = 'x'): void {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Snapshot directories are read-only on POSIX; make cleanup possible. */
function chmodTreeWritable(root: string): void {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      try {
        chmodSync(full, 0o755);
      } catch {}
      chmodTreeWritable(full);
    }
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    chmodTreeWritable(root);
    rmSync(root, { recursive: true, force: true });
  }
});

const outSpec: OutputSpec = { name: '结果', glob: 'out/*.md', required: true };
const optionalSpec: OutputSpec = { name: '可选日志', glob: '*.log', required: false };

describe('snapshotNodeRound', () => {
  it('archives the whole node directory and returns paths relative to the root', () => {
    const root = tempRoot();
    write(root, 'out/result.md', '# result\n');
    write(root, 'notes.txt', 'aux');
    write(root, '.cowoker/memory/memo.md', 'remember');
    write(root, '.pi/settings.json', '{}');
    write(root, '.rounds/1/old.md', 'previous');

    const artifacts = snapshotNodeRound(root, 2, 'run-1');

    const expectArtifacts = [
      { path: '.cowoker/memory/memo.md', size: 8, sha256: sha256('remember') },
      { path: '.pi/settings.json', size: 2, sha256: sha256('{}') },
      { path: '.rounds/1/old.md', size: 8, sha256: sha256('previous') },
      { path: 'notes.txt', size: 3, sha256: sha256('aux') },
      { path: 'out/result.md', size: 9, sha256: sha256('# result\n') },
    ];
    expect(artifacts).toEqual(expectArtifacts);

    const snapshot = path.join(root, '.rounds', '2');
    expect(readFileSync(path.join(snapshot, 'out/result.md'), 'utf8')).toBe('# result\n');
    expect(readFileSync(path.join(snapshot, '.rounds/1/old.md'), 'utf8')).toBe('previous');
    // The archive must not recursively contain itself.
    expect(existsSync(path.join(snapshot, '.rounds', '2'))).toBe(false);
  });

  it('makes the snapshot read-only on POSIX', () => {
    const root = tempRoot();
    write(root, 'result.md', 'x');

    snapshotNodeRound(root, 1, 'run-1');

    if (process.platform !== 'win32') {
      const file = statSync(path.join(root, '.rounds', '1', 'result.md'));
      const dir = statSync(path.join(root, '.rounds', '1'));
      expect(file.mode & 0o222).toBe(0);
      expect(dir.mode & 0o222).toBe(0);
    }
  });

  it('is idempotent: an existing snapshot is not rebuilt or nested into itself', () => {
    const root = tempRoot();
    write(root, 'a.md', 'one');
    const first = snapshotNodeRound(root, 1, 'run-1');
    write(root, 'a.md', 'changed after the snapshot');

    const second = snapshotNodeRound(root, 1, 'run-1');

    expect(second).toEqual(first);
    expect(readFileSync(path.join(root, '.rounds', '1', 'a.md'), 'utf8')).toBe('one');
    expect(existsSync(path.join(root, '.rounds', '1', '.rounds'))).toBe(false);
  });

  it('tolerates a missing node directory', () => {
    const root = path.join(tempRoot(), 'missing');
    expect(snapshotNodeRound(root, 1, 'run-1')).toEqual([]);
    expect(existsSync(path.join(root, '.rounds', '1'))).toBe(true);
  });

  it('never overwrites another run snapshot for the same round', () => {
    const root = tempRoot();
    write(root, 'a.md', 'run-one');
    const first = snapshotNodeRound(root, 1, 'run-1');
    write(root, 'a.md', 'run-two');

    const second = snapshotNodeRound(root, 1, 'run-2');

    expect(first).toEqual([{ path: 'a.md', size: 7, sha256: sha256('run-one') }]);
    expect(second).toEqual([{ path: 'a.md', size: 7, sha256: sha256('run-two') }]);
    expect(readFileSync(path.join(root, '.rounds', '1', 'a.md'), 'utf8')).toBe('run-one');
    expect(readFileSync(path.join(root, '.rounds', '1', 'run-2', 'a.md'), 'utf8')).toBe(
      'run-two',
    );
    // A retried snapshot for the same run reuses its run-scoped directory.
    expect(snapshotNodeRound(root, 1, 'run-2')).toEqual(second);
    expect(readFileSync(path.join(root, '.rounds', '1', 'run-2', 'a.md'), 'utf8')).toBe(
      'run-two',
    );
  });

  it('treats a legacy snapshot without an owner marker as another run’s archive', () => {
    const root = tempRoot();
    write(root, 'a.md', 'legacy');
    write(root, '.rounds/1/a.md', 'legacy-archive');

    const artifacts = snapshotNodeRound(root, 1, 'run-new');

    expect(artifacts).toEqual([{ path: 'a.md', size: 6, sha256: sha256('legacy') }]);
    expect(readFileSync(path.join(root, '.rounds', '1', 'a.md'), 'utf8')).toBe(
      'legacy-archive',
    );
    expect(readFileSync(path.join(root, '.rounds', '1', 'run-new', 'a.md'), 'utf8')).toBe(
      'legacy',
    );
  });
});

describe('cleanupDeclaredArtifacts', () => {
  it('deletes required and optional declared deliverables only', () => {
    const root = tempRoot();
    write(root, 'out/result.md', 'result');
    write(root, 'debug.log', 'log');
    write(root, 'notes.txt', 'aux');
    write(root, 'out/aux.json', '{}');

    const deleted = cleanupDeclaredArtifacts(root, [outSpec, optionalSpec]);

    expect(deleted.sort()).toEqual(['debug.log', 'out/result.md']);
    expect(existsSync(path.join(root, 'out/result.md'))).toBe(false);
    expect(existsSync(path.join(root, 'debug.log'))).toBe(false);
    expect(readFileSync(path.join(root, 'notes.txt'), 'utf8')).toBe('aux');
    expect(readFileSync(path.join(root, 'out/aux.json'), 'utf8')).toBe('{}');
  });

  it('keeps round history, platform metadata and harness config', () => {
    const root = tempRoot();
    write(root, '.rounds/1/result.md', 'old');
    write(root, '.cowoker/memory/memo.md', 'memo');
    write(root, '.pi/settings.json', '{}');
    write(root, 'result.md', 'current');

    cleanupDeclaredArtifacts(root, [{ name: '报告', glob: '**/*.md', required: false }]);

    expect(existsSync(path.join(root, 'result.md'))).toBe(false);
    expect(existsSync(path.join(root, '.rounds/1/result.md'))).toBe(true);
    expect(existsSync(path.join(root, '.cowoker/memory/memo.md'))).toBe(true);
    expect(existsSync(path.join(root, '.pi/settings.json'))).toBe(true);
  });

  it('deletes nothing when there are no declarations', () => {
    const root = tempRoot();
    write(root, 'result.md', 'current');
    expect(cleanupDeclaredArtifacts(root, [])).toEqual([]);
    expect(existsSync(path.join(root, 'result.md'))).toBe(true);
  });

  it('never follows a symlink out of the node directory', () => {
    const root = tempRoot();
    const outside = tempRoot();
    write(outside, 'secret.md', 'secret');
    try {
      symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'result.md'), 'file');
    } catch (error: any) {
      // Windows without Developer Mode cannot create file symlinks.
      if (error?.code === 'EPERM' || error?.code === 'EACCES') return;
      throw error;
    }

    const deleted = cleanupDeclaredArtifacts(root, [
      { name: '报告', glob: '*.md', required: true },
    ]);

    expect(deleted).toEqual([]);
    expect(readFileSync(path.join(outside, 'secret.md'), 'utf8')).toBe('secret');
  });
});

describe('readNodeMemory', () => {
  it('reads every file under .cowoker/memory and is empty when absent', () => {
    const root = tempRoot();
    write(root, '.cowoker/memory/style.md', 'short sentences');
    write(root, '.cowoker/memory/facts/run.txt', 'fact');

    const memory = readNodeMemory(root).sort((a, b) => a.path.localeCompare(b.path));
    expect(memory).toEqual([
      { path: 'facts/run.txt', size: 4, content: 'fact' },
      { path: 'style.md', size: 15, content: 'short sentences' },
    ]);
    expect(readNodeMemory(path.join(root, 'missing'))).toEqual([]);
  });
});

describe('archiveReturnRound', () => {
  it('snapshots and cleans every reset node, then builds the target package', () => {
    const target = tempRoot();
    const child = tempRoot();
    write(target, 'out/result.md', 'target-result');
    write(target, 'notes.txt', 'keep');
    write(target, '.cowoker/memory/memo.md', 'remember this');
    write(child, 'report.txt', 'child-report');
    write(child, 'aux.txt', 'child aux');

    const pkg = archiveReturnRound({
      runId: 'run-1',
      finishedRound: 2,
      from: 'R',
      to: 'A',
      reason: '结果不对',
      nodes: [
        { nodeId: 'A', dir: target, specs: [outSpec] },
        { nodeId: 'B', dir: child, specs: [{ name: '报告', glob: 'report.txt', required: true }] },
      ],
    });

    expect(pkg).toMatchObject({
      round: 3,
      finishedRound: 2,
      from: 'R',
      to: 'A',
      reason: '结果不对',
      targetArtifacts: [
        { path: 'notes.txt', size: 4, sha256: sha256('keep') },
        { path: 'out/result.md', size: 13, sha256: sha256('target-result') },
      ],
      memory: [{ path: 'memo.md', size: 13, content: 'remember this' }],
    });
    expect(Object.keys(pkg.nodes).sort()).toEqual(['A', 'B']);
    expect(pkg.nodes.A.artifacts.map((item) => item.path).sort()).toEqual([
      '.cowoker/memory/memo.md',
      'notes.txt',
      'out/result.md',
    ]);
    expect(existsSync(path.join(target, 'out/result.md'))).toBe(false);
    expect(existsSync(path.join(target, 'notes.txt'))).toBe(true);
    expect(existsSync(path.join(child, 'report.txt'))).toBe(false);
    expect(existsSync(path.join(child, 'aux.txt'))).toBe(true);
  });
});