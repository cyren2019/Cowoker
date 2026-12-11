import { createHash } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { AuditService } from './audit';
import { recordAuditSafely } from './audit-sink';
import type { Account } from './auth';
import { DATA_DIR, projectMetadataDirectory, projectSharedDirectory } from './paths';
import { ProjectService, ProjectsModule } from './projects';

/** Platform metadata inside the project shared directory is never a user file. */
export const SHARED_METADATA_DIR = '.cowoker';
/** Text files written through the platform API share the node file limit. */
export const MAX_SHARED_FILE_BYTES = 1024 * 1024;
/** A submit/baseline scan must stay bounded (ADR-0007). */
export const MAX_SHARED_FILES = 2000;
export const MAX_SHARED_DEPTH = 8;
const HASH_CHUNK_BYTES = 1024 * 1024;

/** Map of slash-separated relative path -> content fingerprint. */
export type SharedFingerprint = Record<string, string>;

export interface SharedFileEntry {
  path: string;
  size: number;
}

export interface SharedChanges {
  /** Whether this member has a baseline to compare against. */
  hasBaseline: boolean;
  files: string[];
  capturedAt: string | null;
}

/** The answer used when a member has no baseline or the scan could not run. */
export const NO_SHARED_CHANGES: SharedChanges = {
  hasBaseline: false,
  files: [],
  capturedAt: null,
};

export class SharedScanError extends Error {}

export class SharedScanLimitError extends SharedScanError {
  constructor(limit: number) {
    super(`共享目录文件数超过扫描上限（${limit}），本次跳过扫描`);
  }
}

export class SharedScanDepthError extends SharedScanError {
  constructor(depth: number) {
    super(`共享目录层级超过扫描上限（${depth}），本次跳过扫描`);
  }
}

function relativePath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/');
}

export function fingerprintContent(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Chunked content hash so large shared files are still compared by content. */
function fingerprintFile(file: string): string {
  const hash = createHash('sha256');
  const descriptor = openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let read: number;
    while ((read = readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(descriptor);
  }
  return hash.digest('hex');
}

/**
 * Walks the project shared directory and visits every user file. `.cowoker/`
 * is platform metadata and is excluded at every depth. Symlinks and other
 * non-regular entries are skipped so a link cannot escape the root.
 */
function walkSharedFiles(
  root: string,
  maxFiles: number,
  visit: (relative: string, full: string) => void,
): void {
  let count = 0;

  const walk = (directory: string, depth: number): void => {
    if (depth > MAX_SHARED_DEPTH) throw new SharedScanDepthError(MAX_SHARED_DEPTH);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === SHARED_METADATA_DIR) continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      count += 1;
      if (count > maxFiles) throw new SharedScanLimitError(maxFiles);
      visit(relativePath(root, full), full);
    }
  };

  try {
    walk(root, 0);
  } catch (error: any) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
}

/** Fingerprints every user file in the shared directory. */
export function scanSharedDirectory(
  root: string,
  options: { maxFiles?: number } = {},
): SharedFingerprint {
  const files: SharedFingerprint = {};
  walkSharedFiles(root, options.maxFiles ?? MAX_SHARED_FILES, (relative, full) => {
    files[relative] = fingerprintFile(full);
  });
  return files;
}

/** Files that appeared, changed content, or disappeared since the baseline. */
export function diffSharedFingerprints(
  baseline: SharedFingerprint,
  current: SharedFingerprint,
): string[] {
  const changed = new Set<string>();
  for (const [file, fingerprint] of Object.entries(current)) {
    if (baseline[file] !== fingerprint) changed.add(file);
  }
  for (const file of Object.keys(baseline)) {
    if (!(file in current)) changed.add(file);
  }
  return [...changed].sort((a, b) => a.localeCompare(b));
}

