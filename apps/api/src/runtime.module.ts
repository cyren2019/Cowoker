import { Inject, Injectable, Module, type OnModuleDestroy } from '@nestjs/common';
import { AuditService } from './audit';
import {
  createAgentRuntime,
  type AgentRuntime,
} from './agent-runtime';
import { OrphanContainerSweeper } from './container-cleanup';
import { createDockerRunner, type ContainerRunner } from './container-runner';
import { AGENT_RUNTIME, CONTAINER_RUNNER } from './runtime.tokens';

@Injectable()
export class AgentRuntimeLifecycle implements OnModuleDestroy {
  constructor(@Inject(AGENT_RUNTIME) private readonly runtime: AgentRuntime) {}

  async onModuleDestroy(): Promise<void> {
    try {
      await this.runtime.shutdown();
    } catch (error) {
      console.error('[runtime] shutdown:', error);
    }
  }
}

/**
 * Wires the container runner and the selected agent runtime. ContainerRunner
 * is always available so startup orphan cleanup can run even when the local
 * demo uses AGENT_RUNTIME=fake.
 */
@Module({
  providers: [
    {
      provide: CONTAINER_RUNNER,
      useFactory: (): ContainerRunner => createDockerRunner(),
    },
    {
      provide: AGENT_RUNTIME,
      useFactory: (runner: ContainerRunner, audit: AuditService): AgentRuntime =>
        createAgentRuntime({ runner, audit }),
      inject: [CONTAINER_RUNNER, AuditService],
    },
    OrphanContainerSweeper,
    AgentRuntimeLifecycle,
  ],
  exports: [CONTAINER_RUNNER, AGENT_RUNTIME],
})
export class RuntimeModule {}
