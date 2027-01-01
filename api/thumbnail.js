import {
  sendJson, sendError, readJsonBody, isValidBase64,
  callGemini, extractText, getGeminiKeys,
} from "./_lib.js";

// AI thumbnail: Gemini writes 5 Burmese title ideas + an English scene
// description, and draws a dramatic background image (NO text in the image).
// Gemini's free tier often has no image quota (429 on every key), so when
// Gemini image generation fails we fall back to the free Pollinations image
// service using ONLY the English scene description — the user's frame and
// script are never sent there. The client draws the chosen Burmese title
// onto the image itself, so spelling is always exact.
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

function cleanImagePrompt(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/g, " ").trim().slice(0, 600);
}

/**
 * Parse the titles reply: preferred JSON object
 * {titles:[...], imagePrompt:"English scene description"}, with fallback
 * to the old bare JSON array / line formats (imagePrompt then empty).
 */
export function parseThumbnailReply(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return { titles: [], imagePrompt: "" };
  const unfenced = raw.replace(/```(?:json)?/gi, "").trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(unfenced.slice(start, end + 1));
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.titles)) {
        return {
          titles: parseThumbnailTitles(JSON.stringify(parsed.titles)),
          imagePrompt: cleanImagePrompt(parsed.imagePrompt),
        };
      }
    } catch { /* fall through to array/line parsing */ }
  }
  return { titles: parseThumbnailTitles(raw), imagePrompt: "" };
}

/** Fallback titles from the script itself when the AI titles call fails. */
export function fallbackTitlesFromScript(script) {
  const sentences = String(script ?? "")
    .split(/[။.!?\n]+/)
    .map((s) => cleanTitle(s))
    .filter((s) => [...s].length >= 8);
  const seen = new Set();
  const titles = [];
  for (const s of sentences) {
    if (seen.has(s)) continue;
    seen.add(s);
    titles.push(s);
    if (titles.length >= 5) break;
  }
  return titles.length ? titles : ["စိတ်ဝင်စားစရာ ဇာတ်လမ်း"];
}

const POLLINATIONS_DIMS = {
  "16:9": [1280, 720],
  "9:16": [720, 1280],
  "3:4": [1080, 1440],
};
const MAX_POLLINATIONS_BYTES = 3_500_000;

export function buildPollinationsPrompt(imagePrompt, style) {
  const scene = cleanImagePrompt(imagePrompt) ||
    `a dramatic movie scene, ${THUMBNAIL_STYLES[style] || THUMBNAIL_STYLES.excite}`;
  return scene +
    ", dramatic cinematic movie thumbnail, vibrant, high contrast, expressive faces," +
    " clean darker space at bottom for title, absolutely no text, no letters, no watermark";
}

/**
 * Free Pollinations image fallback. Only the English scene description is
 * sent — never the user's frame or script. Random seed per call so
 * regenerate produces a different image.
 */
export async function generatePollinationsImage({ imagePrompt, aspect, style, deadline, seed }) {
  const [width, height] = POLLINATIONS_DIMS[aspect] || POLLINATIONS_DIMS["16:9"];
  const prompt = buildPollinationsPrompt(imagePrompt, style);
  const useSeed = Number.isInteger(seed) ? seed : Math.floor(Math.random() * 1_000_000_000);
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}` +
    `?width=${width}&height=${height}&seed=${useSeed}&nologo=true`;
  const remaining = deadline - Date.now();
  if (remaining < 3000) {
    const err = new Error("pollinations-timeout");
    err.code = "POLLINATIONS_UPSTREAM";
    err.status = 0;
    throw err;
  }
  let response;
  try {
    response = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(Math.min(45000, remaining)),
    });
  } catch (fetchErr) {
    console.error(
      "Pollinations image request",
      fetchErr?.name === "TimeoutError" ? "timed out" : "network error",
    );
    const err = new Error("pollinations-upstream");
    err.code = "POLLINATIONS_UPSTREAM";
    err.status = 0;
    throw err;
  }
  const contentType = response.headers?.get?.("content-type") || "";
  if (!response.ok || !contentType.startsWith("image/")) {
    console.error("Pollinations image request failed with status", response.status);
    const err = new Error("pollinations-upstream");
    err.code = "POLLINATIONS_UPSTREAM";
    err.status = response.status;
    throw err;
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length || bytes.length > MAX_POLLINATIONS_BYTES) {
    console.error("Pollinations image size not usable:", bytes.length);
    const err = new Error("pollinations-too-big");
    err.code = "POLLINATIONS_UPSTREAM";
    err.status = 502;
    throw err;
  }
  return {
    image: { mimeType: contentType.split(";")[0].trim(), data: bytes.toString("base64") },
    provider: "pollinations",
  };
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

