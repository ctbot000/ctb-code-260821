import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { startMock, turn } from "./mockapi.mjs";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));

let pass = 0, fail = 0;
const check = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};

async function runCli(mockUrl, root, args) {
  try {
    return await execFileAsync("node", [CLI, "-C", root, ...args], {
      env: { ...process.env, ANTHROPIC_BASE_URL: mockUrl, ANTHROPIC_API_KEY: "sk-test", NO_COLOR: "1" },
      timeout: 30000,
    });
  } catch (e) {
    return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", failed: true };
  }
}

// ------------------------------------------------------------------ test A
console.log("\n[A] read tool round-trip");
{
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ctb-a-"));
  await fs.writeFile(path.join(root, "hello.txt"), "line one\nline two\n");

  const mock = await startMock([
    turn([
      { kind: "thinking", text: "I should look at the file." },
      { kind: "text", text: "Reading it now." },
      { kind: "tool", id: "toolu_1", name: "read", input: { file_path: "hello.txt" } },
    ], "tool_use"),
    turn([{ kind: "text", text: "The file has two lines." }], "end_turn"),
  ]);

  const { stdout } = await runCli(mock.url, root, ["-p", "what is in hello.txt"]);

  check("streams assistant text", stdout.includes("Reading it now."), stdout);
  check("renders thinking", stdout.includes("I should look at the file."), stdout);
  check("renders the tool call", stdout.includes("read hello.txt"), stdout);
  check("renders the tool result summary", stdout.includes("2 lines"), stdout);
  check("streams the final turn", stdout.includes("The file has two lines."), stdout);
  check("made exactly two API calls", mock.requests.length === 2, `got ${mock.requests.length}`);

  const first = mock.requests[0].body;
  check("sends the default model", first.model === "claude-opus-5", first.model);
  check("sends adaptive thinking", first.thinking?.type === "adaptive", JSON.stringify(first.thinking));
  check("sends effort xhigh", first.output_config?.effort === "xhigh", JSON.stringify(first.output_config));
  check("sends all 8 tools", first.tools?.length === 8, String(first.tools?.length));
  check("caches the system prompt", first.system?.[0]?.cache_control?.type === "ephemeral", JSON.stringify(first.system?.[0]?.cache_control));
  check("enables top-level auto-cache", first.cache_control?.type === "ephemeral", JSON.stringify(first.cache_control));
  check("requests compaction", first.context_management?.edits?.[0]?.type === "compact_20260112", JSON.stringify(first.context_management));
  check("requests refusal fallbacks", first.fallbacks === "default", JSON.stringify(first.fallbacks));
  const betaHeader = mock.requests[0].headers["anthropic-beta"] ?? "";
  check("sends both beta flags in the header",
    betaHeader.includes("compact-2026-01-12") && betaHeader.includes("server-side-fallback-2026-07-01"),
    betaHeader);
  check("system prompt names the workspace", first.system?.[0]?.text?.includes(root), "workspace missing");

  const second = mock.requests[1].body;
  const lastMsg = second.messages.at(-1);
  check("replays assistant turn then tool_result", second.messages.length === 3, String(second.messages.length));
  check("tool_result has the right id", lastMsg.content[0].tool_use_id === "toolu_1", JSON.stringify(lastMsg.content[0]));
  check("tool_result carries file contents", lastMsg.content[0].content.includes("line one"), JSON.stringify(lastMsg.content[0].content));
  check("assistant turn preserves thinking block",
    second.messages[1].content.some(b => b.type === "thinking"), JSON.stringify(second.messages[1].content.map(b=>b.type)));

  await mock.close();
  await fs.rm(root, { recursive: true, force: true });
}