/** Lists user files without hashing them; used by the shared directory editor. */
export function listSharedFiles(
  root: string,
  options: { maxFiles?: number } = {},
): SharedFileEntry[] {
  const files: SharedFileEntry[] = [];
  walkSharedFiles(root, options.maxFiles ?? MAX_SHARED_FILES, (relative, full) => {
    files.push({ path: relative, size: statSync(full).size });
  });
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

interface SharedBaseline {
  capturedAt: string;
  files: SharedFingerprint;
}

/** Who may write: project roles plus the global administrator (read-only here). */
type SharedAccess = 'admin' | 'owner' | 'member';

export interface SharedDirectoryOptions {
  /** Overridden by tests; defaults to the API data root. */
  dataDir?: string;
  maxFiles?: number;
}

/**
 * Project shared directory (ADR-0007): members read and write it, agents see
 * it read-only, and each member gets a file-fingerprint baseline when they
 * open a workspace. Submits compare against that baseline and ask for
 * confirmation instead of locking the directory.
 */
@Injectable()
export class SharedDirectoryService {
  private readonly dataDir: string;
  private readonly maxFiles: number;

  constructor(
    private readonly projects: ProjectService,
    private readonly audit: AuditService,
    options: SharedDirectoryOptions = {},
  ) {
    this.dataDir = options.dataDir ?? DATA_DIR;
    this.maxFiles = options.maxFiles ?? MAX_SHARED_FILES;
  }

  private sharedRoot(projectId: string): string {
    return projectSharedDirectory(projectId, this.dataDir);
  }

  private baselinePath(projectId: string, accountId: string): string {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(accountId)) {
      throw new BadRequestException('账号标识非法');
    }
    return path.join(
      projectMetadataDirectory(projectId, this.dataDir),
      'shared-baselines',
      `${accountId}.json`,
    );
  }

  private readBaseline(projectId: string, accountId: string): SharedBaseline | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.baselinePath(projectId, accountId), 'utf8'));
    } catch {
      return null;
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof (parsed as SharedBaseline).capturedAt !== 'string' ||
      !(parsed as SharedBaseline).files ||
      typeof (parsed as SharedBaseline).files !== 'object'
    ) {
      return null;
    }
    return parsed as SharedBaseline;
  }

  private writeBaseline(projectId: string, accountId: string, baseline: SharedBaseline): void {
    const file = this.baselinePath(projectId, accountId);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(baseline), 'utf8');
  }

  private assertUserPath(relativePathInput: unknown): void {
    if (typeof relativePathInput !== 'string') return; // safePath reports empty/non-string
    const segments = relativePathInput.split(/[\\/]+/);
    if (segments.includes(SHARED_METADATA_DIR)) {
      throw new BadRequestException(
        `${SHARED_METADATA_DIR} 是平台元数据目录，不能通过文本接口读写`,
      );
    }
  }

  private safePath(root: string, relativePathInput: unknown): string {
    if (typeof relativePathInput !== 'string' || !relativePathInput.trim()) {
      throw new BadRequestException('文件路径不能为空');
    }
    const rootResolved = path.resolve(root);
    const destination = path.resolve(rootResolved, relativePathInput);
    const relative = path.relative(rootResolved, destination);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new BadRequestException('文件路径越界');
    }
    return destination;
  }

  private async roleFor(account: Account, projectId: string): Promise<SharedAccess> {
    // An administrator who is also a project member acts with that project
    // role (§2.2); only a non-member administrator stays read-only.
    const role = await this.projects.role(account, projectId);
    if (role) return role;
    return account.isAdmin ? 'admin' : 'member';
  }

  async list(account: Account, projectId: string): Promise<{ files: SharedFileEntry[] }> {
    await this.projects.access(account, projectId);
    const root = this.sharedRoot(projectId);
    mkdirSync(root, { recursive: true });
    try {
      return { files: listSharedFiles(root, { maxFiles: this.maxFiles }) };
    } catch (error) {
      if (error instanceof SharedScanError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }

  async read(
    account: Account,
    projectId: string,
    relativePathInput: string,
  ): Promise<{ path: string; content: string }> {
    await this.projects.access(account, projectId);
    this.assertUserPath(relativePathInput);
    const root = this.sharedRoot(projectId);
    mkdirSync(root, { recursive: true });
    const file = this.safePath(root, relativePathInput);
    let stats;
    try {
      stats = statSync(file);
    } catch (error: any) {
      if (error?.code === 'ENOENT') throw new NotFoundException('文件不存在');
      throw error;
    }
    if (!stats.isFile()) throw new BadRequestException('不是文件');
    if (stats.size > MAX_SHARED_FILE_BYTES) throw new BadRequestException('文件过大');
    return { path: relativePathInput, content: readFileSync(file, 'utf8') };
  }

  async write(
    account: Account,
    projectId: string,
    relativePathInput: unknown,
    content: unknown,
  ): Promise<{ ok: true }> {
    if (typeof content !== 'string') throw new BadRequestException('文件内容必须是文本');
    if (Buffer.byteLength(content, 'utf8') > MAX_SHARED_FILE_BYTES) {
      throw new BadRequestException('文件过大');
    }

    const project: any = await this.projects.access(account, projectId);
    if (project?.status && project.status !== 'active') {
      throw new ForbiddenException('项目已归档，只读');
    }
    if ((await this.roleFor(account, projectId)) === 'admin') {
      throw new ForbiddenException('共享目录对管理员只读');
    }

    this.assertUserPath(relativePathInput);
    const root = this.sharedRoot(projectId);
    mkdirSync(root, { recursive: true });
    const file = this.safePath(root, relativePathInput);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');

    const normalized = relativePath(root, file);
    const bytes = Buffer.byteLength(content, 'utf8');
    const baseline = this.readBaseline(projectId, account.id);
    if (baseline) {
      // The platform knows this write belongs to the member, so their own
      // baseline advances instead of surfacing as an external change.
      baseline.files[normalized] = fingerprintContent(content);
      this.writeBaseline(projectId, account.id, baseline);
    } else {
      // A platform write before the first workspace open still establishes a
      // baseline, so later peer changes are detected from this point on.
      try {
        await this.recordBaseline(account, projectId);
      } catch (error) {
        await recordAuditSafely(
          this.audit,
          'shared.baseline.skipped',
          projectId,
          { error: error instanceof Error ? error.message : String(error) },
          'shared',
        );
      }
    }

    await this.audit.record(account, 'shared.write', `${projectId}/${normalized}`, { bytes });
    return { ok: true };
  }

  /** Records the member's baseline; called when they open a workspace. */
  async recordBaseline(
    account: Account,
    projectId: string,
  ): Promise<{ files: number; capturedAt: string }> {
    await this.projects.access(account, projectId);
    const root = this.sharedRoot(projectId);
    mkdirSync(root, { recursive: true });
    const files = scanSharedDirectory(root, { maxFiles: this.maxFiles });
    const capturedAt = new Date().toISOString();
    this.writeBaseline(projectId, account.id, { capturedAt, files });
    await this.audit.record(account, 'shared.baseline.capture', projectId, {
      files: Object.keys(files).length,
    });
    return { files: Object.keys(files).length, capturedAt };
  }

  /** Files changed in the shared directory since this member opened a workspace. */
  async changes(account: Account, projectId: string): Promise<SharedChanges> {
    await this.projects.access(account, projectId);
    const baseline = this.readBaseline(projectId, account.id);
    if (!baseline) return NO_SHARED_CHANGES;
    const root = this.sharedRoot(projectId);
    // A missing root means the project has no shared files, not deletions.
    mkdirSync(root, { recursive: true });
    const current = scanSharedDirectory(root, { maxFiles: this.maxFiles });
    return {
      hasBaseline: true,
      files: diffSharedFingerprints(baseline.files, current),
      capturedAt: baseline.capturedAt,
    };
  }
}

@Controller('projects/:projectId/shared')
export class SharedDirectoryController {
  constructor(private readonly shared: SharedDirectoryService) {}

  @Get('files')
  list(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
  ): Promise<{ files: SharedFileEntry[] }> {
    return this.shared.list(request.account, projectId);
  }

  @Get('file')
  read(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
    @Query('path') filePath: string,
  ): Promise<{ path: string; content: string }> {
    return this.shared.read(request.account, projectId, filePath);
  }

  @Put('file')
  write(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
    @Body() body: { path?: string; content?: string },
  ): Promise<{ ok: true }> {
    return this.shared.write(request.account, projectId, body?.path, body?.content);
  }

  @Get('changes')
  changes(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
  ): Promise<SharedChanges> {
    return this.shared.changes(request.account, projectId);
  }
}

@Module({
  imports: [ProjectsModule],
  controllers: [SharedDirectoryController],
  providers: [
    {
      provide: SharedDirectoryService,
      useFactory: (projects: ProjectService, audit: AuditService) =>
        new SharedDirectoryService(projects, audit),
      inject: [ProjectService, AuditService],
    },
  ],
  exports: [SharedDirectoryService],
})
export class SharedModule {}

