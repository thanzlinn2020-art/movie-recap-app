// Lynn Recap Agent — staged AI movie-recap production package.
// POST { stage: "analyze" | "script" | "plan", consent: true, ... }
// Each stage is ONE Gemini call so every request stays inside Vercel's
// 60 s function limit. API keys stay in server env vars only.
import {
  sendJson, sendError, readJsonBody, base64DecodedSize, isValidBase64,
  callGemini, extractText, getGeminiKeys, MISSING_KEY_MESSAGE, UPSTREAM_MESSAGE,
} from "./_lib.js";
import { isMostlyMyanmar } from "./script.js";

const MAX_FRAMES = 16;
const MAX_TOTAL_DECODED = 3 * 1024 * 1024; // stay under Vercel's 4.5 MB cap
const FRAME_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);
const AUDIO_MIME = new Set(["audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp4", "audio/ogg"]);
const MAX_TEXT_CHARS = 40000; // transcript / story info
const MAX_JSON_CHARS = 40000; // analysis / script objects echoed back per stage
const MAX_LINK_CHARS = 500;

export const AGENT_STAGES = ["analyze", "script", "plan"];
export const AGENT_PLATFORMS = ["tiktok", "shorts", "youtube"];
export const AGENT_VOICES = ["auto", "male", "female"];
export const AGENT_RIGHTS = ["own", "licensed", "public-domain", "permission", "unknown"];

const RIGHTS_LABEL = {
  own: "user-owned content (the user says they own this material)",
  licensed: "licensed content (the user says they hold a licence)",
  "public-domain": "public domain content (the user says it is public domain)",
  permission: "content with explicit permission from the rights holder",
  unknown: "UNKNOWN — rights have not been verified",
};

const RIGHTS_RULES = [
  "COPYRIGHT / RIGHTS RULES (strict, never break these):",
  "- NEVER claim that using short clips (for example 3 seconds) is automatically copyright-free. There is no such safe rule.",
  "- NEVER treat cropping, mirroring/flipping, speed changes, blur, filters or cutting footage into small pieces as copyright clearance.",
  "- NEVER guarantee that any copyrighted footage is copyright-safe or monetisation-safe.",
  "- Prefer user-owned, licensed, public-domain or explicitly permitted material, transformative original Burmese narration/commentary, and royalty-free or licensed background music. Avoid original movie audio unless it is truly needed.",
  "- If the rights status is unknown or uncertain, state exactly \"Rights verification required\" and design a transformative alternative opening (Burmese narration hook, licensed/original/AI-generated establishing visual, text-free cinematic transition, original commentary) instead of relying on the original footage.",
].join("\n");

const CHANNEL_RULES = [
  "You are a professional AI movie-recap production agent for the channel \"Lynn - Movie Recap\".",
  "Audience: Myanmar viewers. Platform target is given below (TikTok / YouTube Shorts / YouTube).",
  "Style: professional movie recap, natural spoken Burmese storytelling, emotional, suspenseful, cinematic, easy to understand. Short sentences, natural pauses, not robotic, not overly formal.",
  "The user will add Burmese subtitles himself at the end, so the final video plan is SUBTITLE-FREE (no burned-in subtitles).",
  "Never invent story details, names, motives or events that are not in the source material. If something is unclear, say it is unclear instead of guessing.",
  "Write all viewer-facing text in Burmese (Myanmar Unicode) with correct spelling, except proper names that are normally written in English. Never output Georgian, Russian or any other script.",
].join("\n");

function clampDuration(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 70;
  return Math.min(600, Math.max(20, Math.round(n)));
}

function cleanText(value, max = MAX_TEXT_CHARS) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function jsonSize(value) {
  try { return JSON.stringify(value || {}).length; } catch { return Infinity; }
}

/**
 * Validate + normalise a request body. Returns { error } with a Burmese
 * message, or { value } with the cleaned fields the stages need.
 */
