import {
  sendJson, sendError, readJsonBody, isValidBase64,
  callGemini, extractText, getGeminiKeys, MISSING_KEY_MESSAGE,
} from "./_lib.js";

// AI thumbnail: Gemini writes 5 Burmese title ideas and draws a dramatic
// background image (NO text in the image). The client draws the chosen
// Burmese title onto the image itself, so spelling is always exact.
// Nothing (script, frame, keys) is ever logged or stored.

const MAX_SCRIPT_CHARS = 4000;
const MAX_FRAME_B64_CHARS = 1_600_000; // request stays under Vercel's 4.5 MB cap
const MAX_IMAGE_B64_CHARS = 4_200_000; // response stays under Vercel's cap
const ASPECTS = new Set(["16:9", "9:16", "3:4"]);

export const THUMBNAIL_STYLES = {
  excite: "exciting, dramatic, high-energy, shocked expressive faces, bold cinematic lighting",
  horror: "dark horror mood, eerie shadows, frightened expression, cold blue-green light, fog",
  romance: "warm romantic mood, soft golden light, tender emotional expressions, dreamy bokeh",
  comedy: "bright comedy mood, funny exaggerated expressions, cheerful saturated colours",
  mystery: "mysterious suspense mood, moody shadows, curious suspicious expression, cinematic teal light",
};

