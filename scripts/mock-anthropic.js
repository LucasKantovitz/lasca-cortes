// Tiny stand-in for the Anthropic API, to test the AI flow without a real key or spending money.
// Lasca talks to it through ANTHROPIC_BASE_URL. Modes: ok (default) | refusal | 401.
// In "ok" mode it answers with clips built from the cue numbers it finds in the transcript, and it
// keeps every request, so the checks can see that only text went out.
//   const mock = await startMock();  mock.url, mock.mode = "401", mock.requests, await mock.close()
//   node scripts/mock-anthropic.js [port] [mode]   (stand-alone, logs to stdout)
const http = require("node:http");

function answer(mode, req, body, res) {
  if (mode === "401") {
    res.writeHead(401, { "content-type": "application/json" });
    return res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
  }
  if (req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ type: "model", id: "claude-sonnet-5-5", display_name: "Claude Sonnet 5.5" }));
  }
  const prompt = JSON.parse(body).messages[0].content;
  const cues = [...prompt.matchAll(/^#(\d+) /gm)].map((m) => Number(m[1]));
  const last = cues[cues.length - 1] ?? 0;
  // Two picks, the better one later in the video and with a hook (the third line of the clip); one
  // deliberately overlapping and one out of range.
  const post = (title, description, hashtags) => ({ title, description, hashtags });
  const clips = [
    { first_cue: Math.floor(last / 2), last_cue: last, hook_first_cue: Math.floor(last / 2) + 2, hook_last_cue: Math.floor(last / 2) + 2, reason: "Termina com um convite direto ao público.",
      ...post("A regra que mudou tudo na estrada", "Uma regra simples que deixou a vida viajando mais barata e mais leve. Você seguiria?", ["#nomadedigital", "# viagem", "#NomadeDigital", "trabalhoremoto"]) },
    { first_cue: 0, last_cue: Math.min(2, last), hook_first_cue: -1, hook_last_cue: -1, reason: "Abre com uma saudação e apresenta o tema.",
      ...post("Dá pra trabalhar viajando sem ser rico?", "O começo da conversa sobre trabalhar pelo mundo com pouco dinheiro.", ["#podcast", "#viagem"]) },
    { first_cue: Math.floor(last / 2), last_cue: last, reason: "Repetido de propósito: deve ser descartado.", ...post("x", "x", []) },
    { first_cue: 9999, last_cue: 10005, reason: "Fora do intervalo: deve ser descartado.", ...post("x", "x", []) },
  ];
  const json = JSON.stringify({ clips });
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  send("message_start", { type: "message_start", message: { id: "msg_mock", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1200, output_tokens: 1 } } });
  send("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  if (mode !== "refusal") {
    for (let i = 0; i < json.length; i += 40) send("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: json.slice(i, i + 40) } });
  }
  send("content_block_stop", { type: "content_block_stop", index: 0 });
  send("message_delta", { type: "message_delta", delta: { stop_reason: mode === "refusal" ? "refusal" : "end_turn", stop_sequence: null }, usage: { output_tokens: 300 } });
  send("message_stop", { type: "message_stop" });
  res.end();
}

function startMock({ port = 0, mode = "ok", onRequest } = {}) {
  const mock = { mode, requests: [] };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const entry = { method: req.method, url: req.url, beta: req.headers["anthropic-beta"], bytes: body.length, body: body ? JSON.parse(body) : null };
      mock.requests.push(entry);
      onRequest?.(entry);
      answer(mock.mode, req, body, res);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      mock.url = `http://127.0.0.1:${server.address().port}`;
      mock.close = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
      resolve(mock);
    });
  });
}

module.exports = { startMock };

if (require.main === module) {
  const mode = process.argv[3] || "ok";
  startMock({ port: Number(process.argv[2] || 4010), mode, onRequest: (e) => console.log(JSON.stringify({ ...e, body: undefined })) })
    .then((m) => console.log(`mock em ${m.url} (${mode})`));
}
