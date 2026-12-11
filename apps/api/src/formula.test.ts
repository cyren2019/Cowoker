import { describe, expect, it } from 'vitest';
import {
  FormulaError,
  evaluateFormula,
  parseFormula,
  type FormulaScalar,
} from './formula';

const evaluate = (
  source: string,
  resolve: (path: string[]) => FormulaScalar = () => {
    throw new FormulaError('unexpected variable');
  },
): FormulaScalar => evaluateFormula(parseFormula(source), resolve);

describe('restricted formula', () => {
  it('evaluates arithmetic with operator precedence and parentheses', () => {
    expect(evaluate('1 + 2 * 3')).toBe(7);
    expect(evaluate('(1 + 2) * 3')).toBe(9);
    expect(evaluate('10 / 4')).toBe(2.5);
    expect(evaluate('10 % 4')).toBe(2);
    expect(evaluate('-3 + 1')).toBe(-2);
    expect(evaluate('2 * (3 - 1) + 4 / 2')).toBe(6);
  });

  it('evaluates comparisons and string equality', () => {
    expect(evaluate('2 < 3 && 3 <= 3')).toBe(true);
    expect(evaluate('4 > 5 || 1 != 2')).toBe(true);
    expect(evaluate('"ok" == "ok"')).toBe(true);
    expect(evaluate('"ok" != "bad"')).toBe(true);
    expect(evaluate('1 == 1.0')).toBe(true);
  });

  it('evaluates boolean operators without truthiness coercion', () => {
    expect(evaluate('true && !false')).toBe(true);
    expect(evaluate('(1 < 2) || false')).toBe(true);
  });

  it('resolves namespace paths through the resolver', () => {
    const values: Record<string, FormulaScalar> = {
      'nodes.gate.status': 'done',
      'nodes.gate.round': 2,
      'nodes.gate.assignee': 'member-1',
      'nodes.calc.result.score': 82,
      'nodes.n-abc123.status': 'done',
      'env.minScore': 60,
    };
    const resolve = (path: string[]): FormulaScalar => values[path.join('.')];
    const ast = parseFormula(
      'nodes.gate.status == "done" && nodes.calc.result.score >= env.minScore && nodes.gate.round == 2',
    );

    expect(evaluateFormula(ast, resolve)).toBe(true);
    expect(evaluateFormula(parseFormula('nodes.n-abc123.status == "done"'), resolve)).toBe(true);
  });

  it('allows subtraction without whitespace after a path', () => {
    const resolve = (path: string[]): FormulaScalar => {
      const name = path.join('.');
      if (name === 'nodes.calc.result.score') return 82;
      if (name === 'nodes.a.round') return 3;
      return 0;
    };

    expect(
      evaluateFormula(parseFormula('nodes.calc.result.score-1 == 81'), resolve),
    ).toBe(true);
    expect(evaluateFormula(parseFormula('nodes.a.round-1 == 2'), resolve)).toBe(true);
  });

  it('short-circuits boolean operators so a guard can skip an optional variable', () => {
    expect(evaluate('false && nodes.missing.status == "done"')).toBe(false);
    expect(evaluate('true || nodes.missing.status == "done"')).toBe(true);
  });

  it('uses string equality for verdict-style branches', () => {
    const values: Record<string, FormulaScalar> = { 'nodes.review.result.verdict': 'pass' };
    const resolve = (path: string[]): FormulaScalar => values[path.join('.')];

    expect(evaluateFormula(parseFormula('nodes.review.result.verdict == "pass"'), resolve)).toBe(
      true,
    );
  });

  it.each([
    ['abs(1)', '函数调用'],
    ['nodes.calc.result.value(1)', '函数调用'],
    ['nodes.a.status = "done"', '赋值'],
    ['x = 1', '赋值'],
    ['nodes.a.result["value"]', '访问器'],
    ['nodes.a?.status', '访问器'],
    ['"abc".length', '访问器'],
  ])('rejects forbidden syntax: %s', (source, hint) => {
    expect(() => parseFormula(source)).toThrow(FormulaError);
    expect(() => parseFormula(source)).toThrow(hint);
  });

  it.each([
    ['1 == "1"', '类型不匹配'],
    ['"a" < 3', '类型不匹配'],
    ['"a" < "b"', '类型不匹配'],
    ['true + 1', '类型不匹配'],
    ['!1', '类型不匹配'],
    ['1 && true', '类型不匹配'],
    ['true && 1', '类型不匹配'],
    ['1 / 0', '除数'],
  ])('rejects type mismatch and invalid arithmetic: %s', (source) => {
    expect(() => evaluate(source)).toThrow(FormulaError);
  });

  it('rejects values resolved as non-scalars', () => {
    const resolve = (): FormulaScalar => ({ nested: true }) as unknown as FormulaScalar;
    expect(() => evaluateFormula(parseFormula('nodes.a.status == "done"'), resolve)).toThrow(
      FormulaError,
    );
  });

  it.each([
    'nodes.a',
    'nodes.a.unknown',
    'nodes.a.result',
    'env',
    'env.a.b',
    'other.a',
    'nodes.a.status.length',
  ])('rejects paths outside the variable namespace: %s', (source) => {
    expect(() => parseFormula(source)).toThrow(FormulaError);
  });

  it('reports the source position of a syntax error', () => {
    expect(() => parseFormula('1 +')).toThrow(/第 4 个字符/);
  });
});