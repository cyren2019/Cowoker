import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Pool } from 'pg';
import { AuditService } from './audit';
import type { Account } from './auth';
import {
  CredentialCryptoError,
  SecretBox,
  type CredentialContext,
} from './credentials-crypto';
import { PG_POOL } from './db';
import { ProjectService } from './projects';

export const SECRET_BOX = 'SECRET_BOX';
export const CREDENTIAL_REPOSITORY = 'CREDENTIAL_REPOSITORY';

const PROVIDER_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const MAX_SECRET_BYTES = 64 * 1024;

export type CredentialFormat = 'api_key' | 'auth_json';

export interface CredentialSummary {
  provider: string;
  configured: boolean;
  updatedAt: string;
  updatedBy: {
    id: string;
    username: string;
    displayName: string;
  };
}

export interface ResolvedCredential {
  provider: string;
  format: CredentialFormat;
  secret: string;
}

export interface CredentialRecord {
  projectId: string;
  provider: string;
  ciphertext: string;
  keyVersion: number;
  format: CredentialFormat;
  updatedBy: string;
  updatedByUsername?: string;
  updatedByDisplayName?: string;
  updatedAt: string;
}

export type CredentialUpsert = Omit<
  CredentialRecord,
  'updatedAt' | 'updatedByUsername' | 'updatedByDisplayName'
>;

export interface CredentialRepository {
  list(projectId: string): Promise<CredentialRecord[]>;
  find(projectId: string, provider: string): Promise<CredentialRecord | null>;
  upsert(record: CredentialUpsert): Promise<string>;
  remove(projectId: string, provider: string): Promise<boolean>;
}

/** The write-flag surface of ProjectService, kept small for testing. */
export interface ProjectAccess {
  access(account: Account, projectId: string, write?: boolean): Promise<unknown>;
}

export interface SaveCredentialBody {
  secret?: unknown;
  format?: unknown;
}

function normalizeProvider(input: string | undefined): string {
  const provider = (input ?? '').trim().toLowerCase();
  if (!PROVIDER_PATTERN.test(provider)) {
    throw new BadRequestException(
      'provider 非法：请使用小写字母开头，只含小写字母、数字、-、_，最长 64 位',
    );
  }
  return provider;
}

function normalizeSecret(
  body: SaveCredentialBody,
  fallbackFormat?: CredentialFormat,
): {
  secret: string;
  format: CredentialFormat;
} {
  if (typeof body?.secret !== 'string') {
    throw new BadRequestException('请提供凭据内容（API key 或 auth.json）');
  }
  const secret = body.secret.trim();
  if (!secret) throw new BadRequestException('请提供凭据内容（API key 或 auth.json）');
  if (Buffer.byteLength(secret, 'utf8') > MAX_SECRET_BYTES) {
    throw new BadRequestException('凭据过大（上限 64 KiB）');
  }

  const format = body.format ?? fallbackFormat ?? 'api_key';
  if (format !== 'api_key' && format !== 'auth_json') {
    throw new BadRequestException('未知凭据格式：只支持 api_key 或 auth_json');
  }

  if (format === 'auth_json') {
    try {
      const parsed = JSON.parse(secret);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('not an object');
      }
    } catch {
      throw new BadRequestException('auth.json 必须是 JSON 对象');
    }
  }

  return { secret, format };
}

@Injectable()
export class ProjectCredentialsService {
  constructor(
    @Inject(ProjectService) private readonly projects: ProjectAccess,
    @Inject(CREDENTIAL_REPOSITORY) private readonly repository: CredentialRepository,
    private readonly audit: AuditService,
    @Inject(SECRET_BOX) private readonly box: SecretBox,
  ) {}

  async list(account: Account, projectId: string): Promise<CredentialSummary[]> {
    await this.projects.access(account, projectId, true);
    const rows = await this.repository.list(projectId);
    return rows.map((row) => ({
      provider: row.provider,
      configured: true,
      updatedAt: row.updatedAt,
      updatedBy: {
        id: row.updatedBy,
        username: row.updatedByUsername ?? row.updatedBy,
        displayName:
          row.updatedByDisplayName ?? row.updatedByUsername ?? row.updatedBy,
      },
    }));
  }

  /** §9.2: credential writes are blocked while a project is archived. */
  private async requireWritable(account: Account, projectId: string): Promise<void> {
    const project: any = await this.projects.access(account, projectId, true);
    if (project?.status && project.status !== 'active') {
      throw new ForbiddenException('项目已归档，只读');
    }
  }

