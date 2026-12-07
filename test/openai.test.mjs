import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { startOpenAIMock, textTurn, toolTurn } from "./openai-mock.mjs";
import { parseToolArguments, recoverTextToolCalls, toOpenAIMessages } from "../dist/providers/openai.js";
import { resolveProviderConfig } from "../dist/providers/index.js";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));

let pass = 0, fail = 0;
const check = (n, cond, extra = "") => {
  if (cond) { pass++; console.log(`  ok   ${n}`); }
  else { fail++; console.log(`  FAIL ${n} ${extra}`); }
};

async function cli(root, args, env = {}) {
  try {
    return await execFileAsync("node", [CLI, "-C", root, ...args], {
      env: { ...process.env, NO_COLOR: "1", ANTHROPIC_API_KEY: "", ...env },
      timeout: 30000,
    });
  } catch (e) { return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", failed: true }; }
}

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "ctb-oai-"));

// ------------------------------------------------------------------ units
console.log("\n[U] argument parsing and message conversion");
{
  check("parses clean JSON", parseToolArguments('{"file_path":"a.ts"}').file_path === "a.ts");
  check("parses empty as {}", Object.keys(parseToolArguments("")).length === 0);
  check("recovers JSON from a code fence",
    parseToolArguments('```json\n{"file_path":"a.ts"}\n```').file_path === "a.ts");
  check("recovers JSON wrapped in prose",
    parseToolArguments('Sure! {"file_path":"a.ts"} hope that helps').file_path === "a.ts");
  check("handles braces inside strings",
    parseToolArguments('{"old_string":"if (x) { y() }","new_string":"z"}').old_string === "if (x) { y() }");
  check("gives up cleanly on garbage", Object.keys(parseToolArguments("not json at all")).length === 0);

  const converted = toOpenAIMessages("SYS", [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    { role: "assistant", content: [
      { type: "thinking", text: "secret reasoning", signature: "sig" },
      { type: "text", text: "calling a tool" },
      { type: "tool_use", id: "c1", name: "read", input: { file_path: "a.ts" } },
    ] },
    { role: "user", content: [{ type: "tool_result", toolUseId: "c1", content: "FILE BODY" }] },
  ]);

  check("system prompt goes first", converted[0].role === "system" && converted[0].content === "SYS");
  check("user text preserved", converted[1].role === "user" && converted[1].content === "hi");
  check("assistant carries tool_calls", converted[2].tool_calls?.[0]?.function?.name === "read");
  check("tool arguments are JSON-encoded",
    converted[2].tool_calls[0].function.arguments === '{"file_path":"a.ts"}');
  check("reasoning is not replayed as answer text",
    !JSON.stringify(converted).includes("secret reasoning"), JSON.stringify(converted[2]));
  check("tool result becomes a tool message",
    converted[3].role === "tool" && converted[3].tool_call_id === "c1" && converted[3].content === "FILE BODY",
    JSON.stringify(converted[3]));
}

console.log("\n[R] recovering tool calls a model wrote as text");
{
  const known = new Set(["read", "write", "edit"]);
  const r = (text) => recoverTextToolCalls(text, known);

  let out = r('{"name": "read", "arguments": {"file_path": "src/stats.js"}}');
  check("recovers a bare JSON tool call",
    out.calls.length === 1 && out.calls[0].name === "read" && out.calls[0].input.file_path === "src/stats.js",
    JSON.stringify(out.calls));
  check("consumed text is removed", out.remainingText === "", JSON.stringify(out.remainingText));

  out = r('<tool_call>{"name":"read","arguments":{"file_path":"a.ts"}}</tool_call>');
  check("strips <tool_call> wrappers", out.calls.length === 1 && out.remainingText === "", JSON.stringify(out));

  out = r('Sure, let me look.\n```json\n{"name":"read","arguments":{"file_path":"a.ts"}}\n```');
  check("handles a fenced call with prose", out.calls.length === 1, JSON.stringify(out.calls));
  check("keeps the surrounding prose", out.remainingText.includes("let me look"), JSON.stringify(out.remainingText));

  out = r('{"name":"read","arguments":{"file_path":"a.ts"}}{"name":"read","arguments":{"file_path":"b.ts"}}');
  check("recovers several calls", out.calls.length === 2, String(out.calls.length));
  check("call ids are unique", out.calls[0].id !== out.calls[1].id, JSON.stringify(out.calls.map(c => c.id)));

  out = r('{"name":"launch_missiles","arguments":{}}');
  check("ignores objects naming an undeclared tool", out.calls.length === 0, JSON.stringify(out.calls));

  out = r('The config looks like {"name":"read"} in the docs.');
  check("a call with no arguments still needs a known name",
    out.calls.length === 1 && Object.keys(out.calls[0].input).length === 0, JSON.stringify(out.calls));

  out = r('{"name":"write","arguments":{"file_path":"a.ts","content":1 + 2 + "x"}}');
  check("refuses malformed JSON rather than guessing", out.calls.length === 0, JSON.stringify(out.calls));
  check("malformed text is left intact", out.remainingText.includes("1 + 2"), out.remainingText);

  out = r('Just a normal sentence with no JSON at all.');
  check("plain prose is untouched",
    out.calls.length === 0 && out.remainingText === 'Just a normal sentence with no JSON at all.');

  out = r('{"name":"read","arguments":"{\\"file_path\\":\\"a.ts\\"}"}');
  check("handles arguments sent as a JSON string",
    out.calls.length === 1 && out.calls[0].input.file_path === "a.ts", JSON.stringify(out.calls));
}

