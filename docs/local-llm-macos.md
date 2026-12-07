# Running ctb-code-260821 against a local LLM on macOS

The goal: a Mac serves a model, and `ctb-260821` talks to it from wherever you work.
Nothing in the loop touches the Claude API.

```
   your laptop                        the Mac serving the model
  ┌──────────────┐                   ┌─────────────────────────┐
  │  ctb-260821 -u ...  │ ── HTTP /v1 ────▶ │  Ollama on :11434       │
  └──────────────┘                   │  qwen3-coder, gpt-oss…  │
                                     └─────────────────────────┘
```

Both machines can be the same machine — start there if you're just trying it.

> **Read the security section before you expose the port.** These servers have
> no authentication, and a coding agent sends your source code in its prompts.

---

## 1. Install Ollama

```bash
brew install ollama
```

Or download the app from [ollama.com/download](https://ollama.com/download). The
Homebrew formula gives you a CLI you can run under your own control, which makes
the environment variables below easier to set.

## 2. Pull a model that can call tools

Tool calling is not optional here — without it the agent can read nothing, edit
nothing, and run nothing. In Ollama's library, models that support it carry a
**tools** badge.

| RAM on the Mac | Suggested model | Pull |
| --- | --- | --- |
| 16 GB | `qwen2.5-coder:7b` | `ollama pull qwen2.5-coder:7b` |
| 32 GB | `qwen2.5-coder:14b` or `gpt-oss:20b` | `ollama pull gpt-oss:20b` |
| 48 GB+ | `qwen3-coder:30b` | `ollama pull qwen3-coder:30b` |
| 64 GB+ | `qwen2.5-coder:32b`, `devstral:24b` | `ollama pull devstral:24b` |

`qwen3-coder` and `devstral` are trained for agentic tool use and are the safest
starting points. `gpt-oss` also emits reasoning, which ctb-code-260821 renders as a
separate dim `thinking` section rather than mixing it into the answer.

Smaller than 7B will mostly disappoint: weak models call the wrong tool, invent
file paths, and loop. Prefer a smaller quantization of a bigger model over a
bigger quantization of a tiny one.

### What "supports tools" actually buys you

The **tools** badge means the model was trained for tool use — not that it will
reliably produce a well-formed call. Verified here on Ollama 0.32.15:
`qwen2.5-coder:7b` carries the badge, yet frequently returns the call as plain
text with `tool_calls: null`:

```json
{"name": "read", "arguments": {"file_path": "src/stats.js"}}
```

ctb-code-260821 recovers those, so the tool still runs. But the same weakness shows up
in ways nothing can recover — arguments that aren't valid JSON, an edit with a
stray brace in it. Treat 7B as the floor for toy work and step up for anything
real.

> **Keep the approval prompts on with a small model.** They are not ceremony
> here; they are the thing that catches a bad edit before it lands. Do not reach
> for `--accept-edits` or `--dangerously-skip-permissions` until you trust the
> model in front of you. In testing, a 7B model proposed
> `.sort((a, b) => a - b);}` — an extra brace that broke the file. The diff in
> the prompt showed it plainly; auto-accept applied it silently.

## 3. Give it a context window worth using

**This is the setting people miss.** Ollama picks a default context from
available VRAM (4k, 32k, or 256k), so on a modest Mac you can land on 4k without
being told. An agent blows through that on its first file read, and the server
silently truncates the middle of the conversation — the model starts forgetting
its own tool results and repeating itself.

Check what you actually got, rather than assuming:

```bash
ollama ps      # the context column shows the loaded model's window
```

```bash
OLLAMA_CONTEXT_LENGTH=32768 ollama serve
```

Raise it as far as your RAM tolerates; 32k is a sane floor for real work. Tell
ctb-code-260821 the same number so its context gauge and `/compact` threshold match:

```bash
ctb-260821 --context-window 32768 ...
```

## 4. Choose how to reach it

### Option A — SSH tunnel (recommended)

The server stays on loopback and is never exposed. Traffic is encrypted and
authenticated by SSH, which the other two options do not give you for free.

On the Mac, enable **System Settings → General → Sharing → Remote Login**, and
run the server normally (no `OLLAMA_HOST` change needed):

```bash
OLLAMA_CONTEXT_LENGTH=32768 ollama serve
```

On the machine running ctb-code-260821:

```bash
ssh -N -L 11434:127.0.0.1:11434 you@your-mac.local
```

Leave that running, and the model is now at `127.0.0.1:11434` locally.

### Option B — Tailscale

Good when the two machines aren't on the same network. Tailscale gives you an
encrypted, identity-based network, so binding the server to it is reasonable.

```bash
brew install --cask tailscale     # on both machines
OLLAMA_HOST=0.0.0.0:11434 OLLAMA_CONTEXT_LENGTH=32768 ollama serve
```

Reach it at `http://your-mac.your-tailnet.ts.net:11434`. Use Tailscale ACLs to
limit which devices can hit the port.

### Option C — Plain LAN bind (trusted networks only)

```bash
OLLAMA_HOST=0.0.0.0:11434 OLLAMA_CONTEXT_LENGTH=32768 ollama serve
```

If you use the Ollama **app** rather than the CLI, its environment comes from
launchd, so set it there and restart the app:

```bash
launchctl setenv OLLAMA_HOST "0.0.0.0:11434"
launchctl setenv OLLAMA_CONTEXT_LENGTH "32768"
```

Find the Mac's address with `ipconfig getifaddr en0`. If macOS's firewall is on,
allow incoming connections for `ollama` the first time it's prompted, or under
**System Settings → Network → Firewall → Options**.

### A Mac that sleeps serves nothing

```bash
sudo pmset -a sleep 0          # or set "Prevent automatic sleeping" in Settings
caffeinate -s &                # per-session alternative, no sudo
```

## 5. Verify before involving the agent

From the client machine:

```bash
curl http://127.0.0.1:11434/v1/models
```

You should get JSON listing your models. If that works but the agent doesn't,
the problem is the agent's configuration, not the network.

## 6. Point ctb-code-260821 at it

```bash
ctb-260821 --base-url 127.0.0.1:11434 --model qwen3-coder:30b --context-window 32768
```

`--base-url` is the whole switch. Naming it selects the OpenAI-compatible
backend, and no Claude credentials are read or required.

Bare `host:port` is fine — the scheme and the `/v1` suffix are filled in.

To avoid retyping:

```bash
export CTB260821_BASE_URL=127.0.0.1:11434
export CTB260821_MODEL=qwen3-coder:30b
export CTB260821_CONTEXT_WINDOW=32768
ctb-260821
```

Not sure what the server calls your model?

```bash
ctb-260821 --base-url 127.0.0.1:11434 --list-models
```

---

## Security

These servers ship with **no authentication**. Anyone who can reach the port can
use the model — and more to the point, a coding agent puts your source code,
file paths, and shell output into its prompts. On a plain LAN bind that travels
as unencrypted HTTP.

- Default to the SSH tunnel. It costs one extra terminal and removes the problem.
- Never bind `0.0.0.0` on a network you don't control — coffee shop, hotel,
  conference, shared office.
- Don't port-forward `11434` through your router. If you need remote access,
  that's what Tailscale is for.
- If you want a real token check, use llama.cpp below; it has `--api-key`, and
  ctb-code-260821 will send it via `--api-key` / `CTB260821_API_KEY`.

---

## Other servers

Anything that speaks OpenAI chat completions works. Same `--base-url` flag.

### llama.cpp

The one option here with built-in auth.

```bash
brew install llama.cpp
llama-server -hf ggml-org/Qwen2.5-Coder-14B-Instruct-GGUF \
  --host 0.0.0.0 --port 8080 --ctx-size 32768 --jinja --api-key "$(openssl rand -hex 16)"
```

`--jinja` matters: it applies the model's own chat template, which is what makes
tool calling work.

```bash
ctb-260821 --base-url 127.0.0.1:8080 --model qwen --api-key <the key you generated>
```

### LM Studio

Enable the local server in the Developer tab, turn on **Serve on Local Network**,
then:

```bash
ctb-260821 --base-url 127.0.0.1:1234 --model <id shown in LM Studio>
```

### vLLM

```bash
ctb-260821 --base-url your-host:8000 --model <served-model-name>
```

---

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `Could not reach the model server` | Server not running, or still bound to loopback while you connect from another machine. Check `curl .../v1/models` from the client. |
| 404, and the agent suggests `/v1` | Base URL missing the `/v1` suffix and the server doesn't redirect. |
| `--api-key` mentioned in an error | Server wants a bearer token. Pass `--api-key`. |
| Model replies in prose but never calls a tool | Model has no tool support, or llama.cpp was started without `--jinja`. Pick a model with the **tools** badge. |
| "wrote something shaped like a tool call but not valid JSON" | The model tried to call a tool and mangled the arguments. Almost always means the model is too small. |
| Agent forgets what it just read | Context too small. Raise `OLLAMA_CONTEXT_LENGTH` *and* `--context-window`. |
| Wrong arguments, invented file paths | The model is too small for agentic work. Move up a size. |
| First reply takes ages, later ones are fast | Model loading into RAM. Keep it warm with `OLLAMA_KEEP_ALIVE=30m`. |
| Everything stalls after a while | The Mac went to sleep. See the sleep note above. |

---

## Verified configuration

The setup in this guide was run end to end on:

- Apple M5, 16 GB, macOS 15
- Ollama 0.32.15 via Homebrew, `OLLAMA_CONTEXT_LENGTH=32768`
- `qwen2.5-coder:7b` (Q4_K_M, 4.7 GB)
- `ctb-260821 --base-url 127.0.0.1:11434 --model qwen2.5-coder:7b --context-window 32768`

It read a file, made a correct single-line edit, and the result was valid,
behaviourally correct JavaScript — with the tool-call recovery described above
doing the work, because this model does not emit structured calls.
