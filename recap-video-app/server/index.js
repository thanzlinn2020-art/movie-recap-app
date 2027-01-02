// Lynn Recap Video App server: Express API + static React build + FFmpeg jobs.
// Projects are stored on the server filesystem under data/projects/<id>/.
import express from "express";
import multer from "multer";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseScript, buildSrt, toPhonetic } from "./lib/text.js";
import {
  probe, probeDuration, extractFrames, extractAudio,
  buildRenderFilter, buildRenderArgs, run,
} from "./lib/ffmpeg.js";
import { generateScript, getGeminiKeys } from "./lib/gemini.js";
import { synthesizeEdgeTts, EDGE_VOICES } from "./lib/edge-tts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, "data", "projects");
const MAX_UPLOAD = 120 * 1024 * 1024;
fs.mkdirSync(DATA_DIR, { recursive: true });

const app = express();
app.use(express.json({ limit: "2mb" }));

const err = (res, status, message) => res.status(status).json({ error: message });
const projectDir = (id) => path.join(DATA_DIR, id);
const validId = (id) => /^[a-f0-9]{12}$/.test(String(id || ""));

async function loadProject(id) {
  if (!validId(id)) return null;
  try {
    return JSON.parse(await fsp.readFile(path.join(projectDir(id), "project.json"), "utf8"));
  } catch { return null; }
}
async function saveProject(project) {
  project.updatedAt = new Date().toISOString();
  await fsp.mkdir(projectDir(project.id), { recursive: true });
  await fsp.writeFile(
    path.join(projectDir(project.id), "project.json"),
    JSON.stringify(project, null, 2),
  );
  return project;
}
const publicProject = (p) => p; // no secrets are ever stored on a project

// ---------- render queue: one job at a time (Render free memory) ----------
const renderJobs = new Map(); // id -> {status, progress, error}
let renderChain = Promise.resolve();
function enqueueRender(id, fn) {
  renderJobs.set(id, { status: "queued", progress: 0, error: null });
  renderChain = renderChain.then(async () => {
    renderJobs.set(id, { status: "rendering", progress: 0, error: null });
    try {
      await fn((progress) => {
        const job = renderJobs.get(id);
        if (job) job.progress = progress;
      });
      renderJobs.set(id, { status: "done", progress: 100, error: null });
    } catch (e) {
      console.error("Render failed", id, e.message);
      renderJobs.set(id, { status: "error", progress: 0, error: "Video ထုတ်တာ မအောင်မြင်ပါဘူး။ settings ပြောင်းပြီး ထပ်စမ်းကြည့်ပါ။" });
    }
  });
  return renderChain;
}

// ---------- health / projects ----------
app.get("/api/health", async (req, res) => {
  let ffmpeg = false;
  try { await run("ffmpeg", ["-version"]); ffmpeg = true; } catch { /* reported below */ }
  res.json({ ok: true, ffmpeg, geminiKeys: getGeminiKeys().length });
});

app.get("/api/projects", async (req, res) => {
  const ids = await fsp.readdir(DATA_DIR).catch(() => []);
  const projects = [];
  for (const id of ids) {
    const p = await loadProject(id);
    if (p) projects.push({
      id: p.id, name: p.name, createdAt: p.createdAt, updatedAt: p.updatedAt,
      duration: p.segment?.duration, hasScript: Boolean(p.lines?.length),
      hasVoice: Boolean(p.voice?.files?.length), hasOutput: Boolean(p.output),
    });
  }
  projects.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  res.json({ projects });
});

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      req.projectId = req.projectId || crypto.randomBytes(6).toString("hex");
      const dir = projectDir(req.projectId);
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname || "").toLowerCase().slice(0, 8) || ".mp4";
      cb(null, file.fieldname === "music" ? `music${ext}` : `source${ext}`);
    },
  }),
  limits: { fileSize: MAX_UPLOAD },
});

