// Fast checks of pure logic, no FFmpeg, window or network. Part of `npm run check`.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// The Whisper cache of these checks is a folder of their own, and FFmpeg's filter list is a file
// (src/media.js), so "Só transcrever" can be checked without FFmpeg. Set before src/ is loaded.
const UNIT_CACHE = path.join(__dirname, "..", "cache", `unit-check-cache-${process.pid}`);
fs.mkdirSync(UNIT_CACHE, { recursive: true });
fs.writeFileSync(path.join(UNIT_CACHE, "filtros.txt"), "Filters:\n .. whisper           A->A       Transcribe audio using whisper.cpp.\n");
Object.assign(process.env, { LASCA_CACHE_DIR: UNIT_CACHE, LASCA_FFMPEG_FILTERS: path.join(UNIT_CACHE, "filtros.txt") });
process.on("exit", () => fs.rmSync(UNIT_CACHE, { recursive: true, force: true }));

const { toClips, normalizeHashtags } = require("../src/ai");

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${name}\n     ${e.message}`);
  }
}
// Async checks run one after the other at the end.
const pending = [];
const checkAsync = (name, fn) => pending.push(() => fn().then(() => console.log(`ok   ${name}`), (e) => { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }));

// 20 lines of speech, 4 s apart, each 3.8 s long.
const cues = Array.from({ length: 20 }, (_, i) => ({ start: i * 4, end: i * 4 + 3.8, text: `fala ${i}` }));
const range = { minLength: 10, maxLength: 30, count: 10, duration: 80 };

check("AI picks: too long is trimmed to the maximum, too short is padded to the minimum", () => {
  const out = toClips([
    { first_cue: 10, last_cue: 19, reason: "longo" },
    { first_cue: 0, last_cue: 0, reason: "curto" },
  ], cues, range);
  assert.equal(out.length, 2);
  for (const c of out) assert.ok(c.end - c.start >= 10 && c.end - c.start <= 30, `${c.reason}: ${c.end - c.start}s`);
});

check("AI picks: overlapping, nonexistent and non-integer lines are dropped", () => {
  const out = toClips([
    { first_cue: 5, last_cue: 8, reason: "bom" },
    { first_cue: 6, last_cue: 9, reason: "sobreposto" },
    { first_cue: 9999, last_cue: 10005, reason: "inexistente" },
    { first_cue: 12, last_cue: 14.5, reason: "nao inteiro" },
  ], cues, range);
  assert.deepEqual(out.map((c) => c.reason), ["bom"]);
});

check("AI picks: edges land on the start and end of spoken lines", () => {
  const [c] = toClips([{ first_cue: 3, last_cue: 6, reason: "x" }], cues, range);
  assert.ok(cues.some((q) => q.start === c.start), "start");
  assert.ok(cues.some((q) => q.end === c.end), "end");
});

check("AI picks: stops at the configured count and keeps rank order", () => {
  const picks = [0, 4, 8, 12, 16].map((i) => ({ first_cue: i, last_cue: i + 3, reason: `r${i}` }));
  const out = toClips(picks, cues, { ...range, count: 3 });
  assert.deepEqual(out.map((c) => c.rank), [1, 2, 3]);
});

check("hashtags: adds #, strips spaces, drops case-only duplicates", () => {
  assert.equal(normalizeHashtags(["#nomadedigital", "# viagem", "#NomadeDigital", "trabalhoremoto"]), "#NomadeDigital #viagem #trabalhoremoto");
  assert.equal(normalizeHashtags("viagem, podcast"), "#viagem #podcast");
  assert.equal(normalizeHashtags(undefined), "");
});

// ---- Gancho no início ----

const { hookFit, HOOK_MAX } = require("../renderer/shared");

check("gancho: the AI's hook is lines of the clip itself, not its opening line, short enough to tease", () => {
  const pick = (hook_first_cue, hook_last_cue) => toClips([{ first_cue: 3, last_cue: 8, hook_first_cue, hook_last_cue, reason: "x" }], cues, range)[0].hook;
  assert.deepEqual(pick(5, 5), { start: 20, end: 23.8 });
  assert.deepEqual(pick(6, 7), { start: 24, end: 31.8 });
  assert.equal(pick(-1, -1), null, "no hook");
  assert.equal(pick(3, 3), null, "the opening line");
  assert.equal(pick(2, 4), null, "starts before the clip");
  assert.equal(pick(8, 9), null, "ends after the clip");
  assert.equal(pick(5, 7), null, `longer than ${HOOK_MAX} s`);
  assert.equal(pick(6, 5), null, "backwards");
  assert.equal(pick(5.5, 6), null, "not an integer");
  // A clip trimmed to the maximum: a hook in the lines that were cut off is dropped with them.
  const long = toClips([{ first_cue: 0, last_cue: 15, hook_first_cue: 12, hook_last_cue: 12, reason: "x" }], cues, range)[0];
  assert.ok(long.end <= 30 && long.hook === null);
});

check("gancho: counts in the duration; the end moves back to the last line that fits, never past the hook", () => {
  const clip = { start: 12, end: 35.8 }; // lines 3–8, 23.8 s
  const fits = hookFit(clip, { start: 20, end: 23.8 }, cues, 30);
  assert.ok(fits.ok && !fits.trimmed && fits.end === 35.8 && Math.abs(fits.total - 27.6) < 1e-9, JSON.stringify(fits));
  const fit = hookFit(clip, { start: 20, end: 25.8 }, cues, 28);
  assert.ok(fit.ok && fit.trimmed && fit.end === 31.8 && fit.total <= 28, JSON.stringify(fit)); // ends with line 7
  assert.equal(hookFit(clip, { start: 32, end: 35.8 }, cues, 20).ok, false, "trimming would cut the hook out");
  assert.equal(hookFit(clip, { start: 4, end: 7.8 }, cues, 60).ok, false, "outside the clip");
  assert.equal(hookFit(clip, { start: 12, end: 24 }, cues, 60).ok, false, "too long for a teaser");
  assert.equal(hookFit(clip, null, cues, 60).ok, false, "no phrase chosen");
});

// Ticket 30. Sentences with where the talking is (`speech`): 0–4 ends glued to the next one (0.2 s),
// 4.2–8 ends in a 1.5 s pause, 9.5–14 runs on into 14.1, which ends the sentence in a 2 s pause.
const { cueEnds, naturalEnd, endKind } = require("../renderer/shared");
const Clip = require("../renderer/clip"); // LascaClip, defined further down
const talk = [
  { start: 0, end: 4.2, text: "Primeira frase.", speech: [[0.1, 4]] },
  { start: 4.2, end: 9.5, text: "Segunda frase aqui.", speech: [[4.2, 8]] },
  { start: 9.5, end: 14.1, text: "Terceira que continua", speech: [[9.5, 14]] },
  { start: 14.1, end: 18, text: "até aqui.", speech: [[14.1, 16]] },
  { start: 18, end: 22, text: "Quarta frase.", speech: [[18, 21.5]] },
];

check("fim natural: a sentence end followed by a pause, with a breath of it kept", () => {
  const ends = cueEnds(talk);
  assert.deepEqual(ends.map((e) => [e.cue, e.t, e.end, e.natural]), [[0, 4, 4.1, false], [1, 8, 8.4, true], [3, 16, 16.4, true], [4, 21.5, 21.9, true]]);
  // Without word timing, a sentence end is all there is to go by.
  assert.deepEqual(cueEnds(talk.map(({ speech, ...q }) => q)).map((e) => [e.t, e.natural]), [[4.2, true], [9.5, true], [18, true], [22, true]]);
  // Barely punctuated: every line may end the clip.
  assert.equal(cueEnds(talk.map((q) => ({ ...q, text: q.text.replace(".", "") }))).length, 5);
});

check("fim natural: the end goes to the nearest natural end in the duration range, before it first", () => {
  assert.deepEqual(naturalEnd(talk, { start: 0, end: 10 }), { end: 8.4, natural: true });
  assert.deepEqual(naturalEnd(talk, { start: 0, end: 15, minLength: 10 }), { end: 16.4, natural: true }, "later, when nothing before fits the minimum");
  assert.deepEqual(naturalEnd(talk, { start: 0, end: 9, maxLength: 6 }), { end: 4.1, natural: false }, "no pause fits: the nearest sentence end");
  assert.equal(naturalEnd(talk, { start: 0, end: 15, maxLength: 6 }), null, "no sentence end within 5 s back: the end stays");
  assert.deepEqual(naturalEnd(talk, { start: 0, end: 20, after: 17 }), { end: 21.9, natural: true }, "never before the hook's phrase");
  assert.equal(naturalEnd([], { start: 0, end: 10 }), null, "no transcript: the end stays");
  // A pause more than 5 s back would cut the clip's point: the sentence end next to it wins, even glued.
  const glued = talk.map((q, i) => (i === 2 ? { ...q, text: "Terceira frase.", end: 14.1 } : q));
  assert.deepEqual(naturalEnd(glued, { start: 0, end: 15, maxLength: 15 }), { end: 14, natural: false });
});

check("fim natural: the end the user marks is pulled to a pause within 2 s; Alt keeps it", () => {
  const ctx = { cues: talk, duration: 30, maxLength: 60 };
  const clip = Clip.create(1, 0, 20);
  assert.equal(Clip.edit(clip, { type: "moveEdge", edge: "end", t: 9.6 }, ctx).clip.end, 8.4);
  assert.equal(Clip.edit(clip, { type: "moveEdge", edge: "end", t: 9.6, free: true }, ctx).clip.end, 9.6);
  assert.equal(Clip.edit(clip, { type: "moveEdge", edge: "end", t: 12 }, ctx).clip.end, 12, "no pause within 2 s");
  assert.equal(Clip.edit(clip, { type: "moveEdge", edge: "start", t: 3.5 }, ctx).clip.start, 3.5, "the start is not pulled");
  assert.equal(Clip.edit(Clip.create(2, 7, 20), { type: "moveEdge", edge: "end", t: 10 }, ctx).clip.end, 10, "never pulled under the 3 s minimum");
});

check("fim natural: the card tells a clip ending in a pause from one ending with someone talking", () => {
  assert.equal(endKind(talk, 8.4), "pausa");
  assert.equal(endKind(talk, 7.97), "pausa", "on the last syllable before a pause");
  assert.equal(endKind(talk, 12), "fala");
  assert.equal(endKind(talk, 4.1), "fala", "the next sentence starts right away");
  // 0.29 s to the next sentence: the end (4.19, the breath before it) is in silence, but not a pause.
  const short = talk.map((q, i) => (i === 1 ? { ...q, speech: [[4.29, 8]] } : q));
  assert.equal(endKind(short, 4.19), "fala", "a 0.29 s gap is not a pause");
  assert.equal(endKind(talk, 17.5), "pausa", "a silence that isn't after a sentence end");
  assert.equal(endKind(talk.map(({ speech, ...q }) => q), 12), null, "no word timing");
});

check("fim natural: the local search ends its clips in pauses, with the breath after the sentence", () => {
  const found = require("../renderer/moments").pick(Array.from({ length: 25 }, () => -20), [], { minLength: 3, maxLength: 9, count: 5, cues: talk, language: "pt" });
  // 0–4.1 alone would end glued to the next sentence: the first clip runs on to the pause at 8.4.
  assert.deepEqual(found.map((c) => [c.start, c.end]), [[0, 8.4], [9.5, 16.4], [18, 21.9]]);
});

check("fim natural: turning the hook on trims the clip back to a natural end", () => {
  const fit = hookFit({ start: 0, end: 21.9 }, { start: 4.2, end: 8 }, talk, 21);
  assert.ok(fit.ok && fit.trimmed && fit.end === 16.4, JSON.stringify(fit));
});

const { activeHook, exportHook, turnHookOn, turnHookOff, swapHook, pickHook, hookAfterEdges } = require("../renderer/shared");
// The actions never change the clip they get: they return the fields to change and the card's note.
const clipOf = (fields) => Object.freeze({ start: 12, end: 35.8, hook: { start: 20, end: 25.8 }, hookOn: false, endBeforeHook: null, ...fields });
const ctx = { cues, maxLength: 28 };

check("gancho: turning it on moves the end back to fit the maximum; turning it off gives the end back", () => {
  const on = turnHookOn(clipOf(), ctx);
  assert.deepEqual(on.changes, { hookOn: true, endBeforeHook: 35.8, end: 31.8 });
  assert.equal(on.note, "Para o total caber no máximo de 28 s, o corte agora termina em 0:31. Desligar o gancho devolve o fim.");
  const clip = clipOf(on.changes);
  assert.deepEqual(activeHook(clip), { start: 20, end: 25.8 });
  assert.deepEqual(turnHookOn(clipOf(), { cues, maxLength: 60 }), { changes: { hookOn: true }, note: null }, "fits as it is");
  const off = turnHookOff(clip);
  assert.deepEqual(off, { changes: { hookOn: false, end: 35.8, endBeforeHook: null }, note: null });
  assert.equal(activeHook(clipOf(off.changes)), null);
  assert.deepEqual(turnHookOn(clipOf({ hook: { start: 4, end: 7.8 } }), ctx), { changes: { hookOn: false }, note: "A frase do gancho precisa estar dentro do corte." });
  assert.deepEqual(turnHookOn(clipOf({ hook: { start: 12, end: 24 } }), { cues, maxLength: 60 }), { changes: { hookOn: false }, note: `Essa frase tem 12 s. Um gancho funciona com até ${HOOK_MAX} s.` });
});

check("gancho: a phrase left outside the clip by its edges turns the hook off and is not exported", () => {
  const on = clipOf({ hookOn: true, end: 31.8, endBeforeHook: 35.8 });
  assert.deepEqual(exportHook(on), { start: 20, end: 25.8 });
  const moved = clipOf({ hookOn: true, start: 22, end: 31.8, endBeforeHook: 35.8 });
  assert.equal(activeHook(moved), null);
  assert.equal(exportHook(moved), null);
  assert.deepEqual(hookAfterEdges(moved), {
    changes: { endBeforeHook: null, hookOn: false },
    note: "A frase ficou fora do corte. Escolha outra de dentro dele.",
    toast: "O gancho foi desligado: a frase dele ficou fora do corte.",
  });
  assert.equal(hookAfterEdges(clipOf({ start: 22 })).toast, undefined, "already off: no toast");
  assert.deepEqual(hookAfterEdges(clipOf({ hookOn: true, start: 14 })), { changes: { endBeforeHook: null } }, "still inside: the note stays");
  // Within 0.05 s of an edge still counts as inside, and the export never plays past the clip.
  assert.deepEqual(exportHook(clipOf({ hookOn: true, hook: { start: 11.97, end: 16 } })), { start: 12, end: 16 });
});

check("gancho: a phrase picked in the transcript longer than HOOK_MAX is refused; one that fits is used", () => {
  const long = pickHook(clipOf(), { start: 12, end: 24 }, ctx);
  assert.deepEqual(long, { changes: {}, note: `Essa frase tem 12 s. Um gancho funciona com até ${HOOK_MAX} s: escolha um trecho menor.` });
  assert.deepEqual(pickHook(clipOf(), { start: 14, end: 16 }, ctx), { changes: { hook: { start: 14, end: 16 } }, note: null });
});

check("gancho: swapping the phrase while on gives the end back, then fits the new phrase", () => {
  const on = clipOf({ hookOn: true, end: 31.8, endBeforeHook: 35.8 });
  const short = swapHook(on, { start: 14, end: 16 }, ctx); // 23.8 + 2 s fits in 28 s
  assert.deepEqual(short, { changes: { hookOn: true, end: 35.8, endBeforeHook: null, hook: { start: 14, end: 16 } }, note: null });
  const longer = swapHook(on, { start: 24, end: 29.8 }, ctx);
  assert.deepEqual(longer.changes, { hookOn: true, end: 31.8, endBeforeHook: 35.8, hook: { start: 24, end: 29.8 } });
  assert.match(longer.note, /termina em 0:31/);
  assert.deepEqual(swapHook(clipOf(), { start: 14, end: 16 }, ctx), { changes: { hook: { start: 14, end: 16 } }, note: null }, "off: only the phrase");
});

const { hookText } = require("../renderer/shared");
const { hook: lascaHook } = require("../renderer/moments");
// dB per second: quiet speech, louder from 41 to 43 s (inside line 10, 40–43.8 s) and at the clip's
// first line (28–31.8 s), which a hook must never be.
const level = Array.from({ length: 80 }, (_, s) => (s >= 41 && s < 43) || (s >= 28 && s < 31) ? -12 : -30);
const spoken = require("./lib/speech").speech(cues.map(() => "Olha só. Isso aqui foi demais, sério."));

check("gancho sem IA: when every line says the same, the loudest one, never the clip's first, whole lines without word timing", () => {
  const same = cues.map((q) => ({ ...q, text: "Fala do teste." }));
  const h = lascaHook({ start: 28, end: 58 }, same, level, "pt");
  assert.deepEqual(h, { start: 40, end: 43.8, why: "é a fala mais animada do corte" });
  assert.equal(lascaHook({ start: 28, end: 31.8 }, same, level, "pt"), null, "a clip with one line has no hook");
  assert.equal(lascaHook({ start: 28, end: 58 }, same, [], "pt"), null, "no audio analysis, no suggestion");
});

check("gancho sem IA (ticket 27): what is said comes first, by the local search's rules; the energy only breaks ties", () => {
  const lines = (texts) => texts.map((text, i) => ({ start: i * 4, end: i * 4 + 3.8, text }));
  const clip = { start: 28, end: 58 };
  const said = (n, text) => lines(Array.from({ length: 20 }, (_, i) => (i === n ? text : "Ela foi lá e voltou cedo.")));
  // Line 10 (40–43.8 s) is the loud one; line 12 (48–51.8 s), quiet, says something stronger.
  const asks = lascaHook(clip, said(12, "Você já pensou em largar tudo?"), level, "pt");
  assert.deepEqual(asks, { start: 48, end: 51.8, why: "é uma pergunta" });
  const opens = lascaHook(clip, said(12, "O problema é que ninguém conta isso."), level, "pt");
  assert.deepEqual(opens, { start: 48, end: 51.8, why: 'abre com "o problema é"' });
  const feels = lascaHook(clip, said(12, "Foi uma coisa absurda, sinceramente."), level, "pt");
  assert.equal(feels.why, "tem opinião forte");
  // "…, né?" is no question, and the word lists only count in Portuguese.
  assert.equal(lascaHook(clip, said(12, "Ela foi lá, né?"), level, "pt").start, 40);
  assert.equal(lascaHook(clip, said(12, "O problema é que ninguém conta isso."), level, "en").start, 40);
  // A line that only makes sense after the one before it loses to one that stands alone.
  const loudDangling = said(13, "Você já pensou em largar tudo?").map((q, i) => (i === 10 ? { ...q, text: "Isso ela nunca contou para ninguém." } : q));
  assert.equal(lascaHook(clip, loudDangling, level, "pt").start, 52);
  // The start is the first sentence: a question after it is no strong start.
  assert.equal(lascaHook(clip, said(12, "Ela ficou bem. Você já pensou nisso?"), level, "pt").start, 40);
  // Every other line leans on the one before it: the one that stands alone wins, and says so.
  const alone = lascaHook(clip, said(12, "Foi lá e voltou cedo."), level, "pt");
  assert.deepEqual([alone.start, alone.why], [48, "se entende sozinha"]);
});

check("gancho sem IA: with word timing, starts where a sentence starts and ends where a word or line ends", () => {
  const clip = { start: 28, end: 58 };
  const h = lascaHook(clip, spoken, level, "pt");
  const len = h.end - h.start;
  assert.ok(h.start >= 40 && h.end <= 43.5 + 1e-9, JSON.stringify(h));
  assert.ok(len >= 1 && len <= 10, `${len} s`);
  const text = hookText(spoken, h);
  assert.match(text, /^(Olha|Isso)/, text);
  assert.match(text, /[.,]$/, text);
  assert.equal(hookText(spoken, { start: 40, end: 43.5 }), "Olha só. Isso aqui foi demais, sério.");
});

// ---- Editing a clip (renderer/clip.js) ----
const LascaClip = require("../renderer/clip");
const clipCtx = { cues, maxLength: 30, duration: 80 };
const exported = (extra = {}) => ({ ...LascaClip.create(1, 20, 40, extra), status: "done", output: "C:/corte.mp4", thumb: "data:jpg" });

check("clip: moving the start gives a new clip, stale thumb, face track and export; the old clip is untouched", () => {
  const c = exported();
  const r = LascaClip.edit(c, { type: "moveEdge", edge: "start", t: 24 }, clipCtx);
  assert.equal(r.clip.start, 24);
  assert.equal(r.clip.end, 40);
  assert.deepEqual(r.stale, { thumb: true, track: true, export: true });
  assert.equal(r.clip.status, null, "a exportação ficou desatualizada");
  assert.equal(r.clip.thumb, null);
  assert.equal(r.clip.output, "C:/corte.mp4", "o link do arquivo exportado continua");
  assert.deepEqual([c.start, c.status, c.thumb], [20, "done", "data:jpg"], "o corte recebido não muda");
});

check("clip: an edge that would invert the clip or leave it under the minimum is refused with a message", () => {
  const c = exported();
  for (const [edge, t, message] of [["start", 38, "O início precisa ficar antes do fim."], ["end", 22, "O fim precisa ficar depois do início."]]) {
    const r = LascaClip.edit(c, { type: "moveEdge", edge, t, free: true }, clipCtx);
    assert.deepEqual([r.clip.start, r.clip.end, r.clip.status], [20, 40, "done"], edge);
    assert.deepEqual(r.stale, { thumb: false, track: false, export: false });
    assert.equal(r.toast, message);
  }
  const end = LascaClip.edit(c, { type: "moveEdge", edge: "end", t: 50, free: true }, clipCtx);
  assert.deepEqual([end.clip.end, end.stale], [50, { thumb: false, track: true, export: true }], "o fim não muda a miniatura");
  assert.equal(LascaClip.edit(c, { type: "moveEdge", edge: "end", t: 95, free: true }, clipCtx).clip.end, 80, "não passa do fim do vídeo");
  assert.equal(LascaClip.edit(c, { type: "moveEdge", edge: "end", t: 75, free: true }, clipCtx).clip.end, 75, "pode passar do máximo da faixa");
});

check("clip: an edge that leaves the hook's phrase outside turns the hook off, with the note and the warning", () => {
  const c = exported({ hook: { start: 24, end: 27.8 }, hookOn: true, endBeforeHook: 45 });
  const r = LascaClip.edit(c, { type: "moveEdge", edge: "start", t: 30 }, clipCtx);
  assert.deepEqual([r.clip.hookOn, r.clip.endBeforeHook, r.clip.hook], [false, null, { start: 24, end: 27.8 }]);
  assert.equal(r.note, "A frase ficou fora do corte. Escolha outra de dentro dele.");
  assert.equal(r.toast, "O gancho foi desligado: a frase dele ficou fora do corte.");
  const kept = LascaClip.edit(c, { type: "moveEdge", edge: "start", t: 22 }, clipCtx);
  assert.deepEqual([kept.clip.hookOn, kept.clip.endBeforeHook, kept.note], [true, null, undefined], "a frase continua dentro: o gancho fica, o fim a devolver não vale mais");
});

check("clip: framing, swap, speaker corrections, focus and title each say what went stale", () => {
  const c = exported({ speakers: [{ a: 21, b: 30, x: 0.7 }] });
  const run = (intent) => LascaClip.edit(c, intent, clipCtx);
  const trackAndExport = { thumb: false, track: true, export: true }, exportOnly = { thumb: false, track: false, export: true };

  let r = run({ type: "setFraming", mode: "duas" });
  assert.deepEqual([r.clip.framing, r.stale, r.clip.status], ["duas", trackAndExport, null]);
  r = run({ type: "toggleSwap" });
  assert.deepEqual([r.clip.swap, r.stale], [true, exportOnly]);
  r = run({ type: "setSpeaker", a: 22, b: 25, x: 0.3 });
  assert.deepEqual(r.clip.speakers, [{ a: 21, b: 22, x: 0.7 }, { a: 22, b: 25, x: 0.3 }, { a: 25, b: 30, x: 0.7 }], "a correção nova ganha das antigas");
  assert.deepEqual(r.stale, trackAndExport);
  assert.deepEqual(run({ type: "setSpeaker", a: 20, b: 40, x: null }).clip.speakers, [], "x null tira as correções do trecho");
  r = run({ type: "setFocus", focus: 0.2 });
  assert.deepEqual([r.clip.focus, r.stale], [0.2, exportOnly]);
  r = run({ type: "setTitle", title: "Oi" });
  assert.deepEqual([r.clip.title, r.stale, r.clip.status], ["Oi", exportOnly, null], "o título vai gravado no vídeo");
  assert.deepEqual(run({ type: "setTitle", title: "" }).stale, { thumb: false, track: false, export: false }, "o mesmo título não muda nada");
  assert.deepEqual(c.speakers, [{ a: 21, b: 30, x: 0.7 }], "o corte recebido não muda");
});

check("clip: the hook's intents; only a change to what opens the video makes the export stale", () => {
  const c = { ...LascaClip.create(1, 20, 48, { hook: { start: 24, end: 27.8 } }), status: "done" };
  const on = LascaClip.edit(c, { type: "turnHookOn" }, clipCtx);
  assert.deepEqual([on.clip.hookOn, on.clip.end, on.clip.endBeforeHook], [true, 43.8, 48], "o fim recua para a última fala que cabe em 30 s");
  assert.equal(on.note, "Para o total caber no máximo de 30 s, o corte agora termina em 0:43. Desligar o gancho devolve o fim.");
  assert.deepEqual([on.stale, on.clip.status], [{ thumb: false, track: true, export: true }, null]);
  const off = LascaClip.edit(on.clip, { type: "turnHookOff" }, clipCtx);
  assert.deepEqual([off.clip.hookOn, off.clip.end, off.clip.endBeforeHook, off.note], [false, 48, null, null], "desligar devolve o fim");

  const swapOff = LascaClip.edit(c, { type: "swapHook", hook: { start: 32, end: 35.8 } }, clipCtx);
  assert.deepEqual([swapOff.clip.hook, swapOff.stale.export, swapOff.clip.status], [{ start: 32, end: 35.8 }, false, "done"], "frase nova com o gancho desligado: o vídeo não muda");
  const swapOn = LascaClip.edit({ ...on.clip, status: "done" }, { type: "swapHook", hook: { start: 32, end: 35.8 } }, clipCtx);
  assert.deepEqual([swapOn.clip.hook, swapOn.clip.hookOn, swapOn.stale.export], [{ start: 32, end: 35.8 }, true, true], "frase nova com o gancho ligado: o vídeo muda");

  const long = LascaClip.edit(c, { type: "pickHook", hook: { start: 24, end: 39.8 } }, clipCtx);
  assert.deepEqual([long.clip.hook, long.stale.export], [{ start: 24, end: 27.8 }, false]);
  assert.equal(long.note, "Essa frase tem 16 s. Um gancho funciona com até 10 s: escolha um trecho menor.");
});

check("clip: the AI's phrase comes with the clip; the Lasca's suggestion only fills a local clip with no phrase", () => {
  const ai = LascaClip.create(1, 20, 40, { source: "ia", hookAi: { start: 24, end: 27.8 } });
  assert.deepEqual([ai.hook, ai.hookAi, ai.hookOn], [{ start: 24, end: 27.8 }, { start: 24, end: 27.8 }, false], "a frase da IA, desligada");
  const reopened = LascaClip.create(1, 20, 40, { hookAi: { start: 24, end: 27.8 }, hook: { start: 32, end: 35.8 } });
  assert.deepEqual(reopened.hook, { start: 32, end: 35.8 }, "um projeto reaberto mantém a frase escolhida");

  const phrase = { start: 28, end: 31.8 };
  const local = LascaClip.edit(LascaClip.create(2, 20, 40, { source: "local" }), { type: "suggestHook", hook: { ...phrase, why: "é uma pergunta" } }, clipCtx);
  assert.deepEqual([local.clip.hook, local.clip.hookAuto, local.clip.hookOn, local.stale.export], [phrase, { ...phrase, why: "é uma pergunta" }, false, false],
    "a frase vai para o gancho; o porquê fica só na sugestão");
  const chosen = LascaClip.create(3, 20, 40, { source: "local", hook: { start: 24, end: 27.8 } });
  assert.deepEqual(LascaClip.edit(chosen, { type: "suggestHook", hook: phrase }, clipCtx).clip.hook, { start: 24, end: 27.8 }, "não apaga a frase que já existe");
  assert.equal(LascaClip.edit(LascaClip.create(4, 20, 40, { source: "ia" }), { type: "suggestHook", hook: phrase }, clipCtx).clip.hook, null, "o corte da IA fica com a escolha da IA");
});

// ---- Exporting (renderer/export.js, ticket 31) ----
{
  const LascaExport = require("../renderer/export");
  const said = require("./lib/speech").speech(["Primeira fala.", "Segunda fala.", "Terceira fala.", "Quarta fala.", "Quinta fala."]); // 0–3.5, 4–7.5, 8–11.5, 12–15.5, 16–19.5
  const clip = { ...LascaClip.create(1, 8, 12, { title: "Oi", description: "post", hashtags: "#a", hook: { start: 8, end: 11.5 }, hookOn: true }), status: "done" };
  const settings = { aspect: "9:16", quality: "rapida", captionStyle: "curtas", outputDir: "D:/Cortes" };
  const look = (c = clip, s = settings, captions = { cues: said }) => LascaExport.look(c, s, captions);
  const fixed = (i, text) => ({ cues: said.map((q, k) => (k === i ? { ...q, text } : q)) });

  check("exportação: the look changes with what the video shows (format, quality, captions, hook, edges)", () => {
    const base = look();
    assert.notEqual(look(clip, { ...settings, aspect: "16:9" }), base, "formato");
    assert.notEqual(look(clip, { ...settings, quality: "alta" }), base, "qualidade");
    assert.notEqual(look(clip, settings, fixed(2, "Terceira corrigida.")), base, "correção numa fala do corte");
    assert.notEqual(look(clip, settings, fixed(3, "Quarta corrigida.")), base, "fala logo depois: a palavra por palavra pode pegar palavras dela");
    assert.notEqual(look(clip, settings, fixed(1, "Segunda corrigida.")), base, "fala logo antes");
    assert.notEqual(look(clip, { ...settings, captionStyle: "palavras" }), base, "estilo, com legenda");
    assert.notEqual(look(clip, settings, {}), base, "legenda desligada");
    assert.notEqual(look(clip, settings, { srtPath: "D:/legenda.srt" }), base, "legenda de um .srt");
    assert.notEqual(look({ ...clip, hookOn: false }), base, "gancho desligado");
    assert.notEqual(look({ ...clip, end: 11 }), base, "borda");
  });

  check("exportação: the look ignores the post texts, the folder, lines away from the clip and the style without captions", () => {
    const base = look();
    assert.equal(look({ ...clip, description: "outro", hashtags: "#b", status: null, thumb: "x" }), base, "descrição e hashtags vão só para o .txt");
    assert.equal(look(clip, { ...settings, outputDir: "E:/outra" }), base, "pasta de saída");
    assert.equal(look(clip, settings, fixed(4, "Quinta corrigida.")), base, "fala depois da vizinha do fim");
    assert.equal(look(clip, settings, fixed(0, "Primeira corrigida.")), base, "fala antes da vizinha do início");
    assert.equal(look(clip, { ...settings, captionStyle: "frases" }, {}), look(clip, settings, {}), "estilo, sem legenda");
    assert.equal(look({ ...clip, hook: { start: 8.5, end: 10 }, hookOn: false }), look({ ...clip, hookOn: false }), "frase de um gancho desligado");
  });

  check("exportação: the job sends each clip's video fields and post texts, the hook only when on, and the captions", () => {
    const two = [clip, { ...clip, id: 2, hookOn: false }];
    const j = LascaExport.job("D:/v.mp4", two, settings, { cues: said }, two);
    assert.equal(j.source, "D:/v.mp4");
    assert.deepEqual(Object.keys(j.clips[0]).sort(), ["description", "end", "focus", "framing", "hashtags", "hook", "id", "number", "removed", "speakers", "start", "swap", "title"]);
    assert.deepEqual(j.clips.map((c) => [c.id, c.hook]), [[1, { start: 8, end: 11.5 }], [2, null]]);
    assert.deepEqual(j.settings, { aspect: "9:16", quality: "rapida", outputDir: "D:/Cortes", captionStyle: "curtas", cues: said });
  });
}

// ---- Follow the face ----
const { followTrack, focusAt, trackExpr, shotsOf } = require("../src/faces");
const cropW = 9 / 16 / (16 / 9); // 9:16 out of 16:9
const face = (cx, w = 0.1) => [cx - w / 2, 0.3, w, w * 1.6, 0.99];
// Samples every 0.25 s; `at(t)` gives the faces seen at time t.
const samplesOf = (from, to, at) => Array.from({ length: Math.round((to - from) * 4) }, (_, k) => ({ t: from + k / 4, faces: at(from + k / 4) }));
// Evaluates an FFmpeg expression with the few functions trackExpr uses.
const ffEval = (expr, t) => new Function("t", "gte", "lt", `return ${expr}`)(t, (a, b) => (a >= b ? 1 : 0), (a, b) => (a < b ? 1 : 0));
const centreOf = (focus) => focus * (1 - cropW) + cropW / 2;

check("follow: the crop jumps at each cut and centres the face of each shot", () => {
  const det = { samples: samplesOf(0, 18, (t) => [face(t < 6 || t >= 12 ? 0.3 : 0.7)]), cuts: [6, 12] };
  const tr = followTrack(det, 0, 18, cropW);
  assert.equal(tr.shots.length, 3);
  assert.ok(tr.hasFace);
  for (const [t, cx] of [[2, 0.3], [8, 0.7], [15, 0.3]]) assert.ok(Math.abs(centreOf(focusAt(tr, t)) - cx) < 0.01, `t=${t}`);
});

check("follow: detection noise inside a shot doesn't move the crop", () => {
  let seed = 7;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.04;
  const det = { samples: samplesOf(0, 20, () => [face(0.6 + noise())]), cuts: [] };
  const tr = followTrack(det, 0, 20, cropW);
  assert.equal(tr.shots[0].points.length, 1, JSON.stringify(tr.shots[0].points));
});

check("follow: a face walking across the frame is followed smoothly", () => {
  const det = { samples: samplesOf(0, 10, (t) => [face(0.2 + 0.06 * t)]), cuts: [] };
  const tr = followTrack(det, 0, 10, cropW);
  assert.ok(tr.shots[0].points.length >= 2);
  let prev = focusAt(tr, 0);
  for (let t = 0.1; t < 10; t += 0.1) {
    const f = focusAt(tr, t);
    assert.ok(f >= prev - 1e-9 && f - prev < 0.05, `t=${t.toFixed(1)}: ${prev} → ${f}`);
    prev = f;
  }
});

check("follow: in a wide shot the biggest face wins and the others are ignored", () => {
  const det = { samples: samplesOf(0, 8, () => [face(0.25, 0.06), face(0.5, 0.12), face(0.8, 0.05)]), cuts: [] };
  const tr = followTrack(det, 0, 8, cropW);
  assert.ok(Math.abs(centreOf(focusAt(tr, 4)) - 0.5) < 0.01);
});

check("follow: no face → centre and hasFace false; a shot without a face stays centred", () => {
  assert.equal(followTrack({ samples: samplesOf(0, 8, () => []), cuts: [] }, 0, 8, cropW).hasFace, false);
  const tr = followTrack({ samples: samplesOf(0, 8, (t) => (t < 4 ? [face(0.2)] : [])), cuts: [4] }, 0, 8, cropW);
  assert.deepEqual(tr.shots.map((s) => s.face), [true, false]);
  assert.equal(focusAt(tr, 6), 0.5);
});

check("follow: cuts closer than half a second, or at the clip edges, don't make shots", () => {
  assert.deepEqual(shotsOf(10, 20, [10.2, 14, 14.3, 19.8]).map((s) => [s.start, s.end]), [[10, 14], [14, 20]]);
});

check("follow: the FFmpeg crop expression equals the preview path at every frame", () => {
  const det = { samples: samplesOf(30, 50, (t) => [face(t < 38 ? 0.2 + 0.05 * (t - 30) : 0.75)]), cuts: [38] };
  const tr = followTrack(det, 30, 50, cropW);
  const expr = trackExpr(tr);
  for (let t = 0; t <= 20; t += 1 / 30) assert.ok(Math.abs(ffEval(expr, t) - focusAt(tr, t)) < 1e-3, `t=${t.toFixed(3)}`);
});

// ---- Two people stacked ----
const { pairTrack, pairAxis, halfHeights } = require("../src/faces");
const { pairFilters, ASPECTS } = require("../src/media");
const half = 1080 / 960, src = 16 / 9; // a 9:16 half, out of 16:9
// Face centre inside a window of the pair track, as a fraction of the window.
const inWindow = (pr, side, shot, cx, cy) => [(cx - pr.shots[shot][side].x) / pr.size.w, (cy - pr.shots[shot][side].y) / pr.size.h];
const at = (cx, cy, w) => [cx - w / 2, cy - (w * 1.3) / 2, w, w * 1.3, 0.99];

check("pair: two people side by side → left one and right one, each centred in its half", () => {
  const det = { samples: samplesOf(0, 10, () => [at(0.3, 0.4, 0.08), at(0.72, 0.42, 0.075)]), cuts: [] };
  const pr = pairTrack(det, 0, 10, half, src);
  assert.ok(pr.hasPair);
  assert.equal(pr.maxPeople, 2);
  for (const [side, cx, cy] of [["left", 0.3, 0.4], ["right", 0.72, 0.42]]) {
    const [x, y] = inWindow(pr, side, 0, cx, cy);
    assert.ok(Math.abs(x - 0.5) < 0.01 && Math.abs(y - 0.55) < 0.01, `${side}: ${x}, ${y}`);
  }
  // A window never reaches the other person's face, and keeps the source's proportions.
  assert.ok(pr.shots[0].left.x + pr.size.w <= 0.72 - 0.0375);
  assert.ok(Math.abs((pr.size.w * src) / pr.size.h - half) < 0.01);
});

check("pair: with three or more faces the two biggest are used", () => {
  // Two hosts, a small face in the audience between them and one at the edge.
  const det = { samples: samplesOf(0, 8, () => [at(0.12, 0.5, 0.03), at(0.3, 0.4, 0.09), at(0.5, 0.6, 0.035), at(0.75, 0.4, 0.085)]), cuts: [] };
  const pr = pairTrack(det, 0, 8, half, src);
  assert.equal(pr.maxPeople, 4);
  assert.ok(Math.abs(inWindow(pr, "left", 0, 0.3, 0.4)[0] - 0.5) < 0.01);
  assert.ok(Math.abs(inWindow(pr, "right", 0, 0.75, 0.4)[0] - 0.5) < 0.01);
});

check("pair: fewer than two people → hasPair false; a shot without two takes the nearest pair", () => {
  const one = pairTrack({ samples: samplesOf(0, 8, () => [at(0.5, 0.4, 0.1)]), cuts: [] }, 0, 8, half, src);
  assert.equal(one.hasPair, false);
  assert.equal(one.maxPeople, 1);
  assert.equal(pairTrack({ samples: samplesOf(0, 8, () => []), cuts: [] }, 0, 8, half, src).maxPeople, 0);
  const det = { samples: samplesOf(0, 12, (t) => (t < 6 ? [at(0.3, 0.4, 0.08), at(0.7, 0.4, 0.08)] : [at(0.5, 0.4, 0.2)])), cuts: [6] };
  const pr = pairTrack(det, 0, 12, half, src);
  assert.deepEqual(pr.shots.map((s) => s.pair), [true, false]);
  assert.deepEqual(pr.shots[1].left, pr.shots[0].left);
});

check("pair: the windows jump at a cut and hold still through detection noise", () => {
  let seed = 3;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.03;
  const det = { samples: samplesOf(0, 12, (t) => (t < 6 ? [at(0.3 + noise(), 0.4, 0.08), at(0.7 + noise(), 0.4, 0.08)] : [at(0.2, 0.45, 0.08), at(0.62, 0.45, 0.08)])), cuts: [6] };
  const pr = pairTrack(det, 0, 12, half, src);
  assert.equal(pr.shots.length, 2);
  assert.ok(Math.abs(inWindow(pr, "left", 0, 0.3, 0.4)[0] - 0.5) < 0.05);
  assert.ok(Math.abs(inWindow(pr, "left", 1, 0.2, 0.45)[0] - 0.5) < 0.01);
});

check("pair: the FFmpeg crops equal the preview windows at every frame, and Inverter swaps them", () => {
  const det = { samples: samplesOf(20, 32, (t) => (t < 26 ? [at(0.3, 0.4, 0.08), at(0.7, 0.4, 0.08)] : [at(0.2, 0.5, 0.06), at(0.6, 0.45, 0.07)])), cuts: [26] };
  const pr = pairTrack(det, 20, 32, half, src);
  for (const side of ["left", "right"]) for (const axis of ["x", "y"]) {
    const tr = pairAxis(pr, side, axis), expr = trackExpr(tr);
    for (let t = 0; t <= 12; t += 1 / 30) {
      const shot = pr.shots.find((s, i) => t < s.end || i === pr.shots.length - 1);
      assert.ok(Math.abs(ffEval(expr, t) - shot[side][axis]) < 1e-4, `${side}.${axis} t=${t.toFixed(3)}`);
    }
  }
  const order = (swap) => [...pairFilters(pr, swap, ASPECTS["9:16"])[0].matchAll(/x='iw\*\((.+?)\)':y=/g)].map((m) => m[1]);
  const [l, r] = [trackExpr(pairAxis(pr, "left", "x")), trackExpr(pairAxis(pr, "right", "x"))];
  assert.deepEqual(order(false), [l, r]);
  assert.deepEqual(order(true), [r, l]);
});

check("pair: the two halves are even and fill the frame in every format", () => {
  for (const a of Object.values(ASPECTS)) {
    const [t, b] = halfHeights(a.h);
    assert.ok(t % 2 === 0 && b % 2 === 0 && t + b === a.h && Math.abs(t - b) <= 2, `${a.h}: ${t}+${b}`);
  }
});

// ---- FFmpeg without the whisper filter ----
const { hasWhisperFilter } = require("../src/media");
// Lines of `ffmpeg -hide_banner -filters` from Gyan's build (with whisper) and yt-dlp's (without).
const FILTERS_HEAD = "Filters:\r\n  T.. = Timeline support\r\n  A = Audio input/output\r\n  ------\r\n .. abench            A->A       Benchmark part of a filtergraph.\r\n";
const VIBRATO = " T. vibrato           A->A       Apply vibrato effect.\r\n";

check("whisper filter: found in Gyan's list, missing from yt-dlp's, never matched inside a description", () => {
  assert.equal(hasWhisperFilter(FILTERS_HEAD + VIBRATO + " .. whisper           A->A       Transcribe audio using whisper.cpp.\r\n"), true);
  assert.equal(hasWhisperFilter(FILTERS_HEAD + VIBRATO), false);
  assert.equal(hasWhisperFilter(FILTERS_HEAD + " .. afake             A->A       Not the whisper filter.\r\n"), false);
  assert.equal(hasWhisperFilter(""), false);
});

// ---- Shared preview/export math ----
const shared = require("../renderer/shared");

check("captions: short bursts split a cue by words and cover its time exactly", () => {
  const bursts = shared.captionBursts({ a: 10, b: 14, text: "um dois três quatro cinco seis" }, 4);
  assert.deepEqual(bursts.map((x) => x.text), ["um dois três quatro", "cinco seis"]);
  assert.equal(bursts[0].a, 10);
  assert.ok(Math.abs(bursts[bursts.length - 1].b - 14) < 1e-9);
  assert.deepEqual(shared.captionBursts({ a: 0, b: 1, text: "frase inteira" }, 0).map((x) => x.text), ["frase inteira"]);
  assert.deepEqual(shared.captionBursts({ a: 0, b: 1, text: "  " }, 4), []);
});

check("captions: the export's sliced .srt uses the same bursts the preview shows", () => {
  const { sliceSrt } = require("../src/media").__test;
  const srt = "﻿1\n00:00:10,000 --> 00:00:14,000\num dois três quatro cinco seis\n";
  const out = sliceSrt(srt, 9, 20, shared.SHORT_CAPTION_WORDS);
  assert.ok(out.includes("um dois três quatro") && out.includes("cinco seis"), out);
  assert.ok(out.includes("00:00:01,000 -->"), "cue shifted to the clip start");
});

check("caption fixes: a corrected cue keeps its timing, an erased one is left out", () => {
  const cues = [{ start: 1, end: 2.5, text: "a gente esporta" }, { start: 2.5, end: 4, text: "hã" }, { start: 4, end: 6, text: "fim" }];
  const fixes = { [shared.cueKey(cues[0])]: "a gente\n exporta ",[shared.cueKey(cues[1])]: "  " };
  assert.deepEqual(shared.correctedCues(cues, fixes), [{ start: 1, end: 2.5, text: "a gente exporta" }, cues[2]]);
  assert.equal(cues[0].text, "a gente esporta", "the transcript itself is untouched");
  assert.deepEqual(shared.correctedCues(cues, {}), cues);
  assert.deepEqual(shared.correctedCues(cues, { "9|10": "outra" }), cues, "a fix for another cue changes nothing");
});

check("caption fixes: the export slices cues given as data like an .srt file", () => {
  const { sliceSrt } = require("../src/media").__test;
  const { cuesToSrt } = require("../src/media");
  const srt = cuesToSrt([{ start: 10, end: 12.5, text: "Lasca exporta" }, { start: 13, end: 14, text: "fim" }]);
  assert.equal(srt, "1\n00:00:10,000 --> 00:00:12,500\nLasca exporta\n\n2\n00:00:13,000 --> 00:00:14,000\nfim\n");
  const out = sliceSrt(srt, 9, 13.5, 0);
  assert.ok(out.includes("00:00:01,000 --> 00:00:03,500\nLasca exporta") && out.includes("00:00:04,000 --> 00:00:04,500\nfim"), out);
});

// A loudness track (dB every 10 ms) that is quiet except in the given [a, b] stretches (seconds).
const loudTrack = (seconds, loud) => Float32Array.from({ length: seconds * 100 }, (_, i) => (loud.some(([a, b]) => i / 100 >= a && i / 100 < b) ? -20 : -60));

check("palavra por palavra: speech is found in a cue; dips inside a word are bridged, blips dropped", () => {
  const { speechOf } = require("../src/words");
  const db = loudTrack(6, [[1.2, 1.8], [1.84, 2.4], [2.9, 3.6], [3.8, 3.82]]);
  assert.deepEqual(speechOf(db, 1, 4), [[1.2, 2.4], [2.9, 3.6]]);
  assert.deepEqual(speechOf(loudTrack(3, []), 1, 2), [[1, 2]], "no contrast: the whole cue");
  assert.deepEqual(speechOf(db, 2, 2), []);
});

check("palavra por palavra: a cue edge that misses the pause between sentences moves to it", () => {
  const { speechOf } = require("../src/words");
  // Sentence one 0.8–2.6 s, sentence two from 3.2 s; Whisper cut at 1.0 (late) and 3.4 (inside "two").
  const db = loudTrack(6, [[0.8, 1.5], [1.8, 2.6], [3.2, 4.5]]);
  assert.deepEqual(speechOf(db, 1.0, 3.4), [[0.8, 1.5], [1.8, 2.6]]);
  assert.deepEqual(speechOf(db, 3.4, 5), [[3.2, 4.5]]);
});

check("palavra por palavra: words meet at pauses, and share a stretch by syllables", () => {
  const w = shared.wordTimes("Olá, tudo bem com você?", 0, 4, [[0.2, 0.8], [1.2, 3.0]]);
  assert.deepEqual(w.map((x) => x.text), ["Olá,", "tudo", "bem", "com", "você?"]);
  assert.deepEqual([w[0].a, w[0].b], [0.2, 0.8], "the first stretch is \"Olá,\"");
  assert.equal(w[1].a, 1.2);
  assert.equal(w[4].b, 3);
  for (let i = 1; i < w.length; i++) assert.ok(w[i].a >= w[i - 1].b - 1e-9 && w[i].b > w[i].a, JSON.stringify(w));
  assert.ok(w[1].b - w[1].a > w[2].b - w[2].a, "two syllables take longer than one");
  // A breath before the speech gets no word.
  const b = shared.wordTimes("vamos começar agora", 0, 4, [[0.1, 0.15], [1, 3]]);
  assert.equal(b[0].a, 1);
  // Without speech stretches the words share the cue; empty text has no words.
  const plain = shared.wordTimes("um dois", 2, 4, undefined);
  assert.deepEqual([plain[0].a, plain[1].b], [2, 4]);
  assert.deepEqual(shared.wordTimes("  ", 0, 1, [[0, 1]]), []);
  assert.equal(shared.syllables("trezentas"), 3);
  assert.equal(shared.syllables("300"), 4.5);
});

check("palavra por palavra: a cue with no length (Whisper gave start = end) keeps its words at that instant", () => {
  // From a real 1-hour episode: this cue made wordTimes call itself forever (RangeError) and the download failed.
  for (const speech of [[], undefined, [[509.2, 509.2]]]) {
    const w = shared.wordTimes("Nossa, com ansiedade.", 509.2, 509.2, speech);
    assert.deepEqual(w.map((x) => [x.text, x.a, x.b]), [["Nossa,", 509.2, 509.2], ["com", 509.2, 509.2], ["ansiedade.", 509.2, 509.2]]);
  }
  const cues = [{ start: 508, end: 509.2, text: "Olha só.", speech: [[508, 509]] }, { start: 509.2, end: 509.2, text: "Nossa, com ansiedade.", speech: [] }];
  assert.equal(shared.sentences(cues).flatMap((s) => s.words).length, 5);
  assert.equal(shared.wordTimes("um dois", 3, Infinity, null).length, 2, "a time that isn't a number doesn't loop either");
  // Saved beside a video, that sentence still gets a caption that lasts (no "00:08:29,200 --> 00:08:29,200").
  const base = path.join(UNIT_CACHE, "sem-duracao");
  const files = require("../src/whisper").saveTranscript(base, cues);
  const srt = fs.readFileSync(files.srt, "utf8");
  for (const f of Object.values(files)) fs.rmSync(f); // the cache is checked for leftovers below
  assert.match(srt, /00:08:29,200 --> 00:08:29,210\r?\nNossa, com ansiedade\./);
});

check("palavra por palavra: a corrected text is timed over the same speech, with no markup", () => {
  const cue = { start: 0, end: 3, text: "a gente esporta", speech: [[0.5, 2.5]] };
  const [fixed] = shared.correctedCues([cue], { [shared.cueKey(cue)]: "Lasca {exporta} <cortes>" });
  assert.deepEqual(fixed.speech, cue.speech);
  const w = shared.wordTimes(fixed.text, fixed.start, fixed.end, fixed.speech);
  assert.deepEqual(w.map((x) => x.text), ["Lasca", "exporta", "cortes"]);
  assert.deepEqual([w[0].a, w[2].b], [0.5, 2.5]);
});

check("palavra por palavra: groups of up to 3 words, cut at punctuation and pauses", () => {
  const cues = [
    { start: 0, end: 4, text: "um dois três quatro cinco. seis", speech: [[0, 3]] },
    { start: 4, end: 8, text: "sete oito", speech: [[6, 7]] },
  ];
  const groups = shared.wordGroups(cues);
  assert.deepEqual(groups.map((g) => g.words.map((w) => w.text).join(" ")), ["um dois três", "quatro cinco.", "seis", "sete oito"]);
  for (let i = 1; i < groups.length; i++) assert.ok(groups[i].a >= groups[i - 1].b - 1e-9, "groups never overlap");
  assert.ok(groups[2].b < 6, "a long pause clears the screen");
  const at = shared.wordCaptionAt(groups, (groups[0].words[1].a + groups[0].words[1].b) / 2);
  assert.deepEqual(at, { words: ["um", "dois", "três"], on: 1 });
  assert.equal(shared.wordCaptionAt(groups, 5), null);
  assert.equal(shared.hasWordTiming(cues), true);
  assert.equal(shared.hasWordTiming([{ start: 0, end: 1, text: "antiga" }]), false);
});

check("palavra por palavra: the export's .srt highlights the same word the preview does", () => {
  const { wordSrt } = require("../src/media").__test;
  const cues = [{ start: 10, end: 14, text: "Olá, sejam bem-vindos ao podcast", speech: [[10.2, 10.7], [11, 13.5]] }];
  const srt = wordSrt(cues, 9, 20);
  const events = srt.trim().split("\n\n").map((b) => {
    const [, time, text] = b.split("\n");
    const [a, z] = time.split(" --> ").map((t) => { const [h, m, s] = t.replace(",", ".").split(":").map(Number); return h * 3600 + m * 60 + s + 9; });
    return { a, z, text };
  });
  assert.equal(events.length, 5, srt);
  const groups = shared.wordGroups(cues);
  for (let t = 10; t < 14; t += 0.01) {
    const ev = events.find((e) => t >= e.a + 1e-6 && t < e.z - 1e-6);
    const pre = shared.wordCaptionAt(groups, t);
    if (!ev || !pre) { assert.ok(!pre || events.some((e) => Math.abs(e.a - t) < 0.002 || Math.abs(e.z - t) < 0.002), `t=${t}`); continue; }
    const lit = ev.text.match(new RegExp(`<font color="${shared.WORD_HIGHLIGHT}">([^<]+)</font>`))[1];
    assert.equal(lit, pre.words[pre.on], `t=${t.toFixed(2)}`);
    assert.equal(ev.text.replace(/<[^>]+>/g, ""), pre.words.join(" "));
  }
  assert.ok(srt.startsWith("1\n00:00:01,200 --> "), "shifted to the clip start");
  assert.equal(wordSrt(cues, 0, 5), "\n", "nothing outside the clip");
});

// ---------- Transcript and captions (renderer/captions.js, ticket 34) ----------
{
  const C = require("../renderer/captions");
  const said = require("./lib/speech").speech(["Olá a todos.", "Hoje o tema é sono.", "Vamos lá."]); // 0–3.5, 4–7.5, 8–11.5
  const plain = said.map(({ start, end, text }) => ({ start, end, text })); // saved before word timing existed
  const small = { srtPath: "a.srt", cues: said, model: "small", language: "pt" };
  const old = { srtPath: "a.srt", cues: plain }; // saved before the model was recorded

  check("legendas: each transcription keeps its own corrections; the spoken cues have them", () => {
    assert.equal(C.key(small), "small|pt");
    assert.equal(C.key(old), "");
    const corrections = { "small|pt": { "4|7.5": "Hoje o tema é o sono." }, "base|pt": { "0|3.5": "Oi." } };
    assert.deepEqual(C.spoken(small, corrections).map((q) => q.text), ["Olá a todos.", "Hoje o tema é o sono.", "Vamos lá."]);
    assert.deepEqual(C.spoken(null, corrections), []);
    assert.equal(C.note(small, corrections), ", com 1 correção sua");
    assert.equal(C.note(small, { "small|pt": { "0|3.5": "a", "8|11.5": "b" } }), ", com 2 correções suas");
    assert.equal(C.note(small, {}), "");
  });

  check("legendas: a correction is stored as one clean line; the Whisper's own text or null removes it", () => {
    const one = C.fix(small, {}, "4|7.5", "  Hoje o tema\n é o sono. ");
    assert.deepEqual(one, { "small|pt": { "4|7.5": "Hoje o tema é o sono." } });
    assert.deepEqual(C.fix(small, one, "0|3.5", ""), { "small|pt": { "4|7.5": "Hoje o tema é o sono.", "0|3.5": "" } }, "apagada");
    assert.deepEqual(C.fix(small, one, "4|7.5", "Hoje o tema é sono."), {}, "igual ao Whisper: sai, e a transcrição sem correções também");
    assert.deepEqual(C.fix(small, { ...one, "base|pt": { "0|3.5": "Oi." } }, "4|7.5", null), { "base|pt": { "0|3.5": "Oi." } });
    assert.equal(C.fix(small, one, "99|100", "x"), null, "fala que não existe");
    assert.deepEqual(one, { "small|pt": { "4|7.5": "Hoje o tema é o sono." } }, "não muda o que recebeu");
  });

  check("legendas: a new transcription adopts an old project's corrections when the cues match; others wait, with a note", () => {
    const fixes = { "": { "4|7.5": "Hoje o tema é o sono." } };
    assert.deepEqual(C.arrive(old, fixes, small), { corrections: { "small|pt": { "4|7.5": "Hoje o tema é o sono." } }, note: "" });
    const other = { ...small, cues: said.map((q, i) => (i === 1 ? { ...q, text: "Hoje o tema é solo." } : q)) };
    const kept = C.arrive(old, fixes, other);
    assert.deepEqual(kept.corrections, fixes, "falas diferentes: as correções esperam");
    assert.equal(kept.note, " A correção da transcrição anterior (outro modelo ou idioma) não vale nesta, mas continua guardada: volta se você gerar as legendas de novo com aquele modelo e idioma.");
    const own = { ...fixes, "small|pt": { "0|3.5": "Oi." } };
    const taken = C.arrive(old, own, small);
    assert.deepEqual(taken.corrections, own, "a transcrição nova já tem as suas: as antigas não as substituem");
    assert.match(taken.note, /^ A correção da transcrição anterior/);
    const base = { ...small, model: "base" };
    const two = { "small|pt": { "0|3.5": "a", "8|11.5": "b" } };
    assert.equal(C.arrive(small, two, base).note, " As 2 correções da transcrição anterior (outro modelo ou idioma) não valem nesta, mas continuam guardadas: voltam se você gerar as legendas de novo com aquele modelo e idioma.");
    assert.deepEqual(C.arrive(small, two, small), { corrections: two, note: "" }, "a mesma transcrição de novo");
    assert.deepEqual(C.arrive(null, {}, small), { corrections: {}, note: "" });
  });

  check("legendas: a reopened project keeps only a well-formed transcript, corrections and caption choice", () => {
    assert.deepEqual(C.restore({ transcript: small, corrections: { "small|pt": { "0|3.5": "Oi.", bad: 3 }, junk: [1], empty: { x: null } }, caption: { source: "auto" } }),
      { transcript: small, corrections: { "small|pt": { "0|3.5": "Oi." } }, caption: { source: "auto" } });
    assert.deepEqual(C.restore({ transcript: { cues: said, srtPath: "a.srt", model: 3 }, caption: { source: "file", srtFile: "D:/l.srt" } }),
      { transcript: { srtPath: "a.srt", cues: said }, corrections: {}, caption: { source: "file", srtFile: "D:/l.srt" } }, "sem modelo válido");
    assert.deepEqual(C.restore({ transcript: { cues: "x" }, caption: { source: "auto" } }), { transcript: null, corrections: {}, caption: null }, "auto sem transcrição");
    assert.deepEqual(C.restore({ caption: { source: "file" } }).caption, null, "arquivo sem caminho");
    assert.deepEqual(C.restore({ caption: { source: "none" } }).caption, { source: "none" });
    assert.deepEqual(C.restore({}), { transcript: null, corrections: {}, caption: null });
  });

  check("legendas: a project saves the transcript, the corrections and the caption choice, and reopens the same", () => {
    const fixes = { "small|pt": { "0|3.5": "Oi." }, "": { "4|7.5": "x" } };
    const saved = C.save({ captionSource: "auto", srtFile: "D:/l.srt" }, { ...small, extra: 1 }, fixes);
    assert.deepEqual(saved, { transcript: small, corrections: fixes, caption: { source: "auto" } }, "só os campos da transcrição");
    assert.deepEqual(C.restore(JSON.parse(JSON.stringify(saved))), saved);
    assert.deepEqual(C.save({ captionSource: "file", srtFile: "D:/l.srt" }, null, {}), { transcript: null, corrections: {}, caption: { source: "file", srtFile: "D:/l.srt" } });
    assert.deepEqual(JSON.parse(JSON.stringify(C.save({ captionSource: "none" }, old, {}))).transcript, old, "sem modelo, sem os campos dele");
  });

  check("legendas: what the export burns in, and the 'Palavra por palavra' warning", () => {
    const fixes = { "small|pt": { "0|3.5": "Oi." } };
    const set = (captionSource, captionStyle = "palavras", srtFile = "D:/l.srt") => ({ captionSource, captionStyle, srtFile });
    assert.deepEqual(C.burned(set("auto"), small, fixes).cues.map((q) => q.text), ["Oi.", "Hoje o tema é sono.", "Vamos lá."]);
    assert.deepEqual(C.burned(set("auto"), null, fixes), {});
    assert.deepEqual(C.burned(set("file"), small, fixes), { srtPath: "D:/l.srt" });
    assert.deepEqual(C.burned(set("none"), small, fixes), {});
    assert.equal(C.warning(set("auto"), small), "", "com o tempo das palavras");
    assert.equal(C.warning(set("auto", "curtas"), old), "", "outro estilo");
    assert.equal(C.warning(set("none"), old), "", "sem legenda");
    assert.equal(C.warning(set("file"), small), "Um arquivo .srt não tem o tempo de cada palavra: a legenda sai como \"Curtas\".");
    assert.match(C.warning(set("auto"), old), /^Esta transcrição é antiga e só tem o tempo de cada frase\./);
    assert.equal(C.words(set("auto"), small), true);
    assert.equal(C.words(set("auto"), old), false);
    assert.equal(C.words(set("file"), small), false);
    assert.equal(shared.wordsApply("palavras", said), true);
    assert.equal(shared.wordsApply("curtas", said), false);
  });
}

// ---------- A format that takes the whole width (ticket 42) ----------
{
  const { followTrack, cropWidth } = require("../src/faces");
  const { speakerTrack } = require("../src/speakers");
  const det = { cuts: [], samples: Array.from({ length: 20 }, (_, i) => ({ t: i / 4, faces: [[0.4, 0.2, 0.1, 0.2, 1]] })) };
  const whole = cropWidth({ width: 1920, height: 1080 }, 16 / 9), narrow = cropWidth({ width: 1920, height: 1080 }, 9 / 16);

  check("largura inteira: a track says when the format leaves no room to move, face or no face", () => {
    assert.equal(followTrack(det, 0, 5, whole).fullWidth, true);
    assert.equal(followTrack(det, 0, 5, narrow).fullWidth, false);
    assert.equal(followTrack({ cuts: [], samples: [] }, 0, 5, whole).fullWidth, true);
    assert.equal(speakerTrack(det, [], 0, 5, whole).fullWidth, true);
    assert.equal(speakerTrack(det, [], 0, 5, narrow).fullWidth, false);
  });
}

// ---------- The exported file's name (ticket 41) ----------
{
  const { fileNames, safeName } = require("../renderer/export");
  const ep164 = "Reciclagem e Impacto Social _ Podcast de Exemplo _ Ep. #164";

  check("nome do arquivo: an episode's name stays whole, with the clip's number or title and the format", () => {
    assert.equal(fileNames(ep164, [{ title: "" }], "16:9")[0], `${ep164} - corte 01 - 16x9.mp4`);
    assert.equal(fileNames(ep164, [{ title: "O que é reciclável" }], "9:16")[0], `${ep164} - O que é reciclável - 9x16.mp4`);
    assert.equal(fileNames("???", [{ title: "" }], "9:16")[0], "video - corte 01 - 9x16.mp4");
  });

  check("nome do arquivo: clips with the same title don't overwrite each other", () => {
    assert.deepEqual(fileNames("Ep", [{ title: "Tema" }, { title: "Outro" }, { title: "Tema" }, { title: "" }], "9:16"),
      ["Ep - Tema - 9x16.mp4", "Ep - Outro - 9x16.mp4", "Ep - Tema (2) - 9x16.mp4", "Ep - corte 04 - 9x16.mp4"]);
  });

  check("nome do arquivo: a clip keeps its card's number when the clips before it stay out", () => {
    const { job } = require("../renderer/export");
    const cards = [1, 2, 3].map((id) => ({ id, start: id, end: id + 1, title: "", hook: null, hookOn: false }));
    const sent = job("D:/Ep.mp4", [cards[1], cards[2]], { aspect: "16:9" }, {}, cards);
    assert.deepEqual(fileNames("Ep", sent.clips, "16:9"), ["Ep - corte 02 - 16x9.mp4", "Ep - corte 03 - 16x9.mp4"]);
  });

  check("nome do arquivo: a long name ends at a whole word, with nothing left hanging", () => {
    const long = `${"palavra ".repeat(11)}quase _ ${"x".repeat(20)}`;
    const cut = safeName(long, 100);
    assert.ok(cut.length <= 100);
    assert.match(cut, /palavra quase$/, "termina numa palavra inteira, sem o separador solto");
    assert.equal(safeName("x".repeat(70), 60), "x".repeat(60), "uma palavra só é cortada no limite");
    assert.equal(safeName('a<b>:c"/d|e?f*', 60), "abcdef");
    assert.equal(safeName("Fim com ponto.", 60), "Fim com ponto", "o Windows recusa nome terminado em ponto");
    assert.equal(safeName("Tema —", 60), "Tema");
  });
}

// ---------- "Criar parte 2" (ticket 38) ----------
{
  const Clip = require("../renderer/clip");
  const said = require("./lib/speech").speech(Array.from({ length: 30 }, (_, i) => `Fala número ${i}.`));
  const ctx = { cues: said, duration: 120 };

  check("parte 2: starts where the clip ends, same length, pulled to a natural end", () => {
    const { start, end } = Clip.nextPart(Clip.create(1, 10, 30), ctx);
    assert.equal(start, 30);
    assert.equal(end, 51.9, "50 s cai em plena fala; ela termina em 51,5 s, e o corte deixa o respiro depois dela");
  });

  check("parte 2: stops at the end of the video, and is refused with too little video left", () => {
    assert.equal(Clip.nextPart(Clip.create(1, 90, 110), { cues: [], duration: 120 }).end, 120);
    assert.equal(Clip.nextPart(Clip.create(1, 95, 115.5), { cues: said, duration: 120.5 }).end, 120.5, "o fim do vídeo não é puxado de volta para uma pausa");
    assert.equal(Clip.nextPart(Clip.create(1, 90, 118), { cues: [], duration: 120 }).toast, "Não há vídeo suficiente depois deste corte.");
    assert.equal(Clip.nextPart(Clip.create(1, 90, 117), { cues: [], duration: 120 }).start, 117, "o corte mínimo ainda cabe");
  });

  check("parte 2: takes the look and the hashtags, not the description or the hook, and is a manual clip", () => {
    const c = Clip.create(1, 10, 30, { title: "Tailândia", description: "d", hashtags: "#a", framing: "manual", focus: 0.2, swap: true, rank: 1, score: 0.9, source: "local", rating: "gostei", hook: { start: 12, end: 14 }, hookOn: true });
    const { start, end, extra } = Clip.nextPart(c, ctx);
    const part = Clip.create(2, start, end, extra);
    assert.deepEqual([part.title, part.hashtags, part.framing, part.focus, part.swap], ["Tailândia · Parte 2", "#a", "manual", 0.2, true]);
    assert.deepEqual([c.part, part.description, part.hook, part.hookOn, part.rating, part.score, part.manual, part.part], [1, "", null, false, null, null, true, 2]);
    assert.equal(part.rank, undefined);
    assert.equal(part.reason, "Continuação de 0:10 – 0:30");
    assert.equal(c.title, "Tailândia", "o corte original não muda");
  });

  check("parte 2: part 2 makes part 3, the title changes its number, and it fits the title's limit", () => {
    const second = Clip.create(2, 30, 50, { title: "Tailândia · Parte 2", part: 2 });
    const { extra } = Clip.nextPart(second, ctx);
    assert.deepEqual([extra.part, extra.title], [3, "Tailândia · Parte 3"]);
    assert.equal(Clip.nextPart(Clip.create(1, 10, 30), ctx).extra.title, "", "sem título, continua sem");
    assert.equal(Clip.nextPart(Clip.create(1, 10, 30, { title: "   " }), ctx).extra.title, "", "só espaços não é título");
    assert.equal(Clip.nextPart(Clip.create(2, 30, 50, { title: "Tema · Parte 2 ", part: 2 }), ctx).extra.title, "Tema · Parte 3");
    assert.equal(Clip.nextPart(Clip.create(1, 10, 30, { title: "x".repeat(80) }), ctx).extra.title.length, 80);
  });
}

// ---------- The hook's own captions (ticket 37) ----------
{
  const shared = require("../renderer/shared");
  const { clipCaptions } = require("../src/media").__test;
  const said = require("./lib/speech").speech(["Tudo era reciclável. Noventa por cento. E a gente seguiu falando disso.", "Depois veio outra fala."], { every: 8, talk: 7 });
  const words = shared.wordTimes(said[0].text, said[0].start, said[0].end, said[0].speech);
  const hook = { start: words[1].a, end: words[5].b }; // "era reciclável. Noventa por cento."
  const whole = { start: 0, end: 15 };

  check("hook captions: a line cut by the hook keeps only the words said in it, at both ends", () => {
    const [q, ...rest] = shared.cuesInHook(said, hook);
    assert.deepEqual(rest, []);
    assert.equal(q.text, "era reciclável. Noventa por cento.");
    assert.deepEqual([q.start, q.end], [words[1].a, words[5].b]);
    assert.ok(q.speech.every(([a, b]) => a >= q.start && b <= q.end), "a fala medida fica dentro do trecho");
  });

  check("hook captions: a line wholly inside the hook, or a transcript without word timing, stays as it is", () => {
    assert.deepEqual(shared.cuesInHook(said, { start: 0, end: 7 }), [said[0]]);
    const plain = [{ start: 0, end: 4, text: "Sem tempo de palavra." }, { start: 4, end: 8, text: "Outra linha." }];
    assert.deepEqual(shared.cuesInHook(plain, { start: 0, end: 4 }), [plain[0]]);
    assert.deepEqual(shared.cuesInHook(plain, { start: 2.5, end: 3.5 }), [plain[0]], "sem tempo de palavra, a linha que o gancho toca fica inteira");
  });

  for (const captionStyle of ["curtas", "frases", "palavras"]) {
    check(`hook captions: "${captionStyle}" has none of the words outside the hook`, () => {
      const srt = clipCaptions({ captionStyle, cues: said }, whole, hook);
      assert.match(srt, /reciclável/);
      assert.match(srt, /cento/);
      assert.doesNotMatch(srt, /Tudo|gente|seguiu|Depois/);
      assert.doesNotMatch(srt, /cento\. E\b/);
      assert.match(clipCaptions({ captionStyle, cues: said }, whole), /gente/, "o corte continua com tudo");
    });
  }

  check("hook captions: a caption file is left as it is", () => {
    const file = path.join(UNIT_CACHE, "arquivo.srt");
    fs.writeFileSync(file, "1\n00:00:00,000 --> 00:00:07,000\nTudo era reciclável\n");
    assert.match(clipCaptions({ captionStyle: "frases", srtPath: file }, whole, hook), /Tudo era reciclável/);
    fs.rmSync(file);
  });
}

// ---------- The saved project (renderer/project.js, ticket 35) ----------
{
  check("projeto: picked clips come best first, manual ones after them in time order", () => {
    const at = (id, start, rank) => ({ id, start, ...(rank === undefined ? {} : { rank }) });
    assert.deepEqual(Clip.order([at(1, 50), at(2, 30, 2), at(3, 10), at(4, 90, 1), at(5, 20, 2)]).map((c) => c.id), [4, 5, 2, 3, 1]);
  });

  const P = require("../renderer/project");
  const cues = require("./lib/speech").speech(["Olá a todos.", "Hoje o tema é sono."]);
  const transcript = { srtPath: "a.srt", cues, model: "small", language: "pt" };

  check("projeto: a clip is saved with every field except what is recalculated when the video opens", () => {
    const clip = {
      ...Clip.create(7, 10, 30, { title: "Sono", rank: 1 }), novo: "um campo que nenhum código conhece",
      thumb: "data:x", status: "done", error: "e", output: "D:/c.mp4", exportedLook: "{}", track: [1], trackKey: "k", faces: { done: true },
    };
    const page = { clips: [clip], selected: 7, analysis: { loudness: [1], cuts: [] }, transcript, corrections: {}, settings: { captionSource: "auto" } };
    const saved = P.data(page);
    const kept = { ...clip };
    for (const k of ["thumb", "status", "error", "output", "exportedLook", "track", "trackKey", "faces"]) delete kept[k];
    assert.deepEqual(saved, { clips: [kept], selected: 7, analysis: page.analysis, transcript, corrections: {}, caption: { source: "auto" } });
    assert.equal(saved.clips[0].novo, "um campo que nenhum código conhece");
    assert.equal(clip.thumb, "data:x", "não muda o corte da página");
  });

  check("projeto: a reopened project keeps the valid clips, their ids, the selection and a well-formed analysis", () => {
    const saved = {
      clips: [
        { id: 4, start: 40, end: 60, title: "Manual" },
        { id: 9, start: 10, end: 30, rank: 1, novo: 1, thumb: "data:x" },
        { start: 70, end: 80 }, // saved before ids existed
        { id: null, start: 85, end: 90 }, // a NaN id, as JSON writes it
        { id: 2, start: 5, end: 5 }, { start: "1", end: 9 }, null, "x", { id: 3, start: 1, end: Infinity },
      ],
      selected: 4, analysis: { loudness: [1, 2], cuts: [3], extra: 1 }, transcript, corrections: {}, caption: { source: "auto" },
    };
    const back = P.restore(JSON.parse(JSON.stringify(saved)), 1);
    assert.deepEqual(back.clips.map((c) => [c.id, c.start]), [[9, 10], [4, 40], [10, 70], [11, 85]], "o melhor primeiro; os sem id continuam do maior");
    assert.equal(back.nextId, 12);
    assert.equal(back.clips[0].novo, 1);
    assert.equal(back.clips[0].thumb, null, "o recalculado volta vazio");
    assert.equal(back.clips[1].framing, "rosto", "o que não foi salvo volta com o padrão");
    assert.equal(back.selected, 4);
    assert.deepEqual(back.analysis, { loudness: [1, 2], cuts: [3] });
    assert.deepEqual([back.transcript, back.corrections, back.caption], [transcript, {}, { source: "auto" }]);
    assert.equal(P.restore({ clips: [{ id: 2, start: 0, end: 9 }] }, 20).nextId, 20, "nunca volta atrás");
    const gone = P.restore({ clips: [{ id: 1, start: 0, end: 9 }], selected: 8, analysis: { loudness: [1] } }, 1);
    assert.equal(gone.selected, 1, "a seleção que sumiu vai para o primeiro");
    assert.equal(gone.analysis, null, "análise malformada");
    assert.deepEqual(P.restore({}, 1), { clips: [], selected: null, analysis: null, nextId: 1, transcript: null, corrections: {}, caption: null });
  });

  // ---------- Gostei e não gostei (ticket 36) ----------
  const LascaExport = require("../renderer/export");
  const rate = (c, rating) => Clip.edit(c, { type: "rate", rating }, {}).clip;

  check("avaliação: a clip starts unrated; a click marks, the same one unmarks, the other one switches", () => {
    const c = Clip.create(1, 10, 30);
    assert.deepEqual([c.rating, c.ratingWhy], [null, ""]);
    const liked = rate(c, "gostei");
    assert.equal(liked.rating, "gostei");
    assert.equal(rate(liked, "gostei").rating, null, "o mesmo botão tira");
    assert.equal(rate(liked, "nao-gostei").rating, "nao-gostei", "o outro troca");
  });

  check("avaliação: the reason belongs to the rating: it goes when the rating changes or comes off", () => {
    const c = Clip.edit(rate(Clip.create(1, 10, 30), "gostei"), { type: "setRatingWhy", why: "abre forte" }, {}).clip;
    assert.equal(c.ratingWhy, "abre forte");
    assert.equal(rate(c, "nao-gostei").ratingWhy, "");
    assert.equal(rate(c, "gostei").ratingWhy, "");
  });

  check("avaliação: rating leaves the exported video alone: same look, no stale mark, nothing in the job", () => {
    const settings = { aspect: "9:16", quality: "rapida", outputDir: "D:/s", captionStyle: "curtas" };
    const c = { ...Clip.create(1, 10, 30, { description: "d" }), status: "done", thumb: "data:x" };
    const { clip, stale } = Clip.edit(c, { type: "rate", rating: "gostei" }, {});
    assert.deepEqual(stale, { thumb: false, track: false, export: false });
    assert.equal(clip.status, "done");
    const why = Clip.edit(clip, { type: "setRatingWhy", why: "abre forte" }, {}).clip;
    assert.equal(LascaExport.look(why, settings, {}), LascaExport.look(c, settings, {}));
    const sent = JSON.stringify(LascaExport.job("v.mp4", [why], settings, {}, [why]));
    assert.ok(!sent.includes("gostei") && !sent.includes("abre forte"), "nem o vídeo nem o .txt recebem a avaliação");
  });

  check("avaliação: the rating and its reason survive moving an edge, and come back with the project", () => {
    const ctx = { cues: [], duration: 100 };
    const moved = Clip.edit(Clip.edit(rate(Clip.create(3, 10, 30), "gostei"), { type: "setRatingWhy", why: "abre forte" }, {}).clip, { type: "moveEdge", edge: "end", t: 40, free: true }, ctx).clip;
    assert.deepEqual([moved.end, moved.rating, moved.ratingWhy], [40, "gostei", "abre forte"]);
    const saved = P.data({ clips: [moved], selected: 3, analysis: null, transcript: null, corrections: {}, settings: { captionSource: "none" } });
    const [back] = P.restore(JSON.parse(JSON.stringify(saved)), 1).clips;
    assert.deepEqual([back.rating, back.ratingWhy], ["gostei", "abre forte"]);
  });

  check("avaliação: a project saved before ratings existed opens unrated", () => {
    const [c] = P.restore({ clips: [{ id: 1, start: 0, end: 9 }] }, 1).clips;
    assert.deepEqual([c.rating, c.ratingWhy], [null, ""]);
    assert.deepEqual(P.rated({ clips: [{ id: 1, start: 0, end: 9 }] }), []);
  });

  check("avaliação: a new search keeps the rated clips out of its ranking and finds the rest as always", () => {
    const rated = { ...Clip.create(1, 10, 30, { rank: 2, source: "local" }), rating: "nao-gostei" };
    const manual = Clip.create(2, 200, 220, { manual: true });
    const old = Clip.create(3, 300, 320, { rank: 1, source: "local" });
    const found = [Clip.create(4, 20, 40, { rank: 1 }), Clip.create(5, 10, 30, { rank: 3 }), Clip.create(6, 100, 120, { rank: 2 })];
    assert.deepEqual(Clip.afterSearch([rated, manual, old], found).map((c) => c.id), [4, 6, 1, 2], "o achado por cima fica; o mesmo corte não entra de novo; o velho não avaliado sai");
    assert.deepEqual([rated.rank, rated.score], [null, null], "sem a posição da busca antiga");
  });

  check("avaliação: the listing for the answer key has the rated clips as they stand, in time order", () => {
    const project = { clips: [
      { id: 1, start: 300, end: 450.5, rating: "nao-gostei", ratingWhy: "explica demais", source: "ia" },
      { id: 2, start: 100, end: 270, rating: "gostei", ratingWhy: "", source: "local" },
      { id: 3, start: 500, end: 600, rating: "gostei", manual: true },
      { id: 4, start: 700, end: 800, rating: null, source: "local" },
      { id: 5, start: 900, end: 900, rating: "gostei" }, null,
    ] };
    assert.deepEqual(P.rated(project), [
      { start: 100, end: 270, duration: 170, source: "local", rating: "gostei", why: "" },
      { start: 300, end: 450.5, duration: 150.5, source: "ia", rating: "nao-gostei", why: "explica demais" },
      { start: 500, end: 600, duration: 100, source: "manual", rating: "gostei", why: "" },
    ]);
  });

  check("avaliação: scripts/avaliados.js lists each episode, reads a BOM and skips a broken file", () => {
    const dir = path.join(UNIT_CACHE, "projetos");
    fs.mkdirSync(dir);
    const clips = [{ start: 3661, end: 3700, rating: "gostei", ratingWhy: "abre forte", source: "local" }];
    fs.writeFileSync(path.join(dir, "a.json"), "\uFEFF" + JSON.stringify({ video: { path: "D:\\Lasca\\Baixados\\Ep 164.mp4" }, clips }));
    fs.writeFileSync(path.join(dir, "b.json"), JSON.stringify({ video: { path: "D:/x/Ep 1.mp4" }, clips: [{ start: 1, end: 9 }] }));
    fs.writeFileSync(path.join(dir, "c.corrompido.json"), "{");
    fs.writeFileSync(path.join(dir, "d.json"), "{");
    const run = (d) => require("node:child_process").spawnSync(process.execPath, [path.join(__dirname, "avaliados.js"), d], { encoding: "utf8" });
    const r = run(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "Ep 164.mp4\n  1:01:01 – 1:01:40  (0:39)  local  gostei  abre forte\n");
    fs.rmSync(path.join(dir, "a.json"));
    assert.equal(run(dir).stdout, "Nenhum corte avaliado ainda.\n");
    fs.rmSync(dir, { recursive: true });
  });

  check("projeto: the message when a video opens says what came back, or why it starts clean", () => {
    const page = (clips, analysis = null, t = null) => ({ clips: Array.from({ length: clips }, (_, i) => ({ id: i })), analysis, transcript: t });
    assert.deepEqual(P.notice("restored", page(2)), { text: "Projeto reaberto: 2 cortes como você deixou.", kind: "" });
    assert.deepEqual(P.notice("restored", page(1)), { text: "Projeto reaberto: 1 corte como você deixou.", kind: "" });
    assert.deepEqual(P.notice("restored", page(0, null, transcript)), { text: "Projeto reaberto como você deixou.", kind: "" });
    assert.equal(P.notice("restored", page(0)), null, "nada para mostrar");
    assert.equal(P.notice("new", page(0)), null);
    assert.deepEqual(P.notice("changed", page(0)), { text: "O arquivo deste vídeo mudou desde a última vez (tamanho ou data). Comecei um projeto novo.", kind: "error" });
    assert.deepEqual(P.notice("corrupt", page(0)), { text: "O projeto salvo deste vídeo estava danificado e não pôde ser lido. Comecei um projeto novo.", kind: "error" });
  });
}

// ---------- "Transcrever" (ticket 18) ----------

const transcriptCues = [
  { start: 0, end: 3, text: "Olá, tudo bem? Vamos", speech: [[0.2, 0.7], [1, 2.8]] },
  { start: 3, end: 5, text: "começar agora", speech: [[3.1, 4.2]] },
  { start: 8, end: 9, text: "depois da pausa", speech: [[8, 9]] },
];

check("transcrever: words in sentences, cut after . ! ? and before a long pause", () => {
  const s = shared.sentences(transcriptCues);
  assert.deepEqual(s.map((x) => x.words.map((w) => w.text).join(" ")), ["Olá, tudo bem?", "Vamos começar agora", "depois da pausa"]);
  assert.deepEqual([s[0].a, s[1].b, s[2].a], [0.2, 4.2, 8]);
  for (const x of s) for (const w of x.words) assert.ok(w.b > w.a && w.a >= x.a && w.b <= x.b, JSON.stringify(w));
  assert.deepEqual(shared.sentences([]), []);
});

check("transcrever: times read 0:01.24, and past an hour 1:02:03.45", () => {
  assert.equal(shared.clock(1.24), "0:01.24");
  assert.equal(shared.clock(75.5), "1:15.50");
  assert.equal(shared.clock(3723.454), "1:02:03.45");
  assert.equal(shared.clock(-1), "0:00.00");
  const text = shared.timedText(shared.sentences(transcriptCues.slice(0, 1)));
  assert.equal(text, "0:00.20 Olá,\n0:01.00 tudo\n0:01.67 bem?\n\n0:02.13 Vamos\n");
});

check("transcrever: .txt, sentence .srt and word .srt are saved beside the video", () => {
  const fs = require("node:fs"), path = require("node:path");
  const whisper = require("../src/whisper");
  const dir = path.join(__dirname, "..", "cache", `unit-check-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const files = whisper.saveBeside(path.join(dir, "episódio 1.mp4"), transcriptCues);
    assert.deepEqual(Object.values(files).map((f) => path.basename(f)), ["episódio 1.txt", "episódio 1.srt", "episódio 1.palavras.srt"]);
    const sents = shared.sentences(transcriptCues);
    assert.equal(fs.readFileSync(files.txt, "utf8"), shared.timedText(sents));
    const bySentence = whisper.parseSrt(fs.readFileSync(files.srt, "utf8"));
    assert.deepEqual(bySentence.map((q) => q.text), ["Olá, tudo bem?", "Vamos começar agora", "depois da pausa"]);
    assert.deepEqual([bySentence[0].start, bySentence[0].end], [0.2, sents[0].b]);
    const byWord = whisper.parseSrt(fs.readFileSync(files.words, "utf8"));
    assert.equal(byWord.length, 9);
    byWord.forEach((q, i) => {
      const w = sents.flatMap((x) => x.words)[i];
      assert.equal(q.text, w.text);
      assert.ok(Math.abs(q.start - w.a) < 0.001 && q.end > q.start, JSON.stringify(q));
      if (i) assert.ok(q.start >= byWord[i - 1].end - 0.001, "words never overlap");
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// yt-dlp's real messages, per case of ticket 10. "local" ones were printed by yt-dlp 2026.10.26 on this
// computer against a local server, a closed port and an unknown host; the others are the texts of
// yt-dlp's extractors (YouTube, Instagram, Facebook, Vimeo, Twitch) and its geo restriction error.
const YTDLP_ERRORS = {
  notFound: [
    "ERROR: [generic] 404: Unable to download webpage: HTTP Error 404: Not Found (caused by <HTTPError 404: Not Found>)", // local
    "ERROR: [youtube:truncated_id] abc: Incomplete YouTube ID abc. URL https://www.youtube.com/watch?v=abc looks truncated.", // local
    "ERROR: [youtube] xxxxxxxxxxx: Video unavailable. This content isn’t available.",
  ],
  private: [
    "ERROR: [youtube] dQw4w9WgXcQ: Private video. Sign in if you've been granted access to this video. Use --cookies-from-browser or --cookies for the authentication. See  https://github.com/yt-dlp/yt-dlp/wiki/FAQ#how-do-i-pass-cookies-to-yt-dlp  for how to manually pass cookies",
    "ERROR: [youtube] dQw4w9WgXcQ: Video unavailable. This video is private",
    "ERROR: [Instagram] C1x: This content isn't available because it is private",
  ],
  removed: [
    "ERROR: [youtube] dQw4w9WgXcQ: Video unavailable. This video has been removed by the uploader",
    "ERROR: [youtube] dQw4w9WgXcQ: Video unavailable. This video is no longer available because the YouTube account associated with this video has been terminated.",
  ],
  login: [
    "ERROR: [youtube] dQw4w9WgXcQ: Sign in to confirm your age. This video may be inappropriate for some users. Use --cookies-from-browser or --cookies for the authentication.",
    "ERROR: [youtube] dQw4w9WgXcQ: Join this channel to get access to members-only content like this video, and other exclusive perks.",
    "ERROR: [Instagram] C1x: Requested content is not available, rate-limit reached or login required. Use --cookies, --cookies-from-browser, --username and --password, --netrc-cmd, or --netrc (instagram) to provide account credentials.",
    "ERROR: [facebook] 1234567890: This video is only available for registered users. Use --cookies, --cookies-from-browser, --username and --password, --netrc-cmd, or --netrc (facebook) to provide account credentials.",
    "ERROR: [vimeo] 123456: This video is protected by a password, use the --video-password option",
  ],
  bot: ["ERROR: [youtube] dQw4w9WgXcQ: Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies for the authentication."],
  unsupported: ["WARNING: [generic] Falling back on generic information extractor\nERROR: Unsupported URL: http://127.0.0.1:54241/pagina"], // local
  offline: [
    "ERROR: [generic] video: Unable to download webpage: HTTPConnection(host='127.0.0.1', port=9): Failed to establish a new connection: [WinError 10061] Nenhuma conexão pôde ser feita porque a máquina de destino as recusou ativamente (caused by TransportError(\"HTTPConnection(host='127.0.0.1', port=9): Failed to establish a new connection: [WinError 10061] Nenhuma conexão pôde ser feita porque a máquina de destino as recusou ativamente\"))", // local
    "ERROR: [generic] video: Unable to download webpage: HTTPConnection(host='nada.invalid', port=80): Failed to resolve 'nada.invalid' ([Errno 11001] getaddrinfo failed) (caused by TransportError(\"HTTPConnection(host='nada.invalid', port=80): Failed to resolve 'nada.invalid' ([Errno 11001] getaddrinfo failed)\"))", // local
    "ERROR: [generic] video: Unable to download webpage: The read operation timed out (caused by TransportError('The read operation timed out'))",
  ],
  geo: [
    "ERROR: [youtube] dQw4w9WgXcQ: The uploader has not made this video available in your country. You might want to use a VPN or a proxy server (with --proxy) to workaround.",
    "ERROR: [generic] video: This video is not available from your location due to geo restriction. You might want to use a VPN or a proxy server (with --proxy) to workaround.",
    "ERROR: [generic] 451: Unable to download webpage: HTTP Error 451: Unavailable For Legal Reasons (caused by <HTTPError 451: Unavailable For Legal Reasons>)", // local
  ],
  liveNotStarted: [
    "ERROR: [youtube] dQw4w9WgXcQ: This live event will begin in 3 hours.",
    "ERROR: [youtube] dQw4w9WgXcQ: Premieres in 2 hours",
  ],
  live: ["ERROR: [youtube] dQw4w9WgXcQ: This live stream recording is not available."],
  notLive: ["ERROR: [twitch:stream] canal: The channel is not currently live"],
  rateLimit: ["ERROR: [Instagram] C1x: Unable to download webpage: HTTP Error 429: Too Many Requests (caused by <HTTPError 429: Too Many Requests>)"],
  forbidden: ["ERROR: [generic] 403: Unable to download webpage: HTTP Error 403: Forbidden (caused by <HTTPError 403: Forbidden>)"], // local
  unknown: [
    "ERROR: [generic] video: Unable to download webpage: HTTP Error 500: Internal Server Error (caused by <HTTPError 500: Internal Server Error>)",
    "ERROR: [facebook] 1234567890: Cannot parse data; please report this issue on  https://github.com/yt-dlp/yt-dlp/issues?q= , filling out the appropriate issue template. Confirm you are on the latest version using  yt-dlp -U",
    "WARNING: algo\nERROR: something new",
  ],
};
const YTDLP_PT = {
  notFound: "Não encontrei essa página", private: "post é privado", removed: "foi removido", login: "exige login",
  bot: "não é um robô", unsupported: "não é de um site suportado", offline: "Confira a internet", geo: "bloqueado na sua região",
  liveNotStarted: "ainda não começou", live: "ainda não terminou", notLive: "não está ao vivo agora", rateLimit: "limitou os downloads",
  forbidden: "erro 403", unknown: "não reconheci o motivo",
};

check("baixar: each yt-dlp error becomes its own message in Portuguese, with the original kept", () => {
  const { cleanError } = require("../src/downloader");
  const seen = new Map();
  for (const [kind, raws] of Object.entries(YTDLP_ERRORS)) {
    for (const raw of raws) {
      const [msg, detail, ...rest] = cleanError(raw).split("\n\n");
      assert.ok(msg.includes(YTDLP_PT[kind]), `${kind}: ${raw} → ${msg}`);
      assert.equal(detail, raw.split("\n").pop().replace(/^ERROR:\s*/, ""));
      assert.equal(rest.length, 0);
      seen.set(msg, kind);
    }
  }
  assert.equal(new Set(seen.values()).size, Object.keys(YTDLP_ERRORS).length, "one message per case");
  // Something that isn't yt-dlp's (no ERROR line) still shows the generic message, with the text kept.
  assert.equal(cleanError("yt-dlp saiu com código 1"), "O download falhou, e não reconheci o motivo. Veja os detalhes e tente de novo.\n\nyt-dlp saiu com código 1");
});

check("baixador: an error of an old Baixador suggests updating it; the others don't", () => {
  const { cleanError } = require("../src/downloader");
  const old = [
    YTDLP_ERRORS.unknown[1], // "Confirm you are on the latest version using yt-dlp -U"
    "ERROR: [youtube] dQw4w9WgXcQ: Requested format is not available. Use --list-formats for a list of available formats",
    "ERROR: [Instagram] C1x: Unable to extract shared data; please report this issue on  https://github.com/yt-dlp/yt-dlp/issues?q= , filling out the appropriate issue template.",
  ];
  for (const raw of old) {
    const [installed, detail] = cleanError(raw, true).split("\n\n");
    assert.match(installed, /desatualizado: clique em "Atualizar o baixador"/, raw);
    assert.equal(detail, raw.replace(/^ERROR:\s*/, ""));
    assert.match(cleanError(raw, false).split("\n\n")[0], /winget upgrade yt-dlp\.yt-dlp/, raw);
  }
  for (const raws of [YTDLP_ERRORS.notFound, YTDLP_ERRORS.private, YTDLP_ERRORS.offline, YTDLP_ERRORS.login]) {
    for (const raw of raws) assert.doesNotMatch(cleanError(raw, true), /Atualizar o baixador/, raw);
  }
});

checkAsync("baixador: versions compare as dates; the installer's copy goes to Lasca\\Dados unless the one there is as new", async () => {
  const { newerVersion, prepareCopy } = require("../src/downloader");
  assert.ok(newerVersion("2026.10.30", "2026.10.26"));
  assert.ok(newerVersion("2026.10.26.1", "2026.10.26"));
  assert.ok(newerVersion("2027.01.02", "2026.12.31"));
  assert.ok(!newerVersion("2026.10.26", "2026.10.26"));
  assert.ok(!newerVersion("2026.09.30", "2026.10.26"));

  fs.mkdirSync(UNIT_CACHE, { recursive: true });
  const dir = fs.mkdtempSync(path.join(UNIT_CACHE, "baixador-"));
  try {
    const bundled = path.join(dir, "ferramentas", "yt-dlp.exe");
    const copy = path.join(dir, "Dados", "ferramentas", "yt-dlp.exe");
    fs.mkdirSync(path.dirname(bundled));
    const versions = new Map();
    const versionOf = async (exe) => {
      const v = versions.get(fs.readFileSync(exe, "utf8"));
      if (!v) throw new Error("não roda");
      return v;
    };
    const install = (content, v) => { fs.writeFileSync(bundled, content); versions.set(content, v); };

    install("instalador 1", "2026.10.26");
    await prepareCopy(bundled, copy, versionOf);
    assert.equal(fs.readFileSync(copy, "utf8"), "instalador 1", "first run: copied");

    fs.writeFileSync(copy, "atualizado"); versions.set("atualizado", "2026.11.15");
    install("instalador 2", "2026.11.01");
    await prepareCopy(bundled, copy, versionOf);
    assert.equal(fs.readFileSync(copy, "utf8"), "atualizado", "an older installer doesn't take the updated copy back");

    install("instalador 3", "2026.12.01");
    await prepareCopy(bundled, copy, versionOf);
    assert.equal(fs.readFileSync(copy, "utf8"), "instalador 3", "a newer installer replaces it");

    fs.writeFileSync(copy, "quebrado");
    await prepareCopy(bundled, copy, versionOf);
    assert.equal(fs.readFileSync(copy, "utf8"), "instalador 3", "a copy that doesn't run is replaced");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

check("baixar: a live stream still going stops with the live message; a recorded one goes on", () => {
  const { liveError } = require("../src/downloader");
  const [msg, detail] = liveError({ live_status: "is_live", is_live: true, webpage_url: "https://www.youtube.com/watch?v=x" }).split("\n\n");
  assert.match(msg, /ainda não terminou/);
  assert.match(detail, /youtube\.com\/watch\?v=x.*is_live/);
  for (const meta of [null, {}, { live_status: "was_live", is_live: false }, { live_status: "not_live" }, { live_status: "post_live" }]) assert.equal(liveError(meta), null);
});

check("duas pessoas: halves are even and add up to the frame; seam is even", () => {
  for (const a of Object.values(shared.ASPECTS)) {
    const [top, bottom] = shared.halfHeights(a.h);
    assert.equal(top % 2, 0);
    assert.equal(bottom % 2, 0);
    assert.equal(top + bottom, a.h);
    assert.equal(shared.seamHeight(a.h) % 2, 0);
  }
});

// ---------- "Quem fala" (ticket 11) ----------
const speakers = require("../src/speakers");
const { followTrack: follow } = require("../src/faces");
// Two people seated at 0.3 and 0.7 for 30 s (one shot), and Light-ASD-like scores per 0.25 s bin:
// +3 while speaking, -3 otherwise.
const seated = { samples: samplesOf(100, 130, () => [face(0.3), face(0.7)]), cuts: [] };
const binsOf = (who) => [0, 1].map((k) => Array.from({ length: 120 }, (_, i) => (who(i * 0.25) === k ? 3 : -3)));
const scoresOf = (who) => [{ people: [0.3, 0.7], bins: binsOf(who) }];
const turnsOf = (tr) => tr.shots.flatMap((s) => s.turns);

check("quem fala: the crop goes to the speaker and moves when the other one starts", () => {
  const tr = speakers.speakerTrack(seated, scoresOf((t) => (t < 12 ? 0 : 1)), 100, 130, cropW);
  const turns = turnsOf(tr);
  assert.deepEqual(turns.map((t) => t.x), [0.3, 0.7]);
  assert.ok(Math.abs(turns[1].start - 12) <= 0.75, `troca em ${turns[1].start}s`);
  assert.ok(Math.abs(centreOf(focusAt(tr, 5)) - 0.3) < 0.02 && Math.abs(centreOf(focusAt(tr, 20)) - 0.7) < 0.02);
});

check("quem fala: an \"aham\" or a laugh under a second long doesn't move the crop", () => {
  const who = (t) => (t >= 20 && t < 20.75) || (t >= 25 && t < 25.5) ? 0 : t < 12 ? 0 : 1;
  assert.deepEqual(turnsOf(speakers.speakerTrack(seated, scoresOf(who), 100, 130, cropW)).map((t) => t.x), [0.3, 0.7]);
});

check("quem fala: the pan to the new speaker is smooth and moves never come closer than GAP", () => {
  const tr = speakers.speakerTrack(seated, scoresOf((t) => Math.floor(t / 1.5) % 2), 100, 130, cropW); // turns every 1.5 s
  const turns = turnsOf(tr);
  for (let i = 1; i < turns.length; i++) assert.ok(turns[i].start - turns[i - 1].start >= speakers.GAP - 1e-6, `${turns[i - 1].start} → ${turns[i].start}`);
  const one = speakers.speakerTrack(seated, scoresOf((t) => (t < 12 ? 0 : 1)), 100, 130, cropW);
  const at = turnsOf(one)[1].start, a = focusAt(one, at), b = focusAt(one, at + speakers.TRANSITION);
  const mid = focusAt(one, at + speakers.TRANSITION / 2);
  assert.ok(mid > Math.min(a, b) + 0.05 && mid < Math.max(a, b) - 0.05, `meio da transição: ${a} ${mid} ${b}`);
});

check("quem fala: a correction picks the face for its stretch only, and \"automatic\" undoes it", () => {
  const scores = scoresOf((t) => (t < 12 ? 0 : 1));
  const tr = speakers.speakerTrack(seated, scores, 100, 130, cropW, [{ a: 115, b: 122, x: 0.31 }]);
  const turns = turnsOf(tr);
  const fixed = turns.find((t) => t.manual);
  assert.deepEqual([fixed.start, fixed.end, fixed.x], [15, 22, 0.3]);
  assert.equal(turns.filter((t) => t.manual).length, 1);
  assert.equal(turns.find((t) => t.start <= 13 && t.end > 13).x, 0.7, "antes da correção, a da direita");
  assert.ok(Math.abs(centreOf(focusAt(tr, 18)) - 0.3) < 0.02, "corrigido para a esquerda");
  assert.ok(Math.abs(centreOf(focusAt(tr, 25)) - 0.7) < 0.02, "fora da correção continua automático");
  assert.deepEqual(turnsOf(speakers.speakerTrack(seated, scores, 100, 130, cropW, [])).map((t) => t.x), [0.3, 0.7]);
});

check("quem fala: with one person visible it is exactly \"Seguir o rosto\"", () => {
  const alone = { samples: samplesOf(0, 20, (t) => [face(0.62 + 0.002 * t)]), cuts: [] };
  const tr = speakers.speakerTrack(alone, [null], 0, 20, cropW);
  assert.deepEqual(tr.shots[0].points, follow(alone, 0, 20, cropW).shots[0].points);
  assert.equal(tr.maxPeople, 1);
  assert.equal(turnsOf(tr).length, 1);
});

check("quem fala: the FFmpeg crop expression equals the preview path at every frame, ramps included", () => {
  const twoShots = { samples: [...seated.samples, ...samplesOf(130, 140, () => [face(0.5)])], cuts: [130] };
  const tr = speakers.speakerTrack(twoShots, [...scoresOf((t) => (t < 12 ? 0 : t < 21 ? 1 : 0)), null], 100, 140, cropW, [{ a: 125, b: 128, x: 0.7 }]);
  const expr = trackExpr(tr);
  for (let f = 0; f < 40 * 30; f++) assert.ok(Math.abs(ffEval(expr, f / 30) - focusAt(tr, f / 30)) < 1e-3, `quadro ${f}`);
});

check("quem fala: MFCC equals python_speech_features (the model's training features)", () => {
  const x = Int16Array.from({ length: 3200 }, (_, i) => Math.round(3000 * Math.sin((2 * Math.PI * 440 * i) / 16000) + 1000 * Math.sin((2 * Math.PI * 1000 * i) / 16000)));
  const { data, frames } = speakers.mfcc(x);
  assert.equal(frames, 19);
  // Frame 3 as printed by python_speech_features.mfcc(x, 16000, numcep=13, winlen=0.025, winstep=0.010).
  const ref = [17.5452, 21.0521, -5.9536, -23.9844, -22.0006, -10.049, -6.6759, -17.535, -23.0953, -7.663, 22.3122, 39.263, 28.1827];
  ref.forEach((v, c) => assert.ok(Math.abs(data[3 * 13 + c] - v) < 1e-3, `c${c}: ${data[3 * 13 + c]} vs ${v}`));
});

check("visual: the app's yellow is the exported highlight, and the page loads nothing from the internet", () => {
  const fs = require("node:fs"), path = require("node:path");
  const dir = path.join(__dirname, "..", "renderer");
  const css = fs.readFileSync(path.join(dir, "styles.css"), "utf8");
  assert.equal(css.match(/--amarelo-giz:\s*(#[0-9a-f]{6})/i)[1].toLowerCase(), shared.WORD_HIGHLIGHT.toLowerCase());
  const html = fs.readFileSync(path.join(dir, "index.html"), "utf8");
  assert.ok(!/(src|href|url)\s*[=(]\s*["']?https?:/i.test(html + css), "nenhum endereço da internet no HTML e no CSS");
  for (const url of css.match(/url\("[^"]+"\)/g)) assert.ok(fs.existsSync(path.join(dir, url.slice(5, -2))), url);
  assert.ok(fs.existsSync(path.join(dir, "fonts", "OFL.txt")), "a licença da fonte fica ao lado dela");
});

// ---------- Busca local (ticket 26) ----------

const moments = require("../renderer/moments");
// A video of `seconds` at an even -20 dB, with cues as [start, end, text].
const flat = (seconds) => new Array(seconds).fill(-20);
const said = (list) => list.map(([start, end, text]) => ({ start, end, text }));
// Two stretches of the same length and energy that only differ in how they start.
const twoStarts = (first, second) => said([
  [0, 5, first], [5, 10, "Ela foi lá e voltou cedo."], [10, 15, "Ninguém viu nada de estranho."], [15, 20, "Ficou tudo bem no fim."],
  [40, 45, second], [45, 50, "Ela foi lá e voltou cedo."], [50, 55, "Ninguém viu nada de estranho."], [55, 60, "Ficou tudo bem no fim."],
]);
const localRange = { minLength: 15, maxLength: 20, count: 1 };

check("busca local: cues are joined into whole sentences, and a long pause ends one", () => {
  const p = moments.__test.phrases(said([[0, 2, "Então eu fui"], [2, 4, "até lá."], [4, 6, "E voltei"], [9, 11, "sem nada."]]));
  assert.deepEqual(p.map((x) => [x.start, x.end, x.text]), [[0, 4, "Então eu fui até lá."], [4, 6, "E voltei"], [9, 11, "sem nada."]]);
});

check("busca local: a stretch that starts with a question beats one that starts mid-story", () => {
  const [h] = moments.pick(flat(70), [], { ...localRange, cues: twoStarts("Mas aí ele foi embora.", "Você já pensou em largar tudo?"), language: "pt" });
  assert.equal(h.start, 40);
  assert.match(h.reason, /Começa com pergunta/i);
  assert.equal(h.rank, 1);
});

check("busca local: a hook expression or a number at the start counts, in Portuguese", () => {
  const [a] = moments.pick(flat(70), [], { ...localRange, cues: twoStarts("Isso ficou ali parado.", "O problema é que ninguém conta."), language: "pt" });
  assert.equal(a.start, 40);
  assert.match(a.reason, /Começa com "o problema é"/i);
  const [b] = moments.pick(flat(70), [], { ...localRange, cues: twoStarts("Ele ficou ali parado.", "Foram 300 dias sem parar."), language: "pt" });
  assert.equal(b.start, 40);
  assert.match(b.reason, /Número na primeira frase/i);
});

check("busca local: the word lists only apply to Portuguese; 'auto' tells by the words", () => {
  const cues = twoStarts("O cachorro é que ninguém conta.", "O problema é que ninguém conta.");
  const [en] = moments.pick(flat(70), [], { ...localRange, cues, language: "en" });
  assert.doesNotMatch(en.reason, /problema/i);
  const [auto] = moments.pick(flat(70), [], { ...localRange, cues, language: "auto" });
  assert.match(auto.reason, /Começa com "o problema é"/i);
  // In English the question mark still counts.
  const [q] = moments.pick(flat(70), [], { ...localRange, cues: twoStarts("And then he left.", "Have you ever quit everything?"), language: "en" });
  assert.equal(q.start, 40);
});

check("busca local: strong opinion words count", () => {
  const cues = twoStarts("Ela chegou ali cedo.", "Ela chegou ali cedo.");
  cues[5].text = "Eu nunca vi uma coisa tão absurda, sinceramente.";
  const [h] = moments.pick(flat(70), [], { ...localRange, cues, language: "pt" });
  assert.ok(h.start >= 40 && h.start <= 45, `${h.start}: o trecho com a opinião`);
  assert.match(h.reason, /Opinião forte/i);
});

check("busca local: a loud moment nobody speaks over reads as a laugh", () => {
  const loud = flat(70);
  loud[52] = loud[53] = 0; // nobody speaks at 52-54 s in the second stretch
  const cues = twoStarts("Ela chegou ali cedo.", "Ela chegou ali cedo.").map((c) => (c.start === 50 ? { ...c, end: 52 } : c));
  const [h] = moments.pick(loud, [], { ...localRange, cues, language: "pt" });
  assert.ok(h.start >= 40 && h.start <= 45, `${h.start}: o trecho com a risada`);
  assert.match(h.reason, new RegExp(`Risada aos 0:${String(52 - h.start).padStart(2, "0")}`, "i"));
});

check("busca local: clips start and end on whole sentences, within the range, best first by rank", () => {
  const lines = Array.from({ length: 60 }, (_, i) => [i * 5, i * 5 + 4.6, i % 7 === 0 ? `Por que isso acontece ${i}?` : `Frase número ${i} sobre o tema.`]);
  const cues = said(lines);
  const res = moments.pick(flat(300), [], { minLength: 20, maxLength: 45, count: 4, cues, language: "pt" });
  assert.equal(res.length, 4);
  const starts = new Set(cues.map((c) => c.start)), ends = new Set(cues.map((c) => c.end));
  res.forEach((h, i) => {
    assert.ok(starts.has(h.start) && ends.has(h.end), `${h.start}-${h.end} nas bordas das frases`);
    assert.ok(h.end - h.start >= 20 && h.end - h.start <= 45, `${h.end - h.start} s dentro da faixa`);
    if (i) assert.ok(h.start >= res[i - 1].end, "em ordem de tempo, sem sobrepor");
    assert.ok(h.reason, "com motivo");
  });
  assert.deepEqual(res.map((h) => h.rank).sort(), [1, 2, 3, 4]);
  assert.equal(Math.max(...res.map((h) => h.score)), res.find((h) => h.rank === 1).score);
});

check("busca local: without speech, or without a sentence that fits, it picks by the sound alone", () => {
  const loud = flat(120).map((v, i) => (i >= 60 && i < 80 ? -5 : v));
  for (const cues of [[], said([[0, 100, "Uma frase só, longa demais para caber."]])]) {
    const res = moments.pick(loud, [], { minLength: 10, maxLength: 30, count: 2, cues, language: "pt" });
    assert.ok(res.length >= 1);
    const best = res.find((h) => h.rank === 1);
    assert.ok(best.start < 80 && best.end > 60, "o trecho alto");
    assert.equal(best.reason, "Pico de energia no áudio");
  }
});

// ---------- Planning "Encontrar momentos" (LascaMoments.plan, ticket 32) ----------
{
  const { plan } = moments;
  // 20 sentences, each 3.5 s of speech then 0.5 s of pause, so each ends naturally 0.4 s after it stops.
  const talk = require("./lib/speech").speech(Array.from({ length: 20 }, (_, i) => `Frase número ${i} sobre o tema.`));
  const base = { loudness: Array(80).fill(-20), cuts: [], cues: talk, language: "pt", options: { minLength: 10, maxLength: 30, count: 3 }, duration: 80, note: "" };
  const aiClip = (start, end, rank, extra = {}) => ({ start, end, rank, reason: `motivo ${rank}`, hook: null, title: `T${rank}`, description: `d${rank}`, hashtags: `#h${rank}`, ...extra });

  check("momentos: without the AI, the local search's clips, best first, with how they were found", () => {
    const p = plan({ ...base, note: " A transcrição falhou." });
    assert.ok(p.clips.length === 3 && p.clips.every((c) => c.source === "local" && c.reason), JSON.stringify(p.clips));
    assert.deepEqual(p.clips.map((c) => c.rank), p.clips.map((_, i) => i + 1));
    assert.equal(p.message, "3 momentos encontrados pela fala e energia do áudio, do melhor para o pior. A transcrição falhou.");
    assert.equal(p.kind, "");
    const sound = plan({ ...base, cues: [] });
    assert.match(sound.message, /pela energia do áudio, do melhor para o pior\.$/);
  });

  check("momentos: the AI's clips end at a natural end, never past the next clip or before the hook, scored by rank", () => {
    const ai = { clips: [aiClip(8, 26, 1, { hook: { start: 12, end: 15.5 } }), aiClip(24, 40, 2)], cost: 0.004 };
    const p = plan({ ...base, ai });
    // Clip 1 ends where sentence 5 stops (23.5 s) plus the breath, before clip 2 starts at 24 s; clip 2 at sentence 9's.
    assert.deepEqual(p.clips.map((c) => [c.start, c.end, c.score, c.source]), [[8, 23.9, 1, "ia"], [24, 39.9, 0.5, "ia"]]);
    assert.deepEqual([p.clips[0].hookAi, p.clips[0].title, p.clips[0].description, p.clips[0].hashtags, p.clips[0].reason], [{ start: 12, end: 15.5 }, "T1", "d1", "#h1", "motivo 1"]);
    assert.equal(p.message, "A IA escolheu 2 cortes, do melhor para o pior (menos de US$ 0,01).");
    assert.equal(plan({ ...base, ai: { ...ai, cost: 0.123 } }).message, "A IA escolheu 2 cortes, do melhor para o pior (cerca de US$ 0,12).");
    const late = plan({ ...base, ai: { clips: [aiClip(8, 20, 1, { hook: { start: 20, end: 23.5 } })], cost: 0 } });
    assert.equal(late.clips[0].end, 23.9, "o fim não corta a frase do gancho");
    assert.equal(plan({ ...base, duration: 23.7, ai: { clips: [aiClip(8, 23.7, 1)], cost: 0 } }).clips[0].end, 23.7, "nem passa do vídeo");
  });

  check("momentos: the AI finds nothing, or fails and the local search stands in, or the video is too short", () => {
    const none = plan({ ...base, ai: { clips: [], cost: 0.002 } });
    assert.deepEqual([none.clips, none.message, none.kind], [[], "A IA não encontrou trechos que funcionem sozinhos. Tente uma faixa de duração maior.", ""]);
    const failed = plan({ ...base, aiError: "A chave foi recusada." });
    assert.ok(failed.clips.length === 3 && failed.clips.every((c) => c.source === "local"));
    assert.deepEqual([failed.message, failed.kind], ["A IA falhou: A chave foi recusada. Usei a análise local da fala e energia do áudio.", "error"]);
    const short = plan({ ...base, loudness: Array(2).fill(-20), duration: 2, cues: [], note: " A transcrição falhou." });
    assert.deepEqual([short.clips, short.message], [[], "Não encontrei trechos — o vídeo pode ser curto demais para essa duração. A transcrição falhou."]);
  });
}

// ---------- Long jobs and cancelling (src/jobs.js, ticket 33) ----------
{
  const jobs = require("../src/jobs");
  checkAsync("trabalhos: a new job in a slot cancels the one before, whose end can't clear the new one", async () => {
    const slot = jobs.slot();
    let sigA, endA, sigB, endB;
    const a = slot.run((s) => { sigA = s; return new Promise((r) => { endA = r; }); });
    const b = slot.run((s) => { sigB = s; return new Promise((r) => { endB = r; }); });
    assert.deepEqual([sigA.aborted, sigB.aborted], [true, false], "o novo cancela o anterior");
    endA("a");
    assert.equal(await a, "a");
    slot.cancel();
    assert.equal(sigB.aborted, true, "o fim do anterior não tirou o novo da vaga");
    endB("b");
    assert.equal(await b, "b");
  });
  checkAsync("trabalhos: a job that ends leaves its slot, also when it fails; cancelling an empty slot does nothing", async () => {
    const slot = jobs.slot();
    let done, failed;
    await slot.run(async (s) => { done = s; });
    slot.cancel();
    assert.equal(done.aborted, false, "o que terminou não é cancelado depois");
    await assert.rejects(slot.run(async (s) => { failed = s; throw new Error("deu errado"); }), /deu errado/);
    slot.cancel();
    assert.equal(failed.aborted, false);
  });
  check("trabalhos: the cancel error carries the text the page recognises", () => {
    assert.equal(jobs.canceled().message, "Cancelado");
  });
}

// ---------- "Só transcrever" (ticket 22) ----------

checkAsync("só transcrever: the same link, model and language comes from the cache, with no download", async () => {
  const whisper = require("../src/whisper");
  const crypto = require("node:crypto");
  const url = "https://exemplo.invalid/episodio";
  const id = crypto.createHash("sha1").update(`link|${whisper.linkKey(url)}|base|pt`).digest("hex").slice(0, 16);
  fs.writeFileSync(path.join(UNIT_CACHE, `${id}.link.json`), "\uFEFF" + JSON.stringify({ meta: { title: "Episódio" }, cues: transcriptCues }));
  let fetched = 0;
  const fetchAudio = async () => { fetched++; throw new Error("não devia baixar"); };
  const r = await whisper.transcribeLink(url, { model: "base", language: "pt" }, fetchAudio, () => {});
  assert.equal(fetched, 0);
  assert.equal(r.cached, true);
  assert.deepEqual(r.cues, transcriptCues);
  assert.equal(r.meta.title, "Episódio");
  // Another model is another transcript: it downloads.
  await assert.rejects(whisper.transcribeLink(url, { model: "small", language: "pt" }, fetchAudio, () => {}), /não devia baixar/);
  assert.equal(fetched, 1);
});

check("só transcrever: links of the same video share one cache key; other videos don't", () => {
  const { linkKey } = require("../src/whisper");
  const same = (links) => assert.equal(new Set(links.map(linkKey)).size, 1, links.join(" | "));
  same([
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "https://youtu.be/dQw4w9WgXcQ?si=abc123", "https://youtube.com/watch?v=dQw4w9WgXcQ",
    "https://m.youtube.com/watch?v=dQw4w9WgXcQ&t=42s&list=PL1&pp=x", "https://www.youtube.com/shorts/dQw4w9WgXcQ", "https://www.youtube.com/live/dQw4w9WgXcQ?feature=share",
    "https://music.youtube.com/watch?v=dQw4w9WgXcQ", "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ", "  https://youtu.be/dQw4w9WgXcQ  ",
  ]);
  same(["https://vimeo.com/123456/", "https://www.vimeo.com/123456?utm_source=x&fbclid=y#t=10", "http://vimeo.com/123456"]);
  same(["https://site.com/v?b=2&a=1", "https://site.com/v?a=1&b=2&utm_medium=social"]);
  const different = ["https://youtu.be/dQw4w9WgXcQ", "https://youtu.be/aaaaaaaaaaa", "https://vimeo.com/123456", "https://vimeo.com/654321", "https://site.com/v?a=1", "https://site.com/v?a=2"];
  assert.equal(new Set(different.map(linkKey)).size, different.length);
  assert.equal(linkKey(" não é link "), "não é link");
});

checkAsync("só transcrever: the sound is deleted when the download fails or is cancelled", async () => {
  const whisper = require("../src/whisper");
  let dir = null;
  const cancelled = async (d) => {
    dir = d;
    fs.writeFileSync(path.join(d, "som.m4a"), "meio download");
    throw new Error("Cancelado");
  };
  await assert.rejects(whisper.transcribeLink("https://exemplo.invalid/outro", { model: "base", language: "pt" }, cancelled, () => {}), /Cancelado/);
  assert.ok(dir && path.dirname(dir) === UNIT_CACHE, "the sound goes inside cache/");
  assert.ok(!fs.existsSync(dir), "the temporary folder is gone");
  assert.deepEqual(fs.readdirSync(UNIT_CACHE).filter((f) => !/^[0-9a-f]{16}\.link\.json$|^filtros\.txt$/.test(f)), []);
});

// ---- Tirar um trecho do meio (ticket 45) ----
{
  const S = require("../renderer/shared");
  const X = require("../renderer/export");
  const base = (extra = {}) => ({ ...LascaClip.create(1, 20, 60, extra), status: "done", thumb: "data:jpg" });

  check("removed: the kept parts and the clip's length skip what was taken out", () => {
    const c = base({ removed: [{ start: 30, end: 35 }, { start: 50, end: 52 }] });
    assert.deepEqual(S.keptParts(c), [{ start: 20, end: 30 }, { start: 35, end: 50 }, { start: 52, end: 60 }]);
    assert.equal(S.clipLength(c), 33);
    assert.deepEqual(S.keptParts(LascaClip.create(2, 20, 60)), [{ start: 20, end: 60 }], "sem trecho tirado: o corte inteiro");
    assert.equal(S.clipLength({ start: 20, end: 60 }), 40, "um corte de projeto antigo, sem o campo");
  });

  check("removed: taking a stretch out makes the export stale but not the thumbnail or the face track", () => {
    const r = LascaClip.edit(base(), { type: "removeStretch", a: 30, b: 35, free: true }, clipCtx);
    assert.deepEqual(r.clip.removed, [{ start: 30, end: 35 }]);
    assert.deepEqual(r.stale, { thumb: false, track: false, export: true });
    assert.equal(r.clip.status, null);
    assert.deepEqual(base().removed, [], "um corte novo começa sem trecho tirado");
  });

  check("removed: marks given backwards are put in order; overlapping and touching stretches become one", () => {
    let c = LascaClip.edit(base(), { type: "removeStretch", a: 35, b: 30, free: true }, clipCtx).clip;
    assert.deepEqual(c.removed, [{ start: 30, end: 35 }]);
    c = LascaClip.edit(c, { type: "removeStretch", a: 34, b: 40, free: true }, clipCtx).clip;
    c = LascaClip.edit(c, { type: "removeStretch", a: 45, b: 48, free: true }, clipCtx).clip;
    assert.deepEqual(c.removed, [{ start: 30, end: 40 }, { start: 45, end: 48 }]);
    c = LascaClip.edit(c, { type: "removeStretch", a: 40, b: 45, free: true }, clipCtx).clip;
    assert.deepEqual(c.removed, [{ start: 30, end: 48 }]);
  });

  check("removed: a stretch is kept inside the clip; too short, outside or leaving under the minimum is refused", () => {
    const c = base();
    assert.deepEqual(LascaClip.edit(c, { type: "removeStretch", a: 10, b: 25, free: true }, clipCtx).clip.removed, [{ start: 20, end: 25 }], "cortado na borda do corte");
    for (const [a, b, message] of [
      [30, 30.2, "Esse trecho é curto demais para tirar."],
      [62, 70, "O trecho precisa estar dentro do corte."],
      [21, 59, "Tirar esse trecho deixaria o corte curto demais."],
    ]) {
      const r = LascaClip.edit(c, { type: "removeStretch", a, b, free: true }, clipCtx);
      assert.deepEqual([r.clip.removed, r.stale.export, r.toast], [[], false, message], `${a}–${b}`);
    }
  });

  check("removed: the start of a stretch is pulled to a natural end like 'Fim aqui', unless free", () => {
    const talk = require("./lib/speech").speech(Array.from({ length: 6 }, (_, i) => `Frase número ${i}.`), { every: 10, talk: 9 }); // …, 20–29, 30–39, …
    const ctx = { ...clipCtx, cues: talk };
    const pulled = LascaClip.edit(base(), { type: "removeStretch", a: 30.5, b: 36 }, ctx).clip.removed[0];
    assert.equal(pulled.start, S.snapEnd(talk, 30.5), "o começo do trecho vai para onde a fala para");
    assert.ok(pulled.start < 30.5);
    assert.equal(pulled.end, 36, "o fim do trecho fica onde foi marcado");
    assert.equal(LascaClip.edit(base(), { type: "removeStretch", a: 30.5, b: 36, free: true }, ctx).clip.removed[0].start, 30.5);
  });

  check("removed: restoring a stretch gives it back; a wrong index changes nothing", () => {
    const c = base({ removed: [{ start: 30, end: 35 }, { start: 50, end: 52 }] });
    const r = LascaClip.edit(c, { type: "restoreStretch", index: 0 }, clipCtx);
    assert.deepEqual([r.clip.removed, r.stale.export], [[{ start: 50, end: 52 }], true]);
    assert.deepEqual(LascaClip.edit(c, { type: "restoreStretch", index: 5 }, clipCtx).stale.export, false);
  });

  check("removed: moving an edge cuts the stretches at the new edges and drops those left outside", () => {
    const c = base({ removed: [{ start: 30, end: 35 }, { start: 50, end: 55 }] });
    assert.deepEqual(LascaClip.edit(c, { type: "moveEdge", edge: "end", t: 52, free: true }, clipCtx).clip.removed, [{ start: 30, end: 35 }, { start: 50, end: 52 }]);
    assert.deepEqual(LascaClip.edit(c, { type: "moveEdge", edge: "end", t: 45, free: true }, clipCtx).clip.removed, [{ start: 30, end: 35 }], "um trecho que ficou fora do corte sai");
    assert.deepEqual(LascaClip.edit(c, { type: "moveEdge", edge: "start", t: 32, free: true }, clipCtx).clip.removed, [{ start: 32, end: 35 }, { start: 50, end: 55 }], "um trecho que atravessa a borda nova é cortado nela");
    assert.deepEqual(LascaClip.edit(c, { type: "moveEdge", edge: "end", t: 54, free: true }, clipCtx).clip.removed, [{ start: 30, end: 35 }, { start: 50, end: 54 }], "o que estava tirado continua tirado");
    assert.deepEqual(LascaClip.edit(c, { type: "moveEdge", edge: "start", t: 20.1, free: true }, clipCtx).clip.removed, c.removed, "longe da borda: nada muda");
  });

  check("removed: a hook phrase in a removed stretch can't open the clip; taking it out turns the hook off", () => {
    const c = base({ hook: { start: 31, end: 34 }, hookOn: true });
    assert.ok(S.activeHook(c));
    const r = LascaClip.edit(c, { type: "removeStretch", a: 30, b: 35, free: true }, clipCtx);
    assert.equal(r.clip.hookOn, false);
    assert.equal(S.activeHook(r.clip), null);
    assert.equal(S.exportHook(r.clip), null);
    assert.equal(r.toast, "O gancho foi desligado: a frase dele ficou fora do corte.");
    const elsewhere = LascaClip.edit(c, { type: "removeStretch", a: 40, b: 45, free: true }, clipCtx);
    assert.equal(elsewhere.clip.hookOn, true, "um trecho longe da frase não mexe no gancho");
  });

  check("removed: the hook fits the maximum by the clip's kept length", () => {
    const c = LascaClip.create(1, 20, 48, { hook: { start: 24, end: 27.8 }, removed: [{ start: 40, end: 46 }] });
    const on = LascaClip.edit(c, { type: "turnHookOn" }, clipCtx);
    assert.deepEqual([on.clip.hookOn, on.clip.end], [true, 48], "22 s que ficam + 3,8 s de gancho cabem em 30 s");
  });

  check("removed: what the clip shows includes the stretches taken out, so the export knows", () => {
    const c = base({ removed: [{ start: 30, end: 35 }] });
    assert.deepEqual(X.shown(c).removed, [{ start: 30, end: 35 }]);
    const job = X.job("v.mp4", [c], { aspect: "9:16" }, {}, [c]);
    assert.deepEqual(job.clips[0].removed, [{ start: 30, end: 35 }]);
  });
}

// ---- As peças da exportação (ticket 46) ----
{
  const S = require("../renderer/shared");
  const { END_FADE, SEAM_FADE, HOOK_FADE_IN } = S;
  // A piece of clip 20–60: source start and end, where it sits in the clip, hook or not, its fades.
  const piece = (start, end, fadeIn, fadeOut, hook = false) => ({ start, end, at: start - 20, hook, fadeIn, fadeOut });
  const pieces = (extra) => S.exportPieces({ start: 20, end: 60, ...extra });

  check("peças: a whole clip with no hook is one pass, faded out at the end", () => {
    assert.deepEqual(pieces({}), { onePass: true, pieces: [piece(20, 60, 0, END_FADE)] });
    assert.deepEqual(pieces({ removed: [] }), pieces({}), "um corte novo, com a lista vazia");
    assert.deepEqual(pieces({ hook: { start: 70, end: 75 } }), pieces({}), "um gancho fora do corte não é exportado");
  });

  check("peças: with a hook, the hook first and then the whole clip, faded at the seam", () => {
    assert.deepEqual(pieces({ hook: { start: 40, end: 45 } }), { onePass: false, pieces: [
      piece(40, 45, HOOK_FADE_IN, SEAM_FADE, true),
      piece(20, 60, SEAM_FADE, END_FADE),
    ] });
  });

  check("peças: a stretch taken out at the start, middle or end leaves its parts, never one pass", () => {
    // At an edge one part stays, but it isn't the whole clip: a single pass would export all of it (ticket 45).
    assert.deepEqual(pieces({ removed: [{ start: 20, end: 25 }] }), { onePass: false, pieces: [piece(25, 60, 0, END_FADE)] });
    assert.deepEqual(pieces({ removed: [{ start: 30, end: 35 }] }), { onePass: false, pieces: [piece(20, 30, 0, SEAM_FADE), piece(35, 60, SEAM_FADE, END_FADE)] });
    assert.deepEqual(pieces({ removed: [{ start: 55, end: 60 }] }), { onePass: false, pieces: [piece(20, 55, 0, END_FADE)] });
  });

  check("peças: several stretches; a seam fade never takes more than a quarter of a short part", () => {
    assert.deepEqual(pieces({ removed: [{ start: 20, end: 25 }, { start: 30, end: 35 }, { start: 35.2, end: 40 }, { start: 59.9, end: 60 }] }), { onePass: false, pieces: [
      piece(25, 30, 0, SEAM_FADE),
      piece(35, 35.2, (35.2 - 35) / 4, (35.2 - 35) / 4),
      piece(40, 59.9, SEAM_FADE, END_FADE),
    ] });
  });

  check("peças: a hook with stretches taken out comes first, then each part that stays", () => {
    assert.deepEqual(pieces({ hook: { start: 40, end: 42 }, removed: [{ start: 25, end: 35 }] }), { onePass: false, pieces: [
      piece(40, 42, HOOK_FADE_IN, SEAM_FADE, true),
      piece(20, 25, SEAM_FADE, SEAM_FADE),
      piece(35, 60, SEAM_FADE, END_FADE),
    ] });
  });

  check("peças: a last part shorter than the end fade fades over all of it", () => {
    const [, last] = pieces({ removed: [{ start: 30, end: 59.8 }] }).pieces;
    assert.equal(last.fadeOut.toFixed(3), "0.200");
  });
}

// ---- Volume igualado na exportação (ticket 47) ----
{
  const { LOUDNESS, loudnessGain, loudnessFilters, integratedLoudness } = require("../src/media").__test;

  check("volume: a quiet clip goes up and a loud one down to -14 LUFS, by a fixed gain", () => {
    assert.equal(LOUDNESS.target, -14);
    assert.equal(loudnessGain(-26), 12);
    assert.equal(loudnessGain(-7.5), -6.5);
    assert.equal(loudnessGain(-14), 0);
  });

  check("volume: silence or an unreadable measure gets no gain, a nearly silent clip at most the maximum", () => {
    for (const i of [-70, -Infinity, NaN, undefined]) assert.equal(loudnessGain(i), 0, String(i));
    assert.equal(loudnessGain(-60), LOUDNESS.maxGain);
    assert.ok(LOUDNESS.maxGain <= 24);
  });

  check("volume: the gain works in float, then a true-peak limiter under -1 dBTP, back to 48 kHz", () => {
    const f = loudnessFilters(5.2).split(",");
    assert.deepEqual(f.slice(0, 3), ["aresample=192000", "aformat=sample_fmts=fltp", "volume=5.20dB"], "o volume em float, a 4x a taxa");
    assert.match(f[3], /^alimiter=limit=-1\.5dB:level=false:/);
    assert.ok(LOUDNESS.ceiling < -1, "o AAC passa um pouco do teto, então ele fica abaixo de -1");
    assert.equal(f.at(-1), "aresample=48000");
    assert.match(loudnessFilters(-6.5), /volume=-6\.50dB/);
  });

  check("volume: the integrated loudness is read from ebur128's summary", () => {
    // The end of a real FFmpeg log (ebur128=framelog=quiet).
    const log = "[Parsed_ebur128_1 @ 000001] Summary:\n\n  Integrated loudness:\n    I:         -26.3 LUFS\n    Threshold: -36.5 LUFS\n\n  Loudness range:\n    LRA:         2.9 LU\n";
    assert.equal(integratedLoudness(log), -26.3);
    assert.equal(integratedLoudness(log.replace("-26.3", "-70.0")), -70);
    assert.ok(Number.isNaN(integratedLoudness("Error opening input")), "sem resumo");
    assert.equal(loudnessGain(integratedLoudness("")), 0);
  });
}

(async () => {
  for (const run of pending) await run();
  if (failed) {
    console.log(`\n${failed} verificação(ões) falharam`);
    process.exit(1);
  }
  console.log("\nunit-check: tudo certo");
})();
