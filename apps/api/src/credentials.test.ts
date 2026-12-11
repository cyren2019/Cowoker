import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { Account } from './auth';
import { SecretBox } from './credentials-crypto';
import {
  ProjectCredentialsService,
  type CredentialRecord,
  type CredentialRepository,
  type CredentialUpsert,
  type ProjectAccess,
} from './credentials';
import { ProjectService } from './projects';

const box = new SecretBox(Buffer.alloc(32, 5));
const owner: Account = {
  id: 'account-owner',
  username: 'owner',
  displayName: '项目负责人',
  isAdmin: false,
};

class MemoryRepository implements CredentialRepository {
  readonly rows = new Map<string, CredentialRecord>();

  private key(projectId: string, provider: string): string {
    return `${projectId}/${provider}`;
  }

  async list(projectId: string): Promise<CredentialRecord[]> {
    return [...this.rows.entries()]
      .filter(([, row]) => row.projectId === projectId)
      .map(([, row]) => ({ ...row }));
  }

  async find(projectId: string, provider: string): Promise<CredentialRecord | null> {
    return this.rows.get(this.key(projectId, provider)) ?? null;
  }

  async upsert(record: CredentialUpsert): Promise<string> {
    const updatedAt = new Date().toISOString();
    this.rows.set(this.key(record.projectId, record.provider), {
      ...record,
      updatedAt,
      updatedByUsername: 'owner',
      updatedByDisplayName: '项目负责人',
    });
    return updatedAt;
  }

  async remove(projectId: string, provider: string): Promise<boolean> {
    return this.rows.delete(this.key(projectId, provider));
  }
}

function setup() {
  const repository = new MemoryRepository();
  const audit = { record: vi.fn(async () => {}) };
  const allow: ProjectAccess = { access: vi.fn(async () => ({})) };
  const service = new ProjectCredentialsService(allow, repository, audit, box);
  return { repository, audit, allow, service };
}

