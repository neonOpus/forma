import {
  CallArg,
  CallExpr,
  Diagnostic,
  Expr,
  FnParam,
  Program,
  RangeSpec,
  Span,
  Statement,
} from './ast';
import { Token, TokenType, tokenize } from './lexer';

export interface ParseResult {
  program: Program;
  diagnostics: Diagnostic[];
}

export function parseForma(source: string): ParseResult {
  const { tokens, errors } = tokenize(source);
  const diagnostics: Diagnostic[] = errors.map((e) => ({
    message: e.message,
    span: e.span,
    severity: 'error',
  }));

  let pos = 0;

  const peek = (offset = 0): Token => {
    const idx = pos + offset;
    return idx < tokens.length ? tokens[idx] : tokens[tokens.length - 1];
  };

  const peekNonNewline = (offset = 0): Token => {
    let k = 0;
    let seen = 0;
    while (pos + k < tokens.length) {
      const t = tokens[pos + k];
      if (t.type !== 'NEWLINE') {
        if (seen === offset) return t;
        seen++;
      }
      k++;
    }
    return tokens[tokens.length - 1];
  };

  const skipNewlines = () => {
    while (peek().type === 'NEWLINE' || peek().type === 'SEMI') {
      pos++;
    }
  };

  const advance = (): Token => {
    const t = peek();
    if (pos < tokens.length - 1) pos++;
    return t;
  };

  const match = (type: TokenType, value?: string): Token | null => {
    const t = peek();
    if (t.type === type && (value === undefined || t.value === value)) {
      return advance();
    }
    return null;
  };

  const expect = (type: TokenType, message: string, value?: string): Token => {
    const t = peek();
    if (t.type === type && (value === undefined || t.value === value)) {
      return advance();
    }
    diagnostics.push({ message, span: t.span, severity: 'error' });
    return t;
  };

  const mergeSpan = (a: Span, b: Span): Span => ({
    start: a.start,
    end: b.end,
    line: a.line,
    col: a.col,
  });

  function parseProgram(): Program {
    const statements: Statement[] = [];
    skipNewlines();
    const startSpan = peek().span;

    while (peek().type !== 'EOF') {
      const beforePos = pos;
      try {
        // Gracefully consume top-level `import "..." [as ident]` directives without syntax errors
        if (
          peek().type === 'IDENT' &&
          peek().value === 'import' &&
          peek(1).type === 'STRING'
        ) {
          advance(); // 'import'
          advance(); // specifier string
          if (peek().type === 'IDENT' && peek().value === 'as') {
            advance(); // 'as'
            expect('IDENT', 'Expected alias identifier after "as" in import statement');
          }
          skipNewlines();
          continue;
        }
        const stmt = parseStatement();
        if (stmt) statements.push(stmt);
      } catch (err) {
        diagnostics.push({
          message: err instanceof Error ? err.message : String(err),
          span: peek().span,
          severity: 'error',
        });
        // Recover to next newline
        while (peek().type !== 'NEWLINE' && peek().type !== 'EOF') advance();
      }
      if (pos === beforePos && peek().type !== 'EOF') {
        advance();
      }
      skipNewlines();
    }

    const endSpan = statements.length > 0 ? statements[statements.length - 1].span : startSpan;
    return {
      type: 'Program',
      statements,
      span: mergeSpan(startSpan, endSpan),
    };
  }

  function parseStatement(): Statement {
    const t = peek();

    if (t.type === 'KEYWORD' && t.value === 'param') {
      return parseParamDecl();
    }
    if (t.type === 'KEYWORD' && t.value === 'let') {
      return parseLetDecl();
    }
    if (t.type === 'KEYWORD' && t.value === 'part') {
      return parsePartDecl();
    }
    if (t.type === 'KEYWORD' && t.value === 'fn') {
      return parseFnDecl();
    }

    const expr = parseExpr();
    return {
      type: 'ExprStmt',
      expr,
      span: expr.span,
    };
  }

  function parseParamDecl(): Statement {
    const kw = advance(); // 'param'
    const nameTok = expect('IDENT', 'Expected parameter name after "param"');
    expect('EQ', 'Expected "=" in parameter declaration');
    const value = parseExpr();

    let range: RangeSpec | undefined;
    let endSpan = value.span;

    // Optional range spec: [min..max] or [min..max, step: 1mm]
    if (peek().type === 'LBRACKET') {
      const lb = advance();
      const min = parseExpr();
      expect('DOTDOT', 'Expected ".." in parameter range');
      const max = parseExpr();
      let step: Expr | undefined;
      if (match('COMMA')) {
        if (peek().type === 'IDENT' && peek().value === 'step' && peek(1).type === 'COLON') {
          advance();
          advance();
        }
        step = parseExpr();
      }
      const rb = expect('RBRACKET', 'Expected "]" to close parameter range');
      range = { min, max, step, span: mergeSpan(lb.span, rb.span) };
      endSpan = rb.span;
    }

    return {
      type: 'ParamDecl',
      name: nameTok.value,
      nameSpan: nameTok.span,
      value,
      range,
      span: mergeSpan(kw.span, endSpan),
    };
  }

  function parseLetDecl(): Statement {
    const kw = advance(); // 'let'
    const nameTok = expect('IDENT', 'Expected variable name after "let"');
    expect('EQ', 'Expected "=" in let declaration');
    const value = parseExpr();
    return {
      type: 'LetDecl',
      name: nameTok.value,
      nameSpan: nameTok.span,
      value,
      span: mergeSpan(kw.span, value.span),
    };
  }

  function parsePartDecl(): Statement {
    const kw = advance(); // 'part'
    const nameTok = expect('IDENT', 'Expected part name after "part"');
    expect('EQ', 'Expected "=" in part declaration');
    const value = parseExpr();
    return {
      type: 'PartDecl',
      name: nameTok.value,
      nameSpan: nameTok.span,
      value,
      span: mergeSpan(kw.span, value.span),
    };
  }

  function parseFnDecl(): Statement {
    const kw = advance(); // 'fn'
    const nameTok = expect('IDENT', 'Expected function name after "fn"');
    expect('LPAREN', 'Expected "(" after function name');
    const params: FnParam[] = [];
    skipNewlines();
    while (peek().type !== 'RPAREN' && peek().type !== 'EOF') {
      const pName = expect('IDENT', 'Expected parameter name');
      let defaultValue: Expr | undefined;
      let pEnd = pName.span;
      if (match('EQ')) {
        defaultValue = parseExpr();
        pEnd = defaultValue.span;
      }
      params.push({ name: pName.value, defaultValue, span: mergeSpan(pName.span, pEnd) });
      skipNewlines();
      if (!match('COMMA')) break;
      skipNewlines();
    }
    expect('RPAREN', 'Expected ")" after function parameters');
    skipNewlines();
    const { stmts, endSpan } = parseBlockStatements();
    return {
      type: 'FnDecl',
      name: nameTok.value,
      params,
      body: stmts,
      span: mergeSpan(kw.span, endSpan),
    };
  }

  function parseBlockStatements(): { stmts: Statement[]; startSpan: Span; endSpan: Span } {
    const lb = expect('LBRACE', 'Expected "{"');
    const stmts: Statement[] = [];
    skipNewlines();
    while (peek().type !== 'RBRACE' && peek().type !== 'EOF') {
      const before = pos;
      stmts.push(parseStatement());
      if (pos === before) advance();
      skipNewlines();
    }
    const rb = expect('RBRACE', 'Expected "}"');
    return { stmts, startSpan: lb.span, endSpan: rb.span };
  }

  function parseExpr(): Expr {
    return parsePipe();
  }

  function parsePipe(): Expr {
    let left = parseOr();

    while (true) {
      // Allow pipes on the next line (multiline fluent style!)
      const nextTok = peekNonNewline(0);
      if (nextTok.type !== 'PIPE') break;

      while (peek().type === 'NEWLINE') advance();
      advance(); // consume '|>'
      while (peek().type === 'NEWLINE') advance();

      const right = parsePrimary();
      if (right.type !== 'CallExpr') {
        diagnostics.push({
          message: 'Right-hand side of "|>" must be a function call (e.g., fillet(r: 2mm))',
          span: right.span,
          severity: 'error',
        });
        break;
      }

      left = {
        type: 'PipeExpr',
        left,
        right,
        span: mergeSpan(left.span, right.span),
      };
    }

    return left;
  }

  function parseOr(): Expr {
    let left = parseAnd();
    while (match('OR')) {
      const right = parseAnd();
      left = { type: 'BinaryExpr', op: '||', left, right, span: mergeSpan(left.span, right.span) };
    }
    return left;
  }

  function parseAnd(): Expr {
    let left = parseEquality();
    while (match('AND')) {
      const right = parseEquality();
      left = { type: 'BinaryExpr', op: '&&', left, right, span: mergeSpan(left.span, right.span) };
    }
    return left;
  }

  function parseEquality(): Expr {
    let left = parseComparison();
    while (peek().type === 'EQEQ' || peek().type === 'NEQ') {
      const op = advance().value as '==' | '!=';
      const right = parseComparison();
      left = { type: 'BinaryExpr', op, left, right, span: mergeSpan(left.span, right.span) };
    }
    return left;
  }

  function parseComparison(): Expr {
    let left = parseAddSub();
    while (
      peek().type === 'LT' ||
      peek().type === 'LTE' ||
      peek().type === 'GT' ||
      peek().type === 'GTE'
    ) {
      const op = advance().value as '<' | '<=' | '>' | '>=';
      const right = parseAddSub();
      left = { type: 'BinaryExpr', op, left, right, span: mergeSpan(left.span, right.span) };
    }
    return left;
  }

  function parseAddSub(): Expr {
    let left = parseMulDiv();
    while (peek().type === 'PLUS' || peek().type === 'MINUS') {
      const op = advance().value as '+' | '-';
      const right = parseMulDiv();
      left = { type: 'BinaryExpr', op, left, right, span: mergeSpan(left.span, right.span) };
    }
    return left;
  }

  function parseMulDiv(): Expr {
    let left = parsePow();
    while (peek().type === 'STAR' || peek().type === 'SLASH' || peek().type === 'PERCENT') {
      const op = advance().value as '*' | '/' | '%';
      const right = parsePow();
      left = { type: 'BinaryExpr', op, left, right, span: mergeSpan(left.span, right.span) };
    }
    return left;
  }

  function parsePow(): Expr {
    let left = parseUnary();
    if (match('CARET')) {
      const right = parsePow();
      left = { type: 'BinaryExpr', op: '^', left, right, span: mergeSpan(left.span, right.span) };
    }
    return left;
  }

  function parseUnary(): Expr {
    if (peek().type === 'MINUS' || peek().type === 'BANG') {
      const tok = advance();
      const operand = parseUnary();
      return {
        type: 'UnaryExpr',
        op: tok.value as '-' | '!',
        operand,
        span: mergeSpan(tok.span, operand.span),
      };
    }
    return parsePostfix();
  }

  function parsePostfix(): Expr {
    let expr = parsePrimary();
    while (match('DOT')) {
      const prop = expect('IDENT', 'Expected property name after "."');
      expr = {
        type: 'MemberExpr',
        object: expr,
        property: prop.value,
        span: mergeSpan(expr.span, prop.span),
      };
    }
    return expr;
  }

  function parsePrimary(): Expr {
    const t = peek();

    if (t.type === 'NUMBER') {
      advance();
      return {
        type: 'NumberLiteral',
        raw: t.value + (t.unit ?? ''),
        value: parseFloat(t.value),
        unit: t.unit ?? null,
        span: t.span,
      };
    }

    if (t.type === 'STRING') {
      advance();
      return { type: 'StringLiteral', value: t.value, span: t.span };
    }

    if (t.type === 'KEYWORD' && (t.value === 'true' || t.value === 'false')) {
      advance();
      return { type: 'BoolLiteral', value: t.value === 'true', span: t.span };
    }

    // Topological selector: @face(3) or @edge(12)
    if (t.type === 'AT') {
      const atTok = advance();
      const kindTok = expect('IDENT', 'Expected "face" or "edge" after "@"');
      expect('LPAREN', 'Expected "(" after selector kind');
      const idxTok = expect('NUMBER', 'Expected numeric index in selector');
      const rp = expect('RPAREN', 'Expected ")" after selector index');
      const kind = kindTok.value === 'face' ? 'face' : 'edge';
      if (kindTok.value !== 'face' && kindTok.value !== 'edge') {
        diagnostics.push({
          message: `Unknown selector "@${kindTok.value}". Expected @face(n) or @edge(n).`,
          span: kindTok.span,
          severity: 'error',
        });
      }
      return {
        type: 'SelectorExpr',
        kind,
        index: Math.round(parseFloat(idxTok.value) || 0),
        span: mergeSpan(atTok.span, rp.span),
      };
    }

    // Parenthesized expression (expand span to include enclosing parentheses)
    if (t.type === 'LPAREN') {
      const lp = advance();
      skipNewlines();
      const inner = parseExpr();
      skipNewlines();
      const rp = expect('RPAREN', 'Expected ")"');
      const endSpan = rp.type === 'RPAREN' ? rp.span : inner.span;
      return {
        ...inner,
        span: mergeSpan(lp.span, endSpan),
      };
    }

    // Array literal
    if (t.type === 'LBRACKET') {
      const lb = advance();
      const elements: Expr[] = [];
      skipNewlines();
      while (peek().type !== 'RBRACKET' && peek().type !== 'EOF') {
        elements.push(parseExpr());
        skipNewlines();
        if (!match('COMMA')) break;
        skipNewlines();
      }
      const rb = expect('RBRACKET', 'Expected "]"');
      return { type: 'ArrayExpr', elements, span: mergeSpan(lb.span, rb.span) };
    }

    // If expression
    if (t.type === 'KEYWORD' && t.value === 'if') {
      const kw = advance();
      const condition = parseExpr();
      skipNewlines();
      const cons = parseBlockStatements();
      let alternate: Statement[] | undefined;
      let endSpan = cons.endSpan;
      if (peekNonNewline(0).type === 'KEYWORD' && peekNonNewline(0).value === 'else') {
        skipNewlines();
        advance(); // else
        skipNewlines();
        if (peek().type === 'KEYWORD' && peek().value === 'if') {
          const nestedIf = parsePrimary();
          alternate = [
            {
              type: 'ExprStmt',
              expr: nestedIf,
              span: nestedIf.span,
            },
          ];
          endSpan = nestedIf.span;
        } else {
          const alt = parseBlockStatements();
          alternate = alt.stmts;
          endSpan = alt.endSpan;
        }
      }
      return {
        type: 'IfExpr',
        condition,
        consequent: cons.stmts,
        alternate,
        span: mergeSpan(kw.span, endSpan),
      };
    }

    // For expression: for i in 0..6 { ... }
    if (t.type === 'KEYWORD' && t.value === 'for') {
      const kw = advance();
      const varTok = expect('IDENT', 'Expected loop variable name');
      expect('KEYWORD', 'Expected "in" in for loop', 'in');
      const startExpr = parseExpr();
      expect('DOTDOT', 'Expected ".." in for loop range');
      const endExpr = parseExpr();
      skipNewlines();
      const body = parseBlockStatements();
      return {
        type: 'ForExpr',
        variable: varTok.value,
        start: startExpr,
        end: endExpr,
        body: body.stmts,
        span: mergeSpan(kw.span, body.endSpan),
      };
    }

    // Block expression
    if (t.type === 'LBRACE') {
      const blk = parseBlockStatements();
      return {
        type: 'BlockExpr',
        statements: blk.stmts,
        span: mergeSpan(blk.startSpan, blk.endSpan),
      };
    }

    // Identifier or function call
    if (t.type === 'IDENT') {
      const ident = advance();
      if (peek().type === 'LPAREN') {
        return parseCallExpr(ident);
      }
      return { type: 'IdentExpr', name: ident.value, span: ident.span };
    }

    diagnostics.push({
      message: `Unexpected token "${t.value || t.type}"`,
      span: t.span,
      severity: 'error',
    });
    advance();
    return { type: 'NumberLiteral', raw: '0', value: 0, unit: null, span: t.span };
  }

  function parseCallExpr(ident: Token): CallExpr {
    advance(); // '('
    const args: CallArg[] = [];
    skipNewlines();

    while (peek().type !== 'RPAREN' && peek().type !== 'EOF') {
      if (peek().type === 'IDENT' && peek(1).type === 'COLON') {
        const nameTok = advance();
        advance(); // ':'
        const val = parseExpr();
        args.push({
          name: nameTok.value,
          nameSpan: nameTok.span,
          value: val,
          span: mergeSpan(nameTok.span, val.span),
        });
      } else {
        const val = parseExpr();
        args.push({ value: val, span: val.span });
      }
      skipNewlines();
      if (!match('COMMA')) break;
      skipNewlines();
    }

    const rp = expect('RPAREN', `Expected ")" after arguments to ${ident.value}`);
    return {
      type: 'CallExpr',
      callee: ident.value,
      calleeSpan: ident.span,
      args,
      span: mergeSpan(ident.span, rp.span),
    };
  }

  return { program: parseProgram(), diagnostics };
}
