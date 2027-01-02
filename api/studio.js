import {
  sendJson, sendError, readJsonBody, callGemini, extractText,
  getGeminiKeys, MISSING_KEY_MESSAGE, UPSTREAM_MESSAGE,
} from "./_lib.js";
import { isMostlyMyanmar } from "./script.js";

export const STUDIO_KINDS = ["news", "short"];
const MAX_TOPIC_CHARS = 300;

export function studioPrompt(kind, topic) {
  if (kind === "news") {
    return [
      "You write a Burmese (Myanmar Unicode) news narration script for a short video.",
      `Topic: ${topic}`,
      "Write 8 to 12 lines. Each line is ONE complete natural spoken Burmese sentence.",
      "Start with a clear headline-style hook, then the key facts in a logical order, end with a short closing line.",
      "Do NOT invent specific numbers, names, dates or quotes you are not sure about; keep uncertain details general.",
      "No punctuation marks at all (no ။ , ? !), no timestamps, no headings, no markdown. Output ONLY the Burmese lines.",
      "Never output Georgian, Russian, English or any other script.",
    ].join("\n");
  }
  return [
    "You write a viral Burmese (Myanmar Unicode) short-video narration script.",
    `Idea: ${topic}`,
    "Write 7 to 10 short lines. First line is a strong curiosity hook in the first 2 seconds.",
    "Each line is ONE complete natural spoken Burmese sentence, emotional and easy to follow, building to a twist or cliffhanger ending.",
    "No punctuation marks at all (no ။ , ? !), no timestamps, no headings, no markdown. Output ONLY the Burmese lines.",
    "Never output Georgian, Russian, English or any other script.",
  ].join("\n");
}

export function cleanStudioScript(text) {
  return String(text || "")
    .replace(/[။,!?၊]/g, "")
    .split(/\n+/)
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim())
    .filter(Boolean)
    .slice(0, 20)
    .join("\n");
}

export function validateStudioBody(body) {
  if (!body || typeof body !== "object") return "ပို့လိုက်တဲ့ အချက်အလက် ပုံစံမမှန်ပါဘူး။ ထပ်စမ်းကြည့်ပါ။";
  if (body.consent !== true) return "AI ဆီ မပို့ခင် ခွင့်ပြုချက်ကို အရင် အမှန်ခြစ်ပေးပါ။";
  if (!STUDIO_KINDS.includes(body.kind)) return "လုပ်မယ့် ပုံစံကို ရွေးပေးပါ။";
  const topic = typeof body.topic === "string" ? body.topic.trim() : "";
  if (!topic) return "ခေါင်းစဉ် ဒါမှမဟုတ် အကြောင်းအရာကို အရင် ရေးပေးပါ။";
  if (topic.length > MAX_TOPIC_CHARS) return `ခေါင်းစဉ်က အများဆုံး ${MAX_TOPIC_CHARS} လုံးပဲ ရပါတယ်။`;
  return null;
}

export default async function handler(req, res) {
  const startedAt = Date.now();
  if (req.method !== "POST") return sendError(res, 405, "ဒီနည်းလမ်းကို သုံးလို့မရပါဘူး။");
  const body = await readJsonBody(req);
  const invalid = validateStudioBody(body);
  if (invalid) return sendError(res, 400, invalid);
  if (!getGeminiKeys().length) return sendError(res, 500, MISSING_KEY_MESSAGE);

  const primaryModel = process.env.GEMINI_MODEL || "gemini-3.6-flash";
  const fallbackModels = process.env.GEMINI_FALLBACK_MODELS
    ? process.env.GEMINI_FALLBACK_MODELS.split(",").map((m) => m.trim()).filter(Boolean)
    : ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.8-flash"];
  const content = [{ type: "text", text: studioPrompt(body.kind, body.topic.trim()) }];
  const call = (extra) => callGemini(
    { model: primaryModel, store: false,
      input: [{ type: "user_input", content: extra ? [extra, ...content] : content }] },
    { models: [primaryModel, ...fallbackModels],
      deadlineMs: Math.max(3000, 45000 - (Date.now() - startedAt)), perAttemptMs: 15000 },
  );
  try {
    let script = cleanStudioScript(extractText(await call(null)));
    if (!isMostlyMyanmar(script)) {
      script = cleanStudioScript(extractText(await call({
        type: "text",
        text: "IMPORTANT: Write ONLY in Burmese (Myanmar Unicode script). No English, Georgian, Russian or any other script.",
      })));
    }
    if (!script || !isMostlyMyanmar(script)) {
      return sendError(res, 502, "AI က မြန်မာ စာသား မထုတ်ပေးနိုင်ခဲ့ပါဘူး။ ခဏနေမှ ထပ်စမ်းကြည့်ပါ။");
    }
    return sendJson(res, 200, { script, kind: body.kind });
  } catch (err) {
    if (err.code === "MISSING_KEY") return sendError(res, 500, MISSING_KEY_MESSAGE);
    return sendError(res, 502, UPSTREAM_MESSAGE);
  }
}
