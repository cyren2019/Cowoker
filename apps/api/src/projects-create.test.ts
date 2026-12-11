import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const root = mkdtempSync(path.join(os.tmpdir(), 'cowoker-project-create-'));

describe('ProjectService.create', () => {
  beforeAll(() => {
    vi.stubEnv('DATA_DIR', root);
    vi.resetModules();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('creates the project shared directory together with the project', async () => {
    const { ProjectService } = await import('./projects');
    const { projectSharedDirectory } = await import('./paths');

    let projectId = '';
    const pool = {
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        if (sql.includes('insert into projects')) {
          projectId = String(values?.[0]);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('select * from projects where id')) {
          return {
            rows: [
              {
                id: projectId,
                name: '共享目录测试',
                description: '',
                owner_id: 'owner',
                status: 'active',
                draft_graph: { nodes: [] },
              },
            ],
          };
        }
        if (sql.includes('from project_members m')) {
          return {
            rows: [
              {
                account_id: 'owner',
                role: 'owner',
                username: 'owner',
                display_name: 'Owner',
              },
            ],
          };
        }
        if (sql.includes('from project_members')) {
          return { rows: [{ role: 'owner' }] };
        }
        return { rows: [], rowCount: 1 };
      }),
    };
    const audit = { record: vi.fn(async () => {}) };
    const service = new ProjectService(pool as any, audit as any);

    await service.create(
      { id: 'owner', username: 'owner', displayName: 'Owner', isAdmin: false },
      { name: '共享目录测试' },
    );

    expect(projectId).toBeTruthy();
    expect(existsSync(projectSharedDirectory(projectId))).toBe(true);
  });
});
