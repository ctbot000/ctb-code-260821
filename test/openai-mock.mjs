import http from "node:http";

/** One SSE chunk in OpenAI chat-completions streaming shape. */
export function chunk(delta, finishReason = null) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-mock",
    object: "chat.completion.chunk",
    created: 0,
    model: "mock-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

export function usageChunk(prompt = 100, completion = 20) {
  return `data: ${JSON.stringify({
    id: "chatcmpl-mock",
    object: "chat.completion.chunk",
    choices: [],
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
  })}\n\n`;
}

export const DONE = "data: [DONE]\n\n";

/** A turn that streams `text` and ends normally. */
export function textTurn(text, { reasoning, thinkTags } = {}) {
  const out = [chunk({ role: "assistant", content: "" })];
  if (reasoning) {
    for (const piece of reasoning.match(/.{1,7}/gs) ?? []) {
      out.push(chunk({ reasoning_content: piece }));
    }
  }
  const body = thinkTags ? `<think>${thinkTags}</think>${text}` : text;
  // Deliberately tiny slices so tags land across chunk boundaries.
  for (const piece of body.match(/.{1,3}/gs) ?? []) out.push(chunk({ content: piece }));
  out.push(chunk({}, "stop"), usageChunk(), DONE);
  return out.join("");
}

/** A turn that emits tool calls. `finish` lets tests fake a wrong finish_reason. */
export function toolTurn(calls, { finish = "tool_calls", text = "" } = {}) {
  const out = [chunk({ role: "assistant", content: "" })];
  if (text) out.push(chunk({ content: text }));

  calls.forEach((call, index) => {
    out.push(
      chunk({
        tool_calls: [
          { index, id: call.id, type: "function", function: { name: call.name, arguments: "" } },
        ],
      }),
    );
    // Arguments arrive split across several deltas, as real servers send them.
    const args = call.rawArgs ?? JSON.stringify(call.args ?? {});
    for (const piece of args.match(/.{1,5}/gs) ?? []) {
      out.push(chunk({ tool_calls: [{ index, function: { arguments: piece } }] }));
    }
  });

  out.push(chunk({}, finish), usageChunk(), DONE);
  return out.join("");
}

/**
 * Start a mock OpenAI-compatible server.
 * `turns` are replayed in order; `options.rejectStreamOptions` makes the server
 * 400 any request carrying stream_options, like a stricter implementation.
 */
export async function startOpenAIMock(turns, options = {}) {
  const requests = [];
  let next = 0;

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const parsed = body ? JSON.parse(body) : {};

      if (req.url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: (options.models ?? ["mock-model", "other-model"]).map((id) => ({
              id,
              object: "model",
            })),
          }),
        );
        return;
      }

      requests.push({ url: req.url, headers: req.headers, body: parsed });

      if (options.rejectStreamOptions && parsed.stream_options) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stream_options is not supported" } }));
        return;
      }
      if (options.status && options.status !== 200) {
        res.writeHead(options.status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: options.errorMessage ?? "boom" } }));
        return;
      }

      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(turns[Math.min(next++, turns.length - 1)]);
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    port,
    url: `http://127.0.0.1:${port}/v1`,
    hostPort: `127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
