import { ToolError } from "./types.js";

/**
 * Runtime argument checks. The API validates against the JSON Schema we send,
 * but tool inputs still arrive as `unknown` and a bad value should come back to
 * the model as a correctable tool error rather than crash the agent loop.
 */

export function str(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== "string") {
    throw new ToolError(`Missing or invalid "${key}": expected a string.`);
  }
  return value;
}

export function optStr(
  input: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new ToolError(`Invalid "${key}": expected a string.`);
  }
  return value;
}

export function optNum(
  input: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ToolError(`Invalid "${key}": expected a number.`);
  }
  return value;
}

export function optBool(
  input: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = input[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new ToolError(`Invalid "${key}": expected a boolean.`);
  }
  return value;
}
