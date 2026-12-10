import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RoleCardService } from './role-cards';

const admin = {
  id: 'admin',
  username: 'admin',
  displayName: '管理员',
  isAdmin: true,
};

function setup() {
  const pool = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('select current_version from role_cards')) {
        return { rows: [{ current_version: 1 }] };
      }
      if (sql.includes('select c.id')) {
        return {
          rows: [
            {
              id: 'card-1',
              name: '研发工程师',
              current_version: 1,
              version_id: 'version-1',
              version: 1,
              goal: '交付',
              process: '实现',
              inputs: '需求',
              outputs: '说明',
              artifact_specs: [{ name: '报告', glob: '*.md', required: true }],
              agent_profile: null,
            },
          ],
        };
      }
      return { rows: [], rowCount: 1 };
    }),
  };
  const audit = { record: vi.fn(async () => {}) };
  const service = new RoleCardService(pool as any, audit as any);
  return { service, pool, audit };
}

describe('RoleCardService output declarations', () => {
  let context: ReturnType<typeof setup>;

  beforeEach(() => {
    context = setup();
  });

  it('returns normalized artifact specs with a new card version', async () => {
    const { service } = context;

    const card = await service.create(admin, {
      name: '研发工程师',
      outputs: '实现说明',
      artifactSpecs: [{ name: '实现说明', glob: './docs\\*.md', required: false }],
    });

    expect(card.version.artifactSpecs).toEqual([
      { name: '实现说明', glob: 'docs/*.md', required: false },
    ]);
  });

  it('rejects invalid output declarations', async () => {
    const { service } = context;

    await expect(
      service.create(admin, {
        name: '研发工程师',
        artifactSpecs: [{ name: '越界', glob: '../secret' }],
      }),
    ).rejects.toThrow(/输出声明非法/);
  });

  it('adds a new version with output declarations', async () => {
    const { service } = context;

    const card = await service.addVersion(admin, 'card-1', {
      goal: '新目标',
      artifactSpecs: [{ name: '报告', glob: 'reports/**/*.md', required: true }],
    });

    expect(card.currentVersion).toBe(2);
    expect(card.version.artifactSpecs).toEqual([
      { name: '报告', glob: 'reports/**/*.md', required: true },
    ]);
  });

  it('returns artifact specs in the card list', async () => {
    const { service } = context;

    const cards = await service.list();

    expect(cards[0].version.artifactSpecs).toEqual([
      { name: '报告', glob: '*.md', required: true },
    ]);
  });
});
