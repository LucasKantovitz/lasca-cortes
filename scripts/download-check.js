// The "Baixar" tab (needs internet and a third-party site, so it only runs when asked):
// downloads one link with transcription, opens it in the editor, then "Só transcrever" the same link.
//   npm run check:app -- --download <url>
const assert = require("node:assert/strict");
const fs = require("node:fs");

module.exports = {
  name: "download",
  title: "Download com transcrição (rede)",
  fixtures: ["whisper"],
  async run(t) {
    const out = t.file("baixados");
    fs.mkdirSync(out, { recursive: true });
    const app = await t.launch();
    t.folders.answer(out);
    await app.evaluate(`setTab("downloads");
      document.getElementById("dl-transcribe").checked = true; document.getElementById("dl-model").value = "base"; document.getElementById("dl-language").value = "auto";
      document.getElementById("dl-urls").value = ${JSON.stringify(t.downloadUrl)}; document.getElementById("dl-start").click()`);
    await t.sleep(2000);
    await app.waitFor(`!dlRunning`, { timeoutMs: 600_000, what: "o download terminar" });
    const items = await app.evaluate(`downloads.map(d => ({ status: d.status, title: d.meta?.title, file: d.file, error: d.error, cues: d.transcript?.cues?.length ?? d.transcript?.cues }))`);
    t.note("download:", JSON.stringify(items));
    assert.ok(items[0]?.file && fs.existsSync(items[0].file), "o vídeo foi baixado");
    await app.shot(t.file("dl-pronto.png"));
    await app.evaluate(`document.querySelector(".dl-item .edit")?.click()`);
    const editor = await app.waitFor(`state.tab === "editor" && state.video && { video: state.video.name, cues: state.transcript?.cues.length ?? 0 }`, { timeoutMs: 30_000, what: "abrir no editor" });
    t.note("editor:", JSON.stringify(editor));
    assert.ok(editor.cues > 0, "abre no editor com a transcrição");

    // "Só transcrever" the same link: the words, and no video or sound left in the cache.
    await app.evaluate(`setTab("downloads"); document.getElementById("dl-urls").value = ${JSON.stringify(t.downloadUrl)}; document.getElementById("dl-only").click()`);
    const only = await app.waitFor(`(() => { const d = downloads[0]; return d.only && !dlRunning && (d.status === "done" || d.status === "error")
      && { status: d.status, error: d.error, words: d.sents?.reduce((n, s) => n + s.words.length, 0) }; })()`, { timeoutMs: 600_000, what: "só transcrever" });
    t.note("só transcrever:", JSON.stringify(only));
    assert.equal(only.status, "done", only.error);
    const cacheFiles = fs.readdirSync(t.file("cache"), { recursive: true });
    assert.ok(!cacheFiles.some((f) => /\.(mp4|m4a|webm|mkv|mp3|opus|wav|part|ytdl)$|so-transcrever-/i.test(f)), cacheFiles.join(", "));
    t.noErrors(app);
  },
};
