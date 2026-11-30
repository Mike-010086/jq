// main.ts — CLI adapter around the jq-subset core in ./jq.ts.
// Usage: node main.ts '<filter>'   (JSON values are read from stdin)
// Prints each output value as JSON on its own line.
// Flags: -n/--null-input (use null as the only input), -r/--raw-output
// (print strings raw), -s/--slurp (read all inputs into one array),
// -c/--compact (default output mode; accepted for jq compatibility).
import { readFileSync } from "node:fs";
import { runJq, toJsonStr, JqError } from "./jq.ts";

function parseInputStream(text: string): unknown[] {
  const values: unknown[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    while (i < n && /\s/.test(text[i])) i++;
    if (i >= n) break;
    const start = i;
    const c = text[i];
    if (c === "{" || c === "[") {
      let depth = 0;
      let inStr = false;
      while (i < n) {
        const ch = text[i];
        if (inStr) {
          if (ch === "\\") i++;
          else if (ch === '"') inStr = false;
        } else if (ch === '"') inStr = true;
        else if (ch === "{" || ch === "[") depth++;
        else if (ch === "}" || ch === "]") {
          depth--;
          if (depth === 0) { i++; break; }
        }
        i++;
      }
    } else if (c === '"') {
      i++;
      while (i < n) {
        if (text[i] === "\\") i++;
        else if (text[i] === '"') { i++; break; }
        i++;
      }
    } else {
      while (i < n && !/\s/.test(text[i])) i++;
    }
    values.push(JSON.parse(text.slice(start, i)));
  }
  return values;
}

function main(): void {
  const argv = process.argv.slice(2);
  let nullInput = false;
  let rawOutput = false;
  let slurp = false;
  let filter: string | null = null;
  for (const a of argv) {
    if (a === "-n" || a === "--null-input") nullInput = true;
    else if (a === "-r" || a === "--raw-output") rawOutput = true;
    else if (a === "-s" || a === "--slurp") slurp = true;
    else if (a === "-c" || a === "--compact-output") { /* default */ }
    else if (filter === null) filter = a;
    else {
      process.stderr.write("jq: unknown argument: " + a + "\n");
      process.exitCode = 2;
      return;
    }
  }
  if (filter === null) {
    process.stderr.write("usage: node main.ts [-n] [-r] [-s] '<filter>'\n");
    process.exitCode = 2;
    return;
  }
  let inputs: unknown[];
  if (nullInput) {
    inputs = [null];
  } else {
    const text = readFileSync(0, "utf8");
    const parsed = parseInputStream(text);
    inputs = slurp ? [parsed] : parsed;
  }
  const out: string[] = [];
  try {
    for (const input of inputs) {
      for (const v of runJq(filter, input)) {
        out.push(rawOutput && typeof v === "string" ? v : toJsonStr(v));
      }
    }
  } catch (e) {
    if (e instanceof JqError) {
      process.stderr.write("jq: error: " + e.message + "\n");
    } else {
      process.stderr.write("jq: error: " + (e instanceof Error ? e.message : String(e)) + "\n");
    }
    process.exitCode = 5;
    return;
  }
  if (out.length) process.stdout.write(out.join("\n") + "\n");
}

main();
