# ctb-code-260821

A terminal coding agent — the same shape as Claude Code, in about 4,900 lines of
TypeScript you can read in one sitting.

It streams responses, calls tools against your real files, asks before it changes
anything, and remembers the conversation between runs.

It runs against **Claude** or against **any OpenAI-compatible server** — Ollama,
llama.cpp, LM Studio, vLLM — including one on another machine. Pointing it at a
self-hosted model is one flag, and no Claude credentials are read or required:

```bash
ctb-260821 --base-url my-mac.local:11434 --model qwen3-coder:30b
```

See [docs/local-llm-macos.md](docs/local-llm-macos.md) for how to stand that
server up on a Mac and reach it safely from another machine.

```
$ ctb-260821
ctb-code-260821 0.1.0
Opus 5 · effort xhigh · my-project
/help for commands, /exit to quit

> add a --verbose flag to the CLI

I'll look at how flags are parsed first.

* read src/cli.ts
  | 84 lines
* edit src/cli.ts
  | +6 -1

|-- Edit src/cli.ts
|
|   12    const options = { quiet: false };
|   13 +  const verbose = argv.includes("--verbose");
|__

  1 Yes
  2 Yes, and don't ask again for all file edits in this workspace
  3 No, and tell the agent what to do instead

  choice [1/2/3] 1
```

## Install

Requires Node 22+ (uses `fs.glob`).

```bash
npm install && npm run build && npm link
```

Then pick a backend.

**A local model** — nothing else to configure:

```bash
ctb-260821 --base-url my-mac.local:11434 --model qwen3-coder:30b
```

**Claude** — set `ANTHROPIC_API_KEY`, or run `ant auth login` to store a profile
the SDK picks up automatically:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
```

## Usage

```bash
ctb-260821                              # interactive session
ctb-260821 "why does the build fail?"   # one prompt, then exit
ctb-260821 -p "summarize" < notes.md    # read extra context from stdin
ctb-260821 --continue                   # resume the last session in this directory
```

```bash
ctb-260821 -u mac.local:11434 -m qwen3-coder:30b   # a model on another machine
ctb-260821 --base-url mac.local:11434 --list-models
```

| Flag | Meaning |
| --- | --- |
| `-p, --print <prompt>` | Run one prompt non-interactively and exit |
| `-m, --model <name>` | Claude: `opus` (default), `sonnet`, `haiku`. Self-hosted: the id the server advertises |
| `-u, --base-url <url>` | OpenAI-compatible server. **Setting this switches the backend off Claude entirely** |
| `--provider <name>` | Force `anthropic` or `openai`; inferred from `--base-url` otherwise |
| `--api-key <key>` | Bearer token, if the server wants one |
| `--context-window <n>` | Context size of a self-hosted model (default 32768) |
| `--max-output-tokens <n>` | Output cap for a self-hosted model (default 8192) |
| `--list-models` | Ask the server what it can serve, then exit |
| `-e, --effort <level>` | `low` … `max`. Default `xhigh`. Claude only |
| `-c, --continue` | Resume the most recent session in this directory |
| `-r, --resume <id>` | Resume a specific session |
| `-C, --cwd <dir>` | Use `<dir>` as the workspace root |
| `--accept-edits` | Pre-approve file writes and edits; shell commands still ask |
| `--dangerously-skip-permissions` | Approve everything without asking |

Every flag has an environment variable: `CTB260821_BASE_URL`, `CTB260821_MODEL`,
`CTB260821_API_KEY`, `CTB260821_PROVIDER`, `CTB260821_CONTEXT_WINDOW`, `CTB260821_MAX_OUTPUT_TOKENS`.

### Slash commands

`/help` `/clear` `/compact` `/model` `/provider` `/effort` `/cost` `/tools`
`/permissions` `/todos` `/sessions` `/init` `/version` `/exit`

`/provider` shows which backend the session is talking to. `/model` lists what
the current backend offers and switches between them mid-session.

`/init` asks the agent to write a `CTB-260821.md` describing your project, which is then
loaded into the system prompt of every future session in that directory.

### Keys

`esc` or `ctrl+c` interrupts the current turn without ending the session.
`ctrl+d` exits. `up`/`down` walk previous prompts. Anything you type while the
agent is working is queued and runs next.

## Tools

| Tool | Approval | What it does |
| --- | --- | --- |
| `read` | auto | Read a file with line numbers; supports offset/limit paging |
| `glob` | auto | Find files by pattern, newest first |
| `grep` | auto | Regex search across file contents |
| `list` | auto | List a directory |
| `todo_write` | auto | Maintain the visible task list |
| `write` | asks | Create or overwrite a file |
| `edit` | asks | Exact-string replacement |
| `bash` | asks | Run a shell command |

Read-only tools are auto-approved and run **in parallel** when the model requests
several at once. Mutating tools are serialized so approval prompts never
interleave.

### Read-before-write

`write` and `edit` refuse to touch a file the agent has not read in this session,
and refuse again if the file changed on disk since that read. This is the main
reason they are dedicated tools rather than `bash` plus `sed`: a shell command is
an opaque string, and the harness cannot enforce anything about it.

### Permissions

Three modes, switchable at runtime with `/permissions`:

- `default` — every write, edit, and shell command asks first
- `acceptEdits` — file changes inside the workspace are pre-approved; shell still asks
- `yolo` — nothing asks

Declining is not a dead end: option 3 asks what you want instead, and that answer
is handed to the model as the tool result, so it adapts rather than retrying.

"Don't ask again" is scoped, not global. Approving `npm test` remembers `npm`, not
every command; anything with a pipe, redirect, or `&&` can only ever be approved
once. Paths outside the workspace root are always flagged, even in `acceptEdits`.

## How it works

```
index.ts      CLI parsing, REPL loop, one-shot mode
  agent.ts      the loop: stream -> tools -> results -> stream again
    providers/    the seam: anthropic.ts, openai.ts, and the neutral types
    tools/        read write edit bash glob grep list todo
    permissions   decides; never touches the terminal
    session       message history, usage, persistence
  ui/terminal   all I/O: prompts, spinner, approval dialogs, interrupts
