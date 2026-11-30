// jq.ts — a jq-subset interpreter (lexer, parser, evaluator, builtins).
// No dependencies. Exports runJq(filter, input) -> array of output values.

export class JqError extends Error {
  value: unknown;
  hasValue: boolean;
  constructor(message: string, value?: unknown, hasValue = false) {
    super(message);
    this.name = "JqError";
    this.value = value;
    this.hasValue = hasValue;
  }
}
function errVal(v: unknown): JqError {
  // an error whose catch-value is v (used by error/0, error/1)
  const msg = typeof v === "string" ? v : toJsonStr(v);
  return new JqError(msg, v, true);
}
function errMsg(m: string): JqError {
  return new JqError(m, m, true);
}

// ---------------- value helpers ----------------
type V = any;

function typeOf(v: V): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}
function truthy(v: V): boolean {
  return v !== false && v !== null;
}
const TYPE_ORDER = ["null", "boolean", "number", "string", "array", "object"];
function compare(a: V, b: V): number {
  const ta = typeOf(a), tb = typeOf(b);
  if (ta === tb) {
    switch (ta) {
      case "null": return 0;
      case "boolean": return a === b ? 0 : a ? 1 : -1;
      case "number": return a < b ? -1 : a > b ? 1 : 0;
      case "string": return a < b ? -1 : a > b ? 1 : 0;
      case "array": {
        const n = Math.min(a.length, b.length);
        for (let i = 0; i < n; i++) { const c = compare(a[i], b[i]); if (c !== 0) return c; }
        return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
      }
      case "object": {
        const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
        const c = compare(ka, kb);
        if (c !== 0) return c;
        for (const k of ka) { const cc = compare(a[k], b[k]); if (cc !== 0) return cc; }
        return 0;
      }
    }
  }
  return TYPE_ORDER.indexOf(ta) - TYPE_ORDER.indexOf(tb);
}
function deepEqual(a: V, b: V): boolean { return compare(a, b) === 0; }
function deepClone(v: V): V {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(deepClone);
  const o: Record<string, V> = {};
  for (const k of Object.keys(v)) o[k] = deepClone(v[k]);
  return o;
}
function fmtNum(n: number): string {
  if (Number.isNaN(n)) return "null";
  if (n === Infinity) return "1.7976931348623157e+308";
  if (n === -Infinity) return "-1.7976931348623157e+308";
  if (Object.is(n, -0)) n = 0;
  const s = String(n);
  const m = s.match(/^(-?\d+(?:\.\d+)?)e([+-]?\d+)$/);
  if (m) {
    const e = parseInt(m[2], 10);
    return m[1] + "E" + (e < 0 ? "-" : "+") + String(Math.abs(e));
  }
  return s;
}
function toJsonStr(v: V): string {
  if (v === null) return "null";
  const t = typeof v;
  if (t === "number") return fmtNum(v);
  if (t === "boolean") return v ? "true" : "false";
  if (t === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(toJsonStr).join(",") + "]";
  if (t === "object") {
    return "{" + Object.keys(v).map((k) => JSON.stringify(k) + ":" + toJsonStr(v[k])).join(",") + "}";
  }
  return "null";
}
function toStr(v: V): string {
  // jq tostring
  if (typeof v === "string") return v;
  if (typeof v === "number") return fmtNum(v);
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  return toJsonStr(v);
}
function desc(v: V): string { return typeOf(v) + " (" + toJsonStr(v) + ")"; }
function desc2(v: V): string { return toJsonStr(v) + " (" + typeOf(v) + ")"; }
function codepoints(s: string): string[] { return [...s]; }
function cpLength(s: string): number { return [...s].length; }
function cpSlice(s: string, a?: number, b?: number): string {
  const cps = [...s];
  return cps.slice(a, b).join("");
}
function cpIndexToUtf16(s: string, cpIdx: number): number {
  let n = 0, u = 0;
  for (const ch of s) { if (n >= cpIdx) break; n++; u += ch.length; }
  return u;
}

// ---------------- lexer ----------------
interface StrPart { s?: string; toks?: Tok[] }
interface Tok { k: string; v?: any; parts?: StrPart[] }

class Lexer {
  s: string; i = 0;
  constructor(s: string) { this.s = s; }
  all(stopParen: boolean): Tok[] {
    const toks: Tok[] = [];
    let depth = 0;
    for (;;) {
      this.skipWs();
      if (this.i >= this.s.length) break;
      const c = this.s[this.i];
      if (stopParen && c === ")" && depth === 0) break;
      const t = this.one();
      if (t.k === "(") depth++;
      else if (t.k === ")") depth--;
      toks.push(t);
    }
    return toks;
  }
  skipWs(): void {
    for (;;) {
      while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++;
      if (this.s[this.i] === "#") { while (this.i < this.s.length && this.s[this.i] !== "\n") this.i++; continue; }
      break;
    }
  }
  one(): Tok {
    const s = this.s, c = s[this.i];
    if (c === '"') return this.lexString();
    if (c >= "0" && c <= "9") {
      const m = /^\d+(\.\d+)?([eE][+-]?\d+)?/.exec(s.slice(this.i))!;
      this.i += m[0].length;
      return { k: "num", v: parseFloat(m[0]) };
    }
    if (c === ".") {
      if (s[this.i + 1] === ".") { this.i += 2; return { k: ".." }; }
      const nx = s[this.i + 1];
      if (nx !== undefined && /[A-Za-z_]/.test(nx)) {
        this.i++;
        const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(this.i))!;
        this.i += m[0].length;
        return { k: "field", v: m[0] };
      }
      if (nx === '"') {
        this.i++;
        const strTok = this.lexString();
        return { k: "fieldstr", parts: strTok.parts };
      }
      this.i++; return { k: "." };
    }
    if (c === "$") {
      this.i++;
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(this.i));
      if (!m) throw errMsg("Invalid variable name");
      this.i += m[0].length;
      return { k: "var", v: m[0] };
    }
    if (c === "@") {
      this.i++;
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(this.i));
      if (!m) throw errMsg("Invalid format");
      this.i += m[0].length;
      return { k: "format", v: m[0] };
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(this.i))!;
      this.i += m[0].length;
      return { k: "ident", v: m[0] };
    }
    const three = s.substr(this.i, 3), two = s.substr(this.i, 2);
    if (three === "?//") { this.i += 3; return { k: "?//" }; }
    if (["==", "!=", "<=", ">=", "//", "|=", "+=", "-=", "*=", "/=", "%="].includes(two)) {
      this.i += 2; return { k: two };
    }
    if ("|,:;()[]{}?+-*/%<>=".includes(c)) { this.i++; return { k: c }; }
    throw errMsg("Invalid character: " + c);
  }
  lexString(): Tok {
    const s = this.s;
    this.i++; // opening quote
    const parts: StrPart[] = [];
    let cur = "";
    const flush = () => { if (cur.length) { parts.push({ s: cur }); cur = ""; } };
    for (;;) {
      if (this.i >= s.length) throw errMsg("Unterminated string");
      const c = s[this.i];
      if (c === '"') { this.i++; break; }
      if (c === "\\") {
        const n = s[this.i + 1];
        if (n === "(") {
          flush();
          this.i += 2;
          const sub = this.all(true);
          if (s[this.i] !== ")") throw errMsg("Unterminated interpolation");
          this.i++;
          parts.push({ toks: sub });
          continue;
        }
        this.i += 2;
        switch (n) {
          case '"': cur += '"'; break;
          case "\\": cur += "\\"; break;
          case "/": cur += "/"; break;
          case "b": cur += "\b"; break;
          case "f": cur += "\f"; break;
          case "n": cur += "\n"; break;
          case "r": cur += "\r"; break;
          case "t": cur += "\t"; break;
          case "u": {
            const hex = s.substr(this.i, 4);
            this.i += 4;
            let cp = parseInt(hex, 16);
            if (cp >= 0xd800 && cp <= 0xdbff && s[this.i] === "\\" && s[this.i + 1] === "u") {
              const hex2 = s.substr(this.i + 2, 4);
              const lo = parseInt(hex2, 16);
              if (lo >= 0xdc00 && lo <= 0xdfff) { this.i += 6; cp = 0x10000 + ((cp - 0xd800) * 0x400 + (lo - 0xdc00)); }
            }
            cur += String.fromCodePoint(cp);
            break;
          }
          default: throw errMsg("Invalid escape");
        }
        continue;
      }
      cur += c;
      this.i++;
    }
    flush();
    return { k: "str", parts };
  }
}
function tokenize(src: string): Tok[] {
  const lx = new Lexer(src);
  const toks = lx.all(false);
  toks.push({ k: "eof" });
  return toks;
}

// ---------------- parser ----------------
type Node = any;

class Parser {
  toks: Tok[]; i = 0;
  constructor(toks: Tok[]) { this.toks = toks; }
  peek(): Tok { return this.toks[this.i]; }
  next(): Tok { return this.toks[this.i++]; }
  at(k: string): boolean { return this.peek().k === k; }
  atIdent(v: string): boolean { const t = this.peek(); return t.k === "ident" && t.v === v; }
  expect(k: string): Tok {
    const t = this.next();
    if (t.k !== k) throw errMsg("Syntax error: expected " + k + ", got " + t.k);
    return t;
  }
  expectIdent(v: string): void {
    if (!this.atIdent(v)) throw errMsg("Syntax error: expected " + v);
    this.next();
  }