export function validateAgentBody(body) {
  if (!body || typeof body !== "object") {
    return { error: "ပို့လိုက်တဲ့ အချက်အလက် ပုံစံမမှန်ပါဘူး။ ထပ်စမ်းကြည့်ပါ။" };
  }
  if (body.consent !== true) {
    return { error: "AI ဆီ မပို့ခင် ခွင့်ပြုချက်ကို အရင် အမှန်ခြစ်ပေးပါ။" };
  }
  const stage = body.stage;
  if (!AGENT_STAGES.includes(stage)) {
    return { error: "လုပ်ဆောင်မယ့် အဆင့် ပုံစံမမှန်ပါဘူး။ စာမျက်နှာကို ပြန်ဖွင့်ပြီး ထပ်စမ်းကြည့်ပါ။" };
  }
  const value = {
    stage,
    platform: AGENT_PLATFORMS.includes(body.platform) ? body.platform : "tiktok",
    durationSeconds: clampDuration(body.durationSeconds),
    voice: AGENT_VOICES.includes(body.voice) ? body.voice : "auto",
    rights: AGENT_RIGHTS.includes(body.rights) ? body.rights : "unknown",
    sourceType: ["video", "transcript", "info"].includes(body.sourceType)
      ? body.sourceType : "info",
    sourceLink: cleanText(body.sourceLink, MAX_LINK_CHARS),
    transcript: cleanText(body.transcript),
    info: cleanText(body.info),
    videoSeconds: Number.isFinite(Number(body.videoSeconds)) && Number(body.videoSeconds) > 0
      ? Math.min(36000, Math.round(Number(body.videoSeconds))) : null,
    frames: [],
    audio: null,
    analysis: null,
    script: null,
  };
  if (typeof body.transcript === "string" && body.transcript.length > MAX_TEXT_CHARS) {
    return { error: "Transcript စာသား ရှည်လွန်းနေပါတယ်။ တိုအောင် ဖြတ်ပြီး ထပ်စမ်းကြည့်ပါ။" };
  }
  if (typeof body.info === "string" && body.info.length > MAX_TEXT_CHARS) {
    return { error: "ဇာတ်လမ်းအချက်အလက် ရှည်လွန်းနေပါတယ်။ တိုအောင် ဖြတ်ပြီး ထပ်စမ်းကြည့်ပါ။" };
  }

  if (stage === "analyze") {
    const frames = Array.isArray(body.frames) ? body.frames : [];
    if (frames.length > MAX_FRAMES) {
      return { error: "ပုံက အများဆုံး ၁၆ ပုံပဲ ပို့လို့ရပါတယ်။" };
    }
    let totalDecoded = 0;
    for (const frame of frames) {
      if (!frame || !FRAME_MIME.has(frame.mimeType) || !isValidBase64(frame.data)) {
        return { error: "ပုံဖိုင်ပုံစံ မမှန်ပါဘူး။ ထပ်စမ်းကြည့်ပါ။" };
      }
      totalDecoded += base64DecodedSize(frame.data);
      const at = Number(frame.at);
      value.frames.push({
        data: frame.data,
        mimeType: frame.mimeType,
        at: Number.isFinite(at) && at >= 0 && at <= 36000 ? at : null,
      });
    }
    if (body.audio != null) {
      if (!AUDIO_MIME.has(body.audio.mimeType) || !isValidBase64(body.audio.data)) {
        return { error: "အသံဖိုင်ပုံစံ မမှန်ပါဘူး။ ထပ်စမ်းကြည့်ပါ။" };
      }
      value.audio = { data: body.audio.data, mimeType: body.audio.mimeType };
      totalDecoded += base64DecodedSize(body.audio.data);
    }
    if (totalDecoded > MAX_TOTAL_DECODED) {
      return { error: "ပို့မယ့် အချက်အလက် ကြီးလွန်းပါတယ်။ ပိုတိုတဲ့ ဗီဒီယိုနဲ့ ထပ်စမ်းကြည့်ပါ။" };
    }
    if (!value.frames.length && !value.audio && !value.transcript && !value.info) {
      return { error: "စဖို့ ဗီဒီယို၊ Transcript/SRT ဒါမှမဟုတ် ဇာတ်လမ်းအချက်အလက် တစ်ခုခု အရင် ထည့်ပေးပါ။" };
    }
  }

  if (stage === "script" || stage === "plan") {
    if (!body.analysis || typeof body.analysis !== "object") {
      return { error: "အရင်အဆင့် ခွဲခြမ်းစိတ်ဖြာချက် မရှိသေးပါဘူး။ အစကနေ ပြန်စပေးပါ။" };
    }
    if (jsonSize(body.analysis) > MAX_JSON_CHARS) {
      return { error: "ခွဲခြမ်းစိတ်ဖြာချက် ကြီးလွန်းနေပါတယ်။ အစကနေ ပြန်စပေးပါ။" };
    }
    value.analysis = body.analysis;
  }
  if (stage === "plan") {
    if (!body.script || typeof body.script !== "object") {
      return { error: "Script အဆင့် မပြီးသေးပါဘူး။ အစကနေ ပြန်စပေးပါ။" };
    }
    if (jsonSize(body.script) > MAX_JSON_CHARS) {
      return { error: "Script ကြီးလွန်းနေပါတယ်။ အစကနေ ပြန်စပေးပါ။" };
    }
    value.script = body.script;
  }
  return { value };
}

