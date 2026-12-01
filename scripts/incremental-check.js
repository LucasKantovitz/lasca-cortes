// Incremental face detection on a real camera cut (review of tickets 08 and 09): extending both ends
// of a range only samples the new seconds, a cut right at the edge of the earlier range is still
// found, and the first frame of a sampled span never comes back as a cut. No window: it calls
// src/faces.js directly, with the cache in the run's own folder. Run through scripts/check-app.js
// (flow "incremental").
const assert = require("node:assert/strict");
const fs = require("node:fs");
const crypto = require("node:crypto");
const path = require("node:path");

module.exports = {
  name: "incremental",
  title: "Detecção de rosto incremental",
  fixtures: ["rosto"],
  window: false,
  async run(t) {
    const media = require("../src/media"), faces = require("../src/faces");
    const file = t.fixture("rosto");
    const cut = t.cutAt; // the first camera cut of rosto.mp4
    const st = fs.statSync(file);
    const id = crypto.createHash("sha1").update(`${file}|${st.size}|${st.mtimeMs}`).digest("hex").slice(0, 16);
    const cacheFile = path.join(process.env.LASCA_CACHE_DIR, `${id}.rostos.json`);
    fs.rmSync(cacheFile, { force: true });
    const info = await media.probe(file);
    const frames = async (a, b) => {
      let calls = 0;
      const det = await faces.detectRange(file, info, a, b, () => calls++);
      return { det, sampled: Math.max(0, calls - 2) }; // minus the 0 and 1 progress calls
    };
    // First pass ends exactly on the camera cut (snapped to the sample grid).
    const edge = Math.round(cut * faces.FPS) / faces.FPS;
    const first = await frames(3, edge);
    const second = await frames(1, Math.min(info.duration, edge + 4));
    const newPoints = Math.round((3 - 1) * faces.FPS) + Math.round(4 * faces.FPS);
    t.note(`primeira passada: ${first.sampled} quadros; segunda: ${second.sampled} (pontos novos: ${newPoints}); cortes: ${JSON.stringify(second.det.cuts.map((x) => +x.toFixed(2)))}, esperado perto de ${cut}`);
    assert.ok(second.sampled <= newPoints + 2, "só os segundos novos foram analisados");
    assert.ok(second.det.cuts.some((x) => Math.abs(x - cut) < 0.3), "o corte na borda foi encontrado");
    const spurious = second.det.cuts.filter((x) => [0.75, 2.75].some((s) => Math.abs(x - s) < 0.1));
    assert.deepEqual(spurious, [], "nenhum corte falso no início de um trecho");
    assert.ok(!("covered" in JSON.parse(fs.readFileSync(cacheFile, "utf8"))), "cache sem o campo covered");
  },
};
