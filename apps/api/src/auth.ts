import {
  BadRequestException,
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Module,
  Post,
  Req,
  Res,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash, randomBytes } from 'node:crypto';
import type { Response } from 'express';
import { Pool } from 'pg';
import { AuditService } from './audit';
import { PG_POOL, verifyPassword } from './db';

export const SESSION_COOKIE = 'cowoker_session';
const SESSION_HOURS = 8;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_FAILURES = 5;
const IS_PUBLIC = 'cowoker:isPublic';

export const Public = () => SetMetadata(IS_PUBLIC, true);

export interface Account {
  id: string;
  username: string;
  displayName: string;
  isAdmin: boolean;
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const request = context.switchToHttp().getRequest();
    const token = request.cookies?.[SESSION_COOKIE];
    if (!token) throw new UnauthorizedException('未登录');

    const { rows } = await this.pool.query(
      `select a.id, a.username, a.display_name, a.is_admin
         from sessions s
         join accounts a on a.id = s.account_id
        where s.token_hash = $1 and s.expires_at > now() and a.status = 'active'`,
      [sha256(token)],
    );
    const row = rows[0];
    if (!row) throw new UnauthorizedException('会话已失效');

    request.account = {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      isAdmin: row.is_admin,
    } satisfies Account;
    return true;
  }
}

@Injectable()
export class AuthService {
  private readonly failures = new Map<string, { count: number; resetAt: number }>();

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
  ) {}

  private failureKey(ip: string, username: unknown): string {
    return `${ip}|${typeof username === 'string' ? username.toLowerCase() : ''}`;
  }

  private pruneFailures(now: number): void {
    if (this.failures.size <= 5000) return;
    for (const [key, state] of this.failures) {
      if (state.resetAt <= now) this.failures.delete(key);
    }
  }

  async login(
    username: unknown,
    password: unknown,
    ip = 'unknown',
  ): Promise<{ token: string; account: Account }> {
    if (typeof username !== 'string' || typeof password !== 'string') {
      throw new BadRequestException('请输入用户名和密码');
    }

    const now = Date.now();
    const key = this.failureKey(ip, username);
    const failure = this.failures.get(key);
    if (failure && failure.resetAt > now && failure.count >= MAX_LOGIN_FAILURES) {
      await this.audit.record(null, 'auth.login.blocked', username, { ip });
      throw new HttpException('登录尝试过多，请 15 分钟后再试', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (failure && failure.resetAt <= now) this.failures.delete(key);

    const { rows } = await this.pool.query(
      `select id, username, display_name, password_hash, is_admin
         from accounts
        where username = $1 and status = 'active'`,
      [username],
    );
    const row = rows[0];
    if (!row || !(await verifyPassword(password, row.password_hash))) {
      const current = this.failures.get(key);
      this.failures.set(key, {
        count: current && current.resetAt > now ? current.count + 1 : 1,
        resetAt: current && current.resetAt > now ? current.resetAt : now + LOGIN_WINDOW_MS,
      });
      this.pruneFailures(now);
      await this.audit.record(null, 'auth.login.failed', username, { ip });
      throw new UnauthorizedException('用户名或密码错误');
    }

    this.failures.delete(key);
    const token = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + SESSION_HOURS * 60 * 60 * 1000);
    await this.pool.query(
      'insert into sessions (token_hash, account_id, expires_at) values ($1,$2,$3)',
      [sha256(token), row.id, expiresAt],
    );

    const account: Account = {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      isAdmin: row.is_admin,
    };
    await this.audit.record(account, 'auth.login', row.id, { ip });
    return { token, account };
  }

  async logout(token: string | undefined): Promise<void> {
    if (!token) return;
    const tokenHash = sha256(token);
    const { rows } = await this.pool.query(
      `select a.id, a.username, a.display_name, a.is_admin
         from sessions s join accounts a on a.id = s.account_id
        where s.token_hash = $1`,
      [tokenHash],
    );
    await this.pool.query('delete from sessions where token_hash = $1', [tokenHash]);
    if (rows[0]) {
      await this.audit.record(
        {
          id: rows[0].id,
          username: rows[0].username,
          displayName: rows[0].display_name,
          isAdmin: rows[0].is_admin,
        },
        'auth.logout',
        rows[0].id,
      );
    }
  }
}

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Post('login')
  async login(
    @Body() body: { username?: string; password?: string },
    @Req() request: { ip?: string },
    @Res({ passthrough: true }) response: Response,
  ): Promise<Account> {
    const { token, account } = await this.auth.login(
      body?.username,
      body?.password,
      request.ip ?? 'unknown',
    );
    response.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.COOKIE_SECURE === 'true',
      path: '/',
      maxAge: SESSION_HOURS * 60 * 60 * 1000,
    });
    return account;
  }

  @Post('logout')
  async logout(
    @Req() request: { cookies?: Record<string, string> },
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ ok: true }> {
    await this.auth.logout(request.cookies?.[SESSION_COOKIE]);
    response.clearCookie(SESSION_COOKIE, {
      path: '/',
      secure: process.env.COOKIE_SECURE === 'true',
    });
    return { ok: true };
  }

  @Get('me')
  me(@Req() request: { account: Account }): Account {
    return request.account;
  }
}

@Module({
  controllers: [AuthController],
  providers: [AuthService],
  exports: [AuthService],
})
export class AuthModule {}
