import { CODES, DiagnosticBag } from "./diagnostics.ts";
import { Lexer, type Token } from "./lexer.ts";
import type * as A from "./ast.ts";

class ParseError extends Error {}

/**
 * MIRA v0.1 recursive-descent parser.
 *
 * Declaration words (app/type/entity/action/screen ...) are *contextual*: they are only words
 * with meaning at the head of a production, so they never reserve the name for users. The lexer
 * reserves exactly one set of words - boolean operators and literal keywords.
 */
export function parse(source: string, file: string, diagnostics: DiagnosticBag): A.Document | null {
  const tokens = Lexer.tokenize(source, file, diagnostics);
  const p = new Parser(tokens, file, diagnostics);
  try {
    return p.parseDocument();
  } catch (err) {
    if (err instanceof ParseError) return null;
    throw err;
  }
}

const WORD_OP: Record<string, string> = { and: "&&", or: "||", implies: "=>" };

// higher number === tighter binding
const BIN_PREC: Record<string, number> = {
  "=>": 1,
  "||": 2,
  "&&": 3,
  "==": 4,
  "!=": 4,
  "<": 5,
  "<=": 5,
  ">": 5,
  ">=": 5,
  "+": 6,
  "-": 6,
  "*": 7,
  "/": 7,
  "%": 7,
};

const DECL_WORDS = [
  "app", "type", "entity", "action", "rule", "screen", "event", "invariant", "scenario", "flow", "term",
];

class Parser {
  private i = 0;
  private readonly tokens: Token[];
  private readonly file: string;
  private readonly d: DiagnosticBag;

  // NOTE: explicit field assignments instead of TS parameter properties, because Node runs
  // these modules through strip-only type extraction, which rejects that syntax sugar.
  constructor(tokens: Token[], file: string, d: DiagnosticBag) {
    this.tokens = tokens;
    this.file = file;
    this.d = d;
  }

  // ------------------------------------------------------------------ plumbing
  private peek(): Token {
    return this.tokens[this.i];
  }
  private at(kind: string, value?: string): boolean {
    const t = this.peek();
    return t.kind === kind && (value === undefined || t.value === value);
  }
  private word(w: string): boolean {
    const t = this.peek();
    return (t.kind === "ident" || t.kind === "keyword") && t.value === w;
  }
  private eatWord(w: string): boolean {
    if (this.word(w)) {
      this.i++;
      return true;
    }
    return false;
  }
  private eat(value: string): boolean {
    if (this.at("punct", value)) {
      this.i++;
      return true;
    }
    return false;
  }
  private expect(value: string): Token {
    if (!this.eat(value)) this.fail(`expected ${JSON.stringify(value)}`);
    return this.tokens[this.i - 1];
  }
  private expectWord(w: string): void {
    if (!this.eatWord(w)) this.fail(`expected ${JSON.stringify(w)}`);
  }
  private ident(what = "identifier"): string {
    const t = this.peek();
    if (t.kind !== "ident") this.fail(`expected ${what}, got ${JSON.stringify(t.kind === "eof" ? "<end of file>" : t.value)}`);
    this.i++;
    return String(t.value);
  }
  private str(): string {
    if (!this.at("str")) this.fail("expected a string literal");
    this.i++;
    return String(this.tokens[this.i - 1].value);
  }
  private fail(message: string): never {
    const t = this.peek();
    this.d.error(CODES.PAR_EXPECTED, `${message} (near line ${t.line})`, this.file, t, "see lang/grammar.ebnf for the accepted shape");
    throw new ParseError(message);
  }
  private pos(): A.Pos {
    const t = this.peek();
    return { line: t.line, column: t.column };
  }
  private note(): string {
    const t = this.peek();
    return t.doc ? t.doc.replace(/\s+/g, " ").trim() : "";
  }
  private sep(): void {
    while (this.eat(";"));
  }
  private eofAt(): boolean {
    return this.at("eof");
  }

