// Gemini client (same proven format as this repo's api/_lib.js) + recap prompt.
// Keys come ONLY from server env: GEMINI_API_KEYS / GEMINI_API_KEY[_2..].
import { parseModelJson, isMostlyMyanmar, stamp } from "./text.js";

const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";

export function getGeminiKeys(env = process.env) {
  const raw = [];
  if (env.GEMINI_API_KEYS) raw.push(...String(env.GEMINI_API_KEYS).split(/[,\n]/));
  if (env.GEMINI_API_KEY) raw.push(env.GEMINI_API_KEY);
  for (let i = 2; i <= 10; i++) if (env[`GEMINI_API_KEY_${i}`]) raw.push(env[`GEMINI_API_KEY_${i}`]);
  return [...new Set(raw.map((k) => String(k).trim()).filter(Boolean))];
}

export async function callGemini(content, { deadlineMs = 150000 } = {}) {
  const keys = getGeminiKeys();
  if (!keys.length) {
    const err = new Error("missing-key");
    err.code = "MISSING_KEY";
    throw err;
  }
  const primary = process.env.GEMINI_MODEL || "gemini-3.6-flash";
  const fallbacks = process.env.GEMINI_FALLBACK_MODELS
    ? process.env.GEMINI_FALLBACK_MODELS.split(",").map((m) => m.trim()).filter(Boolean)
    : ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"];
  const models = [...new Set([primary, ...fallbacks])];
  const deadline = Date.now() + deadlineMs;
  let lastStatus = 0;
  for (const model of models) {
    for (let ki = 0; ki < keys.length; ki++) {
      const remaining = deadline - Date.now();
      if (remaining < 5000) break;
      let response;
      try {
        response = await fetch(GEMINI_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": keys[ki] },
          body: JSON.stringify({
            model, store: false,
            input: [{ type: "user_input", content }],
          }),
          signal: AbortSignal.timeout(Math.min(90000, remaining)),
        });
      } catch (e) {
        console.error("Gemini request failed", e?.name, "model", model);
        break; // next model
      }
      if (response.ok) {
        const data = await response.json();
        const parts = [];
        for (const step of data?.steps || []) {
          for (const item of step?.content || []) {
            if (item?.type === "text" && typeof item.text === "string") parts.push(item.text);
          }
        }
        return parts.join("\n").trim();
      }
      console.error("Gemini status", response.status, "model", model, "key index", ki);
      lastStatus = response.status;
      if (response.status === 429 || response.status === 403) continue; // next key
      break; // next model
    }
  }
  const err = new Error("upstream");
  err.code = "UPSTREAM";
  err.status = lastStatus;
  throw err;
}

