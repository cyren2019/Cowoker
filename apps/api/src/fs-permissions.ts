import { chmodSync, readdirSync, type Dirent } from 'node:fs';
import path from 'node:path';

/**
 * File modes for archived/platform directories. Windows only exposes the
 * writable bit through `chmod`, so both helpers are best-effort there: they
 * still clear or set the read-only attribute but never fail the caller.
 */
const DIR_MODE = { readOnly: 0o555, writable: 0o755 } as const;
const FILE_MODE = { readOnly: 0o444, writable: 0o644 } as const;

/** Applies modes bottom-up; symlinks are skipped so nothing outside the tree changes. */
function apply(
  root: string,
  dirMode: number,
  fileMode: number,
): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      apply(full, dirMode, fileMode);
      try {
        chmodSync(full, dirMode);
      } catch {}
    } else {
      try {
        chmodSync(full, fileMode);
      } catch {}
    }
  }
  try {
    chmodSync(root, dirMode);
  } catch {}
}

/** Makes a tree (and its root) read-only, best-effort, skipping symlinks. */
export function makeReadOnly(root: string): void {
  apply(root, DIR_MODE.readOnly, FILE_MODE.readOnly);
}

/**
 * Makes a tree writable again before deletion. POSIX refuses to unlink files
 * inside a `0555` directory, and Windows refuses to delete read-only files.
 */
export function makeWritable(root: string): void {
  apply(root, DIR_MODE.writable, FILE_MODE.writable);
}