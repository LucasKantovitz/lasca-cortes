// Math shared by the editor preview (loaded as a page script, exposed as window.LascaShared) and the
// export (required by src/ in the main process), so the preview can't drift from what is exported.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.LascaShared = factory();
})(typeof self !== "undefined" ? self : this, function () {
  // Export formats: aspect ratio and output size in pixels.
  const ASPECTS = {
    "9:16": { ratio: 9 / 16, w: 1080, h: 1920 },
    "1:1": { ratio: 1, w: 1080, h: 1080 },
    "4:5": { ratio: 4 / 5, w: 1080, h: 1350 },
    "16:9": { ratio: 16 / 9, w: 1920, h: 1080 },
  };

  // "Curtas" captions: at most this many words on screen at once.
  const SHORT_CAPTION_WORDS = 4;
  // "Palavra por palavra": at most this many words on screen, and the colour of the word being said:
  // the app's own yellow (--accent, "amarelo-giz", in renderer/styles.css), so the app and the video match.
  const WORD_CAPTION_WORDS = 3;
  const WORD_HIGHLIGHT = "#F2D45C";

  // Crop position at time t (seconds from the clip start) of a track { shots: [{ end, points: [[t, v]] }] }:
  // linear between keyframes, held before the first and after the last. trackExpr() in src/faces.js
  // writes this same function as an FFmpeg expression.
  function focusAt(track, t) {
    const shot = track.shots.find((s, i) => t < s.end || i === track.shots.length - 1);
    const p = shot.points;
    if (t <= p[0][0]) return p[0][1];
    for (let i = 1; i < p.length; i++) {
      if (t < p[i][0]) return p[i - 1][1] + ((p[i][1] - p[i - 1][1]) * (t - p[i - 1][0])) / (p[i][0] - p[i - 1][0]);
    }
    return p[p.length - 1][1];
  }

  // "Duas pessoas": output pixel heights of the two halves, both even (yuv420p), adding up to h.
  function halfHeights(h) {
    const top = 2 * Math.floor(h / 4);
    return [top, h - top];
  }

  // Height in output pixels of the dark seam between the two halves.
  function seamHeight(h) {
    return Math.max(2, 2 * Math.round(h / 640));
  }

  // One caption cue ({ a, b, text }, seconds) as what is shown on screen. With maxWords, long cues
  // become short bursts timed in proportion to their length, which reads better on vertical video.
  function captionBursts(cue, maxWords) {
    const text = String(cue.text).trim();
    if (!text) return [];
    if (!maxWords) return [{ a: cue.a, b: cue.b, text }];
    const words = text.split(/\s+/);
    const chunks = [];
    for (let i = 0; i < words.length; i += maxWords) chunks.push(words.slice(i, i + maxWords).join(" "));
    const totalChars = chunks.reduce((s, c) => s + c.length, 0) || 1;
    const out = [];
    let t = cue.a;
    for (const c of chunks) {
      const d = (cue.b - cue.a) * (c.length / totalChars);
      out.push({ a: t, b: t + d, text: c });
      t += d;
    }
    return out;
  }

  // How long a word takes to say, in syllables: vowel groups, and about a syllable and a half per
  // digit ("300" is "trezentos"). Never below one, so a short word still gets a moment on screen.
  function syllables(word) {
    const w = String(word).toLowerCase();
    const vowels = (w.match(/[aeiouyáàâãéêíóôõúü]+/g) || []).length;
    const digits = (w.match(/\d/g) || []).length;
    return Math.max(1, vowels + 1.5 * digits);
  }

  // When each word of a cue is said: [{ text, a, b }], seconds. `speech` is where the cue's audio is
  // loud ([[a, b], ...], src/words.js). Pauses between stretches of speech are where words meet, so
  // the words are split into one run per stretch (a dynamic program that keeps each run's length in
  // proportion to its syllables, and likes a pause after a comma or a full stop). Inside a stretch the
  // words share its time by syllables. Without `speech`, the words share the whole cue.
  function wordTimes(text, start, end, speech) {
    // No markup in a caption: the export writes the highlight as a tag around the word.
    const words = String(text).replace(/[{}<>\\]/g, "").trim().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    // Whisper sometimes gives a cue no length (start = end): its words all sit at that instant. Without
    // this (or with a time that isn't a number), no split fits and the fallback below would call itself
    // forever.
    if (!(end > start) || !Number.isFinite(start) || !Number.isFinite(end)) return words.map((w) => ({ a: start, b: start, text: w }));
    // A word before a pause is drawn out, and a one-syllable "a", "o", "de", "e" is said quickly.
    const weight = words.map((w) => syllables(w) * (/[.,;:!?…]$/.test(w) ? 1.4 : 1) * (w.replace(/[^a-zà-ü]/gi, "").length <= 2 ? 0.7 : 1));
    let parts = (Array.isArray(speech) ? speech : []).filter((p) => Array.isArray(p) && p[1] > p[0]);
    if (!parts.length) parts = [[start, end]];
    const n = words.length, m = parts.length;
    const W = [0];
    weight.forEach((w, i) => W.push(W[i] + w));
    const D = [0];
    parts.forEach(([a, b], i) => D.push(D[i] + (b - a)));
    const rate = D[m] / W[n]; // seconds per syllable
    const pauseAfter = (k) => /[.,;:!?…]$/.test(words[k - 1]);
    // cost[i][k]: best way to say the first k words over the first i stretches.
    const cost = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(Infinity));
    const from = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(null));
    cost[0][0] = 0;
    for (let i = 0; i < m; i++) {
      for (let k = 0; k <= n; k++) {
        if (cost[i][k] === Infinity) continue;
        // A stretch with no word in it: a breath or a noise, if it is short.
        const skip = cost[i][k] + 1 + 4 * (parts[i][1] - parts[i][0]);
        if (skip < cost[i + 1][k]) { cost[i + 1][k] = skip; from[i + 1][k] = [i, k]; }
        for (let j = i + 1; j <= m; j++) {
          // Pauses left inside the run, each weighed by its length (a long pause is rarely inside a word run).
          let inner = 0;
          for (let g = i + 1; g < j; g++) inner += 0.2 + 3 * (parts[g][0] - parts[g - 1][1]);
          const d = D[j] - D[i];
          for (let l = k + 1; l <= n; l++) {
            const e = rate * (W[l] - W[k]);
            const c = cost[i][k] + Math.log(d / e) ** 2 + inner - (l < n && pauseAfter(l) ? 0.3 : 0);
            if (c < cost[j][l]) { cost[j][l] = c; from[j][l] = [i, k]; }
          }
        }
      }
    }
    if (cost[m][n] === Infinity) return wordTimes(text, start, end, null);
    const runs = [];
    for (let at = [m, n]; at[0] > 0; at = from[at[0]][at[1]]) {
      const [i, k] = from[at[0]][at[1]];
      if (at[1] > k) runs.unshift({ parts: parts.slice(i, at[0]), k, l: at[1] });
    }
    const out = [];
    for (const r of runs) {
      // Voiced time → clock time, skipping the run's inner pauses; `late` puts a point that falls on a
      // pause at the start of the next stretch (where a word begins) instead of the end of the last.
      const total = r.parts.reduce((s, [a, b]) => s + b - a, 0);
      const span = W[r.l] - W[r.k];
      const at = (v, late) => {
        let left = v;
        for (let p = 0; p < r.parts.length; p++) {
          const [a, b] = r.parts[p];
          if (left < b - a - 1e-9 || (!late && left <= b - a + 1e-9) || p === r.parts.length - 1) return a + Math.min(left, b - a);
          left -= b - a;
        }
        return r.parts[r.parts.length - 1][1];
      };
      for (let k = r.k; k < r.l; k++) {
        const a = at((total * (W[k] - W[r.k])) / span, true);
        const b = at((total * (W[k + 1] - W[r.k])) / span, false);
        out.push({ text: words[k], a: Math.round(a * 1000) / 1000, b: Math.round(b * 1000) / 1000 });
      }
    }
    return out;
  }

  // "Palavra por palavra": the words of the cues (with `speech`) in short groups on screen, each group
  // [{ a, b, words: [{ text, a, b }] }]. A group ends at WORD_CAPTION_WORDS words, after a comma or a
  // full stop, or before a pause; it stays up until the next one starts, or a moment after its last
  // word if a long pause follows.
  function wordGroups(cues, maxWords = WORD_CAPTION_WORDS) {
    const words = cues.flatMap((q) => wordTimes(q.text, q.start, q.end, q.speech)).sort((x, y) => x.a - y.a);
    const groups = [];
    let cur = null;
    for (const w of words) {
      const prev = cur?.words[cur.words.length - 1];
      if (!cur || cur.words.length >= maxWords || /[.,;:!?…]$/.test(prev.text) || w.a - prev.b > 0.6) groups.push((cur = { words: [] }));
      cur.words.push(w);
    }
    groups.forEach((g) => { g.a = g.words[0].a; });
    groups.forEach((g, i) => {
      const last = g.words[g.words.length - 1].b, next = groups[i + 1]?.a ?? Infinity;
      g.b = Math.max(g.a + 0.05, next - last < 1 ? next : last + 0.4);
      if (g.b > next) g.b = next;
    });
    return groups;
  }

  // The group on screen at time t and which of its words is being said (the last one started), or null.
  function wordCaptionAt(groups, t) {
    const g = groups.find((x) => t >= x.a && t < x.b);
    if (!g) return null;
    let on = 0;
    g.words.forEach((w, i) => { if (w.a <= t) on = i; });
    return { words: g.words.map((w) => w.text), on };
  }

  // Each change of the highlighted word as one caption: [{ a, b, words, on }], what the export burns in.
  function wordEvents(groups) {
    return groups.flatMap((g) => g.words.map((w, i) => ({
      a: i ? w.a : g.a, b: i < g.words.length - 1 ? g.words[i + 1].a : g.b, words: g.words.map((x) => x.text), on: i,
    }))).filter((e) => e.b > e.a);
  }

  // "Transcrever" (Baixar tab): every word of the transcript with its time, in sentences
  // [{ a, b, words: [{ text, a, b }] }]. A sentence ends after . ! ? … or before a pause over 1.5 s.
  function sentences(cues) {
    const words = cues.flatMap((q) => wordTimes(q.text, q.start, q.end, q.speech)).sort((x, y) => x.a - y.a);
    const out = [];
    let cur = null;
    for (const w of words) {
      const prev = cur?.words[cur.words.length - 1];
      if (!cur || /[.!?…]["')\]]*$/.test(prev.text) || w.a - prev.b > 1.5) out.push((cur = { words: [] }));
      cur.words.push(w);
    }
    out.forEach((s) => { s.a = s.words[0].a; s.b = s.words[s.words.length - 1].b; });
    return out;
  }

  // A time as the word list shows it: 0:01.24, or 1:02:03.45 past an hour.
  function clock(t) {
    const cs = Math.max(0, Math.round(t * 100));
    const p = (v) => String(v).padStart(2, "0");
    const h = Math.floor(cs / 360000), m = Math.floor(cs / 6000) % 60, s = Math.floor(cs / 100) % 60;
    return `${h ? `${h}:${p(m)}` : m}:${p(s)}.${p(cs % 100)}`;
  }

  // "Copiar" and the .txt: one word per line after its time, a blank line between sentences.
  const timedText = (sents) => sents.map((s) => s.words.map((w) => `${clock(w.a)} ${w.text}`).join("\n")).join("\n\n") + "\n";

  // A transcript cue is identified by its timing, which corrections never change, so a correction
  // finds its cue again in the same transcription read back from the Whisper cache.
  const cueKey = (q) => `${q.start}|${q.end}`;

  // The transcript as spoken in the clips: each cue with the user's correction ({ cueKey: text }),
  // and a cue whose text was erased left out, so it never becomes an empty caption.
  function correctedCues(cues, corrections) {
    const out = [];
    for (const q of cues) {
      const k = cueKey(q);
      const text = corrections && Object.prototype.hasOwnProperty.call(corrections, k) ? String(corrections[k]).replace(/\s+/g, " ").trim() : q.text;
      if (text) out.push(text === q.text ? q : { ...q, text });
    }
    return out;
  }

  // Whether a transcript's cues carry word timing; one made before it existed does not.
  const hasWordTiming = (cues) => Array.isArray(cues) && cues.length > 0 && cues.every((q) => Array.isArray(q.speech));
  // "Palavra por palavra" needs every word timed; without it (an .srt file, an old transcript) the captions
  // come out as "Curtas". The page and the export ask here.
  const wordsApply = (style, cues) => style === "palavras" && hasWordTiming(cues);

  // "Gancho no início": a phrase from inside the clip ({ start, end }, source seconds) played first, as
  // a teaser, then the whole clip in order. HOOK_MAX is the longest phrase that still works as a teaser.
  const HOOK_MAX = 10;
  const HOOK_SLACK = 0.05; // seconds of tolerance at a phrase's edges
  // ---------- Trechos tirados (ticket 45) ----------
  // A clip is [start, end] minus the stretches the user took out of it (clip.removed: [{ start, end }],
  // source seconds, in order, apart, inside the clip). A project saved before ticket 45 has no field.
  const MIN_REMOVED = 0.3; // seconds: a shorter stretch is a slip of the hand, not a cut
  const EDGE = 0.001; // seconds: closer than this, two moments are the same
  // A clip's removed stretches; none for an old project (no field) or a damaged one.
  const removedOf = (clip) => (Array.isArray(clip?.removed) ? clip.removed : []);
  // Stretches in order, overlapping or touching ones merged, cut to [start, end], empty ones dropped.
  function tidyRemoved(list, start, end) {
    const out = [];
    for (const r of [...list].map((r) => ({ start: Math.max(start, Math.min(r.start, r.end)), end: Math.min(end, Math.max(r.start, r.end)) })).sort((p, q) => p.start - q.start)) {
      if (r.end - r.start <= EDGE) continue;
      const last = out[out.length - 1];
      if (last && r.start <= last.end + EDGE) last.end = Math.max(last.end, r.end);
      else out.push(r);
    }
    return out;
  }
  // The parts of the clip that stay in the video, in order.
  function keptParts(clip) {
    const parts = [];
    let from = clip.start;
    for (const r of removedOf(clip)) {
      if (r.start - from > EDGE) parts.push({ start: from, end: r.start });
      from = Math.max(from, r.end);
    }
    if (clip.end - from > EDGE) parts.push({ start: from, end: clip.end });
    return parts;
  }
  // How long the clip's video is, without the hook: what stays.
  const clipLength = (clip) => keptParts(clip).reduce((s, p) => s + p.end - p.start, 0);
  const inRemoved = (clip, a, b) => removedOf(clip).some((r) => a < r.end - HOOK_SLACK && b > r.start + HOOK_SLACK);

  // The one rule for "the phrase is inside the clip": within its edges and in none of its removed stretches.
  const hookInside = (clip, hook) => Boolean(hook && hook.end > hook.start && hook.start >= clip.start - HOOK_SLACK && hook.end <= clip.end + HOOK_SLACK && !inRemoved(clip, hook.start, hook.end));
  const hookTooLong = (hook) => hook.end - hook.start > HOOK_MAX + HOOK_SLACK;
  // The hook that opens the clip: only once the user turned it on, and only while the phrase is inside it.
  const activeHook = (clip) => (clip?.hookOn && hookInside(clip, clip.hook) ? clip.hook : null);
  // What the export plays first: the clip's phrase while it is inside the clip, never past its edges, or
  // null. The export doesn't know hookOn: the renderer sends the phrase only when activeHook gives it.
  function exportHook(clip) {
    const h = clip.hook;
    return hookInside(clip, h) ? { start: Math.max(clip.start, h.start), end: Math.min(clip.end, h.end) } : null;
  }
  // ---------- As peças da exportação (ticket 46) ----------
  const END_FADE = 0.3; // seconds of fade-out at the end of every exported clip (ticket 30)
  const SEAM_FADE = 0.08; // at most, seconds the sound fades out and back in at a seam, so the jump makes no click
  const HOOK_FADE_IN = 0.02; // seconds: the hook starts mid-speech, so its first sound fades in
  // How the export records a clip: in one pass (onePass) only when the whole clip goes out with no hook;
  // otherwise as pieces, the hook and then each part that stays, recorded apart and joined. Each piece
  // is a stretch of the source (start, end), the moment of the clip it shows (at: its frames are stamped
  // with it, so the crop path, the captions and the title show what they show there), whether it is the
  // hook, and its sound's fades in seconds: fadeIn at its start, fadeOut at its end. The clip's very
  // first sound starts as it always did; every seam fades out and in; the end fades over END_FADE.
  function exportPieces(clip) {
    const hook = exportHook(clip);
    const kept = keptParts(clip);
    // Nothing taken out (a stretch at an edge also leaves one part, but not the whole clip).
    const whole = kept.length === 1 && kept[0].start === clip.start && kept[0].end === clip.end;
    const order = [...(hook ? [{ ...hook, hook: true }] : []), ...kept.map((p) => ({ ...p, hook: false }))];
    const pieces = order.map((p, i) => {
      const len = p.end - p.start, seam = Math.min(SEAM_FADE, len / 4);
      const fadeIn = i > 0 ? seam : hook ? HOOK_FADE_IN : 0;
      const fadeOut = i === order.length - 1 ? Math.min(END_FADE, len) : seam;
      return { start: p.start, end: p.end, at: p.start - clip.start, hook: p.hook, fadeIn, fadeOut };
    });
    return { onePass: !hook && whole, pieces };
  }
  // m:ss, as the cards show times.
  function minutes(t) {
    t = Math.max(0, t || 0);
    const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = Math.floor(t % 60);
    return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
  }

  // The hook's actions. Each gets the clip (and ctx: { cues, maxLength }) and changes nothing: it returns
  // { changes, note, toast? }, the clip fields to assign and the card's note (a string to show, null to
  // clear it, undefined to keep it). The saved fields stay hook, hookAi, hookAuto, hookOn, endBeforeHook.
  // Turning it on is the user's acceptance. When hook + clip would pass the maximum, the clip's end moves
  // back to the last line that fits, and the end before that is kept to give back.
  function turnHookOn(clip, ctx) {
    const fit = hookFit(clip, clip.hook, ctx.cues, ctx.maxLength);
    if (!fit.ok) return { changes: { hookOn: false }, note: fit.error };
    if (!fit.trimmed) return { changes: { hookOn: true }, note: null };
    return {
      changes: { hookOn: true, endBeforeHook: clip.end, end: fit.end },
      note: `Para o total caber no máximo de ${ctx.maxLength} s, o corte agora termina em ${minutes(fit.end)}. Desligar o gancho devolve o fim.`,
    };
  }
  function turnHookOff(clip) {
    const changes = { hookOn: false };
    if (clip.endBeforeHook != null) Object.assign(changes, { end: clip.endBeforeHook, endBeforeHook: null });
    return { changes, note: null };
  }
  // A new phrase: with the hook on, the end is given back and the new phrase is fitted again.
  function swapHook(clip, hook, ctx) {
    if (!clip.hookOn) return { changes: { hook }, note: null };
    const off = turnHookOff(clip).changes;
    const on = turnHookOn({ ...clip, ...off, hook }, ctx);
    return { changes: { ...off, hook, ...on.changes }, note: on.note };
  }
  // The phrase the user marked in the transcript, from its first to its last word.
  function pickHook(clip, hook, ctx) {
    if (hookTooLong(hook)) {
      return { changes: {}, note: `Essa frase tem ${Math.round(hook.end - hook.start)} s. Um gancho funciona com até ${HOOK_MAX} s: escolha um trecho menor.` };
    }
    return swapHook(clip, hook, ctx);
  }
  // After the clip's edges move: the end before the hook no longer applies, and a phrase left outside
  // the clip can't open it any more.
  function hookAfterEdges(clip) {
    const changes = { endBeforeHook: null };
    if (!clip.hook || hookInside(clip, clip.hook)) return { changes };
    return {
      changes: { ...changes, hookOn: false },
      note: "A frase ficou fora do corte. Escolha outra de dentro dele.",
      toast: clip.hookOn ? "O gancho foi desligado: a frase dele ficou fora do corte." : undefined,
    };
  }

  // The hook counts in the clip's duration. Where the body has to end for hook + body to fit in
  // maxLength: its own end if it fits, else the last natural end that fits (or the end of the last line),
  // never cutting the hook itself out. { ok, end, total, trimmed } or { ok: false, error }.
  function hookFit(clip, hook, cues, maxLength) {
    const len = hook ? hook.end - hook.start : 0;
    if (!hook || !(len > 0)) return { ok: false, error: "Escolha uma frase para o gancho." };
    if (!hookInside(clip, hook)) return { ok: false, error: "A frase do gancho precisa estar dentro do corte." };
    if (hookTooLong(hook)) return { ok: false, error: `Essa frase tem ${Math.round(len)} s. Um gancho funciona com até ${HOOK_MAX} s.` };
    // What was taken out of the clip doesn't count: the end may go that much further.
    const removed = clip.end - clip.start - clipLength(clip);
    const limit = clip.start + maxLength - len + removed;
    if (clip.end <= limit + 0.05) return { ok: true, end: clip.end, total: clipLength(clip) + len, trimmed: false };
    if (limit < hook.end) {
      return { ok: false, error: `Com esse gancho de ${Math.round(len)} s, o corte passaria do máximo de ${maxLength} s, e encurtar o fim tiraria a própria frase do corte. Escolha uma frase mais perto do começo.` };
    }
    // A natural end (ticket 30) if one fits, else the end of the last line that fits.
    const fit = naturalEnd(cues, { start: clip.start, end: limit, maxLength: limit - clip.start, after: hook.end });
    const ends = (cues || []).map((q) => q.end).filter((e) => e <= limit && e >= hook.end && e > clip.start);
    const end = fit ? fit.end : ends.length ? Math.max(...ends) : limit;
    return { ok: true, end, total: clipLength({ ...clip, end, removed: tidyRemoved(removedOf(clip), clip.start, end) }) + len, trimmed: true };
  }

  // ---------- Fim natural (ticket 30) ----------
  // A clip ends well at the end of a sentence followed by a pause, never glued to the next sentence.
  // Where someone stops and starts talking comes from each cue's `speech` (src/words.js): Whisper's
  // cue end runs on through the pause after it.
  // Seconds of silence after the sentence. A breath, not a long stop: in episode 163, half the sentences
  // run into the next one in under 0.1 s, a quarter leave 0.3 s, one in eight 0.5 s.
  const NATURAL_PAUSE = 0.3;
  // How far before the proposed end a natural end may be taken: further back, the clip loses its point
  // (episode 163's "Corte 3" would lose its last 7 s, the conclusion).
  const BACK = 5;
  const AHEAD = 15; // how far after it, when nothing fits before
  const TAIL = 0.4; // of that silence kept in the clip, so it doesn't end on the last syllable
  const SNAP = 2; // how far the end the user marks is pulled to a natural end
  const nearest = (list, t) => list.reduce((x, y) => (Math.abs(y.t - t) < Math.abs(x.t - t) ? y : x));
  const endsSentence = (text) => /[.?!…]["')\]]*$/.test(String(text ?? "").trim());
  const talks = (q) => Array.isArray(q.speech) && q.speech.length > 0;
  const round3 = (t) => Math.round(t * 1000) / 1000;

  // Every place a clip may end: after each cue that closes a sentence (every cue, in a transcript with
  // almost no punctuation). { t: where the talking stops, end: t plus up to TAIL of the silence that
  // follows, natural: that silence lasts NATURAL_PAUSE }. Without `speech` there is no telling the
  // silence, so a sentence end counts as natural.
  function cueEnds(cues) {
    const list = cues || [];
    const punctuated = list.filter((q) => endsSentence(q.text)).length >= list.length * 0.3;
    const out = [];
    list.forEach((q, i) => {
      if (punctuated && !endsSentence(q.text)) return;
      const next = list[i + 1];
      if (!talks(q)) {
        out.push({ cue: i, t: q.end, end: q.end, natural: true });
        return;
      }
      const t = q.speech[q.speech.length - 1][1];
      const resumes = next ? (talks(next) ? next.speech[0][0] : next.start) : Infinity;
      out.push({ cue: i, t, end: round3(Math.max(t, Math.min(t + TAIL, resumes - 0.1))), natural: resumes - t >= NATURAL_PAUSE });
    });
    return out;
  }

  // The end for a clip that starts at `start` and was meant to end at `end`: the nearest natural end
  // that keeps the clip within [minLength, maxLength] and after `after` (a hook inside it), looking
  // first up to BACK s before `end` and then up to AHEAD s after it (never past maxLength: episode 163's
  // "Corte 3" has no pause in reach and keeps its end); with none, the nearest sentence end in the same
  // window. null when no sentence ends in reach (no transcript): the end stays as it was.
  function naturalEnd(cues, { start, end, minLength = 0, maxLength = Infinity, after = -Infinity }) {
    const fits = cueEnds(cues).filter((e) => e.end - start >= minLength - 0.05 && e.end - start <= maxLength + 0.05 && e.t >= after - 0.05
      && e.t >= end - BACK && e.end <= end + AHEAD);
    if (!fits.length) return null;
    const natural = fits.filter((e) => e.natural);
    const before = natural.filter((e) => e.t <= end + 0.05);
    const later = natural.filter((e) => e.t > end + 0.05);
    const best = before.length ? before[before.length - 1] : later.length ? later[0] : nearest(fits, end);
    return { end: best.end, natural: best.natural };
  }

  // "Marcar fim" and the dragged edge: the natural end within SNAP s of t, else t itself.
  function snapEnd(cues, t) {
    const near = cueEnds(cues).filter((e) => e.natural && Math.abs(e.t - t) <= SNAP);
    return near.length ? nearest(near, t).end : t;
  }

  // For the card: "pausa" when the clip ends in the silence after a natural end, "fala" when it ends at
  // a sentence glued to the next or with someone still talking, null without word timing (nothing to
  // tell by).
  function endKind(cues, end) {
    if (!hasWordTiming(cues)) return null;
    const at = cueEnds(cues).find((e) => end >= e.t - 0.05 && end <= e.end + 0.3);
    if (at) return at.natural ? "pausa" : "fala";
    const talking = cues.some((q) => q.speech.some(([a, b]) => end > a + 0.05 && end < b + 0.15));
    return talking ? "fala" : "pausa";
  }

  // The pieces a hook can be made of, in order: each word of the lines inside [from, to] when the
  // transcript has word timing, else each whole line. { a, b, text, cue, opens, closes }: opens is where
  // a line or a sentence starts, closes where a line ends or a word ends with punctuation.
  function hookUnits(cues, from, to) {
    const out = [];
    (cues || []).forEach((q, i) => {
      if (q.end <= from + 0.05 || q.start >= to - 0.05) return;
      if (!Array.isArray(q.speech)) return out.push({ a: q.start, b: q.end, text: q.text, cue: i, opens: true, closes: true });
      const words = wordTimes(q.text, q.start, q.end, q.speech);
      words.forEach((w, j) => out.push({
        a: w.a, b: w.b, text: w.text, cue: i,
        opens: j === 0 || /[.!?…]$/.test(words[j - 1].text),
        closes: j === words.length - 1 || /[.,;:!?…]$/.test(w.text),
      }));
    });
    return out;
  }

  // The words of the transcript said inside a hook (a word counts when its middle is inside).
  const saidInHook = (u, hook) => Boolean(hook && (u.a + u.b) / 2 >= hook.start - HOOK_SLACK && (u.a + u.b) / 2 <= hook.end + HOOK_SLACK);
  function hookText(cues, hook) {
    if (!hook) return "";
    return hookUnits(cues, hook.start, hook.end).filter((u) => saidInHook(u, hook)).map((u) => u.text).join(" ");
  }

  // The cues as the hook says them, for its own captions (ticket 37): a line wholly in the hook stays as
  // it is, and one the hook cuts keeps only the words said in it, so a caption shows nothing from outside.
  function cuesInHook(cues, hook) {
    const units = hookUnits(cues, hook.start, hook.end);
    // Without word timing a line can't be cut: the hook touches it, so it stays whole.
    const kept = units.filter((u) => !Array.isArray(cues[u.cue].speech) || saidInHook(u, hook));
    return [...new Set(kept.map((u) => u.cue))].map((i) => {
      const q = cues[i], own = kept.filter((u) => u.cue === i);
      if (own.length === units.filter((u) => u.cue === i).length) return q;
      const start = own[0].a, end = own[own.length - 1].b;
      const speech = q.speech.filter(([a, b]) => b > start && a < end).map(([a, b]) => [Math.max(a, start), Math.min(b, end)]);
      return { ...q, start, end, text: own.map((u) => u.text).join(" "), speech };
    });
  }

  // "Gancho" without AI: the phrases of the clip that can be a hook, each with what it says and its energy
  // (LascaMoments.hook picks one, ticket 27). loudness is dB per second of the source (media.analyze). A
  // phrase follows the AI's rules: lines inside the clip, never its first line, starting where a line or
  // a sentence starts, ending where a line or a word ends, up to HOOK_MAX. Its energy: how loud it is
  // against the whole video, its loudest second, how much the level moves, a loud reaction (a laugh, an
  // "ahh") in the 1.5 s after it, and a length of 2–6 s. [{ start, end, text, energy }], empty without audio.
  function hookOptions(clip, cues, loudness) {
    if (!Array.isArray(loudness) || !loudness.length) return [];
    const first = (cues || []).findIndex((q) => q.end > clip.start + 0.05 && q.start < clip.end - 0.05);
    if (first < 0) return [];
    const inside = (q, i) => i !== first && q.start >= clip.start - 0.05 && q.end <= clip.end + 0.05;
    const units = hookUnits(cues, clip.start, clip.end).filter((u) => inside(cues[u.cue], u.cue));
    const mean = loudness.reduce((s, v) => s + v, 0) / loudness.length;
    const sd = Math.sqrt(loudness.reduce((s, v) => s + (v - mean) ** 2, 0) / loudness.length) || 1;
    const z = (k) => (loudness[Math.min(loudness.length - 1, Math.max(0, k))] - mean) / sd;
    const stats = (a, b) => {
      let sum = 0, w = 0, peak = -Infinity;
      const vals = [];
      for (let k = Math.floor(a); k < b; k++) {
        const o = Math.min(b, k + 1) - Math.max(a, k);
        if (o <= 0) continue;
        sum += z(k) * o; w += o; peak = Math.max(peak, z(k)); vals.push(z(k));
      }
      const m = w ? sum / w : 0;
      return { level: m, peak, spread: Math.sqrt(vals.reduce((s, v) => s + (v - m) ** 2, 0) / (vals.length || 1)) };
    };
    const options = [];
    for (let i = 0; i < units.length; i++) {
      if (!units[i].opens) continue;
      for (let j = i; j < units.length; j++) {
        const a = units[i].a, b = units[j].b, len = b - a;
        if (len > HOOK_MAX) break;
        if (len < 1 || !units[j].closes) continue;
        const s = stats(a, b), after = stats(b, b + 1.5);
        const off = len < 2 ? 2 - len : len > 6 ? len - 6 : 0;
        const energy = s.level + 0.5 * s.peak + 0.3 * s.spread + 0.3 * Math.max(0, after.peak) - 0.4 * off;
        options.push({ start: a, end: b, text: units.slice(i, j + 1).map((u) => u.text).join(" "), energy });
      }
    }
    return options;
  }

  return {
    ASPECTS, SHORT_CAPTION_WORDS, WORD_CAPTION_WORDS, WORD_HIGHLIGHT, focusAt, halfHeights, seamHeight, captionBursts,
    MIN_REMOVED, removedOf, tidyRemoved, keptParts, clipLength, END_FADE, SEAM_FADE, HOOK_FADE_IN, exportPieces,
    HOOK_MAX, hookInside, hookTooLong, activeHook, exportHook, turnHookOn, turnHookOff, swapHook, pickHook, hookAfterEdges, hookFit, hookUnits, saidInHook, minutes, hookText, cuesInHook, hookOptions, syllables, wordTimes, wordGroups, wordCaptionAt, wordEvents, hasWordTiming, wordsApply, cueKey, correctedCues, sentences, clock, timedText,
    cueEnds, naturalEnd, snapEnd, endKind,
  };
});
