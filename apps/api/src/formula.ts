/**
 * Restricted expression evaluator for branch nodes (v1 spec §4.4–4.5).
 *
 * The parser accepts only comparison, boolean, arithmetic and string equality
 * over literals and the fixed variable namespace. It never evaluates JavaScript:
 * there is no `eval`, no function table, and no property access beyond the
 * namespace paths, so I/O, loops and arbitrary calls cannot be expressed.
 */
export class FormulaError extends Error {}

export type FormulaScalar = string | number | boolean;

export function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

export type FormulaAst =
  | { kind: 'literal'; value: FormulaScalar }
  | { kind: 'path'; path: string[] }
  | { kind: 'unary'; op: '!' | '-'; operand: FormulaAst }
  | { kind: 'binary'; op: string; left: FormulaAst; right: FormulaAst };

type TokenKind = 'number' | 'string' | 'ident' | 'op' | 'eof';

interface Token {
  kind: TokenKind;
  value: string | number;
  /** 0-based source offset. */
  pos: number;
  /** 0-based offset just past the token. */
  end: number;
}

const TWO_CHAR_OPERATORS = new Set(['==', '!=', '<=', '>=', '&&', '||']);
const ONE_CHAR_OPERATORS = new Set(['<', '>', '+', '-', '*', '/', '%', '!', '(', ')', '.', '=']);

function isDigit(char: string | undefined): boolean {
  return char !== undefined && char >= '0' && char <= '9';
}

function isIdentStart(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z_]/.test(char);
}

function isIdentPart(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_]/.test(char);
}

function fail(pos: number, message: string): never {
  throw new FormulaError(`公式第 ${pos + 1} 个字符：${message}`);
}

function failAt(token: Token, message: string): never {
  fail(token.pos, message);
}

class Lexer {
  private index = 0;
  private readonly tokens: Token[] = [];

  constructor(private readonly source: string) {}

  tokenize(): Token[] {
    while (this.index < this.source.length) {
      const char = this.source[this.index];
      if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
        this.index += 1;
        continue;
      }
      if (isDigit(char)) {
        this.readNumber();
        continue;
      }
      if (char === "'" || char === '"') {
        this.readString(char);
        continue;
      }
      if (isIdentStart(char)) {
        this.readIdentifier();
        continue;
      }
      this.readOperator();
    }
    this.tokens.push({ kind: 'eof', value: '', pos: this.source.length, end: this.source.length });
    return this.tokens;
  }

  private readNumber(): void {
    const start = this.index;
    while (isDigit(this.source[this.index])) this.index += 1;
    if (this.source[this.index] === '.' && isDigit(this.source[this.index + 1])) {
      this.index += 1;
      while (isDigit(this.source[this.index])) this.index += 1;
    }
    const text = this.source.slice(start, this.index);
    this.tokens.push({ kind: 'number', value: Number(text), pos: start, end: this.index });
  }

  private readString(quote: string): void {
    const start = this.index;
    this.index += 1;
    let value = '';
    while (this.index < this.source.length) {
      const char = this.source[this.index];
      if (char === quote) {
        this.index += 1;
        this.tokens.push({ kind: 'string', value, pos: start, end: this.index });
        return;
      }
      if (char === '\\') {
        const escaped = this.source[this.index + 1];
        if (escaped === undefined) break;
        const mapped: Record<string, string> = {
          n: '\n',
          t: '\t',
          r: '\r',
          '\\': '\\',
          "'": "'",
          '"': '"',
        };
        value += mapped[escaped] ?? escaped;
        this.index += 2;
        continue;
      }
      value += char;
      this.index += 1;
    }
    fail(start, '字符串没有结束引号');
  }

  private readIdentifier(): void {
    const start = this.index;
    this.index += 1;
    while (isIdentPart(this.source[this.index])) this.index += 1;
    this.tokens.push({
      kind: 'ident',
      value: this.source.slice(start, this.index),
      pos: start,
      end: this.index,
    });
  }

  private readOperator(): void {
    const start = this.index;
    const two = this.source.slice(this.index, this.index + 2);
    if (two === '?.') fail(start, '公式不支持访问器（?. 或 []）');
    if (TWO_CHAR_OPERATORS.has(two)) {
      this.tokens.push({ kind: 'op', value: two, pos: start, end: start + 2 });
      this.index += 2;
      return;
    }
    const char = this.source[this.index];
    if (char === '[' || char === ']') fail(start, '公式不支持访问器（?. 或 []）');
    if (char === '?') fail(start, '公式不支持条件表达式');
    if (char === '{' || char === '}') fail(start, '公式不支持对象或数组字面量');
    if (ONE_CHAR_OPERATORS.has(char)) {
      this.tokens.push({ kind: 'op', value: char, pos: start, end: start + 1 });
      this.index += 1;
      return;
    }
    fail(start, `无法识别的字符「${char}」`);
  }
}