  async save(
    account: Account,
    projectId: string,
    providerInput: string,
    body: SaveCredentialBody,
  ): Promise<CredentialSummary> {
    await this.requireWritable(account, projectId);
    const provider = normalizeProvider(providerInput);
    const existing = await this.repository.find(projectId, provider);
    const { secret, format } = normalizeSecret(body, existing?.format);

    const context: CredentialContext = { projectId, provider };
    const ciphertext = this.box.encrypt(secret, context);

    const updatedAt = await this.repository.upsert({
      projectId,
      provider,
      ciphertext,
      keyVersion: this.box.keyVersion,
      format,
      updatedBy: account.id,
    });

    await this.audit.record(account, 'credential.save', `${projectId}/${provider}`, {
      provider,
      format,
      replaced: Boolean(existing),
    });

    return {
      provider,
      configured: true,
      updatedAt,
      updatedBy: {
        id: account.id,
        username: account.username,
        displayName: account.displayName,
      },
    };
  }

  async remove(account: Account, projectId: string, providerInput: string): Promise<void> {
    await this.requireWritable(account, projectId);
    const provider = normalizeProvider(providerInput);

    const deleted = await this.repository.remove(projectId, provider);
    if (!deleted) throw new NotFoundException('凭据不存在');

    await this.audit.record(account, 'credential.delete', `${projectId}/${provider}`, {
      provider,
    });
  }

  /** Runtime lookup; the caller must keep the secret out of logs and responses. */
  async resolve(projectId: string, providerInput: string): Promise<ResolvedCredential | null> {
    const provider = normalizeProvider(providerInput);
    const row = await this.repository.find(projectId, provider);
    if (!row) return null;
    if (row.keyVersion !== this.box.keyVersion) {
      throw new CredentialCryptoError(`不支持的凭据密钥版本：${row.keyVersion}`);
    }
    return {
      provider,
      format: row.format,
      secret: this.box.decrypt(row.ciphertext, { projectId, provider }),
    };
  }
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function toRecord(row: any): CredentialRecord {
  return {
    projectId: row.project_id,
    provider: row.provider,
    ciphertext: row.ciphertext,
    keyVersion: Number(row.key_version),
    format: row.format as CredentialFormat,
    updatedBy: row.updated_by,
    updatedByUsername: row.username ?? undefined,
    updatedByDisplayName: row.display_name ?? undefined,
    updatedAt: toIso(row.updated_at),
  };
}

const SELECT_COLUMNS = `
  select c.project_id, c.provider, c.ciphertext, c.key_version, c.format,
         c.updated_by, c.updated_at, a.username, a.display_name
    from project_credentials c
    join accounts a on a.id = c.updated_by`;

@Injectable()
export class PgCredentialRepository implements CredentialRepository {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async list(projectId: string): Promise<CredentialRecord[]> {
    const { rows } = await this.pool.query(
      `${SELECT_COLUMNS} where c.project_id = $1 order by c.provider`,
      [projectId],
    );
    return rows.map(toRecord);
  }

  async find(projectId: string, provider: string): Promise<CredentialRecord | null> {
    const { rows } = await this.pool.query(
      `${SELECT_COLUMNS} where c.project_id = $1 and c.provider = $2`,
      [projectId, provider],
    );
    return rows[0] ? toRecord(rows[0]) : null;
  }

  async upsert(record: CredentialUpsert): Promise<string> {
    const { rows } = await this.pool.query(
      `insert into project_credentials
         (project_id, provider, ciphertext, key_version, format, updated_by)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (project_id, provider) do update set
         ciphertext = excluded.ciphertext,
         key_version = excluded.key_version,
         format = excluded.format,
         updated_by = excluded.updated_by,
         updated_at = now()
       returning updated_at`,
      [
        record.projectId,
        record.provider,
        record.ciphertext,
        record.keyVersion,
        record.format,
        record.updatedBy,
      ],
    );
    return toIso(rows[0].updated_at);
  }

  async remove(projectId: string, provider: string): Promise<boolean> {
    const result = await this.pool.query(
      'delete from project_credentials where project_id = $1 and provider = $2',
      [projectId, provider],
    );
    return (result.rowCount ?? 0) > 0;
  }
}
