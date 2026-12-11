import { BadRequestException } from '@nestjs/common';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BranchConfigError,
  BranchError,
  DECISION_FILE,
  evaluateBranchNode,
  parseBranchNodeConfig,
  writeDecisionArtifact,
  type BranchDecision,
} from './branch';
import { applyEvent, createRun, type RunState } from './engine';
import { validateGraph, type GraphNode } from './projects';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const branchNode = (extra: Record<string, unknown> = {}): GraphNode => ({
  id: 'gate',
  type: 'branch',
  deps: ['calc'],
  mode: 'formula',
  formula: 'nodes.calc.result.score >= env.minScore',
  branchMap: { pass: 'left', fail: 'right' },
  branches: ['left', 'right'],
  env: { minScore: 60 },
  ...extra,
});

const graph: { nodes: GraphNode[] } = {
  nodes: [
    { id: 'start', type: 'agent', deps: [] },
    { id: 'calc', type: 'tool', deps: ['start'] },
    branchNode(),
    { id: 'left', type: 'agent', deps: ['gate'], name: '通过' },
    { id: 'right', type: 'agent', deps: ['gate'], name: '不通过' },
    { id: 'join', type: 'human', deps: ['left', 'right'] },
  ],
};

function stateWithResult(score: unknown, extra: Record<string, unknown> = {}): RunState {
  let state = createRun({ runId: 'r1', projectId: 'p1', pipeline: graph as any });
  for (const id of ['start', 'calc']) {
    state = applyEvent(state, { id: `start-${id}`, type: 'node.start', nodeId: id });
    state = applyEvent(state, {
      id: `done-${id}`,
      type: 'node.done',
      nodeId: id,
      result: id === 'calc' ? { score } : undefined,
      ...(id === 'calc' ? extra : {}),
    });
  }
  return state;
}

describe('branch node config', () => {
  it('accepts a formula, both mapped targets and scalar env constants', () => {
    const config = parseBranchNodeConfig(branchNode());
    expect(config).toEqual({
      formula: 'nodes.calc.result.score >= env.minScore',
      branchMap: { pass: 'left', fail: 'right' },
      env: { minScore: 60 },
    });
  });

  it('accepts true/false as aliases for pass/fail', () => {
    const config = parseBranchNodeConfig(
      branchNode({ branchMap: { true: 'left', false: 'right' } }),
    );
    expect(config.branchMap).toEqual({ pass: 'left', fail: 'right' });
  });

  it.each([
    [{ formula: '' }, /公式/],
    [{ formula: 'nodes.calc.result.score >' }, /公式无法解析/],
    [{ formula: 'abs(1)' }, /函数调用/],
    [{ formula: 'nodes.a.status = "done"' }, /赋值/],
    [{ formula: 'nodes.a.result["x"]' }, /访问器/],
    [{ branchMap: { pass: 'left' } }, /fail/],
    [{ branchMap: { pass: 'left', fail: 'left' } }, /不同/],
    [{ branchMap: { pass: 'left', fail: 'right', maybe: 'x' } }, /只支持/],
    [{ env: { min: { nested: true } } }, /env/],
    [{ env: { 'min-score': 60 } }, /env/],
    [{ mode: 'agent' }, /agent/],
  ])('rejects invalid config: %j', (patch, hint) => {
    expect(() => parseBranchNodeConfig(branchNode(patch))).toThrow(BranchConfigError);
    expect(() => parseBranchNodeConfig(branchNode(patch))).toThrow(hint);
  });
});

describe('branch evaluation', () => {
  it('selects the pass branch and explains the verdict', () => {
    const state = stateWithResult(82);
    const decision = evaluateBranchNode({ node: graph.nodes[2], graph, state });

    expect(decision).toMatchObject({
      pass: true,
      selected: 'left',
      formula: 'nodes.calc.result.score >= env.minScore',
    });
    expect(decision.reason).toContain('left');
  });

  it('selects the fail branch for a false verdict', () => {
    const state = stateWithResult(41);
    const decision = evaluateBranchNode({ node: graph.nodes[2], graph, state });

    expect(decision.pass).toBe(false);
    expect(decision.selected).toBe('right');
  });

  it('reads status, round and assignee from the run namespace', () => {
    const state = stateWithResult(82);
    state.nodes.calc.round = 2;
    const human: GraphNode = { id: 'join', type: 'human', deps: ['left', 'right'], assigneeId: 'member-1' };
    const graphWithHuman = { nodes: [...graph.nodes.filter((node) => node.id !== 'join'), human] };
    const node = branchNode({
      formula:
        'nodes.calc.status == "done" && nodes.calc.round == 2 && nodes.join.assignee == "member-1"',
    });

    const decision = evaluateBranchNode({ node, graph: graphWithHuman, state });
    expect(decision.pass).toBe(true);
  });

  it('walks JSON arrays in a tool result', () => {
    const state = stateWithResult(82);
    state.nodes.calc.result = { items: [{ score: 12 }] };
    const node = branchNode({ formula: 'nodes.calc.result.items.0.score >= 10' });

    expect(evaluateBranchNode({ node, graph, state }).pass).toBe(true);
  });

  it('does not resolve inherited env keys', () => {
    const state = stateWithResult(82);
    const node = branchNode({ formula: 'env.toString == "x"' });

    expect(() => evaluateBranchNode({ node, graph, state })).toThrow(/变量缺失：env\.toString/);
  });

  it('fails readably when a variable is missing', () => {
    const state = stateWithResult(82);
    state.nodes.calc.result = undefined;
    const node = branchNode({ formula: 'nodes.calc.result.score >= 60' });

    expect(() => evaluateBranchNode({ node, graph, state })).toThrow(BranchError);
    expect(() => evaluateBranchNode({ node, graph, state })).toThrow(/变量缺失/);
  });

  it('fails when result is read from a non-tool node', () => {
    const state = stateWithResult(82);
    const node = branchNode({ formula: 'nodes.start.result.score >= 60' });

    expect(() => evaluateBranchNode({ node, graph, state })).toThrow(/不是工具节点/);
  });

  it('fails when the formula does not produce a boolean', () => {
    const state = stateWithResult(82);
    const node = branchNode({ formula: 'nodes.calc.result.score' });

    expect(() => evaluateBranchNode({ node, graph, state })).toThrow(/布尔值/);
  });

  it('fails on a type mismatch instead of choosing a default branch', () => {
    const state = stateWithResult('82');
    const node = branchNode({ formula: 'nodes.calc.result.score >= 60' });

    expect(() => evaluateBranchNode({ node, graph, state })).toThrow(/类型不匹配/);
  });

  it('writes the decision artifact with pass and reason', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cowoker-decision-'));
    roots.push(root);
    const decision: BranchDecision = {
      pass: false,
      reason: '公式求值为 fail，选择分支 right',
      selected: 'right',
      formula: 'false',
    };

    const file = writeDecisionArtifact(root, decision);

    expect(path.basename(file)).toBe(DECISION_FILE);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      pass: false,
      selected: 'right',
    });
  });
});