app.post("/api/projects", upload.single("video"), async (req, res) => {
  if (!req.file) return err(res, 400, "Video file ရွေးပေးပါ။");
  const id = req.projectId;
  const start = Math.max(0, Number(req.body.start) || 0);
  const duration = Math.min(180, Math.max(5, Number(req.body.duration) || 70));
  let info;
  try {
    info = await probe(req.file.path);
  } catch {
    return err(res, 400, "ဒီ video file ကို ဖတ်လို့ မရပါဘူး။ MP4 file နဲ့ ထပ်စမ်းကြည့်ပါ။");
  }
  if (!info.width) return err(res, 400, "ဒီ file မှာ video မပါပါဘူး။");
  const project = {
    id,
    name: String(req.body.name || req.file.originalname || "Recap project").slice(0, 120),
    createdAt: new Date().toISOString(),
    sourceFile: path.basename(req.file.path),
    source: info,
    segment: { start, duration: Math.min(duration, Math.max(5, info.duration - start || duration)) },
    rights: ["own", "licensed", "public-domain", "permission", "unknown"].includes(req.body.rights)
      ? req.body.rights : "unknown",
    mode: req.body.mode === "translate" ? "translate" : "recap",
    hook: "", titles: [], captions: [], rightsNote: "", lines: [],
    voice: null, musicFile: null, output: null,
    settings: {
      aspect: "9:16", flip: false, filter: "none", blurBand: "none", blurSize: 18,
      originalVolume: 0.15, musicVolume: 0.12,
    },
  };
  await saveProject(project);
  res.json({ project: publicProject(project) });
});

app.get("/api/projects/:id", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  res.json({ project: publicProject(p), render: renderJobs.get(p.id) || null });
});

app.patch("/api/projects/:id", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  const b = req.body || {};
  if (Array.isArray(b.lines)) {
    p.lines = b.lines
      .filter((l) => l && typeof l.text === "string" && l.text.trim())
      .map((l) => ({ time: Math.max(0, Number(l.time) || 0), text: l.text.trim() }))
      .sort((a, c) => a.time - c.time)
      .slice(0, 120);
  }
  if (b.segment) {
    p.segment = {
      start: Math.max(0, Number(b.segment.start) || 0),
      duration: Math.min(180, Math.max(5, Number(b.segment.duration) || 70)),
    };
  }
  if (b.settings && typeof b.settings === "object") p.settings = { ...p.settings, ...b.settings };
  if (typeof b.name === "string") p.name = b.name.slice(0, 120);
  if (b.mode === "translate" || b.mode === "recap") p.mode = b.mode;
  if (typeof b.rights === "string") p.rights = b.rights;
  await saveProject(p);
  res.json({ project: publicProject(p) });
});

app.delete("/api/projects/:id", async (req, res) => {
  if (!validId(req.params.id)) return err(res, 404, "Project မတွေ့ပါဘူး။");
  await fsp.rm(projectDir(req.params.id), { recursive: true, force: true });
  res.json({ ok: true });
});

