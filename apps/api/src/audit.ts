import { Global, Inject, Injectable, Module } from '@nestjs/common';
import { Pool } from 'pg';
import { PG_POOL } from './db';
import type { Account } from './auth';

@Injectable()
export class AuditService {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async record(
    actor: Account | null,
    action: string,
    target: string,
    detail?: unknown,
  ): Promise<void> {
    await this.pool.query(
      `insert into audit_records (actor_id, actor_label, action, target, detail)
       values ($1,$2,$3,$4,$5)`,
      [
        actor?.id ?? null,
        actor?.username ?? 'system',
        action,
        target,
        detail === undefined ? null : JSON.stringify(detail),
      ],
    );
  }
}

@Global()
@Module({
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
