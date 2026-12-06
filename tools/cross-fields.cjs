// cross-fields.cjs — checks whether the pieces of player/ (subclasses of Part) read or write each other's fields directly.
//   node tools/cross-fields.cjs          list them (none → one line saying so, exit code 0; some → exit code 1)
//   node tools/cross-fields.cjs --json   for other scripts
// "field" = a field declared in the class, or one assigned as this.x = … in its own methods; methods and getters (get x()) do not count: those are the public doors.
// The objects every piece may hold (the names in X.shares: settings, player…) are nobody's field.
//
// How: each piece's file is cut into tokens (comments, strings, templates and regular expressions told apart from code) and the checks are patterns over the tokens,
// so nothing beyond Node itself is needed. What it sees is an access written out in full, this.piece.field or self.piece.field (self = an alias of this);
// a piece reached some other way (through a local variable, in brackets, as this["piece"]) is not seen.
const fs = require("fs"), path = require("path");
const DIR = path.resolve(__dirname, "../player");

// ---------------------------------------------------------------- tokens
// { t: "name" | "private" | "num" | "str" | "tpl" | "re" | "p" (punctuation), v: its text, line, nl: a line break comes before it, ends: an expression can end with it,
//   end: for an opening bracket, the index of the token that closes it }. A template gives one "tpl" token per stretch of text, with "${" … "}" around each expression in it.
const BEFORE_EXPRESSION = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);
const CLOSER = { "(": ")", "[": "]", "{": "}", "${": "}" };
const NAME = /[\p{ID_Start}$_][\p{ID_Continue}$‌‍]*/uy, NUMBER = /0[xXbBoO][\da-fA-F_]+n?|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?n?/y;
const PUNCTUATION = />>>=|\.\.\.|===|!==|\*\*=|<<=|>>=|>>>|&&=|\|\|=|\?\?=|=>|==|!=|<=|>=|&&|\|\||\?\?|\?\.(?!\d)|\+\+|--|[-+*\/%&|^]=|<<|>>|\*\*|[{}()[\];,<>+\-*\/%&|^!~?:=.@]/y;
function tokenize(src, file) {
  const T = [], open = [];                                // open: indices of the brackets not closed yet
  let i = 0, line = 1, nl = false;
  const fail = (what) => { throw new Error(`${file}:${line}: ${what}`); };
  const last = () => T[T.length - 1];
  const isDot = (t) => !!t && t.t === "p" && (t.v === "." || t.v === "?.");
  const push = (t, v, ends, at = line) => { T.push({ t, v, line: at, nl, ends }); nl = false; };
  const sticky = (re) => { re.lastIndex = i; const m = re.exec(src); return m && m[0]; };
  // the text of a template from `from` to its end or to its next ${
  const template = (from) => {
    const at = line;
    for (let e = from; ; e++) {
      const c = src[e];
      if (c === undefined) fail("template not closed");
      if (c === "\\") { e++; if (src[e] === "\n") line++; }
      else if (c === "\n") line++;
      else if (c === "`") { push("tpl", "", true, at); return e + 1; }
      else if (c === "$" && src[e + 1] === "{") { push("tpl", "", true, at); open.push(T.length); push("p", "${", false); return e + 2; }
    }
  };
  while (i < src.length) {
    const c = src[i], d = src[i + 1];
    if (c === "\n") { line++; nl = true; i++; continue; }
    if (/\s/.test(c) || c === "﻿") { i++; continue; }
    if (c === "/" && d === "/") { const e = src.indexOf("\n", i); i = e < 0 ? src.length : e; continue; }
    if (c === "/" && d === "*") {
      const e = src.indexOf("*/", i + 2); if (e < 0) fail("comment not closed");
      for (let k = i; k < e; k++) if (src[k] === "\n") { line++; nl = true; }
      i = e + 2; continue;
    }
    if (c === '"' || c === "'") {
      const at = line; let e = i + 1;
      for (; src[e] !== c; e++) { if (src[e] === undefined || src[e] === "\n") fail("string not closed"); if (src[e] === "\\") { e++; if (src[e] === "\n") line++; } }
      push("str", src.slice(i, e + 1), true, at); i = e + 1; continue;
    }
    if (c === "`") { i = template(i + 1); continue; }
    if (c === "/" && !(last() && last().ends)) {          // where no expression has just ended, "/" opens a regular expression
      let e = i + 1, set = false;
      for (; ; e++) { const r = src[e]; if (r === undefined || r === "\n") fail("regular expression not closed"); if (r === "\\") e++; else if (r === "[") set = true; else if (r === "]") set = false; else if (r === "/" && !set) break; }
      e++; while (/[a-z]/i.test(src[e] || "")) e++;
      push("re", src.slice(i, e), true); i = e; continue;
    }
    if (/\d/.test(c) || (c === "." && /\d/.test(d || ""))) { const v = sticky(NUMBER); push("num", v, true); i += v.length; continue; }
    if (c === "#") { i++; const v = sticky(NAME); if (!v) fail("unexpected #"); push("private", "#" + v, true); i += v.length; continue; }
    const name = sticky(NAME);
    if (name) { push("name", name, isDot(last()) || !BEFORE_EXPRESSION.has(name)); i += name.length; continue; }   // after a dot a keyword is a plain property name
    const p = sticky(PUNCTUATION);
    if (!p) fail(`unexpected character ${JSON.stringify(c)}`);
    i += p.length;
    if (p === "(" || p === "[" || p === "{") {
      // the bracket of if (…) / while (…) / for (…) / with (…) closes with a statement still to come, not with an expression that has ended
      const head = p === "(" && !!last() && last().t === "name" && ["if", "while", "for", "with"].includes(last().v) && !isDot(T[T.length - 2]);
      open.push(T.length); push("p", p, false); last().head = head;
    } else if (p === ")" || p === "]" || p === "}") {
      const o = open.pop();
      if (o === undefined || CLOSER[T[o].v] !== p) fail(`${p} closes nothing`);
      T[o].end = T.length;
      if (T[o].v === "${") { push("p", p, false); i = template(i); }
      else push("p", p, p === "]" || (p === ")" && !T[o].head));       // after "}" a new statement is far more likely than a division
    } else push("p", p, (p === "++" || p === "--") && !!last() && last().ends);
  }
  if (open.length) { line = T[open[open.length - 1]].line; fail(`${T[open[open.length - 1]].v} is never closed`); }
  return T;
}