  // ------------------------------------------------------------------ document
  parseDocument(): A.Document | null {
    const doc: A.Document = {
      kind: "Document",
      ...this.pos(),
      specVersion: "",
      file: this.file,
      app: null,
      types: [],
      entities: [],
      actions: [],
      rules: [],
      events: [],
      screens: [],
      invariants: [],
      scenarios: [],
      flows: [],
      terms: [],
    };

    if (this.word("spec") && this.tokens[this.i + 1]?.kind === "num") {
      this.i++;
      doc.specVersion = String(this.next().value);
      this.sep();
    }

    let declarations = 0;
    while (!this.eofAt()) {
      const before = this.i;
      try {
        this.parseDecl(doc);
        declarations++;
      } catch (err) {
        if (!(err instanceof ParseError)) throw err;
        // resynchronise to the next declaration head so one typo does not cascade
        if (this.i === before) this.i++;
        while (!this.eofAt() && !this.isDeclStart()) {
          if (this.at("punct", "}")) {
            this.i++;
            break;
          }
          this.i++;
        }
      }
      this.sep();
    }
    if (!declarations) {
      this.d.error(CODES.PAR_EMPTY_FILE, "no declarations found", this.file, this.pos());
      return null;
    }
    return doc;
  }

  private next(): Token {
    return this.tokens[this.i++];
  }

  private isDeclStart(): boolean {
    return DECL_WORDS.some((w) => this.word(w));
  }

  private parseDecl(doc: A.Document): void {
    const note = this.note();
    const p = this.pos();
    if (this.eatWord("app")) return this.parseApp(doc, note);
    if (this.eatWord("type")) return this.parseType(doc, note);
    if (this.eatWord("entity")) return this.parseEntity(doc, note);
    if (this.eatWord("action")) return this.parseAction(doc, note);
    if (this.eatWord("rule")) return this.parseRule(doc, note);
    if (this.eatWord("event")) return this.parseEvent(doc, note);
    if (this.eatWord("invariant")) return this.parseInvariant(doc, note);
    if (this.eatWord("scenario")) return this.parseScenario(doc, note);
    if (this.eatWord("flow")) return this.parseFlow(doc, note);
    if (this.eatWord("term")) return this.parseTerm(doc, note);
    if (this.word("screen")) return this.parseScreen(doc, note);
    void p;
    this.fail("expected a declaration (app/type/entity/action/rule/screen/event/invariant/scenario/flow/term)");
  }

  // -------------------------------------------------------------- declarations
  private parseApp(doc: A.Document, note: string): void {
    const p = this.pos();
    const name = this.ident("app name");
    const app: A.AppDecl = { kind: "AppDecl", ...p, name, entry: null, locales: [], platforms: [], note };
    this.expect("{");
    while (!this.eat("}")) {
      if (this.eofAt()) this.fail("unterminated app block");
      const key = this.ident("app option");
      this.expect(":");
      if (key === "entry") app.entry = this.ident("entry screen name");
      else if (key === "locales") app.locales = this.strList();
      else if (key === "platforms") app.platforms = this.identList();
      else this.fail(`unknown app option ${JSON.stringify(key)} (known: entry, locales, platforms)`);
      this.sep();
    }
    doc.app = app;
  }

  private strList(): string[] {
    const out: string[] = [];
    for (;;) {
      out.push(this.str());
      if (!this.eat(",")) break;
    }
    return out;
  }

  private identList(): string[] {
    const out: string[] = [];
    for (;;) {
      out.push(this.ident());
      if (!this.eat(",")) break;
    }
    return out;
  }

  private parseType(doc: A.Document, note: string): void {
    const p = this.pos();
    const name = this.ident("type name");
    const decl: A.TypeDecl = { kind: "TypeDecl", ...p, name, members: [], fields: [], note };
    if (this.eat("=")) {
      this.fail("type aliases are not part of MIRA 0.1; declare a record type or use the base type directly");
    }
    this.expect("{");
    if (this.eatWord("enum")) {
      this.expect(":");
      for (;;) {
        decl.members.push(this.at("str") ? this.str() : this.ident("enum member"));
        if (!(this.eat("|") || this.eat(","))) break;
      }
      this.sep();
      this.expect("}");
    } else {
      while (!this.eat("}")) {
        if (this.eofAt()) this.fail("unterminated type block");
        decl.fields.push(this.parseField());
        this.sep();
      }
    }
    doc.types.push(decl);
  }