// When every key returns 429/403 for an image model, that model's image
// quota is exhausted (common on Gemini's free tier). Remember that briefly
// in this warm serverless instance so following thumbnail requests skip the
// doomed Gemini image calls and go straight to the Pollinations fallback,
// instead of spending time (and log noise) re-proving the quota is gone.
// Override with GEMINI_IMAGE_QUOTA_COOLDOWN_MS (0 disables the cooldown).
const imageQuotaCooldownUntil = new Map();
const DEFAULT_IMAGE_QUOTA_COOLDOWN_MS = 15 * 60 * 1000;

export function resetThumbnailImageQuotaCooldown() {
  imageQuotaCooldownUntil.clear();
}

function imageQuotaCooldownMs() {
  const raw = Number(process.env.GEMINI_IMAGE_QUOTA_COOLDOWN_MS);
  if (!Number.isFinite(raw) || raw < 0) return DEFAULT_IMAGE_QUOTA_COOLDOWN_MS;
  return Math.min(raw, 60 * 60 * 1000);
}

/**
 * Gemini image generation with key rotation (429/403 → next key) and model
 * fallback (5xx/404/timeout/network → next model). Returns {image, modelUsed}
 * or throws an error with .status set to the last upstream status (0 = network).
 */
export async function generateThumbnailImage({
  frame, aspect, style, deadline, perAttemptMs = 40000, nowMs = Date.now(),
}) {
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

  const availableModels = models.filter(
    (model) => (imageQuotaCooldownUntil.get(model) || 0) <= nowMs,
  );
  if (!availableModels.length) {
    const err = new Error("image-quota-cooldown");
    err.code = "IMAGE_QUOTA_COOLDOWN";
    err.status = 429;
    throw err;
  }

  const start = imageCallCounter++ % keys.length;
  let lastStatus = 0;
  outer:
  for (const model of availableModels) {
    let quotaFailures = 0;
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
            signal: AbortSignal.timeout(Math.min(perAttemptMs, remaining)),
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
        if (image) {
          imageQuotaCooldownUntil.delete(model);
          return { image, modelUsed: model, provider: "gemini" };
        }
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
      if (response.status === 429 || response.status === 403) {
        quotaFailures++;
        continue; // next key
      }
      if (response.status >= 500 || response.status === 404) break; // next model
      break outer; // other 4xx: retrying won't fix it
    }
    if (quotaFailures === keys.length) {
      const cooldownMs = imageQuotaCooldownMs();
      if (cooldownMs > 0) imageQuotaCooldownUntil.set(model, nowMs + cooldownMs);
    }
  }
  const err = new Error("image-upstream");
  err.code = "IMAGE_UPSTREAM";
  err.status = lastStatus;
  throw err;
}

const IMAGE_ERROR_QUOTA =
  "AI ပုံ ထုတ်လို့မရသေးပါဘူး — Gemini ပုံထုတ် quota ကုန်နေပြီး အခမဲ့ ပုံထုတ်ဝန်ဆောင်မှုကလည်း " +
  "အခု မရသေးပါဘူး။ ခေါင်းစဉ်တွေကိုတော့ သုံးနိုင်ပါတယ် — " +
  "လက်ရှိပုံနဲ့ Thumbnail ထုတ်တဲ့ ခလုတ်ကို သုံးကြည့်ပါ၊ ဒါမှမဟုတ် ခဏနေမှ ထပ်စမ်းပါ။";
const IMAGE_ERROR_GENERIC =
  "AI ပုံ ထုတ်လို့မရခဲ့ပါဘူး (အခမဲ့ ပုံထုတ်ဝန်ဆောင်မှုပါ မရခဲ့ပါဘူး)။ ခေါင်းစဉ်တွေကိုတော့ သုံးနိုင်ပါတယ် — " +
  "လက်ရှိပုံနဲ့ Thumbnail ထုတ်တဲ့ ခလုတ်ကို သုံးကြည့်ပါ၊ ဒါမှမဟုတ် ထပ်စမ်းကြည့်ပါ။";
