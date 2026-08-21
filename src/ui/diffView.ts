import { collapseContext, diffLines, diffStat } from "../util/diff.js";
import { toLines } from "../util/text.js";
import { c, style } from "./theme.js";

export interface RenderedDiff {
  text: string;
  added: number;
  removed: number;
}

/**
 * Render a unified-ish diff with line numbers, collapsing long unchanged runs.
 * Used both in the approval prompt (so the user sees exactly what they are
 * agreeing to) and in the post-edit confirmation.
 */
export function renderDiff(
  oldText: string,
  newText: string,
  options: { context?: number; maxLines?: number } = {},
): RenderedDiff {
  const { context = 3, maxLines = 60 } = options;
  const lines = diffLines(oldText, newText);
  const stat = diffStat(lines);
  const collapsed = collapseContext(lines, context);

  const gutterWidth = Math.max(
    3,
    String(Math.max(oldText.split("\n").length, newText.split("\n").length)).length,
  );

  const rendered: string[] = [];
  let shown = 0;
  let hiddenChanges = 0;

  for (const entry of collapsed) {
    if (shown >= maxLines) {
      if (entry.kind === "add" || entry.kind === "remove") hiddenChanges++;
      continue;
    }
    if (entry.kind === "gap") {
      rendered.push(c.muted(`${" ".repeat(gutterWidth)}  ⋮ ${entry.count} unchanged`));
      shown++;
    } else if (entry.kind === "add") {
      const no = String(entry.newNo).padStart(gutterWidth, " ");
      rendered.push(`${c.muted(no)} ${c.added(`+ ${entry.text}`)}`);
      shown++;
    } else if (entry.kind === "remove") {
      const no = String(entry.oldNo).padStart(gutterWidth, " ");
      rendered.push(`${c.muted(no)} ${c.removed(`- ${entry.text}`)}`);
      shown++;
    } else {
      const no = String(entry.oldNo).padStart(gutterWidth, " ");
      rendered.push(`${c.muted(no)} ${style.dim("  " + entry.text)}`);
      shown++;
    }
  }

  if (hiddenChanges > 0) {
    rendered.push(c.muted(`  … ${hiddenChanges} more changed lines not shown`));
  }

  return { text: rendered.join("\n"), added: stat.added, removed: stat.removed };
}

/** "+12 -3" summary badge. */
export function diffBadge(added: number, removed: number): string {
  const parts: string[] = [];
  if (added) parts.push(c.added(`+${added}`));
  if (removed) parts.push(c.removed(`-${removed}`));
  return parts.join(" ") || c.muted("no change");
}

/** Preview the first lines of new file content in the approval prompt. */
export function renderPreview(text: string, maxLines = 20): string {
  const lines = toLines(text);
  const head = lines.slice(0, maxLines);
  const width = String(head.length).length;
  const body = head
    .map((line, i) => `${c.muted(String(i + 1).padStart(width, " "))} ${c.added("+ " + line)}`)
    .join("\n");
  const rest = lines.length - head.length;
  return rest > 0 ? `${body}\n${c.muted(`  … ${rest} more lines`)}` : body;
}
