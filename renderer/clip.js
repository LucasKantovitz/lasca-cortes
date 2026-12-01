// Editing a clip ("Corte", GLOSSARY.md): every change to what the exported video shows goes through
// edit(clip, intent, ctx), which changes nothing and returns the new clip, what went stale and the note
// for the user. Loaded by the page (window.LascaClip) and by the checks (require).
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./shared"), require("./export"));
  else root.LascaClip = factory(root.LascaShared, root.LascaExport);
})(typeof self !== "undefined" ? self : this, function (S, X) {
  "use strict";

  const MIN_CLIP = 3; // seconds: the shortest clip
  const TITLE_MAX = 80; // characters, as the card's field allows

  // A new clip. extra may carry saved fields (a reopened project) or the search's ones; a clip the AI
  // picked comes with the AI's phrase (hookAi) as its hook, off until the user turns it on.
  function create(id, start, end, extra = {}) {
    const hook = extra.hook === undefined ? extra.hookAi ?? null : extra.hook;
    return {
      id, start, end, part: 1, score: null, title: "", description: "", hashtags: "", focus: 0.5, enabled: true, thumb: null, status: null,
      framing: "rosto", track: null, trackKey: null, faces: null, // faces: null | { busy, progress } | { done, error }
      swap: false, // "Duas pessoas": the right-hand person on top
      speakers: [], // "Quem fala": the user's corrections, [{ a, b, x }]: source seconds and the chosen face's centre
      // "Gancho no início": hook = the phrase ({ start, end }, source seconds) suggested by the AI or picked
      // by the user; it opens the video only once the user turns it on (hookOn), never by default.
      // hookAuto: the phrase the Lasca suggested for a clip of the local search, with why ({ start, end, why }).
      // endBeforeHook: the clip's end before turning the hook on shortened it to fit the maximum.
      hook: null, hookAi: null, hookAuto: null, hookOn: false, endBeforeHook: null,
      // "Gostei" / "Não gostei" (ticket 36): "gostei", "nao-gostei" or null (not rated), and why, if the
      // user says. Material for the answer key (scripts/avaliados.js); the video doesn't show it.
      rating: null, ratingWhy: "",
      removed: [], // stretches taken out of the middle (ticket 45): [{ start, end }], source seconds
      ...extra,
      hook,
    };
  }

  // A clip's start or end moves to t (inside the video); the duration range doesn't limit it, since the
  // user chose it. The end is pulled to a natural end within 2 s (ticket 30) unless `free` (Alt held).
  // An edge that would leave the clip under MIN_CLIP is refused. Then the hook is checked: a phrase
  // left outside the clip can't open it any more.
  function moveEdge(clip, { edge, t, free }, ctx) {
    // The pull never takes the end under the minimum the user's own mark respects.
    if (edge === "end" && !free) { const snapped = S.snapEnd(ctx.cues, t); if (snapped >= clip.start + MIN_CLIP) t = snapped; }
    t = Math.max(0, Math.min(ctx.duration ?? Infinity, t));
    if (edge === "start" && t > clip.end - MIN_CLIP) return { toast: "O início precisa ficar antes do fim." };
    if (edge === "end" && t < clip.start + MIN_CLIP) return { toast: "O fim precisa ficar depois do início." };
    const moved = edge === "start" ? { start: t } : { end: t };
    const hook = S.hookAfterEdges({ ...clip, ...moved });
    return { ...hook, changes: { ...moved, ...hook.changes } };
  }

  // "Quem fala": a correction covers [a, b] (source seconds) with the face centred at x; x null removes
  // corrections there. Older corrections overlapping it are trimmed, so the newest choice wins.
  function setSpeaker(clip, { a, b, x }) {
    const kept = [];
    for (const s of clip.speakers ?? []) {
      if (s.b <= a || s.a >= b) { kept.push(s); continue; }
      if (s.a < a) kept.push({ ...s, b: a });
      if (s.b > b) kept.push({ ...s, a: b });
    }
    if (x !== null) kept.push({ a: Math.round(a * 1000) / 1000, b: Math.round(b * 1000) / 1000, x });
    return { changes: { speakers: kept.sort((p, q) => p.a - q.a) } };
  }

  // "Tirar trecho" (ticket 45): [a, b] (source seconds, either order) stays out of the video. Its start is
  // where the talk stops, so it is pulled to a natural end like "Fim aqui", unless `free` (Alt held); its
  // end stays where the user marked it, like "Início aqui". A phrase of the hook inside it can't open the
  // clip any more.
  const round = (t) => Math.round(t * 1000) / 1000;
  function removeStretch(clip, { a, b, free }, ctx) {
    let lo = Math.min(a, b), hi = Math.max(a, b);
    if (hi <= clip.start || lo >= clip.end) return { toast: "O trecho precisa estar dentro do corte." };
    if (!free) lo = S.snapEnd(ctx.cues, lo);
    lo = Math.max(clip.start, lo); hi = Math.min(clip.end, hi);
    if (hi - lo < S.MIN_REMOVED) return { toast: "Esse trecho é curto demais para tirar." };
    const removed = S.tidyRemoved([...S.removedOf(clip), { start: round(lo), end: round(hi) }], clip.start, clip.end);
    if (S.clipLength({ ...clip, removed }) < MIN_CLIP) return { toast: "Tirar esse trecho deixaria o corte curto demais." };
    if (!clip.hook || S.hookInside({ ...clip, removed }, clip.hook)) return { changes: { removed } };
    return {
      changes: { removed, hookOn: false },
      note: "A frase ficou fora do corte. Escolha outra de dentro dele.",
      toast: clip.hookOn ? "O gancho foi desligado: a frase dele ficou fora do corte." : undefined,
    };
  }
  function restoreStretch(clip, { index }) {
    const removed = S.removedOf(clip);
    if (!(index >= 0 && index < removed.length)) return {};
    return { changes: { removed: removed.filter((_, i) => i !== index) } };
  }

  const INTENTS = {
    moveEdge,
    removeStretch,
    restoreStretch,
    setFraming: (clip, { mode }) => ({ changes: { framing: mode } }),
    toggleSwap: (clip) => ({ changes: { swap: !clip.swap } }),
    setSpeaker,
    setFocus: (clip, { focus }) => ({ changes: { focus } }),
    setTitle: (clip, { title }) => ({ changes: { title } }), // burned into the video
    // The hook's rules live in LascaShared (ticket 21); ctx carries the cues and the maximum they need.
    turnHookOn: (clip, intent, ctx) => S.turnHookOn(clip, ctx),
    turnHookOff: (clip) => S.turnHookOff(clip),
    swapHook: (clip, { hook }, ctx) => S.swapHook(clip, hook, ctx),
    pickHook: (clip, { hook }, ctx) => S.pickHook(clip, hook, ctx),
    // The Lasca's phrase (LascaMoments.hook: what is said, then the energy), never turned on: only for a
    // clip of the local search that has no phrase yet. Why it was chosen stays with the suggestion
    // (hookAuto.why), for the card. The AI's clips keep the AI's choice.
    suggestHook: (clip, { hook }) => (clip.source !== "local" || clip.hook || !hook ? {}
      : { changes: { hook: { start: hook.start, end: hook.end }, hookAuto: hook } }),
    // The same button again takes the rating off. A reason explains one rating, so it goes with it.
    rate: (clip, { rating }) => ({ changes: { rating: clip.rating === rating ? null : rating, ratingWhy: "" } }),
    setRatingWhy: (clip, { why }) => ({ changes: { ratingWhy: why } }),
  };

  // What went stale between two versions of a clip: the thumbnail (taken 2 s after the start), the face
  // track (a range, a framing and, in "Quem fala", the corrections) and the exported video (anything the
  // clip shows in it, LascaExport.shown).
  function staleBetween(before, after) {
    const moved = (k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]);
    const thumb = moved("start");
    const track = thumb || ["end", "framing", "speakers"].some(moved);
    const exportStale = JSON.stringify(X.shown(before)) !== JSON.stringify(X.shown(after));
    return { thumb, track, export: exportStale };
  }

  function edit(clip, intent, ctx) {
    const action = INTENTS[intent.type];
    if (!action) throw new Error(`Intenção desconhecida: ${intent.type}`);
    const { changes = {}, note, toast } = action(clip, intent, ctx);
    const next = { ...clip, ...changes };
    // Whatever moved the edges, the stretches taken out stay inside the clip.
    if (next.start !== clip.start || next.end !== clip.end) next.removed = S.tidyRemoved(S.removedOf(next), next.start, next.end);
    const stale = staleBetween(clip, next);
    if (stale.thumb) next.thumb = null;
    if (stale.export) next.status = null;
    return { clip: next, stale, note, toast };
  }

  // Picked clips (AI or local search) are listed best first; manual clips in time order after them.
  // Sorts in place, like Array.sort, and returns the list.
  const order = (clips) => clips.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.start - b.start);

  // "Criar parte 2" (ticket 38): the stretch after a clip, as { start, end, extra } for create, or { toast }
  // when too little video is left. It looks like the clip and is the user's own, a manual clip. The hook
  // and the description speak of the stretch before, so they don't come. ctx: { cues, duration }.
  function nextPart(clip, { cues, duration }) {
    const start = clip.end;
    if (duration - start < MIN_CLIP) return { toast: "Não há vídeo suficiente depois deste corte." };
    const target = Math.min(duration, start + clip.end - clip.start);
    const pulled = target < duration ? S.snapEnd(cues, target) : target; // the video's end stays its end
    const part = clip.part + 1, suffix = ` · Parte ${part}`;
    const title = clip.title.trim().replace(/ · Parte \d+$/, "").slice(0, TITLE_MAX - suffix.length);
    return {
      start,
      end: pulled >= start + MIN_CLIP ? Math.min(duration, pulled) : target,
      extra: {
        manual: true, part, title: title && title + suffix, hashtags: clip.hashtags,
        framing: clip.framing, focus: clip.focus, swap: clip.swap,
        reason: `Continuação de ${S.minutes(clip.start)} – ${S.minutes(clip.end)}`,
      },
    };
  }

  // The list after "Encontrar momentos": the new clips replace the old picks, but the user's own work
  // stays: manual clips and rated ones. A rating doesn't touch what the search finds: a kept clip loses
  // the old search's position and goes among the manual ones, and only the very same clip found again
  // comes in once. Kept clips change in place, since the page holds references to them.
  function afterSearch(clips, found) {
    const kept = clips.filter((c) => c.manual || c.rating);
    for (const c of kept) Object.assign(c, { rank: null, score: null });
    return order([...kept, ...found.filter((f) => !kept.some((c) => c.start === f.start && c.end === f.end))]);
  }

  return { MIN_CLIP, TITLE_MAX, create, edit, order, afterSearch, nextPart };
});