// ---------------------------------------------------------------- what each piece declares
const ASSIGN = new Set(["=", "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=", "&=", "|=", "^=", "&&=", "||=", "??="]);
const is = (t, v) => !!t && t.t === "p" && t.v === v;
const isDot = (t) => is(t, ".") || is(t, "?.");
const isName = (t) => !!t && t.t === "name";
/** this / self standing on its own (not somebody's property) */
const isThis = (T, i) => isName(T[i]) && (T[i].v === "this" || T[i].v === "self") && !isDot(T[i - 1]);
/** every class in the file: its declared fields, its methods and its getters / setters (keys written as plain names; #private, quoted and computed keys are not counted) */
function classMembers(T, p, file) {
  for (let c = 0; c < T.length; c++) {
    if (!(isName(T[c]) && T[c].v === "class" && !isDot(T[c - 1]) && (isName(T[c + 1]) || is(T[c + 1], "{")))) continue;
    let b = c + 1;
    while (T[b] && !is(T[b], "{")) b = T[b].end !== undefined ? T[b].end + 1 : b + 1;      // the name and what it extends (which may hold brackets)
    if (!T[b]) throw new Error(`${file}:${T[c].line}: class without a body`);
    for (let k = b + 1; k < T[b].end;) {
      if (is(T[k], ";")) { k++; continue; }
      // static / async / get / set are modifiers unless they are the member's own name
      const modifier = (w) => isName(T[k]) && T[k].v === w && !["(", "=", ";", "}"].some((v) => is(T[k + 1], v));
      let accessor = false;
      if (modifier("static")) { k++; if (is(T[k], "{")) { k = T[k].end + 1; continue; } }   // static { … }
      if (modifier("async") && !T[k + 1].nl) k++;
      if (is(T[k], "*")) k++;
      if (modifier("get") || modifier("set")) { accessor = true; k++; }
      const key = T[k];
      k = is(key, "[") ? key.end + 1 : k + 1;
      if (is(T[k], "(")) {
        if (isName(key)) (accessor ? p.getters : p.methods).add(key.v);
        k = T[k].end + 1;
        if (!is(T[k], "{")) throw new Error(`${file}:${key.line}: cannot read this class member`);
        k = T[k].end + 1;
      } else {
        if (isName(key)) p.fields.add(key.v);
        // its value runs to the ";" or, without one, to the line on which the next member starts
        while (k < T[b].end && !is(T[k], ";")) {
          const t = T[k], before = T[k - 1];
          if (t.nl && (before.ends || is(before, "}")) && (t.t === "private" || t.t === "str" || t.t === "num" || (isName(t) && t.v !== "in" && t.v !== "instanceof"))) break;
          k = t.end !== undefined ? t.end + 1 : k + 1;
        }
      }
    }
  }
}

