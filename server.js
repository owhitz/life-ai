const express = require("express");
const multer = require("multer");
const { spawn } = require("child_process");
const fs = require("fs");
const crypto = require("crypto");

const W = +process.env.W || 540, H = +process.env.H || 960, FPS = 30;
const MAX_SECONDS = +process.env.MAX_SECONDS || 60;
const app = express();
const upload = multer({ dest: "/tmp/up", limits: { fileSize: 100 * 1024 * 1024, files: 32 } });
const jobs = {};
let chain = Promise.resolve();

app.use(express.static("public"));

// Filtros do FFmpeg para cada efeito. t = segundos desde o início do corte.
const FX = {
  "Motion Blur": "tmix=frames=3",
  "Shake": `crop=w=iw*0.93:h=ih*0.93:x='(iw-ow)/2+sin(t*45)*(iw-ow)/2':y='(ih-oh)/2+cos(t*52)*(ih-oh)/2',scale=${W}:${H}`,
  "Flash": "eq=brightness='0.7*max(0,1-t/0.18)':eval=frame",
  "RGB Split": "rgbashift=rh=-7:bh=7",
  "Glitch": "rgbashift=rh=9:bv=-9,noise=alls=22:allf=t",
  "Zoom Blur": `scale=w='trunc(${W}*(1+0.22*max(0,1-t/0.3))/2)*2':h=-2:eval=frame,crop=${W}:${H},tmix=frames=2`,
  "VHS": "noise=alls=14:allf=t,eq=saturation=0.8,rgbashift=rh=3:bh=-3,gblur=sigma=0.7",
  "Vintage": "curves=vintage",
  "Black & White": "hue=s=0,eq=contrast=1.2",
  "Neon": "eq=saturation=2:contrast=1.2",
  "Sharpen": "unsharp=5:5:1.3",
  "Color Boost": "eq=saturation=1.5:contrast=1.1",
  "Chromatic": "rgbashift=rh=4:bh=-4",
};
const GLOW = "Glow"; // precisa de filtro composto, tratado em seg()

function run(cmd, args, capture) {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args);
    let out = "", err = "";
    p.stdout.on("data", d => { if (capture) out += d; });
    p.stderr.on("data", d => { err = (err + d).slice(-1500); });
    p.on("error", rej);
    p.on("close", c => c === 0 ? res(out) : rej(new Error(cmd + " falhou: " + err.slice(-300))));
  });
}
async function duration(f) {
  try { return parseFloat(await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f], true)) || 0; }
  catch { return 0; }
}

async function seg(i, c, effs, src, out) {
  const dur = c.b - c.a;
  const args = ["-y"];
  if (/^image\//.test(src.mimetype)) {
    args.push("-loop", "1", "-t", dur.toFixed(3), "-i", src.path);
  } else {
    const d = await duration(src.path);
    const start = d > dur + 0.3 ? (i * 1.37) % (d - dur - 0.1) : 0;
    args.push("-stream_loop", "-1", "-ss", start.toFixed(2), "-t", dur.toFixed(3), "-i", src.path);
  }
  let g = `[0:v]fps=${FPS},scale=${W}:${H}:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=${W}:${H},setsar=1[v0]`;
  let k = 0;
  for (const n of effs) {
    if (n === GLOW) g += `;[v${k}]split[a${k}][b${k}];[b${k}]scale=iw/4:ih/4,gblur=sigma=6,scale=${W}:${H}[g${k}];[a${k}][g${k}]blend=all_mode=screen:all_opacity=0.55[v${k + 1}]`;
    else if (FX[n]) g += `;[v${k}]${FX[n]}[v${k + 1}]`;
    else continue;
    k++;
  }
  g += `;[v${k}]format=yuv420p[out]`;
  args.push("-filter_complex", g, "-map", "[out]", "-an", "-t", dur.toFixed(3),
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "24", "-r", String(FPS), out);
  await run("ffmpeg", args);
}

