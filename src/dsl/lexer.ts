import { Span, UnitKind } from './ast';

export type TokenType =
  | 'NUMBER'
  | 'STRING'
  | 'IDENT'
  | 'KEYWORD'
  | 'AT'
  | 'PIPE'
  | 'DOTDOT'
  | 'DOT'
  | 'COMMA'
  | 'COLON'
  | 'SEMI'
  | 'LPAREN'
  | 'RPAREN'
  | 'LBRACKET'
  | 'RBRACKET'
  | 'LBRACE'
  | 'RBRACE'
  | 'PLUS'
  | 'MINUS'
  | 'STAR'
  | 'SLASH'
  | 'PERCENT'
  | 'CARET'
  | 'EQ'
  | 'EQEQ'
  | 'NEQ'
  | 'LT'
  | 'LTE'
  | 'GT'
  | 'GTE'
  | 'AND'
  | 'OR'
  | 'BANG'
  | 'NEWLINE'
  | 'EOF';

export interface Token {
  type: TokenType;
  value: string;
  unit?: UnitKind;
  span: Span;
}

const KEYWORDS = new Set([
  'param',
  'let',
  'part',
  'fn',
  'if',
  'else',
  'for',
  'in',
  'true',
  'false',
]);

const UNITS = new Set<Exclude<UnitKind, null>>([
  'mm',
  'cm',
  'm',
  'in',
  'ft',
  'deg',
  'rad',
]);