const app = fs.readFileSync(path.join(DIR, "app.js"), "utf8");
const parts = {};                                         // key → { name, file }
const imports = Object.fromEntries([...app.matchAll(/import \{ (\w+) \} from "\.\/([\w\/-]+\.js)";/g)].map((m) => [m[1], m[2]]));
for (const m of app.match(/const PARTS = \{(.*?)\};/s)[1].matchAll(/(\w+): (\w+)/g)) parts[m[1]] = { name: m[2], file: imports[m[2]] };
const shared = new Set();
for (const p of Object.values(parts)) {
  p.src = fs.readFileSync(path.join(DIR, p.file), "utf8"); p.tokens = tokenize(p.src, p.file);
  for (const m of p.src.matchAll(/^\w+\.shares = (\[.*?\]);/gm)) for (const s of JSON.parse(m[1])) shared.add(s);
}
for (const p of Object.values(parts)) {
  const T = p.tokens;
  p.fields = new Set(); p.methods = new Set(); p.getters = new Set();
  classMembers(T, p, p.file);
  for (let i = 0; i < T.length; i++) if (isThis(T, i) && is(T[i + 1], ".") && isName(T[i + 2]) && T[i + 3] && T[i + 3].t === "p" && ASSIGN.has(T[i + 3].v)) p.fields.add(T[i + 2].v);   // this.x = …
  for (const m of p.methods) p.fields.delete(m);
  for (const s of shared) p.fields.delete(s);
}

// ---------------------------------------------------------------- this.piece.field
const found = [];
for (const [k, p] of Object.entries(parts)) {
  const T = p.tokens;
  for (let i = 0; i < T.length; i++) {
    if (!(isThis(T, i) && isDot(T[i + 1]) && isName(T[i + 2]) && isDot(T[i + 3]) && isName(T[i + 4]))) continue;
    const to = T[i + 2].v, m = T[i + 4].v;
    if (!Object.hasOwn(parts, to) || to === k) continue;
    const target = parts[to];
    if (!target.fields.has(m) || target.getters.has(m)) continue;
    // a read, a write, or a change to something inside it (this.K.m.p = … / this.K.m.p++ / this.K.m[i] = …)
    let j = i + 5, inside = false;
    for (; ; inside = true) {
      if (isDot(T[j]) && (isName(T[j + 1]) || (T[j + 1] && T[j + 1].t === "private"))) j += 2;
      else if (is(T[j], "[")) j = T[j].end + 1;
      else if (is(T[j], "?.") && is(T[j + 1], "[")) j = T[j + 1].end + 1;
      else break;
    }
    const step = (t) => is(t, "++") || is(t, "--");
    // ++ in front belongs to this expression unless it is the tail of the line above (x++ ⏎ this.K.m)
    const stepBefore = step(T[i - 1]) && (!T[i].nl || T[i - 1].nl || !(T[i - 2] && T[i - 2].ends));
    const changed = (T[j] && T[j].t === "p" && ASSIGN.has(T[j].v)) || (step(T[j]) && !T[j].nl) || stepBefore;
    found.push({ from: k, to, field: m, kind: changed ? (inside ? "mutate" : "write") : "read", line: T[i].line, file: p.file });
  }
}
if (process.argv.includes("--json")) { console.log(JSON.stringify(found)); process.exit(0); }
const by = new Map();
for (const f of found) { const key = `${f.to}.${f.field}`; if (!by.has(key)) by.set(key, { read: 0, write: 0, mutate: 0, from: new Set() }); const b = by.get(key); b[f.kind]++; b.from.add(f.from); }
const rows = [...by].sort((a, b) => (b[1].write + b[1].mutate) - (a[1].write + a[1].mutate) || b[1].read - a[1].read);
for (const [k, b] of rows) console.log(`${k.padEnd(30)} read ${String(b.read).padStart(3)}  write ${b.write}  mutate ${b.mutate}   ← ${[...b.from].join(", ")}`);
console.log(found.length ? `\n${found.length} places in all (${rows.length} fields)` : "no piece reads or writes another piece's fields directly");
process.exit(found.length ? 1 : 0);
