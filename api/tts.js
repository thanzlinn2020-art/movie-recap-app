import {
  sendError, readJsonBody, callGemini, extractAudioBase64, getGeminiKeys,
  synthesizeEdgeTts, EDGE_VOICES,
  MISSING_KEY_MESSAGE, UPSTREAM_MESSAGE,
} from "./_lib.js";

const MAX_TEXT_CHARS = 1500;
const MAX_AUDIO_BYTES = Math.floor(4.2 * 1024 * 1024);
const GEMINI_VOICES = new Set(["Kore", "Puck", "Aoede", "Charon"]);

function sendAudio(res, buffer, contentType) {
  res.statusCode = 200;
  if (typeof res.setHeader === "function") {
    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Length", String(buffer.length));
    res.setHeader("Cache-Control", "no-store");
  }
  if (typeof res.end === "function") res.end(buffer);
  return res;
}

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
  const speed = Math.min(1.5, Math.max(0.7, Number(body.speed) || 1));
  const provider = body.provider === "edge" ? "edge" : "gemini";

  // Free Microsoft Edge voices: သီဟ (male) / နီလာ (female). No key needed.
  if (provider === "edge") {
    const voice = Object.hasOwn(EDGE_VOICES, body.voice) ? body.voice : "Thiha";
    try {
      const mp3 = await synthesizeEdgeTts({ text, voice, speed });
      if (mp3.length > MAX_AUDIO_BYTES) {
        return sendError(res, 413, "ထုတ်လိုက်တဲ့ အသံဖိုင် ကြီးလွန်းပါတယ်။ စာသားကို တိုအောင် ပြင်ပြီး ထပ်စမ်းကြည့်ပါ။");
      }
      return sendAudio(res, mp3, "audio/mpeg");
    } catch {
      return sendError(
        res, 502,
        "အခမဲ့ သီဟ/နီလာ အသံ အခုအချိန်မှာ မရနိုင်သေးပါဘူး။ ခဏနေမှ ထပ်စမ်းကြည့်ပါ၊ " +
        "ဒါမှမဟုတ် Gemini အသံကို ရွေးပြီး ထုတ်ကြည့်ပါ။",
      );
    }
  }

  const voice = GEMINI_VOICES.has(body.voice) ? body.voice : "Kore";
  if (!getGeminiKeys().length) {
    return sendError(res, 500, MISSING_KEY_MESSAGE);
  }
  const pace = speed === 1
    ? "at a moderate pace"
    : `at approximately ${speed.toFixed(2)} times the normal speaking speed`;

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
            style: `Read this Burmese text aloud as a clear, natural movie-recap narration in Burmese, ${pace}, with warm storytelling intonation. Pronounce Myanmar words correctly.`,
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
    return sendAudio(res, buffer, "audio/wav");
  } catch (err) {
    if (err.code === "MISSING_KEY") return sendError(res, 500, MISSING_KEY_MESSAGE);
    return sendError(res, 502, UPSTREAM_MESSAGE);
  }
}
