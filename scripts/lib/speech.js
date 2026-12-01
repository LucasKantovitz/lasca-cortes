// A synthetic transcript that talks like a person: one line every `every` seconds, speech for `talk` of
// them (cue.speech, word timing) and a pause after each, so a sentence ends where a clip may end
// (LascaShared.cueEnds, ticket 30). A test about glued sentences or odd timing builds its cues by hand.
//   speech(["Fala Ana do teste.", "Isso foi demais."]) → [{ start: 0, end: 3.5, text, speech: [[0, 3.5]] }, …]
function speech(texts, { every = 4, talk = 3.5 } = {}) {
  return texts.map((text, i) => ({ start: i * every, end: i * every + talk, text, speech: [[i * every, i * every + talk]] }));
}

module.exports = { speech };
