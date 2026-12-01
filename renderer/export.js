// Exporting clips (ticket 31): what "Exportar" sends to main.js (job), and a clip's look: everything its
// exported video shows, so the card can tell when that video no longer matches the clip ("Exportação
// desatualizada", GLOSSARY.md); and the exported files' names, for main.js. Loaded by the page
// (window.LascaExport), by main.js and by the checks (require).
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./shared"));
  else root.LascaExport = factory(root.LascaShared);
})(typeof self !== "undefined" ? self : this, function (S) {
  "use strict";

  // One clip as the export gets it: the hook only when the user turned it on (activeHook).
  const jobClip = (c) => ({
    id: c.id, start: c.start, end: c.end, title: c.title, focus: c.focus, framing: c.framing, swap: c.swap, speakers: c.speakers,
    description: c.description, hashtags: c.hashtags, hook: S.activeHook(c), removed: S.removedOf(c),
  });

  // What a clip itself shows in its video: everything the export gets but the post texts, which only go
  // to the .txt. clip.js compares it to tell when an edit leaves the exported video out of date.
  const shown = (c) => { const { id, description, hashtags, ...video } = jobClip(c); return video; };

  // captions: { cues } (the corrected transcript), { srtPath } (the user's file) or {} (none).
  // cards: every clip in the list, so each exported clip keeps the number on its card (ticket 43).
  function job(source, clips, settings, captions, cards) {
    const { aspect, quality, outputDir, captionStyle } = settings;
    const sent = clips.map((c) => ({ ...jobClip(c), number: cards.indexOf(c) + 1 }));
    return { source, clips: sent, settings: { aspect, quality, outputDir, captionStyle, ...captions } };
  }

  // A string that changes whenever the clip's video would: what it shows, the format, the quality and the
  // captions it burns in: the lines inside it and the one on each side (a "Palavra por palavra" group can
  // take words from them), or the .srt path, with the style only when there are captions. The output
  // folder doesn't change the video.
  function look(clip, settings, captions) {
    const caption = captions.cues ? { cues: around(captions.cues, clip) } : captions.srtPath ? { srtPath: captions.srtPath } : null;
    return JSON.stringify({ shown: shown(clip), aspect: settings.aspect, quality: settings.quality, caption: caption && { style: settings.captionStyle, ...caption } });
  }
  function around(cues, clip) {
    const inside = cues.flatMap((q, i) => (q.end > clip.start && q.start < clip.end ? [i] : []));
    if (!inside.length) return [];
    return cues.slice(Math.max(0, inside[0] - 1), inside[inside.length - 1] + 2).map(({ start, end, text, speech }) => ({ start, end, text, speech }));
  }

  // A text as part of a file name: no character Windows refuses, at most max long, cut between words when
  // it can, with no separator or dot left hanging at the end (Windows refuses a name ending in a dot).
  function safeName(text, max = 60) {
    const clean = text.replace(/[<>:"/\\|?*\x00-\x1f]/g, "").replace(/\s+/g, " ").trim();
    const space = clean.lastIndexOf(" ", max);
    const cut = clean.length <= max ? clean : clean.slice(0, space > 0 ? space : max);
    return cut.replace(/[\s.,;_–—-]+$/, "");
  }

  // The file names of an export (ticket 41): the source's name, each clip's title or number (the card's
  // when job sent it, else its place in this list), the format.
  // Two clips with the same title get a number, so the second doesn't overwrite the first.
  function fileNames(sourceName, clips, aspect) {
    const base = safeName(sourceName, 100) || "video";
    const used = new Map();
    return clips.map((clip, i) => {
      const label = safeName(clip.title || "") || `corte ${String(clip.number ?? i + 1).padStart(2, "0")}`;
      const n = (used.get(label) ?? 0) + 1;
      used.set(label, n);
      return `${base} - ${label}${n > 1 ? ` (${n})` : ""} - ${aspect.replace(":", "x")}.mp4`;
    });
  }

  return { job, look, shown, safeName, fileNames };
});
