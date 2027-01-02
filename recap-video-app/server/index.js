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
  probe, probeDuration, extractFrames, extractAudio, trimSilence,
  buildRenderFilter, buildRenderArgs, outputSize, run,
} from "./lib/ffmpeg.js";
import {
  detectVad, extractWaveform, rangeEnergy, snapUtterances,
  emotionFromEnergy, buildSegments, exportBlockers, buildAudit, buildAss,
} from "./lib/studio.js";
import { generateScript, getGeminiKeys } from "./lib/gemini.js";
import { analyzeAudio, translateUtterances, shortenLine, getGroqKeys } from "./lib/translate.js";
import { synthesizeEdgeTts, EDGE_VOICES } from "./lib/edge-tts.js";
import {
  splitParts, emptyPart, ensureParts, getPart, syncTop, publicParts,
  clampPartLength, partStatus, DEFAULT_SETTINGS,
} from "./lib/parts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, "data", "projects");
const MAX_UPLOAD = 300 * 1024 * 1024;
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
const publicProject = (p) => publicParts(p); // no secrets stored; parts get status badges
// Resolve the part an endpoint acts on (body.part / query.part / activePart).
const reqPart = (p, req) => getPart(p, req.body?.part ?? req.query?.part);
const partDir = (p, part) => path.join(projectDir(p.id), part.dir || "");

// ---------- render queue: one job at a time (Render free memory) ----------
const renderJobs = new Map(); // "id:part" -> {status, progress, error}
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
  res.json({ ok: true, ffmpeg, geminiKeys: getGeminiKeys().length, groqKeys: getGroqKeys().length });
});

app.get("/api/projects", async (req, res) => {
  const ids = await fsp.readdir(DATA_DIR).catch(() => []);
  const projects = [];
  for (const id of ids) {
    const p = await loadProject(id);
    if (p) projects.push({
      id: p.id, name: p.name, createdAt: p.createdAt, updatedAt: p.updatedAt,
      duration: p.source?.duration, partCount: (ensureParts(p), p.parts.length),
      partsDone: p.parts.filter((x) => partStatus(x) === "done").length,
      hasScript: p.parts.some((x) => x.lines?.length),
      hasVoice: p.parts.some((x) => x.voice?.files?.length),
      hasOutput: p.parts.some((x) => x.output),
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
  const split = req.body.split !== "false";
  const partLength = clampPartLength(req.body.partLength);
  const ranges = split
    ? splitParts(info.duration, partLength)
    : [{ n: 1, start, duration: Math.min(duration, Math.max(5, info.duration - start || duration)) }];
  const project = {
    id,
    name: String(req.body.name || req.file.originalname || "Recap project").slice(0, 120),
    createdAt: new Date().toISOString(),
    sourceFile: path.basename(req.file.path),
    source: info,
    partLength, activePart: 1,
    parts: ranges.map((r) => emptyPart(r)),
    segment: { start: ranges[0].start, duration: ranges[0].duration },
    rights: ["own", "licensed", "public-domain", "permission", "unknown"].includes(req.body.rights)
      ? req.body.rights : "unknown",
    mode: req.body.mode === "translate" ? "translate" : "recap",
    hook: "", titles: [], captions: [], rightsNote: "", lines: [],
    voice: null, musicFile: null, output: null,
    settings: { ...DEFAULT_SETTINGS },
  };
  await saveProject(project);
  res.json({ project: publicProject(project) });
});

app.get("/api/projects/:id", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  ensureParts(p); res.json({ project: publicProject(p), render: renderJobs.get(`${p.id}:${p.activePart}`) || null });
});

app.patch("/api/projects/:id", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  const b = req.body || {};
  ensureParts(p);
  if (b.activePart) p.activePart = getPart(p, b.activePart).n;
  const part = reqPart(p, req);
  if (Array.isArray(b.lines)) {
    part.lines = b.lines
      .filter((l) => l && typeof l.text === "string" && l.text.trim())
      .map((l) => ({
        time: Math.max(0, Number(l.time) || 0), text: l.text.trim(),
        ...(Number(l.end) > Number(l.time) ? { end: Number(l.end) } : {}),
        ...(l.speaker ? { speaker: String(l.speaker).slice(0, 12) } : {}),
        ...(l.originalText ? { originalText: String(l.originalText).slice(0, 500) } : {}),
        ...(l.emotion ? { emotion: String(l.emotion).slice(0, 40) } : {}),
        ...(l.narration ? { narration: true } : {}),
        ...(l.unclear ? { unclear: true } : {}),
        ...(l.locked === false ? { locked: false } : {}),
        ...(Array.isArray(l.words) ? { words: l.words.slice(0, 200) } : {}),
        ...(typeof l.energyDb === "number" ? { energyDb: l.energyDb } : {}),
        ...(l.emotionTag ? { emotionTag: String(l.emotionTag).slice(0, 40) } : {}),
      }))
      .sort((a, c) => a.time - c.time)
      .slice(0, 120);
  }
  if (b.segment) {
    part.start = Math.max(0, Number(b.segment.start) || 0);
    part.duration = Math.min(180, Math.max(5, Number(b.segment.duration) || 70));
  }
  if (b.settings && typeof b.settings === "object") part.settings = { ...part.settings, ...b.settings };
  if (typeof b.name === "string") p.name = b.name.slice(0, 120);
  if (b.mode === "translate" || b.mode === "recap") p.mode = b.mode;
  if (typeof b.rights === "string") p.rights = b.rights;
  syncTop(p);
  await saveProject(p);
  res.json({ project: publicProject(p) });
});

app.delete("/api/projects/:id", async (req, res) => {
  if (!validId(req.params.id)) return err(res, 404, "Project မတွေ့ပါဘူး။");
  await fsp.rm(projectDir(req.params.id), { recursive: true, force: true });
  res.json({ ok: true });
});

// ---------- parts ----------
// Re-split into parts of a chosen length, preserving work whose start matches.
app.post("/api/projects/:id/parts", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  ensureParts(p);
  const partLength = clampPartLength(req.body?.partLength);
  const old = p.parts;
  p.partLength = partLength;
  p.parts = splitParts(p.source.duration, partLength).map((r) => {
    const prev = old.find((x) => Math.abs(x.start - r.start) < 0.5 && Math.abs(x.duration - r.duration) < 0.5);
    return prev ? { ...prev, n: r.n, dir: prev.dir || `parts/${r.n}` } : emptyPart(r, old[0]?.settings);
  });
  p.activePart = Math.min(p.activePart || 1, p.parts.length);
  syncTop(p);
  await saveProject(p);
  res.json({ project: publicProject(p) });
});