export function tokenize(source: string): { tokens: Token[]; errors: { message: string; span: Span }[] } {
  const tokens: Token[] = [];
  const errors: { message: string; span: Span }[] = [];

  let i = 0;
  let line = 1;
  let col = 1;
  const len = source.length;

  const advance = () => {
    const ch = source[i++];
    if (ch === '\n') {
      line++;
      col = 1;
    } else {
      col++;
    }
    return ch;
  };

  const peek = (offset = 0) => (i + offset < len ? source[i + offset] : '');

  const isAlpha = (ch: string) => /[a-zA-Z_]/.test(ch);
  const isDigit = (ch: string) => /[0-9]/.test(ch);
  const isAlphaNum = (ch: string) => /[a-zA-Z0-9_]/.test(ch);

  while (i < len) {
    const ch = peek();

    // Spaces and tabs
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      advance();
      continue;
    }

    // Newlines
    if (ch === '\n') {
      const start = i;
      const startLine = line;
      const startCol = col;
      advance();
      tokens.push({
        type: 'NEWLINE',
        value: '\n',
        span: { start, end: i, line: startLine, col: startCol },
      });
      continue;
    }

    // Line comments //
    if (ch === '/' && peek(1) === '/') {
      while (i < len && peek() !== '\n') advance();
      continue;
    }

    // Block comments /* ... */
    if (ch === '/' && peek(1) === '*') {
      const start = i;
      const startLine = line;
      const startCol = col;
      advance();
      advance();
      while (i < len && !(peek() === '*' && peek(1) === '/')) {
        advance();
      }
      if (i >= len) {
        errors.push({
          message: 'Unterminated block comment',
          span: { start, end: i, line: startLine, col: startCol },
        });
      } else {
        advance();
        advance();
      }
      continue;
    }

    const start = i;
    const startLine = line;
    const startCol = col;

    // Numbers with optional scientific notation and unit suffix (e.g., 12.5mm, 45deg, 1e-3, 2.5e+2)
    if (isDigit(ch) || (ch === '.' && isDigit(peek(1)))) {
      let numStr = '';
      while (isDigit(peek())) numStr += advance();
      if (peek() === '.' && isDigit(peek(1))) {
        numStr += advance();
        while (isDigit(peek())) numStr += advance();
      }
      if (
        (peek() === 'e' || peek() === 'E') &&
        (isDigit(peek(1)) ||
          ((peek(1) === '+' || peek(1) === '-') && isDigit(peek(2))))
      ) {
        numStr += advance();
        if (peek() === '+' || peek() === '-') {
          numStr += advance();
        }
        while (isDigit(peek())) numStr += advance();
      }

      // Check for unit suffix immediately following number
      let unit: UnitKind = null;
      if (isAlpha(peek())) {
        let unitCandidate = '';
        let k = 0;
        while (isAlpha(peek(k))) {
          unitCandidate += peek(k);
          k++;
        }
        if (UNITS.has(unitCandidate as Exclude<UnitKind, null>)) {
          unit = unitCandidate as Exclude<UnitKind, null>;
          for (let j = 0; j < k; j++) advance();
        }
      }

      tokens.push({
        type: 'NUMBER',
        value: numStr,
        unit,
        span: { start, end: i, line: startLine, col: startCol },
      });
      continue;
    }

    // Strings
    if (ch === '"' || ch === "'") {
      const quote = advance();
      let str = '';
      while (i < len && peek() !== quote && peek() !== '\n') {
        if (peek() === '\\' && i + 1 < len) {
          advance();
          const esc = advance();
          str += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc;
        } else {
          str += advance();
        }
      }
      if (peek() !== quote) {
        errors.push({
          message: 'Unterminated string literal',
          span: { start, end: i, line: startLine, col: startCol },
        });
      } else {
        advance();
      }
      tokens.push({
        type: 'STRING',
        value: str,
        span: { start, end: i, line: startLine, col: startCol },
      });
      continue;
    }

    // Identifiers and keywords
    if (isAlpha(ch)) {
      let ident = '';
      while (isAlphaNum(peek())) ident += advance();
      tokens.push({
        type: KEYWORDS.has(ident) ? 'KEYWORD' : 'IDENT',
        value: ident,
        span: { start, end: i, line: startLine, col: startCol },
      });
      continue;
    }

    // Two-character operators
    const two = ch + peek(1);
    if (two === '|>') {
      advance();
      advance();
      tokens.push({ type: 'PIPE', value: '|>', span: { start, end: i, line: startLine, col: startCol } });
      continue;
    }
    if (two === '..') {
      advance();
      advance();
      tokens.push({ type: 'DOTDOT', value: '..', span: { start, end: i, line: startLine, col: startCol } });
      continue;
    }
    if (two === '==') {
      advance();
      advance();
      tokens.push({ type: 'EQEQ', value: '==', span: { start, end: i, line: startLine, col: startCol } });
      continue;
    }
    if (two === '!=') {
      advance();
      advance();
      tokens.push({ type: 'NEQ', value: '!=', span: { start, end: i, line: startLine, col: startCol } });
      continue;
    }
    if (two === '<=') {
      advance();
      advance();
      tokens.push({ type: 'LTE', value: '<=', span: { start, end: i, line: startLine, col: startCol } });
      continue;
    }
    if (two === '>=') {
      advance();
      advance();
      tokens.push({ type: 'GTE', value: '>=', span: { start, end: i, line: startLine, col: startCol } });
      continue;
    }
    if (two === '&&') {
      advance();
      advance();
      tokens.push({ type: 'AND', value: '&&', span: { start, end: i, line: startLine, col: startCol } });
      continue;
    }
    if (two === '||') {
      advance();
      advance();
      tokens.push({ type: 'OR', value: '||', span: { start, end: i, line: startLine, col: startCol } });
      continue;
    }

    // Single-character punctuation & operators
    advance();
    const singleMap: Record<string, TokenType> = {
      '@': 'AT',
      '.': 'DOT',
      ',': 'COMMA',
      ':': 'COLON',
      ';': 'SEMI',
      '(': 'LPAREN',
      ')': 'RPAREN',
      '[': 'LBRACKET',
      ']': 'RBRACKET',
      '{': 'LBRACE',
      '}': 'RBRACE',
      '+': 'PLUS',
      '-': 'MINUS',
      '*': 'STAR',
      '/': 'SLASH',
      '%': 'PERCENT',
      '^': 'CARET',
      '=': 'EQ',
      '<': 'LT',
      '>': 'GT',
      '!': 'BANG',
    };

    const mapped = singleMap[ch];
    if (mapped) {
      tokens.push({
        type: mapped,
        value: ch,
        span: { start, end: i, line: startLine, col: startCol },
      });
    } else {
      errors.push({
        message: `Unexpected character '${ch}'`,
        span: { start, end: i, line: startLine, col: startCol },
      });
    }
  }

  tokens.push({
    type: 'EOF',
    value: '',
    span: { start: len, end: len, line, col },
  });

  return { tokens, errors };
}
