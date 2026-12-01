// "Gancho" without AI (ticket 19), with no key, on a synthetic video whose tone is ten times louder from
// 41 to 43 s and a transcript put in place of Whisper's (word timing included): without a transcript
// the card asks for the captions and its button runs "Gerar legendas"; with one, the local search's
// clip over the loud moment comes with that line as the hook, off, labelled as the Lasca's; turning it
// on counts it in the duration; "Escolher na transcrição" makes the hook from two or more lines, or from
// a few words of one; "Voltar à sugestão da Lasca" brings the suggestion back; nothing goes to the
// network. Run through scripts/check-app.js (flow "gancho-local").
const assert = require("node:assert/strict");
const { speech } = require("./lib/speech");

// 15 lines, 4 s apart, each 3.5 s long with a 0.5 s pause after it (scripts/lib/speech.js), every word
// timed. They all say the same kind of thing (a name, no number), so the energy picks the hook among
// them (ticket 27).
const NAMES = ["Ana", "Bia", "Caio", "Davi", "Eva", "Fábio", "Gil", "Hugo", "Iara", "Jonas", "Léo", "Malu", "Nina", "Otto", "Pedro"];
const CUES = speech(NAMES.map((name) => `Fala ${name} do teste. Isso foi demais.`));
const CARD = `(() => { const li = document.querySelector(".clip.sel"); const q = (s) => li.querySelector(s); return {
  on: q(".hook-on")?.checked ?? null, label: q(".hook-label")?.textContent, text: q(".hook-text")?.textContent,
  note: !q(".hook-note") || q(".hook-note").hidden ? "" : q(".hook-note").textContent, dur: q(".dur").textContent,
  options: [...li.querySelectorAll(".hook-pick option")].map((o) => o.textContent), transcribe: Boolean(q(".hook-transcribe")),
  words: [...li.querySelectorAll(".hw")].map((b) => b.textContent), chosen: [...li.querySelectorAll(".hw.in")].map((b) => b.textContent).join(" ") }; })()`;
const clickWord = (i) => `document.querySelectorAll(".clip.sel .hw")[${i}].click()`;

