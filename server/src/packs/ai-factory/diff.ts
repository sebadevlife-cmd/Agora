/** Diff unificado de líneas (LCS), suficiente para mostrar cambios en la mesa de trabajo. */

const MAX_CELLS = 4_000_000;
const CONTEXT = 3;

type Op = { kind: " " | "-" | "+"; text: string };

function lines(text: string): string[] {
  if (!text) return [];
  const parts = text.replace(/\r\n/g, "\n").split("\n");
  if (parts.at(-1) === "") parts.pop();
  return parts;
}

function diffOps(a: string[], b: string[]): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const ops: Op[] = a.slice(0, start).map((text) => ({ kind: " ", text }));
  if (midA.length * midB.length > MAX_CELLS) {
    ops.push(...midA.map((text) => ({ kind: "-" as const, text })), ...midB.map((text) => ({ kind: "+" as const, text })));
  } else {
    const n = midA.length;
    const m = midB.length;
    const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        table[i]![j] = midA[i] === midB[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ kind: " ", text: midA[i]! });
        i += 1;
        j += 1;
      } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
        ops.push({ kind: "-", text: midA[i]! });
        i += 1;
      } else {
        ops.push({ kind: "+", text: midB[j]! });
        j += 1;
      }
    }
    while (i < n) ops.push({ kind: "-", text: midA[i++]! });
    while (j < m) ops.push({ kind: "+", text: midB[j++]! });
  }
  ops.push(...a.slice(endA).map((text) => ({ kind: " " as const, text })));
  return ops;
}

export interface FileDiff {
  diff: string;
  additions: number;
  deletions: number;
}

export function unifiedDiff(path: string, before: string | null, after: string | null): FileDiff {
  const a = lines(before ?? "");
  const b = lines(after ?? "");
  const ops = diffOps(a, b);
  const additions = ops.filter((op) => op.kind === "+").length;
  const deletions = ops.filter((op) => op.kind === "-").length;
  if (!additions && !deletions) return { diff: "", additions, deletions };

  const header = `--- ${before === null ? "/dev/null" : `a/${path}`}\n+++ ${after === null ? "/dev/null" : `b/${path}`}\n`;
  const hunks: string[] = [];
  let index = 0;
  let lineA = 1;
  let lineB = 1;
  const positions = ops.map((op) => {
    const at = { a: lineA, b: lineB };
    if (op.kind !== "+") lineA += 1;
    if (op.kind !== "-") lineB += 1;
    return at;
  });
  while (index < ops.length) {
    while (index < ops.length && ops[index]!.kind === " ") index += 1;
    if (index >= ops.length) break;
    const from = Math.max(0, index - CONTEXT);
    let to = index;
    let lastChange = index;
    while (to < ops.length) {
      if (ops[to]!.kind !== " ") lastChange = to;
      else if (to - lastChange > CONTEXT * 2) break;
      to += 1;
    }
    const end = Math.min(ops.length, lastChange + CONTEXT + 1);
    const slice = ops.slice(from, end);
    const countA = slice.filter((op) => op.kind !== "+").length;
    const countB = slice.filter((op) => op.kind !== "-").length;
    const startA = countA ? positions[from]!.a : positions[from]!.a - 1;
    const startB = countB ? positions[from]!.b : positions[from]!.b - 1;
    hunks.push(`@@ -${startA},${countA} +${startB},${countB} @@\n${slice.map((op) => `${op.kind}${op.text}`).join("\n")}\n`);
    index = end;
  }
  return { diff: header + hunks.join(""), additions, deletions };
}

/** Líneas agregadas de un diff unificado con su número de línea en el archivo nuevo. */
export function addedLines(diff: string): Array<{ line: number; text: string }> {
  const out: Array<{ line: number; text: string }> = [];
  let current = 0;
  for (const raw of diff.split("\n")) {
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      current = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith("+++") || raw.startsWith("---")) continue;
    if (raw.startsWith("+")) out.push({ line: current++, text: raw.slice(1) });
    else if (raw.startsWith(" ")) current += 1;
  }
  return out;
}