  private parseEntity(doc: A.Document, note: string): void {
    const p = this.pos();
    const name = this.ident("entity name");
    this.expect(":");
    const t = this.parseTypeNode();
    const decl: A.EntityDecl = {
      kind: "EntityDecl",
      ...p,
      name,
      typeName: t.name,
      collection: t.array,
      optional: t.optional,
      machine: null,
      note,
    };
    if (this.eat("{")) {
      while (!this.eat("}")) {
        if (this.eofAt()) this.fail("unterminated entity block");
        if (this.word("machine")) decl.machine = this.parseMachine();
        else this.fail("expected machine inside an entity block");
        this.sep();
      }
    }
    doc.entities.push(decl);
  }

  private parseMachine(): A.MachineDecl {
    const p = this.pos();
    this.expectWord("machine");
    const field = this.ident("state field name");
    const m: A.MachineDecl = { kind: "Machine", ...p, field, initial: "", states: [], transitions: [] };
    this.expect("{");
    while (!this.eat("}")) {
      if (this.eofAt()) this.fail("unterminated machine block");
      if (this.eatWord("initial")) {
        this.expect(":");
        m.initial = this.ident("initial state");
      } else if (this.eatWord("states")) {
        this.expect(":");
        for (;;) {
          m.states.push(this.ident("state name"));
          if (!this.eat(",")) break;
        }
      } else if (this.word("transition")) {
        m.transitions.push(this.parseTransition());
      } else {
        this.fail("expected initial/states/transition");
      }
      this.sep();
    }
    return m;
  }

  private parseTransition(): A.TransitionDecl {
    const note = this.note();
    const p = this.pos();
    this.expectWord("transition");
    const name = this.ident("transition name");
    this.expect(":");
    const from: string[] = [];
    if (this.eat("*")) from.push("*");
    for (;;) {
      from.push(this.ident("source state"));
      if (!this.eat(",")) break;
    }
    this.expect("->");
    const to = this.ident("target state");
    const guard = this.eatWord("when") ? this.parseExpr() : null;
    this.eatWord("do");
    const effects: A.Stmt[] = [];
    if (this.eat("{")) effects.push(...this.parseStmtList("}"));
    return { kind: "Transition", ...p, name, from, to, guard, effects, note };
  }

  private parseAction(doc: A.Document, note: string): void {
    const p = this.pos();
    const name = this.ident("action name");
    const decl: A.ActionDecl = { kind: "ActionDecl", ...p, name, params: [], returns: null, requires: [], effects: [], note };
    this.parseParamList(decl.params);
    if (this.eatWord("returns")) decl.returns = this.parseTypeNode();
    this.expect("{");
    // `requires` is a regular statement, so guards may read local `let` bindings defined above them.
    decl.effects = this.parseStmtList("}");
    doc.actions.push(decl);
  }

  private parseRule(doc: A.Document, note: string): void {
    const p = this.pos();
    const name = this.ident("rule name");
    const params: A.FieldDecl[] = [];
    this.parseParamList(params);
    let returns: A.TypeNode | null = null;
    if (this.eat(":")) returns = this.parseTypeNode();
    this.expect("=");
    const body = this.parseExpr();
    this.sep();
    doc.rules.push({
      kind: "RuleDecl",
      ...p,
      name,
      params,
      returns: returns ?? { kind: "Type", ...p, name: "Any", optional: false, array: false },
      body,
      note,
    });
  }

  private parseEvent(doc: A.Document, note: string): void {
    const p = this.pos();
    const name = this.ident("event name");
    const decl: A.EventDecl = { kind: "EventDecl", ...p, name, fields: [], note };
    if (this.eat("{")) {
      while (!this.eat("}")) {
        if (this.eofAt()) this.fail("unterminated event block");
        decl.fields.push(this.parseField());
        this.sep();
      }
    }
    doc.events.push(decl);
  }

  private parseInvariant(doc: A.Document, note: string): void {
    const p = this.pos();
    const name = this.ident("invariant name");
    this.expect("{");
    const expr = this.parseExpr();
    this.expect("}");
    this.sep();
    doc.invariants.push({ kind: "InvariantDecl", ...p, name, expr, note });
  }

