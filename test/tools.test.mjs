import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getTool, TOOLS, toolDefinitions } from "../dist/tools/index.js";
import { FileState } from "../dist/fileState.js";
import { PermissionEngine } from "../dist/permissions.js";
import { TodoStore } from "../dist/tools/todo.js";
const root = await fs.mkdtemp(path.join(os.tmpdir(), "ctb-test-"));
const ctx = {
  workspaceRoot: root,
  fileState: new FileState(),
  permissions: new PermissionEngine("yolo"),
  signal: new AbortController().signal,
  todos: new TodoStore(),
};

let pass = 0, fail = 0;
const check = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};
const run = (n, i) => getTool(n).run(i, ctx);
const expectErr = async (name, n, i, needle) => {
  try { await run(n, i); check(name, false, "(expected an error)"); }
  catch (e) { check(name, String(e.message).includes(needle), `got: ${e.message}`); }
};

console.log("\n[schema]");
const defs = toolDefinitions();
check("all tools have definitions", defs.length === TOOLS.length);
check("every schema is an object type", defs.every(d => d.input_schema.type === "object"));
check("every tool has a description", defs.every(d => d.description.length > 40));

console.log("\n[write / read]");
let r = await run("write", { file_path: "src/app.ts", content: "const a = 1;\nconst b = 2;\nconst c = 3;\n" });
check("write creates nested dirs", r.content.includes("Created"), r.content);
r = await run("read", { file_path: "src/app.ts" });
check("read numbers lines", r.content.includes("1\tconst a = 1;"), JSON.stringify(r.content));
check("read reports line count", r.summary === "3 lines", r.summary);
check("trailing newline is not an extra line", !r.content.includes("4\t"), r.content);
r = await run("read", { file_path: "src/app.ts", offset: 2, limit: 1 });
check("read honours offset/limit", r.content.includes("2\tconst b = 2;") && !r.content.includes("const a"), r.content);

console.log("\n[staleness]");
await fs.writeFile(path.join(root, "untouched.ts"), "x\n");
await expectErr("edit rejects unread file", "edit", { file_path: "untouched.ts", old_string: "x", new_string: "y" }, "has not been read");
await run("read", { file_path: "untouched.ts" });
await new Promise(res => setTimeout(res, 12));
await fs.writeFile(path.join(root, "untouched.ts"), "changed\n");
await expectErr("edit rejects stale file", "edit", { file_path: "untouched.ts", old_string: "changed", new_string: "y" }, "modified since");

console.log("\n[edit]");
r = await run("edit", { file_path: "src/app.ts", old_string: "const b = 2;", new_string: "const b = 22;" });
check("edit applies", (await fs.readFile(path.join(root, "src/app.ts"), "utf8")).includes("const b = 22;"));
check("edit reports diff stat", r.summary === "+1 -1", r.summary);
await expectErr("edit rejects missing match", "edit", { file_path: "src/app.ts", old_string: "nope", new_string: "y" }, "was not found");
await run("write", { file_path: "dup.ts", content: "a\na\n" });
await run("read", { file_path: "dup.ts" });
await expectErr("edit rejects ambiguous match", "edit", { file_path: "dup.ts", old_string: "a", new_string: "b" }, "appears");
r = await run("edit", { file_path: "dup.ts", old_string: "a", new_string: "b", replace_all: true });
check("replace_all works", (await fs.readFile(path.join(root, "dup.ts"), "utf8")) === "b\nb\n");

console.log("\n[glob / grep / list]");
await run("write", { file_path: "src/lib/util.ts", content: "export function helper() { return 42; }\n" });
await run("write", { file_path: "node_modules/pkg/index.ts", content: "export const helper = 1;\n" });
r = await run("glob", { pattern: "**/*.ts" });
check("glob finds sources", r.content.includes("src/lib/util.ts"), r.content);
check("glob skips node_modules", !r.content.includes("node_modules"), r.content);
r = await run("grep", { pattern: "helper" });
check("grep finds match", r.content.includes("src/lib/util.ts"), r.content);
check("grep skips node_modules", !r.content.includes("node_modules"), r.content);
r = await run("grep", { pattern: "helper", output_mode: "count" });
check("grep count mode", /util\.ts: 1/.test(r.content), r.content);
r = await run("grep", { pattern: "NOTHINGMATCHES" });
check("grep reports no matches", r.summary === "no matches", r.summary);
r = await run("list", {});
check("list shows dirs first", r.content.includes("src/"), r.content);
check("list hides ignored", r.content.includes("ignored entries hidden"), r.content);

console.log("\n[bash]");
r = await run("bash", { command: "echo hello && pwd" });
check("bash captures stdout", r.content.includes("hello"), r.content);
check("bash runs in workspace", r.content.includes(path.basename(root)), r.content);
r = await run("bash", { command: "exit 3" });
check("bash flags failure", r.isError === true && r.summary === "exit 3", JSON.stringify(r));
r = await run("bash", { command: "sleep 5", timeout_ms: 300 });
check("bash enforces timeout", r.isError === true && r.summary.includes("timed out"), JSON.stringify(r));
r = await run("bash", { command: "echo to-stderr 1>&2" });
check("bash captures stderr", r.content.includes("to-stderr"), r.content);

console.log("\n[todo]");
r = await run("todo_write", { todos: [{ content: "one", status: "completed" }, { content: "two", status: "in_progress" }] });
check("todo stores list", ctx.todos.get().length === 2 && r.summary === "1/2 done", r.summary);
await expectErr("todo rejects two in_progress", "todo_write",
  { todos: [{ content: "a", status: "in_progress" }, { content: "b", status: "in_progress" }] }, "one task");
await expectErr("todo rejects bad status", "todo_write", { todos: [{ content: "a", status: "nope" }] }, "status must be");

console.log("\n[guards]");
await expectErr("read rejects missing file", "read", { file_path: "nope.ts" }, "File not found");
await expectErr("read rejects directory", "read", { file_path: "src" }, "is a directory");
await expectErr("grep rejects bad regex", "grep", { pattern: "([" }, "Invalid regular expression");
await expectErr("write rejects bad args", "write", { file_path: "x.ts" }, "Missing or invalid");

console.log(`\n${pass} passed, ${fail} failed`);
await fs.rm(root, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
