// "Gancho no início" (ticket 13), against the mock API, on a synthetic video whose tone rises steadily
// (the pitch tells which moment of the source is playing) and a transcript put in place of Whisper's:
// the AI's hook comes off, shown on the card with where it comes from; turning it on shortens the clip
// to fit the maximum (and off gives the end back); "Tocar" plays the hook and then the clip; the phrase
// can be changed to another line of the clip; the export starts with the hook and joins the clip with
// no click, with the same picture, caption and title as that moment of the clip; the choice survives a
// restart; moving the clip's start past the phrase turns the hook off. Run through scripts/check-app.js
// (flow "gancho").
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const audio = require("./lib/audio");

// 15 lines, 4 s apart, each 3.8 s long. The mock picks lines 7–14 (trimmed to 7–13, 28–55.8 s, by the
// 30 s maximum) with line 9 (36–39.8 s) as the hook.
const CUES = Array.from({ length: 15 }, (_, i) => ({ start: i * 4, end: i * 4 + 3.8, text: `Fala número ${i} do teste` }));
const CARD = `(() => { const li = document.querySelector(".clip.sel"); return {
  on: li.querySelector(".hook-on").checked, boxOn: li.querySelector(".hook").classList.contains("on"),
  label: li.querySelector(".hook-label").textContent, text: li.querySelector(".hook-text").textContent,
  note: li.querySelector(".hook-note").hidden ? "" : li.querySelector(".hook-note").textContent, dur: li.querySelector(".dur").textContent,
  options: [...li.querySelectorAll(".hook-pick option")].map((o) => o.textContent) }; })()`;
const clickHook = `(() => { const box = document.querySelector(".clip.sel .hook-on"); box.checked = !box.checked; box.dispatchEvent(new Event("change", { bubbles: true })); })()`;

