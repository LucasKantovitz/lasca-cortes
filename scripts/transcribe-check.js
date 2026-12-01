// "Transcrever" in the Baixar tab (ticket 18): a file from the computer (the video, and its audio alone)
// becomes a word list with times, in sentences, measured against when Windows' voice started each word;
// clicking a word plays from it to the end of its sentence; "Copiar" puts the time + word text on the
// clipboard and "Salvar" asks where (starting in the file's folder) and writes the .txt, the sentence .srt
// and the word .srt there; the same
// file again comes from the cache; a file dropped on this tab is transcribed (not opened in the editor);
// a file with no audio, one that is not a video and a link that can't be reached show clear Portuguese
// errors. Run through scripts/check-app.js (flow "transcrever").
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const media = require("../src/media");
const whisper = require("../src/whisper");
const { checkYtDlp } = require("../src/downloader");

const norm = (w) => w.toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "");

module.exports = {
  name: "transcrever",
  title: "Transcrever com o tempo de cada palavra",
  fixtures: ["palavras", "whisper"],
  async run(t) {
    const dir = t.file("arquivos");
    fs.mkdirSync(dir, { recursive: true });
    const video = path.join(dir, "entrevista.mp4"), audio = path.join(dir, "entrevista só áudio.m4a");
    const mute = path.join(dir, "sem som.mp4"), bogus = path.join(dir, "não é vídeo.mp4");
    fs.copyFileSync(t.fixture("palavras"), video);
    await media.run(media.FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-i", video, "-vn", "-c:a", "copy", audio]);
    await media.run(media.FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-i", video, "-an", "-t", "3", "-c:v", "copy", mute]);
    fs.writeFileSync(bogus, "isto é só texto\n", "utf8");
    const truth = fs.readFileSync(t.fixture("palavras").replace(/\.mp4$/, ".tsv"), "utf8").trim().split(/\r?\n/)
      .map((l) => { const [ms, w] = l.split("\t"); return { t: Number(ms) / 1000, w: norm(w) }; });

    const app = await t.launch();
    await app.evaluate(`setTab("downloads"); document.getElementById("dl-model").value = "base"; document.getElementById("dl-language").value = "pt"`);
    const add = (file) => app.evaluate(`addLocalFile(${JSON.stringify(file)}); downloads[0].id`);
    const finished = (id, timeoutMs = 300_000) => app.waitFor(`(() => { const d = downloads.find((x) => x.id === ${id}); return d && (d.status === "done" || d.status === "error") && !dlRunning
      && { status: d.status, error: d.error, words: d.sents?.flatMap((s) => s.words), sentences: d.sents?.length, cached: d.transcript?.cached,
           shown: document.querySelector('.dl-item[data-id="${id}"] .status').textContent, title: document.querySelector('.dl-item[data-id="${id}"] .err-detail pre')?.textContent ?? "" }; })()`,
    { timeoutMs, what: `a transcrição do item ${id}` });

    // 1. The video: words with times, in sentences, close to when the voice said them.
    let t0 = Date.now();
    const id = await add(video);
    const first = await finished(id);
    t.note(`primeira vez: ${((Date.now() - t0) / 1000).toFixed(1)} s · ${first.shown}`);
    assert.equal(first.status, "done", first.error);
    assert.equal(first.cached, false);
    assert.equal(first.sentences, 6, "uma frase por linha lida");
    const W = first.words.map((x) => ({ ...x, w: norm(x.text) }));
    // Whisper's words and the voice's words matched in order (longest common subsequence).
    const L = Array.from({ length: W.length + 1 }, () => new Int32Array(truth.length + 1));
    for (let i = W.length - 1; i >= 0; i--) for (let j = truth.length - 1; j >= 0; j--) L[i][j] = W[i].w === truth[j].w ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    const errs = [];
    for (let i = 0, j = 0; i < W.length && j < truth.length;) {
      if (W[i].w === truth[j].w) { errs.push(Math.abs(W[i].a - truth[j].t)); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) i++; else j++;
    }
    errs.sort((x, y) => x - y);
    const pct = (p) => errs[Math.floor(p * (errs.length - 1))];
    t.note(`início das palavras: ${errs.length} de ${truth.length} comparadas; erro mediano ${(pct(0.5) * 1000).toFixed(0)} ms, 90% até ${(pct(0.9) * 1000).toFixed(0)} ms, máximo ${(pct(1) * 1000).toFixed(0)} ms`);
    assert.ok(errs.length >= truth.length * 0.85, "quase todas as palavras batem com as ditas");
    assert.ok(pct(0.5) < 0.15 && pct(0.9) < 0.3, "o tempo de cada palavra fica perto do real");

    // The list on screen: "tempo + palavra", a paragraph per sentence.
    const screen = await app.evaluate(`(() => { const li = document.querySelector('.dl-item[data-id="${id}"]');
      return { sentences: li.querySelectorAll(".sent").length, words: [...li.querySelectorAll(".w")].map((b) => b.textContent),
               buttons: [...li.querySelectorAll(".acts button")].map((b) => b.textContent) }; })()`);
    assert.equal(screen.sentences, 6);
    assert.deepEqual(screen.words, W.map((w) => `${require("../renderer/shared").clock(w.a)}${w.text}`));
    assert.match(screen.words[0], /^0:0\d\.\d\dOlá,$/);
    assert.ok(["Ocultar palavras", "Copiar", "Salvar"].every((b) => screen.buttons.includes(b)) && !screen.buttons.includes("Abrir no editor"), screen.buttons.join(", "));
    await app.shot(t.file("palavras.png"));

    // 2. Clicking the first word of the second sentence plays from it, highlights the word heard, and
    // stops at the end of the sentence.
    const s2 = await app.evaluate(`(() => { const s = downloads.find((x) => x.id === ${id}).sents[1]; return { a: s.a, b: s.b, n: s.words.length }; })()`);
    await app.evaluate(`document.querySelector('.dl-item[data-id="${id}"] .w[data-s="1"][data-w="0"]').click()`);
    const started = await app.waitFor(`!dlAudio.paused && dlAudio.currentTime > ${s2.a + 0.1} && { at: dlAudio.currentTime, on: document.querySelector(".w.on")?.dataset.s }`, { timeoutMs: 10_000, what: "tocar o trecho" });
    assert.ok(started.at < s2.a + 1.5 && started.on === "1", JSON.stringify(started));
    await app.waitFor(`document.querySelector(".w.on")?.dataset.w > 0`, { timeoutMs: 10_000, what: "o destaque andar com o áudio" });
    const stopped = await app.waitFor(`dlAudio.paused && !playing && { at: dlAudio.currentTime }`, { timeoutMs: 20_000, what: "parar no fim da frase" });
    t.note(`clique na palavra: tocou de ${started.at.toFixed(2)} s e parou em ${stopped.at.toFixed(2)} s (frase ${s2.a.toFixed(2)}–${s2.b.toFixed(2)} s)`);
    assert.ok(stopped.at >= s2.b - 0.05 && stopped.at < s2.b + 0.6, "parou no fim da frase");

    // 3. "Copiar": the time + word text on the clipboard (read back through Windows).
    await app.evaluate(`document.getElementById("toast").textContent = ""; document.querySelector('.dl-item[data-id="${id}"] .copy').click()`);
    t.note("copiar:", await app.waitFor(`document.getElementById("toast").textContent`, { timeoutMs: 5000, what: "a confirmação de cópia" }));
    const expected = await app.evaluate(`LascaShared.timedText(downloads.find((x) => x.id === ${id}).sents)`);
    const clip = execFileSync("powershell", ["-NoProfile", "-Command", "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Clipboard -Raw"], { encoding: "utf8" });
    assert.equal(clip.replace(/\r\n/g, "\n").trimEnd(), expected.trimEnd(), "a área de transferência tem o texto com tempo e palavra");

    // 4. "Salvar" asks where, starting in the file's own folder; there, the three files beside the video.
    t.folders.answer(dir);
    await app.evaluate(`document.getElementById("toast").textContent = ""; document.querySelector('.dl-item[data-id="${id}"] .save').click()`);
    t.note("salvar:", await app.waitFor(`/Salvo/.test(document.getElementById("toast").textContent) && document.getElementById("toast").textContent`, { timeoutMs: 5000, what: "a confirmação de salvar" }));
    assert.deepEqual(t.folders.asked().map((q) => q.defaultPath), [dir], "a janela abre na pasta do arquivo");
    const base = path.join(dir, "entrevista");
    assert.equal(fs.readFileSync(`${base}.txt`, "utf8"), expected);
    const bySentence = whisper.parseSrt(fs.readFileSync(`${base}.srt`, "utf8"));
    const byWord = whisper.parseSrt(fs.readFileSync(`${base}.palavras.srt`, "utf8"));
    assert.equal(bySentence.length, 6);
    assert.deepEqual(byWord.map((q) => q.text), W.map((w) => w.text));
    byWord.forEach((q, i) => assert.ok(Math.abs(q.start - W[i].a) < 0.002, `${q.text}: ${q.start} vs ${W[i].a}`));
    t.note(`arquivos: ${bySentence.length} frases no .srt, ${byWord.length} palavras no .palavras.srt`);
    assert.match(await app.evaluate(`document.querySelector('.dl-item[data-id="${id}"] .status').textContent`), /salvo em entrevista\.txt, entrevista\.srt, entrevista\.palavras\.srt/);

    // 5. The same file again: from the cache, without running Whisper.
    t0 = Date.now();
    const again = await finished(await add(video), 60_000);
    const secs = (Date.now() - t0) / 1000;
    t.note(`de novo: ${secs.toFixed(1)} s · ${again.shown}`);
    assert.ok(again.status === "done" && again.cached && /já estava transcrito/.test(again.shown), JSON.stringify(again));
    assert.deepEqual(again.words, first.words);

    // 6. The audio alone (another file, so Whisper runs on it): the same words.
    const fromAudio = await finished(await add(audio));
    assert.equal(fromAudio.status, "done", fromAudio.error);
    t.note(`só o áudio (.m4a): ${fromAudio.words.length} palavras, ${fromAudio.sentences} frases`);
    assert.deepEqual(fromAudio.words.map((w) => w.text), first.words.map((w) => w.text));

    // 7. Errors, in Portuguese.
    const noSound = await finished(await add(mute), 30_000);
    const notVideo = await finished(await add(bogus), 30_000);
    t.note("sem áudio:", noSound.shown, "· não é vídeo:", notVideo.shown);
    assert.ok(noSound.status === "error" && /não tem áudio/.test(noSound.shown));
    assert.ok(notVideo.status === "error" && /formato não é suportado/.test(notVideo.shown));
    if ((await checkYtDlp()).ok) {
      // A link nothing answers (this computer, a closed port): yt-dlp's error, in Portuguese.
      t.folders.answer(dir);
      await app.evaluate(`document.getElementById("dl-transcribe").checked = false; document.getElementById("dl-urls").value = "http://127.0.0.1:9/video"; document.getElementById("dl-start").click()`);
      const link = await finished(await app.evaluate(`downloads[0].id`), 60_000);
      t.note("link fora do ar:", link.shown, "· detalhe:", link.title);
      assert.ok(link.status === "error" && /Não consegui me conectar/.test(link.shown) && link.title.length > 0, JSON.stringify(link));
      assert.ok(await app.evaluate(`!!document.querySelector('.dl-item[data-id="' + downloads[0].id + '"] .retry')`), "Tentar de novo");
    } else t.note("yt-dlp não encontrado: o erro de link não foi conferido");

    // 8. A file dropped on this tab goes to "Transcrever", not to the editor.
    const dropped = await app.evaluate(`(() => { const real = window.addLocalFile; let got = null; window.addLocalFile = (p) => { got = p; };
      const dt = new DataTransfer(); dt.items.add(new File(["x"], "solto.mp4"));
      document.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
      window.addLocalFile = real; return { got, tab: state.tab, video: !!state.video }; })()`);
    assert.ok(dropped.got !== null && dropped.tab === "downloads" && !dropped.video, JSON.stringify(dropped));
    await app.shot(t.file("lista.png"));
    t.noErrors(app);
  },
};
