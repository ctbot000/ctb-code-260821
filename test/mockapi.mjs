import http from "node:http";

/** Encode one SSE frame. */
const frame = (obj) => `event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`;

/** Build a full SSE turn from a list of content blocks + a stop reason. */
export function turn(blocks, stopReason) {
  const out = [
    frame({
      type: "message_start",
      message: {
        id: "msg_" + Math.random().toString(36).slice(2, 8),
        type: "message",
        role: "assistant",
        model: "claude-opus-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 120,
          output_tokens: 1,
          cache_creation_input_tokens: 40,
          cache_read_input_tokens: 80,
        },
      },
    }),
  ];

  blocks.forEach((block, index) => {
    if (block.kind === "text") {
      out.push(frame({ type: "content_block_start", index, content_block: { type: "text", text: "" } }));
      for (const piece of block.text.match(/.{1,12}/gs) ?? []) {
        out.push(frame({ type: "content_block_delta", index, delta: { type: "text_delta", text: piece } }));
      }
    } else if (block.kind === "thinking") {
      out.push(frame({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } }));
      out.push(frame({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.text } }));
      out.push(frame({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: "sig" } }));
    } else {
      out.push(frame({
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
      }));
      out.push(frame({
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
      }));
    }
    out.push(frame({ type: "content_block_stop", index }));
  });

  out.push(frame({
    type: "message_delta",
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: 55 },
  }));
  out.push(frame({ type: "message_stop" }));
  return out.join("");
}

/** Start a server that replays `turns` in order and records every request body. */
export async function startMock(turns) {
  const requests = [];
  let next = 0;

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      requests.push({ url: req.url, headers: req.headers, body: JSON.parse(body || "{}") });
      const payload = turns[Math.min(next++, turns.length - 1)];
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.end(payload);
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