module.exports = {
  name: "gancho",
  title: "Gancho no início (API simulada)",
  fixtures: ["tom"],
  async run(t) {
    const video = t.file("episodio.mp4");
    fs.copyFileSync(t.fixture("tom"), video);
    const out = t.file("cortes");
    let app = await t.launch();
    await app.evaluate(`api.saveApiKey("sk-ant-api03-chave-de-teste-falsa-0000-abcd").then(refreshAi)`);
    await t.open(app, video);
    await app.evaluate(`state.transcript = { cues: ${JSON.stringify(CUES)}, model: "base", language: "pt" }; state.settings.captionSource = "auto"; state.settings.captionStyle = "curtas";
      document.getElementById("opt-min").value = "10"; document.getElementById("opt-max").value = "30"; document.getElementById("btn-analyze").click()`);
    await app.waitFor(`!state.busy.analyzing`, { timeoutMs: 120_000, what: "a busca terminar" });

    // 1. Suggested, off by default, shown with where it comes from; nothing of it goes to the export.
    const clips = await app.evaluate(`state.clips.map((c) => ({ start: c.start, end: c.end, hook: c.hook, hookOn: c.hookOn }))`);
    t.note("cortes:", JSON.stringify(clips));
    assert.deepEqual(clips[0], { start: 28, end: 55.8, hook: { start: 36, end: 39.8 }, hookOn: false });
    assert.equal(clips[1].hook, null, "o segundo corte veio sem gancho");
    let card = await app.evaluate(CARD);
    t.note("card desligado:", JSON.stringify(card));
    assert.ok(!card.on && !card.boxOn && card.label === "Gancho sugerido pela IA");
    assert.ok(card.text.includes("Fala número 9 do teste") && card.text.includes("aos 0:08 do corte, 3,8 s"), "a frase e onde ela está");
    assert.equal(card.dur, "28 s");
    assert.ok((await app.evaluate(`exportJob(state.clips).clips.every((c) => c.hook === null)`)), "desligado não vai para a exportação");

    // 2. On: hook + clip would be 31.6 s, so the clip now ends with line 12 (51.8 s), total 27.6 s.
    await app.evaluate(clickHook);
    card = await app.evaluate(CARD);
    t.note("card ligado:", JSON.stringify(card));
    assert.ok(card.on && card.boxOn && card.note.includes("termina em 0:51") && card.dur === "28 s com gancho", "ligado, encurtado e avisado");
    assert.equal(await app.evaluate(`selectedClip().end`), 51.8);
    await app.evaluate(`document.querySelector(".clip.sel .hook").scrollIntoView({ block: "center" })`);
    assert.equal(await app.evaluate(`document.querySelectorAll(".region.sel .hook-mark").length`), 1, "a linha do tempo marca o gancho");
    await app.shot(t.file("gancho.png"));
    await app.evaluate(clickHook);
    assert.deepEqual(await app.evaluate(`[selectedClip().end, selectedClip().hookOn, selectedClip().endBeforeHook]`), [55.8, false, null], "desligar devolve o fim");
    await app.evaluate(clickHook);

    // 3. "Tocar": the hook, then the clip from its start.
    await app.evaluate(`video.muted = true; document.querySelector(".clip.sel .play").click()`);
    await app.waitFor(`state.playThen && video.currentTime > 36.2 && video.currentTime < 39.8`, { timeoutMs: 10_000, what: "a prévia tocar o gancho" });
    await app.waitFor(`!state.playThen && video.currentTime >= 28 && video.currentTime < 30`, { timeoutMs: 10_000, what: "a prévia seguir para o começo do corte" });
    await app.evaluate(`video.pause()`);

    // A hook that cuts a line (ticket 37): while it plays, the preview shows only what it says, and a
    // seek out of it shows the clip's caption. By hand: the line has to sit at this clip's time.
    const caption = await app.evaluate(`(() => {
      const t = state.transcript;
      state.transcript = { ...t, cues: [{ start: 36, end: 39.8, text: "uma duas três quatro cinco seis", speech: [[36, 39.8]] }] };
      state.playThen = { start: 28, end: 51.8, hook: { start: 36, end: 37.9 } };
      const hook = captionAt(37.6);
      const away = captionAt(38.5);
      state.playThen = null;
      const clip = captionAt(37.6);
      state.transcript = t;
      return { hook, away, clip };
    })()`);
    t.note("prévia da legenda:", JSON.stringify(caption));
    assert.deepEqual(caption, { hook: "uma duas três", away: "uma duas três quatro", clip: "uma duas três quatro" });

    // 4. Changing the phrase: only lines of the clip are offered; back to the AI's after.
    card = await app.evaluate(CARD);
    t.note("opções:", card.options.join(" | "));
    assert.ok(card.options.length === 7 && card.options[1] === "0:00 · Fala número 7 do teste" && card.options[6] === "0:20 · Fala número 12 do teste", "as falas do corte");
    await app.evaluate(`(() => { const s = document.querySelector(".clip.sel .hook-pick"); s.value = s.options[2].value; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    assert.deepEqual(await app.evaluate(`[selectedClip().hook, selectedClip().hookOn, selectedClip().end]`), [{ start: 32, end: 35.8 }, true, 51.8]);
    card = await app.evaluate(CARD);
    assert.ok(card.text.includes("Fala número 8") && card.options[1] === "Voltar à sugestão da IA");
    await app.evaluate(`(() => { const s = document.querySelector(".clip.sel .hook-pick"); s.value = s.options[1].value; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    assert.deepEqual(await app.evaluate(`selectedClip().hook`), { start: 36, end: 39.8 });

    // 5. Export (what "Exportar" sends): 27.6 s, the hook's pitch first, the clip's after, no click,
    // and source 38 s looks the same in the hook and in the clip (crop, caption, title).
    const results = await app.evaluate(`api.exportClips({ ...exportJob([selectedClip()]), settings: { ...exportJob([selectedClip()]).settings, outputDir: ${JSON.stringify(out)} } })`);
    t.note("exportação:", JSON.stringify(results));
    assert.ok(results[0].ok, results[0].error);
    const file = results[0].path;
    const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]).stdout.toString();
    const s = audio.samples(file);
    const pitch = (a, b) => { let n = 0; for (let i = Math.round(a * 48000) + 1; i < Math.round(b * 48000); i++) if (s[i - 1] < 0 && s[i] >= 0) n++; return n / (b - a); };
    const jump = audio.maxJump(s);
    const frame = (at) => spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-ss", String(at), "-i", file, "-frames:v", "1", "-vf", "scale=270:480", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"]).stdout;
    const diff = (x, y) => x.reduce((sum, v, i) => sum + Math.abs(v - y[i]), 0) / x.length;
    const inHook = frame(2.0), inClip = frame(3.8 + 10), other = frame(3.8 + 6);
    t.note(`vídeo: ${Number(probe).toFixed(2)} s; ${pitch(0.5, 1.5).toFixed(0)} Hz no gancho (fonte em 37 s: 1040), ${pitch(5.8, 6.8).toFixed(0)} Hz no corte (fonte em 30,5 s: 910); maior salto entre amostras ${jump.toFixed(3)}; quadro de 38 s no gancho e no corte: diferença ${diff(inHook, inClip).toFixed(1)}, contra outro momento ${diff(inHook, other).toFixed(1)}`);
    assert.ok(Math.abs(Number(probe) - 27.6) < 0.15, "gancho + corte de duração");
    assert.ok(Math.abs(pitch(0.5, 1.5) - 1040) < 20 && Math.abs(pitch(5.8, 6.8) - 910) < 20, "o gancho e o corte vêm do lugar certo");
    assert.ok(jump < 0.1, "sem estalo nas emendas");
    assert.ok(diff(inHook, inClip) < 0.5 && diff(inHook, other) > 1, "o gancho mostra o mesmo quadro que o corte naquele momento");

    // 6. Restart: the hook, on, and the end to give back come back with the project.
    await app.evaluate(`flushProject(true)`);
    await app.close();
    app = await t.launch();
    await t.open(app, video);
    await app.waitFor(`state.clips.length === 2`, { timeoutMs: 10_000, what: "o projeto voltar" });
    const back = await app.evaluate(`(() => { const c = state.clips.find((x) => x.rank === 1); select(c.id); return { hook: c.hook, hookOn: c.hookOn, end: c.end, endBeforeHook: c.endBeforeHook }; })()`);
    assert.deepEqual(back, { hook: { start: 36, end: 39.8 }, hookOn: true, end: 51.8, endBeforeHook: 55.8 });

    // 7. The clip's start moved past the phrase: the hook is turned off, with a note.
    await app.evaluate(`seek(40); document.getElementById("btn-mark-in").click()`);
    card = await app.evaluate(CARD);
    t.note("depois de mover o início:", JSON.stringify(card));
    assert.ok(!card.on && card.note.includes("fora do corte") && card.text.includes("em 0:36 do vídeo, fora do corte") && (await app.evaluate(`activeHook(selectedClip())`)) === null);
    t.noErrors(app);
  },
};
