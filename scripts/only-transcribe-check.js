// "Só transcrever" and the folder asked on every "Baixar" (ticket 22), with no internet: yt-dlp downloads
// from a server on this computer that serves the "palavras" video. "Só transcrever" shows the words with
// their times and leaves neither the video nor the sound anywhere; the same link again comes from the
// cache without asking the server; "Baixar" asks for the folder once for several links, starting in the
// last one used, and cancelling downloads nothing; every "Salvar" asks where. The folder window is
// answered through LASCA_FOLDER_DIALOG (t.folders). Run through scripts/check-app.js (flow "so-transcrever").
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const whisper = require("../src/whisper");
const { checkYtDlp } = require("../src/downloader");

function serve(video) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    if (!/^\/(episodio|ep1|ep2)\.mp4$/.test(req.url)) { res.writeHead(404); return res.end(); }
    const size = fs.statSync(video).size;
    res.writeHead(200, { "content-type": "video/mp4", "content-length": size, "accept-ranges": "none" });
    return req.method === "HEAD" ? res.end() : fs.createReadStream(video).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ hits, server, base: `http://127.0.0.1:${server.address().port}` })));
}

// Every file under a folder, with its path relative to it.
function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)).map((f) => path.join(e.name, f)).concat(e.name + path.sep) : [e.name]));
}
const MEDIA = /\.(mp4|m4a|webm|mkv|mp3|opus|wav|aac|part|ytdl)$/i;