app.post("/api/projects/:id/parts/:n/select", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  ensureParts(p);
  p.activePart = getPart(p, req.params.n).n;
  syncTop(p);
  await saveProject(p);
  res.json({ project: publicProject(p), render: renderJobs.get(`${p.id}:${p.activePart}`) || null });
});

// ---------- time-locked studio analysis ----------
// VAD (silencedetect) + waveform peaks + per-segment energy/emotion.
// Diarization labels come from analyzeAudio (Gemini); ambience is a
// ducked bed at render time, not true stem separation (stated in UI).
async function runStudioAnalysis(p, part, { snapTargets = null } = {}) {
  const source = path.join(projectDir(p.id), p.sourceFile);
  const stages = {
    extract: p.source.hasAudio ? "done" : "skipped-no-audio",
    vad: "pending", asrWords: "pending", diarization: "pending",
    energy: "pending", ambienceBed: "ducked-bed",
  };
  const studio = {
    stages, vad: null, waveform: null,
    diarization: part.analysis?.diarization || "unknown",
    ambience: "ducked-bed",
    analyzedAt: new Date().toISOString(),
  };
  if (!p.source.hasAudio) { part.studio = studio; return studio; }
  try {
    studio.vad = await detectVad(source, part.start, part.duration);
    stages.vad = "done";
  } catch (e) { console.error("VAD failed", e.message); stages.vad = "failed"; }
  try {
    studio.waveform = await extractWaveform(source, part.start, part.duration, 600);
  } catch (e) { console.error("Waveform failed", e.message); }
  // Snap boundaries to VAD speech onsets/offsets within ±300ms.
  if (studio.vad?.speech?.length && snapTargets?.length) {
    const snapped = snapUtterances(
      snapTargets.map((t) => ({ start: t.time ?? t.start, end: t.end ?? (t.time ?? t.start) + 1 })),
      studio.vad.speech,
    );
    snapTargets.forEach((t, i) => {
      if (t.time !== undefined) t.time = snapped[i].start; else t.start = snapped[i].start;
      t.end = snapped[i].end;
    });
  }
  // Energy/emotion per utterance or line (bounded concurrency).
  const ranges = (part.analysis?.utterances?.length ? part.analysis.utterances : part.lines || [])
    .slice(0, 60);
  if (ranges.length) {
    let idx = 0;
    const worker = async () => {
      while (idx < ranges.length) {
        const r = ranges[idx++];
        const start = r.start ?? r.time ?? 0;
        const end = r.end ?? start + 2;
        try {
          const { meanDb, peakDb } = await rangeEnergy(source, part.start, start, end);
          r.energyDb = meanDb;
          r.peakDb = peakDb;
          r.emotionTag = emotionFromEnergy(meanDb, r.emotion || r.emotionTag || "");
          if (!r.emotion && r.emotionTag) r.emotion = r.emotionTag;
        } catch { /* energy is best-effort */ }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    stages.energy = "done";
  }
  const utterances = part.analysis?.utterances || [];
  stages.asrWords = utterances.some((u) => u.words?.length) ? "done"
    : utterances.length ? "segment-only" : "pending";
  stages.diarization = studio.diarization !== "unknown" ? "done"
    : utterances.some((u) => u.speaker) ? "done" : "unknown";
  part.studio = studio;
  return studio;
}

// Studio analysis / re-align: VAD snap + waveform + energy. No AI keys
// needed; works on existing analysis utterances and/or script lines.
app.post("/api/projects/:id/studio/analyze", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  ensureParts(p);
  const part = reqPart(p, req);
  const targets = part.lines?.some((l) => Number(l.end) > Number(l.time))
    ? part.lines.filter((l) => Number(l.end) > Number(l.time))
    : (part.analysis?.utterances || []);
  await runStudioAnalysis(p, part, { snapTargets: targets });
  // Lines inherit energy/emotion from matching utterances after re-align.
  if (part.analysis?.utterances?.length && part.lines?.length) {
    for (const line of part.lines) {
      const u = part.analysis.utterances.find(
        (x) => Math.abs(x.start - line.time) < 0.35 && x.originalText === line.originalText);
      if (u) {
        if (typeof u.energyDb === "number") line.energyDb = u.energyDb;
        if (u.emotionTag) line.emotionTag = u.emotionTag;
        if (u.words?.length && !line.words?.length) line.words = u.words;
      }
    }
  }
  p.activePart = part.n; syncTop(p);
  await saveProject(p);
  res.json({ project: publicProject(p) });
});

// One-click shorten a line to its locked slot budget (Gemini rewrite).
app.post("/api/projects/:id/script/shorten", async (req, res) => {
  const p = await loadForScript(req, res);
  if (!p) return;
  const part = reqPart(p, req);
  const index = Number(req.body?.index);
  const line = part.lines?.[index];
  if (!line) return err(res, 400, "စာကြောင်း မတွေ့ပါဘူး။");
  const segment = buildSegments(part)[index];
  try {
    const text = await shortenLine({
      text: line.text,
      originalText: line.originalText || "",
      maxChars: Math.max(8, segment.budget.max_chars),
      slotSeconds: segment.duration_ms / 1000,
    });
    line.text = text;
    if (part.voice?.files?.[index]) part.voice.files[index] = { ...part.voice.files[index], stale: true };
    p.activePart = part.n; syncTop(p);
    await saveProject(p);
    res.json({ project: publicProject(p) });
  } catch (e) { scriptError(res, e); }
});

// ---------- script ----------
async function extractSegmentMedia(p, part) {
  const dir = projectDir(p.id);
  const source = path.join(dir, p.sourceFile);
  const { start, duration } = part;
  const frameFiles = await extractFrames(source, start, duration, 16, path.join(dir, "frame-%d.jpg"));
  const frames = [];
  for (const f of frameFiles) {
    frames.push({ time: f.time, base64: (await fsp.readFile(f.path)).toString("base64") });
    fsp.unlink(f.path).catch(() => {});
  }
  let audioBuffer = null;
  if (p.source.hasAudio) {
    try {
      const audioPath = path.join(dir, "segment-audio.mp3");
      await extractAudio(source, start, duration, audioPath);
      audioBuffer = await fsp.readFile(audioPath);
      fsp.unlink(audioPath).catch(() => {});
    } catch { audioBuffer = null; }
  }
  return { frames, audioBuffer, audioBase64: audioBuffer?.toString("base64") || null };
}

function scriptError(res, e) {
  if (e.code === "MISSING_KEY") return err(res, 500, "ဆာဗာမှာ GEMINI_API_KEY မထည့်ရသေးပါဘူး။");
  if (e.code === "NO_SPEECH") return err(res, 400, "ဒီအပိုင်းရဲ့ အသံထဲမှာ စကားပြောသံ မတွေ့ပါဘူး။ Recap ပုံစံနဲ့ စမ်းကြည့်ပါ။");
  if (e.code === "BAD_OUTPUT") return err(res, 502, "AI က မြန်မာ script မထုတ်ပေးနိုင်ခဲ့ပါဘူး။ ခဏနေမှ ထပ်စမ်းကြည့်ပါ။");
  console.error("Script generation failed", e.code || e.message);
  return err(res, 502, "AI ဝန်ဆောင်မှုက အခုအချိန်မှာ မရနိုင်သေးပါဘူး။ quota ကုန်နေတာလည်း ဖြစ်နိုင်ပါတယ်။");
}

async function loadForScript(req, res) {
  const p = await loadProject(req.params.id);
  if (!p) { err(res, 404, "Project မတွေ့ပါဘူး။"); return null; }
  if (req.body?.consent !== true) { err(res, 400, "AI ဆီ မပို့ခင် ခွင့်ပြုချက်ကို အရင် အမှန်ခြစ်ပေးပါ။"); return null; }
  if (!getGeminiKeys().length) {
    err(res, 500, "ဆာဗာမှာ GEMINI_API_KEY မထည့်ရသေးပါဘူး။ Render Environment မှာ ထည့်ပြီး ပြန် Deploy လုပ်ပါ။ ဒါမှမဟုတ် script ကို ကိုယ်တိုင် ကူးထည့်လို့လည်း ရပါတယ်။");
    return null;
  }
  ensureParts(p);
  return p;
}

// Translate PASS 1: analyze the original audio first (exact timing/speaker).
app.post("/api/projects/:id/script/analyze", async (req, res) => {
  const p = await loadForScript(req, res);
  if (!p) return;
  const part = reqPart(p, req);
  try {
    const { frames, audioBuffer, audioBase64 } = await extractSegmentMedia(p, part);
    if (!audioBuffer) return err(res, 400, "ဒီ video မှာ အသံ မပါပါဘူး။ ဘာသာပြန်ဖို့ မူရင်းအသံ လိုပါတယ်။");
    const analysis = await analyzeAudio({
      frames, audioBase64, audioBuffer, duration: part.duration,
    });
    if (!analysis.utterances.length) {
      const e = new Error("no-speech"); e.code = "NO_SPEECH"; throw e;
    }
    part.analysis = { ...analysis, at: new Date().toISOString() };
    await runStudioAnalysis(p, part, { snapTargets: part.analysis.utterances });
    p.activePart = part.n; syncTop(p);
    await saveProject(p);
    res.json({ project: publicProject(p) });
  } catch (e) { scriptError(res, e); }
});

// Translate PASS 2: natural Burmese per utterance, exact timing kept.
app.post("/api/projects/:id/script/translate", async (req, res) => {
  const p = await loadForScript(req, res);
  if (!p) return;
  const part = reqPart(p, req);
  if (!part.analysis?.utterances?.length) {
    return err(res, 400, "အသံ analysis အရင် လုပ်ရပါမယ်။ Script ထုတ်တဲ့ ခလုတ်ကို ထပ်နှိပ်ပါ။");
  }
  try {
    const { frames } = await extractSegmentMedia(p, part);
    const result = await translateUtterances({
      frames, analysis: part.analysis, duration: part.duration, rights: p.rights,
      partNumber: part.n, partCount: p.parts.length,
    });
    Object.assign(part, result);
    for (const line of part.lines || []) {
      const u = (part.analysis?.utterances || []).find(
        (x) => x.originalText && x.originalText === line.originalText);
      if (u) {
        if (typeof u.energyDb === "number") line.energyDb = u.energyDb;
        if (u.emotionTag) line.emotionTag = u.emotionTag;
        if (u.words?.length) line.words = u.words;
      }
    }
    part.voice = null;
    p.activePart = part.n; syncTop(p);
    await saveProject(p);
    res.json({ project: publicProject(p) });
  } catch (e) { scriptError(res, e); }
});

app.post("/api/projects/:id/script/generate", async (req, res) => {
  const p = await loadForScript(req, res);
  if (!p) return;
  const part = reqPart(p, req);
  try {
    const { frames, audioBuffer, audioBase64 } = await extractSegmentMedia(p, part);
    if (!frames.length && !audioBase64) return err(res, 400, "Video ကနေ ပုံ/အသံ ထုတ်လို့ မရပါဘူး။");
    let result;
    if (p.mode === "translate") {
      if (!audioBuffer) return err(res, 400, "ဒီ video မှာ အသံ မပါပါဘူး။ ဘာသာပြန်ဖို့ မူရင်းအသံ လိုပါတယ်။");
      const analysis = await analyzeAudio({
        frames, audioBase64, audioBuffer, duration: part.duration,
      });
      if (!analysis.utterances.length) {
        const e = new Error("no-speech"); e.code = "NO_SPEECH"; throw e;
      }
      part.analysis = { ...analysis, at: new Date().toISOString() };
      await runStudioAnalysis(p, part, { snapTargets: part.analysis.utterances });
      result = await translateUtterances({
        frames, analysis, duration: part.duration, rights: p.rights,
        partNumber: part.n, partCount: p.parts.length,
      });
    } else {
      result = await generateScript({
        frames, audioBase64, mode: p.mode, duration: part.duration, rights: p.rights,
        partNumber: part.n, partCount: p.parts.length,
      });
    }
    Object.assign(part, result);
    if (p.mode !== "translate") {
      await runStudioAnalysis(p, part).catch(() => {});
    } else {
      // Lines inherit energy/emotion/words from analyzed utterances.
      for (const line of part.lines || []) {
        const u = (part.analysis?.utterances || []).find(
          (x) => x.originalText && x.originalText === line.originalText);
        if (u) {
          if (typeof u.energyDb === "number") line.energyDb = u.energyDb;
          if (u.emotionTag) line.emotionTag = u.emotionTag;
          if (u.words?.length) line.words = u.words;
        }
      }
    }
    part.voice = null; // script changed; old voice no longer matches
    p.activePart = part.n; syncTop(p);
    await saveProject(p);
    res.json({ project: publicProject(p) });
  } catch (e) { scriptError(res, e); }
});

app.post("/api/projects/:id/script/manual", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  ensureParts(p);
  const part = reqPart(p, req);
  const lines = parseScript(req.body?.text, { maxTime: part.duration });
  if (!lines.length) return err(res, 400, "Script စာသား ထည့်ပေးပါ။ ဥပမာ [0:00] စာကြောင်း");
  part.lines = lines;
  part.analysis = null;
  part.hook = lines[0].text;
  part.voice = null;
  p.activePart = part.n; syncTop(p);
  await saveProject(p);
  res.json({ project: publicProject(p) });
});

