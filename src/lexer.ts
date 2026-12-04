import { CODES, DiagnosticBag, diag } from "./diagnostics.ts";

export type TokenKind = "ident" | "keyword" | "num" | "str" | "punct" | "eof";

export interface Token {
  kind: TokenKind;
  value: string;
  line: number;
  column: number;
  /** numeric literal value, when kind === "num" */
  num?: number;
  isInt?: boolean;
  /** leading /// doc comment text, when present */
  doc?: string;
}

// Reserved words are deliberately minimal: every declaration/command word is a *contextual*
// keyword recognised by the parser, so names like `title`, `type`, `action` or `state` stay legal
// identifiers. Only boolean operators and literals are truly reserved.
export const KEYWORDS = new Set(["not", "and", "or", "implies", "in", "where", "true", "false", "null"]);

const PUNCT = [
  "=>", "->", "==", "!=", "<=", ">=", "&&", "||", "..", "@", "{", "}", "(", ")", "[", "]", ",", ";",
  ":", "=", ".", "<", ">", "+", "-", "*", "/", "%", "?", "|", "!",
];

export class Lexer {
  private pos = 0;
  private line = 1;
  private column = 1;
  private pendingDocs: string[] = [];
  private readonly source: string;
  private readonly file: string;
  private readonly diagnostics: DiagnosticBag;

  constructor(source: string, file: string, diagnostics: DiagnosticBag) {
    this.source = source;
    this.file = file;
    this.diagnostics = diagnostics;
  }

  static tokenize(source: string, file: string, diagnostics: DiagnosticBag): Token[] {
    return new Lexer(source, file, diagnostics).run();
  }

  private run(): Token[] {
    const tokens: Token[] = [];
    for (;;) {
      this.skipTrivia();
      if (this.pos >= this.source.length) break;
      const t = this.scan();
      if (t) {
        if (this.pendingDocs.length) {
          t.doc = this.pendingDocs.join(" ").trim();
          this.pendingDocs = [];
        }
        tokens.push(t);
      }
    }
    tokens.push({ kind: "eof", value: "", line: this.line, column: this.column });
    return tokens;
  }

  private skipTrivia(): void {
    while (this.pos < this.source.length) {
      const c = this.source[this.pos];
      if (c === "\n") {
        this.pos++;
        this.line++;
        this.column = 1;
      } else if (c === " " || c === "\t" || c === "\r") {
        this.pos++;
        this.column++;
      } else if (c === "/" && this.source[this.pos + 1] === "/") {
        const isDoc = this.source[this.pos + 2] === "/";
        const start = this.pos;
        while (this.pos < this.source.length && this.source[this.pos] !== "\n") this.pos++;
        if (isDoc) this.pendingDocs.push(this.source.slice(start + 3, this.pos).trim());
      } else if (c === "#") {
        while (this.pos < this.source.length && this.source[this.pos] !== "\n") this.pos++;
      } else if (c === "/" && this.source[this.pos + 1] === "*") {
        const isDoc = this.source[this.pos + 2] === "*";
        const start = this.pos;
        this.pos += 2;
        this.column += 2;
        while (this.pos < this.source.length && !(this.source[this.pos] === "*" && this.source[this.pos + 1] === "/")) {
          if (this.source[this.pos] === "\n") {
            this.line++;
            this.column = 0;
          }
          this.pos++;
          this.column++;
        }
        if (isDoc) this.pendingDocs.push(this.source.slice(start + 3, this.pos).replace(/\s*\*+\s*/g, " ").replace(/\s+/g, " ").trim());
        this.pos += 2;
        this.column += 2;
      } else {
        break;
      }
    }
  }

  private scan(): Token | null {
    const start = this.pos;
    const line = this.line;
    const column = this.column;
    const c = this.source[start];

    if (c === '"' || c === "'") return this.scanString(c, line, column);

    if (isDigit(c) || (c === "-" && isDigit(this.source[start + 1] ?? ""))) {
      let i = this.pos;
      if (this.source[i] === "-") i++;
      let isInt = true;
      while (i < this.source.length && (isDigit(this.source[i]) || this.source[i] === "_")) i++;
      if (this.source[i] === "." && isDigit(this.source[i + 1] ?? "")) {
        isInt = false;
        i++;
        while (i < this.source.length && (isDigit(this.source[i]) || this.source[i] === "_")) i++;
      }
      const raw = this.source.slice(this.pos, i).replace(/_/g, "");
      this.column += i - this.pos;
      this.pos = i;
      return { kind: "num", value: raw, num: Number(raw), isInt, line, column };
    }

    if (isIdentStart(c)) {
      let i = this.pos;
      while (i < this.source.length && isIdentPart(this.source[i])) i++;
      const word = this.source.slice(this.pos, i);
      this.column += i - this.pos;
      this.pos = i;
      return { kind: KEYWORDS.has(word) ? "keyword" : "ident", value: word, line, column };
    }

    // UAX-8 style identifier support: fall back to unicode letters for non-ASCII idents
    if (isUnicodeIdentStart(c)) {
      let i = this.pos;
      while (i < this.source.length && (isUnicodeIdentPart(this.source[i]) || isDigit(this.source[i]))) i++;
      const word = this.source.slice(this.pos, i);
      this.column += Array.from(word).length;
      this.pos = i;
      return { kind: "ident", value: word, line, column };
    }

    for (const p of PUNCT) {
      if (this.source.startsWith(p, this.pos)) {
        this.pos += p.length;
        this.column += p.length;
        return { kind: "punct", value: p, line, column };
      }
    }

    this.diagnostics.add(
      diag(CODES.LEX_BAD_CHAR, "error", `unexpected character ${JSON.stringify(c)}`, this.file, line, column),
    );
    this.pos++;
    this.column++;
    return null;
  }

  private scanString(quote: string, line: number, column: number): Token {
    let i = this.pos + 1;
    let value = "";
    for (;;) {
      if (i >= this.source.length) {
        this.diagnostics.add(
          diag(CODES.LEX_UNTERMINATED_STRING, "error", "unterminated string literal", this.file, line, column),
        );
        break;
      }
      const ch = this.source[i];
      if (ch === "\\") {
        const esc = this.source[i + 1];
        value += esc === "n" ? "\n" : esc === "t" ? "\t" : esc === "\\" ? "\\" : esc ?? "";
        i += 2;
        continue;
      }
      if (ch === quote) {
        i++;
        break;
      }
      value += ch;
      i++;
    }
    this.column += i - this.pos;
    this.pos = i;
    return { kind: "str", value, line, column };
  }
}

function isDigit(c: string): boolean {
  return c >= "0" && c <= "9";
}
function isIdentStart(c: string): boolean {
  return (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_";
}
function isIdentPart(c: string): boolean {
  return isIdentStart(c) || isDigit(c);
}
function isUnicodeIdentStart(c: string): boolean {
  return c !== undefined && /\p{L}/u.test(c);
}
function isUnicodeIdentPart(c: string): boolean {
  return c !== undefined && (/\p{L}|\p{N}/u.test(c) || c === "_");
}
