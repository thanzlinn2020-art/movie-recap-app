import { sendJson, sendError } from "./_lib.js";

export default function handler(req, res) {
  if (req.method !== "GET") {
    return sendError(res, 405, "ဒီနည်းလမ်းကို သုံးလို့မရပါဘူး။");
  }
  return sendJson(res, 200, {
    ok: true,
    service: "Movie Recap Studio",
    // Presence only — never the value.
    geminiKeyConfigured: Boolean(process.env.GEMINI_API_KEY),
    message: "ဆာဗာ အလုပ်လုပ်နေပါတယ်။",
  });
}