// ---------- voice ----------
app.post("/api/projects/:id/voice", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  ensureParts(p);
  const part = reqPart(p, req);
  if (!part.lines?.length) return err(res, 400, "အသံထုတ်ဖို့ script အရင် ရှိရပါမယ်။");
  const voice = Object.hasOwn(EDGE_VOICES, req.body?.voice) ? req.body.voice : "Thiha";
  const speed = Math.min(1.5, Math.max(0.8, Number(req.body?.speed) || 1));
  const dir = path.join(partDir(p, part), "voice");
  const onlyIndex = Number.isInteger(Number(req.body?.index)) && req.body?.index !== undefined
    && part.voice?.files?.length === part.lines.length
    ? Number(req.body.index) : null;
  if (onlyIndex === null) await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
  const files = onlyIndex === null ? [] : [...part.voice.files];
  try {
    for (let i = 0; i < part.lines.length; i++) {
      if (onlyIndex !== null && i !== onlyIndex) continue;
      // Auto-fit: tight slots get a faster TTS rate up front; if the clip
      // still overflows its window, retry once at max rate before giving up.
      const line = part.lines[i];
      const slotMs = Math.max(400, ((line.end ?? (part.lines[i + 1]?.time ?? line.time + 4)) - line.time) * 1000);
      const estMs = Math.max(700, (line.text || "").length / 5 * 1000); // Edge TTS is slower on short lines
      let lineSpeed = speed;
      if (estMs > slotMs) lineSpeed = Math.min(1.5, Math.max(speed, speed * estMs / slotMs));
      const file = path.join(dir, `line-${i}.mp3`);
      let mp3 = await synthesizeEdgeTts({ text: toPhonetic(line.text), voice, speed: lineSpeed });
      await fsp.writeFile(file, mp3);
      await trimSilence(file);
      let dur = await probeDuration(file);
      const windowMs = Math.max(slotMs, ((part.lines[i + 1]?.time ?? part.duration) - line.time) * 1000);
      if (dur * 1000 > windowMs * 1.35 && lineSpeed < 1.5) {
        mp3 = await synthesizeEdgeTts({ text: toPhonetic(line.text), voice, speed: 1.5 });
        await fsp.writeFile(file, mp3);
        await trimSilence(file);
        dur = await probeDuration(file);
        lineSpeed = 1.5;
      }
      files[i] = { file: `${part.dir ? part.dir + "/" : ""}voice/line-${i}.mp3`, duration: dur, speed: lineSpeed };
    }
  } catch (e) {
    console.error("Edge TTS failed", e.message);
    return err(res, 502, "အသံထုတ်တဲ့ ဝန်ဆောင်မှုက အခုအချိန်မှာ မရနိုင်သေးပါဘူး။ ခဏနေမှ ထပ်စမ်းကြည့်ပါ။");
  }
  part.voice = { name: voice, speed, files };
  p.activePart = part.n; syncTop(p);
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
  ensureParts(p);
  const part = getPart(p, req.query?.part);
  part.musicFile = path.basename(req.file.path);
  p.activePart = part.n; syncTop(p);
  await saveProject(p);
  res.json({ project: publicProject(p) });
});

