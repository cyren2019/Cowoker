import { describe, expect, it } from 'vitest';
import type { PluginOperation } from './plugins';
import { validateGraph } from './projects';
import {
  parseToolNodeConfig,
  ToolNodeConfigError,
  toolPollDelayMs,
  withNodeTimeout,
} from './tool-nodes';

describe('tool node config', () => {
  it('reads the operation binding, static inputs and environment', () => {
    const config = parseToolNodeConfig({
      id: 'sim',
      type: 'tool',
      pluginId: 'openfast.run',
      pluginVersion: '1.2.0',
      operationId: 'run-case',
      inputs: { case: 'DLC-1.1' },
      env: { OMP_NUM_THREADS: '4' },
      timeoutSeconds: 60,
    });

    expect(config).toEqual({
      pluginId: 'openfast.run',
      pluginVersion: '1.2.0',
      operationId: 'run-case',
      inputs: { case: 'DLC-1.1' },
      env: { OMP_NUM_THREADS: '4' },
      timeoutSeconds: 60,
      secrets: {},
    });
  });

  it('defaults optional maps and timeout', () => {
    const config = parseToolNodeConfig({
      id: 'sim',
      type: 'tool',
      pluginId: 'openfast.run',
      operationId: 'run-case',
    });

    expect(config.inputs).toEqual({});
    expect(config.env).toEqual({});
    expect(config.secrets).toEqual({});
    expect(config.timeoutSeconds).toBeUndefined();
  });

  it('rejects a node with no plugin or operation binding', () => {
    expect(() => parseToolNodeConfig({ id: 'sim', type: 'tool' })).toThrow(
      ToolNodeConfigError,
    );
    expect(() =>
      parseToolNodeConfig({ id: 'sim', type: 'tool', pluginId: 'openfast.run' }),
    ).toThrow(/operationId/);
  });

  it('rejects malformed inputs, env, timeout and secrets', () => {
    const base = { id: 'sim', type: 'tool', pluginId: 'p', operationId: 'o' };
    expect(() => parseToolNodeConfig({ ...base, inputs: [] })).toThrow(/inputs/);
    expect(() => parseToolNodeConfig({ ...base, env: { A: 1 } })).toThrow(/env/);
    expect(() => parseToolNodeConfig({ ...base, timeoutSeconds: 0 })).toThrow(/timeout/);
    expect(() => parseToolNodeConfig({ ...base, secrets: { TOKEN: 1 } })).toThrow(
      /secrets/,
    );
  });

  it('overrides the operation timeout with the node timeout', () => {
    const operation: PluginOperation = {
      id: 'run',
      executor: { type: 'http', endpoint: 'https://runner.local/run', timeoutSeconds: 7200 },
      artifacts: [],
      secrets: [],
    };

    expect(withNodeTimeout(operation, undefined).executor.timeoutSeconds).toBe(7200);
    expect(withNodeTimeout(operation, 30).executor.timeoutSeconds).toBe(30);
    expect(withNodeTimeout(operation, 30).executor.endpoint).toBe('https://runner.local/run');
  });
});

describe('graph validation for tool nodes', () => {
  it('accepts a tool node bound to an installed operation shape', () => {
    const graph = validateGraph({
      nodes: [
        {
          id: 'sim',
          type: 'tool',
          pluginId: 'openfast.run',
          operationId: 'run-case',
          inputs: { case: 'DLC-1.1' },
        },
      ],
    });

    expect(graph.nodes[0].type).toBe('tool');
  });

  it('rejects a tool node without a plugin or operation binding', () => {
    expect(() => validateGraph({ nodes: [{ id: 'sim', type: 'tool' }] })).toThrow(
      /工具配置非法/,
    );
    expect(() =>
      validateGraph({ nodes: [{ id: 'sim', type: 'tool', pluginId: 'openfast.run' }] }),
    ).toThrow(/operationId/);
  });
});

describe('external job polling backoff', () => {
  const operation = (pollIntervalMs?: number): PluginOperation => ({
    id: 'run',
    executor: { type: 'http', endpoint: 'https://runner.local/run', pollIntervalMs },
    artifacts: [],
    secrets: [],
  });

  it('starts at the declared poll interval or a 3s default', () => {
    expect(toolPollDelayMs(operation(500))).toBe(500);
    expect(toolPollDelayMs(operation())).toBe(3000);
  });

  it('backs off 1.5x per poll and caps at one minute', () => {
    expect(toolPollDelayMs(operation(500), 500)).toBe(750);
    expect(toolPollDelayMs(operation(500), 40_000)).toBe(60_000);
    expect(toolPollDelayMs(operation(60_000), 60_000)).toBe(60_000);
  });
});