function cleanTitle(raw) {
  let title = String(raw ?? "").trim();
  title = title.replace(/^[\s\-*•·]+/, ""); // bullets
  title = title.replace(/^\d+\s*[.)။:：-]\s*/, ""); // numbering "1. " / "၁။ " handled below
  title = title.replace(/^[၀-၉]+\s*[.)။:：-]\s*/, "");
  title = title.replace(/^["'“”‘’«»]+|["'“”‘’«»]+$/g, "").trim();
  title = title.replace(/\s+/g, " ");
  // Cap at 55 characters (code points, so Burmese combining marks stay sane).
  const chars = [...title];
  if (chars.length > 55) title = chars.slice(0, 55).join("").trim();
  return title;
}

/** Parse the model's title reply robustly: JSON array first, lines fallback. */
export function parseThumbnailTitles(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return [];
  const unfenced = raw.replace(/```(?:json)?/gi, "").trim();
  let candidates = null;
  const start = unfenced.indexOf("[");
  const end = unfenced.lastIndexOf("]");
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(unfenced.slice(start, end + 1));
      if (Array.isArray(parsed)) candidates = parsed;
    } catch { /* fall through to line splitting */ }
  }
  if (!candidates) {
    candidates = unfenced
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }
  const seen = new Set();
  const titles = [];
  for (const item of candidates) {
    const title = cleanTitle(item);
    if (!title || seen.has(title)) continue;
    seen.add(title);
    titles.push(title);
    if (titles.length >= 5) break;
  }
  return titles;
}

/** Pull the first inline image out of a generateContent response. */
export function extractInlineImage(data) {
  for (const candidate of data?.candidates || []) {
    for (const part of candidate?.content?.parts || []) {
      const inline = part?.inlineData || part?.inline_data;
      if (inline && typeof inline.data === "string" && inline.data) {
        return {
          mimeType: inline.mimeType || inline.mime_type || "image/png",
          data: inline.data,
        };
      }
    }
  }
  return null;
}

let imageCallCounter = 0;

/**
 * Gemini image generation with key rotation (429/403 → next key) and model
 * fallback (5xx/404/timeout/network → next model). Returns {image, modelUsed}
 * or throws an error with .status set to the last upstream status (0 = network).
 */
export async function generateThumbnailImage({ frame, aspect, style, deadline }) {
  const keys = getGeminiKeys();
  if (!keys.length) {
    const err = new Error("missing-key");
    err.code = "MISSING_KEY";
    throw err;
  }
  const primary = process.env.GEMINI_IMAGE_MODEL || "gemini-3.1-flash-image";
  const models = [...new Set([primary, "gemini-2.5-flash-image"].filter(Boolean))];
  const mood = THUMBNAIL_STYLES[style] || THUMBNAIL_STYLES.excite;
  const prompt = [
    "Create a dramatic cinematic YouTube/TikTok thumbnail BACKGROUND image.",
    frame
      ? "Base it on the attached reference frame: keep the same main subject, setting and story mood, but redraw it more dramatically and vividly."
      : "Invent a scene that matches the story mood described below.",
    `Mood and style: ${mood}.`,
    "Vibrant colours, high contrast, sharp focus, expressive faces, professional movie-poster quality.",
    "Leave clean, darker, uncluttered space in the bottom third of the image where title text will be added later.",
    "ABSOLUTELY NO text, no letters, no numbers, no words, no logos, no watermark, no captions anywhere in the image.",
  ].join("\n");
  const parts = [];
  if (frame) {
    parts.push({ inline_data: { mime_type: frame.mimeType, data: frame.data } });
  }
  parts.push({ text: prompt });

  const start = imageCallCounter++ % keys.length;
  let lastStatus = 0;
  outer:
  for (const model of models) {
    for (let attempt = 0; attempt < keys.length; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining < 5000) break outer;
      const index = (start + attempt) % keys.length;
      let response;
      try {
        response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": keys[index],
            },
            body: JSON.stringify({
              contents: [{ role: "user", parts }],
              generationConfig: {
                responseModalities: ["IMAGE"],
                imageConfig: { aspectRatio: aspect },
              },
            }),
            signal: AbortSignal.timeout(Math.min(40000, remaining)),
          },
        );
      } catch (fetchErr) {
        console.error(
          "Gemini image request",
          fetchErr?.name === "TimeoutError" ? "timed out" : "network error",
          "model", model, "key index", index,
        );
        lastStatus = 0;
        break; // next model
      }
      if (response.ok) {
        const data = await response.json().catch(() => null);
        const image = extractInlineImage(data);
        if (image) return { image, modelUsed: model };
        console.error("Gemini image response had no image, model", model, "key index", index);
        lastStatus = 502;
        break; // next model
      }
      // Log only status/model/key index; never the key or user content.
      console.error(
        "Gemini image request failed with status", response.status,
        "model", model, "key index", index,
      );
      lastStatus = response.status;
      if (response.status === 429 || response.status === 403) continue; // next key
      if (response.status >= 500 || response.status === 404) break; // next model
      break outer; // other 4xx: retrying won't fix it
    }
  }
  const err = new Error("image-upstream");
  err.code = "IMAGE_UPSTREAM";
  err.status = lastStatus;
  throw err;
}

const IMAGE_ERROR_QUOTA =
  "AI ပုံ ထုတ်လို့မရသေးပါဘူး — Gemini ရဲ့ ပုံထုတ်တဲ့ quota ကုန်နေတာ ဖြစ်နိုင်ပါတယ် " +
  "(free tier မှာ ပုံထုတ်တာ အကန့်အသတ် ရှိတတ်ပါတယ်)။ ခေါင်းစဉ်တွေကိုတော့ သုံးနိုင်ပါတယ် — " +
  "လက်ရှိပုံနဲ့ Thumbnail ထုတ်တဲ့ ခလုတ်ကို သုံးကြည့်ပါ၊ ဒါမှမဟုတ် ခဏနေမှ ထပ်စမ်းပါ။";
const IMAGE_ERROR_GENERIC =
  "AI ပုံ ထုတ်လို့မရခဲ့ပါဘူး။ ခေါင်းစဉ်တွေကိုတော့ သုံးနိုင်ပါတယ် — " +
  "လက်ရှိပုံနဲ့ Thumbnail ထုတ်တဲ့ ခလုတ်ကို သုံးကြည့်ပါ၊ ဒါမှမဟုတ် ထပ်စမ်းကြည့်ပါ။";
const IMAGE_ERROR_TOO_BIG =
  "AI ထုတ်ပေးတဲ့ ပုံက ကြီးလွန်းလို့ ပို့လို့မရခဲ့ပါဘူး။ ထပ်နှိပ်ပြီး အသစ် ထုတ်ကြည့်ပါ။ " +
  "ခေါင်းစဉ်တွေကိုတော့ သုံးနိုင်ပါတယ်။";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return sendError(res, 405, "ဒီနည်းလမ်းကို သုံးလို့မရပါဘူး။");
  }
  const body = await readJsonBody(req);
  if (!body) return sendError(res, 400, "ပို့လိုက်တဲ့ အချက်အလက် ပုံစံမမှန်ပါဘူး။ ထပ်စမ်းကြည့်ပါ။");

  if (body.consent !== true) {
    return sendError(res, 400, "AI ဆီ မပို့ခင် ခွင့်ပြုချက်ကို အရင် အမှန်ခြစ်ပေးပါ။");
  }
  let script = "";
  if (body.script != null) {
    if (typeof body.script !== "string" || body.script.length > MAX_SCRIPT_CHARS) {
      return sendError(res, 400, "စာသား ပုံစံမမှန်ပါဘူး (အများဆုံး စာလုံး ၄၀၀၀)။ ထပ်စမ်းကြည့်ပါ။");
    }
    script = body.script.trim();
  }
  const aspect = body.aspect == null ? "16:9" : body.aspect;
  if (!ASPECTS.has(aspect)) {
    return sendError(res, 400, "Thumbnail အရွယ် ပုံစံမမှန်ပါဘူး။");
  }
  const style = body.style == null ? "excite" : body.style;
  if (!Object.hasOwn(THUMBNAIL_STYLES, style)) {
    return sendError(res, 400, "Thumbnail ပုံစံကို ရွေးပေးပါ။");
  }
  let frame = null;
  if (body.frame != null) {
    if (
      body.frame.mimeType !== "image/jpeg" ||
      !isValidBase64(body.frame.data) ||
      body.frame.data.length > MAX_FRAME_B64_CHARS
    ) {
      return sendError(res, 400, "ပုံဖိုင်ပုံစံ မမှန်ပါဘူး။ ထပ်စမ်းကြည့်ပါ။");
    }
    frame = { mimeType: "image/jpeg", data: body.frame.data };
  }
  if (!script && !frame) {
    return sendError(res, 400, "ခေါင်းစဉ် ထုတ်ဖို့ စာသား ဒါမှမဟုတ် ပုံ တစ်ခုခု လိုပါတယ်။");
  }
  if (!getGeminiKeys().length) {
    return sendError(res, 500, MISSING_KEY_MESSAGE);
  }

  const startedAt = Date.now();
  const mood = THUMBNAIL_STYLES[style];

  // ---- Step 1: 5 catchy Burmese titles ----
  const titlePrompt = [
    "You write YouTube/TikTok thumbnail titles for Burmese movie-recap videos.",
    `Mood: ${mood}.`,
    "From the story script excerpt below" + (frame ? " and the attached still frame," : ","),
    "write exactly 5 short, catchy Burmese (Myanmar Unicode) thumbnail titles.",
    "Rules: each title at most 55 characters; honest and not misleading — never promise something the story does not contain;",
    "no quotation marks, no numbering, no hashtags, no emojis; make each title different in angle.",
    "Output ONLY a JSON array of 5 strings. No markdown, no explanation.",
    script ? `Script excerpt:\n---\n${script}\n---` : "(No script — base the titles on the frame only.)",
  ].join("\n");
  const titleContent = [{ type: "text", text: titlePrompt }];
  if (frame) titleContent.push({ type: "image", data: frame.data, mime_type: frame.mimeType });

  const primaryModel = process.env.GEMINI_MODEL || "gemini-3.6-flash";
  const fallbackModels = process.env.GEMINI_FALLBACK_MODELS
    ? process.env.GEMINI_FALLBACK_MODELS.split(",").map((m) => m.trim()).filter(Boolean)
    : ["gemini-3.8-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"];

  let titles = [];
  let titleModel = primaryModel;
  try {
    const data = await callGemini(
      {
        model: primaryModel,
        store: false,
        input: [{ type: "user_input", content: titleContent }],
      },
      // Keep enough of the 60 s budget for the image step.
      { models: [primaryModel, ...fallbackModels], deadlineMs: 20000, perAttemptMs: 12000 },
    );
    titleModel = data.__modelUsed || primaryModel;
    titles = parseThumbnailTitles(extractText(data));
  } catch (err) {
    if (err.code === "MISSING_KEY") return sendError(res, 500, MISSING_KEY_MESSAGE);
    return sendError(
      res, 502,
      "AI က ခေါင်းစဉ် မထုတ်ပေးနိုင်ခဲ့ပါဘူး။ ခဏနေမှ ထပ်စမ်းကြည့်ပါ။ quota ကုန်နေတာလည်း ဖြစ်နိုင်ပါတယ်။",
    );
  }
  if (!titles.length) {
    return sendError(res, 502, "AI က ခေါင်းစဉ် မထုတ်ပေးနိုင်ခဲ့ပါဘူး။ ထပ်စမ်းကြည့်ပါ။");
  }

  // ---- Step 2: AI background image (titles still returned on failure) ----
  let image = null;
  let imageError = null;
  let imageModel = null;
  try {
    const result = await generateThumbnailImage({
      frame,
      aspect,
      style,
      deadline: startedAt + 52000,
    });
    if (result.image.data.length > MAX_IMAGE_B64_CHARS) {
      imageError = IMAGE_ERROR_TOO_BIG;
    } else {
      image = result.image;
      imageModel = result.modelUsed;
    }
  } catch (err) {
    if (err.code === "MISSING_KEY") return sendError(res, 500, MISSING_KEY_MESSAGE);
    imageError = err.status === 429 || err.status === 403
      ? IMAGE_ERROR_QUOTA
      : IMAGE_ERROR_GENERIC;
  }

  return sendJson(res, 200, {
    ok: true,
    titles,
    image,
    imageError,
    titleModel,
    imageModel,
  });
}
