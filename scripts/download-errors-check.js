// Download errors in the Baixar tab (ticket 10), with no internet: yt-dlp downloads from a server on
// this computer that answers 404, 403 and 451, a page with no video, a live stream still going (an HLS
// playlist with no end) and a video that only exists from the second try on. Each item shows its own
// Portuguese message, yt-dlp's text under "ver detalhes", and "Tentar de novo", which downloads the video
// once it is there. Run through scripts/check-app.js (flow "erros-download").
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const media = require("../src/media");
const { checkYtDlp } = require("../src/downloader");

function serve(video) {
  let seq = 0;
  const state = { videoReady: false, hits: [] };
  const server = http.createServer((req, res) => {
    state.hits.push(req.url);
    const status = { "/sumiu": 404, "/proibido": 403, "/bloqueado": 451 }[req.url];
    if (status) { res.writeHead(status); return res.end(); }
    if (req.url === "/pagina") { res.writeHead(200, { "content-type": "text/html" }); return res.end("<html><body><p>Sem vídeo aqui.</p></body></html>"); }
    if (req.url === "/ao-vivo.m3u8") {
      seq++;
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      return res.end(`#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${seq}\n#EXTINF:2.0,\nseg${seq}.ts\n#EXTINF:2.0,\nseg${seq + 1}.ts\n`);
    }
    if (req.url === "/episodio.mp4" && state.videoReady) {
      const size = fs.statSync(video).size;
      res.writeHead(200, { "content-type": "video/mp4", "content-length": size, "accept-ranges": "none" });
      return req.method === "HEAD" ? res.end() : fs.createReadStream(video).pipe(res);
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ state, server, base: `http://127.0.0.1:${server.address().port}` })));
}

module.exports = {
  name: "erros-download",
  title: "Erros de download em português",
  fixtures: [],
  async run(t) {
    if (!(await checkYtDlp()).ok) return t.note("yt-dlp não encontrado: os erros de download não foram conferidos");
    const out = t.file("baixados");
    fs.mkdirSync(out, { recursive: true });
    const video = t.file("episodio.mp4");
    await media.run(media.FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=3",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", video]);
    const { state, server, base } = await serve(video);
    try {
      const cases = [
        ["/sumiu", /^Não encontrei essa página/, /HTTP Error 404: Not Found/],
        ["/proibido", /erro 403/, /HTTP Error 403: Forbidden/],
        ["/bloqueado", /bloqueado na sua região/, /HTTP Error 451/],
        ["/pagina", /não é de um site suportado/, /^Unsupported URL: /],
        ["/ao-vivo.m3u8", /ao vivo ainda não terminou/, /live_status: is_live/],
        ["/episodio.mp4", /^Não encontrei essa página/, /HTTP Error 404/],
      ];
      const app = await t.launch();
      t.folders.answer(out);
      await app.evaluate(`setTab("downloads");
        document.getElementById("dl-transcribe").checked = false; document.getElementById("dl-quality").value = "720";
        document.getElementById("dl-urls").value = ${JSON.stringify(cases.map(([p]) => base + p).join("\n"))}; document.getElementById("dl-start").click()`);
      const item = (p) => `downloads.find((d) => d.url === ${JSON.stringify(base + p)})`;
      const shown = (p) => app.evaluate(`(() => { const d = ${item(p)}; const li = document.querySelector('.dl-item[data-id="' + d.id + '"]');
        const more = li.querySelector(".err-detail");
        return { status: d.status, error: d.error, shown: li.querySelector(".status")?.textContent, summary: more?.querySelector("summary").textContent,
          detail: more?.querySelector("pre").textContent, open: more?.open, retry: !!li.querySelector(".retry"), file: d.file }; })()`);
      // Run from the code, the Baixador is winget's: no "Atualizar o baixador" (ticket 29).
      await app.waitFor(`document.getElementById("ytdlp-status").textContent`, { timeoutMs: 30_000, what: "a versão do yt-dlp" });
      assert.equal(await app.evaluate(`document.getElementById("ytdlp-update").hidden`), true, "o botão some rodando pelo código");
      const t0 = Date.now();
      await app.waitFor(`downloads.length === ${cases.length} && !dlRunning && downloads.every((d) => d.status === "error" || d.status === "done")`,
        { timeoutMs: 180_000, what: "os downloads terminarem" });
      t.note(`${cases.length} links com erro em ${((Date.now() - t0) / 1000).toFixed(1)} s`);

      for (const [p, msg, detail] of cases) {
        const r = await shown(p);
        t.note(`${p}: ${r.shown} · detalhe: ${r.detail.slice(0, 90)}`);
        assert.equal(r.status, "error", `${p}: ${JSON.stringify(r)}`);
        assert.match(r.shown, msg, p);
        assert.equal(r.summary, "ver detalhes", p);
        assert.match(r.detail, detail, p);
        assert.equal(r.open, false, `${p}: os detalhes começam fechados`);
        assert.ok(r.retry, `${p}: Tentar de novo`);
      }
      const live = await shown("/ao-vivo.m3u8");
      assert.ok(!fs.readdirSync(out).some((f) => /ao-vivo/.test(f)), "a live não deixou arquivo");

      // "ver detalhes" opens, and stays open when the list is drawn again.
      await app.evaluate(`document.querySelector('.dl-item[data-id="' + ${item("/sumiu")}.id + '"] .err-detail summary').click()`);
      await app.waitFor(`${item("/sumiu")}.showDetail === true`, { timeoutMs: 5_000, what: "abrir os detalhes" });
      await app.evaluate(`renderDownloads()`);
      assert.equal((await shown("/sumiu")).open, true, "os detalhes continuam abertos");
      await app.shot(t.file("erros.png"));

      // "Tentar de novo" after each kind of error: the same error again, and the video once it exists.
      state.videoReady = true;
      // Each click draws the list again, so every button is looked up after the previous click.
      await app.evaluate(`downloads.map((d) => d.id).forEach((id) => document.querySelector('.dl-item[data-id="' + id + '"] .retry').click())`);
      assert.equal(await app.evaluate(`downloads.filter((d) => d.status === "error").length`), 0, "todos voltaram para a fila");
      await app.waitFor(`!dlRunning && downloads.every((d) => d.status === "error" || d.status === "done")`, { timeoutMs: 180_000, what: "tentar de novo" });
      for (const [p, msg] of cases.slice(0, -1)) {
        const r = await shown(p);
        assert.equal(r.status, "error", p);
        assert.match(r.shown, msg, `${p} de novo`);
        assert.equal(r.open, false, `${p}: os detalhes fecham ao tentar de novo`);
      }
      const ok = await shown("/episodio.mp4");
      t.note("depois de tentar de novo:", ok.status, ok.shown);
      assert.equal(ok.status, "done", JSON.stringify(ok));
      assert.ok(ok.file && fs.existsSync(ok.file) && ok.detail === undefined, JSON.stringify(ok));
      assert.ok(live.error.split("\n\n").length === 2);
      assert.ok(state.hits.filter((h) => h === "/sumiu").length >= 2, "o 404 foi pedido de novo");
      await app.shot(t.file("tentar-de-novo.png"));
      t.noErrors(app);
    } finally {
      server.close();
    }
  },
};