```

### The provider seam

Everything above `providers/` speaks one neutral message type and never imports
a vendor SDK. A provider translates that to and from one wire format and streams
text and reasoning back through callbacks. Adding a backend means implementing
one interface — five properties and two methods.

The agent loop, the tools, the permission engine, and the session file are all
backend-agnostic. A session records which backend it used, so `--continue` comes
back on the same one, and passing explicit flags moves an existing conversation
between Claude and a local model.

**`providers/anthropic.ts`** keeps the features that are specific to that API:
adaptive thinking, effort, prompt caching with a stable prefix, server-side
compaction, and refusal fallbacks. If the API rejects a beta, it disables it,
says so once, and retries.

**`providers/openai.ts`** assumes as little as possible, because self-hosted
servers vary. Beyond the basic chat-completions call it handles the things that
actually break in practice:

- **tool calls the model wrote as prose instead of structuring.** Small models do
  this constantly — the server reports `finish_reason: "stop"` with
  `tool_calls: null` and the call sits in the text. Objects naming a declared
  tool are recovered and run; text that merely looks like one is held back from
  the terminal until it's clear, then released as prose. Malformed JSON is
  refused rather than guessed at, with a notice saying so
- reasoning arriving either as `reasoning_content` or inline in `<think>` tags,
  including tags split across chunk boundaries — kept out of the answer text and
  never replayed into the next request
- `finish_reason: "stop"` reported alongside tool calls, which several servers do
- tool arguments wrapped in a code fence or prose, recovered by a balanced-brace
  scan rather than failing the call
- `stream_options` rejected by stricter servers — retried once without it
- missing tool-call ids, unreachable hosts, a base URL missing its `/v1`

Local models pay nothing per token, so the cost readout is replaced by `local`.

Sessions are stored as JSON under `~/.ctb-code-260821/sessions/`.

## Tests

```bash
npm test
```

154 checks across four suites, none of which need an API key or a network.

- `tools.test.mjs` drives every tool against a real temp workspace
- `agent.test.mjs` and `system.test.mjs` run the real CLI binary against a mock
  Anthropic server replaying scripted SSE, covering the tool round-trip,
  permission denial, parallel calls, beta degradation, and session persistence
- `openai.test.mjs` does the same against a mock OpenAI-compatible server, plus
  the local-model quirks listed above and the unit-level argument parsing,
  tool-call recovery, and message conversion

Beyond the mocks, the local path has been run for real: Ollama 0.32.15 serving
`qwen2.5-coder:7b` on an M5 Mac, where the agent read a file and made a correct
single-line edit. See [docs/local-llm-macos.md](docs/local-llm-macos.md) for that
configuration and what a 7B model does badly.

## Limitations

- No subagents, no MCP, no hooks, no web search
- Single workspace root; `cd` does not persist between `bash` calls
- `grep` is a Node implementation, not ripgrep — fine for normal repos, slow on
  very large ones
- Cost figures are estimates from public list prices, and only for Claude
- The OpenAI-compatible backend sends no images and does no prompt caching
- Small local models are the weak link, not the harness: at 7B and below, expect
  wrong tool choices, invented paths, and occasional broken edits. Keep the
  approval prompts on — that is what catches them

## License

MIT