async function processJob(id, files, plan) {
  const j = jobs[id], dir = `/tmp/job_${id}`;
  fs.mkdirSync(dir, { recursive: true });
  try {
    j.status = "rendering"; j.t0 = Date.now();
    // junta cortes muito curtos no anterior
    const cuts = [];
    for (const c of plan.cuts) {
      if (cuts.length && c.b - c.a < 0.12) cuts[cuts.length - 1].b = c.b;
      else cuts.push({ ...c });
    }
    const lines = [];
    for (let i = 0; i < cuts.length; i++) {
      const c = cuts[i];
      const src = c.intro && files.intro ? files.intro : files.clips[c.clip % files.clips.length];
      const names = [...new Set(plan.effs.filter(e => e.t >= c.a - 0.001 && e.t < c.b).map(e => e.n))].slice(0, 2);
      const out = `${dir}/s${i}.mp4`;
      await seg(i, c, names, src, out);
      lines.push(`file '${out}'`);
      j.progress = Math.round(((i + 1) / cuts.length) * 90);
      console.log(`job ${id.slice(0, 6)}: corte ${i + 1}/${cuts.length} (${Math.round((Date.now() - j.t0) / 1000)}s)`);
    }
    fs.writeFileSync(`${dir}/list.txt`, lines.join("\n"));
    await run("ffmpeg", ["-y", "-f", "concat", "-safe", "0", "-i", `${dir}/list.txt`, "-i", files.music.path,
      "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-shortest",
      "-movflags", "+faststart", `${dir}/final.mp4`]);
    j.progress = 100; j.status = "done"; j.file = `${dir}/final.mp4`;
    setTimeout(() => { fs.rmSync(dir, { recursive: true, force: true }); delete jobs[id]; }, 30 * 60 * 1000);
  } catch (e) {
    j.status = "error"; j.error = String(e.message || e).slice(0, 300);
    fs.rmSync(dir, { recursive: true, force: true });
  } finally {
    [files.music, files.intro, ...files.clips].filter(Boolean).forEach(f => fs.rm(f.path, { force: true }, () => {}));
  }
}

const uploads = {};
app.post("/upload", (req, res) => {
  upload.single("file")(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "Arquivo maior que 100 MB." : "Falha ao receber o arquivo." });
    if (!req.file) return res.status(400).json({ error: "Arquivo não recebido." });
    const fid = crypto.randomUUID();
    uploads[fid] = { path: req.file.path, mimetype: req.file.mimetype, t: Date.now() };
    res.json({ fid });
  });
});
setInterval(() => {
  for (const [k, u] of Object.entries(uploads)) {
    if (Date.now() - u.t > 60 * 60 * 1000) { fs.rm(u.path, { force: true }, () => {}); delete uploads[k]; }
  }
}, 10 * 60 * 1000);

app.post("/render", express.json({ limit: "2mb" }), (req, res) => {
  const fail = (m) => res.status(400).json({ error: m });
  try {
    const b = req.body || {};
    const pick = (k) => (typeof k === "string" && uploads[k]) ? uploads[k] : null;
    const music = pick(b.music);
    const clips = (Array.isArray(b.clips) ? b.clips : []).map(pick).filter(Boolean);
    const intro = b.intro ? pick(b.intro) : null;
    if (!music || !clips.length) return fail("Arquivos não encontrados. Envie de novo.");
    const plan = b.plan || {};
    if (!Array.isArray(plan.cuts) || !Array.isArray(plan.effs) || !plan.cuts.length || plan.cuts.length > 400) return fail("Plano inválido.");
    const ok = plan.cuts.every(c => Number.isFinite(c.a) && Number.isFinite(c.b) && c.b > c.a && Number.isInteger(c.clip) && c.clip >= 0);
    if (!ok) return fail("Plano inválido.");
    plan.cuts = plan.cuts.filter(c => c.a < MAX_SECONDS).map(c => ({ ...c, b: Math.min(c.b, MAX_SECONDS) }));
    if (!plan.cuts.length) return fail("Plano inválido.");
    plan.effs = plan.effs.filter(e => e && Number.isFinite(e.t) && typeof e.n === "string");
    const id = crypto.randomUUID();
    jobs[id] = { status: "queued", progress: 0 };
    const files = { music, intro, clips };
    [b.music, b.intro, ...b.clips].forEach(k => { delete uploads[k]; });
    chain = chain.then(() => processJob(id, files, plan));
    res.json({ id });
  } catch (e) { fail("Não entendi o pedido."); }
});

app.get("/status/:id", (req, res) => {
  const j = jobs[req.params.id];
  if (!j) return res.status(404).json({ status: "error", error: "Edit não encontrada ou expirada." });
  res.json({ status: j.status, progress: j.progress, error: j.error });
});
app.get("/result/:id", (req, res) => {
  const j = jobs[req.params.id];
  if (!j || j.status !== "done") return res.sendStatus(404);
  res.sendFile(j.file);
});

app.listen(process.env.PORT || 10000, "0.0.0.0", () => console.log("Life AI Server no ar"));