  private parseScenario(doc: A.Document, note: string): void {
    const p = this.pos();
    const name = this.ident("scenario name");
    const decl: A.ScenarioDecl = { kind: "ScenarioDecl", ...p, name, given: [], when: [], then: [], note };
    this.expect("{");
    while (!this.eat("}")) {
      if (this.eofAt()) this.fail("unterminated scenario block");
      if (this.eatWord("given")) {
        this.expect("{");
        decl.given.push(...this.parseStmtList("}"));
      } else if (this.eatWord("when")) {
        this.expect("{");
        decl.when.push(...this.parseStmtList("}"));
      } else if (this.eatWord("then")) {
        this.expect("{");
        decl.then.push(...this.parseAssertList("}"));
      } else {
        this.fail("expected given/when/then");
      }
      this.sep();
    }
    doc.scenarios.push(decl);
  }

  private parseFlow(doc: A.Document, note: string): void {
    const p = this.pos();
    const name = this.ident("flow name");
    const decl: A.FlowDecl = { kind: "FlowDecl", ...p, name, steps: [], note };
    this.expect("{");
    while (!this.eat("}")) {
      if (this.eofAt()) this.fail("unterminated flow block");
      const label = this.note();
      if (this.eatWord("at")) decl.steps.push({ kind: "at", ref: this.ident("screen name"), label });
      else if (this.eatWord("do")) decl.steps.push({ kind: "do", ref: this.ident("action name"), label });
      else if (this.at("str")) decl.steps.push({ kind: "note", ref: "", label: this.str() });
      else this.fail("expected at / do / a note string inside a flow");
      this.sep();
    }
    doc.flows.push(decl);
  }

  private parseTerm(doc: A.Document, note: string): void {
    const p = this.pos();
    const key = this.str();
    const texts: Record<string, string> = {};
    this.expect("{");
    while (!this.eat("}")) {
      if (this.eofAt()) this.fail("unterminated term block");
      const locale = this.str();
      this.expect(":");
      texts[locale] = this.str();
      this.sep();
    }
    doc.terms.push({ kind: "TermDecl", ...p, name: key, texts, note });
  }

  private parseScreen(doc: A.Document, note: string): void {
    const p = this.pos();
    this.expectWord("screen");
    const name = this.ident("screen name");
    const decl: A.ScreenDecl = {
      kind: "ScreenDecl",
      ...p,
      name,
      title: null,
      params: [],
      bindings: [],
      fields: [],
      inputs: [],
      elements: [],
      links: [],
      note,
    };
    this.expect("{");
    while (!this.eat("}")) {
      if (this.eofAt()) this.fail("unterminated screen block");
      if (this.eatWord("title")) {
        decl.title = this.str();
      } else if (this.eatWord("params")) {
        this.expect("{");
        while (!this.eat("}")) {
          if (this.eofAt()) this.fail("unterminated params block");
          decl.params.push(this.parseField());
          this.sep();
        }
      } else if (this.eatWord("bind")) {
        const bname = this.ident("binding name");
        this.expect("=");
        decl.bindings.push({ name: bname, expr: this.parseExpr() });
      } else if (this.eatWord("field")) {
        decl.fields.push(this.parseField());
      } else if (this.eatWord("input")) {
        decl.inputs.push(this.parseField());
      } else if (this.word("button") || this.word("show") || this.word("repeat") || this.word("link")) {
        decl.elements.push(this.parseScreenElement());
      } else {
        this.fail("expected title/params/bind/field/input/button/show/repeat/link");
      }
      this.sep();
    }
    doc.screens.push(decl);
  }

