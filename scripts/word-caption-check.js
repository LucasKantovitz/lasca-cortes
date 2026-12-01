// "Palavra por palavra" (ticket 12): Windows' voice reads six lines and says when it starts each word
// (the truth). After a real Whisper transcription the word timing is measured against it; at instants
// in the middle of spoken words the preview highlights the word being said; the exported video burns
// exactly what a hand-written .srt with that word highlighted burns, and not the next word; the
// preview's highlight sits where the export's does; a corrected cue is shown corrected, word by word;
// a transcript saved before word timing warns, comes out as "Curtas", and "Gerar legendas" (from the
// Whisper cache) brings word timing back with the corrections kept. Run through scripts/check-app.js
// (flow "palavras").
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const media = require("../src/media");
const { WORD_HIGHLIGHT } = require("../renderer/shared");

const FIX = "Nossa convidada prova que não é assim.";
const norm = (w) => w.toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "");

module.exports = {
  name: "palavras",
  title: "Legenda palavra por palavra",
  fixtures: ["palavras", "whisper"],
  async run(t) {
    const video = t.file("episodio.mp4"), out = t.file("saida");
    fs.copyFileSync(t.fixture("palavras"), video);
    fs.mkdirSync(out, { recursive: true });
    const truth = fs.readFileSync(t.fixture("palavras").replace(/\.mp4$/, ".tsv"), "utf8").trim().split(/\r?\n/)
      .map((l) => { const [ms, w] = l.split("\t"); return { t: Number(ms) / 1000, text: w, w: norm(w) }; });
    truth.forEach((x, i) => { x.next = truth[i + 1]?.t ?? x.t + 0.5; });

    const transcribe = async (app) => {
      await app.evaluate(`document.getElementById("opt-model").value = "base"; document.getElementById("opt-language").value = "pt";
        document.getElementById("transcribe-status").textContent = ""; document.getElementById("btn-transcribe").click()`);
      return app.waitFor(`/Legendas prontas/.test(document.getElementById("transcribe-status").textContent) && !document.getElementById("btn-transcribe").disabled && document.getElementById("transcribe-status").textContent`,
        { timeoutMs: 300_000, what: "a transcrição" });
    };
    // Lower 60% of an exported frame, as small grey pixels (where the caption sits), and the centre of
    // its yellow pixels (0..1 of the frame).
    const grab = async (file, at, vf, name) => {
      const raw = path.join(out, name);
      await media.run(media.FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-ss", at.toFixed(3), "-i", file, "-frames:v", "1", "-vf", vf, "-f", "rawvideo", raw]);
      return fs.readFileSync(raw);
    };
    const band = (file, at) => grab(file, at, "crop=iw:ih*0.6:0:ih*0.4,scale=135:144:flags=area,format=gray", "quadro.gray");
    const yellowAt = (px, w, h, step) => {
      let n = 0, x = 0, y = 0;
      for (let i = 0; i < w * h; i++) {
        const r = px[i * step], g = px[i * step + 1], b = px[i * step + 2];
        if (r > 200 && g > 170 && g < 235 && b < 140 && r - b > 90 && (step === 3 || px[i * step + 3] > 200)) { n++; x += i % w; y += Math.floor(i / w); }
      }
      return n ? { n, x: x / n / w, y: y / n / h } : { n };
    };
    const rgb = (file, at) => grab(file, at, "scale=270:480,format=rgb24", "quadro.rgb");
    const exportYellow = async (file, at) => yellowAt(await rgb(file, at), 270, 480, 3);
    // Which pixels of a frame are yellow, and how much two such sets overlap (0..1).
    const yellowMask = (px) => { const m = new Set(); for (let i = 0; i < px.length / 3; i++) if (px[i * 3] > 200 && px[i * 3 + 1] > 170 && px[i * 3 + 1] < 235 && px[i * 3 + 2] < 140 && px[i * 3] - px[i * 3 + 2] > 90) m.add(i); return m; };
    const overlap = (x, y) => { let both = 0; for (const i of x) if (y.has(i)) both++; return both / Math.max(1, x.size + y.size - both); };
    const diff = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;
    const type = (sel, v) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(v)}; el.dispatchEvent(new Event("input", { bubbles: true })); })()`;

    // 1. Transcribe: every cue carries word timing. How far each word's start is from the truth.
    let app = await t.launch();
    await t.open(app, video);
    t.note("transcrição:", await transcribe(app));
    assert.ok(await app.evaluate(`LascaShared.hasWordTiming(state.transcript.cues)`), "as falas têm o tempo das palavras");
    const words = await app.evaluate(`LascaShared.wordGroups(spokenCues()).flatMap((g) => g.words)`);
    // Whisper's words and the voice's words matched in order (longest common subsequence).
    const W = words.map((x) => ({ ...x, w: norm(x.text) }));
    const L = Array.from({ length: W.length + 1 }, () => new Int32Array(truth.length + 1));
    for (let i = W.length - 1; i >= 0; i--) for (let j = truth.length - 1; j >= 0; j--) L[i][j] = W[i].w === truth[j].w ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    const errs = [];
    for (let i = 0, j = 0; i < W.length && j < truth.length;) {
      if (W[i].w === truth[j].w) { errs.push(Math.abs(W[i].a - truth[j].t)); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) i++; else j++;
    }
    errs.sort((x, y) => x - y);
    const pct = (p) => errs[Math.floor(p * (errs.length - 1))];
    t.note(`início das palavras: ${errs.length} de ${truth.length} comparadas; erro mediano ${(pct(0.5) * 1000).toFixed(0)} ms, 90% até ${(pct(0.9) * 1000).toFixed(0)} ms, máximo ${(pct(1) * 1000).toFixed(0)} ms; ${errs.filter((e) => e < 0.1).length} abaixo de 100 ms`);
    assert.ok(errs.length >= truth.length * 0.85, "quase todas as palavras do Whisper batem com as ditas");
    assert.ok(pct(0.5) < 0.15 && pct(0.9) < 0.3, "o tempo de cada palavra fica perto do real");

    // Fim natural (ticket 30): "Marcar fim" a second after a sentence that ends in a pause lands in that
    // pause; with Alt the end stays where it was marked; the card says how the clip ends.
    const naturals = await app.evaluate(`LascaShared.cueEnds(spokenCues()).filter((e) => e.natural)`);
    assert.ok(naturals.length >= 2, `fins naturais: ${naturals.length}`);
    const target = naturals[1];
    // The middle of a stretch of speech after it, away from where a sentence ends.
    const talking = (await app.evaluate(`spokenCues().flatMap((q) => q.speech).map(([a, b]) => (a + b) / 2)`))
      .find((m) => m > target.t + 1 && naturals.every((e) => m < e.t - 0.05 || m > e.end + 0.3));
    assert.ok(talking, "um momento de fala depois da pausa");
    const ending = async (t, free) => {
      await app.evaluate(`seek(${t})`);
      await app.waitFor(`Math.abs(video.currentTime - ${t}) < 0.05`, { timeoutMs: 5000, what: "o vídeo ir ao ponto" });
      await app.evaluate(`markEdge("end", ${free})`);
      return app.evaluate(`({ end: selectedClip().end, text: document.querySelector(".clip.sel .ending").textContent })`);
    };
    await app.evaluate(`(() => { const c = newClip(0, ${talking + 3}, { manual: true }); state.clips.push(c); select(c.id); renderAll(); })()`);
    const pulled = await ending(target.t + 1, false);
    assert.deepEqual(pulled, { end: target.end, text: "Termina numa pausa" }, `fim puxado para a pausa em ${target.t}`);
    const kept = await ending(talking, true);
    assert.ok(Math.abs(kept.end - talking) < 0.05, `com Alt o fim fica onde foi marcado: ${kept.end} e ${talking}`);
    assert.equal(kept.text, "Termina no meio da fala");
    t.note(`fim natural: marcado em ${(target.t + 1).toFixed(2)} s, ficou em ${pulled.end} s ("${pulled.text}"); com Alt em ${kept.end.toFixed(2)} s ("${kept.text}")`);
    await app.evaluate(`state.clips = []; state.selected = null; renderAll()`);

    // 2. A clip over the whole speech, the style chosen by its button, and the 4th line corrected.
    const cues = await app.evaluate(`state.transcript.cues.map(({ start, end, text }) => ({ start, end, text }))`);
    assert.ok(cues.length >= 5, `falas: ${cues.length}`);
    const fixIdx = cues.findIndex((q) => /convidada/.test(q.text));
    assert.ok(fixIdx >= 0, "a fala da convidada");
    const fixCue = cues[fixIdx];
    const clip = { start: 0, end: Math.min(await app.evaluate(`state.video.duration`), cues[cues.length - 1].end) };
    await app.evaluate(`(() => {
      const c = newClip(${clip.start}, ${clip.end}, { manual: true, framing: "manual" });
      state.clips.push(c); select(c.id); renderAll();
      document.querySelector('#caption-style button[data-style="palavras"]').click();
      document.querySelector(".clip.sel .fix-speech").click();
    })()`);
    await app.waitFor(`document.querySelectorAll(".clip.sel .speech-edit li[data-key]").length`, { timeoutMs: 5000, what: "o painel de correção" });
    await app.evaluate(type(`.clip.sel .speech-edit li:nth-child(${fixIdx + 1}) .cue-text`, FIX));
    const ui = await app.evaluate(`({ style: state.settings.captionStyle, on: document.querySelector("#caption-style .on").dataset.style, warn: document.getElementById("caption-warn").hidden,
      fixed: captionAt(${(fixCue.start + fixCue.end) / 2}), canvas: !document.getElementById("caption-preview").hidden })`);
    t.note("estilo:", JSON.stringify(ui));
    assert.equal(ui.style, "palavras");
    assert.equal(ui.on, "palavras");
    assert.ok(ui.warn, "sem aviso com uma transcrição nova");
    assert.ok(ui.canvas, "a prévia mostra a legenda sobre o quadro");
    assert.ok(ui.fixed && FIX.includes(ui.fixed), `a fala corrigida aparece palavra por palavra: "${ui.fixed}"`);
    const fixWords = await app.evaluate(`LascaShared.wordGroups(spokenCues()).flatMap((g) => g.words).filter((w) => w.a >= ${fixCue.start - 0.5} && w.b <= ${fixCue.end + 0.5}).map((w) => w.text)`);
    assert.deepEqual(fixWords, FIX.split(" "), "todas as palavras corrigidas, em ordem, no tempo da fala");

    // 3. Instants in the middle of spoken words (at least 0.35 s long, outside the corrected line): the
    // preview highlights the word being said.
    const long = truth.filter((x) => x.next - x.t >= 0.35 && (x.t > fixCue.end + 0.3 || x.next < fixCue.start - 0.3) && x.t > clip.start && x.next < clip.end);
    const picks = Array.from({ length: 6 }, (_, k) => long[Math.floor(((k + 0.5) * long.length) / 6)]);
    const instants = [];
    for (const p of picks) {
      // A quarter of a second in (the word's end isn't known: before a pause, `next` is after it).
      const at = p.t + Math.min((p.next - p.t) / 2, 0.25);
      const pre = await app.evaluate(`captionWordsAt(${at})`);
      t.note(`${at.toFixed(2)} s: dita "${p.text}", prévia [${pre?.words.map((w, i) => (i === pre.on ? `*${w}*` : w)).join(" ")}]`);
      assert.ok(pre && norm(pre.words[pre.on]) === p.w, `em ${at.toFixed(2)} s a prévia destaca a palavra dita ("${p.text}")`);
      instants.push({ at, words: pre.words, on: pre.on });
    }
    // And one in the corrected line, highlighted where the preview highlights it.
    const fixAt = (fixCue.start + fixCue.end) / 2, fixPre = await app.evaluate(`captionWordsAt(${fixAt})`);
    instants.push({ at: fixAt, words: fixPre.words, on: fixPre.on, fixed: true });

    // 4. Export, and compare each instant with a hand-written .srt highlighting that word (B) or the
    // next one (C): the same words in the same place, and the yellow pixels of the highlighted word
    // fall on B's, not on C's.
    const exportOne = (captions, name) => app.evaluate(`(async () => {
      const c = selectedClip();
      const [r] = await api.exportClips({ source: state.video.path, clips: [{ id: c.id, start: c.start, end: c.end, title: "", focus: 0.5, framing: "manual" }],
        settings: { aspect: "9:16", quality: "rapida", outputDir: ${JSON.stringify(path.join(out, name))}, captionStyle: "palavras", ...(${captions}) } });
      if (!r.ok) throw new Error(r.error);
      return r.path;
    })()`);
    const refSrt = (shift) => media.cuesToSrt(instants.map((x) => {
      const on = shift ? (x.on + 1) % x.words.length : x.on;
      return { start: x.at - clip.start - 0.06, end: x.at - clip.start + 0.06, text: x.words.map((w, i) => (i === on ? `<font color="${WORD_HIGHLIGHT}">${w}</font>` : w)).join(" ") };
    }));
    fs.writeFileSync(t.file("esperado.srt"), refSrt(false), "utf8");
    fs.writeFileSync(t.file("vizinha.srt"), refSrt(true), "utf8");
    const a = await exportOne(`exportCaptions()`, "palavras");
    const b = await exportOne(`{ srtPath: ${JSON.stringify(t.file("esperado.srt"))} }`, "esperado");
    const c = await exportOne(`{ srtPath: ${JSON.stringify(t.file("vizinha.srt"))} }`, "vizinha");
    for (const x of instants) {
      const at = x.at - clip.start;
      const text = diff(await band(a, at), await band(b, at));
      const ya = yellowMask(await rgb(a, at)), ab = overlap(ya, yellowMask(await rgb(b, at))), ac = overlap(ya, yellowMask(await rgb(c, at)));
      t.note(`${x.at.toFixed(2)} s${x.fixed ? " (corrigida)" : ""}: texto igual ao esperado (diferença ${text.toFixed(2)}); amarelo coincide ${(ab * 100).toFixed(0)}% com "${x.words[x.on]}" em destaque, ${(ac * 100).toFixed(0)}% com "${x.words[(x.on + 1) % x.words.length]}"`);
      assert.ok(text < 1, `em ${x.at.toFixed(2)} s o vídeo queima as palavras esperadas`);
      assert.ok(ya.size > 50 && ab > 0.8, `em ${x.at.toFixed(2)} s o vídeo queima "${x.words[x.on]}" em destaque`);
      assert.ok(ac < 0.2, `em ${x.at.toFixed(2)} s e não a palavra vizinha`);
    }
    for (const [i, x] of [instants[0], instants[instants.length - 1]].entries()) {
      await media.run(media.FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-ss", (x.at - clip.start).toFixed(3), "-i", a, "-frames:v", "1", "-vf", "scale=540:-2", path.join(out, `quadro-${i + 1}.jpg`)]);
    }

    // 5. The preview's highlighted word sits where the export's is.
    for (const x of [instants[1], instants[3]]) {
      const pre = await app.evaluate(`new Promise((r) => {
        video.pause(); const there = Math.abs(video.currentTime - ${x.at}) < 1e-3; video.currentTime = ${x.at};
        (there ? (go) => go() : (go) => video.addEventListener("seeked", go, { once: true }))(() => requestAnimationFrame(() => {
          layoutCrop();
          const cv = document.getElementById("caption-preview");
          r({ w: cv.width, h: cv.height, px: Array.from(cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data) });
        }));
      })`);
      const p = yellowAt(pre.px, pre.w, pre.h, 4), e = await exportYellow(a, x.at - clip.start);
      t.note(`destaque em ${x.at.toFixed(2)} s: prévia (${p.x?.toFixed(3)}, ${p.y?.toFixed(3)}), exportação (${e.x?.toFixed(3)}, ${e.y?.toFixed(3)})`);
      assert.ok(p.n && e.n, "as duas têm a palavra em destaque");
      assert.ok(Math.abs(p.x - e.x) < 0.05 && Math.abs(p.y - e.y) < 0.04, "no mesmo lugar do quadro");
    }
    await app.shot(t.file("previa.png"));
    await t.sleep(1200); // the project is saved 500 ms after the last change
    t.noErrors(app);
    await app.close();

    // 6. A transcript saved before word timing (project without it, no word file in the cache).
    const projDir = path.join(path.dirname(t.settingsFile), "projetos");
    for (const f of fs.readdirSync(projDir).filter((f) => f.endsWith(".json"))) {
      const p = JSON.parse(fs.readFileSync(path.join(projDir, f), "utf8"));
      p.transcript.cues.forEach((q) => delete q.speech);
      fs.writeFileSync(path.join(projDir, f), JSON.stringify(p));
    }
    for (const f of fs.readdirSync(t.file("cache")).filter((f) => f.endsWith(".palavras.json"))) fs.rmSync(path.join(t.file("cache"), f));
    app = await t.launch();
    await t.open(app, video);
    const old = await app.evaluate(`({ style: state.settings.captionStyle, warn: document.getElementById("caption-warn").hidden ? "" : document.getElementById("caption-warn").textContent,
      timing: LascaShared.hasWordTiming(state.transcript.cues), words: captionWordsAt(${instants[0].at}), caption: captionAt(${instants[0].at}),
      sent: exportCaptions().cues.some((q) => q.speech) })`);
    t.note("transcrição antiga:", old.warn);
    await app.shot(t.file("aviso.png"));
    assert.equal(old.style, "palavras", "o estilo é lembrado depois de reiniciar");
    assert.match(old.warn, /só tem o tempo de cada frase.*Gerar legendas/, "aviso para transcrever de novo");
    assert.equal(old.timing, false);
    assert.equal(old.words, undefined, "sem o tempo das palavras, a prévia fica em Curtas");
    assert.ok(old.caption.split(" ").length <= 4 && old.caption.length > 0, `Curtas: "${old.caption}"`);
    assert.equal(old.sent, false);
    const again = await transcribe(app);
    t.note("de novo:", again);
    assert.match(again, /já estavam salvas/, "o Whisper não rodou de novo");
    assert.match(again, /1 correção sua/);
    const back = await app.evaluate(`({ warn: document.getElementById("caption-warn").hidden, timing: LascaShared.hasWordTiming(state.transcript.cues),
      pre: captionWordsAt(${instants[0].at}), fixed: captionAt(${fixAt}) })`);
    assert.ok(back.warn && back.timing, "o aviso some e as palavras têm tempo");
    assert.deepEqual(back.pre, { words: instants[0].words, on: instants[0].on }, "o mesmo destaque de antes");
    assert.ok(FIX.includes(back.fixed), "a correção continua valendo");

    // 7. An .srt file has no word timing: warned, and it comes out as "Curtas".
    const srtWarn = await app.evaluate(`(() => { state.settings.srtFile = state.transcript.srtPath; state.settings.captionSource = "file"; updateCaptionSource();
      return document.getElementById("caption-warn").textContent; })()`);
    assert.match(srtWarn, /arquivo \.srt.*Curtas/);
    t.noErrors(app);
  },
};