// ---------- render ----------
app.post("/api/projects/:id/render", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  ensureParts(p);
  const part = reqPart(p, req);
  if (req.body?.settings) part.settings = { ...part.settings, ...req.body.settings };
  p.activePart = part.n; syncTop(p);
  await saveProject(p);
  const s = part.settings;
  const { start, duration } = part;
  const segments = buildSegments(part);
  const blockers = exportBlockers(segments);
  if (s.syncLock !== false && blockers.length) {
    return res.status(409).json({
      error: "Sync-lock: အသံတချို့ သတ်မှတ်အချိန်ကို ကျော်နေလို့ export ပိတ်ထားပါတယ်။ "
        + blockers.map((b) => b.message).join("၊ ")
        + " — စာကြောင်း တိုပေးပါ (Shorten)၊ အသံ ပြန်ထုတ်ပါ၊ ဒါမှမဟုတ် အဲဒီ segment ကို unlock လုပ်ပါ။",
      blockers,
    });
  }
  const dir = projectDir(p.id);
  const outDir = partDir(p, part);
  await fsp.mkdir(outDir, { recursive: true });
  const voiceFiles = (part.voice?.files || []).map((f) => path.join(dir, f.file));
  // Time-locked clips: exact start_ms placement (drift 0), micro-pace,
  // clamp to locked window (or spill window when unlocked).
  const voiceClips = voiceFiles.length
    ? segments.slice(0, voiceFiles.length).map((seg) => ({
      startMs: seg.start_ms,
      paceFactor: seg.tts?.pace_factor || 1,
      trimMs: Math.max(100, (seg.tts?.placed_end_ms ?? seg.end_ms) - seg.start_ms),
    }))
    : [];
  const jobKey = `${p.id}:${part.n}`;
  enqueueRender(jobKey, async (onProgress) => {
    const out = path.join(outDir, "output.mp4");
    let subtitleFile = null;
    if (s.burnSubs && part.lines?.length) {
      const { w, h } = outputSize(s.aspect, p.source.width, p.source.height);
      subtitleFile = path.join(outDir, "burn-subs.ass");
      await fsp.writeFile(subtitleFile, buildAss(part.lines, duration, { width: w, height: h }));
    }
    const filterComplex = buildRenderFilter({
      start: 0, duration, aspect: s.aspect, flip: Boolean(s.flip),
      filter: s.filter, blurBand: s.blurBand, blurSize: Number(s.blurSize) || 18,
      srcW: p.source.width, srcH: p.source.height,
      hasAudio: p.source.hasAudio,
      originalVolume: Math.min(1, Math.max(0, Number(s.originalVolume ?? 0.15))),
      voiceClips,
      duckAmbience: s.duckAmbience !== false,
      subtitleFile,
      hasMusic: Boolean(part.musicFile),
      musicVolume: Math.min(1, Math.max(0, Number(s.musicVolume ?? 0.12))),
    });
    const args = buildRenderArgs({
      source: path.join(dir, p.sourceFile), start,
      voiceFiles,
      musicFile: part.musicFile ? path.join(dir, part.musicFile) : null,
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
      ensureParts(fresh);
      const fp = getPart(fresh, part.n);
      fp.output = {
        file: `${fp.dir ? fp.dir + "/" : ""}output.mp4`,
        duration: await probeDuration(out), at: new Date().toISOString(),
      };
      syncTop(fresh);
      await saveProject(fresh);
    }
  });
  res.json({ render: renderJobs.get(jobKey) });
});

