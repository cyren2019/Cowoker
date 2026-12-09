import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Injectable,
  Module,
  NotFoundException,
  Param,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { AuditService } from './audit';
import type { Account } from './auth';
import { PG_POOL } from './db';
import { ProjectService, ProjectsModule } from './projects';

const MAX_FILE_BYTES = 1024 * 1024;

interface FileEntry {
  path: string;
  size: number;
}

@Injectable()
export class WorkspaceService {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly projects: ProjectService,
    private readonly audit: AuditService,
  ) {}

  private async nodeRecord(
    account: Account,
    projectId: string,
    nodeId: string,
  ): Promise<{ dir: string; type: string }> {
    await this.projects.access(account, projectId);
    const { rows } = await this.pool.query(
      'select dir, type from project_nodes where project_id = $1 and node_id = $2',
      [projectId, nodeId],
    );
    if (!rows[0]) throw new NotFoundException('节点不存在');
    return { dir: rows[0].dir as string, type: rows[0].type as string };
  }

  private safePath(root: string, relativePath: unknown): string {
    if (typeof relativePath !== 'string' || !relativePath.trim()) {
      throw new BadRequestException('文件路径不能为空');
    }
    const rootResolved = path.resolve(root);
    const destination = path.resolve(rootResolved, relativePath);
    const relative = path.relative(rootResolved, destination);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new BadRequestException('文件路径越界');
    }
    return destination;
  }

  async list(account: Account, projectId: string, nodeId: string): Promise<{ files: FileEntry[] }> {
    const root = (await this.nodeRecord(account, projectId, nodeId)).dir;
    const files: FileEntry[] = [];

    const walk = (directory: string, depth: number): void => {
      if (depth > 4) return;
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile()) {
          files.push({
            path: path.relative(root, full).split(path.sep).join('/'),
            size: statSync(full).size,
          });
        }
      }
    };

    try {
      walk(root, 0);
    } catch (error: any) {
      if (error?.code === 'ENOENT') return { files: [] };
      throw error;
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return { files };
  }

  async read(
    account: Account,
    projectId: string,
    nodeId: string,
    relativePath: string,
  ): Promise<{ path: string; content: string }> {
    const root = (await this.nodeRecord(account, projectId, nodeId)).dir;
    const file = this.safePath(root, relativePath);
    let stat;
    try {
      stat = statSync(file);
    } catch (error: any) {
      if (error?.code === 'ENOENT') throw new NotFoundException('文件不存在');
      throw error;
    }
    if (!stat.isFile()) throw new BadRequestException('不是文件');
    if (stat.size > MAX_FILE_BYTES) throw new BadRequestException('文件过大');
    return { path: relativePath, content: readFileSync(file, 'utf8') };
  }

  async write(
    account: Account,
    projectId: string,
    nodeId: string,
    relativePath: string,
    content: unknown,
  ): Promise<{ ok: true }> {
    if (typeof content !== 'string') throw new BadRequestException('文件内容必须是文本');
    if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
      throw new BadRequestException('文件过大');
    }
    const node = await this.nodeRecord(account, projectId, nodeId);
    if (node.type !== 'human') {
      throw new ForbiddenException('智能体节点目录只读，产物由智能体写入');
    }
    const file = this.safePath(node.dir, relativePath);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
    await this.audit.record(account, 'workspace.write', `${projectId}/${nodeId}/${relativePath}`);
    return { ok: true };
  }
}

@Controller('projects/:projectId/nodes/:nodeId')
export class WorkspaceController {
  constructor(private readonly workspace: WorkspaceService) {}

  @Get('files')
  list(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
    @Param('nodeId') nodeId: string,
  ): Promise<{ files: FileEntry[] }> {
    return this.workspace.list(request.account, projectId, nodeId);
  }

  @Get('file')
  read(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
    @Param('nodeId') nodeId: string,
    @Query('path') filePath: string,
  ): Promise<{ path: string; content: string }> {
    return this.workspace.read(request.account, projectId, nodeId, filePath);
  }

  @Put('file')
  write(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
    @Param('nodeId') nodeId: string,
    @Body() body: { path?: string; content?: string },
  ): Promise<{ ok: true }> {
    return this.workspace.write(request.account, projectId, nodeId, body?.path ?? '', body?.content);
  }
}

@Module({
  imports: [ProjectsModule],
  controllers: [WorkspaceController],
  providers: [WorkspaceService],
})
export class WorkspaceModule {}