// ---------- script ----------
app.post("/api/projects/:id/script/generate", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  if (req.body?.consent !== true) return err(res, 400, "AI ဆီ မပို့ခင် ခွင့်ပြုချက်ကို အရင် အမှန်ခြစ်ပေးပါ။");
  if (!getGeminiKeys().length) {
    return err(res, 500, "ဆာဗာမှာ GEMINI_API_KEY မထည့်ရသေးပါဘူး။ Render Environment မှာ ထည့်ပြီး ပြန် Deploy လုပ်ပါ။ ဒါမှမဟုတ် script ကို ကိုယ်တိုင် ကူးထည့်လို့လည်း ရပါတယ်။");
  }
  const dir = projectDir(p.id);
  const source = path.join(dir, p.sourceFile);
  const { start, duration } = p.segment;
  try {
    const frameFiles = await extractFrames(source, start, duration, 16, path.join(dir, "frame-%d.jpg"));
    const frames = [];
    for (const f of frameFiles) {
      frames.push({ time: f.time, base64: (await fsp.readFile(f.path)).toString("base64") });
      fsp.unlink(f.path).catch(() => {});
    }
    let audioBase64 = null;
    if (p.source.hasAudio) {
      try {
        const audioPath = path.join(dir, "segment-audio.mp3");
        await extractAudio(source, start, duration, audioPath);
        audioBase64 = (await fsp.readFile(audioPath)).toString("base64");
        fsp.unlink(audioPath).catch(() => {});
      } catch { audioBase64 = null; }
    }
    if (!frames.length && !audioBase64) return err(res, 400, "Video ကနေ ပုံ/အသံ ထုတ်လို့ မရပါဘူး။");
    const result = await generateScript({
      frames, audioBase64, mode: p.mode, duration, rights: p.rights,
    });
    Object.assign(p, result);
    p.voice = null; // script changed; old voice no longer matches
    await saveProject(p);
    res.json({ project: publicProject(p) });
  } catch (e) {
    if (e.code === "MISSING_KEY") return err(res, 500, "ဆာဗာမှာ GEMINI_API_KEY မထည့်ရသေးပါဘူး။");
    if (e.code === "BAD_OUTPUT") return err(res, 502, "AI က မြန်မာ script မထုတ်ပေးနိုင်ခဲ့ပါဘူး။ ခဏနေမှ ထပ်စမ်းကြည့်ပါ။");
    return err(res, 502, "AI ဝန်ဆောင်မှုက အခုအချိန်မှာ မရနိုင်သေးပါဘူး။ quota ကုန်နေတာလည်း ဖြစ်နိုင်ပါတယ်။");
  }
});

app.post("/api/projects/:id/script/manual", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  const lines = parseScript(req.body?.text, { maxTime: p.segment.duration });
  if (!lines.length) return err(res, 400, "Script စာသား ထည့်ပေးပါ။ ဥပမာ [0:00] စာကြောင်း");
  p.lines = lines;
  p.hook = lines[0].text;
  p.voice = null;
  await saveProject(p);
  res.json({ project: publicProject(p) });
});

// ---------- voice ----------
app.post("/api/projects/:id/voice", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  if (!p.lines?.length) return err(res, 400, "အသံထုတ်ဖို့ script အရင် ရှိရပါမယ်။");
  const voice = Object.hasOwn(EDGE_VOICES, req.body?.voice) ? req.body.voice : "Thiha";
  const speed = Math.min(1.5, Math.max(0.8, Number(req.body?.speed) || 1));
  const dir = path.join(projectDir(p.id), "voice");
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
  const files = [];
  try {
    for (let i = 0; i < p.lines.length; i++) {
      const mp3 = await synthesizeEdgeTts({
        text: toPhonetic(p.lines[i].text), voice, speed,
      });
      const file = path.join(dir, `line-${i}.mp3`);
      await fsp.writeFile(file, mp3);
      files.push({ file: `voice/line-${i}.mp3`, duration: await probeDuration(file) });
    }
  } catch (e) {
    console.error("Edge TTS failed", e.message);
    return err(res, 502, "အသံထုတ်တဲ့ ဝန်ဆောင်မှုက အခုအချိန်မှာ မရနိုင်သေးပါဘူး။ ခဏနေမှ ထပ်စမ်းကြည့်ပါ။");
  }
  p.voice = { name: voice, speed, files };
  await saveProject(p);
  res.json({ project: publicProject(p) });
});

// ---------- music ----------
app.post("/api/projects/:id/music", (req, res, next) => {
  req.projectId = req.params.id;
  next();
}, upload.single("music"), async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p || !req.file) return err(res, 400, "Music file ရွေးပေးပါ။");
  p.musicFile = path.basename(req.file.path);
  await saveProject(p);
  res.json({ project: publicProject(p) });
});

