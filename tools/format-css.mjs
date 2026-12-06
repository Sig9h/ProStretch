// format-css.mjs — lays style sheets out to be easy to read. Only whitespace and line breaks change; rules, order and comments stay exactly as they are.
//
//   node tools/format-css.mjs player/styles/*.css        reformat in place
//   node tools/format-css.mjs --check player/styles/*.css  only check whether reformatting is needed (yes → exit code 1); also checks that files referenced by url(…) exist
//                                                        (relative addresses in a style sheet are relative to that file: in styles/ write ../default-cover.svg)
//
// Layout:
//   · a rule no longer than WIDTH characters including its selector, with no comments inside → one line: .a { x: 1; y: 2; }
//   · longer → one declaration per line, indented two spaces; a selector list that is too long goes one selector per line
//   · rules inside @media / @supports / @keyframes are laid out the same way, indented two more spaces
//   · comments are kept as they are: those on a line of their own stay on their own line, those after a declaration / rule stay after it on the same line
//   · where there was a blank line, one blank line is kept
// Run it after changing styles; formatting the result again changes nothing.
import fs from "node:fs";
import path from "node:path";

const WIDTH = 120;

/** from i, find the first character in stops at depth 0 (skipping strings, brackets and comments). Returns its index, or the text length if none */
function scan(text, i, stops) {
  let depth = 0;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'") { for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++; continue; }
    if (c === "/" && text[i + 1] === "*") { i = text.indexOf("*/", i + 2); if (i < 0) return text.length; i++; continue; }
    if (c === "(" || c === "[") { depth++; continue; }
    if (c === ")" || c === "]") { depth--; continue; }
    if (depth === 0 && stops.includes(c)) return i;
  }
  return text.length;
}

/** a block (the whole file, or the inside of a pair of braces) → a list of entries. Returns [entries, end position (pointing at } or the end of the text)] */
function parse(text, i = 0) {
  const items = [];
  let blank = false, sameLine = false;
  for (;;) {
    // whitespace: note whether there is a blank line, and whether we are still on the previous entry's line
    const ws = /^\s*/.exec(text.slice(i))[0];
    const lines = ws.split("\n").length - 1;
    blank = lines >= 2; sameLine = lines === 0 && items.length > 0;
    i += ws.length;
    if (i >= text.length || text[i] === "}") return [items, i];
    if (text.startsWith("/*", i)) {
      const close = text.indexOf("*/", i + 2);
      if (close < 0) throw new Error(`comment opened at character ${i} is never closed`);
      const end = close + 2;
      items.push({ type: "comment", text: text.slice(i, end), blank, trailing: sameLine });
      i = end; continue;
    }
    const stop = scan(text, i, ";{}");
    const head = text.slice(i, stop).replace(/\s*\n\s*/g, " ").trim();
    if (text[stop] === "{") {
      const [children, end] = parse(text, stop + 1);
      if (text[end] !== "}") throw new Error(`block "${head}" is never closed`);
      items.push({ type: "block", head, children, blank });
      i = end + 1;
    } else {
      if (head) items.push({ type: "decl", text: head, blank });
      i = text[stop] === ";" ? stop + 1 : stop;
    }
  }
}

/** split a selector list on the commas at depth 0 */
function splitSelectors(head) {
  const out = []; let from = 0;
  for (;;) { const at = scan(head, from, ","); out.push(head.slice(from, at).trim()); if (at >= head.length) return out; from = at + 1; }
}

function format(items, indent = "") {
  const out = [];
  items.forEach((it, n) => {
    if (it.blank && n > 0) out.push("");
    if (it.type === "comment") {
      if (it.trailing && out.length && out[out.length - 1] !== "") { out[out.length - 1] += `  ${it.text}`; return; }
      // multi-line comment: the first line at the current indent, the following lines as they are (their alignment is the author's)
      out.push(indent + it.text);
      return;
    }
    if (it.type === "decl") { out.push(`${indent}${it.text};`); return; }
    const plain = it.children.every((c) => c.type === "decl");
    const one = `${indent}${it.head} { ${it.children.map((c) => c.text + ";").join(" ")} }`;
    if (plain && it.children.length && one.length <= WIDTH) { out.push(one); return; }
    if (!it.children.length) { out.push(`${indent}${it.head} {}`); return; }
    const sels = it.head.startsWith("@") ? [it.head] : splitSelectors(it.head);
    const head = `${indent}${it.head}`.length + 2 <= WIDTH || sels.length === 1 ? `${indent}${sels.join(", ")}` : sels.map((s) => indent + s).join(",\n");
    out.push(`${head} {`, ...format(it.children, indent + "  "), `${indent}}`);
  });
  return out;
}

/** throws on a style sheet it cannot read to the end (an unclosed comment or block, a stray closing brace): better no output than a cut-off file */
export function formatCss(text) {
  const [items, end] = parse(text);
  if (end < text.length) throw new Error(`unexpected "}" at character ${end}`);
  return format(items).join("\n") + "\n";
}

if (process.argv[1] && process.argv[1].endsWith("format-css.mjs")) {
  const check = process.argv.includes("--check"), files = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  let changed = 0;
  for (const f of files) {
    const before = fs.readFileSync(f, "utf8");
    let after;
    try { after = formatCss(before); } catch (err) { console.log(`cannot read ${f}: ${err.message}`); process.exitCode = 1; continue; }      // left as it is
    if (check) for (const m of before.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) {
      const ref = m[1].split(/[?#]/)[0];
      if (/^(?:[a-z]+:|\/\/|#)/i.test(ref)) continue;
      if (!fs.existsSync(path.join(path.dirname(f), ref))) { console.log(`file not found: url(${m[1]}) in ${f}`); process.exitCode = 1; }
    }
    if (after === before) continue;
    changed++;
    if (check) console.log(`needs reformatting: ${f}`); else { fs.writeFileSync(f, after); console.log(`formatted: ${f}`); }
  }
  if (check && changed) process.exitCode = 1;
}