module.exports = {
  name: "gancho-local",
  title: "Gancho sem IA (fala e energia do áudio)",
  fixtures: ["energia"],
  async run(t) {
    const app = await t.launch();
    await t.open(app, t.fixture("energia"));
    // The transcript is put in place of Whisper's below, so the search must not transcribe first (ticket 26).
    await app.evaluate(`state.whisper = false`);
    const search = async () => {
      await app.evaluate(`document.getElementById("opt-min").value = "10"; document.getElementById("opt-max").value = "30"; document.getElementById("opt-count").value = "3"; document.getElementById("btn-analyze").click()`);
      await app.waitFor(`!state.busy.analyzing`, { timeoutMs: 120_000, what: "a busca terminar" });
      // The clip over the loud moment.
      return app.evaluate(`(() => { const c = state.clips.find((x) => x.start <= 41 && x.end >= 43); if (c) select(c.id); return c && { start: c.start, end: c.end, source: c.source, hook: c.hook, hookOn: c.hookOn }; })()`);
    };

    // 1. No transcript: the card asks for the captions, and its button is "Gerar legendas".
    let clip = await search();
    t.note("corte sem legendas:", JSON.stringify(clip));
    assert.ok(clip && clip.source === "local" && clip.hook === null, "corte local, sem gancho");
    let card = await app.evaluate(CARD);
    assert.ok(card.transcribe && /gere as legendas/.test(card.text), JSON.stringify(card));
    const ran = await app.evaluate(`(() => { const b = document.getElementById("btn-transcribe"), was = b.onclick; let n = 0; b.onclick = () => n++;
      document.querySelector(".clip.sel .hook-transcribe").click(); b.onclick = was; return n; })()`);
    assert.equal(ran, 1, "o botão do card roda Gerar legendas");

    // 2. The transcript arrives (as "Gerar legendas" leaves it): the clip gets the loud line as the hook.
    await app.evaluate(`state.transcript = { cues: ${JSON.stringify(CUES)}, model: "base", language: "pt" }; suggestHooks(state.clips); renderClips()`);
    clip = await app.evaluate(`({ hook: selectedClip().hook, hookOn: selectedClip().hookOn, start: selectedClip().start })`);
    t.note("depois das legendas:", JSON.stringify(clip));
    assert.ok(clip.hook && clip.hook.start >= 40 - 0.01 && clip.hook.end <= 43.5 + 0.01 && !clip.hookOn, "a fala alta, desligada");

    // 3. A new search with the transcript: the same, labelled as the Lasca's, off, out of the export.
    clip = await search();
    card = await app.evaluate(CARD);
    t.note("card:", JSON.stringify({ ...card, words: card.words.length }));
    assert.ok(clip.hook && clip.hook.start >= 40 - 0.01 && clip.hook.end <= 43.5 + 0.01 && clip.hook.end - clip.hook.start <= 10, JSON.stringify(clip.hook));
    assert.ok(clip.hook.start > clip.start + 0.5, "não é a primeira fala do corte");
    assert.equal(card.on, false);
    assert.equal(card.label, "Gancho sugerido pela Lasca: é a fala mais animada do corte");
    assert.match(card.text, /Fala Léo do teste|Isso foi demais/);
    assert.ok(await app.evaluate(`exportJob(state.clips).clips.every((c) => c.hook === null)`), "desligado não vai para a exportação");

    // 4. On: counts in the duration, within the maximum.
    await app.evaluate(`(() => { const b = document.querySelector(".clip.sel .hook-on"); b.checked = true; b.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    const on = await app.evaluate(`({ on: selectedClip().hookOn, total: selectedClip().end - selectedClip().start + (selectedClip().hook.end - selectedClip().hook.start), dur: document.querySelector(".clip.sel .dur").textContent })`);
    t.note("ligado:", JSON.stringify(on));
    assert.ok(on.on && on.total <= 30 + 0.05 && /com gancho/.test(on.dur), JSON.stringify(on));
    assert.ok(await app.evaluate(`exportJob([selectedClip()]).clips[0].hook !== null`), "ligado vai para a exportação");

    // 5. "Escolher na transcrição": two whole lines (first word of one, last word of the next).
    await app.evaluate(`document.querySelector(".clip.sel .hook-words-open").click()`);
    card = await app.evaluate(CARD);
    const perLine = CUES[0].text.split(" ").length;
    const lines = await app.evaluate(`[...document.querySelectorAll(".clip.sel .hw-row")].map((r) => r.textContent.trim())`);
    t.note(`transcrição: ${card.words.length} palavras em ${lines.length} falas`);
    assert.equal(card.words.length, lines.length * perLine, "cada palavra das falas do corte");
    await app.evaluate(clickWord(perLine));
    assert.match(await app.evaluate(`document.querySelector(".clip.sel .hook-words-hint").textContent`), /última palavra/);
    await app.evaluate(clickWord(3 * perLine - 1));
    card = await app.evaluate(CARD);
    let hook = await app.evaluate(`selectedClip().hook`);
    t.note("duas falas:", JSON.stringify(hook), card.text);
    assert.equal(card.chosen, `${lines[1]} ${lines[2]}`.replace(/\s+/g, " ").trim(), "as palavras escolhidas ficam marcadas");
    assert.ok(card.text.includes(card.chosen), "o card mostra a frase escolhida");
    assert.ok(Math.abs(hook.end - hook.start - 7.5) < 0.05, "duas falas, 7,5 s");
    assert.ok(card.on && card.label === "Gancho no início", "continua ligado com a frase nova");
    assert.ok(card.options.includes("Voltar à sugestão da Lasca"));

    // 6. Part of one line: its last three words ("Isso foi demais.").
    await app.evaluate(clickWord(perLine + 4));
    await app.evaluate(clickWord(perLine + 6));
    card = await app.evaluate(CARD);
    hook = await app.evaluate(`selectedClip().hook`);
    t.note("parte de uma fala:", JSON.stringify(hook), card.chosen);
    assert.equal(card.chosen, "Isso foi demais.");
    assert.match(card.text, /“?Isso foi demais\.”?/);
    assert.ok(hook.end - hook.start < 3.5 - 0.5, "só um pedaço da fala");
    await app.evaluate(`document.querySelector(".clip.sel .hook-words").scrollIntoView({ block: "center" })`);
    await app.shot(t.file("palavras.png"));

    // 7. Too long: refused with the reason.
    await app.evaluate(clickWord(0));
    await app.evaluate(clickWord(card.words.length - 1));
    card = await app.evaluate(CARD);
    if (lines.length >= 4) assert.match(card.note, /Um gancho funciona com até 10 s/);

    // 8. Back to the suggestion.
    await app.evaluate(`(() => { const s = document.querySelector(".clip.sel .hook-pick"); s.value = [...s.options].find((o) => o.textContent === "Voltar à sugestão da Lasca").value; s.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    assert.ok(await app.evaluate(`sameSpan(selectedClip().hook, selectedClip().hookAuto)`), "a sugestão voltou");

    assert.equal(t.mock.requests.length, 0, "nada saiu para a rede");
    t.noErrors(app);
  },
};
