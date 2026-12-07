import { execFile } from "node:child_process";
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { turn } from "./mockapi.mjs";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
let pass = 0, fail = 0;
const check = (n, cond, extra = "") => {
  if (cond) { pass++; console.log(`  ok   ${n}`); }
  else { fail++; console.log(`  FAIL ${n} ${extra}`); }
};

async function serve(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const parsed = { headers: req.headers, body: JSON.parse(body || "{}") };
      requests.push(parsed);
      handler(parsed, res, requests.length);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((r) => server.close(r)) };
}

const sse = (res, payload) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(payload);
};

async function cli(url, root, args, extraEnv = {}) {
  try {
    return await execFileAsync("node", [CLI, "-C", root, ...args], {
      env: { ...process.env, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "sk-test", NO_COLOR: "1", ...extraEnv },
      timeout: 30000,
    });
  } catch (e) { return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", failed: true }; }
}

// ------------------------------------------------------- beta degradation
console.log("\n[F] degrades when the API rejects optional betas");
{
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ctb-f-"));
  const mock = await serve((req, res) => {
    const hasBeta = (req.headers["anthropic-beta"] ?? "").includes("compact-2026-01-12");
    if (hasBeta) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "beta not enabled for this organization" } }));
      return;
    }
    sse(res, turn([{ kind: "text", text: "Worked without betas." }], "end_turn"));
  });

  const { stdout } = await cli(mock.url, root, ["-p", "hi"]);
  check("warns about the degradation", /continuing without them/i.test(stdout), stdout);
  check("still produces an answer", stdout.includes("Worked without betas."), stdout);
  check("retried exactly once", mock.requests.length === 2, String(mock.requests.length));
  const retry = mock.requests[1];
  check("retry drops the beta header", !(retry.headers["anthropic-beta"] ?? "").includes("compact"), String(retry.headers["anthropic-beta"]));
  check("retry drops fallbacks", retry.body.fallbacks === undefined, JSON.stringify(retry.body.fallbacks));
  check("retry drops context_management", retry.body.context_management === undefined, JSON.stringify(retry.body.context_management));
  await mock.close(); await fs.rm(root, { recursive: true, force: true });
}

// --------------------------------------------------------- error surfaces
console.log("\n[G] API errors are reported, not thrown as stack traces");
{
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ctb-g-"));
  const mock = await serve((_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
  });
  const r = await cli(mock.url, root, ["-p", "hi"]);
  const all = r.stdout + r.stderr;
  check("explains the auth failure", /Authentication failed/i.test(all), all);
  check("mentions how to fix it", /ANTHROPIC_API_KEY|ant auth login/.test(all), all);
  check("no raw stack trace", !all.includes("at Object."), all);
  await mock.close(); await fs.rm(root, { recursive: true, force: true });
}

// ------------------------------------------------------------- persistence
console.log("\n[H] session persistence and --continue");
{
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ctb-h-"));
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "ctb-home-"));
  const mock = await serve((_req, res) => sse(res, turn([{ kind: "text", text: "noted" }], "end_turn")));

  await cli(mock.url, root, ["-p", "remember apples"], { HOME: home });
  const sessionsDir = path.join(home, ".ctb-code-260821", "sessions");
  const files = await fs.readdir(sessionsDir).catch(() => []);
  check("writes a session file", files.length === 1, JSON.stringify(files));

  const saved = JSON.parse(await fs.readFile(path.join(sessionsDir, files[0]), "utf8"));
  check("stores the workspace root", saved.workspaceRoot === root, saved.workspaceRoot);
  check("stores both turns", saved.messages.length === 2, String(saved.messages.length));
  check("stores usage", saved.usage.outputTokens > 0, JSON.stringify(saved.usage));
  check("stores provider and effort", saved.provider.kind === "anthropic" && saved.provider.modelId === "claude-opus-5" && saved.effort === "xhigh", JSON.stringify(saved.provider));

  await cli(mock.url, root, ["-c", "-p", "and pears"], { HOME: home });
  const after = JSON.parse(await fs.readFile(path.join(sessionsDir, files[0]), "utf8"));
  check("--continue appends to the same session", after.messages.length === 4, String(after.messages.length));
  check("replayed history reached the API", mock.requests[1].body.messages.length === 3, String(mock.requests[1].body.messages.length));

  await mock.close();
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(home, { recursive: true, force: true });
}

// ----------------------------------------------------------- model/effort
console.log("\n[I] CLI flags reach the request");
{
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ctb-i-"));
  const mock = await serve((_req, res) => sse(res, turn([{ kind: "text", text: "ok" }], "end_turn")));
  await cli(mock.url, root, ["-m", "haiku", "-e", "low", "-p", "hi"]);
  check("--model alias resolves", mock.requests[0].body.model === "claude-haiku-4-5", mock.requests[0].body.model);
  check("--effort applies", mock.requests[0].body.output_config.effort === "low", JSON.stringify(mock.requests[0].body.output_config));
  check("max_tokens matches the model", mock.requests[0].body.max_tokens === 32000, String(mock.requests[0].body.max_tokens));

  const bad = await cli(mock.url, root, ["-m", "gpt-9", "-p", "hi"]);
  check("rejects an unknown model", /Unknown Claude model/.test(bad.stdout + bad.stderr), bad.stdout + bad.stderr);
  check("points at --base-url for self-hosted", /--base-url/.test(bad.stdout + bad.stderr), bad.stdout + bad.stderr);
  await mock.close(); await fs.rm(root, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
