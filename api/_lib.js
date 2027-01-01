// Shared server helpers. The Gemini key lives only in server env vars.
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";

export function sendJson(res, status, payload) {
  res.statusCode = status;
  if (typeof res.setHeader === "function") {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
  }
  const body = JSON.stringify(payload);
  if (typeof res.end === "function") res.end(body);
  return res;
}

export function sendError(res, status, message) {
  return sendJson(res, status, { error: message });
}

export async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string" && req.body) {
    try { return JSON.parse(req.body); } catch { return null; }
  }
  // Raw stream fallback (plain Node server / local tests).
  if (typeof req.on === "function") {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 4_200_000) return null;
      chunks.push(chunk);
    }
    if (!chunks.length) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { return null; }
  }
  return {};
}

export function base64DecodedSize(b64) {
  if (typeof b64 !== "string" || !b64) return 0;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

export function isValidBase64(b64) {
  return typeof b64 === "string" && b64.length > 0 && b64.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(b64);
}

export async function callGemini(payload) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    const err = new Error("missing-key");
    err.code = "MISSING_KEY";
    throw err;
  }
  const response = await fetch(GEMINI_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    // Log only the status server-side; never log the key or user content.
    console.error("Gemini request failed with status", response.status);
    const err = new Error("upstream");
    err.code = "UPSTREAM";
    err.status = response.status;
    throw err;
  }
  return response.json();
}

export function extractText(data) {
  const parts = [];
  for (const step of data?.steps || []) {
    for (const item of step?.content || []) {
      if (item?.type === "text" && typeof item.text === "string") parts.push(item.text);
    }
  }
  return parts.join("\n").trim();
}

export function extractAudioBase64(data) {
  for (const step of data?.steps || []) {
    for (const item of step?.content || []) {
      if (item?.type === "audio" && typeof item.data === "string") return item.data;
    }
  }
  return null;
}

export const MISSING_KEY_MESSAGE =
  "ဆာဗာမှာ GEMINI_API_KEY မထည့်ရသေးပါဘူး။ Vercel ရဲ့ Environment Variables မှာ ထည့်ပြီး ပြန် Deploy လုပ်ပေးပါ။";
export const UPSTREAM_MESSAGE =
  "AI ဝန်ဆောင်မှုက အခုအချိန်မှာ မရနိုင်သေးပါဘူး။ ခဏနေမှ ထပ်စမ်းကြည့်ပါ။ quota ကုန်နေတာလည်း ဖြစ်နိုင်ပါတယ်။";
