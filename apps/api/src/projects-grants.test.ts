import { describe, expect, it, vi } from 'vitest';
import { ProjectService } from './projects';

const account = {
  id: 'owner',
  username: 'owner',
  displayName: '负责人',
  isAdmin: false,
} as any;

function serviceWith() {
  const pool = {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('select * from projects where id')) {
        return {
          rows: [
            {
              id: 'p1',
              name: '项目',
              description: '',
              owner_id: 'owner',
              status: 'active',
              draft_graph: { nodes: [] },
            },
          ],
        };
      }
      if (sql.includes('select role from project_members')) {
        return { rows: [{ role: 'owner' }] };
      }
      if (sql.includes('from project_members m') && sql.includes('join accounts')) {
        return {
          rows: [
            { account_id: 'member-1', role: 'member', username: 'm1', display_name: '成员一' },
            { account_id: 'member-2', role: 'member', username: 'm2', display_name: '成员二' },
          ],
        };
      }
      if (sql.includes('from role_grants')) {
        return { rows: [{ account_id: 'member-1', card_id: 'card-1' }] };
      }
      return { rows: [] };
    }),
  };
  return new ProjectService(pool as any, { record: vi.fn(async () => {}) } as any);
}

describe('ProjectService.detail role grants', () => {
  it('exposes each member role-card ids so takeover can mark holders', async () => {
    const detail = await serviceWith().detail(account, 'p1');

    expect(detail.members).toEqual([
      {
        accountId: 'member-1',
        role: 'member',
        username: 'm1',
        displayName: '成员一',
        roleCardIds: ['card-1'],
      },
      {
        accountId: 'member-2',
        role: 'member',
        username: 'm2',
        displayName: '成员二',
        roleCardIds: [],
      },
    ]);
  });
});