  private parseScreenElement(): A.ScreenElement {
    const p = this.pos();
    if (this.eatWord("button")) {
      const label = this.str();
      this.expectWord("do");
      return { kind: "Button", ...p, label, call: this.parseCallShape() };
    }
    if (this.eatWord("link")) {
      const screen = this.ident("target screen");
      const call = this.eatWord("do") ? this.parseCallShape() : null;
      return { kind: "Link", ...p, screen, call };
    }
    if (this.eatWord("show")) {
      // A bare string literal is a term key; anything else is a value expression.
      return { kind: "Show", ...p, expr: this.parseExpr() };
    }
    if (this.eatWord("repeat")) {
      const varName = this.ident("item name");
      this.expectWord("in");
      const source = this.parseExpr();
      this.expect("{");
      const elements: A.ScreenElement[] = [];
      while (!this.eat("}")) {
        if (this.eofAt()) this.fail("unterminated repeat block");
        if (!(this.word("button") || this.word("show") || this.word("repeat") || this.word("link"))) {
          this.fail("expected button/show/repeat/link inside repeat");
        }
        elements.push(this.parseScreenElement());
        this.sep();
      }
      return { kind: "Repeat", ...p, varName, source, elements };
    }
    return this.fail("expected button/link/show/repeat") as never;
  }

  private parseCallShape(): A.CallShape {
    const callee = this.ident("action or rule name");
    const args = this.at("punct", "(") ? this.parseArgs() : [];
    return { callee, args };
  }

  // --------------------------------------------------------------- field shapes
  private parseParamList(out: A.FieldDecl[]): void {
    if (!this.eat("(")) return;
    if (this.eat(")")) return;
    for (;;) {
      out.push(this.parseField());
      if (!(this.eat(",") || this.eat(";"))) break;
    }
    this.expect(")");
  }

  private parseField(): A.FieldDecl {
    const note = this.note();
    let isKey = false;
    let isReadonly = false;
    for (;;) {
      if (this.eatWord("key")) isKey = true;
      else if (this.eatWord("readonly")) isReadonly = true;
      else break;
    }
    const p = this.pos();
    const name = this.ident("field name");
    this.expect(":");
    const type = this.parseTypeNode();
    const constraints: A.ConstraintNode[] = [];
    while (this.eat("@")) {
      const p2 = this.pos();
      const cname = this.ident("constraint name");
      const cargs: A.Expr[] = [];
      if (this.eat("(")) {
        if (!this.eat(")")) {
          for (;;) {
            cargs.push(this.parseExpr());
            if (!this.eat(",")) break;
          }
          this.expect(")");
        }
      }
      constraints.push({ kind: "Constraint", ...p2, name: cname, args: cargs });
    }
    const defaultValue = this.eat("=") ? this.parseExpr() : null;
    return { kind: "Field", ...p, name, type, isKey, isReadonly, defaultValue, constraints, note };
  }

  private parseTypeNode(): A.TypeNode {
    const p = this.pos();
    const name = this.ident("type name");
    let optional = false;
    let array = false;
    for (;;) {
      if (this.eat("?")) optional = true;
      else if (this.eat("[")) {
        this.expect("]");
        array = true;
      } else break;
    }
    return { kind: "Type", ...p, name, optional, array };
  }

  // ----------------------------------------------------------------- statements
  private parseStmtList(closing: string): A.Stmt[] {
    const out: A.Stmt[] = [];
    while (!this.eat(closing)) {
      if (this.eofAt()) this.fail(`unterminated block, expected ${closing}`);
      out.push(this.parseStmt());
      this.sep();
    }
    return out;
  }

  private parseAssertList(closing: string): A.Expr[] {
    const out: A.Expr[] = [];
    while (!this.eat(closing)) {
      if (this.eofAt()) this.fail(`unterminated block, expected ${closing}`);
      out.push(this.parseExpr());
      this.sep();
    }
    return out;
  }

