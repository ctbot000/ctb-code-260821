/**
 * Minimal LCS line diff, used to preview edits before the user approves them.
 * Not a general-purpose diff library - just enough to render a readable hunk.
 */

export type DiffLine =
  | { kind: "context"; text: string; oldNo: number; newNo: number }
  | { kind: "add"; text: string; newNo: number }
  | { kind: "remove"; text: string; oldNo: number };

/** Longest common subsequence table over lines. */
function lcsMatrix(a: string[], b: string[]): number[][] {
  const table: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const row = table[i]!;
      const next = table[i + 1]!;
      row[j] = a[i] === b[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!);
    }
  }
  return table;
}

export function diffLines(oldText: string, newText: string): DiffLine[] {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  const table = lcsMatrix(a, b);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: "context", text: a[i]!, oldNo: i + 1, newNo: j + 1 });
      i++;
      j++;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      out.push({ kind: "remove", text: a[i]!, oldNo: i + 1 });
      i++;
    } else {
      out.push({ kind: "add", text: b[j]!, newNo: j + 1 });
      j++;
    }
  }
  while (i < a.length) out.push({ kind: "remove", text: a[i]!, oldNo: ++i });
  while (j < b.length) out.push({ kind: "add", text: b[j]!, newNo: ++j });
  return out;
}

export interface DiffStat {
  added: number;
  removed: number;
}

export function diffStat(lines: DiffLine[]): DiffStat {
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.kind === "add") added++;
    else if (l.kind === "remove") removed++;
  }
  return { added, removed };
}

/**
 * Drop runs of unchanged lines longer than `context`, replacing them with a
 * gap marker, so a one-line edit in a 2000-line file renders as a few lines.
 */
export function collapseContext(
  lines: DiffLine[],
  context = 3,
): Array<DiffLine | { kind: "gap"; count: number }> {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((line, idx) => {
    if (line.kind === "context") return;
    for (let k = Math.max(0, idx - context); k <= Math.min(lines.length - 1, idx + context); k++) {
      keep[k] = true;
    }
  });

  const out: Array<DiffLine | { kind: "gap"; count: number }> = [];
  let gap = 0;
  lines.forEach((line, idx) => {
    if (keep[idx]) {
      if (gap > 0) {
        out.push({ kind: "gap", count: gap });
        gap = 0;
      }
      out.push(line);
    } else {
      gap++;
    }
  });
  if (gap > 0) out.push({ kind: "gap", count: gap });
  return out;
}