// ------------------------------------------------------------------ test B
console.log("\n[B] write denied without approval");
{
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ctb-b-"));
  const mock = await startMock([
    turn([{ kind: "tool", id: "toolu_w", name: "write", input: { file_path: "new.txt", content: "hi" } }], "tool_use"),
    turn([{ kind: "text", text: "Understood, I won't write it." }], "end_turn"),
  ]);

  const { stdout } = await runCli(mock.url, root, ["-p", "create new.txt"]);
  const exists = await fs.access(path.join(root, "new.txt")).then(() => true, () => false);

  check("file was NOT created", exists === false);
  check("shows the write attempt", stdout.includes("write new.txt"), stdout);
  const toolResult = mock.requests[1].body.messages.at(-1).content[0];
  check("tool_result marked as error", toolResult.is_error === true, JSON.stringify(toolResult));
  check("tells the model approval was refused", /declined|approve/i.test(toolResult.content), toolResult.content);
  check("explains the non-interactive limitation", /interactive/i.test(toolResult.content), toolResult.content);

  await mock.close();
  await fs.rm(root, { recursive: true, force: true });
}

// ------------------------------------------------------------------ test C
console.log("\n[C] write allowed with --dangerously-skip-permissions");
{
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ctb-c-"));
  const mock = await startMock([
    turn([{ kind: "tool", id: "toolu_w", name: "write", input: { file_path: "sub/new.txt", content: "hi there\n" } }], "tool_use"),
    turn([{ kind: "text", text: "Created it." }], "end_turn"),
  ]);

  const { stdout } = await runCli(mock.url, root, ["--dangerously-skip-permissions", "-p", "create it"]);
  const body = await fs.readFile(path.join(root, "sub/new.txt"), "utf8").catch(() => null);

  check("file was created", body === "hi there\n", JSON.stringify(body));
  check("reports creation", stdout.includes("created, 1 line"), stdout);
  const toolResult = mock.requests[1].body.messages.at(-1).content[0];
  check("tool_result is not an error", toolResult.is_error === undefined, JSON.stringify(toolResult));

  await mock.close();
  await fs.rm(root, { recursive: true, force: true });
}

// ------------------------------------------------------------------ test D
console.log("\n[D] parallel read-only calls in one turn");
{
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ctb-d-"));
  await fs.writeFile(path.join(root, "a.txt"), "aaa\n");
  await fs.writeFile(path.join(root, "b.txt"), "bbb\n");

  const mock = await startMock([
    turn([
      { kind: "tool", id: "t1", name: "read", input: { file_path: "a.txt" } },
      { kind: "tool", id: "t2", name: "read", input: { file_path: "b.txt" } },
      { kind: "tool", id: "t3", name: "list", input: {} },
    ], "tool_use"),
    turn([{ kind: "text", text: "Done." }], "end_turn"),
  ]);

  await runCli(mock.url, root, ["-p", "read both"]);
  const results = mock.requests[1].body.messages.at(-1).content;

  check("returns one result per call", results.length === 3, String(results.length));
  check("results are in request order", results.map(r => r.tool_use_id).join(",") === "t1,t2,t3", results.map(r => r.tool_use_id).join(","));
  check("all results in a single user message", mock.requests[1].body.messages.at(-1).role === "user");

  await mock.close();
  await fs.rm(root, { recursive: true, force: true });
}

// ------------------------------------------------------------------ test E
console.log("\n[E] unknown tool and refusal handling");
{
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ctb-e-"));
  const mock = await startMock([
    turn([{ kind: "tool", id: "tx", name: "teleport", input: {} }], "tool_use"),
    turn([{ kind: "text", text: "ok" }], "end_turn"),
  ]);
  await runCli(mock.url, root, ["-p", "go"]);
  const result = mock.requests[1].body.messages.at(-1).content[0];
  check("unknown tool returns an error result", result.is_error === true && result.content.includes("Unknown tool"), JSON.stringify(result));
  await mock.close();

  const mock2 = await startMock([turn([{ kind: "text", text: "" }], "refusal")]);
  const { stdout } = await runCli(mock2.url, root, ["-p", "something"]);
  check("refusal is surfaced to the user", /declined/i.test(stdout), stdout);
  await mock2.close();
  await fs.rm(root, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
