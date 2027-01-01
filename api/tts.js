import {
  sendError, readJsonBody, callGemini, extractAudioBase64, getGeminiKeys,
  MISSING_KEY_MESSAGE, UPSTREAM_MESSAGE,
} from "./_lib.js";

const MAX_TEXT_CHARS = 1500;
const MAX_AUDIO_BYTES = Math.floor(4.2 * 1024 * 1024);
const VOICES = new Set(["Kore", "Puck", "Aoede", "Charon"]);

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return sendError(res, 405, "ဒီနည်းလမ်းကို သုံးလို့မရပါဘူး။");
  }
  const body = await readJsonBody(req);
  if (!body) return sendError(res, 400, "ပို့လိုက်တဲ့ အချက်အလက် ပုံစံမမှန်ပါဘူး။ ထပ်စမ်းကြည့်ပါ။");

  if (body.consent !== true) {
    return sendError(res, 400, "AI အသံ မထုတ်ခင် ခွင့်ပြုချက်ကို အရင် အမှန်ခြစ်ပေးပါ။");
  }
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) return sendError(res, 400, "အသံထုတ်ဖို့ စာသား အရင်ရေးပေးပါ။");
  if (text.length > MAX_TEXT_CHARS) {
    return sendError(res, 400, `စာသားက အများဆုံး ${MAX_TEXT_CHARS} လုံးပဲ ရပါတယ်။ တိုအောင် ပြင်ပေးပါ။`);
  }
  const voice = VOICES.has(body.voice) ? body.voice : "Kore";
  if (!getGeminiKeys().length) {
    return sendError(res, 500, MISSING_KEY_MESSAGE);
  }

  try {
    const data = await callGemini({
      model: process.env.GEMINI_TTS_MODEL || "gemini-3.8-flash-tts",
      store: false,
      input: [{
        type: "user_input",
        content: [{
          type: "text",
          text,
          annotations: [{
            type: "speech_metadata",
            style: "Read this Burmese text aloud as a clear, natural movie-recap narration in Burmese, at a moderate pace, with warm storytelling intonation. Pronounce Myanmar words correctly.",
          }],
        }],
      }],
      response_format: { type: "audio" },
      generation_config: { speech_config: [{ voice }] },
    });
    const audioBase64 = extractAudioBase64(data);
    if (!audioBase64) {
      return sendError(res, 502, "AI က အသံ မထုတ်ပေးနိုင်ခဲ့ပါဘူး။ ထပ်စမ်းကြည့်ပါ၊ ဒါမှမဟုတ် ကိုယ်ပိုင်အသံ တင်ပေးပါ။");
    }
    const buffer = Buffer.from(audioBase64, "base64");
    if (buffer.length > MAX_AUDIO_BYTES) {
      return sendError(res, 413, "ထုတ်လိုက်တဲ့ အသံဖိုင် ကြီးလွန်းပါတယ်။ စာသားကို တိုအောင် ပြင်ပြီး ထပ်စမ်းကြည့်ပါ။");
    }
    res.statusCode = 200;
    if (typeof res.setHeader === "function") {
      res.setHeader("Content-Type", "audio/wav");
      res.setHeader("Content-Length", String(buffer.length));
      res.setHeader("Cache-Control", "no-store");
    }
    if (typeof res.end === "function") res.end(buffer);
    return res;
  } catch (err) {
    if (err.code === "MISSING_KEY") return sendError(res, 500, MISSING_KEY_MESSAGE);
    return sendError(res, 502, UPSTREAM_MESSAGE);
  }
}