app.get("/api/projects/:id/render/status", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  ensureParts(p);
  const part = getPart(p, req.query?.part);
  res.json({ render: renderJobs.get(`${p.id}:${part.n}`) || null, output: part.output, part: part.n });
});

// ---------- files ----------
app.get("/api/projects/:id/files/:kind", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (!p) return err(res, 404, "Project မတွေ့ပါဘူး။");
  ensureParts(p);
  const part = getPart(p, req.query?.part);
  const dir = projectDir(p.id);
  const { kind } = req.params;
  if (kind === "ass") {
    const { w, h } = outputSize(part.settings?.aspect, p.source.width, p.source.height);
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="recap-part-${part.n}.ass"`);
    return res.send(buildAss(part.lines || [], part.duration, { width: w, height: h }));
  }
  if (kind === "audit") {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="timing-audit-part-${part.n}.json"`);
    return res.send(JSON.stringify(buildAudit(part, { projectId: p.id, partNumber: part.n }), null, 2));
  }
  if (kind === "srt") {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="recap-part-${part.n}.srt"`);
    return res.send(buildSrt(part.lines || [], part.duration));
  }
  const map = {
    source: p.sourceFile,
    output: part.output?.file || `${part.dir ? part.dir + "/" : ""}output.mp4`,
    music: part.musicFile,
  };
  const file = map[kind];
  if (!file) return err(res, 404, "File မတွေ့ပါဘူး။");
  const full = path.join(dir, file);
  if (!fs.existsSync(full)) return err(res, 404, "File မတွေ့ပါဘူး။");
  if (kind === "output") res.setHeader("Content-Disposition", `attachment; filename="recap-part-${part.n}.mp4"`);
  res.sendFile(full);
});

app.get("/api/projects/:id/voice/:index", async (req, res) => {
  const p = await loadProject(req.params.id);
  if (p) ensureParts(p);
  const entry = p ? getPart(p, req.query?.part)?.voice?.files?.[Number(req.params.index)] : null;
  if (!entry) return err(res, 404, "အသံ file မတွေ့ပါဘူး။");
  res.sendFile(path.join(projectDir(p.id), entry.file));
});

// Upload errors (incl. 300MB cap) in Burmese.
// eslint-disable-next-line no-unused-vars
app.use((e, req, res, next) => {
  if (e?.code === "LIMIT_FILE_SIZE") {
    return err(res, 413, "File ကြီးလွန်းပါတယ်။ 300MB အောက် video နဲ့ ထပ်စမ်းကြည့်ပါ။");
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
