export interface Span {
  start: number;
  end: number;
  line: number;
  col: number;
}

export interface Diagnostic {
  message: string;
  span: Span;
  severity: 'error' | 'warning';
}

export type UnitKind = 'mm' | 'cm' | 'm' | 'in' | 'ft' | 'deg' | 'rad' | null;

export interface Program {
  type: 'Program';
  statements: Statement[];
  span: Span;
}

export type Statement =
  | ParamDecl
  | LetDecl
  | PartDecl
  | FnDecl
  | ExprStmt;

export interface RangeSpec {
  min: Expr;
  max: Expr;
  step?: Expr;
  span: Span;
}

export interface ParamDecl {
  type: 'ParamDecl';
  name: string;
  nameSpan: Span;
  value: Expr;
  range?: RangeSpec;
  span: Span;
}

export interface LetDecl {
  type: 'LetDecl';
  name: string;
  nameSpan: Span;
  value: Expr;
  span: Span;
}

export interface PartDecl {
  type: 'PartDecl';
  name: string;
  nameSpan: Span;
  value: Expr;
  span: Span;
}

export interface FnParam {
  name: string;
  defaultValue?: Expr;
  span: Span;
}

export interface FnDecl {
  type: 'FnDecl';
  name: string;
  params: FnParam[];
  body: Statement[];
  span: Span;
}

export interface ExprStmt {
  type: 'ExprStmt';
  expr: Expr;
  span: Span;
}

export type Expr =
  | NumberLiteral
  | StringLiteral
  | BoolLiteral
  | IdentExpr
  | SelectorExpr
  | ArrayExpr
  | UnaryExpr
  | BinaryExpr
  | CallExpr
  | PipeExpr
  | MemberExpr
  | IfExpr
  | ForExpr
  | BlockExpr;

export interface NumberLiteral {
  type: 'NumberLiteral';
  raw: string;
  value: number;
  unit: UnitKind;
  span: Span;
}

export interface StringLiteral {
  type: 'StringLiteral';
  value: string;
  span: Span;
}

export interface BoolLiteral {
  type: 'BoolLiteral';
  value: boolean;
  span: Span;
}

export interface IdentExpr {
  type: 'IdentExpr';
  name: string;
  span: Span;
}

export interface SelectorExpr {
  type: 'SelectorExpr';
  kind: 'face' | 'edge';
  index: number;
  span: Span;
}

export interface ArrayExpr {
  type: 'ArrayExpr';
  elements: Expr[];
  span: Span;
}

export interface UnaryExpr {
  type: 'UnaryExpr';
  op: '-' | '!';
  operand: Expr;
  span: Span;
}

export interface BinaryExpr {
  type: 'BinaryExpr';
  op: '+' | '-' | '*' | '/' | '%' | '^' | '==' | '!=' | '<' | '<=' | '>' | '>=' | '&&' | '||';
  left: Expr;
  right: Expr;
  span: Span;
}

export interface CallArg {
  name?: string;
  nameSpan?: Span;
  value: Expr;
  span: Span;
}

export interface CallExpr {
  type: 'CallExpr';
  callee: string;
  calleeSpan: Span;
  args: CallArg[];
  span: Span;
}

export interface PipeExpr {
  type: 'PipeExpr';
  left: Expr;
  right: CallExpr;
  span: Span;
}

export interface MemberExpr {
  type: 'MemberExpr';
  object: Expr;
  property: string;
  span: Span;
}

export interface IfExpr {
  type: 'IfExpr';
  condition: Expr;
  consequent: Statement[];
  alternate?: Statement[];
  span: Span;
}

export interface ForExpr {
  type: 'ForExpr';
  variable: string;
  start: Expr;
  end: Expr;
  body: Statement[];
  span: Span;
}

export interface BlockExpr {
  type: 'BlockExpr';
  statements: Statement[];
  span: Span;
}

/** Convert a unit literal into canonical millimeters (for length) or degrees (for angle). */
export function normalizeUnit(value: number, unit: UnitKind): number {
  switch (unit) {
    case 'mm':
    case 'deg':
    case null:
      return value;
    case 'cm':
      return value * 10;
    case 'm':
      return value * 1000;
    case 'in':
      return value * 25.4;
    case 'ft':
      return value * 304.8;
    case 'rad':
      return (value * 180) / Math.PI;
  }
}

export function formatUnitValue(mmOrDeg: number, unit: UnitKind): string {
  let converted = mmOrDeg;
  switch (unit) {
    case 'cm':
      converted = mmOrDeg / 10;
      break;
    case 'm':
      converted = mmOrDeg / 1000;
      break;
    case 'in':
      converted = mmOrDeg / 25.4;
      break;
    case 'ft':
      converted = mmOrDeg / 304.8;
      break;
    case 'rad':
      converted = (mmOrDeg * Math.PI) / 180;
      break;
    default:
      converted = mmOrDeg;
  }
  const rounded = Math.round(converted * 1000) / 1000;
  return unit ? `${rounded}${unit}` : `${rounded}`;
}
