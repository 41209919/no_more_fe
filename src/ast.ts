export interface Pos {
  line: number;
  column: number;
}

export interface TypeNode extends Pos {
  kind: "Type";
  name: string;
  optional: boolean;
  array: boolean;
}

export interface ConstraintNode extends Pos {
  kind: "Constraint";
  name: string;
  args: Expr[];
}

export interface FieldDecl extends Pos {
  kind: "Field";
  name: string;
  type: TypeNode;
  isKey: boolean;
  isReadonly: boolean;
  defaultValue: Expr | null;
  constraints: ConstraintNode[];
  note: string;
}

export interface NamedArg extends Pos {
  kind: "NamedArg";
  name: string | null;
  value: Expr;
}

export type Expr =
  | (Pos & { kind: "Lit"; lit: "text" | "num" | "bool" | "null" | "enum"; value: unknown; typeName?: string })
  | (Pos & { kind: "Ident"; name: string })
  | (Pos & { kind: "Member"; object: Expr; name: string })
  | (Pos & { kind: "MethodCall"; object: Expr; name: string; args: NamedArg[] })
  | (Pos & { kind: "Index"; object: Expr; index: Expr })
  | (Pos & { kind: "Call"; callee: string; args: NamedArg[] })
  | (Pos & { kind: "New"; typeName: string; args: NamedArg[] })
  | (Pos & { kind: "Unary"; op: string; operand: Expr })
  | (Pos & { kind: "Binary"; op: string; left: Expr; right: Expr })
  | (Pos & { kind: "Ternary"; cond: Expr; yes: Expr; no: Expr })
  | (Pos & { kind: "Lambda"; params: string[]; body: Expr })
  | (Pos & { kind: "Old"; operand: Expr })
  | (Pos & { kind: "Range"; from: Expr; to: Expr });

export type Stmt =
  | (Pos & { kind: "Let"; name: string; expr: Expr })
  | (Pos & { kind: "Create"; entity: string; expr: Expr })
  | (Pos & { kind: "Remove"; target: Expr })
  | (Pos & { kind: "Set"; path: Expr; expr: Expr })
  | (Pos & { kind: "Fire"; entity: string; transition: string; target: Expr })
  | (Pos & { kind: "Emit"; event: string; args: NamedArg[] })
  | (Pos & { kind: "Toast"; termKey: string })
  | (Pos & { kind: "Goto"; screen: string; args: NamedArg[] })
  | (Pos & { kind: "Assert"; expr: Expr; note: string })
  | (Pos & { kind: "Requires"; expr: Expr; note: string })
  | (Pos & { kind: "Return"; expr: Expr })
  | (Pos & { kind: "If"; cond: Expr; then: Stmt[]; else: Stmt[] })
  | (Pos & { kind: "Each"; varName: string; source: Expr; where: Expr | null; body: Stmt[] })
  | (Pos & { kind: "CallStmt"; callee: string; args: NamedArg[] });

export interface TransitionDecl extends Pos {
  kind: "Transition";
  name: string;
  from: string[];
  to: string;
  guard: Expr | null;
  effects: Stmt[];
  note: string;
}

export interface MachineDecl extends Pos {
  kind: "Machine";
  field: string;
  initial: string;
  states: string[];
  transitions: TransitionDecl[];
}

export interface ScreenElement extends Pos {
  kind: "Show" | "Button" | "Repeat" | "Link";
  // Show
  expr?: Expr;
  // Button / Link
  label?: string;
  call?: CallShape;
  screen?: string;
  // Repeat
  varName?: string;
  source?: Expr;
  elements?: ScreenElement[];
}

export interface CallShape {
  callee: string;
  args: NamedArg[];
}

export interface ScreenDecl extends Pos, Decl {
  kind: "ScreenDecl";
  title: string | null;
  params: FieldDecl[];
  bindings: { name: string; expr: Expr }[];
  fields: FieldDecl[];
  inputs: FieldDecl[];
  elements: ScreenElement[];
  links: { screen: string; call: CallShape | null }[];
}

export interface Decl {
  kind: string;
  name: string;
  note: string;
}

export interface AppDecl extends Pos {
  kind: "AppDecl";
  name: string;
  entry: string | null;
  locales: string[];
  platforms: string[];
  note: string;
}

export interface TypeDecl extends Pos, Decl {
  kind: "TypeDecl";
  members: string[];
  fields: FieldDecl[];
}

export interface EntityDecl extends Pos, Decl {
  kind: "EntityDecl";
  typeName: string;
  collection: boolean;
  optional: boolean;
  machine: MachineDecl | null;
}

export interface ActionDecl extends Pos, Decl {
  kind: "ActionDecl";
  params: FieldDecl[];
  returns: TypeNode | null;
  requires: { expr: Expr; note: string }[];
  effects: Stmt[];
}

export interface RuleDecl extends Pos, Decl {
  kind: "RuleDecl";
  params: FieldDecl[];
  returns: TypeNode;
  body: Expr;
}

export interface EventDecl extends Pos, Decl {
  kind: "EventDecl";
  fields: FieldDecl[];
}

export interface InvariantDecl extends Pos, Decl {
  kind: "InvariantDecl";
  expr: Expr;
}

export interface ScenarioDecl extends Pos, Decl {
  kind: "ScenarioDecl";
  given: Stmt[];
  when: Stmt[];
  then: Expr[];
}

export interface FlowDecl extends Pos, Decl {
  kind: "FlowDecl";
  steps: { kind: "at" | "do" | "note"; ref: string; label: string }[];
}

export interface TermDecl extends Pos, Decl {
  kind: "TermDecl";
  texts: Record<string, string>;
}

export interface Document extends Pos {
  kind: "Document";
  specVersion: string;
  file: string;
  app: AppDecl | null;
  types: TypeDecl[];
  entities: EntityDecl[];
  actions: ActionDecl[];
  rules: RuleDecl[];
  events: EventDecl[];
  screens: ScreenDecl[];
  invariants: InvariantDecl[];
  scenarios: ScenarioDecl[];
  flows: FlowDecl[];
  terms: TermDecl[];
}
