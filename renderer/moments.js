// The local search ("Busca local", GLOSSARY.md): picks clips on this computer from what is said (the
// transcript) and from the audio's energy, each with its rank and its "Motivo". Without speech, or
// without a sentence that fits the range, it picks by the sound alone. It also suggests a local clip's
// hook by the same rules (ticket 27), and plans what "Encontrar momentos" creates, with or without the AI
// (ticket 32). Loaded by the page (window.LascaMoments) and by the checks (require).
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./shared"));
  else root.LascaMoments = factory(root.LascaShared);
})(typeof self !== "undefined" ? self : this, function (S) {
  "use strict";

  const SILENT_DB = -55;
  const BY_SOUND = "Pico de energia no áudio"; // the reason of every clip picked by the sound alone
  const PEAK_Z = 1.2;   // a second this far above the video's average is a peak (reaction, laugh)
  const PAUSE = 2;      // seconds of silence between cues that end a sentence even without a full stop

  // Word lists, Portuguese only (ticket 26). Other languages keep the signals that need no words.
  const OPENERS = ["você sabia", "sabia que", "o problema é", "ninguém fala", "ninguém te conta", "a verdade é", "o segredo",
    "deixa eu te contar", "vou te contar", "vou te falar", "sabe o que", "o maior erro", "presta atenção", "imagina",
    "a primeira vez", "o pior", "o melhor", "a real é", "o que ninguém", "pouca gente sabe", "eu nunca", "nunca mais"];
  const FILLERS = new Set(["olha", "gente", "cara", "pessoal", "ó", "bom", "ah", "nossa"]);
  // Not "só" ("olha só") nor "que" ("Que coisa linda!"): at a start they rarely lean on what came before.
  const CONNECTORS = new Set(["e", "mas", "então", "entao", "aí", "ai", "daí", "porque", "pois", "tipo", "inclusive", "logo",
    "portanto", "ou", "também", "aliás", "senão", "né"]);
  const DANGLING = new Set(["isso", "isto", "aquilo", "ele", "ela", "eles", "elas", "esse", "essa", "esses", "essas",
    "aquele", "aquela", "aqueles", "aquelas", "dele", "dela", "nisso", "disso", "daquilo"]);
  const OPINION = new Set(["nunca", "sempre", "jamais", "absurdo", "absurda", "discordo", "odeio", "amo", "incrível",
    "inacreditável", "ridículo", "ridícula", "impossível", "horrível", "péssimo", "péssima", "chocante", "loucura",
    "sinceramente", "mentira", "vergonha", "medo", "chorei", "emocionante", "polêmica", "errado", "errada", "certeza", "pior", "melhor"]);
  const OPINION_PHRASES = ["mudou minha vida", "na minha opinião", "meu deus", "de jeito nenhum"];
  const NUMBER_WORDS = new Set(["dois", "duas", "três", "quatro", "cinco", "seis", "sete", "oito", "nove", "dez", "cem", "mil", "milhão", "milhões", "bilhão"]);
  const PT_WORDS = new Set(["não", "você", "é", "que", "isso", "pra", "está", "tá", "também", "muito", "ela", "ele", "foi",
    "tudo", "uma", "com", "então", "né", "eu", "lá", "nada", "ninguém", "aí"]);
  // "…, né?" asks nothing: a clause made only of these words is not a question.
  const TAGS = new Set(["né", "ne", "entendeu", "sabe", "certo", "viu", "tá", "ok", "não", "é", "hein", "concorda", "percebe"]);
  const LAUGH_TEXT = /\b(risos?|risadas?|kkk+|(ha){2,}|(rs){2,})\b/i;

  // Starting weights, to be tuned against the user's own picks (ticket 26, "Gabarito"). Energy is
  // scaled down so what is said weighs about as much as how loud it is.
  const W = { energy: 0.5, question: 0.6, opener: 0.6, number: 0.3, connector: -0.5, dangling: -0.4, opinion: 0.25, opinionMax: 0.75,
    rhythm: 0.8, laugh: 0.4, laughMax: 0.8, endsAsking: -0.3, noPause: -0.6 };

  const fmt = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
  const wordsOf = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

  // Per-second energy: z-scores against the whole video, and the score of any [a, b) stretch in O(1).
  // Score = mean loudness relative to the whole video + loud peaks (reactions, laughs)
  // + loudness variation + density of visual cuts − silence.
  function energy(loudness, cuts) {
    const n = loudness.length;
    const mean = loudness.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(loudness.reduce((a, b) => a + (b - mean) ** 2, 0) / n) || 1;
    const z = loudness.map((v) => (v - mean) / sd);
    const cutsPerSecond = new Array(n).fill(0);
    cuts.forEach((t) => { if (t < n) cutsPerSecond[Math.floor(t)]++; });
    const sums = (f) => z.reduce((acc, _, i) => { acc.push(acc[i] + f(i)); return acc; }, [0]);
    const sum = sums((i) => z[i]), sumSq = sums((i) => z[i] * z[i]), peaks = sums((i) => (z[i] > PEAK_Z ? 1 : 0));
    const silent = sums((i) => (loudness[i] < SILENT_DB ? 1 : 0)), cutCount = sums((i) => cutsPerSecond[i]);
    function score(a, b) {
      const len = b - a, at = (s) => s[b] - s[a];
      const avg = at(sum) / len;
      const variation = Math.sqrt(Math.max(0, at(sumSq) / len - avg * avg));
      return avg + 0.6 * (at(peaks) / len) * 5 + 0.3 * variation + 0.4 * Math.min(1, at(cutCount) / (len / 6)) - 2 * (at(silent) / len);
    }
    return { n, z, score };
  }

  // Joins cues into whole sentences: a sentence ends at a full stop, question or exclamation mark, or
  // at a long pause. A transcript with almost no punctuation keeps each cue as a sentence.
  function phrases(cues) {
    const ends = (t) => /[.?!…]["')\]]*$/.test(t.trim());
    const punctuated = cues.filter((c) => ends(c.text)).length >= cues.length * 0.3;
    const out = [];
    let cur = null;
    cues.forEach((c, i) => {
      if (cur && c.start - cur.end <= PAUSE && punctuated && !ends(cur.text)) {
        cur.end = c.end;
        cur.text = `${cur.text} ${c.text.trim()}`;
        cur.spoken += c.end - c.start;
        cur.cues.push(c);
        cur.last = i;
      } else {
        cur = { start: c.start, end: c.end, text: c.text.trim(), spoken: c.end - c.start, cues: [c], last: i };
        out.push(cur);
      }
    });
    return out.map(({ cues: inner, ...p }) => ({ ...p, laugh: inner.find((c) => LAUGH_TEXT.test(c.text))?.start ?? null }));
  }

  // What a sentence says about a clip that starts with it. `lists` turns the Portuguese word lists on.
  function signals(text, lists) {
    const words = wordsOf(text);
    // A clause that ends in "?" and has at least two words, not counting tag words in Portuguese.
    const question = (text.match(/[^.?!,;…]*\?/g) ?? []).some((clause) => wordsOf(clause).filter((w) => !(lists && TAGS.has(w))).length >= 2);
    const s = { question, number: /\d/.test(text), opener: null, connector: false, dangling: false, opinion: 0 };
    if (!lists) return s;
    let k = 0;
    while (k < words.length - 1 && FILLERS.has(words[k])) k++;
    const head = words.slice(k).join(" ");
    s.opener = OPENERS.find((o) => head === o || head.startsWith(`${o} `)) ?? null;
    s.number ||= words.some((w) => NUMBER_WORDS.has(w));
    s.connector = !s.opener && CONNECTORS.has(words[k]);
    s.dangling = !s.opener && DANGLING.has(words[k]);
    const joined = ` ${words.join(" ")} `;
    s.opinion = words.filter((w) => OPINION.has(w)).length + OPINION_PHRASES.filter((p) => joined.includes(` ${p} `)).length;
    return s;
  }

  // What a sentence is worth by what it says, the same rules for a clip's first sentence and for a hook:
  // [points, key], the key naming the signal for the reason (null for a penalty).
  const sayParts = (s, opinion) => [
    [s.question ? W.question : 0, "question"],
    [s.opener ? W.opener : 0, "opener"],
    [s.number ? W.number : 0, "number"],
    [s.connector ? W.connector : 0, null],
    [s.dangling ? W.dangling : 0, null],
    [Math.min(W.opinionMax, W.opinion * opinion), "opinion"],
  ];
  // A clip names its opinion only with two words of it or more; a hook, a few seconds long, with one.
  const CLIP_WHY = { question: () => "Começa com pergunta", opener: (s) => `Começa com "${s.opener}"`, number: () => "Número na primeira frase", opinion: (s, n) => (n >= 2 ? "Opinião forte" : null) };
  const HOOK_WHY = { question: () => "é uma pergunta", opener: (s) => `abre com "${s.opener}"`, number: () => "tem um número", opinion: () => "tem opinião forte" };
  const HOOK_BY_SOUND = "é a fala mais animada do corte"; // the energy chose among phrases that say as much
  const HOOK_ALONE = "se entende sozinha"; // the others start mid-story ("mas…", "isso…")

  // Portuguese when the transcription says so; with "auto" (or nothing), when its words look Portuguese.
  function usesWordLists(cues, language) {
    if (language === "pt") return true;
    if (language && language !== "auto") return false;
    const words = cues.slice(0, 300).flatMap((c) => wordsOf(c.text));
    return words.length > 0 && words.filter((w) => PT_WORDS.has(w)).length / words.length >= 0.12;
  }

  // Clips made of whole sentences, scored by energy and by what is said; the best ones that don't overlap.
  function pickBySpeech(loudness, cuts, { minLength, maxLength, count, cues, language }) {
    const lists = usesWordLists(cues, language);
    const e = energy(loudness, cuts);
    // Each sentence ends where its talking stops, plus a breath of the silence after it (ticket 30);
    // natural: that silence is a real pause, not the next sentence starting at once. A sentence with no
    // closing punctuation only ends at a PAUSE (or the transcript's end), which is natural too.
    const closes = new Map(S.cueEnds(cues).map((c) => [c.cue, c]));
    const ph = phrases(cues).filter((p) => p.start < e.n).map((p) => {
      const close = closes.get(p.last);
      return { ...p, end: Math.min(close ? close.end : p.end, e.n), natural: close ? close.natural : true, ...signals(p.text, lists) };
    });
    // Loud seconds nobody speaks over read as laughs; so do cues transcribed as laughter.
    const spoken = new Array(e.n).fill(false);
    cues.forEach((c) => { for (let i = Math.max(0, Math.floor(c.start)); i < Math.min(e.n, Math.ceil(c.end)); i++) if (c.start < i + 1 && c.end > i) spoken[i] = true; });
    const laughs = [];
    for (let i = 0; i < e.n; i++) if (e.z[i] > PEAK_Z && !spoken[i] && !(i > 0 && e.z[i - 1] > PEAK_Z && !spoken[i - 1])) laughs.push(i);
    ph.forEach((p) => { if (p.laugh !== null) laughs.push(p.laugh); });
    laughs.sort((a, b) => a - b);

    const candidates = [];
    for (let i = 0; i < ph.length; i++) {
      let said = 0, opinion = 0;
      for (let j = i; j < ph.length; j++) {
        const start = ph[i].start, end = ph[j].end, len = end - start;
        if (len > maxLength) break;
        said += ph[j].spoken;
        opinion += ph[j].opinion;
        if (len < minLength) continue;
        candidates.push(scoreClip({ start, end, first: ph[i], last: ph[j], coverage: Math.min(1, said / len), opinion }, e, laughs));
      }
    }
    if (!candidates.length) return [];
    candidates.sort((x, y) => y.score - x.score);
    const chosen = [];
    for (const c of candidates) {
      if (chosen.length >= count) break;
      if (!chosen.some((x) => c.start < x.end && c.end > x.start)) chosen.push(c);
    }
    return ranked(chosen.map(({ start, end, score, reason }) => ({ start, end, score, reason })));
  }

  function scoreClip({ start, end, first, last, coverage, opinion }, e, laughs) {
    const a = Math.floor(start), b = Math.max(a + 1, Math.min(e.n, Math.ceil(end)));
    const energyScore = e.score(a, b);
    const inside = laughs.filter((t) => t >= start && t < end);
    const parts = [
      ...sayParts(first, opinion).map(([v, key]) => [v, key && CLIP_WHY[key](first, opinion)]),
      [W.rhythm * (coverage - 0.8), null],
      [Math.min(W.laughMax, W.laugh * inside.length), inside.length ? `Risada aos ${fmt(Math.round(inside[0] - start))}` : null],
      [last.question && last !== first ? W.endsAsking : 0, null],
      [last.natural ? 0 : W.noPause, null],
    ];
    const score = W.energy * energyScore + parts.reduce((s, [v]) => s + v, 0);
    // What is said comes first in the reason; rhythm and energy, true of most podcast talk, only fill free places.
    const why = parts.filter(([v, text]) => v > 0 && text).sort((x, y) => y[0] - x[0]).map(([, text]) => text);
    if (energyScore > 1) why.push("Muita energia");
    if (coverage >= 0.9) why.push("Fala sem pausas");
    why.splice(3);
    return { start, end, score, reason: motive(why.length ? why : ["Frases completas"]) };
  }

  // "Começa com pergunta · risada aos 0:12": the first reason capitalized, the others not.
  const motive = (why) => why.map((t, i) => (i ? t[0].toLowerCase() + t.slice(1) : t)).join(" · ");

  // Best first gets rank 1; scores spread over 0–1; returned in time order.
  function ranked(chosen) {
    const byScore = [...chosen].sort((x, y) => y.score - x.score);
    const max = byScore[0]?.score, min = byScore[byScore.length - 1]?.score;
    return byScore
      .map((c, i) => ({ ...c, rank: i + 1, score: max === min ? 1 : (c.score - min) / (max - min) }))
      .sort((x, y) => x.start - y.start);
  }

  // By the sound alone: finds the liveliest stretches and lets each one take the length its content
  // has, within [minLength, maxLength]: a region grows from an energy peak while the (smoothed) energy
  // stays above the video's average, is padded up to the minimum, and capped at the maximum.
  function pickByEnergy(loudness, cuts, { minLength, maxLength, count }) {
    const n = loudness.length;
    if (n === 0) return [];
    const maxLen = Math.max(5, Math.min(maxLength, n));
    const minLen = Math.max(1, Math.min(minLength, maxLen));
    const e = energy(loudness, cuts);
    const { z } = e;

    // 5 s moving average, so single loud words don't end a region early.
    const smooth = z.map((_, i) => {
      let s = 0, k = 0;
      for (let j = Math.max(0, i - 2); j <= Math.min(n - 1, i + 2); j++) { s += z[j]; k++; }
      return s / k;
    });

    const covered = new Array(n).fill(false);
    const seeds = [...smooth.keys()].sort((a, b) => smooth[b] - smooth[a]);
    const regions = [];
    for (const seed of seeds) {
      if (covered[seed]) continue;
      let a = seed, b = seed + 1; // [a, b)
      const free = (i) => i >= 0 && i < n && !covered[i];
      while (b - a < maxLen) {
        const left = free(a - 1) ? smooth[a - 1] : -Infinity;
        const right = free(b) ? smooth[b] : -Infinity;
        if (left === -Infinity && right === -Infinity) break;
        // Past the minimum, only keep growing into above-average energy.
        if (b - a >= minLen && Math.max(left, right) < 0) break;
        if (left >= right) a--; else b++;
      }
      for (let i = a; i < b; i++) covered[i] = true;
      if (b - a < minLen) continue; // squeezed between other regions
      regions.push({ start: a, end: b, score: e.score(a, b) });
    }

    // Quieter-than-average stretches only got here by padding; they're not highlights.
    regions.sort((x, y) => y.score - x.score);
    const lively = regions.filter((r, i) => i === 0 || r.score > 0);
    const chosen = lively.slice(0, count).sort((x, y) => x.start - y.start);

    // Land the edges on pauses: trim silent seconds off both ends, then move the start back to the
    // quietest second just before it — never below the minimum, above the maximum, or into a neighbour.
    // The end moves on to the middle of the quietest of the next 3 seconds, if it is quieter (ticket 30:
    // no transcript to find the end of a sentence by, so a dip in the sound is the pause). Never back:
    // a quiet second before the end may be the middle of a sentence.
    chosen.forEach((c, i) => {
      const prevEnd = i > 0 ? chosen[i - 1].end : 0;
      const nextStart = i + 1 < chosen.length ? chosen[i + 1].start : n;
      let { start, end } = c;
      while (end - start > minLen && loudness[start] < SILENT_DB) start++;
      while (end - start > minLen && loudness[end - 1] < SILENT_DB) end--;
      let best = start;
      for (let s = Math.max(prevEnd, start - 3); s < start; s++) {
        if (end - s <= maxLen && loudness[s] < loudness[best]) best = s;
      }
      let quiet = end - 1;
      for (let s = end; s < Math.min(nextStart, end + 3, n); s++) {
        if (s + 0.5 - best <= maxLen && loudness[s] < loudness[quiet]) quiet = s;
      }
      c.start = best;
      c.end = loudness[quiet] < loudness[end - 1] ? quiet + 0.5 : end;
    });
    return ranked(chosen.map((c) => ({ ...c, reason: BY_SOUND })));
  }

  // "Gancho" without AI (ticket 27): among the phrases that can open the clip (LascaShared.hookOptions),
  // the one that says the most by the local search's rules: how its first sentence starts, and the opinion
  // in all of it. The energy only breaks ties. why says what decided, for the card ("Gancho sugerido pela
  // Lasca: é uma pergunta"). { start, end, why } or null.
  function hook(clip, cues, loudness, language) {
    const lists = usesWordLists(cues, language);
    const options = S.hookOptions(clip, cues, loudness).map((o) => {
      const opening = o.text.match(/^.*?[.?!…]+(?=\s|$)/)?.[0] ?? o.text;
      const sig = { ...signals(opening, lists), opinion: signals(o.text, lists).opinion };
      const parts = sayParts(sig, sig.opinion);
      return { ...o, sig, parts, sayScore: parts.reduce((t, [v]) => t + v, 0) };
    });
    if (!options.length) return null;
    const most = Math.max(...options.map((o) => o.sayScore));
    const tied = options.filter((o) => o.sayScore > most - 1e-9);
    const best = tied.reduce((x, y) => (y.energy > x.energy ? y : x));
    const [top] = best.parts.filter(([v]) => v > 0).sort((x, y) => y[0] - x[0]);
    const why = top ? HOOK_WHY[top[1]](best.sig) : tied.some((o) => o.start !== best.start) ? HOOK_BY_SOUND : HOOK_ALONE;
    return { start: best.start, end: best.end, why };
  }

  // opts: { minLength, maxLength, count, cues?, language? } → [{ start, end, score, rank, reason }] in time order.
  function pick(loudness, cuts, opts) {
    const bySpeech = opts.cues?.length && loudness.length ? pickBySpeech(loudness, cuts, opts) : [];
    return bySpeech.length ? bySpeech : pickByEnergy(loudness, cuts, opts);
  }

  // "Encontrar momentos" once the click has what it needs (ticket 32): the clips to create (start, end and
  // their fields), the message and whether it is an error. With the AI's answer, its clips; when it
  // failed (aiError, its text), the local search stands in; without the AI, the local search. note is
  // added to the local search's message (a failed transcription).
  function plan({ loudness, cuts, cues, language, options, duration, note = "", ai, aiError }) {
    if (ai !== undefined) {
      const n = ai.clips.length;
      // The AI picks lines; the end goes to a natural one (ticket 30), not past the next clip or the hook's phrase.
      const fitEnd = (c) => {
        const next = Math.min(...ai.clips.filter((o) => o.start > c.start).map((o) => o.start));
        const fit = S.naturalEnd(cues, { start: c.start, end: c.end, minLength: options.minLength, maxLength: Math.min(options.maxLength, next - c.start), after: c.hook?.end });
        return fit ? Math.min(fit.end, duration) : c.end;
      };
      const clips = ai.clips.map((c) => ({
        start: c.start, end: fitEnd(c), score: 1 - (c.rank - 1) / Math.max(1, n), rank: c.rank, reason: c.reason, source: "ia",
        hookAi: c.hook, title: c.title, description: c.description, hashtags: c.hashtags,
      }));
      const cost = ai.cost < 0.01 ? "menos de US$ 0,01" : `cerca de US$ ${ai.cost.toFixed(2).replace(".", ",")}`;
      return { clips, kind: "", message: n ? `A IA escolheu ${n} corte${n > 1 ? "s" : ""}, do melhor para o pior (${cost}).` : "A IA não encontrou trechos que funcionem sozinhos. Tente uma faixa de duração maior." };
    }
    const found = pick(loudness, cuts, { ...options, cues, language });
    const how = found.some((h) => h.reason !== BY_SOUND) ? "fala e energia do áudio" : "energia do áudio";
    const clips = found.map((h) => ({ start: h.start, end: h.end, score: h.score, rank: h.rank, reason: h.reason, source: "local" }));
    if (aiError !== undefined) return { clips, kind: "error", message: `A IA falhou: ${aiError} Usei a análise local da ${how}.` };
    const n = clips.length;
    return { clips, kind: "", message: n ? `${n} momento${n > 1 ? "s" : ""} encontrado${n > 1 ? "s" : ""} pela ${how}, do melhor para o pior.${note}` : `Não encontrei trechos — o vídeo pode ser curto demais para essa duração.${note}` };
  }

  return { pick, hook, plan, BY_SOUND, __test: { phrases, signals } };
});
