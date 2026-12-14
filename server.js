const express = require("express");
const multer = require("multer");
const { spawn } = require("child_process");
const fs = require("fs");
const crypto = require("crypto");

const W = +process.env.W || 540, H = +process.env.H || 960, FPS = 30;
const MAX_SECONDS = +process.env.MAX_SECONDS || 60;
const FONT = process.env.FONT || "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";
const app = express();
const upload = multer({ dest: "/tmp/up", limits: { fileSize: 100 * 1024 * 1024, files: 32 } });
const jobs = {}, uploads = {};
let chain = Promise.resolve();
app.use(express.static("public"));

// ---------- efeitos ----------
// HIT: efeito curto que "bate" no começo do corte (t = segundos desde o início do corte)
const HIT = {
  "Flash": "eq=brightness='0.8*max(0,1-t/0.2)':eval=frame",
  "Zoom Blur": `scale=w='trunc(${W}*(1+0.25*max(0,1-t/0.3))/2)*2':h=-2:eval=frame,crop=${W}:${H},tmix=frames=2:enable='lt(t,0.3)'`,
  "Shake": `crop=w=iw*0.94:h=ih*0.94:x='(iw-ow)/2+sin(t*60)*(iw-ow)/2*max(0,1-t/0.3)':y='(ih-oh)/2+cos(t*70)*(ih-oh)/2*max(0,1-t/0.3)',scale=${W}:${H}`,
  "RGB Split": "rgbashift=rh=-9:bh=9:enable='lt(t,0.3)'",
  "Glitch": "rgbashift=rh=10:bv=-10:enable='lt(t,0.25)',noise=alls=30:allf=t:enable='lt(t,0.25)'",
  "Motion Blur": "tmix=frames=4:enable='lt(t,0.35)'",
  "Chromatic": "rgbashift=rh=5:bh=-5:enable='lt(t,0.3)'",
  "Strobe": "eq=brightness='0.75*lt(t,0.21)*max(0,1-mod(t,0.07)/0.05)':eval=frame",
  "Spin Blur": `scale=${Math.round(W * 1.45)}:${Math.round(H * 1.45)},rotate=a='0.35*max(0,1-t/0.35)':ow=iw:oh=ih:c=black,crop=${W}:${H},tmix=frames=3:enable='lt(t,0.35)'`,
  "Slide": `pad=w=iw*2:h=ih:x=0:y=0:color=black,crop=w=${W}:h=${H}:x='${W}*max(0,1-t/0.2)':y=0,tmix=frames=2:enable='lt(t,0.2)'`,
  "Fade": "fade=t=in:st=0:d=0.18:color=black",
};
// GRADE: visual constante, igual em todos os cortes (edit consistente)
const GRADE = {
  "Color Boost": "eq=saturation=1.45:contrast=1.08",
  "Vintage": "curves=vintage,noise=alls=10:allf=t",
  "VHS": "noise=alls=10:allf=t,eq=saturation=0.85,rgbashift=rh=2:bh=-2",
  "Black & White": "hue=s=0,eq=contrast=1.2",
  "Neon": "eq=saturation=1.9:contrast=1.15",
  "Sharpen": "unsharp=5:5:1.0",
  "Grain": "noise=alls=16:allf=t+u",
  "Glow": null, // composto, tratado em seg()
};
const STYLES = {
  Velocity: { cut: 2, hits: ["Zoom Blur", "Motion Blur"], grade: ["Color Boost"], vel: true },
  Flow: { cut: 4, hits: ["Motion Blur", "Chromatic"], grade: ["Glow"], vel: true },
  Hardstyle: { cut: 1, hits: ["Shake", "Flash", "Glitch"], grade: ["Sharpen"] },
  Phonk: { cut: 2, hits: ["Shake", "Glitch", "RGB Split"], grade: ["VHS"] },
  Reverse: { cut: 4, hits: ["Glitch", "RGB Split"], grade: ["Neon"] },
  Mixtape: { cut: 4, hits: ["Spin Blur", "Flash"], grade: ["Vintage"] },
  Manga: { cut: 2, hits: ["Flash", "Shake"], grade: ["Black & White", "Sharpen"] },
  Hoodtrap: { cut: 2, hits: ["RGB Split", "Zoom Blur"], grade: ["Neon"] },
};