export function buildScriptPrompt({ mode = "recap", duration, rights = "unknown", partNumber = 1, partCount = 1 }) {
  const d = Math.round(duration);
  const modeRule = mode === "translate"
    ? [
        "MODE: TRANSLATE DIALOGUE FAITHFULLY. Translate the spoken dialogue you can actually hear in the audio into natural Burmese, completely, with nothing omitted, shortened, or summarized. Each line must match who is speaking and what is on screen at that time. Fill silent gaps with short narration lines describing only visible action/emotion so there are no long silent gaps.",
      ]
    : [
        "MODE: RECAP NARRATION. Write an engaging Burmese narration based ONLY on what can be seen in the frames or heard in the audio. Refer to characters consistently by visible appearance; do NOT invent names, relationships, places, motives, or events.",
      ];
  return [
    "You are a professional Burmese movie-recap writer for the channel 'Lynn - Movie Recap' (Myanmar audience, TikTok/YouTube Shorts).",
    "The input contains still frames from one video segment, each labelled with its time from the segment start, and the segment audio when available. Frames are in chronological order.",
    ...modeRule,
    `FULL-DURATION RULE (critical): the segment is ${d} seconds long. Lines must start near [0:00] and continue every 3 to 5 seconds until near [${stamp(d)}], covering beginning, middle, and end evenly. Total spoken length must fill the full ${d} seconds at a natural pace — do NOT compress the story and finish early, and leave no gap longer than about 5 seconds. If the story is simple, describe visible action, emotion, and setting in more true detail instead of ending early.`,
    "Each line's narration must describe the people and action actually on screen at that timestamp, in chronological order.",
    `LINE LENGTH RULE (critical): Burmese TTS speaks about 8 characters per second at natural speed. Each line covers about 4 seconds, so each line MUST be at most 32 Burmese characters (count every character, not words). Total of all lines must be about ${d * 8} characters for ${d} seconds — no more. Short, punchy lines only; if a thought is longer, split it across the next timestamp instead of making one long line. Lines that are too long make the voice overrun its scene, which is a failure. Before answering, count characters per line and shorten any line over 32 characters.`,
    "Write clean, correct Burmese spelling (Myanmar Unicode), short sentences. This clean script is also used for subtitles, so do NOT use phonetic spelling here.",
    "NATURAL SPOKEN BURMESE RULE: narrate how a real Burmese storyteller actually speaks — spoken style, not formal/written style. Avoid stiff written endings and bookish phrasing; use natural particles and rhythm (ပါ၊ နော်၊ လေ၊ တယ်/မယ် endings as fits), warm and emotional where the scene is emotional, tense where it is tense. Never sound like a translated textbook.",
    partCount > 1
      ? (partNumber === 1
        ? `PART CONTEXT: this is Part 1 of ${partCount} of a longer video. First line is a strong hook for the first 2 seconds: curiosity or emotion, true to the video, no invented facts. End this part at a suspenseful point so viewers want Part 2, without inventing facts.`
        : `PART CONTEXT: this is Part ${partNumber} of ${partCount} of a longer video, continuing from the previous part. The first line must be a short continuation line that re-hooks viewers (for example in Burmese: "အရင်အပိုင်းမှာ ... အခု ဆက်ကြည့်ရအောင်" style, based only on what is visible here), then continue the story from this segment. Do not restart the whole story and do not invent what happened in earlier parts beyond a generic continuation phrase.`)
      : "First line is a strong hook for the first 2 seconds: curiosity or emotion, true to the video, no invented facts.",
    "Timestamps are relative to this part's start (0-based), not the whole video.",
    rights === "unknown"
      ? "RIGHTS: usage rights are unverified. Never claim short clips, cropping, mirroring, or speed changes make footage copyright-free. In rightsNote state 'Rights verification required' in Burmese and suggest a transformative alternative if needed."
      : `RIGHTS: source rights status is '${rights}'. Still never guarantee copyright safety in rightsNote.`,
    "Output ONLY strict JSON, no markdown, in exactly this shape:",
    '{"hook":"Burmese hook","titles":["3 Burmese title options"],"captions":["3 Burmese captions with hashtags"],"rightsNote":"Burmese rights note","lines":[{"time":0,"text":"Burmese line"},{"time":4,"text":"..."}]}',
    `lines: time is seconds from segment start (number), first line time 0, last line time between ${Math.max(0, d - 6)} and ${Math.max(0, d - 2)}.`,
  ].join("\n");
}

/** Generate script via Gemini; retries once if output is not Burmese JSON. */
export async function generateScript({ frames, audioBase64, mode, duration, rights, partNumber = 1, partCount = 1 }) {
  const prompt = buildScriptPrompt({ mode, duration, rights, partNumber, partCount });
  const content = [{ type: "text", text: prompt }];
  for (const frame of frames) {
    content.push({ type: "text", text: `Frame at ${stamp(frame.time)} (${frame.time}s):` });
    content.push({ type: "image", data: frame.base64, mime_type: "image/jpeg" });
  }
  if (audioBase64) {
    content.push({ type: "text", text: "Segment audio:" });
    content.push({ type: "audio", data: audioBase64, mime_type: "audio/mpeg" });
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const extra = attempt === 1
      ? [{ type: "text", text: "IMPORTANT: Output ONLY the strict JSON object. All text values in Burmese (Myanmar Unicode) only." }]
      : [];
    const text = await callGemini([...extra, ...content]);
    const json = parseModelJson(text);
    const lines = Array.isArray(json?.lines)
      ? json.lines
          .filter((l) => l && typeof l.text === "string" && l.text.trim())
          .map((l) => ({ time: Math.max(0, Number(l.time) || 0), text: l.text.trim() }))
          .sort((a, b) => a.time - b.time)
      : [];
    if (lines.length >= 2 && isMostlyMyanmar(lines.map((l) => l.text).join(" "))) {
      return {
        hook: String(json.hook || lines[0].text),
        titles: Array.isArray(json.titles) ? json.titles.slice(0, 3).map(String) : [],
        captions: Array.isArray(json.captions) ? json.captions.slice(0, 3).map(String) : [],
        rightsNote: String(json.rightsNote || ""),
        lines,
      };
    }
    console.error("Gemini script not usable Burmese JSON; attempt", attempt + 1);
  }
  const err = new Error("bad-output");
  err.code = "BAD_OUTPUT";
  throw err;
}