console.log("\n[V] provider selection");
{
  const local = resolveProviderConfig({ baseUrl: "mac.local:11434", model: "qwen" }, {});
  check("a base URL selects the openai backend", local.kind === "openai", local.kind);
  check("bare host:port gets scheme and /v1",
    local.baseUrl === "http://mac.local:11434/v1", local.baseUrl);
  const explicit = resolveProviderConfig({ baseUrl: "http://h:1/v1", model: "m" }, {});
  check("an existing /v1 is left alone", explicit.baseUrl === "http://h:1/v1", explicit.baseUrl);
  const fromEnv = resolveProviderConfig({}, { CTB260821_BASE_URL: "h:2", CTB260821_MODEL: "m" });
  check("env vars work too", fromEnv.kind === "openai" && fromEnv.modelId === "m", JSON.stringify(fromEnv));
  const claude = resolveProviderConfig({}, {});
  check("no base URL means Claude", claude.kind === "anthropic" && claude.modelId === "claude-opus-5");

  let threw = "";
  try { resolveProviderConfig({ baseUrl: "h:1" }, {}); } catch (e) { threw = e.message; }
  check("missing model is a clear error", /--model/.test(threw), threw);
}

// -------------------------------------------------------------- end to end
console.log("\n[W] plain completion against a local server");
{
  const root = await tmp();
  const mock = await startOpenAIMock([textTurn("Two plus two is four.")]);
  const { stdout } = await cli(root, ["-u", mock.hostPort, "-m", "mock-model", "-p", "what is 2+2"]);

  check("streams the answer", stdout.includes("Two plus two is four."), stdout);
  check("no Claude credentials needed", !/ANTHROPIC|Authentication failed/i.test(stdout), stdout);

  const body = mock.requests[0].body;
  check("sends the model id", body.model === "mock-model", body.model);
  check("streams", body.stream === true);
  check("system prompt is message 0", body.messages[0].role === "system", body.messages[0].role);
  check("declares tools as functions", body.tools?.[0]?.type === "function", JSON.stringify(body.tools?.[0]?.type));
  check("sends all 8 tools", body.tools?.length === 8, String(body.tools?.length));
  check("tool schema uses `parameters`",
    body.tools[0].function.parameters.type === "object", JSON.stringify(body.tools[0].function));
  check("asks for usage", body.stream_options?.include_usage === true, JSON.stringify(body.stream_options));
  check("no Anthropic-only fields leak", body.thinking === undefined && body.betas === undefined);
  await mock.close(); await fs.rm(root, { recursive: true, force: true });
}

console.log("\n[X] tool call round-trip");
{
  const root = await tmp();
  await fs.writeFile(path.join(root, "hello.txt"), "line one\nline two\n");
  const mock = await startOpenAIMock([
    toolTurn([{ id: "call_1", name: "read", args: { file_path: "hello.txt" } }], { text: "Reading." }),
    textTurn("It has two lines."),
  ]);

  const { stdout } = await cli(root, ["-u", mock.url, "-m", "mock-model", "-p", "read hello.txt"]);
  check("renders the tool call", stdout.includes("read hello.txt"), stdout);
  check("runs the tool", stdout.includes("2 lines"), stdout);
  check("continues after the tool", stdout.includes("It has two lines."), stdout);

  const second = mock.requests[1].body;
  const assistantTurn = second.messages.find((m) => m.role === "assistant" && m.tool_calls);
  const toolTurnMsg = second.messages.find((m) => m.role === "tool");
  check("replays the assistant tool_calls", assistantTurn?.tool_calls?.[0]?.id === "call_1", JSON.stringify(assistantTurn));
  check("replays the result as a tool message", toolTurnMsg?.tool_call_id === "call_1", JSON.stringify(toolTurnMsg));
  check("tool message carries file contents", toolTurnMsg.content.includes("line one"), toolTurnMsg.content);
  check("tool message follows the assistant turn",
    second.messages.indexOf(toolTurnMsg) === second.messages.indexOf(assistantTurn) + 1);
  await mock.close(); await fs.rm(root, { recursive: true, force: true });
}