  parseFilter(): Node {
    const e = this.parsePipe();
    return e;
  }
  consumeDefs(): Node[] {
    const defs: Node[] = [];
    while (this.atIdent("def")) defs.push(this.parseDef());
    return defs;
  }
  parseDef(): Node {
    this.next(); // def
    const nameTok = this.next();
    if (nameTok.k !== "ident") throw errMsg("Syntax error: def name expected");
    const params: { name: string; isVar: boolean }[] = [];
    if (this.at("(")) {
      this.next();
      for (;;) {
        const p = this.next();
        if (p.k === "var") params.push({ name: p.v, isVar: true });
        else if (p.k === "ident") params.push({ name: p.v, isVar: false });
        else throw errMsg("Syntax error: bad def parameter");
        if (this.at(";")) { this.next(); continue; }
        break;
      }
      this.expect(")");
    }
    this.expect(":");
    const body = this.parseFilter();
    this.expect(";");
    return { name: nameTok.v, params, body };
  }
  parsePipe(): Node {
    const defs = this.consumeDefs();
    let e = this.parseComma();
    if (this.atIdent("as")) {
      this.next();
      const patterns = this.parsePattern();
      this.expect("|");
      const body = this.parsePipe();
      e = { t: "bind", src: e, patterns, body };
    } else {
      while (this.at("|")) {
        this.next();
        const d2 = this.consumeDefs();
        let rhs = this.parseComma();
        if (this.atIdent("as")) {
          this.next();
          const patterns = this.parsePattern();
          this.expect("|");
          const body = this.parsePipe();
          rhs = { t: "bind", src: rhs, patterns, body };
        }
        if (d2.length) rhs = { t: "defs", defs: d2, body: rhs };
        e = { t: "pipe", l: e, r: rhs };
      }
    }
    if (defs.length) e = { t: "defs", defs, body: e };
    return e;
  }
  parseComma(): Node {
    let e = this.parseAlt();
    while (this.at(",")) { this.next(); const r = this.parseAlt(); e = { t: "comma", l: e, r }; }
    return e;
  }
  parseAlt(): Node {
    let e = this.parseAssign();
    while (this.at("//")) { this.next(); const r = this.parseAssign(); e = { t: "alt", l: e, r }; }
    return e;
  }
  parseAssign(): Node {
    const e = this.parseOr();
    const t = this.peek();
    if (["=", "|=", "+=", "-=", "*=", "/=", "%="].includes(t.k)) {
      this.next();
      const r = this.parseOr();
      return { t: "update", path: e, op: t.k, rhs: r };
    }
    return e;
  }
  parseOr(): Node {
    let e = this.parseAnd();
    while (this.atIdent("or")) { this.next(); const r = this.parseAnd(); e = { t: "binop", op: "or", l: e, r }; }
    return e;
  }
  parseAnd(): Node {
    let e = this.parseCmp();
    while (this.atIdent("and")) { this.next(); const r = this.parseCmp(); e = { t: "binop", op: "and", l: e, r }; }
    return e;
  }
  parseCmp(): Node {
    let e = this.parseAdd();
    for (;;) {
      const t = this.peek();
      if (["==", "!=", "<", ">", "<=", ">="].includes(t.k)) {
        this.next(); const r = this.parseAdd(); e = { t: "binop", op: t.k, l: e, r };
      } else break;
    }
    return e;
  }
  parseAdd(): Node {
    let e = this.parseMul();
    for (;;) {
      if (this.at("+")) { this.next(); const r = this.parseMul(); e = { t: "binop", op: "+", l: e, r }; }
      else if (this.at("-")) { this.next(); const r = this.parseMul(); e = { t: "binop", op: "-", l: e, r }; }
      else break;
    }
    return e;
  }
  parseMul(): Node {
    let e = this.parseUnary();
    for (;;) {
      if (this.at("*")) { this.next(); const r = this.parseUnary(); e = { t: "binop", op: "*", l: e, r }; }
      else if (this.at("/")) { this.next(); const r = this.parseUnary(); e = { t: "binop", op: "/", l: e, r }; }
      else if (this.at("%")) { this.next(); const r = this.parseUnary(); e = { t: "binop", op: "%", l: e, r }; }
      else break;
    }
    return e;
  }
  parseUnary(): Node {
    if (this.at("-")) { this.next(); return { t: "neg", e: this.parseTerm() }; }
    return this.parseTerm();
  }
  // object-construction values: pipes of terms, no binops / if at the head
  parseObjTerm(): Node {
    if (this.atIdent("if") || this.atIdent("try")) throw errMsg("Syntax error: not allowed in object value");
    if (this.at("-")) { this.next(); return { t: "neg", e: this.parseObjTerm() }; }
    return this.parseTerm();
  }
  parseObjValue(): Node {
    let e = this.parseObjTerm();
    while (this.at("|")) {
      this.next();
      const d2 = this.consumeDefs();
      let rhs = this.parseObjTerm();
      if (d2.length) rhs = { t: "defs", defs: d2, body: rhs };
      e = { t: "pipe", l: e, r: rhs };
    }
    return e;
  }
  parseTerm(): Node {
    const t = this.peek();
    let node: Node;
    if (t.k === "field") {
      this.next();
      node = { t: "suffix", base: { t: "id" }, suffix: { k: "field", name: t.v } };
      return this.parseSuffixes(node);
    }
    if (t.k === "fieldstr") {
      this.next();
      node = { t: "suffix", base: { t: "id" }, suffix: { k: "field", name: plainString(t) } };
      return this.parseSuffixes(node);
    }
    if (t.k === ".") {
      this.next();
      node = { t: "id" };
      if (this.at("[")) { node = this.parseBracketSuffix(node); }
      return this.parseSuffixes(node);
    }
    if (t.k === "..") { this.next(); return this.parseSuffixes({ t: "recurse0" }); }
    if (t.k === "num") { this.next(); return this.parseSuffixes({ t: "lit", v: t.v }); }
    if (t.k === "str") { this.next(); return this.parseSuffixes(strNode(t)); }
    if (t.k === "var") { this.next(); return this.parseSuffixes({ t: "var", name: t.v }); }
    if (t.k === "format") {
      this.next();
      node = { t: "format", name: t.v, arg: null };
      if (this.peek().k === "str") node.arg = strNode(this.next());
      return this.parseSuffixes(node);
    }
    if (t.k === "(") {
      this.next();
      const e = this.parseFilter();
      this.expect(")");
      return this.parseSuffixes(e);
    }
    if (t.k === "[") {
      this.next();
      if (this.at("]")) { this.next(); return this.parseSuffixes({ t: "arr", e: null }); }
      const e = this.parseFilter();
      this.expect("]");
      return this.parseSuffixes({ t: "arr", e });
    }
    if (t.k === "{") { return this.parseSuffixes(this.parseObject()); }
    if (t.k === "ident") {
      const name = t.v;
      if (name === "if") { this.next(); return this.parseSuffixes(this.parseIf()); }
      if (name === "try") {
        this.next();
        const e = this.parseTerm();
        let handler: Node = null;
        if (this.atIdent("catch")) { this.next(); handler = this.parseTerm(); }
        return this.parseSuffixes({ t: "try", e, catch: handler });
      }
      if (name === "reduce" || name === "foreach") {
        this.next();
        const src = this.parseTerm();
        this.expectIdent("as");
        const patterns = this.parsePattern();
        this.expect("(");
        const init = this.parseFilter();
        this.expect(";");
        const update = this.parseFilter();
        let extract: Node = null;
        if (name === "foreach" && this.at(";")) { this.next(); extract = this.parseFilter(); }
        this.expect(")");
        return this.parseSuffixes({ t: name, src, patterns, init, update, extract });
      }
      if (name === "true") { this.next(); return this.parseSuffixes({ t: "lit", v: true }); }
      if (name === "false") { this.next(); return this.parseSuffixes({ t: "lit", v: false }); }
      if (name === "null") { this.next(); return this.parseSuffixes({ t: "lit", v: null }); }
      if (name === "__loc__") { this.next(); return this.parseSuffixes({ t: "loc" }); }
      // function call
      this.next();
      const args: Node[] = [];
      if (this.at("(")) {
        this.next();
        if (!this.at(")")) {
          for (;;) {
            args.push(this.parseFilter());
            if (this.at(";")) { this.next(); continue; }
            break;
          }
        }
        this.expect(")");
      }
      return this.parseSuffixes({ t: "call", name, args });
    }
    throw errMsg("Syntax error: unexpected token " + t.k);
  }
  parseIf(): Node {
    const cond = this.parseFilter();
    this.expectIdent("then");
    const then = this.parseFilter();
    const elifs: { cond: Node; then: Node }[] = [];
    while (this.atIdent("elif")) {
      this.next();
      const c = this.parseFilter();
      this.expectIdent("then");
      const th = this.parseFilter();
      elifs.push({ cond: c, then: th });
    }
    let els: Node = { t: "id" };
    if (this.atIdent("else")) { this.next(); els = this.parseFilter(); }
    this.expectIdent("end");
    return { t: "if", cond, then, elifs, els };
  }
  parseObject(): Node {
    this.expect("{");
    const entries: { key: Node; value: Node }[] = [];
    if (!this.at("}")) {
      for (;;) {
        entries.push(this.parseObjectEntry());
        if (this.at(",")) { this.next(); continue; }
        break;
      }
    }
    this.expect("}");
    return { t: "obj", entries };
  }
  parseObjectEntry(): { key: Node; value: Node } {
    const t = this.peek();
    let key: Node;
    let shorthandField: string | null = null;
    if (t.k === "str") {
      this.next();
      if (t.parts!.some((p) => p.toks)) { key = strNode(t); }
      else { key = { t: "lit", v: plainString(t) }; shorthandField = plainString(t); }
    } else if (t.k === "ident") {
      this.next();
      key = { t: "lit", v: t.v };
      shorthandField = t.v;
    } else if (t.k === "var") {
      this.next();
      key = { t: "var", name: t.v };
    } else if (t.k === "(") {
      this.next();
      key = this.parseFilter();
      this.expect(")");
    } else {
      throw errMsg("Syntax error: bad object key");
    }
    if (this.at(":")) {
      this.next();
      const value = this.parseObjValue();
      return { key, value };
    }
    if (shorthandField !== null) {
      return { key, value: { t: "suffix", base: { t: "id" }, suffix: { k: "field", name: shorthandField } } };
    }
    if (t.k === "var") {
      // {$x} shorthand: key is $x's value, value is .[$x]
      return { key, value: { t: "getpath1", key } };
    }
    throw errMsg("Syntax error: expected ':' in object entry");
  }
  parsePattern(): Node {
    const t = this.peek();
    if (t.k === "var") { this.next(); return { p: "var", name: t.v }; }
    if (t.k === "[") {
      this.next();
      const items: Node[] = [];
      if (!this.at("]")) {
        for (;;) { items.push(this.parsePattern()); if (this.at(",")) { this.next(); continue; } break; }
      }
      this.expect("]");
      return { p: "arr", items };
    }
    if (t.k === "{") {
      this.next();
      const entries: { key: string; pattern: Node }[] = [];
      if (!this.at("}")) {
        for (;;) {
          const kt = this.next();
          if (kt.k === "var") {
            entries.push({ key: kt.v, pattern: { p: "var", name: kt.v } });
          } else if (kt.k === "ident" || kt.k === "str") {
            const keyName = kt.k === "ident" ? kt.v : plainString(kt);
            this.expect(":");
            entries.push({ key: keyName, pattern: this.parsePattern() });
          } else throw errMsg("Syntax error: bad pattern");
          if (this.at(",")) { this.next(); continue; }
          break;
        }
      }
      this.expect("}");
      return { p: "obj", entries };
    }
    throw errMsg("Syntax error: bad pattern");
  }
  parseSuffixes(node: Node): Node {
    for (;;) {
      if (this.at("field")) {
        const n = this.next();
        node = { t: "suffix", base: node, suffix: { k: "field", name: n.v } };
        continue;
      }
      if (this.at("fieldstr")) {
        const n = this.next();
        node = { t: "suffix", base: node, suffix: { k: "field", name: plainString(n) } };
        continue;
      }
      if (this.at(".")) {
        const save = this.i;
        this.next();
        if (this.at("[")) { node = this.parseBracketSuffix(node); continue; }
        this.i = save;
        break;
      }
      if (this.at("[")) { node = this.parseBracketSuffix(node); continue; }
      if (this.at("?")) { this.next(); node = { t: "try", e: node, catch: null }; continue; }
      break;
    }
    return node;
  }
  parseBracketSuffix(node: Node): Node {
    this.expect("[");
    if (this.at("]")) { this.next(); return { t: "suffix", base: node, suffix: { k: "iter" } }; }
    if (this.at(":")) {
      this.next();
      const to = this.at("]") ? null : this.parseFilter();
      this.expect("]");
      return { t: "suffix", base: node, suffix: { k: "slice", from: null, to } };
    }
    const e1 = this.parseFilter();
    if (this.at(":")) {
      this.next();
      const to = this.at("]") ? null : this.parseFilter();
      this.expect("]");
      return { t: "suffix", base: node, suffix: { k: "slice", from: e1, to } };
    }
    this.expect("]");
    return { t: "suffix", base: node, suffix: { k: "index", expr: e1 } };
  }
}
function plainString(tok: Tok): string {
  let out = "";
  for (const p of tok.parts!) {
    if (p.toks) throw errMsg("Syntax error: interpolation not allowed here");
    out += p.s;
  }
  return out;
}
function strNode(tok: Tok): Node {
  const parts = tok.parts!.map((p) => {
    if (p.toks) {
      const sub = new Parser([...p.toks, { k: "eof" }]);
      const e = sub.parseFilter();
      if (!sub.at("eof")) throw errMsg("Syntax error in string interpolation");
      return { e };
    }
    return { s: p.s };
  });
  return { t: "str", parts };
}
function parseProgram(src: string): Node {
  const p = new Parser(tokenize(src));
  const e = p.parseFilter();
  if (!p.at("eof")) throw errMsg("Syntax error: trailing tokens");
  return e;
}