// ---------- utilidades ----------
function run(cmd, args, timeoutMs) {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args);
    let out = "", err = "";
    if (timeoutMs) setTimeout(() => { p.kill("SIGKILL"); }, timeoutMs);
    p.stdout.on("data", d => { out += d; });
    p.stderr.on("data", d => { err = (err + d).slice(-400000); });
    p.on("error", rej);
    p.on("close", c => c === 0 ? res({ out, err }) : rej(new Error(cmd + " falhou: " + err.slice(-300))));
  });
}
async function duration(f) {
  try { return parseFloat((await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f])).out) || 0; }
  catch { return 0; }
}
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const num = (s, re) => [...s.matchAll(re)].map(m => parseFloat(m[1]));

// ---------- análise ----------
// Curva de movimento do clip (4 amostras por segundo) e cortes de cena dentro dele
async function sampleClip(path, fast, ms) {
  const vf = "scale=96:-2,format=gray,tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-";
  const args = fast
    ? ["-v", "error", "-skip_frame", "nokey", "-t", "120", "-i", path, "-an", "-vf", vf, "-fps_mode", "passthrough", "-f", "null", "-"]
    : ["-v", "error", "-t", "90", "-i", path, "-an", "-vf", "fps=4," + vf, "-f", "null", "-"];
  const { out } = await run("ffmpeg", args, ms);
  return [...out.matchAll(/pts_time:([\d.]+)\s+lavfi\.signalstats\.YAVG=([\d.]+)/g)].map(m => ({ t: +m[1], v: +m[2] }));
}
// análise completa (4 amostras/s); se demorar demais, cai pro modo rápido (só quadros-chave)
async function analyzeClip(f, forceFast) {
  if (/^image\//.test(f.mimetype)) return { img: true, scenes: [[0, 3]], pts: [], usable: 3 };
  const dur = await duration(f.path);
  let pts = [];
  if (!forceFast) { try { pts = await sampleClip(f.path, false, 20000); } catch (e) {} }
  if (!pts.length) { try { pts = await sampleClip(f.path, true, 30000); } catch (e) {} }
  const thr = Math.max(30, 3 * median(pts.map(p => p.v)) + 10);
  const cuts = pts.filter(p => p.v > thr).map(p => p.t);
  const b = [0, ...cuts, dur];
  const scenes = [];
  for (let i = 0; i < b.length - 1; i++) {
    const a = b[i] + (i ? 0.05 : 0.05), z = b[i + 1] - (i < b.length - 2 ? 0.35 : 0.1);
    if (z - a >= 0.4) scenes.push([a, z]);
  }
  if (!scenes.length) scenes.push([0.05, Math.max(0.5, dur - 0.1)]);
  return { img: false, dur, scenes, pts, usable: scenes.reduce((s, [a, z]) => s + (z - a), 0) };
}
// Edit de exemplo: ritmo (duração típica do plano) e cor
async function analyzeRef(path) {
  const r = { shot: 0, sat: 0 };
  try {
    const { err } = await run("ffmpeg", ["-i", path, "-an", "-vf", "select='gt(scene,0.3)',showinfo", "-f", "null", "-"]);
    const t = num(err, /pts_time:([\d.]+)/g).filter((x, i, a) => i === 0 || x - a[i - 1] > 0.4);
    const gaps = t.slice(1).map((x, i) => x - t[i]).filter(g => g < 4);
    if (gaps.length >= 3) r.shot = median(gaps);
  } catch (e) {}
  try {
    const { out } = await run("ffmpeg", ["-v", "error", "-t", "40", "-i", path, "-an", "-vf",
      "fps=2,scale=96:-2,signalstats,metadata=print:key=lavfi.signalstats.SATAVG:file=-", "-f", "null", "-"]);
    const v = num(out, /SATAVG=([\d.]+)/g);
    if (v.length) r.sat = v.reduce((a, b) => a + b, 0) / v.length;
  } catch (e) {}
  return r;
}

// ---------- o "editor" ----------
function winScore(c, s, d) {
  const v = c.pts.filter(p => p.t >= s && p.t <= s + d).map(p => Math.min(p.v, 40));
  if (v.length) return v.reduce((a, b) => a + b, 0) / v.length;
  if (!c.pts.length) return 1;
  const mid = s + d / 2, n = c.pts.reduce((b, p) => Math.abs(p.t - mid) < Math.abs(b.t - mid) ? p : b);
  return Math.min(n.v, 40);
}
const overlaps = (list, s, e) => list.some(([a, b]) => s < b + 0.1 && e > a - 0.1);

function bestWindow(infos, d, used, lastCi, allowOverlap) {
  let best = null;
  infos.forEach((c, ci) => {
    if (c.img) { const sc = 0.5 - 0.1 * used[ci].length; if (!best || sc > best.sc) best = { ci, start: 0, sc }; return; }
    for (const [a, z] of c.scenes) {
      for (let s = a; s + d <= z + 1e-6; s += 0.25) {
        if (!allowOverlap && overlaps(used[ci], s, s + d)) continue;
        const sc = winScore(c, s, d) * (lastCi === ci ? 0.85 : 1) * (allowOverlap ? 0.5 : 1);
        if (!best || sc > best.sc) best = { ci, start: s, sc };
      }
    }
  });
  return best;
}

function buildPlan(P, infos, hasIntro, ref) {
  const style = STYLES[P.style] || STYLES.Velocity;
  const chosen = P.fx || [];
  const vel = chosen.includes("Velocity") || !!style.vel;
  const bi = 60 / (P.bpm || 110);
  let cut = P.cut || style.cut;
  if (ref && ref.shot) cut = Math.max(1, Math.min(8, Math.round(ref.shot / bi)));
  const musicDur = Math.min(P.dur, MAX_SECONDS);
  // fatias de tempo, cada uma começando numa batida
  const slots = [];
  let t0 = 0;
  if (hasIntro) {
    const nb = P.beats.find(t => t >= 2);
    const ie = nb && nb < musicDur - 1 ? nb : Math.min(2.5, musicDur / 6);
    slots.push({ a: 0, b: ie, s: 0, intro: true });
    t0 = ie;
  }
  const sel = [];
  P.beats.forEach((t, i) => { if (t > t0 + 0.05 && t < musicDur - 0.3) sel.push(i); });
  const pick = sel.filter((_, k) => k % cut === 0);
  const pts = [t0, ...pick.map(i => P.beats[i]), musicDur];
  for (let k = 0; k < pts.length - 1; k++) {
    if (pts[k + 1] - pts[k] < 0.3 && slots.length > (hasIntro ? 1 : 0)) { slots[slots.length - 1].b = pts[k + 1]; continue; }
    slots.push({ a: pts[k], b: pts[k + 1], s: k ? (P.str[pick[k - 1]] || 0) : 0, intro: false });
  }
  // regra de duração: se os clips acabam antes da música, a edit termina 2s depois do fim dos clips
  const footage = infos.reduce((s, c) => s + c.usable, 0) * 0.92;
  let acc = 0, keep = slots.length, truncated = false;
  for (let i = 0; i < slots.length; i++) {
    if (slots[i].intro) continue;
    acc += slots[i].b - slots[i].a;
    if (acc > footage) { keep = Math.max(i, hasIntro ? 2 : 1); truncated = true; break; }
  }
  slots.length = keep;
  const vidEnd = slots[slots.length - 1].b;
  const total = truncated ? vidEnd + 2 : vidEnd;
  // escolher os melhores momentos: os cortes mais fortes (drops) pegam os melhores trechos
  const body = slots.filter(s => !s.intro);
  const strong = [...body].sort((x, y) => y.s - x.s);
  const dropThr = (strong[Math.floor(strong.length * 0.25)] || { s: Infinity }).s;
  const used = infos.map(() => []);
  body.forEach(s => { s.drop = s.s >= dropThr && s.s > 0; });
  const order = [...body].sort((x, y) => (y.drop - x.drop) || (y.s - x.s));
  for (const s of order) {
    const d = s.b - s.a, i = slots.indexOf(s);
    s.vel = vel && !s.drop && d >= 0.7 && body.indexOf(s) % 2 === 1;
    const dd = s.vel ? d * 1.25 + 0.1 : d;
    const near = slots[i - 1] && slots[i - 1].ci !== undefined ? slots[i - 1].ci : (slots[i + 1] || {}).ci;
    let w = bestWindow(infos, dd, used, near, false) || bestWindow(infos, dd, used, near, true);
    if (!w) { const ci = infos.findIndex(c => !c.img) >= 0 ? infos.findIndex(c => !c.img) : 0; w = { ci, start: infos[ci].scenes[0][0] }; }
    s.ci = w.ci; s.start = w.start; used[w.ci].push([w.start, w.start + dd]);
  }
  // efeitos: cor igual na edit toda, hits só nas batidas
  const grade = [...new Set([...chosen.filter(n => n in GRADE), ...(chosen.some(n => n in GRADE) ? [] : style.grade), ...(ref && ref.sat > 14 ? ["Color Boost"] : [])])].slice(0, 2);
  let pool = chosen.filter(n => n in HIT);
  if (!pool.length) pool = style.hits;
  body.forEach((s, k) => {
    s.fx = [];
    if (s.drop) { s.fx.push("Strobe"); s.fx.push(pool.find(n => n !== "Flash" && n !== "Strobe") || "Zoom Blur"); }
    else if (k % 2 === 0) s.fx.push(pool[k % pool.length]);
    s.fx = [...new Set(s.fx)].slice(0, 2);
  });
  slots.forEach((s, i) => { s.text = !!P.text && (i === 0 || i === slots.length - 1); });
  return { slots, grade, total, vidEnd, truncated, cut };
}

// ---------- render ----------
async function seg(src, start, dur, hits, grade, out, opt = {}) {
  const args = ["-y"];
  if (/^image\//.test(src.mimetype)) args.push("-loop", "1", "-t", dur.toFixed(3), "-i", src.path);
  else args.push("-stream_loop", "-1", "-ss", start.toFixed(2), "-t", (opt.vel ? dur * 1.25 + 0.1 : dur).toFixed(3), "-i", src.path);
  // velocity: começa em câmera lenta (0.5x) e acelera (2x) no tempo do corte
  const pre = opt.vel ? `setpts='if(lt(T,${(dur * 0.25).toFixed(3)}),T/0.5,${(dur * 0.5).toFixed(3)}+(T-${(dur * 0.25).toFixed(3)})/2)/TB',` : "";
  let g = `[0:v]${pre}fps=${FPS},scale=${W}:${H}:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=${W}:${H},setsar=1[v0]`;
  let k = 0;
  for (const n of hits) if (HIT[n]) { g += `;[v${k}]${HIT[n]}[v${k + 1}]`; k++; }
  for (const n of grade) {
    if (n === "Glow") g += `;[v${k}]split[a${k}][b${k}];[b${k}]scale=iw/4:ih/4,gblur=sigma=6,scale=${W}:${H}[g${k}];[a${k}][g${k}]blend=all_mode=screen:all_opacity=0.4[v${k + 1}]`;
    else if (GRADE[n]) g += `;[v${k}]${GRADE[n]}[v${k + 1}]`;
    else continue;
    k++;
  }
  if (opt.textfile) { g += `;[v${k}]drawtext=fontfile=${FONT}:textfile=${opt.textfile}:fontsize=${opt.fs}:fontcolor=white:borderw=4:bordercolor=0xff2a7a@0.9:x=(w-text_w)/2:y='h*0.72-(1-min(1,t/0.25))*40':alpha='min(1,t/0.2)'[v${k + 1}]`; k++; }
  g += `;[v${k}]format=yuv420p[out]`;
  args.push("-filter_complex", g, "-map", "[out]", "-an", "-t", dur.toFixed(3), "-c:v", "libx264", "-preset", "ultrafast", "-crf", "24", "-r", String(FPS), out);
  await run("ffmpeg", args);
}

async function processJob(id, files, P) {
  const j = jobs[id], dir = `/tmp/job_${id}`;
  fs.mkdirSync(dir, { recursive: true });
  j.t0 = Date.now();
  try {
    j.status = "rendering"; j.stage = "Estudando os clips";
    const ref = files.ref ? await analyzeRef(files.ref.path) : null;
    const infos = [];
    for (let i = 0; i < files.clips.length; i++) { j.stage = `Estudando clip ${i + 1} de ${files.clips.length}`; infos.push(await analyzeClip(files.clips[i], Date.now() - j.t0 > 40000)); j.progress = Math.round(((i + 1) / files.clips.length) * 25); }
    j.stage = "Montando a edit";
    const plan = buildPlan(P, infos, !!files.intro, ref);
    let tf = null, tsize = 0;
    if (P.text && fs.existsSync(FONT)) {
      tf = `${dir}/text.txt`; fs.writeFileSync(tf, P.text);
      tsize = Math.max(26, Math.min(Math.round(W * 0.1), Math.floor((W * 0.9) / (P.text.length * 0.72))));
    }
    const lines = [];
    let last = null;
    for (let i = 0; i < plan.slots.length; i++) {
      const s = plan.slots[i], d = s.b - s.a;
      const src = s.intro ? files.intro : files.clips[s.ci];
      const out = `${dir}/s${i}.mp4`;
      await seg(src, s.intro ? 0 : s.start, d, s.fx || [], plan.grade, out, { vel: s.vel, textfile: s.text ? tf : null, fs: tsize });
      lines.push(`file '${out}'`); last = out;
      j.progress = 25 + Math.round(((i + 1) / plan.slots.length) * 65);
      console.log(`job ${id.slice(0, 6)}: corte ${i + 1}/${plan.slots.length} (${Math.round((Date.now() - j.t0) / 1000)}s)`);
    }
    j.stage = "Finalizando";
    if (plan.truncated) { // 2s finais: último frame escurecendo
      await run("ffmpeg", ["-y", "-sseof", "-0.2", "-i", last, "-frames:v", "1", `${dir}/last.png`]);
      await run("ffmpeg", ["-y", "-loop", "1", "-framerate", String(FPS), "-i", `${dir}/last.png`, "-t", "2", "-vf", "fade=t=out:st=0.4:d=1.6,format=yuv420p",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "24", "-r", String(FPS), `${dir}/tail.mp4`]);
      lines.push(`file '${dir}/tail.mp4'`);
    }
    fs.writeFileSync(`${dir}/list.txt`, lines.join("\n"));
    const L = plan.total;
    await run("ffmpeg", ["-y", "-f", "concat", "-safe", "0", "-i", `${dir}/list.txt`, "-i", files.music.path,
      "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k",
      "-af", `afade=t=out:st=${Math.max(0, L - 1.5).toFixed(2)}:d=1.5`, "-t", L.toFixed(2), "-movflags", "+faststart", `${dir}/final.mp4`]);
    j.progress = 100; j.status = "done"; j.file = `${dir}/final.mp4`;
    j.info = { cortes: plan.slots.length, duracao: +L.toFixed(1), cortaMusica: plan.truncated, corte: plan.cut, cor: plan.grade };
    setTimeout(() => { fs.rmSync(dir, { recursive: true, force: true }); delete jobs[id]; }, 30 * 60 * 1000);
  } catch (e) {
    j.status = "error"; j.error = String(e.message || e).slice(0, 300);
    fs.rmSync(dir, { recursive: true, force: true });
  } finally {
    [files.music, files.intro, files.ref, ...files.clips].filter(Boolean).forEach(f => fs.rm(f.path, { force: true }, () => {}));
  }
}

// ---------- rotas ----------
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
  for (const [k, u] of Object.entries(uploads)) if (Date.now() - u.t > 60 * 60 * 1000) { fs.rm(u.path, { force: true }, () => {}); delete uploads[k]; }
}, 10 * 60 * 1000);