/**
 * Robustly extract one JSON object from a model reply: strip code fences,
 * take the first {...} span, tolerate trailing commas. Returns null on
 * failure instead of throwing.
 */
export function parseAgentJson(text) {
  const raw = String(text || "").replace(/```(?:json)?/gi, "").trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  const slice = raw.slice(start, end + 1);
  try { return JSON.parse(slice); } catch { /* try light repair below */ }
  try {
    return JSON.parse(slice.replace(/,\s*([}\]])/g, "$1"));
  } catch {
    return null;
  }
}

function targetLines(v) {
  return [
    `Target platform: ${v.platform}. Target recap duration: about ${v.durationSeconds} seconds.`,
    `Voice preference: ${v.voice} (auto = you choose the gender/tone that fits the genre).`,
    `Source rights status declared by the user: ${RIGHTS_LABEL[v.rights]}.`,
    v.sourceLink ? `Source link (recorded for reference only, do not claim you opened it): ${v.sourceLink}` : "",
    v.videoSeconds ? `Source video length: about ${v.videoSeconds} seconds.` : "",
  ].filter(Boolean).join("\n");
}

export function buildAnalyzePrompt(v) {
  return [
    CHANNEL_RULES,
    "",
    RIGHTS_RULES,
    "",
    targetLines(v),
    "",
    "TASK — STAGE 1: analyse the source material provided after this prompt " +
      "(video frames with timestamps and/or audio, and/or a transcript/SRT, and/or movie title + story info). " +
      "Work out: movie title (if known), genre, story timeline, main and supporting characters and their relationships, " +
      "beginning, main conflict, important events, major twist, climax, ending, hidden information, and the strongest " +
      "emotional / suspense / surprise moments. Use ONLY what the source actually shows or says.",
    "Then choose the BEST OPENING HIGHLIGHT: the single most dramatic moment (shock, suspense, mystery, danger, " +
      "emotion, revenge, unexpected twist, curiosity) that makes viewers keep watching. Give its timestamp in the " +
      "source if known (otherwise \"unknown\"), a recommended duration, and its rights status. If rights are unknown, " +
      "the highlight plan must use a transformative alternative opening instead of the original footage.",
    "Then write the opening HOOK: 1-2 short, powerful, curiosity-driven sentences in natural spoken Burmese for the " +
      "first seconds of the video. It must be true to the story; do not invent facts and do not spoil the ending.",
    "",
    "Reply with ONLY one strict JSON object, no markdown, no code fences, no explanations, in exactly this shape:",
    "{",
    '  "movieInfo": "title, genre and basic facts in Burmese (say unknown parts are unknown)",',
    '  "storySummary": "full story summary in Burmese: beginning, conflict, key events, twist, climax, ending",',
    '  "characters": ["name — who they are and their relationship, in Burmese"],',
    '  "highlight": {',
    '    "description": "the best opening highlight moment, in Burmese",',
    '    "why": "why it attracts viewers, in Burmese",',
    '    "timestamp": "source timestamp like 0:42, or unknown",',
    '    "duration": "recommended duration like 3-5 seconds",',
    '    "rightsStatus": "rights status of using this highlight; if uncertain write exactly: Rights verification required",',
    '    "alternativeOpening": "transformative alternative opening plan in Burmese (always give one)"',
    "  },",
    '  "hook": "the Burmese opening hook lines",',
    '  "rightsNotes": "copyright and rights risk notes in Burmese, honest and specific"',
    "}",
  ].join("\n");
}

export function buildScriptPrompt(v) {
  const lines = Math.max(4, Math.round(v.durationSeconds / 4));
  const chars = Math.round(v.durationSeconds * 7.5);
  return [
    CHANNEL_RULES,
    "",
    RIGHTS_RULES,
    "",
    targetLines(v),
    "",
    "TASK — STAGE 2: write the full Burmese movie-recap script from the stage-1 analysis and source text below.",
    "Structure: opening hook, introduction of characters, story development, conflict, escalation, twist, climax, ending — chronological order, suspense and curiosity gaps where the story allows, no invented facts.",
    `TIMING (critical): the recap is about ${v.durationSeconds} seconds. Write about ${lines} timestamped lines, one line every 3-5 seconds, first line [0:00], last line starting near the end so narration fills the WHOLE duration with no long silent gaps. Total spoken Burmese about ${chars} characters. Narration must match what is on screen at that moment; never compress the whole story into a few short lines.`,
    "Every line is one complete natural spoken-Burmese sentence with a finished verb, connected into one flowing story. Character names must be easy for Myanmar viewers to follow.",
    "",
    "Produce TWO versions of the same lines with the SAME timestamps:",
    "1) recapScript — CLEAN correct Burmese spelling with normal punctuation (။ ၊ allowed). This is for the user's own subtitle work, so spelling must be correct.",
    "2) voiceScript — the same lines rewritten for AI text-to-speech: PHONETIC pronunciation spelling (for example ကျွန်တော် written as ကျနော်, သူတို့ written as သူဒို့, မိတ်ဆွေတို့ written as မိတ်ဆွေဒို့; meaning must never change), pause marks only — comma , for a short pause, semicolon ; for a medium pause, ! at sentence ends / long pauses, NEVER ၊ or ။. Keep each [m:ss] timestamp at the line start; timestamps are timing only and are never spoken.",
    "",
    "Also produce the scene-by-scene production plan for the same timeline. For each scene give: n (number), time (like 0:00-0:04), narration (the clean-script line for that moment), visual (what is shown, in Burmese), sourceType (own / licensed / public-domain / permission / transformative-original / unknown), rightsStatus (if uncertain write exactly: Rights verification required), transition, sfx (sound effect), music (background music type; royalty-free or licensed only). Original movie audio must not be the plan unless truly needed; narration is the main audio.",
    "",
    "Reply with ONLY one strict JSON object, no markdown, no code fences, no explanations, in exactly this shape:",
    "{",
    '  "recapScript": "[0:00] clean Burmese line\\n[0:04] next line ...",',
    '  "voiceScript": "[0:00] phonetic TTS line, with pause marks!\\n[0:04] next line ...",',
    '  "scenes": [ { "n": 1, "time": "0:00-0:04", "narration": "...", "visual": "...", "sourceType": "...", "rightsStatus": "...", "transition": "...", "sfx": "...", "music": "..." } ]',
    "}",
    "",
    "Stage-1 analysis JSON:",
    JSON.stringify(v.analysis || {}),
    v.transcript ? `\nSource transcript/SRT:\n---\n${v.transcript}\n---` : "",
    v.info ? `\nMovie title / story info:\n---\n${v.info}\n---` : "",
  ].filter(Boolean).join("\n");
}

export function buildPlanPrompt(v) {
  const scriptSummary = {
    recapScript: cleanText(v.script?.recapScript, 6000),
    sceneCount: Array.isArray(v.script?.scenes) ? v.script.scenes.length : 0,
  };
  return [
    CHANNEL_RULES,
    "",
    RIGHTS_RULES,
    "",
    targetLines(v),
    "",
    "TASK — STAGE 3: finish the production package from the stage-1 analysis and stage-2 script below.",
    "Give: a visual production plan (subtitle-free final video; the user adds Burmese subtitles himself), an audio plan (narration as main audio, voice gender/tone choice and why, pacing, dramatic pauses at twists, sound effects), a background music plan (royalty-free or licensed music only, mood per story part, keep music under the voice), and a final production checklist the user can tick off.",
    "Also write exactly 3 title options and exactly 3 caption options in Burmese for the target platform. Captions: one line each, curiosity/emotion hook without spoiling the ending, plus 3-5 hashtags (Burmese and English hashtags may mix).",
    "The checklist must include the rights check: if rights are unknown it must say \"Rights verification required\" and must not claim the video is copyright-safe.",
    "",
    "Reply with ONLY one strict JSON object, no markdown, no code fences, no explanations, in exactly this shape:",
    "{",
    '  "visualPlan": "visual production plan in Burmese",',
    '  "audioPlan": "audio and voice plan in Burmese",',
    '  "musicPlan": "background music plan in Burmese",',
    '  "checklist": ["one checklist item in Burmese"],',
    '  "titleOptions": ["title 1", "title 2", "title 3"],',
    '  "captionOptions": ["caption 1 #hashtag", "caption 2 #hashtag", "caption 3 #hashtag"]',
    "}",
    "",
    "Stage-1 analysis JSON:",
    JSON.stringify(v.analysis || {}),
    "",
    "Stage-2 script summary JSON:",
    JSON.stringify(scriptSummary),
  ].join("\n");
}

/** Parse "[m:ss] text" lines into SRT cues. Pure; mirrored in the frontend. */
export function buildSrt(script, fallbackEndSeconds = 70) {
  const cues = [];
  for (const raw of String(script || "").split(/\n+/)) {
    const m = raw.trim().match(/^\[(\d{1,3}):([0-5]\d)(?:\.(\d))?\]\s*(.+)$/);
    if (!m) continue;
    const start = Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(m[3]) / 10 : 0);
    const text = m[4].trim();
    if (text) cues.push({ start, text });
  }
  cues.sort((a, b) => a.start - b.start);
  const stamp = (s) => {
    const ms = Math.max(0, Math.round(s * 1000));
    const h = String(Math.floor(ms / 3600000)).padStart(2, "0");
    const min = String(Math.floor((ms % 3600000) / 60000)).padStart(2, "0");
    const sec = String(Math.floor((ms % 60000) / 1000)).padStart(2, "0");
    return `${h}:${min}:${sec},${String(ms % 1000).padStart(3, "0")}`;
  };
  return cues.map((cue, i) => {
    const next = cues[i + 1]?.start;
    let end = next != null && next > cue.start ? next : cue.start + 4;
    if (i === cues.length - 1 && fallbackEndSeconds > cue.start) {
      end = Math.max(end, Math.min(fallbackEndSeconds, cue.start + 8));
    }
    if (end <= cue.start) end = cue.start + 2;
    return `${i + 1}\n${stamp(cue.start)} --> ${stamp(end)}\n${cue.text}\n`;
  }).join("\n");
}

function str(value, max = 8000) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}
function strList(value, maxItems, maxLen = 500) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => str(
    typeof item === "string" ? item : JSON.stringify(item || ""), maxLen,
  )).filter(Boolean).slice(0, maxItems);
}

/** Normalise a stage result so the frontend always gets the same shape. */
export function normalizeStageResult(stage, parsed) {
  const p = parsed && typeof parsed === "object" ? parsed : {};
  if (stage === "analyze") {
    const h = p.highlight && typeof p.highlight === "object" ? p.highlight : {};
    return {
      movieInfo: str(p.movieInfo),
      storySummary: str(p.storySummary, 12000),
      characters: strList(p.characters, 20, 600),
      highlight: {
        description: str(h.description),
        why: str(h.why),
        timestamp: str(h.timestamp, 60) || "unknown",
        duration: str(h.duration, 60),
        rightsStatus: str(h.rightsStatus, 300),
        alternativeOpening: str(h.alternativeOpening),
      },
      hook: str(p.hook, 1000),
      rightsNotes: str(p.rightsNotes),
    };
  }
  if (stage === "script") {
    const scenes = Array.isArray(p.scenes) ? p.scenes.slice(0, 80).map((s, i) => ({
      n: Number.isFinite(Number(s?.n)) ? Number(s.n) : i + 1,
      time: str(s?.time, 40),
      narration: str(s?.narration, 1000),
      visual: str(s?.visual, 1000),
      sourceType: str(s?.sourceType, 80),
      rightsStatus: str(s?.rightsStatus, 300),
      transition: str(s?.transition, 300),
      sfx: str(s?.sfx, 300),
      music: str(s?.music, 300),
    })) : [];
    return {
      recapScript: str(p.recapScript, 20000),
      voiceScript: str(p.voiceScript, 20000),
      scenes,
    };
  }
  return {
    visualPlan: str(p.visualPlan, 12000),
    audioPlan: str(p.audioPlan, 12000),
    musicPlan: str(p.musicPlan, 12000),
    checklist: strList(p.checklist, 30, 600),
    titleOptions: strList(p.titleOptions, 3, 300),
    captionOptions: strList(p.captionOptions, 3, 400),
  };
}

/** Burmese-content check per stage (hook / scripts / plans must be Burmese). */
export function stageLooksBurmese(stage, result) {
  if (stage === "analyze") {
    return isMostlyMyanmar(`${result.hook} ${result.storySummary}`);
  }
  if (stage === "script") {
    return isMostlyMyanmar(result.recapScript) && isMostlyMyanmar(result.voiceScript);
  }
  return isMostlyMyanmar(
    [...result.titleOptions, ...result.captionOptions, result.audioPlan].join(" "),
  );
}

function stageContent(v) {
  const prompt = v.stage === "analyze" ? buildAnalyzePrompt(v)
    : v.stage === "script" ? buildScriptPrompt(v)
    : buildPlanPrompt(v);
  const content = [{ type: "text", text: prompt }];
  if (v.stage === "analyze") {
    if (v.transcript) {
      content.push({ type: "text", text: `Transcript / SRT:\n---\n${v.transcript}\n---` });
    }
    if (v.info) {
      content.push({ type: "text", text: `Movie title / story info:\n---\n${v.info}\n---` });
    }
    for (const frame of v.frames) {
      if (frame.at != null) {
        const m = Math.floor(frame.at / 60);
        const sec = String(Math.floor(frame.at % 60)).padStart(2, "0");
        content.push({ type: "text", text: `[Frame at ${m}:${sec} from the video start]` });
      }
      content.push({ type: "image", data: frame.data, mime_type: frame.mimeType });
    }
    if (v.audio) {
      content.push({
        type: "audio",
        data: v.audio.data,
        mime_type: v.audio.mimeType === "audio/x-wav" ? "audio/wav" : v.audio.mimeType,
      });
    }
  }
  return content;
}

export default async function handler(req, res) {
  const startedAt = Date.now();
  if (req.method !== "POST") {
    return sendError(res, 405, "ဒီနည်းလမ်းကို သုံးလို့မရပါဘူး။");
  }
  const body = await readJsonBody(req);
  if (!body) {
    return sendError(res, 400, "ပို့လိုက်တဲ့ အချက်အလက် ပုံစံမမှန်ပါဘူး။ ထပ်စမ်းကြည့်ပါ။");
  }
  const { error, value } = validateAgentBody(body);
  if (error) return sendError(res, 400, error);
  if (!getGeminiKeys().length) {
    return sendError(res, 500, MISSING_KEY_MESSAGE);
  }

  const primaryModel = process.env.GEMINI_MODEL || "gemini-3.6-flash";
  const fallbackModels = process.env.GEMINI_FALLBACK_MODELS
    ? process.env.GEMINI_FALLBACK_MODELS.split(",").map((m) => m.trim()).filter(Boolean)
    : ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.8-flash"];
  const content = stageContent(value);
  const call = (extra) => callGemini(
    {
      model: primaryModel,
      store: false,
      input: [{ type: "user_input", content: extra ? [extra, ...content] : content }],
    },
    {
      models: [primaryModel, ...fallbackModels],
      // Keep a reserve under Vercel's 60 s limit so the user gets a clean
      // Burmese error instead of a runtime timeout.
      deadlineMs: Math.max(3000, 52000 - (Date.now() - startedAt)),
      perAttemptMs: 20000,
    },
  );

  try {
    let data = await call(null);
    let result = normalizeStageResult(value.stage, parseAgentJson(extractText(data)));
    if (!stageLooksBurmese(value.stage, result)) {
      console.error("Gemini agent stage", value.stage, "was not Burmese/JSON; retrying once");
      data = await call({
        type: "text",
        text: "IMPORTANT: Reply with ONLY one strict JSON object in the exact shape requested, " +
          "no markdown and no code fences. Write all viewer-facing text ONLY in Burmese " +
          "(Myanmar Unicode script). Do not use Georgian, Russian or any other script.",
      });
      result = normalizeStageResult(value.stage, parseAgentJson(extractText(data)));
    }
    if (!stageLooksBurmese(value.stage, result)) {
      return sendError(
        res, 502,
        "AI က ဒီအဆင့်ကို မြန်မာလို မထုတ်ပေးနိုင်ခဲ့ပါဘူး။ ခဏနေမှ ထပ်စမ်းကြည့်ပါ။",
      );
    }
    // Rights honesty is enforced server-side too: unknown rights can never
    // come back dressed up as cleared.
    if (value.rights === "unknown" && value.stage === "analyze" &&
        !/Rights verification required/i.test(result.highlight.rightsStatus)) {
      result.highlight.rightsStatus =
        `Rights verification required. ${result.highlight.rightsStatus}`.trim();
    }
    return sendJson(res, 200, {
      stage: value.stage,
      result,
      modelUsed: data.__modelUsed || primaryModel,
    });
  } catch (err) {
    if (err.code === "MISSING_KEY") return sendError(res, 500, MISSING_KEY_MESSAGE);
    return sendError(res, 502, UPSTREAM_MESSAGE);
  }
}