// ---------------- evaluator ----------------
interface Def { params: { name: string; isVar: boolean }[]; body: Node; env: Env }
interface Env {
  vars: Map<string, V>;
  funcs: Map<string, Def[]>;
  thunks: Map<string, { ast: Node; env: Env }>;
  parent: Env | null;
}
function rootEnv(): Env {
  const vars = new Map<string, V>();
  let envObj: Record<string, string> = {};
  try {
    const p = (globalThis as any).process;
    if (p && p.env) envObj = { ...p.env };
  } catch { /* ignore */ }
  vars.set("ENV", envObj);
  return { vars, funcs: new Map(), thunks: new Map(), parent: null };
}
function childEnv(parent: Env, vars?: Map<string, V>, funcs?: Map<string, Def[]>, thunks?: Map<string, { ast: Node; env: Env }>): Env {
  return { vars: vars ?? new Map(), funcs: funcs ?? new Map(), thunks: thunks ?? new Map(), parent };
}
function lookupVar(env: Env, name: string): V {
  for (let e: Env | null = env; e; e = e.parent) {
    if (e.vars.has(name)) return e.vars.get(name);
  }
  throw errMsg("$" + name + " is not defined");
}
function lookupThunk(env: Env, name: string): { ast: Node; env: Env } | null {
  for (let e: Env | null = env; e; e = e.parent) {
    if (e.thunks.has(name)) return e.thunks.get(name)!;
  }
  return null;
}
function lookupFunc(env: Env, name: string, arity: number): Def | null {
  for (let e: Env | null = env; e; e = e.parent) {
    const list = e.funcs.get(name);
    if (list) for (const d of list) if (d.params.length === arity) return d;
  }
  return null;
}
function addDefs(env: Env, defs: Node[]): Env {
  let e = env;
  for (const d of defs) {
    const ne = childEnv(e);
    const def: Def = { params: d.params, body: d.body, env: ne };
    const list = [...(ne.funcs.get(d.name) ?? [])];
    // replace any same-arity def visible only at this level
    ne.funcs.set(d.name, [...list, def]);
    e = ne;
  }
  return e;
}

function* evalExpr(node: Node, input: V, env: Env): Generator<V> {
  switch (node.t) {
    case "lit": yield node.v; return;
    case "id": yield input; return;
    case "loc": yield { file: "", line: 1 }; return;
    case "var": yield lookupVar(env, node.name); return;
    case "str": yield* evalString(node, input, env); return;
    case "arr": {
      if (!node.e) { yield []; return; }
      const out: V[] = [];
      for (const v of evalExpr(node.e, input, env)) out.push(v);
      yield out; return;
    }
    case "obj": yield* evalObj(node, input, env); return;
    case "pipe": {
      for (const v of evalExpr(node.l, input, env)) yield* evalExpr(node.r, v, env);
      return;
    }
    case "comma": yield* evalExpr(node.l, input, env); yield* evalExpr(node.r, input, env); return;
    case "neg": {
      for (const v of evalExpr(node.e, input, env)) {
        if (typeof v !== "number") throw errMsg("Cannot negate " + desc(v));
        yield -v;
      }
      return;
    }
    case "binop": yield* evalBinop(node, input, env); return;
    case "alt": {
      let any = false;
      for (const v of evalExpr(node.l, input, env)) {
        if (v !== false && v !== null) { any = true; yield v; }
      }
      if (!any) yield* evalExpr(node.r, input, env);
      return;
    }
    case "if": {
      for (const c of evalExpr(node.cond, input, env)) {
        if (truthy(c)) yield* evalExpr(node.then, input, env);
        else yield* evalElif(node, 0, input, env);
      }
      return;
    }
    case "bind": {
      for (const v of evalExpr(node.src, input, env)) {
        for (const env2 of bindPattern(node.patterns, v, env)) {
          yield* evalExpr(node.body, input, env2);
        }
      }
      return;
    }
    case "defs": {
      const env2 = addDefs(env, node.defs);
      yield* evalExpr(node.body, input, env2);
      return;
    }
    case "call": yield* evalCall(node, input, env); return;
    case "suffix": {
      for (const v of evalExpr(node.base, input, env)) yield* applySuffix(node.suffix, v, env);
      return;
    }
    case "getpath1": {
      for (const k of evalExpr(node.key, input, env)) yield getPathValue(input, [k]);
      return;
    }
    case "try": {
      try {
        yield* evalExpr(node.e, input, env);
      } catch (e) {
        if (node.catch) {
          const val = e instanceof JqError && e.hasValue ? e.value : (e instanceof Error ? e.message : String(e));
          yield* evalExpr(node.catch, val, env);
        }
      }
      return;
    }
    case "format": {
      if (node.arg) { for (const v of evalExpr(node.arg, input, env)) yield formatValue(node.name, v); }
      else yield formatValue(node.name, input);
      return;
    }
    case "recurse0": yield* recurseGen(input, (v) => tryChildren(v), () => true); return;
    case "update": yield* evalUpdate(node, input, env); return;
    case "reduce": {
      let states: V[] = [...evalExpr(node.init, input, env)];
      for (const v of evalExpr(node.src, input, env)) {
        const next: V[] = [];
        for (const st of states) {
          for (const env2 of bindPattern(node.patterns, v, env)) {
            for (const nv of evalExpr(node.update, st, env2)) next.push(nv);
          }
        }
        states = next;
      }
      yield* states;
      return;
    }
    case "foreach": {
      let states: V[] = [...evalExpr(node.init, input, env)];
      for (const v of evalExpr(node.src, input, env)) {
        const next: V[] = [];
        for (const st of states) {
          for (const env2 of bindPattern(node.patterns, v, env)) {
            for (const nv of evalExpr(node.update, st, env2)) next.push(nv);
          }
        }
        states = next;
        for (const st of states) {
          if (node.extract) yield* evalExpr(node.extract, st, env);
          else yield st;
        }
      }
      return;
    }
  }
  throw errMsg("Internal: unknown node " + node.t);
}
function* evalElif(node: Node, idx: number, input: V, env: Env): Generator<V> {
  if (idx < node.elifs.length) {
    const el = node.elifs[idx];
    for (const c of evalExpr(el.cond, input, env)) {
      if (truthy(c)) yield* evalExpr(el.then, input, env);
      else yield* evalElif(node, idx + 1, input, env);
    }
  } else {
    yield* evalExpr(node.els, input, env);
  }
}
function* evalString(node: Node, input: V, env: Env): Generator<V> {
  let acc: string[] = [""];
  for (const part of node.parts) {
    if (part.s !== undefined) {
      acc = acc.map((a) => a + part.s);
    } else {
      const next: string[] = [];
      for (const a of acc) for (const v of evalExpr(part.e, input, env)) next.push(a + toStr(v));
      acc = next;
    }
  }
  yield* acc;
}
function* evalObj(node: Node, input: V, env: Env): Generator<V> {
  let acc: V[] = [{}];
  for (const entry of node.entries) {
    const next: V[] = [];
    for (const obj of acc) {
      for (const k of evalExpr(entry.key, input, env)) {
        if (typeof k !== "string") throw errMsg("Object keys must be strings");
        for (const v of evalExpr(entry.value, input, env)) {
          const o = { ...obj };
          o[k] = v;
          next.push(o);
        }
      }
    }
    acc = next;
  }
  yield* acc;
}
function* bindPattern(pat: Node, value: V, env: Env): Generator<Env> {
  if (pat.p === "var") {
    yield childEnv(env, new Map([[pat.name, value]]));
    return;
  }
  if (pat.p === "arr") {
    let envs: Env[] = [env];
    for (let idx = 0; idx < pat.items.length; idx++) {
      const sub = value === null ? null : indexValue(value, idx);
      const next: Env[] = [];
      for (const e of envs) for (const e2 of bindPattern(pat.items[idx], sub, e)) next.push(e2);
      envs = next;
    }
    yield* envs;
    return;
  }
  // obj pattern
  let envs: Env[] = [env];
  for (const ent of pat.entries) {
    const sub = value === null ? null : fieldValue(value, ent.key);
    const next: Env[] = [];
    for (const e of envs) for (const e2 of bindPattern(ent.pattern, sub, e)) next.push(e2);
    envs = next;
  }
  yield* envs;
}