app.post("/render", express.json({ limit: "2mb" }), (req, res) => {
  const fail = (m) => res.status(400).json({ error: m });
  try {
    const b = req.body || {};
    const pick = (k) => (typeof k === "string" && uploads[k]) ? uploads[k] : null;
    const music = pick(b.music), intro = b.intro ? pick(b.intro) : null, ref = b.ref ? pick(b.ref) : null;
    const clips = (Array.isArray(b.clips) ? b.clips : []).map(pick).filter(Boolean);
    if (!music || !clips.length) return fail("Arquivos não encontrados. Envie de novo.");
    const p = b.plan || {};
    const ok = a => Array.isArray(a) && a.length <= 2000 && a.every(Number.isFinite);
    if (!ok(p.beats) || !ok(p.str) || p.beats.length !== p.str.length || !Number.isFinite(p.dur) || p.dur < 3) return fail("Plano inválido.");
    const P = {
      beats: p.beats, str: p.str, dur: p.dur, bpm: Number.isFinite(p.bpm) ? p.bpm : 110,
      style: STYLES[p.style] ? p.style : "Velocity",
      cut: Number.isInteger(p.cut) && p.cut >= 1 && p.cut <= 8 ? p.cut : 0,
      fx: (Array.isArray(p.fx) ? p.fx : []).filter(n => typeof n === "string" && (n in HIT || n in GRADE || n === "Velocity")),
      text: typeof p.text === "string" ? p.text.replace(/[^\p{L}\p{N} !?.,'+&-]/gu, "").slice(0, 40).trim().toUpperCase() : "",
    };
    const id = crypto.randomUUID();
    jobs[id] = { status: "queued", progress: 0 };
    const files = { music, intro, ref, clips };
    [b.music, b.intro, b.ref, ...b.clips].forEach(k => { delete uploads[k]; });
    chain = chain.then(() => processJob(id, files, P));
    res.json({ id });
  } catch (e) { fail("Não entendi o pedido."); }
});
app.get("/status/:id", (req, res) => {
  const j = jobs[req.params.id];
  if (!j) return res.status(404).json({ status: "error", error: "Edit não encontrada ou expirada." });
  res.json({ status: j.status, progress: j.progress, stage: j.stage, info: j.info, error: j.error });
});
app.get("/result/:id", (req, res) => {
  const j = jobs[req.params.id];
  if (!j || j.status !== "done") return res.sendStatus(404);
  res.sendFile(j.file);
});
app.listen(process.env.PORT || 10000, "0.0.0.0", () => console.log("Life AI Server no ar"));
module.exports = { processJob, jobs, buildPlan, analyzeClip, analyzeRef };
 
