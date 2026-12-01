// "Encontrar momentos" with the AI (ticket 04), against the mock API: without a key the local search
// runs; with a key the app transcribes, sends only text and shows the AI's clips best first, inside the
// duration range, with the repeated and out-of-range picks dropped; a 401 and a refusal fall back to
// the local clips with a clear message. Run through scripts/check-app.js (flow "ia-cortes").
const assert = require("node:assert/strict");

module.exports = {
  name: "ia-cortes",
  title: "IA escolhe os cortes (API simulada)",
  fixtures: ["fala-ia", "whisper"],
  async run(t) {
    const find = async (app) => {
      await app.evaluate(`document.getElementById("toast").textContent = ""; document.getElementById("opt-model").value = "base";
        document.getElementById("opt-min").value = "10"; document.getElementById("opt-max").value = "30"; document.getElementById("btn-analyze").click()`);
      await app.waitFor(`!state.busy.analyzing`, { timeoutMs: 400_000, what: "a busca terminar" });
      return app.evaluate(`({ toast: document.getElementById("toast").textContent,
        clips: state.clips.map(c => ({ s: +c.start.toFixed(1), e: +c.end.toFixed(1), len: +(c.end - c.start).toFixed(1), rank: c.rank ?? null, src: c.source, reason: c.reason ?? null })),
        cues: state.transcript?.cues.length ?? 0 })`);
    };
    const app = await t.launch();

    // A. No key: local analysis, and the panel says so.
    const mode = await app.evaluate(`document.getElementById("find-mode").textContent + " | " + document.getElementById("btn-analyze").textContent`);
    t.note("sem chave:", mode);
    assert.match(mode, /Análise local/);
    await t.open(app, t.fixture("fala-ia"));
    const local = await find(app);
    t.note("cortes locais:", JSON.stringify(local.clips.map((c) => [c.s, c.e])));
    assert.ok(local.clips.every((c) => c.src === "local"), "só cortes locais");
    assert.equal(t.mock.requests.length, 0, "nada foi enviado sem chave");

    // B. Key saved (the same IPC as the settings dialog; the dialog itself is the "chave" flow).
    await app.evaluate(`api.saveApiKey("sk-ant-api03-chave-de-teste-falsa-0000-abcd").then(refreshAi)`);
    const on = await app.evaluate(`document.getElementById("find-mode").textContent + " | " + document.getElementById("btn-analyze").textContent`);
    t.note("com chave:", on);
    assert.match(on, /IA ligada/);
    assert.match(on, /com IA/);

    // C. The AI answers: transcribed first, two picks kept (best first), all inside 10–30 s.
    t.mock.requests.length = 0;
    const ai = await find(app);
    t.note("IA:", ai.toast, `· ${ai.cues} falas ·`, JSON.stringify(ai.clips));
    const picks = ai.clips.filter((c) => c.src === "ia");
    assert.ok(ai.cues >= 8, "o app transcreveu antes de chamar a IA");
    assert.deepEqual(picks.map((c) => c.rank), [1, 2], "duas escolhas, do melhor para o pior (repetida e inexistente descartadas)");
    assert.ok(picks.every((c) => c.len >= 10 - 0.01 && c.len <= 30 + 0.01 && c.reason), "durações dentro da faixa, com motivo");
    assert.match(ai.toast, /A IA escolheu 2 cortes/);
    const sent = t.mock.requests.filter((r) => r.method === "POST");
    assert.equal(sent.length, 1, "uma chamada só");
    const body = sent[0].body;
    t.note("requisição:", JSON.stringify({ model: body.model, bytes: sent[0].bytes, beta: sent[0].beta, format: body.output_config?.format?.type, fallbacks: body.fallbacks }));
    assert.equal(body.model, "claude-sonnet-5-5");
    assert.equal(typeof body.messages[0].content, "string", "só texto");
    assert.match(sent[0].beta ?? "", /server-side-fallback-2026-07-01/);
    assert.equal(body.output_config?.format?.type, "json_schema");
    assert.ok(!/base64|"image"|"audio"|"document"/.test(JSON.stringify(body)), "nem vídeo, nem áudio, nem imagem");

    // D. 401: the message and the local clips.
    t.mock.mode = "401";
    const bad = await find(app);
    t.note("401:", bad.toast);
    assert.match(bad.toast, /Chave inválida/);
    assert.match(bad.toast, /Usei a análise local da fala e energia do áudio\./, "a reserva lê a transcrição que a IA pediu (ticket 26)");
    assert.ok(bad.clips.every((c) => c.src === "local"), "só cortes locais (a reserva)");

    // E. Refusal: the message and the local clips.
    t.mock.mode = "refusal";
    const refused = await find(app);
    t.note("recusa:", refused.toast);
    assert.match(refused.toast, /A IA falhou/);
    assert.match(refused.toast, /recus/i);
    assert.ok(refused.clips.every((c) => c.src === "local"), "só cortes locais (a reserva)");
    t.mock.mode = "ok";
    await app.shot(t.file("ia-recusa.png"));
    t.noErrors(app);
  },
};
