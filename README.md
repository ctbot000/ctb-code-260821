# ctb-code

A terminal coding agent built on the Claude API — the same shape as Claude Code,
in about 3,700 lines of TypeScript you can read in one sitting.

It streams responses, calls tools against your real files, asks before it changes
anything, and remembers the conversation between runs.

```
$ ctb
ctb-code 0.1.0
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

Authenticate with either:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
```

or `ant auth login`, which stores a profile the SDK picks up automatically.

## Usage

```bash
ctb                              # interactive session
ctb "why does the build fail?"   # one prompt, then exit
ctb -p "summarize" < notes.md    # read extra context from stdin
ctb --continue                   # resume the last session in this directory
```

| Flag | Meaning |
| --- | --- |
| `-p, --print <prompt>` | Run one prompt non-interactively and exit |
| `-m, --model <name>` | `opus` (default), `sonnet`, `haiku`, or a full model id |
| `-e, --effort <level>` | `low` … `max`. Default `xhigh` |
| `-c, --continue` | Resume the most recent session in this directory |
| `-r, --resume <id>` | Resume a specific session |
| `-C, --cwd <dir>` | Use `<dir>` as the workspace root |
| `--accept-edits` | Pre-approve file writes and edits; shell commands still ask |
| `--dangerously-skip-permissions` | Approve everything without asking |

### Slash commands

`/help` `/clear` `/compact` `/model` `/effort` `/cost` `/tools` `/permissions`
`/todos` `/sessions` `/init` `/version` `/exit`

`/init` asks the agent to write a `CTB.md` describing your project, which is then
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
    tools/        read write edit bash glob grep list todo
    permissions   decides; never touches the terminal
    session       message history, usage, persistence
  ui/terminal   all I/O: prompts, spinner, approval dialogs, interrupts
```

The loop is a manual streaming loop over `client.beta.messages.stream()` rather
than the SDK's tool runner, because the harness needs to gate each tool call on a
human decision and render its own diffs.

Notable request settings:

- **Adaptive thinking** with `display: "summarized"`, so reasoning is visible
- **Effort** defaults to `xhigh`, the sweet spot for agentic coding work
- **Prompt caching** — one breakpoint after the frozen system prompt, plus
  top-level auto-caching for the moving end of the conversation. The system
  prompt and tool list are byte-stable for the whole session so the prefix
  actually hits
- **Server-side compaction** and **refusal fallbacks**, both of which degrade
  gracefully: if the API rejects either beta, the agent disables them, says so
  once, and retries

Sessions are stored as JSON under `~/.ctb-code/sessions/`.

## Tests

```bash
npm test
```

88 checks across three suites. `tools.test.mjs` drives every tool against a real
temp workspace. `agent.test.mjs` and `system.test.mjs` run the real CLI binary
against a mock Anthropic server that replays scripted SSE streams, covering the
tool round-trip, permission denial, parallel calls, beta degradation, error
reporting, and session persistence — no API key or network needed.

## Limitations

- No subagents, no MCP, no hooks, no web search
- Single workspace root; `cd` does not persist between `bash` calls
- `grep` is a Node implementation, not ripgrep — fine for normal repos, slow on
  very large ones
- Cost figures are estimates from public list prices

## License

MIT