describe('branch node in the run engine', () => {
  it('skips the non-selected branch and converges at the join', () => {
    let state = stateWithResult(82);
    expect(state.nodes.gate.status).toBe('ready');

    const decision = evaluateBranchNode({ node: graph.nodes[2], graph, state });
    state = applyEvent(state, { id: 'gate-start', type: 'node.start', nodeId: 'gate' });
    state = applyEvent(state, {
      id: 'gate-done',
      type: 'node.done',
      nodeId: 'gate',
      selected: decision.selected,
    });

    expect(state.nodes.left.status).toBe('ready');
    expect(state.nodes.right.status).toBe('skipped');
    expect(state.nodes.join.status).toBe('blocked');

    state = applyEvent(state, { id: 'left-start', type: 'node.start', nodeId: 'left' });
    state = applyEvent(state, { id: 'left-done', type: 'node.done', nodeId: 'left' });
    expect(state.nodes.join.status).toBe('ready');
  });

  it('fails the node without selecting or skipping a branch', () => {
    let state = stateWithResult(82);
    state.nodes.gate.status = 'running';
    state = applyEvent(state, {
      id: 'gate-fail',
      type: 'node.fail',
      nodeId: 'gate',
      error: '变量缺失：nodes.calc.result.score',
    });

    expect(state.nodes.gate.status).toBe('failed');
    expect(state.nodes.gate.selected).toBeNull();
    expect(state.nodes.left.status).toBe('blocked');
    expect(state.nodes.right.status).toBe('blocked');
    expect(state.status).toBe('awaiting_decision');
  });
});

describe('graph validation for branch nodes', () => {
  const valid = (): { nodes: GraphNode[] } => ({
    nodes: [
      { id: 'start', type: 'agent', deps: [] },
      { id: 'calc', type: 'tool', deps: ['start'], pluginId: 'x', operationId: 'y' },
      {
        id: 'gate',
        type: 'branch',
        deps: ['calc'],
        formula: 'nodes.calc.result.ok == true',
        branchMap: { pass: 'left', fail: 'right' },
        env: {},
      } as GraphNode,
      { id: 'left', type: 'agent', deps: ['gate'] },
      { id: 'right', type: 'agent', deps: ['gate'] },
    ],
  });

  it('accepts a parseable formula and derives the branch targets', () => {
    const result = validateGraph(valid());
    const gate = result.nodes.find((node) => node.id === 'gate')!;

    expect(gate.branches).toEqual(['left', 'right']);
    expect(gate.branchMap).toEqual({ pass: 'left', fail: 'right' });
  });

  it('rejects an unparseable formula at save time', () => {
    const graphInput = valid();
    (graphInput.nodes[2] as any).formula = 'nodes.calc.result.ok ==';
    expect(() => validateGraph(graphInput)).toThrow(BadRequestException);
  });

  it('rejects missing or identical branch targets', () => {
    const missing = valid();
    (missing.nodes[2] as any).branchMap = { pass: 'left', fail: 'gone' };
    expect(() => validateGraph(missing)).toThrow(/分支目标不存在/);

    const same = valid();
    (same.nodes[2] as any).branchMap = { pass: 'left', fail: 'left' };
    expect(() => validateGraph(same)).toThrow(/不同/);
  });

  it('requires each branch target to depend only on the branch node', () => {
    const graphInput = valid();
    graphInput.nodes[4] = { id: 'right', type: 'agent', deps: ['left'] };
    expect(() => validateGraph(graphInput)).toThrow(/必须只依赖/);
  });

  it('rejects a cycle introduced through the mapping', () => {
    const graphInput = valid();
    graphInput.nodes[1] = { ...graphInput.nodes[1], deps: ['gate'] };
    graphInput.nodes[2] = {
      ...(graphInput.nodes[2] as GraphNode),
      deps: ['calc'],
      branchMap: { pass: 'calc', fail: 'right' },
    };
    graphInput.nodes[3] = { id: 'left', type: 'agent', deps: [] };
    expect(() => validateGraph(graphInput)).toThrow(/环/);
  });

  it('rejects an out-edge from a branch node that is not mapped', () => {
    const graphInput = valid();
    graphInput.nodes.push({ id: 'extra', type: 'agent', deps: ['gate'] });
    expect(() => validateGraph(graphInput)).toThrow(/没有映射/);
  });
});