const TITLES_FALLBACK_NOTE =
  "AI ခေါင်းစဉ် ထုတ်လို့မရလို့ စာသားထဲက စာကြောင်းတွေကိုပဲ ခေါင်းစဉ်အဖြစ် သုံးထားပါတယ် — " +
  "ကိုယ်တိုင် ပြင်ရေးနိုင်ပါတယ်။";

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
  const startedAt = Date.now();
  const overallDeadline = startedAt + 52000;
  const mood = THUMBNAIL_STYLES[style];
  const hasGeminiKeys = getGeminiKeys().length > 0;

  // ---- Step 1: 5 catchy Burmese titles + English scene description ----
  // Titles are simple, so try the cheaper/faster Flash-Lite models first
  // (less quota pressure); budget ~25 s so the image step keeps its share.
  let titles = [];
  let imagePrompt = "";
  let titleModel = null;
  let titlesNote = null;
  if (hasGeminiKeys) {
    const titlePrompt = [
      "You write YouTube/TikTok thumbnail titles for Burmese movie-recap videos.",
      `Mood: ${mood}.`,
      "From the story script excerpt below" + (frame ? " and the attached still frame," : ","),
      "write exactly 5 short, catchy Burmese (Myanmar Unicode) thumbnail titles,",
      "and one English scene description for generating the thumbnail background image.",
      "Title rules: each at most 55 characters; honest and not misleading — never promise something the story does not contain;",
      "no quotation marks, no numbering, no hashtags, no emojis; make each title different in angle.",
      "imagePrompt rules: English only, one or two sentences describing the main subject, setting, action and mood",
      "of a dramatic cinematic thumbnail scene based on the story; no text or letters in the scene.",
      'Output ONLY a JSON object: {"titles":["...","...","...","...","..."],"imagePrompt":"..."}',
      "No markdown, no explanation.",
      script ? `Script excerpt:\n---\n${script}\n---` : "(No script — base the titles and scene on the frame only.)",
    ].join("\n");
    const titleContent = [{ type: "text", text: titlePrompt }];
    if (frame) titleContent.push({ type: "image", data: frame.data, mime_type: frame.mimeType });
    const primaryModel = process.env.GEMINI_MODEL || "gemini-3.6-flash";
    const envFallbacks = process.env.GEMINI_FALLBACK_MODELS
      ? process.env.GEMINI_FALLBACK_MODELS.split(",").map((m) => m.trim()).filter(Boolean)
      : ["gemini-3.8-flash"];
    const titleModels = [...new Set([
      "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", primaryModel, ...envFallbacks,
    ])];
    try {
      const data = await callGemini(
        {
          model: titleModels[0],
          store: false,
          input: [{ type: "user_input", content: titleContent }],
        },
        { models: titleModels, deadlineMs: 25000, perAttemptMs: 12000 },
      );
      titleModel = data.__modelUsed || titleModels[0];
      ({ titles, imagePrompt } = parseThumbnailReply(extractText(data)));
    } catch (err) {
      // Quota/timeout on titles must not block the image — fall back below.
      console.error("Thumbnail titles failed, status", err.status ?? 0);
    }
  }
  const titlesFromAi = titles.length > 0;
  if (!titlesFromAi) {
    titles = fallbackTitlesFromScript(script);
    titlesNote = TITLES_FALLBACK_NOTE;
  }

  // ---- Step 2: background image — Gemini first (429s fail fast, and a
  // quota-exhausted model is skipped during its cooldown), then the free
  // Pollinations service with only the English scene description.
  let image = null;
  let imageError = null;
  let imageModel = null;
  let imageProvider = null;
  let geminiStatus = null;
  if (hasGeminiKeys) {
    try {
      const result = await generateThumbnailImage({
        frame,
        aspect,
        style,
        // Quick attempts only; keep time in reserve for the fallback.
        deadline: Math.min(overallDeadline - 12000, Date.now() + 18000),
        perAttemptMs: 12000,
      });
      if (result.image.data.length <= MAX_IMAGE_B64_CHARS) {
        image = result.image;
        imageModel = result.modelUsed;
        imageProvider = "gemini";
      } else {
        geminiStatus = 502;
      }
    } catch (err) {
      geminiStatus = err.status ?? 0;
    }
  }
  if (!image) {
    try {
      const result = await generatePollinationsImage({
        imagePrompt, aspect, style, deadline: overallDeadline,
      });
      image = result.image;
      imageProvider = "pollinations";
      imageModel = "pollinations";
    } catch {
      imageError = geminiStatus === 429 || geminiStatus === 403
        ? IMAGE_ERROR_QUOTA
        : IMAGE_ERROR_GENERIC;
    }
  }

  if (!image && !titlesFromAi) {
    return sendError(
      res, 502,
      "AI က ခေါင်းစဉ်ရော ပုံပါ မထုတ်ပေးနိုင်ခဲ့ပါဘူး။ ခဏနေမှ ထပ်စမ်းကြည့်ပါ။ " +
      "quota ကုန်နေတာလည်း ဖြစ်နိုင်ပါတယ်။ လက်ရှိပုံနဲ့ Thumbnail ထုတ်တာကတော့ ဆက်သုံးနိုင်ပါတယ်။",
    );
  }

  return sendJson(res, 200, {
    ok: true,
    titles,
    titlesNote,
    image,
    imageError,
    imageProvider,
    titleModel,
    imageModel,
  });
}
