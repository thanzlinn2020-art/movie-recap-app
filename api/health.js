import { sendJson, sendError, getGeminiKeys } from "./_lib.js";

export default function handler(req, res) {
  if (req.method !== "GET") {
    return sendError(res, 405, "ဒီနည်းလမ်းကို သုံးလို့မရပါဘူး။");
  }
  return sendJson(res, 200, {
    ok: true,
    service: "Movie Recap Studio",
    // Presence/count only — never the values.
    geminiKeyConfigured: getGeminiKeys().length > 0,
    geminiKeyCount: getGeminiKeys().length,
    message: "ဆာဗာ အလုပ်လုပ်နေပါတယ်။",
  });
}