describe('ProjectCredentialsService', () => {
  it('stores ciphertext and returns only credential metadata', async () => {
    const { repository, audit, service } = setup();

    const saved = await service.save(owner, 'project-1', 'deepseek', {
      secret: 'sk-live-secret',
      format: 'api_key',
    });

    expect(saved).toEqual({
      provider: 'deepseek',
      configured: true,
      updatedAt: expect.any(String),
      updatedBy: {
        id: 'account-owner',
        username: 'owner',
        displayName: '项目负责人',
      },
    });
    expect(JSON.stringify(saved)).not.toContain('sk-live-secret');

    const row = await repository.find('project-1', 'deepseek');
    expect(row?.ciphertext).toBeTruthy();
    expect(row?.ciphertext).not.toContain('sk-live-secret');
    expect(row?.format).toBe('api_key');
    expect(row?.keyVersion).toBe(1);

    const resolved = await service.resolve('project-1', 'deepseek');
    expect(resolved).toEqual({
      provider: 'deepseek',
      format: 'api_key',
      secret: 'sk-live-secret',
    });

    expect(audit.record).toHaveBeenCalledWith(
      owner,
      'credential.save',
      'project-1/deepseek',
      expect.objectContaining({ provider: 'deepseek', format: 'api_key', replaced: false }),
    );
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain('sk-live-secret');
  });

  it('lists configured providers without ciphertext or secrets', async () => {
    const { service } = setup();
    await service.save(owner, 'project-1', 'deepseek', {
      secret: 'sk-live-secret',
      format: 'api_key',
    });
    await service.save(owner, 'project-1', 'openai', {
      secret: '{"openai":{"key":"sk-auth"}}',
      format: 'auth_json',
    });

    const list = await service.list(owner, 'project-1');

    expect(list).toHaveLength(2);
    expect(list[0]).toEqual({
      provider: 'deepseek',
      configured: true,
      updatedAt: expect.any(String),
      updatedBy: {
        id: 'account-owner',
        username: 'owner',
        displayName: '项目负责人',
      },
    });
    expect(JSON.stringify(list)).not.toContain('sk-live-secret');
    expect(JSON.stringify(list)).not.toContain('ciphertext');
  });

  it('replaces an existing provider and records it in the audit', async () => {
    const { repository, audit, service } = setup();
    await service.save(owner, 'project-1', 'deepseek', { secret: 'first' });
    const before = (await repository.find('project-1', 'deepseek'))!.ciphertext;

    const saved = await service.save(owner, 'project-1', 'DeepSeek ', { secret: 'second' });

    const after = (await repository.find('project-1', 'deepseek'))!.ciphertext;
    expect(saved.provider).toBe('deepseek');
    expect(after).not.toBe(before);
    expect((await service.resolve('project-1', 'deepseek'))?.secret).toBe('second');
    expect(audit.record).toHaveBeenLastCalledWith(
      owner,
      'credential.save',
      'project-1/deepseek',
      expect.objectContaining({ replaced: true }),
    );
  });

  it('preserves auth_json when replacing without an explicit format', async () => {
    const { repository, service } = setup();
    await service.save(owner, 'project-1', 'openai', {
      secret: '{"openai":{"key":"old"}}',
      format: 'auth_json',
    });

    await service.save(owner, 'project-1', 'openai', {
      secret: '{"openai":{"key":"new"}}',
    });

    expect((await repository.find('project-1', 'openai'))?.format).toBe('auth_json');
    expect((await service.resolve('project-1', 'openai'))?.secret).toContain('new');
  });

  it('deletes a provider and audits it', async () => {
    const { audit, service } = setup();
    await service.save(owner, 'project-1', 'deepseek', { secret: 'sk-live-secret' });

    await service.remove(owner, 'project-1', 'deepseek');

    expect(await service.resolve('project-1', 'deepseek')).toBeNull();
    expect(audit.record).toHaveBeenLastCalledWith(
      owner,
      'credential.delete',
      'project-1/deepseek',
      { provider: 'deepseek' },
    );
  });

  it('reports a missing credential on delete', async () => {
    const { service } = setup();
    await expect(service.remove(owner, 'project-1', 'missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('requires write permission for every credential operation', async () => {
    const repository = new MemoryRepository();
    const audit = { record: vi.fn(async () => {}) };
    const denied: ProjectAccess = {
      access: vi.fn(async () => {
        throw new ForbiddenException('需要项目负责人权限');
      }),
    };
    const service = new ProjectCredentialsService(denied, repository, audit, box);

    await expect(service.list(owner, 'project-1')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.save(owner, 'project-1', 'deepseek', { secret: 'secret' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.remove(owner, 'project-1', 'deepseek')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(repository.rows.size).toBe(0);
    expect(audit.record).not.toHaveBeenCalled();
    expect(denied.access).toHaveBeenCalledWith(owner, 'project-1', true);
  });

  it('rejects invalid providers, formats, and empty or oversized secrets', async () => {
    const { repository, audit, service } = setup();

    await expect(
      service.save(owner, 'project-1', 'Bad Provider', { secret: 'secret' }),
    ).rejects.toThrow(/provider/);
    await expect(
      service.save(owner, 'project-1', 'deepseek', { secret: '' }),
    ).rejects.toThrow(/API key/);
    await expect(
      service.save(owner, 'project-1', 'deepseek', { secret: 'x', format: 'xml' }),
    ).rejects.toThrow(/凭据格式/);
    await expect(
      service.save(owner, 'project-1', 'deepseek', { secret: 'not json', format: 'auth_json' }),
    ).rejects.toThrow(/auth\.json/);
    await expect(
      service.save(owner, 'project-1', 'deepseek', {
        secret: 'x'.repeat(64 * 1024 + 1),
      }),
    ).rejects.toThrow(/过大/);

    expect(repository.rows.size).toBe(0);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('returns null when resolving an unconfigured provider', async () => {
    const { service } = setup();
    expect(await service.resolve('project-1', 'deepseek')).toBeNull();
  });
});

describe('project access for credentials', () => {
  it('forbids an ordinary project member', async () => {
    const pool = {
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [{ id: 'project-1', owner_id: 'account-owner' }] })
        .mockResolvedValueOnce({ rows: [{ role: 'member' }] }),
    };
    const projects = new ProjectService(pool as any, { record: vi.fn() } as any);
    const member: Account = { ...owner, id: 'account-member', username: 'member' };

    await expect(projects.access(member, 'project-1', true)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('allows a system administrator without a membership row', async () => {
    const pool = {
      query: vi.fn().mockResolvedValueOnce({ rows: [{ id: 'project-1', owner_id: 'x' }] }),
    };
    const projects = new ProjectService(pool as any, { record: vi.fn() } as any);

    await expect(
      projects.access({ ...owner, isAdmin: true }, 'project-1', true),
    ).resolves.toEqual({ id: 'project-1', owner_id: 'x' });
    expect(pool.query).toHaveBeenCalledTimes(1);
  });
});
