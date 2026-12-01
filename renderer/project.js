// The saved project (ticket 35): what the page saves of the open video's work, what comes back when it
// opens again and the message it opens with. When to save stays with the page; the file itself is
// src/projects.js's. Takes the page's state and returns new values, changing nothing. Loaded by the
// page (window.LascaProject) and by the checks (require).
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./clip"), require("./captions"));
  else root.LascaProject = factory(root.LascaClip, root.LascaCaptions);
})(typeof self !== "undefined" ? self : this, function (Clip, Captions) {
  "use strict";

  // Everything on a clip is saved except what is recalculated when the video opens again: the thumbnail,
  // the export result and the face track. A field added to clips later is saved without touching this.
  const UNSAVED = ["thumb", "status", "error", "output", "exportedLook", "track", "trackKey", "faces"];
  const savedClip = (c) => Object.fromEntries(Object.entries(c).filter(([k]) => !UNSAVED.includes(k)));

  // page: { clips, selected, analysis, transcript, corrections, settings }.
  const data = (page) => ({
    clips: page.clips.map(savedClip),
    selected: page.selected,
    analysis: page.analysis,
    ...Captions.save(page.settings, page.transcript, page.corrections),
  });

  const num = (v) => typeof v === "number" && Number.isFinite(v);

  const validClips = (p) => (Array.isArray(p.clips) ? p.clips : []).filter((c) => c && typeof c === "object" && num(c.start) && num(c.end) && c.end > c.start);

  // A saved project put back: anything malformed is left out rather than breaking the editor. nextId is
  // the page's next free id; ids go on from the highest saved one, so a new clip never takes an old id.
  function restore(p, nextId) {
    const valid = validClips(p);
    let next = Math.max(nextId, ...valid.map((c) => (num(c.id) ? c.id + 1 : 0)));
    // A clip with no id, or one that isn't a number (JSON writes NaN as null), gets the next one.
    const clips = Clip.order(valid.map((c) => {
      const { id, ...fields } = savedClip(c);
      return Clip.create(num(id) ? id : next++, c.start, c.end, fields);
    }));
    const a = p.analysis;
    return {
      clips,
      selected: clips.some((c) => c.id === p.selected) ? p.selected : clips[0]?.id ?? null,
      analysis: a && Array.isArray(a.loudness) && Array.isArray(a.cuts) ? { loudness: a.loudness, cuts: a.cuts } : null,
      nextId: next,
      ...Captions.restore(p),
    };
  }

  // The clips the user rated in a saved project, in time order, as they stand now: what the answer key
  // of the local search reads (ticket 26). "gostei" is a hit; "nao-gostei", what it shouldn't suggest.
  const rated = (p) => validClips(p).filter((c) => c.rating === "gostei" || c.rating === "nao-gostei").sort((a, b) => a.start - b.start)
    .map((c) => ({ start: c.start, end: c.end, duration: c.end - c.start, source: c.manual ? "manual" : c.source, rating: c.rating, why: c.ratingWhy ?? "" }));

  // The message when the video opens, from what src/projects.js found (status) and the page after
  // restore; null when there is nothing to say. kind is the toast's ("error" or "").
  function notice(status, page) {
    if (status === "changed") return { text: "O arquivo deste vídeo mudou desde a última vez (tamanho ou data). Comecei um projeto novo.", kind: "error" };
    if (status === "corrupt") return { text: "O projeto salvo deste vídeo estava danificado e não pôde ser lido. Comecei um projeto novo.", kind: "error" };
    const n = page.clips.length;
    if (status !== "restored" || !(n || page.analysis || page.transcript)) return null;
    return { text: n ? `Projeto reaberto: ${n} corte${n > 1 ? "s" : ""} como você deixou.` : "Projeto reaberto como você deixou.", kind: "" };
  }

  return { savedClip, data, restore, rated, notice };
});
