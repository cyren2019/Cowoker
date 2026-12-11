import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuditModule } from './audit';
import { AuthGuard, AuthModule } from './auth';
import { ProjectCredentialsModule } from './credentials.module';
import { DatabaseModule } from './db';
import { HealthController } from './health';
import { PluginsModule } from './plugins.module';
import { ProjectsModule } from './projects';
import { RoleCardsModule } from './role-cards';
import { RunsModule } from './runs';
import { SharedModule } from './shared';
import { WorkspaceModule } from './workspace';

@Module({
  imports: [
    DatabaseModule,
    AuditModule,
    AuthModule,
    ProjectsModule,
    ProjectCredentialsModule,
    PluginsModule,
    RoleCardsModule,
    SharedModule,
    RunsModule,
    WorkspaceModule,
  ],
  controllers: [HealthController],
  providers: [
    {
      provide: APP_GUARD,
      useClass: AuthGuard,
    },
  ],
})
export class AppModule {}
