import path from "node:path";
import { IGNORED_DIRECTORIES } from "../config.js";

/** Resolve a model-supplied path against the workspace root. */
export function resolvePath(workspaceRoot: string, input: string): string {
  const expanded = input.startsWith("~/")
    ? path.join(process.env["HOME"] ?? "", input.slice(2))
    : input;
  return path.resolve(workspaceRoot, expanded);
}

/** Path as shown to the user: relative when inside the workspace, else absolute. */
export function displayPath(workspaceRoot: string, absPath: string): string {
  const rel = path.relative(workspaceRoot, absPath);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel;
  return absPath;
}

export function isInsideWorkspace(workspaceRoot: string, absPath: string): boolean {
  const rel = path.relative(workspaceRoot, absPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** True when any path segment is a directory we never walk into. */
export function isIgnoredPath(relPath: string): boolean {
  return relPath
    .split(path.sep)
    .some((segment) => IGNORED_DIRECTORIES.has(segment));
}
