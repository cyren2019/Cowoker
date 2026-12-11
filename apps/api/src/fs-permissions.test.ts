import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeReadOnly, makeWritable } from './fs-permissions';

const roots: string[] = [];

function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cowoker-fs-perms-'));
  roots.push(root);
  mkdirSync(path.join(root, 'nested'), { recursive: true });
  writeFileSync(path.join(root, 'nested', 'file.txt'), 'content');
  return root;
}

afterEach(() => {
  while (roots.length) {
    const root = roots.pop()!;
    makeWritable(root);
    rmSync(root, { recursive: true, force: true });
  }
});

describe('platform file permissions', () => {
  it('makes a tree read-only and then writable again so it can be removed', () => {
    const root = tempRoot();

    makeReadOnly(root);

    if (process.platform !== 'win32') {
      expect(statSync(root).mode & 0o222).toBe(0);
      expect(statSync(path.join(root, 'nested')).mode & 0o222).toBe(0);
      expect(statSync(path.join(root, 'nested', 'file.txt')).mode & 0o222).toBe(0);
    }

    makeWritable(root);
    expect(readFileSync(path.join(root, 'nested', 'file.txt'), 'utf8')).toBe('content');
    rmSync(root, { recursive: true, force: true });
    expect(existsSync(root)).toBe(false);
  });

  it('tolerates a missing root', () => {
    const root = path.join(tempRoot(), 'missing');
    expect(() => makeReadOnly(root)).not.toThrow();
    expect(() => makeWritable(root)).not.toThrow();
  });
});