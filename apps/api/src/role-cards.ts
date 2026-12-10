import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Injectable,
  Module,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import {
  ArtifactSpecError,
  parseOutputSpecs,
  validateOutputSpecs,
  type OutputSpec,
} from './artifacts';
import { AuditService } from './audit';
import type { Account } from './auth';
import { PG_POOL } from './db';

interface CardBody {
  name?: string;
  goal?: string;
  process?: string;
  inputs?: string;
  outputs?: string;
  artifactSpecs?: unknown;
  agentProfile?: unknown;
}

function validatedArtifactSpecs(input: unknown): OutputSpec[] {
  try {
    return validateOutputSpecs(input ?? []);
  } catch (error) {
    if (error instanceof ArtifactSpecError) {
      throw new BadRequestException(`输出声明非法：${error.message}`);
    }
    throw error;
  }
}

@Injectable()
export class RoleCardService {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    private readonly audit: AuditService,
  ) {}

  async list(): Promise<any[]> {
    const { rows } = await this.pool.query(
      `select c.id, c.name, c.current_version,
              v.id as version_id, v.version, v.goal, v.process, v.inputs, v.outputs,
              v.artifact_specs, v.agent_profile
         from role_cards c
         join role_card_versions v on v.card_id = c.id and v.version = c.current_version
        where c.retired = false
        order by c.name`,
    );
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      currentVersion: row.current_version,
      version: {
        id: row.version_id,
        version: row.version,
        goal: row.goal,
        process: row.process,
        inputs: row.inputs,
        outputs: row.outputs,
        artifactSpecs: parseOutputSpecs(row.artifact_specs),
        agentProfile: row.agent_profile,
      },
    }));
  }

  private ensureAdmin(account: Account): void {
    if (!account.isAdmin) throw new ForbiddenException('仅系统管理员可管理角色卡');
  }

  async create(account: Account, body: CardBody): Promise<any> {
    this.ensureAdmin(account);
    const name = (body?.name ?? '').trim();
    if (!name) throw new BadRequestException('角色卡名称不能为空');

    const cardId = randomUUID();
    const versionId = randomUUID();
    const artifactSpecs = validatedArtifactSpecs(body.artifactSpecs);
    await this.pool.query(
      'insert into role_cards (id, name, current_version) values ($1,$2,1)',
      [cardId, name],
    );
    await this.pool.query(
      `insert into role_card_versions
        (id, card_id, version, goal, process, inputs, outputs, artifact_specs, agent_profile)
       values ($1,$2,1,$3,$4,$5,$6,$7,$8)`,
      [
        versionId,
        cardId,
        body.goal ?? '',
        body.process ?? '',
        body.inputs ?? '',
        body.outputs ?? '',
        JSON.stringify(artifactSpecs),
        body.agentProfile ? JSON.stringify(body.agentProfile) : null,
      ],
    );
    await this.audit.record(account, 'role_card.create', cardId, { name });
    return {
      id: cardId,
      name,
      currentVersion: 1,
      version: {
        id: versionId,
        version: 1,
        goal: body.goal ?? '',
        process: body.process ?? '',
        inputs: body.inputs ?? '',
        outputs: body.outputs ?? '',
        artifactSpecs,
        agentProfile: body.agentProfile ?? null,
      },
    };
  }

  async addVersion(account: Account, cardId: string, body: CardBody): Promise<any> {
    this.ensureAdmin(account);
    const { rows } = await this.pool.query(
      'select current_version from role_cards where id = $1',
      [cardId],
    );
    if (!rows[0]) throw new BadRequestException('角色卡不存在');

    const version = Number(rows[0].current_version) + 1;
    const versionId = randomUUID();
    const artifactSpecs = validatedArtifactSpecs(body.artifactSpecs);
    await this.pool.query(
      `insert into role_card_versions
        (id, card_id, version, goal, process, inputs, outputs, artifact_specs, agent_profile)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        versionId,
        cardId,
        version,
        body.goal ?? '',
        body.process ?? '',
        body.inputs ?? '',
        body.outputs ?? '',
        JSON.stringify(artifactSpecs),
        body.agentProfile ? JSON.stringify(body.agentProfile) : null,
      ],
    );
    await this.pool.query('update role_cards set current_version = $2 where id = $1', [
      cardId,
      version,
    ]);
    await this.audit.record(account, 'role_card.version', cardId, { version });
    return {
      id: cardId,
      currentVersion: version,
      version: {
        id: versionId,
        version,
        goal: body.goal ?? '',
        process: body.process ?? '',
        inputs: body.inputs ?? '',
        outputs: body.outputs ?? '',
        artifactSpecs,
        agentProfile: body.agentProfile ?? null,
      },
    };
  }
}

@Controller('role-cards')
export class RoleCardsController {
  constructor(private readonly cards: RoleCardService) {}

  @Get()
  list(): Promise<any[]> {
    return this.cards.list();
  }

  @Post()
  create(@Req() request: { account: Account }, @Body() body: CardBody): Promise<any> {
    return this.cards.create(request.account, body);
  }

  @Post(':id/versions')
  addVersion(
    @Req() request: { account: Account },
    @Param('id') id: string,
    @Body() body: CardBody,
  ): Promise<any> {
    return this.cards.addVersion(request.account, id, body);
  }
}

@Module({
  controllers: [RoleCardsController],
  providers: [RoleCardService],
  exports: [RoleCardService],
})
export class RoleCardsModule {}