// ---------- render ----------
app.post("/api/projects/:id/render", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  if (req.body?.settings) p.settings = { ...p.settings, ...req.body.settings };
  await saveProject(p);
  const s = p.settings;
  const { start, duration } = p.segment;
  const dir = projectDir(p.id);
  const voiceFiles = (p.voice?.files || []).map((f) => path.join(dir, f.file));
  const voiceTimes = voiceFiles.length ? p.lines.slice(0, voiceFiles.length).map((l) => l.time) : [];
  enqueueRender(p.id, async (onProgress) => {
    const out = path.join(dir, "output.mp4");
    const filterComplex = buildRenderFilter({
      start: 0, duration, aspect: s.aspect, flip: Boolean(s.flip),
      filter: s.filter, blurBand: s.blurBand, blurSize: Number(s.blurSize) || 18,
      srcW: p.source.width, srcH: p.source.height,
      hasAudio: p.source.hasAudio,
      originalVolume: Math.min(1, Math.max(0, Number(s.originalVolume ?? 0.15))),
      voiceTimes,
      hasMusic: Boolean(p.musicFile),
      musicVolume: Math.min(1, Math.max(0, Number(s.musicVolume ?? 0.12))),
    });
    const args = buildRenderArgs({
      source: path.join(dir, p.sourceFile), start,
      voiceFiles,
      musicFile: p.musicFile ? path.join(dir, p.musicFile) : null,
      out, duration, filterComplex,
    });
    await run("ffmpeg", args, {
      timeoutMs: 15 * 60 * 1000,
      onStderr: (chunk) => {
        const m = chunk.match(/time=(\d+):(\d+):([\d.]+)/g);
        if (m?.length) {
          const last = m[m.length - 1].match(/time=(\d+):(\d+):([\d.]+)/);
          const t = Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]);
          onProgress(Math.min(99, Math.round((t / duration) * 100)));
        }
      },
    });
    const fresh = await loadProject(p.id);
    if (fresh) {
      fresh.output = { file: "output.mp4", duration: await probeDuration(out), at: new Date().toISOString() };
      await saveProject(fresh);
    }
  });
  res.json({ render: renderJobs.get(p.id) });
});

app.get("/api/projects/:id/render/status", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  res.json({ render: renderJobs.get(p.id) || null, output: p.output });
});

// ---------- files ----------
app.get("/api/projects/:id/files/:kind", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  const dir = projectDir(p.id);
  const { kind } = req.params;
  if (kind === "srt") {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="lynn-recap-subtitles.srt"');
    return res.send(buildSrt(p.lines || [], p.segment.duration));
  }
  const map = { source: p.sourceFile, output: "output.mp4", music: p.musicFile };
  const file = map[kind];
  if (!file) return err(res, 404, "File မတွေ့ပါဘူး။");
  const full = path.join(dir, file);
  if (!fs.existsSync(full)) return err(res, 404, "File မတွေ့ပါဘူး။");
  if (kind === "output") res.setHeader("Content-Disposition", 'attachment; filename="lynn-recap.mp4"');
  res.sendFile(full);
});

app.get("/api/projects/:id/voice/:index", async (req, res) => {
  const p = await loadProject(req.params.id);
  const entry = p?.voice?.files?.[Number(req.params.index)];
  if (!entry) return err(res, 404, "အသံ file မတွေ့ပါဘူး။");
  res.sendFile(path.join(projectDir(p.id), entry.file));
});

// Upload errors (incl. 120MB cap) in Burmese.
// eslint-disable-next-line no-unused-vars
app.use((e, req, res, next) => {
  if (e?.code === "LIMIT_FILE_SIZE") {
    return err(res, 413, "File ကြီးလွန်းပါတယ်။ 120MB အောက် video နဲ့ ထပ်စမ်းကြည့်ပါ။");
  }
  console.error(e);
  return err(res, 500, "ဆာဗာ အမှားတစ်ခု ဖြစ်သွားပါတယ်။ ထပ်စမ်းကြည့်ပါ။");
});

// ---------- static frontend ----------
const dist = path.join(ROOT, "dist");
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get("*", (req, res) => {
    if (req.path.startsWith("/api/")) return err(res, 404, "မတွေ့ပါဘူး။");
    res.sendFile(path.join(dist, "index.html"));
  });
}

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, () => console.log(`Lynn Recap Video App listening on ${PORT}`));
