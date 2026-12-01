// Fixing the automatic captions (ticket 06): the user corrects one cue and erases another in the clip
// card; the card, the preview caption and the burned-in captions ("Curtas" and "Frases") follow the
// fix; the fixes come back after a restart and after "Gerar legendas" reads the Whisper cache again;
// another language does not use them, and going back brings them back; "Desfazer" restores Whisper's
// text. Run through scripts/check-app.js (flow "legenda").
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const media = require("../src/media");

const FIX = "Lasca exporta cortes verticais";

module.exports = {
  name: "legenda",
  title: "Corrigir a legenda",
  fixtures: ["fala-ia", "whisper"],
  async run(t) {
    const video = t.file("episodio.mp4"), out = t.file("saida");
    fs.copyFileSync(t.fixture("fala-ia"), video);
    fs.mkdirSync(out, { recursive: true });

    // Lower 60% of one exported frame, as small grey pixels: where both caption styles sit.
    const frame = async (file, at) => {
      const raw = path.join(out, "quadro.gray");
      await media.run(media.FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-ss", at.toFixed(3), "-i", file, "-frames:v", "1",
        "-vf", "crop=iw:ih*0.6:0:ih*0.4,scale=135:144:flags=area,format=gray", "-f", "rawvideo", raw]);
      return fs.readFileSync(raw);
    };
    const diff = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;
    const transcribe = async (app, language) => {
      await app.evaluate(`document.getElementById("opt-model").value = "base"; document.getElementById("opt-language").value = ${JSON.stringify(language)};
        document.getElementById("transcribe-status").textContent = ""; document.getElementById("btn-transcribe").click()`);
      return app.waitFor(`/Legendas prontas/.test(document.getElementById("transcribe-status").textContent) && !document.getElementById("btn-transcribe").disabled && document.getElementById("transcribe-status").textContent`,
        { timeoutMs: 300_000, what: `a transcrição (${language})` });
    };
    const type = (sel, v) => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(v)}; el.dispatchEvent(new Event("input", { bubbles: true })); })()`;

    // 1. Transcribe with Whisper, make a clip over the first three cues and fix them in the card.
    let app = await t.launch();
    await t.open(app, video);
    t.note("transcrição:", await transcribe(app, "pt"));
    const cues = await app.evaluate(`state.transcript.cues.slice(0, 3)`);
    assert.equal(cues.length, 3, "pelo menos 3 falas");
    t.note("falas do Whisper:", cues.map((q) => `[${q.start}-${q.end}] ${q.text}`).join(" | "));
    const clip = { start: Math.max(0, cues[0].start - 0.4), end: Math.max(cues[2].end + 0.3, cues[0].start + 4) };
    await app.evaluate(`(() => {
      const c = newClip(${clip.start}, ${clip.end}, { manual: true, framing: "manual" });
      state.clips.push(c); select(c.id); renderAll();
      document.querySelector(".clip.sel .fix-speech").click();
    })()`);
    const rows = await app.waitFor(`document.querySelectorAll(".clip.sel .speech-edit li[data-key]").length`, { timeoutMs: 5000, what: "o painel de correção" });
    assert.ok(rows >= 3, `uma linha por fala do corte (${rows})`);
    await app.evaluate(type(".clip.sel .speech-edit li:nth-child(1) .cue-text", FIX));
    await app.evaluate(type(".clip.sel .speech-edit li:nth-child(2) .cue-text", "   "));
    const ui = await app.evaluate(`({
      speech: document.querySelector(".clip.sel .speech").textContent,
      fixed: [...document.querySelectorAll(".clip.sel .speech-edit li")].map((li) => li.classList.contains("fixed")),
      undo: [...document.querySelectorAll(".clip.sel .speech-edit .cue-undo")].map((b) => !b.hidden),
      status: document.getElementById("transcribe-status").textContent,
      sent: exportCaptions().cues.slice(0, 2).map((q) => q.text),
      timesKept: JSON.stringify(state.transcript.cues.slice(0, 3)) === ${JSON.stringify(JSON.stringify(cues))},
    })`);
    t.note("card:", ui.speech);
    assert.ok(ui.speech.startsWith(FIX), "o card mostra a fala corrigida");
    assert.ok(!ui.speech.includes(cues[1].text), "a fala apagada some do card");
    assert.deepEqual(ui.fixed.slice(0, 3), [true, true, false], "as linhas corrigidas ficam marcadas");
    assert.deepEqual(ui.undo.slice(0, 3), [true, true, false], "Desfazer só nas corrigidas");
    assert.match(ui.status, /2 correções suas/);
    assert.deepEqual(ui.sent, [FIX, cues[2].text], "a exportação recebe a fala corrigida e não recebe a apagada");
    assert.ok(ui.timesKept, "a transcrição original e os tempos não mudam");
    // The preview caption ("Duas pessoas" draws captionAt) in both styles.
    const preview = await app.evaluate(`(() => {
      const at = (style, time) => { state.settings.captionStyle = style; return captionAt(time); };
      const r = { curtas: at("curtas", ${cues[0].start + 0.05}), frases: at("frases", ${cues[0].start + 0.05}), apagada: at("frases", ${(cues[1].start + cues[1].end) / 2}) };
      state.settings.captionStyle = "curtas";
      return r;
    })()`);
    t.note("prévia:", JSON.stringify(preview));
    assert.equal(preview.curtas, FIX.split(" ").slice(0, 4).join(" "), "prévia em Curtas");
    assert.equal(preview.frases, FIX, "prévia em Frases");
    assert.equal(preview.apagada, "", "nenhuma legenda na fala apagada");
    await app.shot(t.file("painel.png"));

    // 2. Export: the corrected export (A) burns exactly what a .srt with the fixed text burns (B), and
    // differs from Whisper's own text (C), in both styles.
    const fixedSrt = t.file("esperado.srt");
    fs.writeFileSync(fixedSrt, media.cuesToSrt([{ ...cues[0], text: FIX }, cues[2]]), "utf8");
    const exportOne = (style, captions, name) => app.evaluate(`(async () => {
      const c = selectedClip();
      const dir = ${JSON.stringify(path.join(out, name))};
      const [r] = await api.exportClips({ source: state.video.path, clips: [{ id: c.id, start: c.start, end: c.end, title: "", focus: 0.5, framing: "manual" }],
        settings: { aspect: "9:16", quality: "rapida", outputDir: dir, captionStyle: ${JSON.stringify(style)}, ...(${captions}) } });
      if (!r.ok) throw new Error(r.error);
      return r.path;
    })()`);
    const at0 = cues[0].start - clip.start + 0.05, at1 = (cues[1].start + cues[1].end) / 2 - clip.start;
    for (const style of ["curtas", "frases"]) {
      const a = await exportOne(style, `exportCaptions()`, `${style}-corrigida`);
      const b = await exportOne(style, `{ srtPath: ${JSON.stringify(fixedSrt)} }`, `${style}-esperada`);
      const c = await exportOne(style, `{ srtPath: state.transcript.srtPath }`, `${style}-whisper`);
      const d = {
        fixAB: diff(await frame(a, at0), await frame(b, at0)), fixAC: diff(await frame(a, at0), await frame(c, at0)),
        goneAB: diff(await frame(a, at1), await frame(b, at1)), goneAC: diff(await frame(a, at1), await frame(c, at1)),
      };
      t.note(`${style}:`, Object.entries(d).map(([k, v]) => `${k} ${v.toFixed(2)}`).join(", "));
      assert.ok(d.fixAB < 0.3, `${style}: a fala corrigida queimada é igual à do .srt esperado`);
      assert.ok(d.fixAC > 1, `${style}: e diferente do texto do Whisper`);
      assert.ok(d.goneAB < 0.3 && d.goneAC > 1, `${style}: a fala apagada não aparece no vídeo`);
      await media.run(media.FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-ss", at0.toFixed(3), "-i", a, "-frames:v", "1", "-vf", "scale=540:-2", path.join(out, `${style}-corrigida.jpg`)]);
    }
    await t.sleep(1200); // the project is saved 500 ms after the last change
    t.noErrors(app);
    await app.close();

    // 3. Restart: the fixes come back with the project, in the card and in the editor.
    app = await t.launch();
    await t.open(app, video);
    const reopen = () => app.evaluate(`(() => {
      const c = state.clips.find((x) => x.manual);
      select(c.id);
      if (!document.querySelector(".clip.sel .speech-edit")) document.querySelector(".clip.sel .fix-speech").click();
      return {
        speech: document.querySelector(".clip.sel .speech").textContent,
        rows: [...document.querySelectorAll(".clip.sel .speech-edit .cue-text")].slice(0, 2).map((x) => x.value),
        sent: exportCaptions().cues.slice(0, 2).map((q) => q.text),
        status: document.getElementById("transcribe-status").textContent,
      };
    })()`);
    let r = await reopen();
    t.note("reaberto:", r.status);
    assert.ok(r.speech.startsWith(FIX) && !r.speech.includes(cues[1].text), "o card volta corrigido");
    assert.deepEqual(r.rows, [FIX, ""], "o painel volta com a correção e a fala apagada");
    assert.deepEqual(r.sent, [FIX, cues[2].text]);
    assert.match(r.status, /2 correções suas/);

    // 4. "Gerar legendas" again: the transcript comes from the Whisper cache and the fixes stay.
    const again = await transcribe(app, "pt");
    t.note("de novo:", again);
    assert.match(again, /já estavam salvas/, "veio do cache");
    assert.match(again, /2 correções suas/);
    r = await reopen();
    assert.deepEqual(r.sent, [FIX, cues[2].text], "as correções continuam depois de gerar de novo");

    // 5. Another language is another transcription: the fixes are not applied to it, and come back
    // when the first one is generated again.
    const en = await transcribe(app, "en");
    const enState = await app.evaluate(`({ fixes: Object.keys(currentCorrections()).length, kept: Object.keys(state.corrections) })`);
    t.note("inglês:", en);
    assert.equal(enState.fixes, 0, "outra transcrição começa sem correções");
    assert.match(en, /2 correções da transcrição anterior .*continuam guardadas/);
    assert.deepEqual(enState.kept, ["base|pt"], "as correções do português ficam guardadas");
    await transcribe(app, "pt");
    r = await reopen();
    assert.deepEqual(r.sent, [FIX, cues[2].text], "voltar ao português traz as correções");

    // 6. "Desfazer" puts Whisper's text back.
    await app.evaluate(`document.querySelector(".clip.sel .speech-edit li:nth-child(2) .cue-undo").click()`);
    r = await reopen();
    assert.equal(r.rows[1], cues[1].text, "Desfazer devolve o texto do Whisper");
    assert.deepEqual(r.sent, [FIX, cues[1].text]);
    t.noErrors(app);
  },
};
