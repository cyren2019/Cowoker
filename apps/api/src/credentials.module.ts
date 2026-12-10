import {
  Body,
  Controller,
  Delete,
  Get,
  Module,
  Param,
  Put,
  Req,
} from '@nestjs/common';
import type { Account } from './auth';
import {
  CREDENTIAL_REPOSITORY,
  PgCredentialRepository,
  ProjectCredentialsService,
  SECRET_BOX,
  type CredentialSummary,
  type SaveCredentialBody,
} from './credentials';
import { secretBoxFromEnv } from './credentials-crypto';
import { ProjectsModule } from './projects';

@Controller('projects/:projectId/credentials')
export class CredentialsController {
  constructor(private readonly credentials: ProjectCredentialsService) {}

  @Get()
  list(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
  ): Promise<CredentialSummary[]> {
    return this.credentials.list(request.account, projectId);
  }

  @Put(':provider')
  save(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
    @Param('provider') provider: string,
    @Body() body: SaveCredentialBody,
  ): Promise<CredentialSummary> {
    return this.credentials.save(request.account, projectId, provider, body);
  }

  @Delete(':provider')
  async remove(
    @Req() request: { account: Account },
    @Param('projectId') projectId: string,
    @Param('provider') provider: string,
  ): Promise<{ ok: true }> {
    await this.credentials.remove(request.account, projectId, provider);
    return { ok: true };
  }
}

@Module({
  imports: [ProjectsModule],
  controllers: [CredentialsController],
  providers: [
    ProjectCredentialsService,
    { provide: CREDENTIAL_REPOSITORY, useClass: PgCredentialRepository },
    // Missing or malformed COWOKER_SECRET_KEY must reject API startup.
    { provide: SECRET_BOX, useFactory: () => secretBoxFromEnv() },
  ],
  exports: [ProjectCredentialsService],
})
export class ProjectCredentialsModule {}