console.log("\n[Y] local-model quirks");
{
  // finish_reason "stop" alongside tool calls, as several servers report.
  const root = await tmp();
  await fs.writeFile(path.join(root, "a.txt"), "x\n");
  const mock = await startOpenAIMock([
    toolTurn([{ id: "c1", name: "read", args: { file_path: "a.txt" } }], { finish: "stop" }),
    textTurn("done"),
  ]);
  await cli(root, ["-u", mock.url, "-m", "m", "-p", "go"]);
  check('finish_reason "stop" with tool calls still runs them',
    mock.requests.length === 2 && mock.requests[1].body.messages.some((m) => m.role === "tool"),
    `requests=${mock.requests.length}`);
  await mock.close();

  // Arguments emitted as a fenced code block instead of raw JSON.
  const mock2 = await startOpenAIMock([
    toolTurn([{ id: "c1", name: "read", rawArgs: '```json\n{"file_path":"a.txt"}\n```' }]),
    textTurn("done"),
  ]);
  await cli(root, ["-u", mock2.url, "-m", "m", "-p", "go"]);
  const toolMsg = mock2.requests[1]?.body.messages.find((m) => m.role === "tool");
  check("recovers fenced tool arguments", toolMsg?.content.includes("x"), JSON.stringify(toolMsg));
  await mock2.close();

  // <think> tags split across chunk boundaries.
  const mock3 = await startOpenAIMock([textTurn("The answer.", { thinkTags: "hidden chain of thought" })]);
  const r3 = await cli(root, ["-u", mock3.url, "-m", "m", "-p", "go"]);
  check("shows reasoning separately", r3.stdout.includes("thinking"), r3.stdout);
  check("reasoning text is not lost", r3.stdout.includes("hidden chain of thought"), r3.stdout);
  check("answer is clean of tags", r3.stdout.includes("The answer.") && !r3.stdout.includes("<think>"), r3.stdout);
  await mock3.close();

  // reasoning_content field (vLLM / DeepSeek style).
  const mock4 = await startOpenAIMock([textTurn("Final.", { reasoning: "field-based reasoning" })]);
  const r4 = await cli(root, ["-u", mock4.url, "-m", "m", "-p", "go"]);
  check("handles reasoning_content", r4.stdout.includes("field-based reasoning"), r4.stdout);
  check("answer still shown", r4.stdout.includes("Final."), r4.stdout);
  await mock4.close();

  await fs.rm(root, { recursive: true, force: true });
}

console.log("\n[Z] degradation and errors");
{
  const root = await tmp();

  const strict = await startOpenAIMock([textTurn("ok")], { rejectStreamOptions: true });
  const rs = await cli(root, ["-u", strict.url, "-m", "m", "-p", "hi"]);
  check("retries without stream_options", rs.stdout.includes("ok"), rs.stdout);
  check("retry omits stream_options",
    strict.requests.length === 2 && strict.requests[1].body.stream_options === undefined,
    JSON.stringify(strict.requests.map((r) => !!r.body.stream_options)));
  await strict.close();

  const dead = await cli(root, ["-u", "http://127.0.0.1:9/v1", "-m", "m", "-p", "hi"]);
  check("unreachable server is explained",
    /Could not reach the model server/.test(dead.stdout + dead.stderr), dead.stdout + dead.stderr);
  check("no raw stack trace", !(dead.stdout + dead.stderr).includes("at Object."), dead.stderr);

  const notFound = await startOpenAIMock([], { status: 404 });
  const nf = await cli(root, ["-u", `http://127.0.0.1:${notFound.port}/nope`, "-m", "m", "-p", "hi"]);
  check("404 hints at /v1", /\/v1/.test(nf.stdout + nf.stderr), nf.stdout + nf.stderr);
  await notFound.close();

  const unauthorized = await startOpenAIMock([], { status: 401 });
  const un = await cli(root, ["-u", unauthorized.url, "-m", "m", "-p", "hi"]);
  check("401 points at --api-key", /--api-key|CTB260821_API_KEY/.test(un.stdout + un.stderr), un.stdout + un.stderr);
  await unauthorized.close();

  const listing = await startOpenAIMock([], { models: ["qwen3-coder:30b", "llama3.2:3b"] });
  const ls = await cli(root, ["-u", listing.url, "--list-models"]);
  check("--list-models reports the catalogue",
    ls.stdout.includes("qwen3-coder:30b") && ls.stdout.includes("llama3.2:3b"), ls.stdout);
  await listing.close();

  await fs.rm(root, { recursive: true, force: true });
}

console.log("\n[S] session persistence records the backend");
{
  const root = await tmp();
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ctb-home-"));
  const mock = await startOpenAIMock([textTurn("noted")]);
  await cli(root, ["-u", mock.url, "-m", "mock-model", "-p", "remember"], { HOME: home });

  const dir = path.join(home, ".ctb-code-260821", "sessions");
  const files = await fs.readdir(dir).catch(() => []);
  const saved = JSON.parse(await fs.readFile(path.join(dir, files[0]), "utf8"));
  check("records the openai backend", saved.provider.kind === "openai", JSON.stringify(saved.provider));
  check("records the endpoint", saved.provider.baseUrl === mock.url, saved.provider.baseUrl);

  // Resuming with no flags must reuse the saved backend, not fall back to Claude.
  await cli(root, ["-c", "-p", "again"], { HOME: home });
  check("--continue reuses the saved backend", mock.requests.length === 2, String(mock.requests.length));
  await mock.close();
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(home, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
