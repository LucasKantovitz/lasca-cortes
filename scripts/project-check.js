// The work on a video survives a restart (ticket 07): clips with every field (including one no code
// knows about), the energy/scene analysis, the transcript and the caption choice come back, from the
// editor and from the Baixar tab; a closed window keeps a change made just before; a modified video,
// another video or a corrupt project start clean; a project saved with a BOM is read; the .srt of
// the transcript is written again if the cache was cleared. Run through scripts/check-app.js (flow "projeto").
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// What a restored editor must show again: the saved fields of each clip, the analysis, the transcript.
const READ = `({
  clips: state.clips.map(LascaProject.savedClip),
  selected: state.selected, analysis: state.analysis, cues: state.transcript?.cues ?? null, srtPath: state.transcript?.srtPath ?? null,
  captionSource: state.settings.captionSource, toast: document.getElementById("toast").hidden ? "" : document.getElementById("toast").textContent,
})`;

module.exports = {
  name: "projeto",
  title: "Salvar e reabrir o projeto",
  fixtures: ["fala"],
  async run(t) {
    // Copies, so the test can change one without touching the shared fixture.
    const video = t.file("episodio.mp4"), other = t.file("outro.mp4");
    fs.copyFileSync(t.fixture("fala"), video);
    fs.copyFileSync(t.fixture("fala"), other);
    const projectsDir = path.join(path.dirname(t.settingsFile), "projetos");
    const projects = () => (fs.existsSync(projectsDir) ? fs.readdirSync(projectsDir) : []);
    const srt = t.file("transcricao.srt");
    fs.writeFileSync(srt, "1\n00:00:01,000 --> 00:00:04,000\nPrimeira fala\n\n2\n00:00:05,000 --> 00:00:09,000\nSegunda fala\n", "utf8");
    const reopen = async (file = video) => {
      const app = await t.launch();
      await t.open(app, file);
      return { app, s: await app.evaluate(READ) };
    };

    // 1. Work on the video like a user: local search, then edit the clips through the cards.
    let app = await t.launch();
    await t.open(app, video);
    await app.evaluate(`document.getElementById("opt-min").value = "10"; document.getElementById("opt-max").value = "30"; document.getElementById("btn-analyze").click()`);
    await app.waitFor(`!state.busy.analyzing`, { timeoutMs: 180_000, what: "a busca local terminar" });
    assert.ok(await app.evaluate(`state.clips.length >= 1 && state.analysis?.loudness.length > 0`), "a busca encontrou cortes e desenhou a energia");
    await app.evaluate(`(async () => {
      const type = (sel, v) => { const el = document.querySelector(sel); el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); };
      // A transcript, as if Whisper had run (the editor flow checks Whisper itself).
      state.transcript = { srtPath: ${JSON.stringify(srt)}, cues: await api.srtCues(${JSON.stringify(srt)}) };
      state.settings.captionSource = "auto"; updateCaptionSource(); renderClips();
      addManualClip();
      const first = state.clips[0];
      select(first.id);
      type(".clip.sel .title", "Título salvo");
      type(".clip.sel .description", "Descrição salva");
      type(".clip.sel .hashtags", "#um #dois");
      document.querySelector('.clip.sel .framing button[data-mode="duas"]').click();
      document.querySelector(".clip.sel .swap").click();
      // A field a future ticket might add: saved without the saving code knowing about it.
      first.campoFuturo = { origem: "teste", lista: [1, 2, 3] };
      const last = state.clips[state.clips.length - 1];
      select(last.id);
      document.querySelector('.clip.sel .framing button[data-mode="manual"]').click();
      type(".clip.sel .focus", "0.2");
      const box = document.querySelector(".clip.sel .enable"); box.checked = false; box.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await t.sleep(1200); // the save waits 500 ms after the last change
    const before = await app.evaluate(READ);
    t.noErrors(app);
    await app.close();
    t.note("antes:", `${before.clips.length} cortes,`, `energia ${before.analysis.loudness.length} pontos,`, `${before.analysis.cuts.length} trocas de cena,`, `${before.cues.length} falas`);
    assert.equal(projects().filter((f) => f.endsWith(".json")).length, 1, "um projeto na pasta de dados do app");
    const saved = JSON.parse(fs.readFileSync(path.join(projectsDir, projects().find((f) => f.endsWith(".json"))), "utf8"));
    assert.deepEqual(saved.clips[0].campoFuturo, { origem: "teste", lista: [1, 2, 3] }, "o campo novo foi gravado");
    for (const k of ["thumb", "status", "track", "trackKey", "faces"]) assert.ok(!(k in saved.clips[0]), `${k} não é gravado`);

    // 2. Restart and open the same video: everything is back, without searching again.
    let r = await reopen();
    assert.deepEqual(r.s.clips, before.clips, "cortes com todos os campos (título, textos, enquadramento, Inverter, foco, marcado, campo novo)");
    assert.equal(r.s.selected, before.selected, "o corte selecionado");
    assert.deepEqual(r.s.analysis, before.analysis, "energia do áudio e trocas de cena sem analisar de novo");
    assert.deepEqual(r.s.cues, before.cues, "a transcrição");
    assert.equal(r.s.captionSource, "auto", "a legenda automática continua escolhida");
    assert.match(r.s.toast, /Projeto reaberto/);
    const ui = await r.app.evaluate(`({ titles: [...document.querySelectorAll(".clip .title")].map((i) => i.value), duas: document.querySelectorAll('.clip .framing button[data-mode="duas"].on').length,
      swapOn: document.querySelectorAll(".clip .swap.on").length, off: document.querySelectorAll(".clip.off").length, analyzing: state.busy.analyzing })`);
    t.note("cards:", JSON.stringify(ui));
    assert.ok(ui.titles.includes("Título salvo") && ui.duas === 1 && ui.swapOn === 1 && ui.off === 1 && !ui.analyzing, "os cards mostram o que foi salvo");
    await r.app.shot(t.file("1-reaberto.png"));

    // 3. A change made right before closing the window is not lost.
    await r.app.evaluate(`(() => { const el = document.querySelector(".clip .title"); el.value = "Mudado antes de fechar"; el.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    t.noErrors(r.app);
    await r.app.close();

    // 4. Opened from the Baixar tab ("Abrir no editor"); the transcript's .srt was cleared from the cache.
    fs.rmSync(srt);
    app = await t.launch();
    await app.evaluate(`downloads.unshift({ id: 99, url: "https://exemplo.invalid/v", status: "done", quality: "720", file: ${JSON.stringify(video)}, meta: { title: "Episódio" } }); renderDownloads(); setTab("downloads")`);
    await app.evaluate(`document.querySelector('.dl-item[data-id="99"] .edit').click()`);
    await app.waitFor(`state.video?.path === ${JSON.stringify(video)} && state.clips.length > 0`, { timeoutMs: 30_000, what: "abrir pela aba Baixar" });
    const fromTab = await app.evaluate(READ);
    assert.equal(fromTab.clips[0].title, "Mudado antes de fechar", "a mudança feita ao fechar foi salva");
    assert.equal(fromTab.clips.length, before.clips.length, "pela aba Baixar o projeto também volta");
    assert.deepEqual(fromTab.cues, before.cues);
    assert.ok(fromTab.srtPath && fs.existsSync(fromTab.srtPath), "o .srt da transcrição foi gravado de novo");
    assert.ok(fromTab.srtPath.startsWith(projectsDir), "na pasta dos projetos");
    t.noErrors(app);
    await app.close();

    // 5. Another video starts clean.
    r = await reopen(other);
    assert.equal(r.s.clips.length, 0, "outro vídeo: sem cortes");
    assert.equal(r.s.analysis, null, "outro vídeo: sem análise");
    await r.app.close();

    // 6. A project saved with a BOM (edited in Notepad) is read.
    const file = path.join(projectsDir, projects().find((f) => f.endsWith(".json") && JSON.parse(fs.readFileSync(path.join(projectsDir, f), "utf8")).video.path === video));
    fs.writeFileSync(file, "﻿" + fs.readFileSync(file, "utf8"));
    r = await reopen();
    assert.equal(r.s.clips.length, before.clips.length, "projeto com BOM é lido");
    t.noErrors(r.app);
    await r.app.close();

    // 7. The same file modified (new date): a warning and a clean project, which replaces the old one.
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(video, later, later);
    r = await reopen();
    t.note("vídeo modificado:", r.s.toast);
    assert.equal(r.s.clips.length, 0, "vídeo modificado: sem cortes");
    assert.equal(r.s.analysis, null, "vídeo modificado: sem análise");
    assert.match(r.s.toast, /mudou/, "o app avisa que o vídeo mudou");
    await t.sleep(1200);
    t.noErrors(r.app);
    await r.app.close();
    r = await reopen();
    assert.ok(!/mudou/.test(r.s.toast), "o aviso aparece uma vez só");
    assert.equal(r.s.clips.length, 0);
    await r.app.close();

    // 8. A corrupt project: a warning, a clean start, the broken file kept aside.
    fs.writeFileSync(file, "{ isto não é json");
    r = await reopen();
    t.note("projeto corrompido:", r.s.toast);
    assert.equal(r.s.clips.length, 0, "projeto corrompido: começa limpo");
    assert.match(r.s.toast, /danificado/);
    assert.ok(projects().some((f) => f.endsWith(".corrompido.json")), "o arquivo danificado foi guardado à parte");
    t.noErrors(r.app);
    await r.app.close();
  },
};
