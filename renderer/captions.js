// The transcript and the user's caption corrections (ticket 34): which corrections belong to which
// transcription, what the clips say with them, what a new transcription or a reopened project keeps,
// what the export burns in and what "Palavra por palavra" warns. Takes the page's state and returns new
// values, changing nothing. Loaded by the page (window.LascaCaptions) and by the checks (require).
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./shared"));
  else root.LascaCaptions = factory(root.LascaShared);
})(typeof self !== "undefined" ? self : this, function (S) {
  "use strict";

  const plural = (n, one, many) => (n === 1 ? one : many);
  const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

  // Fixes belong to one transcription (model and language): another one has other cues and other mistakes.
  // "" is a transcript restored from a project saved before the model was recorded.
  const key = (t) => (t.model ? `${t.model}|${t.language}` : "");
  const current = (transcript, corrections) => (transcript ? corrections[key(transcript)] ?? {} : {});
  // The transcript with the user's corrections: what the card, the preview, the export and the AI use.
  const spoken = (transcript, corrections) => (transcript ? S.correctedCues(transcript.cues, current(transcript, corrections)) : []);
  function note(transcript, corrections) {
    const n = Object.keys(current(transcript, corrections)).length;
    return n ? `, com ${n} correç${plural(n, "ão", "ões")} sua${plural(n, "", "s")}` : "";
  }

  // The corrections after one cue's is set to text, stored as it will be shown (one line, no outer spaces;
  // "" is an erased cue); null or the Whisper's own text removes it. null when there is no such cue.
  function fix(transcript, corrections, cueKey, text) {
    const cue = transcript?.cues.find((q) => S.cueKey(q) === cueKey);
    if (!cue) return null;
    const tk = key(transcript);
    const fixes = { ...(corrections[tk] ?? {}) };
    const clean = text === null ? null : text.replace(/\s+/g, " ").trim();
    if (clean === null || clean === cue.text) delete fixes[cueKey];
    else fixes[cueKey] = clean;
    const out = { ...corrections };
    if (Object.keys(fixes).length) out[tk] = fixes;
    else delete out[tk];
    return out;
  }

  // Same cues, word timing aside (a transcript saved before it existed has none).
  const sameCues = (x, y) => JSON.stringify(x.map(({ start, end, text }) => [start, end, text])) === JSON.stringify(y.map(({ start, end, text }) => [start, end, text]));

  // A new transcription (next) replaces before: a transcript saved before the model was recorded hands
  // its fixes over if Whisper gave the same cues. Another model or language has its own, and the old ones
  // wait for it: note says so.
  function arrive(before, corrections, next) {
    const beforeKey = before ? key(before) : null;
    const left = beforeKey !== null ? Object.keys(corrections[beforeKey] ?? {}).length : 0;
    const out = { ...corrections };
    const k = key(next);
    if (beforeKey === "" && left && !out[k] && sameCues(before.cues, next.cues)) {
      out[k] = out[""];
      delete out[""];
    }
    const waits = left && beforeKey !== k && out[beforeKey];
    return {
      corrections: out,
      note: !waits ? ""
        : left === 1 ? " A correção da transcrição anterior (outro modelo ou idioma) não vale nesta, mas continua guardada: volta se você gerar as legendas de novo com aquele modelo e idioma."
        : ` As ${left} correções da transcrição anterior (outro modelo ou idioma) não valem nesta, mas continuam guardadas: voltam se você gerar as legendas de novo com aquele modelo e idioma.`,
    };
  }

  // What a project saves of the captions; restore reads it back.
  const save = (settings, transcript, corrections) => ({
    transcript: transcript && { srtPath: transcript.srtPath, cues: transcript.cues, model: transcript.model, language: transcript.language },
    corrections,
    caption: { source: settings.captionSource, ...(settings.captionSource === "file" ? { srtFile: settings.srtFile } : {}) },
  });

  // What a saved project brings back: anything malformed is left out rather than breaking the editor.
  // caption is the saved choice when it can still hold ("auto" needs the transcript, "file" its path).
  function restore(p) {
    const t = p.transcript;
    let transcript = null;
    if (t && Array.isArray(t.cues) && typeof t.srtPath === "string") {
      transcript = { srtPath: t.srtPath, cues: t.cues };
      if (typeof t.model === "string" && typeof t.language === "string") Object.assign(transcript, { model: t.model, language: t.language });
    }
    const corrections = {};
    if (isObj(p.corrections)) {
      for (const [k, fixes] of Object.entries(p.corrections)) {
        if (!isObj(fixes)) continue;
        const ok = Object.entries(fixes).filter(([, v]) => typeof v === "string");
        if (ok.length) corrections[k] = Object.fromEntries(ok);
      }
    }
    const cap = p.caption ?? {};
    const caption = cap.source === "auto" && transcript ? { source: "auto" }
      : cap.source === "file" && typeof cap.srtFile === "string" ? { source: "file", srtFile: cap.srtFile }
      : cap.source === "none" ? { source: "none" } : null;
    return { transcript, corrections, caption };
  }

  // What the export burns in: the corrected transcript as cues, or the user's .srt file as a path.
  function burned(settings, transcript, corrections) {
    if (settings.captionSource === "auto" && transcript) return { cues: spoken(transcript, corrections) };
    if (settings.captionSource === "file") return { srtPath: settings.srtFile };
    return {};
  }

  const words = (settings, transcript) => settings.captionSource === "auto" && S.wordsApply(settings.captionStyle, transcript?.cues);
  // "Palavra por palavra" without the time of each word: say why, and that the captions come out as "Curtas".
  function warning(settings, transcript) {
    if (settings.captionStyle !== "palavras" || settings.captionSource === "none" || words(settings, transcript)) return "";
    return settings.captionSource === "file" ? "Um arquivo .srt não tem o tempo de cada palavra: a legenda sai como \"Curtas\"."
      : "Esta transcrição é antiga e só tem o tempo de cada frase. Clique em \"Gerar legendas\" de novo para usar \"Palavra por palavra\" (com o mesmo modelo e idioma, o Whisper não roda outra vez e suas correções continuam valendo). Até lá, a legenda sai como \"Curtas\".";
  }

  return { key, current, spoken, note, fix, arrive, save, restore, burned, words, warning };
});
