// FFmpeg without the whisper filter (ticket 20), with the filter list simulated by LASCA_FFMPEG_FILTERS so
// it runs whatever FFmpeg the PC has: the bar says "FFmpeg sem legendas" with the reason and the fix;
// "Gerar legendas", the AI search (which falls back to the local clips) and "Transcrever" explain it in
// Portuguese, without FFmpeg's raw error; with the filter in the list the bar says "FFmpeg pronto".
// Run through scripts/check-app.js (flow "sem-whisper").
const assert = require("node:assert/strict");
const fs = require("node:fs");

const HEAD = "Filters:\r\n  T.. = Timeline support\r\n  ------\r\n .. abench            A->A       Benchmark part of a filtergraph.\r\n";
const WHISPER = " .. whisper           A->A       Transcribe audio using whisper.cpp.\r\n";

module.exports = {
  name: "sem-whisper",
  title: "FFmpeg sem o filtro whisper",
  fixtures: ["sem-rosto"],
  async run(t) {
    const without = t.file("filtros-sem-whisper.txt"), withIt = t.file("filtros-com-whisper.txt");
    fs.writeFileSync(without, HEAD, "utf8");
    fs.writeFileSync(withIt, HEAD + WHISPER, "utf8");
    const plain = (s) => assert.ok(!/No such filter|Error invoking|whisper'/.test(s), `erro cru: ${s}`);

    // 1. The bar: a warning, not "FFmpeg pronto", with the reason and the fix.
    const app = await t.launch({ LASCA_FFMPEG_FILTERS: without });
    const bar = await app.waitFor(`document.getElementById("tools").className !== "tools" && { text: document.getElementById("tools").textContent,
      cls: document.getElementById("tools").className, title: document.getElementById("tools").title, toast: document.getElementById("toast").textContent }`,
    { timeoutMs: 20_000, what: "a checagem do FFmpeg" });
    t.note("barra:", bar.text, "·", bar.cls);
    assert.equal(bar.text, "FFmpeg sem legendas");
    assert.equal(bar.cls, "tools warn");
    assert.match(bar.title, /não tem o filtro whisper[\s\S]*winget install Gyan\.FFmpeg[\s\S]*primeiro no PATH/);
    assert.match(bar.toast, /não tem o filtro whisper/);

    // 2. "Gerar legendas": the same explanation.
    await t.open(app, t.fixture("sem-rosto"));
    await app.evaluate(`document.getElementById("toast").textContent = ""; document.getElementById("btn-transcribe").click()`);
    const captions = await app.waitFor(`!document.getElementById("btn-transcribe").disabled && document.getElementById("toast").textContent`, { timeoutMs: 20_000, what: "Gerar legendas falhar" });
    t.note("legendas:", captions.slice(0, 90) + "…");
    assert.match(captions, /^A transcrição falhou: O FFmpeg deste computador não tem o filtro whisper/);
    plain(captions);

    // 3. The AI search: explains it, falls back to the local clips, sends nothing.
    await app.evaluate(`api.saveApiKey("sk-ant-api03-chave-de-teste-falsa-0000-abcd").then(refreshAi)`);
    await app.evaluate(`document.getElementById("toast").textContent = ""; document.getElementById("opt-min").value = "5"; document.getElementById("opt-max").value = "10"; document.getElementById("btn-analyze").click()`);
    await app.waitFor(`!state.busy.analyzing`, { timeoutMs: 120_000, what: "a busca terminar" });
    const search = await app.evaluate(`({ toast: document.getElementById("toast").textContent, sources: state.clips.map((c) => c.source) })`);
    t.note("busca:", search.toast.slice(0, 90) + "…", `· ${search.sources.length} cortes`);
    assert.match(search.toast, /não tem o filtro whisper[\s\S]*Usei a análise local/);
    plain(search.toast);
    assert.ok(search.sources.length && search.sources.every((s) => s === "local"), "cortes da análise local");
    assert.equal(t.mock.requests.filter((r) => r.method === "POST").length, 0, "nada foi enviado à IA");

    // 4. "Transcrever" in the Baixar tab: the item's error says it too.
    await app.evaluate(`setTab("downloads"); addLocalFile(${JSON.stringify(t.fixture("sem-rosto"))})`);
    const item = await app.waitFor(`(() => { const d = downloads[0]; return d && d.status === "error" && !dlRunning && d.error; })()`, { timeoutMs: 20_000, what: "Transcrever falhar" });
    t.note("transcrever:", item.slice(0, 90) + "…");
    assert.match(item, /não tem o filtro whisper/);
    plain(item);
    t.noErrors(app);
    await app.close();

    // 5. With the filter, nothing changes.
    const ok = await t.launch({ LASCA_FFMPEG_FILTERS: withIt });
    const ready = await ok.waitFor(`document.getElementById("tools").className !== "tools" && document.getElementById("tools").textContent`, { timeoutMs: 20_000, what: "a checagem do FFmpeg" });
    assert.equal(ready, "FFmpeg pronto");
    t.noErrors(ok);
  },
};