  private parseStmt(): A.Stmt {
    const note = this.note();
    const p = this.pos();
    if (this.eatWord("let")) {
      const name = this.ident("binding name");
      this.expect("=");
      return { kind: "Let", ...p, name, expr: this.parseExpr() };
    }
    if (this.eatWord("create")) {
      const entity = this.ident("entity name");
      this.expectWord("from");
      return { kind: "Create", ...p, entity, expr: this.parseExpr() };
    }
    if (this.eatWord("remove")) {
      return { kind: "Remove", ...p, target: this.parseExpr() };
    }
    if (this.eatWord("set")) {
      const path = this.parseExpr();
      this.expect("=");
      return { kind: "Set", ...p, path, expr: this.parseExpr() };
    }
    if (this.eatWord("fire")) {
      const entity = this.ident("entity name");
      this.expect(".");
      const transition = this.ident("transition name");
      this.expectWord("on");
      return { kind: "Fire", ...p, entity, transition, target: this.parseExpr() };
    }
    if (this.eatWord("emit")) {
      const event = this.ident("event name");
      const args = this.at("punct", "(") ? this.parseArgs() : [];
      return { kind: "Emit", ...p, event, args };
    }
    if (this.eatWord("toast")) return { kind: "Toast", ...p, termKey: this.str() };
    if (this.eatWord("goto")) {
      const screen = this.ident("screen name");
      const args = this.at("punct", "(") ? this.parseArgs() : [];
      return { kind: "Goto", ...p, screen, args };
    }
    if (this.eatWord("assert")) return { kind: "Assert", ...p, expr: this.parseExpr(), note };
    if (this.eatWord("requires")) return { kind: "Requires", ...p, expr: this.parseExpr(), note };
    if (this.eatWord("return")) {
      return { kind: "Return", ...p, expr: this.parseExpr() };
    }
    if (this.eatWord("if")) {
      const cond = this.parseExpr();
      this.expect("{");
      const thenBody = this.parseStmtList("}");
      let elseBody: A.Stmt[] = [];
      if (this.eatWord("else")) {
        this.expect("{");
        elseBody = this.parseStmtList("}");
      }
      return { kind: "If", ...p, cond, then: thenBody, else: elseBody };
    }
    if (this.word("repeat")) {
      this.i++;
      const varName = this.ident("item name");
      this.expectWord("in");
      const source = this.parseExpr();
      const where = this.eatWord("where") ? this.parseExpr() : null;
      this.expect("{");
      const body = this.parseStmtList("}");
      return { kind: "Each", ...p, varName, source, where, body };
    }
    // plain call statement: `foo(a = b)`
    if (this.at("ident") && this.tokens[this.i + 1]?.value === "(") {
      const call = this.parseCallShape();
      return { kind: "CallStmt", ...p, callee: call.callee, args: call.args };
    }
    return this.fail("unsupported statement (expected let/create/remove/set/fire/emit/toast/goto/assert/if/repeat or an action call)") as never;
  }

  private parseArg(): A.NamedArg {
    const p = this.pos();
    if (this.at("ident") && this.tokens[this.i + 1]?.value === "=" && this.tokens[this.i + 1]?.kind === "punct") {
      const name = String(this.next().value);
      this.expect("=");
      return { kind: "NamedArg", ...p, name, value: this.parseExpr() };
    }
    return { kind: "NamedArg", ...p, name: null, value: this.parseExpr() };
  }

  // --------------------------------------------------------------- expressions
  parseExpr(): A.Expr {
    return this.parseBinary(1);
  }

  private binaryOp(): string | null {
    const t = this.peek();
    if (t.kind === "punct" && BIN_PREC[t.value] !== undefined) return t.value;
    if (t.kind === "keyword" && WORD_OP[t.value] !== undefined) return WORD_OP[t.value];
    return null;
  }

  private parseBinary(prec: number): A.Expr {
    const p = this.pos();
    let left = this.parseUnary();
    for (;;) {
      const op = this.binaryOp();
      if (!op) break;
      const myPrec = BIN_PREC[op];
      if (myPrec < prec) break;
      this.i++;
      // `=>` is right-associative
      const right = this.parseBinary(op === "=>" ? myPrec : myPrec + 1);
      left = { kind: "Binary", line: p.line, column: p.column, op, left, right };
    }
    if (prec === 1 && this.eat("?")) {
      const yes = this.parseExpr();
      this.expect(":");
      const no = this.parseExpr();
      left = { kind: "Ternary", line: p.line, column: p.column, cond: left, yes, no };
    }
    return left;
  }

  private parseUnary(): A.Expr {
    const p = this.pos();
    if (this.at("punct", "!") || this.at("punct", "-") || this.at("keyword", "not")) {
      const t = this.next();
      const op = t.value === "not" ? "!" : t.value;
      return { kind: "Unary", ...p, op, operand: this.parseUnary() };
    }
    return this.parsePostfix(this.parsePrimary());
  }

