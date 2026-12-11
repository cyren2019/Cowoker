import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { RunState } from './engine';
import {
  FormulaError,
  describeType,
  evaluateFormula,
  parseFormula,
  type FormulaScalar,
} from './formula';
import type { GraphNode } from './projects';

export class BranchConfigError extends Error {}

export class BranchError extends Error {}

/** The branch deliverable (v1 spec §5.5): pass verdict plus a readable reason. */
export interface BranchDecision {
  pass: boolean;
  reason: string;
  selected: string;
  formula: string;
}

export const DECISION_FILE = 'decision.json';

/** A boolean verdict mapped to its target node id. */
export interface BranchMap {
  pass: string;
  fail: string;
}

export interface BranchNodeConfig {
  formula: string;
  /** Canonical mapping from the boolean verdict to the branch target. */
  branchMap: BranchMap;
  /** Constants readable as `env.{key}`. */
  env: Record<string, FormulaScalar>;
}

const DECISION_KEYS = new Set(['pass', 'fail', 'true', 'false']);
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new BranchConfigError(`${label} 必须是对象`);
  }
  return value as Record<string, unknown>;
}

function asTarget(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new BranchConfigError(`分支映射的 ${label} 目标必须是非空节点 id`);
  }
  return value.trim();
}

function parseEnv(value: unknown): Record<string, FormulaScalar> {
  const raw = asObject(value, 'env');
  const env: Record<string, FormulaScalar> = {};
  for (const [key, item] of Object.entries(raw)) {
    if (!ENV_KEY_PATTERN.test(key)) {
      throw new BranchConfigError(`env 键非法：${key}（只允许字母、数字与下划线）`);
    }
    if (typeof item === 'string' || typeof item === 'boolean') {
      env[key] = item;
      continue;
    }
    if (typeof item === 'number' && Number.isFinite(item)) {
      env[key] = item;
      continue;
    }
    throw new BranchConfigError(`env.${key} 必须是字符串、数字或布尔值`);
  }
  return env;
}

/** Validates a `branch` node's formula, branch mapping and env constants. */
export function parseBranchNodeConfig(node: unknown): BranchNodeConfig {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    throw new BranchConfigError('判断节点必须是对象');
  }
  const raw = node as Record<string, unknown>;

  if (raw.mode !== undefined && raw.mode !== 'formula') {
    throw new BranchConfigError('判断节点 mode 只支持 formula；agent 评估尚未实现');
  }
  if (typeof raw.formula !== 'string' || !raw.formula.trim()) {
    throw new BranchConfigError('判断节点需要非空公式');
  }
  try {
    parseFormula(raw.formula);
  } catch (error) {
    if (error instanceof FormulaError) {
      throw new BranchConfigError(`公式无法解析：${error.message}`);
    }
    throw error;
  }

  const rawMap = asObject(raw.branchMap, 'branchMap');
  for (const key of Object.keys(rawMap)) {
    if (!DECISION_KEYS.has(key)) {
      throw new BranchConfigError(`分支映射只支持 pass/fail（或 true/false），不支持 ${key}`);
    }
  }
  if (
    rawMap.pass !== undefined &&
    rawMap.true !== undefined &&
    rawMap.pass !== rawMap.true
  ) {
    throw new BranchConfigError('分支映射的 pass 与 true 指向不一致');
  }
  if (
    rawMap.fail !== undefined &&
    rawMap.false !== undefined &&
    rawMap.fail !== rawMap.false
  ) {
    throw new BranchConfigError('分支映射的 fail 与 false 指向不一致');
  }

  const pass = asTarget(rawMap.pass ?? rawMap.true, 'pass');
  const fail = asTarget(rawMap.fail ?? rawMap.false, 'fail');
  if (pass === fail) {
    throw new BranchConfigError('分支映射的 pass 与 fail 必须指向不同分支');
  }

  return {
    formula: raw.formula,
    branchMap: { pass, fail },
    env: parseEnv(raw.env),
  };
}

interface ResolveInput {
  graph: { nodes: GraphNode[] };
  state: RunState;
  env: Record<string, FormulaScalar>;
}

/**
 * Resolves one namespace path (v1 spec §4.4). A missing node, field, tool
 * result or env constant is a readable `BranchError`, never a default value.
 */
