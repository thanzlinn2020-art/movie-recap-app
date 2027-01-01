import {
  sendJson, sendError, getGeminiKeys, getGroqKeys, getAssemblyKeys,
} from "./_lib.js";

export default function handler(req, res) {
  if (req.method !== "GET") {
    return sendError(res, 405, "ဒီနည်းလမ်းကို သုံးလို့မရပါဘူး။");
  }
  const geminiKeyCount = getGeminiKeys().length;
  return sendJson(res, 200, {
    ok: true,
    service: "Movie Recap Studio",
    // Presence/count only — never the values.
    geminiKeyConfigured: geminiKeyCount > 0,
    geminiKeyCount,
    groqKeyCount: getGroqKeys().length,
    assemblyKeyCount: getAssemblyKeys().length,
    message: "ဆာဗာ အလုပ်လုပ်နေပါတယ်။",
  });
}