// ---- field / index access with jq-style errors ----
function fieldValue(v: V, name: string): V {
  if (v === null) return null;
  if (typeof v === "object" && !Array.isArray(v)) {
    return Object.prototype.hasOwnProperty.call(v, name) ? v[name] : null;
  }
  throw errMsg("Cannot index " + typeOf(v) + " with \"" + name + "\"");
}
function indexValue(v: V, idx: V): V {
  if (typeof idx === "string") return fieldValue(v, idx);
  if (typeof idx === "number") {
    if (v === null) return null;
    if (Array.isArray(v)) {
      const t = Math.trunc(idx);
      const i = t < 0 ? v.length + t : t;
      return i >= 0 && i < v.length ? v[i] : null;
    }
    throw errMsg("Cannot index " + typeOf(v) + " with number");
  }
  throw errMsg("Cannot index " + typeOf(v) + " with " + typeOf(idx));
}
function sliceValue(v: V, from: V, to: V): V {
  if (v === null) return null;
  const norm = (x: V): number | undefined => {
    if (x === null || x === undefined) return undefined;
    if (typeof x !== "number") throw errMsg("Cannot slice with " + typeOf(x));
    return Math.trunc(x);
  };
  const a = norm(from), b = norm(to);
  if (Array.isArray(v)) return v.slice(a, b);
  if (typeof v === "string") return cpSlice(v, a, b);
  throw errMsg("Cannot index " + typeOf(v) + " with object");
}
function* iterateValues(v: V): Generator<V> {
  if (Array.isArray(v)) { yield* v; return; }
  if (v !== null && typeof v === "object") { for (const k of Object.keys(v)) yield v[k]; return; }
  throw errMsg("Cannot iterate over: " + toJsonStr(v));
}
function tryChildren(v: V): V[] {
  if (Array.isArray(v)) return v;
  if (v !== null && typeof v === "object") return Object.keys(v).map((k) => v[k]);
  return [];
}
function* applySuffix(suffix: Node, v: V, env: Env): Generator<V> {
  switch (suffix.k) {
    case "field": yield fieldValue(v, suffix.name); return;
    case "index": {
      for (const idx of evalExpr(suffix.expr, v, env)) yield indexValue(v, idx);
      return;
    }
    case "slice": {
      const froms = suffix.from ? [...evalExpr(suffix.from, v, env)] : [null];
      const tos = suffix.to ? [...evalExpr(suffix.to, v, env)] : [null];
      for (const f of froms) for (const t of tos) yield sliceValue(v, f, t);
      return;
    }
    case "iter": yield* iterateValues(v); return;
  }
  throw errMsg("Internal: bad suffix");
}

// ---- binary operators ----
function arith(op: string, l: V, r: V): V {
  switch (op) {
    case "+": {
      if (l === null) return r;
      if (r === null) return l;
      if (typeof l === "number" && typeof r === "number") return l + r;
      if (typeof l === "string" && typeof r === "string") return l + r;
      if (Array.isArray(l) && Array.isArray(r)) return [...l, ...r];
      if (typeof l === "object" && typeof r === "object" && !Array.isArray(l) && !Array.isArray(r)) return { ...l, ...r };
      throw errMsg(desc(l) + " and " + desc(r) + " cannot be added");
    }
    case "-": {
      if (typeof l === "number" && typeof r === "number") return l - r;
      if (Array.isArray(l) && Array.isArray(r)) return l.filter((x) => !r.some((y) => deepEqual(x, y)));
      throw errMsg(desc(l) + " and " + desc(r) + " cannot be subtracted");
    }
    case "*": {
      if (typeof l === "number" && typeof r === "number") return l * r;
      if (typeof l === "string" && typeof r === "number") return repeatStr(l, r);
      if (typeof l === "number" && typeof r === "string") return repeatStr(r, l);
      if (typeof l === "object" && typeof r === "object" && !Array.isArray(l) && !Array.isArray(r)) return deepMerge(l, r);
      throw errMsg(desc(l) + " and " + desc(r) + " cannot be multiplied");
    }
    case "/": {
      if (typeof l === "number" && typeof r === "number") {
        if (r === 0) throw errMsg("number (" + fmtNum(l) + ") and number (0) cannot be divided because the divisor is zero");
        return l / r;
      }
      if (typeof l === "string" && typeof r === "string") {
        if (r === "") return codepoints(l);
        return l.split(r);
      }
      throw errMsg(desc(l) + " and " + desc(r) + " cannot be divided");
    }
    case "%": {
      if (typeof l === "number" && typeof r === "number") {
        if (Math.trunc(r) === 0) throw errMsg("number (" + fmtNum(l) + ") and number (" + fmtNum(r) + ") cannot be divided because the divisor is zero");
        return Math.trunc(l) % Math.trunc(r);
      }
      throw errMsg(desc(l) + " and " + desc(r) + " cannot be divided");
    }
  }
  throw errMsg("Internal: bad arith op");
}
function repeatStr(s: string, n: number): V {
  if (n < 0) return null;
  const c = Math.floor(n);
  if (c === 0) return "";
  return s.repeat(c);
}
function deepMerge(a: V, b: V): V {
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const out: Record<string, V> = { ...a };
    for (const k of Object.keys(b)) {
      out[k] = Object.prototype.hasOwnProperty.call(a, k) ? deepMerge(a[k], b[k]) : b[k];
    }
    return out;
  }
  return b;
}
function* evalBinop(node: Node, input: V, env: Env): Generator<V> {
  const op = node.op;
  for (const l of evalExpr(node.l, input, env)) {
    for (const r of evalExpr(node.r, input, env)) {
      switch (op) {
        case "and": yield truthy(l) && truthy(r); break;
        case "or": yield truthy(l) || truthy(r); break;
        case "==": yield deepEqual(l, r); break;
        case "!=": yield !deepEqual(l, r); break;
        case "<": yield compare(l, r) < 0; break;
        case ">": yield compare(l, r) > 0; break;
        case "<=": yield compare(l, r) <= 0; break;
        case ">=": yield compare(l, r) >= 0; break;
        default: yield arith(op, l, r);
      }
    }
  }
}

// ---- paths ----
function getPathValue(v: V, path: V[]): V {
  let cur = v;
  for (const k of path) {
    if (cur === null) return null;
    cur = indexValue(cur, k);
  }
  return cur;
}
function setPath(v: V, path: V[], val: V): V {
  if (path.length === 0) return val;
  const head = path[0], rest = path.slice(1);
  if (typeof head === "string") {
    if (v !== null && (typeof v !== "object" || Array.isArray(v))) {
      throw errMsg("Cannot index " + typeOf(v) + " with \"" + head + "\"");
    }
    const obj: Record<string, V> = v === null ? {} : { ...v };
    obj[head] = setPath(Object.prototype.hasOwnProperty.call(obj, head) ? obj[head] : null, rest, val);
    return obj;
  }
  if (typeof head === "number") {
    if (v !== null && !Array.isArray(v)) throw errMsg("Cannot index " + typeOf(v) + " with number");
    const arr: V[] = v === null ? [] : v.slice();
    let idx = head < 0 ? arr.length + head : head;
    if (idx < 0) throw errMsg("Out of bounds negative array index");
    while (arr.length < idx) arr.push(null);
    if (arr.length === idx) arr.push(setPath(null, rest, val));
    else arr[idx] = setPath(arr[idx], rest, val);
    return arr;
  }
  throw errMsg("Invalid path component");
}
function pathCompare(a: V[], b: V[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const c = compare(a[i], b[i]);
    if (c !== 0) return c;
  }
  return a.length - b.length;
}
function delPaths(v: V, paths: V[][]): V {
  const uniq: V[][] = [];
  for (const p of paths) if (!uniq.some((q) => deepEqual(q, p))) uniq.push(p);
  uniq.sort((a, b) => pathCompare(b, a)); // descending
  let root = deepClone(v);
  for (const p of uniq) {
    if (p.length === 0) { root = null; continue; }
    let parent = root;
    let ok = true;
    for (let i = 0; i < p.length - 1; i++) {
      if (parent === null || typeof parent !== "object") { ok = false; break; }
      parent = parent[p[i] as any];
    }
    if (!ok || parent === null || typeof parent !== "object") continue;
    const last = p[p.length - 1];
    if (Array.isArray(parent) && typeof last === "number") {
      const idx = last < 0 ? parent.length + last : last;
      if (idx >= 0 && idx < parent.length) parent.splice(idx, 1);
    } else if (!Array.isArray(parent) && typeof last === "string") {
      delete parent[last];
    }
  }
  return root;
}
// Evaluate a path expression AST against input, returning all paths it denotes.
function evalPathExpr(node: Node, input: V, env: Env): V[][] {
  if (node.t === "comma") {
    return [...evalPathExpr(node.l, input, env), ...evalPathExpr(node.r, input, env)];
  }
  // flatten suffix chain
  const suffixes: Node[] = [];
  let base = node;
  while (base.t === "suffix") { suffixes.unshift(base.suffix); base = base.base; }
  if (base.t !== "id") throw errMsg("Invalid path expression");
  let states: { path: V[]; value: V }[] = [{ path: [], value: input }];
  for (const sfx of suffixes) {
    const next: { path: V[]; value: V }[] = [];
    for (const st of states) {
      if (sfx.k === "field") {
        next.push({ path: [...st.path, sfx.name], value: fieldValue(st.value, sfx.name) });
      } else if (sfx.k === "index") {
        for (const idx of evalExpr(sfx.expr, st.value, env)) {
          if (typeof idx !== "string" && typeof idx !== "number") throw errMsg("Invalid path expression");
          next.push({ path: [...st.path, idx], value: indexValue(st.value, idx) });
        }
      } else if (sfx.k === "iter") {
        if (Array.isArray(st.value)) {
          st.value.forEach((el, i) => next.push({ path: [...st.path, i], value: el }));
        } else if (st.value !== null && typeof st.value === "object") {
          for (const k of Object.keys(st.value)) next.push({ path: [...st.path, k], value: st.value[k] });
        } else {
          throw errMsg("Cannot iterate over: " + toJsonStr(st.value));
        }
      } else {
        throw errMsg("Invalid path expression");
      }
    }
    states = next;
  }
  return states.map((s) => s.path);
}
function* evalUpdate(node: Node, input: V, env: Env): Generator<V> {
  const paths = evalPathExpr(node.path, input, env);
  if (node.op === "=") {
    for (const rv of evalExpr(node.rhs, input, env)) {
      let result = input;
      for (const p of paths) result = setPath(result, p, rv);
      yield result;
    }
    return;
  }
  // |= and arithmetic-assign: compute an action per path against the original input
  const sets: { p: V[]; v: V }[] = [];
  const dels: V[][] = [];
  for (const p of paths) {
    const cur = getPathValue(input, p);
    let gen: Generator<V>;
    if (node.op === "|=") {
      gen = evalExpr(node.rhs, cur, env);
    } else {
      const bop = node.op[0];
      const rhsVals = [...evalExpr(node.rhs, input, env)];
      const first = rhsVals.length ? arith(bop, cur, rhsVals[0]) : undefined;
      gen = (function* () { if (rhsVals.length) yield first; })();
    }
    const firstRes = gen.next();
    if (firstRes.done) dels.push(p);
    else sets.push({ p, v: firstRes.value });
  }
  let result = input;
  for (const s of sets) result = setPath(result, s.p, s.v);
  if (dels.length) result = delPaths(result, dels);
  yield result;
}
function* recurseGen(v: V, step: (x: V) => V[], cond: (x: V) => boolean): Generator<V> {
  if (!cond(v)) return;
  yield v;
  for (const c of step(v)) yield* recurseGen(c, step, cond);
}