  private parsePostfix(start: A.Expr): A.Expr {
    let e = start;
    for (;;) {
      const p = this.pos();
      if (this.eat(".")) {
        const name = this.ident("field name");
        if (this.at("punct", "(")) {
          e = { kind: "MethodCall", ...p, object: e, name, args: this.parseArgs() };
        } else {
          e = { kind: "Member", ...p, object: e, name };
        }
        continue;
      }
      if (this.eat("[")) {
        const index = this.parseExpr();
        this.expect("]");
        e = { kind: "Index", ...p, object: e, index };
        continue;
      }
      if (this.eat("..")) {
        e = { kind: "Range", ...p, from: e, to: this.parseUnary() };
        continue;
      }
      break;
    }
    return e;
  }

  private parseArgs(): A.NamedArg[] {
    this.expect("(");
    const args: A.NamedArg[] = [];
    if (this.eat(")")) return args;
    for (;;) {
      args.push(this.parseArgOrLambda());
      if (!this.eat(",")) break;
    }
    this.expect(")");
    return args;
  }

  private parseArgOrLambda(): A.NamedArg {
    const lambda = this.tryLambda();
    if (lambda) return { kind: "NamedArg", ...lambda, name: null, value: lambda };
    return this.parseArg();
  }

  /** `t => pred` and `(a, b) => pred`; returns null when the tokens are not a lambda. */
  private tryLambda(): (A.Lambda & A.Pos) | null {
    const head = this.i;
    const p = this.pos();
    const params: string[] = [];
    if (this.at("ident") && this.tokens[this.i + 1]?.value === "=>") {
      params.push(String(this.next().value));
    } else if (this.at("punct", "(")) {
      let j = this.i + 1;
      if (this.tokens[j]?.kind === "ident") {
        params.push(String(this.tokens[j].value));
        j++;
        while (this.tokens[j]?.value === ",") {
          j++;
          if (this.tokens[j]?.kind !== "ident") {
            this.i = head;
            return null;
          }
          params.push(String(this.tokens[j].value));
          j++;
        }
      }
      if (this.tokens[j]?.value !== ")" || this.tokens[j + 1]?.value !== "=>") {
        this.i = head;
        return null;
      }
      this.i = j + 2;
      const body = this.parseExpr();
      return { kind: "Lambda", ...p, params, body };
    } else {
      return null;
    }
    this.expect("=>");
    const body = this.parseExpr();
    void head;
    return { kind: "Lambda", ...p, params, body };
  }

  private parsePrimary(): A.Expr {
    const p = this.pos();
    const t = this.peek();
    if (t.kind === "num") {
      this.i++;
      return { kind: "Lit", ...p, lit: "num", value: t.num };
    }
    if (t.kind === "str") {
      this.i++;
      return { kind: "Lit", ...p, lit: "text", value: t.value };
    }
    if (this.at("keyword", "true")) {
      this.i++;
      return { kind: "Lit", ...p, lit: "bool", value: true };
    }
    if (this.at("keyword", "false")) {
      this.i++;
      return { kind: "Lit", ...p, lit: "bool", value: false };
    }
    if (this.at("keyword", "null")) {
      this.i++;
      return { kind: "Lit", ...p, lit: "null", value: null };
    }
    if (this.eat("(")) {
      const e = this.parseExpr();
      this.expect(")");
      return e;
    }
    if (this.eatWord("new")) {
      const typeName = this.ident("type name");
      return { kind: "New", ...p, typeName, args: this.parseArgs() };
    }
    if (this.word("old")) {
      this.i++;
      return { kind: "Old", ...p, operand: this.parsePostfix(this.parsePrimary()) };
    }
    if (t.kind === "ident") {
      this.i++;
      if (this.at("punct", "(")) return { kind: "Call", ...p, callee: String(t.value), args: this.parseArgs() };
      return { kind: "Ident", ...p, name: String(t.value) };
    }
    return this.fail("expected an expression") as never;
  }
}
