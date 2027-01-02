import {
  sendJson, sendError, readJsonBody,
  callGemini, extractText, getGeminiKeys, MISSING_KEY_MESSAGE, UPSTREAM_MESSAGE,
} from "./_lib.js";
import { isMostlyMyanmar } from "./script.js";

const MAX_SCRIPT_CHARS = 4000;
const MAX_CAPTION_CHARS = 180;

const PROMPT = [
  "You write short, catchy TikTok captions in Burmese (Myanmar Unicode) for a movie-recap video.",
  "Based ONLY on the narration script below, write exactly 3 different caption options.",
  "Each option is ONE line: a hook that makes people want to watch (curiosity or emotion, no spoilers of the ending), followed by 3 to 5 hashtags.",
  "Hashtags may mix Burmese and English, for example #ဇာတ်လမ်း #movierecap #fyp.",
  "Keep each option under 150 characters. Output ONLY the 3 lines, no numbering, no markdown, no explanations.",
  "Write the caption text in Burmese (Myanmar Unicode). Never output Georgian, Russian or any other script.",
].join("\n");

/** Parse the model reply into up to 3 clean caption options. */
export function parseCaptions(text) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text || "").split(/\n+/)) {
    const line = raw
      .replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "")
      .replace(/^["'“”]+|["'“”]+$/g, "")
      .trim();
    if (!line || seen.has(line)) continue;
    seen.add(line);
    out.push([...line].slice(0, MAX_CAPTION_CHARS).join(""));
    if (out.length >= 3) break;
  }
  return out;
}

export default async function handler(req, res) {
  const startedAt = Date.now();
  if (req.method !== "POST") {
    return sendError(res, 405, "ဒီနည်းလမ်းကို သုံးလို့မရပါဘူး။");
  }
  const body = await readJsonBody(req);
  if (!body) return sendError(res, 400, "ပို့လိုက်တဲ့ အချက်အလက် ပုံစံမမှန်ပါဘူး။ ထပ်စမ်းကြည့်ပါ။");
  if (body.consent !== true) {
    return sendError(res, 400, "AI ဆီ မပို့ခင် ခွင့်ပြုချက်ကို အရင် အမှန်ခြစ်ပေးပါ။");
  }
  const script = typeof body.script === "string"
    ? body.script.replace(/^\s*\[\d{1,3}:[0-5]\d(?:\.\d)?\]\s*/gm, "").trim()
    : "";
  if (!script) {
    return sendError(res, 400, "Caption ထုတ်ဖို့ စာသား အရင် ရှိရပါမယ်။");
  }
  if (script.length > MAX_SCRIPT_CHARS) {
    return sendError(res, 400, "စာသား ရှည်လွန်းနေပါတယ်။ တိုတဲ့ အပိုင်းနဲ့ ထပ်စမ်းကြည့်ပါ။");
  }
  if (!getGeminiKeys().length) {
    return sendError(res, 500, MISSING_KEY_MESSAGE);
  }

  const primaryModel = process.env.GEMINI_MODEL || "gemini-3.6-flash";
  const fallbackModels = process.env.GEMINI_FALLBACK_MODELS
    ? process.env.GEMINI_FALLBACK_MODELS.split(",").map((m) => m.trim()).filter(Boolean)
    : ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.8-flash"];
  const content = [
    { type: "text", text: `${PROMPT}\n\nNarration script:\n---\n${script}\n---` },
  ];
  const call = (extra) => callGemini(
    {
      model: primaryModel,
      store: false,
      input: [{ type: "user_input", content: extra ? [extra, ...content] : content }],
    },
    {
      models: [primaryModel, ...fallbackModels],
      deadlineMs: Math.max(3000, 30000 - (Date.now() - startedAt)),
      perAttemptMs: 12000,
    },
  );
  try {
    let data = await call(null);
    let captions = parseCaptions(extractText(data));
    if (!captions.length || !isMostlyMyanmar(captions.join(" "))) {
      console.error("Gemini captions were not Burmese; retrying once");
      data = await call({
        type: "text",
        text: "IMPORTANT: Write the caption text ONLY in Burmese (Myanmar Unicode script). " +
          "Do not use Georgian, Russian or any other script. Hashtags may be English.",
      });
      captions = parseCaptions(extractText(data));
    }
    if (!captions.length || !isMostlyMyanmar(captions.join(" "))) {
      return sendError(res, 502, "AI က မြန်မာ caption မထုတ်ပေးနိုင်ခဲ့ပါဘူး။ ခဏနေမှ ထပ်စမ်းကြည့်ပါ။");
    }
    return sendJson(res, 200, { captions });
  } catch (err) {
    if (err.code === "MISSING_KEY") return sendError(res, 500, MISSING_KEY_MESSAGE);
    return sendError(res, 502, UPSTREAM_MESSAGE);
  }
}