module.exports = {
  name: "so-transcrever",
  title: "Só transcrever um link e escolher a pasta",
  fixtures: ["palavras", "whisper"],
  async run(t) {
    if (!(await checkYtDlp()).ok) return t.note("yt-dlp não encontrado: Só transcrever e a pasta do Baixar não foram conferidos");
    const cache = t.file("cache");
    const lascaFolder = path.join(path.parse(__dirname).root, "Lasca", "Baixados");
    const lascaBefore = walk(lascaFolder);
    const { hits, server, base } = await serve(t.fixture("palavras"));
    const fetched = (p) => hits.filter((h) => h === p).length;
    try {
      const app = await t.launch();
      await app.evaluate(`setTab("downloads"); document.getElementById("dl-model").value = "base"; document.getElementById("dl-language").value = "pt"`);
      const item = (url) => `downloads.find((d) => d.url === ${JSON.stringify(url)})`;
      const finished = (url, timeoutMs = 300_000) => app.waitFor(`(() => { const d = ${item(url)}; return d && (d.status === "done" || d.status === "error") && !dlRunning
        && { status: d.status, error: d.error, only: !!d.only, file: d.file ?? null, cached: d.transcript?.cached, saved: d.transcript?.saved ?? null,
             words: d.sents?.flatMap((s) => s.words), sentences: d.sents?.length, shown: document.querySelector('.dl-item[data-id="' + d.id + '"] .status').textContent,
             buttons: [...document.querySelectorAll('.dl-item[data-id="' + d.id + '"] .acts button')].map((b) => b.textContent) }; })()`,
      { timeoutMs, what: `terminar ${url}` });
      const leftovers = () => walk(cache).filter((f) => MEDIA.test(f) || /so-transcrever-/.test(f));
      const episode = `${base}/episodio.mp4`;
      const askedTimes = async (n) => {
        for (let i = 0; i < 50 && t.folders.asked().length < n; i++) await t.sleep(100);
        assert.equal(t.folders.asked().length, n, "perguntas da janela de pasta");
      };

      // 1. "Só transcrever": the word list, no folder asked, and no video or sound left anywhere.
      let t0 = Date.now();
      await app.evaluate(`document.getElementById("dl-urls").value = ${JSON.stringify(episode)}; document.getElementById("dl-only").click()`);
      const first = await finished(episode);
      t.note(`só transcrever: ${((Date.now() - t0) / 1000).toFixed(1)} s · ${first.shown}`);
      assert.equal(first.status, "done", first.error);
      assert.ok(first.only && first.file === null && first.cached === false);
      assert.match(first.shown, /^Só transcrição: \d+ palavras em 6 frases$/);
      assert.ok(first.words.length > 40, `${first.words.length} palavras`);
      assert.ok(["Ocultar palavras", "Copiar", "Salvar"].every((b) => first.buttons.includes(b)), first.buttons.join(", "));
      assert.ok(!first.buttons.includes("Abrir no editor") && !first.buttons.includes("Mostrar na pasta"), first.buttons.join(", "));
      const shownWords = await app.evaluate(`[...document.querySelectorAll('.dl-item[data-id="' + ${item(episode)}.id + '"] .w')].map((b) => b.textContent)`);
      assert.deepEqual(shownWords, first.words.map((w) => `${require("../renderer/shared").clock(w.a)}${w.text}`), "tempo + palavra na tela");
      assert.equal(await app.evaluate(`document.getElementById("dl-urls").value`), "", "a caixa fica vazia");
      assert.deepEqual(t.folders.asked(), [], "Só transcrever não pergunta pasta");
      assert.deepEqual(leftovers(), [], "nem vídeo nem som no cache");
      assert.deepEqual(walk(lascaFolder), lascaBefore, "nada novo na pasta Lasca");
      t.note(`cache depois: ${walk(cache).join(", ")}`);
      assert.deepEqual(walk(cache).filter((f) => !/^[0-9a-f]{16}\.link\.json$/.test(f)), [], "no cache, só a transcrição do link");
      await app.shot(t.file("so-transcricao.png"));

      // 2. The same link again: from the cache, without asking the server.
      const asked = fetched("/episodio.mp4");
      t0 = Date.now();
      await app.evaluate(`document.getElementById("dl-urls").value = ${JSON.stringify(episode)}; document.getElementById("dl-only").click()`);
      await app.waitFor(`downloads.filter((d) => d.url === ${JSON.stringify(episode)}).length === 2`, { timeoutMs: 5_000, what: "o segundo item" });
      const again = await app.waitFor(`(() => { const d = downloads[0]; return d.status === "done" && !dlRunning && { cached: d.transcript.cached, words: d.sents.flatMap((s) => s.words),
        shown: document.querySelector('.dl-item[data-id="' + d.id + '"] .status').textContent }; })()`, { timeoutMs: 30_000, what: "de novo, do cache" });
      t.note(`de novo: ${((Date.now() - t0) / 1000).toFixed(1)} s · ${again.shown}`);
      assert.ok(again.cached && /já estava transcrito, sem baixar de novo/.test(again.shown), again.shown);
      assert.equal(fetched("/episodio.mp4"), asked, "o servidor não foi chamado de novo");
      assert.deepEqual(again.words, first.words);

      // 3. "Salvar" asks where, starting in the last folder used (the Lasca folder so far); cancelling
      // saves nothing; the files take the video's title.
      const lascaStart = ((p) => { while (!fs.existsSync(p) && path.dirname(p) !== p) p = path.dirname(p); return p; })(lascaFolder);
      const saveFirst = `document.querySelector('.dl-item[data-id="' + ${item(episode)}.id + '"] .save').click()`;
      t.folders.answer(null);
      await app.evaluate(saveFirst);
      await askedTimes(1);
      await t.sleep(500);
      assert.equal(await app.evaluate(`${item(episode)}.transcript.saved`), null, "cancelar não salva");
      const saves = t.file("transcricoes");
      fs.mkdirSync(saves, { recursive: true });
      t.folders.answer(saves);
      await app.evaluate(`document.getElementById("toast").textContent = ""; ${saveFirst}`);
      t.note("salvar:", await app.waitFor(`/Salvo em/.test(document.getElementById("toast").textContent) && document.getElementById("toast").textContent`, { timeoutMs: 5000, what: "salvar" }));
      assert.deepEqual(t.folders.asked().map((q) => q.defaultPath), [lascaStart, lascaStart], "começa na pasta Lasca");
      assert.equal(fs.readFileSync(path.join(saves, "episodio.txt"), "utf8"), await app.evaluate(`LascaShared.timedText(${item(episode)}.sents)`));
      assert.deepEqual(whisper.parseSrt(fs.readFileSync(path.join(saves, "episodio.palavras.srt"), "utf8")).map((q) => q.text), first.words.map((w) => w.text));
      assert.equal(whisper.parseSrt(fs.readFileSync(path.join(saves, "episodio.srt"), "utf8")).length, 6);
      const afterSave = await finished(episode);
      assert.ok(afterSave.buttons.includes("Mostrar na pasta") && /salvo em episodio\.txt/.test(afterSave.shown), afterSave.shown);

      // 4. "Baixar" with two links, cancelled: nothing is downloaded and the links stay in the box.
      const links = `${base}/ep1.mp4\n${base}/ep2.mp4`;
      const count = await app.evaluate(`downloads.length`);
      t.folders.answer(null);
      await app.evaluate(`document.getElementById("dl-transcribe").checked = true; document.getElementById("dl-quality").value = "720";
        document.getElementById("dl-urls").value = ${JSON.stringify(links)}; document.getElementById("dl-start").click()`);
      await askedTimes(3);
      await t.sleep(1000);
      assert.equal(t.folders.asked().length, 3, "uma pergunta");
      assert.equal(await app.evaluate(`downloads.length`), count, "cancelar não baixa nada");
      assert.equal(await app.evaluate(`document.getElementById("dl-urls").value`), links, "os links ficam na caixa");
      assert.equal(fetched("/ep1.mp4") + fetched("/ep2.mp4"), 0);

      // 5. Chosen: one question for both, starting in the Lasca folder (saving a transcript doesn't move
      // where downloads start); both videos land there,
      // each with its transcript beside it ("Transcrever depois de baixar"), and the folder is remembered.
      const out = t.file("baixados");
      fs.mkdirSync(out, { recursive: true });
      t.folders.answer(out);
      await app.evaluate(`document.getElementById("dl-start").click()`);
      const r1 = await finished(`${base}/ep1.mp4`);
      const r2 = await finished(`${base}/ep2.mp4`);
      const questions = t.folders.asked();
      t.note(`baixar: ${r1.shown} | ${r2.shown}`);
      assert.equal(questions.length, 4, "uma pergunta para os dois links");
      assert.equal(questions[3].defaultPath, lascaStart, "salvar uma transcrição não muda onde o Baixar começa");
      for (const r of [r1, r2]) {
        assert.equal(r.status, "done", r.error);
        assert.equal(path.dirname(r.file), out);
        for (const f of Object.values(r.saved)) assert.ok(fs.existsSync(f) && path.dirname(f) === out, f);
      }
      assert.ok(r1.buttons.includes("Abrir no editor"), r1.buttons.join(", "));
      await t.sleep(800); // the preferences are saved 250 ms after the last change
      const remembered = JSON.parse(fs.readFileSync(t.settingsFile, "utf8"));
      assert.equal(remembered.dlFolder, out, "a última pasta do Baixar fica nas preferências");
      assert.equal(remembered.txFolder, saves, "a última pasta de transcrições também, à parte");

      // 6. "Salvar" on a downloaded video starts in the last transcripts folder, with the video's name.
      const other = t.file("outra pasta");
      fs.mkdirSync(other, { recursive: true });
      t.folders.answer(other);
      await app.evaluate(`document.querySelector('.dl-item[data-id="' + ${item(`${base}/ep1.mp4`)}.id + '"] .save').click()`);
      await app.waitFor(`${item(`${base}/ep1.mp4`)}.transcript.saved.txt.startsWith(${JSON.stringify(other)})`, { timeoutMs: 5000, what: "salvar o vídeo baixado" });
      assert.equal(t.folders.asked()[4].defaultPath, saves);
      const name = path.basename(r1.file).replace(/\.[^.]+$/, "");
      assert.ok(["txt", "srt", "palavras.srt"].every((x) => fs.existsSync(path.join(other, `${name}.${x}`))), fs.readdirSync(other).join(", "));

      // 7. A broken link: the Portuguese message of ticket 10, and nothing left behind.
      const gone = `${base}/sumiu`;
      await app.evaluate(`document.getElementById("dl-urls").value = ${JSON.stringify(gone)}; document.getElementById("dl-only").click()`);
      const broken = await finished(gone, 60_000);
      t.note("link quebrado:", broken.shown);
      assert.ok(broken.status === "error" && /^Não encontrei essa página/.test(broken.shown) && broken.buttons.includes("Tentar de novo"), JSON.stringify(broken));
      assert.deepEqual(leftovers(), [], "nada ficou no cache");
      assert.deepEqual(walk(lascaFolder), lascaBefore, "nada novo na pasta Lasca");
      await app.shot(t.file("lista.png"));
      t.noErrors(app);
    } finally {
      server.close();
    }
  },
};