// ---------------- formats (@csv, @json, ...) ----------------
function base64Encode(s: string): string {
  const B = (globalThis as any).Buffer;
  if (B) return B.from(s, "utf8").toString("base64");
  return btoa(unescape(encodeURIComponent(s)));
}
function base64Decode(s: string): string {
  const B = (globalThis as any).Buffer;
  if (B) return B.from(s, "base64").toString("utf8");
  return decodeURIComponent(escape(atob(s)));
}
function formatValue(name: string, v: V): string {
  switch (name) {
    case "text": return toStr(v);
    case "json": return toJsonStr(v);
    case "csv": {
      if (!Array.isArray(v)) throw errMsg(desc(v) + " cannot be formatted as csv");
      return v.map((x) => {
        if (x === null) return "";
        if (typeof x === "number") return fmtNum(x);
        if (typeof x === "boolean") return x ? "true" : "false";
        if (typeof x === "string") return "\"" + x.replace(/"/g, "\"\"") + "\"";
        throw errMsg(desc(x) + " cannot be formatted as csv");
      }).join(",");
    }
    case "tsv": {
      if (!Array.isArray(v)) throw errMsg(desc(v) + " cannot be formatted as tsv");
      return v.map((x) => {
        if (x === null) return "";
        if (typeof x === "object") throw errMsg(desc(x) + " cannot be formatted as tsv");
        return toStr(x).replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
      }).join("\t");
    }
    case "html": {
      return toStr(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/'/g, "&apos;").replace(/"/g, "&quot;");
    }
    case "sh": {
      if (Array.isArray(v)) return v.map((x) => formatValue("sh", x)).join(" ");
      if (v === null) return "null";
      if (typeof v === "number") return fmtNum(v);
      if (typeof v === "boolean") return v ? "true" : "false";
      if (typeof v === "string") return "'" + v.replace(/'/g, "'\\''") + "'";
      throw errMsg(desc(v) + " cannot be escaped for shell");
    }
    case "base64": return base64Encode(toStr(v));
    case "base64d": {
      if (typeof v !== "string") throw errMsg("base64d input must be a string");
      return base64Decode(v);
    }
    case "uri": {
      const s = toStr(v);
      const bytes = new TextEncoder().encode(s);
      let out = "";
      for (const b of bytes) {
        const ch = String.fromCharCode(b);
        out += /[A-Za-z0-9\-_.~]/.test(ch) ? ch : "%" + b.toString(16).toUpperCase().padStart(2, "0");
      }
      return out;
    }
  }
  throw errMsg("Unknown format: @" + name);
}

// ---------------- regex (subset of Oniguruma via JS RegExp) ----------------
const POSIX: Record<string, string> = {
  alpha: "A-Za-z", digit: "0-9", alnum: "A-Za-z0-9", space: "\\s", upper: "A-Z",
  lower: "a-z", xdigit: "A-Fa-f0-9", blank: " \\t", cntrl: "\\x00-\\x1F\\x7F",
  print: "\\x20-\\x7E", graph: "\\x21-\\x7E", word: "A-Za-z0-9_",
  punct: "!\"#$%&'()*+,\\-./:;<=>?@[\\]^_`{|}~",
};
function convertPosix(pat: string): string {
  return pat.replace(/\[\[:([a-z]+):\]\]/g, (m, name) => POSIX[name] ? "[" + POSIX[name] + "]" : m);
}
function stripExtended(pat: string): string {
  let out = "", inClass = false;
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === "\\" && i + 1 < pat.length) { out += c + pat[i + 1]; i++; continue; }
    if (c === "[") inClass = true;
    if (c === "]") inClass = false;
    if (inClass) { out += c; continue; }
    if (/\s/.test(c)) continue;
    if (c === "#") { while (i + 1 < pat.length && pat[i + 1] !== "\n") i++; continue; }
    out += c;
  }
  return out;
}
function scanGroups(pat: string): (string | null)[] {
  const names: (string | null)[] = [];
  let inClass = false;
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === "\\") { i++; continue; }
    if (inClass) { if (c === "]") inClass = false; continue; }
    if (c === "[") { inClass = true; continue; }
    if (c === "(") {
      if (pat[i + 1] === "?") {
        const m = /^\(\?<([A-Za-z_][A-Za-z0-9_]*)>/.exec(pat.slice(i)) || /^\(\?P<([A-Za-z_][A-Za-z0-9_]*)>/.exec(pat.slice(i));
        if (m) { names.push(m[1]); i += m[0].length - 1; }
        continue;
      }
      names.push(null);
    }
  }
  return names;
}
interface CompiledRe { re: RegExp; global: boolean; groupNames: (string | null)[] }
function compileJqRegex(pattern: string, flags: string): CompiledRe {
  let global = false, jsFlags = "";
  let extended = false, literal = false;
  const add = (f: string) => { if (!jsFlags.includes(f)) jsFlags += f; };
  for (const f of flags) {
    switch (f) {
      case "g": global = true; break;
      case "i": add("i"); break;
      case "m": add("m"); break;
      case "s": add("s"); break;
      case "p": add("m"); add("s"); break;
      case "x": extended = true; break;
      case "l": literal = true; break;
      case "n": break;
      default: throw errMsg("Invalid regex flag: " + f);
    }
  }
  let pat = pattern;
  if (literal) pat = pat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  else {
    if (extended) pat = stripExtended(pat);
    pat = convertPosix(pat);
    pat = pat.replace(/\\h/g, "[0-9A-Fa-f]").replace(/\\H/g, "[^0-9A-Fa-f]");
    pat = pat.replace(/\\A/g, "^").replace(/\\z/g, "$");
  }
  let re: RegExp;
  try { re = new RegExp(pat, jsFlags + "gd"); }
  catch { throw errMsg("Invalid regex: " + pattern); }
  return { re, global, groupNames: scanGroups(pat) };
}
interface MatchRec { m: RegExpExecArray; groupNames: (string | null)[] }
function allMatches(str: string, pattern: string, flags: string, forceGlobal: boolean): MatchRec[] {
  const c = compileJqRegex(pattern, flags);
  const out: MatchRec[] = [];
  c.re.lastIndex = 0;
  for (;;) {
    const m = c.re.exec(str);
    if (!m) break;
    out.push({ m, groupNames: c.groupNames });
    if (m[0] === "") c.re.lastIndex += 1;
    if (!(forceGlobal || c.global)) break;
  }
  return out;
}
function matchObj(rec: MatchRec, str: string): V {
  const m = rec.m as any;
  const captures: V[] = [];
  for (let gi = 1; gi < m.length; gi++) {
    const ind = m.indices ? m.indices[gi] : undefined;
    if (!ind || m[gi] === undefined) {
      captures.push({ offset: -1, length: 0, string: null, name: rec.groupNames[gi - 1] ?? null });
    } else {
      captures.push({
        offset: cpLength(str.slice(0, ind[0])),
        length: cpLength(m[gi]),
        string: m[gi],
        name: rec.groupNames[gi - 1] ?? null,
      });
    }
  }
  return { offset: cpLength(str.slice(0, m.index)), length: cpLength(m[0]), string: m[0], captures };
}
function capturesObj(rec: MatchRec): Record<string, V> {
  const m = rec.m;
  const obj: Record<string, V> = {};
  for (let gi = 1; gi < m.length; gi++) {
    const name = rec.groupNames[gi - 1];
    if (name) obj[name] = m[gi] === undefined ? null : m[gi];
  }
  return obj;
}
function regexArgs(node: Node, input: V, env: Env): { pattern: string; flags: string } {
  const p = [...evalExpr(node.args[0], input, env)][0];
  if (typeof p !== "string") throw errMsg("Regex pattern must be a string");
  let flags = "";
  if (node.args.length > 1) {
    const f = [...evalExpr(node.args[1], input, env)][0];
    if (typeof f !== "string") throw errMsg("Regex flags must be a string");
    flags = f;
  }
  return { pattern: p, flags };
}
function strArg(args: V[][], i: number, what: string): string {
  const v = args[i] && args[i][0];
  if (typeof v !== "string") throw errMsg(what + " must be a string");
  return v;
}
function strInput(input: V, what: string): string {
  if (typeof input !== "string") throw errMsg(what + " input must be a string");
  return input;
}

