import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Account } from './auth';
import {
  diffSharedFingerprints,
  scanSharedDirectory,
  SharedDirectoryService,
  SharedScanDepthError,
  SharedScanLimitError,
  type SharedFingerprint,
} from './shared';

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cowoker-shared-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function write(root: string, relative: string, content: string): string {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf8');
  return file;
}

describe('scanSharedDirectory', () => {
  it('fingerprints files by content with slash-separated paths', () => {
    const root = tempRoot();
    write(root, 'docs/plan.md', 'v1');
    write(root, 'notes.txt', 'hello');

    const files = scanSharedDirectory(root);

    expect(Object.keys(files).sort()).toEqual(['docs/plan.md', 'notes.txt']);
    expect(files['docs/plan.md']).toMatch(/^[a-f0-9]{64}$/);
    expect(files['notes.txt']).toMatch(/^[a-f0-9]{64}$/);
  });

  it('ignores .cowoker metadata at any depth', () => {
    const root = tempRoot();
    write(root, 'plan.md', 'v1');
    write(root, '.cowoker/memory/entry.json', '{}');
    write(root, 'docs/.cowoker/state.json', '{}');

    const files = scanSharedDirectory(root);

    expect(Object.keys(files)).toEqual(['plan.md']);
  });

  it('detects content changes even when the timestamp does not move', () => {
    const root = tempRoot();
    const file = write(root, 'plan.md', 'v1');
    const first = scanSharedDirectory(root)['plan.md'];

    const fixed = new Date('2026-12-10T00:00:00.000Z');
    utimesSync(file, fixed, fixed);
    writeFileSync(file, 'v2');
    utimesSync(file, fixed, fixed);
    const second = scanSharedDirectory(root)['plan.md'];

    expect(second).not.toBe(first);
  });

  it('returns an empty manifest for a missing directory', () => {
    expect(scanSharedDirectory(path.join(tempRoot(), 'missing'))).toEqual({});
  });

  it('refuses to scan past the file limit', () => {
    const root = tempRoot();
    write(root, 'a.txt', 'a');
    write(root, 'b.txt', 'b');

    expect(() => scanSharedDirectory(root, { maxFiles: 1 })).toThrow(SharedScanLimitError);
  });

  it('refuses to silently skip deep directories', () => {
    const root = tempRoot();
    write(root, 'a/b/c/d/e/f/g/h/i/file.md', 'deep');

    expect(() => scanSharedDirectory(root)).toThrow(SharedScanDepthError);
  });
});

describe('diffSharedFingerprints', () => {
  it('lists added, modified and deleted files', () => {
    const baseline: SharedFingerprint = {
      'same.md': 'hash-same',
      'changed.md': 'hash-old',
      'removed.md': 'hash-removed',
    };
    const current: SharedFingerprint = {
      'same.md': 'hash-same',
      'changed.md': 'hash-new',
      'added.md': 'hash-added',
    };

    expect(diffSharedFingerprints(baseline, current)).toEqual([
      'added.md',
      'changed.md',
      'removed.md',
    ]);
  });

  it('returns an empty list when nothing changed', () => {
    const files: SharedFingerprint = { 'a.md': 'hash' };

    expect(diffSharedFingerprints(files, { ...files })).toEqual([]);
  });
});

