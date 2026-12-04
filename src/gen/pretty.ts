/** Human-readable rendering of machine expressions, used by docs, diagrams and traces. */
export function pretty(node: any, indent = 0): string {
  if (node === null || node === undefined) return "null";
  switch (node.kind) {
    case "Lit":
      return typeof node.value === "string" ? JSON.stringify(node.value) : String(node.value);
    case "Ident":
      return node.name;
    case "Member":
      return `${pretty(node.object, indent)}.${node.name}`;
    case "MethodCall":
      return `${pretty(node.object, indent)}.${node.name}(${args(node.args, indent)})`;
    case "Index":
      return `${pretty(node.object, indent)}[${pretty(node.index, indent)}]`;
    case "New":
      return `new ${node.typeName}(${args(node.args, indent)})`;
    case "Unary":
      return `${node.op === "!" ? "not " : node.op}${pretty(node.operand, indent)}`;
    case "Binary":
      return `${operand(node.left, indent)} ${symbol(node.op)} ${operand(node.right, indent)}`;
    case "Ternary":
      return `(${pretty(node.cond, indent)} ? ${pretty(node.yes, indent)} : ${pretty(node.no, indent)})`;
    case "Lambda":
      return `${node.params.join(", ")} => ${pretty(node.body, indent)}`;
    case "Old":
      return `old(${pretty(node.operand, indent)})`;
    case "Range":
      return `${pretty(node.from, indent)}..${pretty(node.to, indent)}`;
    case "Call":
      return `${node.callee}(${args(node.args, indent)})`;
    default:
      return JSON.stringify(node);
  }
}

function symbol(op: string): string {
  if (op === "&&") return "and";
  if (op === "||") return "or";
  if (op === "=>") return "implies";
  return op;
}

function args(list: any[], indent: number): string {
  return (list ?? [])
    .map((a) => (a.name ? `${a.name} = ${pretty(a.value, indent)}` : pretty(a.value ?? a, indent)))
    .join(", ");
}

/** A nested binary operand needs parens to keep the precedence readable. */
function operand(node: any, indent: number): string {
  const text = pretty(node, indent);
  return node && (node.kind === "Binary" || node.kind === "Ternary") ? `(${text})` : text;
}

export function prettyArgs(list: any[]): string {
  return (list ?? [])
    .map((a) => (a.name ? `${a.name} = ${pretty(a.value)}` : pretty(a.value)))
    .join(", ");
}

/** Compact one-line outline of a statement list, for documentation tables. */
export function stmtOutline(stmts: any[], limit = 6): string {
  const parts = (stmts ?? []).map((s) => stmtText(s));
  if (parts.length <= limit) return parts.join("; ") || "-";
  return `${parts.slice(0, limit).join("; ")}; ... (+${parts.length - limit})`;
}

function stmtText(s: any): string {
  switch (s.kind) {
    case "Let":
      return `let ${s.name} = ${pretty(s.expr)}`;
    case "Create":
      return `create ${s.entity}`;
    case "Remove":
      return `remove ${pretty(s.target)}`;
    case "Set":
      return `set ${pretty(s.path)} = ${pretty(s.expr)}`;
    case "Fire":
      return `fire ${s.entity}.${s.transition}`;
    case "Emit":
      return `emit ${s.event}(...)`;
    case "Toast":
      return `toast ${JSON.stringify(s.termKey)}`;
    case "Goto":
      return `goto ${s.screen}`;
    case "Assert":
      return `assert ${pretty(s.expr)}`;
    case "Requires":
      return `requires ${pretty(s.expr)}`;
    case "If":
      return `if (${pretty(s.cond)}) { ${stmtOutline(s.then, 2)} }${s.else?.length ? ` else { ${stmtOutline(s.else, 2)} }` : ""}`;
    case "Each":
      return `repeat ${s.varName} in ${pretty(s.source)} { ${stmtOutline(s.body, 2)} }`;
    case "Return":
      return `return ${pretty(s.expr)}`;
    case "CallStmt":
      return `${s.callee}(${prettyArgs(s.args)})`;
    default:
      return s.kind;
  }
}

export function constraintsOf(field: any): string {
  const list = (field.constraints ?? []).map((c: any) => `@${c.name}(${(c.args ?? []).map((a: any) => pretty(a)).join(", ")})`);
  return list.length ? list.join(" ") : "";
}

export function typeLabel(t: any): string {
  if (!t) return "Any";
  const base = t.array ? `${t.type}[]` : t.type;
  return t.optional ? `${base}?` : base;
}

/** Make a string safe to embed as a mermaid node label. */
export function label(text: string): string {
  return String(text).replace(/["[\]{}()|<>]/g, " ").replace(/\s+/g, " ").trim();
}

/** Markdown table shared by the docs bundle and the review pack. */
export function mdTable(rows: string[][]): string {
  if (!rows.length) return "_none_";
  const head = rows[0];
  const body = rows.slice(1);
  return ["| " + head.join(" | ") + " |", "|" + head.map(() => "---").join("|") + "|", ...body.map((r) => "| " + r.join(" | ") + " |")].join("\n");
}

/** Inline code in a markdown cell; "-" keeps empty cells readable. */
export function mdCode(text: string | null | undefined): string {
  return text ? `\`${text.replace(/\|/g, "\\|")}\`` : "-";
}