// ---------------- function calls ----------------
function* applyDef(def: Def, argAsts: Node[], input: V, callerEnv: Env): Generator<V> {
  function* rec(i: number, envAcc: Env): Generator<V> {
    if (i === def.params.length) { yield* evalExpr(def.body, input, envAcc); return; }
    const p = def.params[i];
    if (p.isVar) {
      for (const v of evalExpr(argAsts[i], input, callerEnv)) {
        yield* rec(i + 1, childEnv(envAcc, new Map([[p.name, v]])));
      }
    } else {
      yield* rec(i + 1, childEnv(envAcc, undefined, undefined, new Map([[p.name, { ast: argAsts[i], env: callerEnv }]])));
    }
  }
  yield* rec(0, def.env);
}
function keyFn(args: Node[], env: Env): (el: V) => V[] {
  return (el: V) => {
    const k: V[] = [];
    for (const a of args) for (const v of evalExpr(a, el, env)) k.push(v);
    return k;
  };
}
function sortByImpl(input: V, kf: (el: V) => V[]): V[] {
  if (!Array.isArray(input)) throw errMsg("Cannot iterate over: " + toJsonStr(input));
  const decorated = input.map((el) => ({ el, key: kf(el) }));
  decorated.sort((a, b) => compare(a.key, b.key));
  return decorated.map((d) => d.el);
}
function anyCond(outs: V[], condAst: Node, env: Env): boolean {
  return outs.some((o) => [...evalExpr(condAst, o, env)].some(truthy));
}
const SPECIALS: Record<string, (node: Node, input: V, env: Env) => Generator<V>> = {
  "map/1": function* (node, input, env) {
    const out: V[] = [];
    for (const el of iterateValues(input)) for (const v of evalExpr(node.args[0], el, env)) out.push(v);
    yield out;
  },
  "map_values/1": function* (node, input, env) {
    const f = node.args[0];
    if (Array.isArray(input)) {
      const out: V[] = [];
      for (const el of input) { const r = evalExpr(f, el, env).next(); if (!r.done) out.push(r.value); }
      yield out; return;
    }
    if (input !== null && typeof input === "object") {
      const out: Record<string, V> = {};
      for (const k of Object.keys(input)) { const r = evalExpr(f, input[k], env).next(); if (!r.done) out[k] = r.value; }
      yield out; return;
    }
    throw errMsg("Cannot iterate over: " + toJsonStr(input));
  },
  "select/1": function* (node, input, env) {
    for (const v of evalExpr(node.args[0], input, env)) if (truthy(v)) yield input;
  },
  "unique_by/1": function* (node, input, env) {
    const kf = keyFn(node.args, env);
    const sorted = sortByImpl(input, kf);
    const out: V[] = [];
    let prevKey: V = null, have = false;
    for (const el of sorted) {
      const k = kf(el);
      if (!have || compare(k, prevKey) !== 0) { out.push(el); prevKey = k; have = true; }
    }
    yield out;
  },
  "min_by/1": function* (node, input, env) {
    if (!Array.isArray(input)) throw errMsg("Cannot iterate over: " + toJsonStr(input));
    const kf = keyFn(node.args, env);
    let best: V = null, bestKey: V = null, have = false;
    for (const el of input) { const k = kf(el); if (!have || compare(k, bestKey) < 0) { best = el; bestKey = k; have = true; } }
    yield best;
  },
  "max_by/1": function* (node, input, env) {
    if (!Array.isArray(input)) throw errMsg("Cannot iterate over: " + toJsonStr(input));
    const kf = keyFn(node.args, env);
    let best: V = null, bestKey: V = null, have = false;
    for (const el of input) { const k = kf(el); if (!have || compare(k, bestKey) > 0) { best = el; bestKey = k; have = true; } }
    yield best;
  },
  "any/1": function* (node, input, env) {
    const els = [...iterateValues(input)];
    yield els.some((el) => [...evalExpr(node.args[0], el, env)].some(truthy));
  },
  "any/2": function* (node, input, env) {
    const outs = [...evalExpr(node.args[0], input, env)];
    yield outs.length > 0 && anyCond(outs, node.args[1], env);
  },
  "all/1": function* (node, input, env) {
    const els = [...iterateValues(input)];
    yield els.every((el) => [...evalExpr(node.args[0], el, env)].some(truthy));
  },
  "all/2": function* (node, input, env) {
    const outs = [...evalExpr(node.args[0], input, env)];
    yield outs.every((o) => [...evalExpr(node.args[1], o, env)].some(truthy));
  },
  "limit/2": function* (node, input, env) {
    const n = [...evalExpr(node.args[0], input, env)][0];
    if (typeof n !== "number") throw errMsg("Limit must be a number");
    if (n < 0) { yield* evalExpr(node.args[1], input, env); return; }
    let c = 0;
    for (const v of evalExpr(node.args[1], input, env)) {
      if (c >= n) break;
      yield v; c++;
    }
  },
  "first/0": function* (_node, input) { yield indexValue(input, 0); },
  "first/1": function* (node, input, env) {
    const r = evalExpr(node.args[0], input, env).next();
    if (!r.done) yield r.value;
  },
  "last/0": function* (_node, input) { yield indexValue(input, -1); },
  "last/1": function* (node, input, env) {
    let have = false, last: V = null;
    for (const v of evalExpr(node.args[0], input, env)) { have = true; last = v; }
    if (have) yield last;
  },
  "nth/1": function* (node, input, env) {
    const n = [...evalExpr(node.args[0], input, env)][0];
    if (typeof n !== "number") throw errMsg("nth index must be a number");
    yield indexValue(input, n);
  },
  "nth/2": function* (node, input, env) {
    const n = [...evalExpr(node.args[0], input, env)][0];
    if (typeof n !== "number") throw errMsg("nth index must be a number");
    let i = 0;
    for (const v of evalExpr(node.args[1], input, env)) {
      if (i === n) { yield v; return; }
      i++;
    }
  },
  "recurse/0": function* (_node, input) { yield* recurseGen(input, (v) => tryChildren(v), () => true); },
  "recurse/1": function* (node, input, env) {
    const f = node.args[0];
    yield* recurseGen(input, (x) => [...evalExpr(f, x, env)], () => true);
  },
  "recurse/2": function* (node, input, env) {
    const f = node.args[0], c = node.args[1];
    yield* recurseGen(input, (x) => [...evalExpr(f, x, env)], (x) => [...evalExpr(c, x, env)].some(truthy));
  },
  "while/2": function* (node, input, env) {
    const c = node.args[0], u = node.args[1];
    function* w(v: V): Generator<V> {
      if ([...evalExpr(c, v, env)].some(truthy)) {
        yield v;
        for (const nv of evalExpr(u, v, env)) yield* w(nv);
      }
    }
    yield* w(input);
  },
  "until/2": function* (node, input, env) {
    const c = node.args[0], u = node.args[1];
    function* u2(v: V): Generator<V> {
      if ([...evalExpr(c, v, env)].some(truthy)) { yield v; return; }
      for (const nv of evalExpr(u, v, env)) yield* u2(nv);
    }
    yield* u2(input);
  },
  "repeat/1": function* (node, input, env) {
    for (;;) {
      let any = false;
      for (const v of evalExpr(node.args[0], input, env)) { any = true; yield v; }
      if (!any) return;
    }
  },
  "walk/1": function* (node, input, env) {
    const f = node.args[0];
    const DROP = { drop: true };
    const rec = (v: V): V => {
      let mid: V = v;
      if (Array.isArray(v)) {
        mid = [];
        for (const el of v) { const w = rec(el); if (w !== DROP) mid.push(w); }
      } else if (v !== null && typeof v === "object") {
        mid = {};
        for (const k of Object.keys(v)) { const w = rec(v[k]); if (w !== DROP) mid[k] = w; }
      }
      const outs = [...evalExpr(f, mid, env)];
      return outs.length ? outs[0] : DROP;
    };
    const r = rec(input);
    if (r !== DROP) yield r;
  },
  "with_entries/1": function* (node, input, env) {
    const entries = toEntriesOf(input);
    const mapped: V[] = [];
    for (const e of entries) for (const o of evalExpr(node.args[0], e, env)) mapped.push(o);
    yield fromEntriesOf(mapped);
  },
  "paths/1": function* (node, input, env) {
    const f = node.args[0];
    function* nodes(v: V, path: V[]): Generator<{ path: V[]; value: V }> {
      yield { path, value: v };
      if (Array.isArray(v)) for (let i = 0; i < v.length; i++) yield* nodes(v[i], [...path, i]);
      else if (v !== null && typeof v === "object") for (const k of Object.keys(v)) yield* nodes(v[k], [...path, k]);
    }
    for (const nd of nodes(input, [])) {
      if ([...evalExpr(f, nd.value, env)].some(truthy)) yield nd.path;
    }
  },
  "range/1": function* (node, input, env) {
    const to = [...evalExpr(node.args[0], input, env)][0];
    yield* rangeGen(0, to, 1);
  },
  "range/2": function* (node, input, env) {
    const from = [...evalExpr(node.args[0], input, env)][0];
    const to = [...evalExpr(node.args[1], input, env)][0];
    yield* rangeGen(from, to, 1);
  },
  "range/3": function* (node, input, env) {
    const from = [...evalExpr(node.args[0], input, env)][0];
    const to = [...evalExpr(node.args[1], input, env)][0];
    const by = [...evalExpr(node.args[2], input, env)][0];
    yield* rangeGen(from, to, by);
  },
  "error/0": function* (_node, input) { throw errVal(input); },
  "error/1": function* (node, input, env) {
    const vals = [...evalExpr(node.args[0], input, env)];
    throw errVal(vals.length ? vals[0] : null);
  },
  "match/1": function* (node, input, env) { yield* matchImpl(node, input, env); },
  "match/2": function* (node, input, env) { yield* matchImpl(node, input, env); },
  "capture/1": function* (node, input, env) { yield* captureImpl(node, input, env); },
  "capture/2": function* (node, input, env) { yield* captureImpl(node, input, env); },
  "scan/1": function* (node, input, env) { yield* scanImpl(node, input, env); },
  "scan/2": function* (node, input, env) { yield* scanImpl(node, input, env); },
  "splits/1": function* (node, input, env) { yield* splitsImpl(node, input, env); },
  "splits/2": function* (node, input, env) { yield* splitsImpl(node, input, env); },
  "sub/2": function* (node, input, env) { yield subImpl(node, input, env, false); },
  "sub/3": function* (node, input, env) { yield subImpl(node, input, env, false); },
  "gsub/2": function* (node, input, env) { yield subImpl(node, input, env, true); },
  "gsub/3": function* (node, input, env) { yield subImpl(node, input, env, true); },
};
function* rangeGen(from: V, to: V, by: V): Generator<V> {
  if (typeof from !== "number" || typeof to !== "number" || typeof by !== "number") throw errMsg("Range bounds must be numbers");
  if (by === 0) throw errMsg("Range step cannot be zero");
  if (by > 0) { for (let x = from; x < to; x += by) yield x; }
  else { for (let x = from; x > to; x += by) yield x; }
}
function* matchImpl(node: Node, input: V, env: Env): Generator<V> {
  const s = strInput(input, "match");
  const { pattern, flags } = regexArgs(node, input, env);
  for (const rec of allMatches(s, pattern, flags, false)) yield matchObj(rec, s);
}
function* captureImpl(node: Node, input: V, env: Env): Generator<V> {
  const s = strInput(input, "capture");
  const { pattern, flags } = regexArgs(node, input, env);
  for (const rec of allMatches(s, pattern, flags, false)) yield capturesObj(rec);
}
function* scanImpl(node: Node, input: V, env: Env): Generator<V> {
  const s = strInput(input, "scan");
  const { pattern, flags } = regexArgs(node, input, env);
  for (const rec of allMatches(s, pattern, flags, true)) {
    if (rec.groupNames.length > 0) {
      yield rec.groupNames.map((_n, gi) => (rec.m[gi + 1] === undefined ? null : rec.m[gi + 1]));
    } else yield rec.m[0];
  }
}
function* splitsImpl(node: Node, input: V, env: Env): Generator<V> {
  const s = strInput(input, "splits");
  const { pattern, flags } = regexArgs(node, input, env);
  const c = compileJqRegex(pattern, flags);
  let lastEnd = 0;
  c.re.lastIndex = 0;
  for (;;) {
    const m = c.re.exec(s);
    if (!m) break;
    yield s.slice(lastEnd, cpIndexToUtf16(s, cpLength(s.slice(0, m.index))));
    lastEnd = m.index + m[0].length;
    if (m[0] === "") c.re.lastIndex += 1;
  }
  yield s.slice(lastEnd);
}
function subImpl(node: Node, input: V, env: Env, globalDefault: boolean): V {
  const s = strInput(input, globalDefault ? "gsub" : "sub");
  const p = [...evalExpr(node.args[0], input, env)][0];
  if (typeof p !== "string") throw errMsg("Regex pattern must be a string");
  let flags = "";
  if (node.args.length > 2) {
    const f = [...evalExpr(node.args[2], input, env)][0];
    if (typeof f !== "string") throw errMsg("Regex flags must be a string");
    flags = f;
  }
  const global = globalDefault || flags.includes("g");
  const matches = allMatches(s, p, flags, global);
  if (!matches.length) return s;
  const use = global ? matches : matches.slice(0, 1);
  let out = "";
  let lastEnd = 0;
  for (const rec of use) {
    out += s.slice(lastEnd, rec.m.index);
    const replVals = [...evalExpr(node.args[1], capturesObj(rec), env)];
    out += replVals.length ? toStr(replVals[0]) : "";
    lastEnd = rec.m.index + rec.m[0].length;
  }
  out += s.slice(lastEnd);
  return out;
}
function toEntriesOf(input: V): V[] {
  if (Array.isArray(input)) return input.map((v, i) => ({ key: i, value: v }));
  if (input !== null && typeof input === "object") return Object.keys(input).map((k) => ({ key: k, value: input[k] }));
  throw errMsg(desc2(input) + " has no keys");
}
function fromEntriesOf(input: V): V {
  if (!Array.isArray(input)) throw errMsg("Cannot iterate over: " + toJsonStr(input));
  const out: Record<string, V> = {};
  for (const e of input) {
    if (e === null || typeof e !== "object") throw errMsg("from_entries: entry must be an object");
    const key = e.key !== undefined ? e.key : e.Key !== undefined ? e.Key : e.name;
    if (key === undefined) throw errMsg("from_entries: entry has no key");
    const val = e.value !== undefined ? e.value : e.Value !== undefined ? e.Value : null;
    out[String(key)] = val;
  }
  return out;
}
function containsImpl(a: V, b: V): boolean {
  if (typeof a === "string" && typeof b === "string") return a.includes(b);
  if (Array.isArray(a) && Array.isArray(b)) return b.every((eb) => a.some((ea) => containsImpl(ea, eb)));
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    return Object.keys(b).every((k) => Object.prototype.hasOwnProperty.call(a, k) && containsImpl(a[k], b[k]));
  }
  return deepEqual(a, b);
}
function hasImpl(container: V, k: V): boolean {
  if (Array.isArray(container)) {
    if (typeof k !== "number") throw errMsg("Cannot check whether array has a " + typeOf(k) + " key");
    return Number.isInteger(k) && k >= 0 && k < container.length;
  }
  if (container !== null && typeof container === "object") {
    if (typeof k !== "string") throw errMsg("Cannot check whether object has a " + typeOf(k) + " key");
    return Object.prototype.hasOwnProperty.call(container, k);
  }
  throw errMsg(desc2(container) + " has no keys");
}
function allPaths(input: V): V[][] {
  const out: V[][] = [];
  const rec = (v: V, path: V[]) => {
    if (Array.isArray(v)) v.forEach((el, i) => { const p = [...path, i]; out.push(p); rec(el, p); });
    else if (v !== null && typeof v === "object") for (const k of Object.keys(v)) { const p = [...path, k]; out.push(p); rec(v[k], p); }
  };
  rec(input, []);
  return out;
}
function leafPaths(input: V): V[][] {
  return allPaths(input).filter((p) => {
    const v = getPathValue(input, p);
    const isContainer = (Array.isArray(v) && v.length > 0) || (v !== null && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0);
    return !isContainer;
  });
}
function numCheck(v: V, fname: string): number {
  if (typeof v !== "number") throw errMsg(desc(v) + " cannot be used with " + fname);
  return v;
}
const BUILTINS: Record<string, (input: V, args: V[][]) => Generator<V>> = {
  "length/0": function* (input) {
    if (input === null) yield 0;
    else if (typeof input === "number") yield Math.abs(input);
    else if (typeof input === "string") yield cpLength(input);
    else if (Array.isArray(input)) yield input.length;
    else if (typeof input === "object") yield Object.keys(input).length;
    else throw errMsg(desc2(input) + " has no length");
  },
  "utf8bytelength/0": function* (input) { yield new TextEncoder().encode(strInput(input, "utf8bytelength")).length; },
  "keys/0": function* (input) {
    if (Array.isArray(input)) yield input.map((_x, i) => i);
    else if (input !== null && typeof input === "object") yield Object.keys(input).sort();
    else throw errMsg(desc2(input) + " has no keys");
  },
  "keys_unsorted/0": function* (input) {
    if (Array.isArray(input)) yield input.map((_x, i) => i);
    else if (input !== null && typeof input === "object") yield Object.keys(input);
    else throw errMsg(desc2(input) + " has no keys");
  },
  "has/1": function* (input, args) { yield hasImpl(input, args[0][0]); },
  "in/1": function* (input, args) { yield hasImpl(args[0][0], input); },
  "contains/1": function* (input, args) { yield containsImpl(input, args[0][0]); },
  "inside/1": function* (input, args) { yield containsImpl(args[0][0], input); },
  "values/0": function* (input) { if (input !== null) yield input; },
  "numbers/0": function* (input) { if (typeof input === "number") yield input; },
  "strings/0": function* (input) { if (typeof input === "string") yield input; },
  "arrays/0": function* (input) { if (Array.isArray(input)) yield input; },
  "objects/0": function* (input) { if (input !== null && typeof input === "object" && !Array.isArray(input)) yield input; },
  "booleans/0": function* (input) { if (typeof input === "boolean") yield input; },
  "nulls/0": function* (input) { if (input === null) yield input; },
  "scalars/0": function* (input) { if (!Array.isArray(input) && !(input !== null && typeof input === "object")) yield input; },
  "iterables/0": function* (input) { if (Array.isArray(input) || (input !== null && typeof input === "object")) yield input; },
  "type/0": function* (input) { yield typeOf(input); },
  "not/0": function* (input) { yield !truthy(input); },
  "tostring/0": function* (input) { yield toStr(input); },
  "tonumber/0": function* (input) {
    if (typeof input === "number") { yield input; return; }
    if (typeof input === "string") {
      try {
        const v = JSON.parse(input);
        if (typeof v === "number") { yield v; return; }
      } catch { /* fall through */ }
      throw errMsg(desc(input) + " cannot be parsed as a number");
    }
    throw errMsg(desc(input) + " cannot be parsed as a number");
  },
  "tojson/0": function* (input) { yield toJsonStr(input); },
  "fromjson/0": function* (input) {
    const s = strInput(input, "fromjson");
    try { yield JSON.parse(s); }
    catch { throw errMsg("Invalid JSON"); }
  },
  "ascii_downcase/0": function* (input) { yield strInput(input, "ascii_downcase").replace(/[A-Z]/g, (c) => c.toLowerCase()); },
  "ascii_upcase/0": function* (input) { yield strInput(input, "ascii_upcase").replace(/[a-z]/g, (c) => c.toUpperCase()); },
  "ltrimstr/1": function* (input, args) {
    const s = strInput(input, "ltrimstr");
    const p = args[0][0];
    if (typeof p !== "string") throw errMsg("ltrimstr argument must be a string");
    yield s.startsWith(p) ? s.slice(p.length) : s;
  },
  "rtrimstr/1": function* (input, args) {
    const s = strInput(input, "rtrimstr");
    const p = args[0][0];
    if (typeof p !== "string") throw errMsg("rtrimstr argument must be a string");
    yield p !== "" && s.endsWith(p) ? s.slice(0, s.length - p.length) : s;
  },
  "startswith/1": function* (input, args) { yield strInput(input, "startswith").startsWith(strArg(args, 0, "startswith argument")); },
  "endswith/1": function* (input, args) { yield strInput(input, "endswith").endsWith(strArg(args, 0, "endswith argument")); },
  "split/1": function* (input, args) {
    const s = strInput(input, "split");
    const sep = strArg(args, 0, "split separator");
    yield sep === "" ? codepoints(s) : s.split(sep);
  },
  "join/1": function* (input, args) {
    if (!Array.isArray(input)) throw errMsg("Cannot iterate over: " + toJsonStr(input));
    const sep = args[0][0];
    if (typeof sep !== "string") throw errMsg("Join separator must be a string");
    yield input.map((x) => {
      if (x === null) return "";
      if (typeof x === "string") return x;
      if (typeof x === "number") return fmtNum(x);
      if (typeof x === "boolean") return x ? "true" : "false";
      throw errMsg(desc(x) + " cannot be joined");
    }).join(sep);
  },
  "sort/0": function* (input) {
    if (!Array.isArray(input)) throw errMsg("Cannot iterate over: " + toJsonStr(input));
    yield input.slice().sort(compare);
  },
  "reverse/0": function* (input) {
    if (!Array.isArray(input)) throw errMsg("Cannot iterate over: " + toJsonStr(input));
    yield input.slice().reverse();
  },
  "unique/0": function* (input) {
    if (!Array.isArray(input)) throw errMsg("Cannot iterate over: " + toJsonStr(input));
    const sorted = input.slice().sort(compare);
    yield sorted.filter((x, i) => i === 0 || compare(x, sorted[i - 1]) !== 0);
  },
  "min/0": function* (input) {
    if (!Array.isArray(input)) throw errMsg("Cannot iterate over: " + toJsonStr(input));
    yield input.length ? input.reduce((a, b) => (compare(a, b) <= 0 ? a : b)) : null;
  },
  "max/0": function* (input) {
    if (!Array.isArray(input)) throw errMsg("Cannot iterate over: " + toJsonStr(input));
    yield input.length ? input.reduce((a, b) => (compare(a, b) >= 0 ? a : b)) : null;
  },
  "flatten/0": function* (input) {
    if (!Array.isArray(input)) { yield [input]; return; }
    const out: V[] = [];
    const rec = (arr: V[]) => { for (const el of arr) { if (Array.isArray(el)) rec(el); else out.push(el); } };
    rec(input);
    yield out;
  },
  "flatten/1": function* (input, args) {
    const d = args[0][0];
    if (typeof d !== "number") throw errMsg("flatten depth must be a number");
    if (d <= 0) { yield [input]; return; }
    if (!Array.isArray(input)) throw errMsg("Cannot iterate over: " + toJsonStr(input));
    const rec = (arr: V[], depth: number): V[] => {
      const out: V[] = [];
      for (const el of arr) {
        if (Array.isArray(el) && depth > 0) out.push(...rec(el, depth - 1));
        else out.push(el);
      }
      return out;
    };
    yield rec(input, d);
  },
  "transpose/0": function* (input) {
    if (!Array.isArray(input)) throw errMsg("Cannot iterate over: " + toJsonStr(input));
    for (const row of input) if (!Array.isArray(row)) throw errMsg("Cannot index an array with an array");
    const n = input.reduce((m, r) => Math.max(m, r.length), 0);
    const out: V[] = [];
    for (let j = 0; j < n; j++) out.push(input.map((r) => (j < r.length ? r[j] : null)));
    yield out;
  },
  "floor/0": function* (input) { yield Math.floor(numCheck(input, "floor")); },
  "ceil/0": function* (input) { yield Math.ceil(numCheck(input, "ceil")); },
  "round/0": function* (input) { const x = numCheck(input, "round"); yield Math.sign(x) * Math.round(Math.abs(x)); },
  "sqrt/0": function* (input) { yield Math.sqrt(numCheck(input, "sqrt")); },
  "fabs/0": function* (input) { yield Math.abs(numCheck(input, "fabs")); },
  "exp/0": function* (input) { yield Math.exp(numCheck(input, "exp")); },
  "exp2/0": function* (input) { yield Math.pow(2, numCheck(input, "exp2")); },
  "exp10/0": function* (input) { yield Math.pow(10, numCheck(input, "exp10")); },
  "log/0": function* (input) { yield Math.log(numCheck(input, "log")); },
  "log2/0": function* (input) { yield Math.log2(numCheck(input, "log2")); },
  "log10/0": function* (input) { yield Math.log10(numCheck(input, "log10")); },
  "pow/2": function* (_input, args) { yield Math.pow(numCheck(args[0][0], "pow"), numCheck(args[1][0], "pow")); },
  "to_entries/0": function* (input) { yield toEntriesOf(input); },
  "from_entries/0": function* (input) { yield fromEntriesOf(input); },
  "getpath/1": function* (input, args) {
    const p = args[0][0];
    if (!Array.isArray(p)) throw errMsg("Path must be an array");
    yield getPathValue(input, p);
  },
  "setpath/2": function* (input, args) {
    const p = args[0][0];
    if (!Array.isArray(p)) throw errMsg("Path must be an array");
    yield setPath(input, p, args[1][0]);
  },
  "delpaths/1": function* (input, args) {
    const ps = args[0][0];
    if (!Array.isArray(ps)) throw errMsg("Paths must be an array");
    yield delPaths(input, ps);
  },
  "paths/0": function* (input) { yield* allPaths(input); },
  "leaf_paths/0": function* (input) { yield* leafPaths(input); },
  "explode/0": function* (input) { yield codepoints(strInput(input, "explode")).map((c) => c.codePointAt(0)); },
  "implode/0": function* (input) {
    if (!Array.isArray(input)) throw errMsg("Cannot iterate over: " + toJsonStr(input));
    yield input.map((c) => {
      if (typeof c !== "number" || !Number.isInteger(c) || c < 0 || c > 0x10ffff) throw errMsg("Invalid code point " + toJsonStr(c));
      return String.fromCodePoint(c);
    }).join("");
  },
  "ascii/0": function* (input) {
    const s = strInput(input, "ascii");
    if (s === "") throw errMsg("Cannot determine ascii code of an empty string");
    yield [...s][0].codePointAt(0);
  },
  "test/1": function* (input, args) { yield regexTest(input, args, 0); },
  "test/2": function* (input, args) { yield regexTest(input, args, 1); },
  "index/1": function* (input, args) { yield indexImpl(input, args[0][0], false); },
  "rindex/1": function* (input, args) { yield indexImpl(input, args[0][0], true); },
  "indices/1": function* (input, args) { yield indicesImpl(input, args[0][0]); },
  "combinations/0": function* (input) { yield* combinationsImpl(input); },
  "combinations/1": function* (input, args) {
    const n = args[0][0];
    if (typeof n !== "number" || n < 0) throw errMsg("combinations count must be a non-negative number");
    yield* combinationsImpl(new Array(n).fill(input));
  },
  "toarray/0": function* (input) { yield Array.isArray(input) ? input : [input]; },
  "add/0": function* (input) {
    if (!Array.isArray(input)) throw errMsg("Cannot iterate over: " + toJsonStr(input));
    let acc: V = null;
    for (const el of input) acc = arith("+", acc, el);
    yield acc;
  },
  "any/0": function* (input) { yield [...iterateValues(input)].some(truthy); },
  "all/0": function* (input) { yield [...iterateValues(input)].every(truthy); },
  "now/0": function* () { yield Date.now() / 1000; },
  "inputs/0": function* () { /* single-input context: no further inputs */ },
  "input/0": function* () { throw errMsg("Input exhausted"); },
  "env/0": function* () {
    const p = (globalThis as any).process;
    yield p && p.env ? { ...p.env } : {};
  },
};
function regexTest(input: V, args: V[][], flagsIdx: number): boolean {
  const s = strInput(input, "test");
  const p = args[0][0];
  if (typeof p !== "string") throw errMsg("Regex pattern must be a string");
  const flags = flagsIdx === 1 ? strArg(args, 1, "Regex flags") : "";
  const c = compileJqRegex(p, flags);
  return c.re.test(s);
}
function indexImpl(input: V, needle: V, last: boolean): V {
  const all = indicesImpl(input, needle);
  if (!all.length) return null;
  return last ? all[all.length - 1] : all[0];
}
function indicesImpl(input: V, needle: V): V[] {
  if (typeof input === "string" && typeof needle === "string") {
    if (needle === "") return [];
    const hay = codepoints(input), ndl = codepoints(needle);
    const out: number[] = [];
    for (let i = 0; i + ndl.length <= hay.length;) {
      if (ndl.every((c, j) => hay[i + j] === c)) { out.push(i); i += Math.max(1, ndl.length); }
      else i++;
    }
    return out;
  }
  if (Array.isArray(input)) {
    const out: number[] = [];
    if (Array.isArray(needle)) {
      if (needle.length === 0) return [];
      for (let i = 0; i + needle.length <= input.length;) {
        if (needle.every((c, j) => deepEqual(input[i + j], c))) { out.push(i); i += needle.length; }
        else i++;
      }
      return out;
    }
    input.forEach((el, i) => { if (deepEqual(el, needle)) out.push(i); });
    return out;
  }
  throw errMsg("Cannot index " + typeOf(input));
}
function* combinationsImpl(input: V): Generator<V> {
  if (!Array.isArray(input)) throw errMsg("Cannot iterate over: " + toJsonStr(input));
  for (const arr of input) if (!Array.isArray(arr)) throw errMsg("Cannot iterate over: " + toJsonStr(arr));
  function* rec(i: number, acc: V[]): Generator<V> {
    if (i === input.length) { yield acc; return; }
    for (const el of input[i]) yield* rec(i + 1, [...acc, el]);
  }
  yield* rec(0, []);
}
function* evalCall(node: Node, input: V, env: Env): Generator<V> {
  const name: string = node.name, args: Node[] = node.args;
  if (name === "path" && args.length === 1) {
    for (const p of evalPathExpr(args[0], input, env)) yield p;
    return;
  }
  if (name === "del" && args.length === 1) {
    yield delPaths(input, evalPathExpr(args[0], input, env));
    return;
  }
  if (args.length === 0) {
    const th = lookupThunk(env, name);
    if (th) { yield* evalExpr(th.ast, input, th.env); return; }
  }
  const def = lookupFunc(env, name, args.length);
  if (def) { yield* applyDef(def, args, input, env); return; }
  if ((name === "sort_by" || name === "group_by") && args.length >= 1) {
    const kf = keyFn(args, env);
    const sorted = sortByImpl(input, kf);
    if (name === "sort_by") { yield sorted; return; }
    const groups: V[] = [];
    let prevKey: V = null, have = false;
    for (const el of sorted) {
      const k = kf(el);
      if (!have || compare(k, prevKey) !== 0) { groups.push([el]); prevKey = k; have = true; }
      else groups[groups.length - 1].push(el);
    }
    yield groups;
    return;
  }
  const sp = SPECIALS[name + "/" + args.length];
  if (sp) { yield* sp(node, input, env); return; }
  const b = BUILTINS[name + "/" + args.length];
  if (b) {
    const argVals = args.map((a) => [...evalExpr(a, input, env)]);
    yield* b(input, argVals);
    return;
  }
  throw errMsg(name + "/" + args.length + " is not defined");
}

// ---------------- public API ----------------
const parseCache = new Map<string, Node>();
export function runJq(filter: string, input: unknown): unknown[] {
  let prog = parseCache.get(filter);
  if (!prog) {
    prog = parseProgram(filter);
    parseCache.set(filter, prog);
  }
  const env = rootEnv();
  const out: unknown[] = [];
  for (const v of evalExpr(prog, input as V, env)) out.push(v);
  return out;
}
export { toJsonStr };