export function resolveBranchVariable(parts: string[], input: ResolveInput): FormulaScalar {
  const label = parts.join('.');
  if (parts[0] === 'env') {
    const key = parts[1];
    if (!Object.prototype.hasOwnProperty.call(input.env, key)) {
      throw new BranchError(`变量缺失：env.${key}`);
    }
    return input.env[key];
  }

  const nodeId = parts[1];
  const nodeState = input.state.nodes[nodeId];
  if (!nodeState) throw new BranchError(`变量缺失：${label}（运行中没有该节点）`);
  const graphNode = input.graph.nodes.find((node) => node.id === nodeId);

  switch (parts[2]) {
    case 'status':
      return nodeState.status;
    case 'round':
      return nodeState.round;
    case 'assignee': {
      if (!graphNode) {
        throw new BranchError(`变量缺失：${label}（节点不在流水线中）`);
      }
      const assignee = graphNode.assigneeId;
      if (typeof assignee !== 'string' || !assignee) {
        throw new BranchError(`变量缺失：${label}（节点 ${nodeId} 没有承担者）`);
      }
      return assignee;
    }
    case 'result': {
      if (graphNode?.type !== 'tool') {
        throw new BranchError(`变量缺失：${label}（节点 ${nodeId} 不是工具节点）`);
      }
      const result = nodeState.result;
      if (result === undefined || result === null) {
        throw new BranchError(`变量缺失：${label}（工具节点还没有 JSON 输出）`);
      }
      if (typeof result !== 'object') {
        throw new BranchError(`变量缺失：${label}（工具节点输出不是 JSON 对象或数组）`);
      }

      let current: unknown = result;
      for (const segment of parts.slice(3)) {
        if (current === null || typeof current !== 'object') {
          throw new BranchError(`变量缺失：${label}`);
        }
        if (Array.isArray(current)) {
          const index = Number(segment);
          if (!Number.isInteger(index) || index < 0 || index >= current.length) {
            throw new BranchError(`变量缺失：${label}`);
          }
          current = current[index];
          continue;
        }
        if (!Object.prototype.hasOwnProperty.call(current, segment)) {
          throw new BranchError(`变量缺失：${label}`);
        }
        current = (current as Record<string, unknown>)[segment];
      }
      if (current !== null && typeof current === 'object') {
        throw new BranchError(`变量 ${label} 不是标量（${describeType(current)}）`);
      }
      return current as FormulaScalar;
    }
    default:
      throw new BranchError(`变量缺失：${label}`);
  }
}

/**
 * Evaluates a branch node. The formula must yield a boolean: `true` maps to
 * the `pass` target and `false` to the `fail` target. Unlike the agent mode
 * ticket (#15), formula evaluation is synchronous and needs no session.
 */
export function evaluateBranchNode(input: {
  node: GraphNode;
  graph: { nodes: GraphNode[] };
  state: RunState;
}): BranchDecision {
  const config = parseBranchNodeConfig(input.node);
  let value: FormulaScalar;
  try {
    value = evaluateFormula(parseFormula(config.formula), (parts) =>
      resolveBranchVariable(parts, {
        graph: input.graph,
        state: input.state,
        env: config.env,
      }),
    );
  } catch (error) {
    if (error instanceof BranchError) throw error;
    if (error instanceof FormulaError) {
      throw new BranchError(`公式求值失败：${error.message}`);
    }
    throw error;
  }

  if (typeof value !== 'boolean') {
    throw new BranchError(
      `公式必须返回布尔值（pass/fail），实际得到 ${describeType(value)}`,
    );
  }

  const selected = value ? config.branchMap.pass : config.branchMap.fail;
  return {
    pass: value,
    reason: `公式求值为 ${value ? 'pass' : 'fail'}，选择分支 ${selected}`,
    selected,
    formula: config.formula,
  };
}

/** Writes the branch deliverable into the node's private directory. */
export function writeDecisionArtifact(nodeDir: string, decision: BranchDecision): string {
  mkdirSync(nodeDir, { recursive: true });
  const file = path.join(nodeDir, DECISION_FILE);
  writeFileSync(file, `${JSON.stringify(decision, null, 2)}\n`, 'utf8');
  return file;
}