describe('SharedDirectoryService', () => {
  const member = (id: string): Account => ({
    id,
    username: id,
    displayName: id,
    isAdmin: false,
  });
  const alice = member('alice');
  const bob = member('bob');
  const admin: Account = { ...member('admin'), isAdmin: true };

  function setup(options: { maxFiles?: number; role?: 'owner' | 'member' | null } = {}) {
    const dataDir = tempRoot();
    const projects = {
      access: vi.fn(async () => ({ id: 'p1', status: 'active' })),
      role: vi.fn(async () => (options.role === undefined ? 'member' : options.role)),
    };
    const audit = { record: vi.fn(async () => {}) };
    const service = new SharedDirectoryService(projects as any, audit as any, {
      dataDir,
      maxFiles: options.maxFiles,
    });
    const shared = path.join(dataDir, 'projects', 'p1', 'shared');
    return { dataDir, shared, projects, audit, service };
  }

  it('lists and reads shared files for project members', async () => {
    const { shared, service } = setup();
    mkdirSync(shared, { recursive: true });
    writeFileSync(path.join(shared, 'spec.md'), 'hello');

    await expect(service.list(alice, 'p1')).resolves.toEqual({
      files: [{ path: 'spec.md', size: 5 }],
    });
    await expect(service.read(alice, 'p1', 'spec.md')).resolves.toEqual({
      path: 'spec.md',
      content: 'hello',
    });
  });

  it('audits a platform write and advances the writer baseline', async () => {
    const { shared, service, audit } = setup();
    mkdirSync(shared, { recursive: true });
    writeFileSync(path.join(shared, 'spec.md'), 'v1');
    await service.recordBaseline(alice, 'p1');

    await expect(service.write(alice, 'p1', 'notes/plan.md', 'v1')).resolves.toEqual({
      ok: true,
    });

    expect(readFileSync(path.join(shared, 'notes', 'plan.md'), 'utf8')).toBe('v1');
    expect(audit.record).toHaveBeenCalledWith(
      alice,
      'shared.write',
      'p1/notes/plan.md',
      expect.any(Object),
    );
    await expect(service.changes(alice, 'p1')).resolves.toMatchObject({ files: [] });
  });

  it('keeps the shared directory read-only for administrators who are not members', async () => {
    const { shared, service } = setup({ role: null });
    mkdirSync(shared, { recursive: true });

    await expect(service.write(admin, 'p1', 'spec.md', 'x')).rejects.toThrow(/只读/);
  });

  it('lets an administrator who is also a project member write with their project role', async () => {
    const { shared, service } = setup({ role: 'owner' });
    mkdirSync(shared, { recursive: true });

    await expect(service.write(admin, 'p1', 'spec.md', 'x')).resolves.toEqual({ ok: true });
  });

  it('rejects writer paths that escape the shared directory', async () => {
    const { service } = setup();

    await expect(service.write(alice, 'p1', '../escape.md', 'x')).rejects.toThrow(/越界/);
  });

  it('rejects platform reads and writes into .cowoker metadata', async () => {
    const { service } = setup();

    await expect(service.write(alice, 'p1', '.cowoker/state.json', 'x')).rejects.toThrow(
      /平台元数据/,
    );
    await expect(service.read(alice, 'p1', 'docs/.cowoker/state.json')).rejects.toThrow(
      /平台元数据/,
    );
  });

  it('establishes a baseline on a platform write made before the first workspace open', async () => {
    const { shared, service } = setup();
    mkdirSync(shared, { recursive: true });
    writeFileSync(path.join(shared, 'spec.md'), 'v1');

    await service.write(alice, 'p1', 'notes/plan.md', 'v1');

    await expect(service.changes(alice, 'p1')).resolves.toMatchObject({
      hasBaseline: true,
      files: [],
    });
    writeFileSync(path.join(shared, 'peer.md'), 'from peer');
    await expect(service.changes(alice, 'p1')).resolves.toMatchObject({
      files: ['peer.md'],
    });
  });

  it('rejects text larger than the file limit', async () => {
    const { service } = setup();
    const tooLarge = 'x'.repeat(1024 * 1024 + 1);

    await expect(service.write(alice, 'p1', 'big.md', tooLarge)).rejects.toThrow(/过大/);
  });

  it('lists files another member changed after a member recorded a baseline', async () => {
    const { shared, service } = setup();
    mkdirSync(shared, { recursive: true });
    writeFileSync(path.join(shared, 'spec.md'), 'v1');
    await service.recordBaseline(alice, 'p1');
    await service.recordBaseline(bob, 'p1');

    await service.write(bob, 'p1', 'spec.md', 'v2');

    await expect(service.changes(alice, 'p1')).resolves.toMatchObject({
      hasBaseline: true,
      files: ['spec.md'],
    });
    await expect(service.changes(bob, 'p1')).resolves.toMatchObject({ files: [] });
  });

  it('reports no changes until the member first records a baseline', async () => {
    const { shared, service } = setup();
    mkdirSync(shared, { recursive: true });
    writeFileSync(path.join(shared, 'spec.md'), 'v1');

    await expect(service.changes(alice, 'p1')).resolves.toMatchObject({
      hasBaseline: false,
      files: [],
    });
  });

  it('captures additions and deletions as changes', async () => {
    const { shared, service } = setup();
    mkdirSync(shared, { recursive: true });
    writeFileSync(path.join(shared, 'old.md'), 'old');
    await service.recordBaseline(alice, 'p1');

    writeFileSync(path.join(shared, 'new.md'), 'new');
    rmSync(path.join(shared, 'old.md'));

    await expect(service.changes(alice, 'p1')).resolves.toMatchObject({
      files: ['new.md', 'old.md'],
    });
  });

  it('surfaces the scan limit instead of hiding it', async () => {
    const { shared, service } = setup({ maxFiles: 1 });
    mkdirSync(shared, { recursive: true });
    writeFileSync(path.join(shared, 'a.md'), 'a');
    await service.recordBaseline(alice, 'p1');
    writeFileSync(path.join(shared, 'b.md'), 'b');

    await expect(service.changes(alice, 'p1')).rejects.toBeInstanceOf(SharedScanLimitError);
  });
});