const NODE_FIELDS = new Set(['status', 'round', 'assignee']);

/** Namespace shape is fixed at parse time, so a saved formula cannot drift. */
function validatePath(path: string[], pos: number): void {
  const joined = path.join('.');
  if (path[0] === 'env') {
    if (path.length !== 2) {
      fail(pos, `变量路径 ${joined} 非法：env 只接受 env.{key}`);
    }
    return;
  }
  if (path[0] === 'nodes') {
    if (path.length < 3) {
      fail(pos, `变量路径 ${joined} 缺少字段（status、round、assignee 或 result.…）`);
    }
    const field = path[2];
    if (NODE_FIELDS.has(field)) {
      if (path.length !== 3) fail(pos, `变量路径 ${joined} 非法：${field} 没有子字段`);
      return;
    }
    if (field === 'result') {
      if (path.length < 4) fail(pos, `变量路径 ${joined} 需要 result 下的 JSON 字段`);
      return;
    }
    fail(pos, `未知变量字段：${joined}`);
  }
  fail(pos, `未知变量根：${path[0]}`);
}

class Parser {
  private index = 0;

  constructor(private readonly tokens: Token[]) {}

  parse(): FormulaAst {
    if (this.peek().kind === 'eof') fail(0, '公式不能为空');
    const ast = this.parseOr();
    const token = this.peek();
    if (token.kind !== 'eof') this.unexpected(token);
    return ast;
  }

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.index + offset, this.tokens.length - 1)];
  }

  private next(): Token {
    const token = this.peek();
    this.index += 1;
    return token;
  }

  private matchOp(...ops: string[]): string | null {
    const token = this.peek();
    if (token.kind !== 'op') return null;
    if (!ops.includes(String(token.value))) return null;
    this.index += 1;
    return String(token.value);
  }

  private parseOr(): FormulaAst {
    let left = this.parseAnd();
    while (this.matchOp('||')) {
      left = { kind: 'binary', op: '||', left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): FormulaAst {
    let left = this.parseComparison();
    while (this.matchOp('&&')) {
      left = { kind: 'binary', op: '&&', left, right: this.parseComparison() };
    }
    return left;
  }

  private parseComparison(): FormulaAst {
    const left = this.parseAdditive();
    const op = this.matchOp('==', '!=', '<', '<=', '>', '>=');
    if (!op) return left;
    return { kind: 'binary', op, left, right: this.parseAdditive() };
  }

  private parseAdditive(): FormulaAst {
    let left = this.parseMultiplicative();
    for (;;) {
      const op = this.matchOp('+', '-');
      if (!op) return left;
      left = { kind: 'binary', op, left, right: this.parseMultiplicative() };
    }
  }

  private parseMultiplicative(): FormulaAst {
    let left = this.parseUnary();
    for (;;) {
      const op = this.matchOp('*', '/', '%');
      if (!op) return left;
      left = { kind: 'binary', op, left, right: this.parseUnary() };
    }
  }

  private parseUnary(): FormulaAst {
    const op = this.matchOp('!', '-');
    if (op) return { kind: 'unary', op: op as '!' | '-', operand: this.parseUnary() };
    return this.parsePrimary();
  }

  private parsePrimary(): FormulaAst {
    const token = this.next();
    if (token.kind === 'number' || token.kind === 'string') {
      this.rejectPostfix();
      return { kind: 'literal', value: token.value };
    }
    if (token.kind === 'op' && token.value === '(') {
      const inner = this.parseOr();
      const close = this.next();
      if (close.kind !== 'op' || close.value !== ')') failAt(close, '缺少右括号');
      this.rejectPostfix();
      return inner;
    }
    if (token.kind === 'ident') {
      const name = String(token.value);
      if (name === 'true' || name === 'false') {
        this.rejectPostfix();
        return { kind: 'literal', value: name === 'true' };
      }
      return this.parsePath(token);
    }
    this.unexpected(token);
  }

  private parsePath(first: Token): FormulaAst {
    const path = [String(first.value)];
    while (this.peek().kind === 'op' && this.peek().value === '.') {
      this.next();
      // Node ids may contain hyphens (`n-abc123` from the canvas); join only
      // adjacent pieces of the id segment so `nodes.a.round-1` still parses
      // as subtraction rather than a field named `round-1`.
      const allowHyphen = path.length === 1 && path[0] === 'nodes';
      path.push(this.readPathSegment(allowHyphen, path));
    }

    const after = this.peek();
    if (after.kind === 'op' && after.value === '(') {
      failAt(after, '公式不支持函数调用');
    }
    if (after.kind === 'op' && after.value === '=') {
      failAt(after, '公式不支持赋值');
    }
    if (after.kind === 'op' && after.value === '.') {
      failAt(after, '公式不支持访问器（?. 或 []）');
    }

    validatePath(path, first.pos);
    return { kind: 'path', path };
  }

  /** Reads one dotted segment, optionally reassembling a hyphenated node id. */
  private readPathSegment(allowHyphen: boolean, path: string[]): string {
    const token = this.next();
    let text: string;
    if (token.kind === 'ident') {
      text = String(token.value);
    } else if (token.kind === 'number' && Number.isInteger(token.value)) {
      text = String(token.value);
    } else {
      return failAt(token, `变量路径 ${path.join('.')} 后的字段名非法`);
    }
    let end = token.end;

    while (allowHyphen) {
      const next = this.peek();
      if (next.pos !== end) break;
      if (next.kind === 'ident' || (next.kind === 'number' && Number.isInteger(next.value))) {
        // The lexer splits a digit run from following letters (`3f2a`), so
        // adjacent pieces are still one id segment.
        text += String(next.value);
        end = next.end;
        this.index += 1;
        continue;
      }
      if (next.kind === 'op' && next.value === '-') {
        const after = this.peek(1);
        if (after.pos !== next.pos + 1) break;
        if (after.kind === 'ident' || (after.kind === 'number' && Number.isInteger(after.value))) {
          text += `-${String(after.value)}`;
          end = after.end;
          this.index += 2;
          continue;
        }
      }
      break;
    }
    return text;
  }

  private rejectPostfix(): void {
    const after = this.peek();
    if (after.kind === 'op' && (after.value === '(' || after.value === '.' || after.value === '[')) {
      failAt(after, after.value === '(' ? '公式不支持函数调用' : '公式不支持访问器（?. 或 []）');
    }
    if (after.kind === 'op' && after.value === '=') failAt(after, '公式不支持赋值');
  }

  private unexpected(token: Token): never {
    if (token.kind === 'eof') fail(token.pos, '公式意外结束');
    if (token.kind === 'op' && token.value === '=') failAt(token, '公式不支持赋值');
    if (token.kind === 'op' && (token.value === '(' || token.value === '.' || token.value === '[')) {
      failAt(token, '公式不支持访问器或函数调用');
    }
    failAt(token, `无法解析的符号「${String(token.value)}」`);
  }
}

export function parseFormula(source: string): FormulaAst {
  if (typeof source !== 'string' || !source.trim()) {
    throw new FormulaError('公式不能为空');
  }
  return new Parser(new Lexer(source).tokenize()).parse();
}

function requireBoolean(value: FormulaScalar, op: string, side: string): boolean {
  if (typeof value !== 'boolean') {
    throw new FormulaError(`类型不匹配：「${op}」${side}必须是布尔值，实际是 ${describeType(value)}`);
  }
  return value;
}

function requireNumber(value: FormulaScalar, op: string, side: string): number {
  if (typeof value !== 'number') {
    throw new FormulaError(`类型不匹配：「${op}」${side}必须是数字，实际是 ${describeType(value)}`);
  }
  return value;
}

function evaluateBinary(op: string, left: FormulaScalar, right: FormulaScalar): FormulaScalar {
  switch (op) {
    case '==':
    case '!=': {
      if (typeof left !== typeof right) {
        throw new FormulaError(
          `类型不匹配：「${op}」不能比较 ${describeType(left)} 与 ${describeType(right)}`,
        );
      }
      return op === '==' ? left === right : left !== right;
    }
    case '<':
    case '<=':
    case '>':
    case '>=': {
      // Ordering is numeric only; strings support equality alone (§4.5).
      if (typeof left !== 'number' || typeof right !== 'number') {
        throw new FormulaError(
          `类型不匹配：「${op}」不能比较 ${describeType(left)} 与 ${describeType(right)}，排序比较只支持数字`,
        );
      }
      if (op === '<') return left < right;
      if (op === '<=') return left <= right;
      if (op === '>') return left > right;
      return left >= right;
    }
    case '+':
    case '-':
    case '*':
    case '/':
    case '%': {
      const a = requireNumber(left, op, '左侧');
      const b = requireNumber(right, op, '右侧');
      if ((op === '/' || op === '%') && b === 0) {
        throw new FormulaError(`除数不能为 0：「${op}」`);
      }
      if (op === '+') return a + b;
      if (op === '-') return a - b;
      if (op === '*') return a * b;
      if (op === '/') return a / b;
      return a % b;
    }
    default:
      throw new FormulaError(`不支持的运算符：${op}`);
  }
}

function ensureScalar(value: unknown, label: string): FormulaScalar {
  if (
    value === undefined ||
    value === null ||
    (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') ||
    (typeof value === 'number' && !Number.isFinite(value))
  ) {
    throw new FormulaError(`变量 ${label} 不是标量（${describeType(value)}）`);
  }
  return value;
}

/**
 * Evaluates a parsed formula. `resolve` maps a namespace path to its scalar
 * value and owns missing-variable errors; non-scalar results are rejected here.
 */
export function evaluateFormula(
  ast: FormulaAst,
  resolve: (path: string[]) => FormulaScalar,
): FormulaScalar {
  const evaluate = (node: FormulaAst): FormulaScalar => {
    switch (node.kind) {
      case 'literal':
        return node.value;
      case 'path': {
        const label = node.path.join('.');
        let value: FormulaScalar;
        try {
          value = resolve(node.path);
        } catch (error) {
          if (error instanceof FormulaError) throw error;
          throw new FormulaError(
            `变量 ${label} 无法读取：${error instanceof Error ? error.message : String(error)}`,
          );
        }
        return ensureScalar(value, label);
      }
      case 'unary': {
        const operand = evaluate(node.operand);
        if (node.op === '!') return !requireBoolean(operand, '!', '操作数');
        return -requireNumber(operand, '-', '操作数');
      }
      case 'binary': {
        // `&&`/`||` short-circuit like ordinary expressions: a guard may keep
        // an optional tool result out of reach.
        if (node.op === '&&') {
          const left = requireBoolean(evaluate(node.left), '&&', '左侧');
          return left ? requireBoolean(evaluate(node.right), '&&', '右侧') : false;
        }
        if (node.op === '||') {
          const left = requireBoolean(evaluate(node.left), '||', '左侧');
          return left ? true : requireBoolean(evaluate(node.right), '||', '右侧');
        }
        return evaluateBinary(node.op, evaluate(node.left), evaluate(node.right));
      }
    }
  };

  return evaluate(ast);
}