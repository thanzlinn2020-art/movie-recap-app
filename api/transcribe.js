import {
  sendJson, sendError, readJsonBody, base64DecodedSize, isValidBase64,
  getGroqKeys, getAssemblyKeys,
} from "./_lib.js";

// Fast speech-to-text for the selected segment's audio.
// Groq (Whisper) first when configured, then AssemblyAI. When neither is
// configured we return 501 NO_TRANSCRIBER so the client silently falls back
// to sending the audio to Gemini with the frames (the original path).
// Keys stay server-side; we never log keys or transcript content.
const MAX_AUDIO_DECODED = 3 * 1024 * 1024;
const ASSEMBLY_POLL_TIMEOUT_MS = 50_000;

function cleanWords(words, { ms = false } = {}) {
  if (!Array.isArray(words)) return [];
  return words
    .map((w) => ({
      text: String(w?.word ?? w?.text ?? "").trim(),
      start: (Number(w?.start) || 0) / (ms ? 1000 : 1),
      end: (Number(w?.end) || 0) / (ms ? 1000 : 1),
    }))
    .filter((w) => w.text && w.end >= w.start)
    .slice(0, 20000);
}

async function transcribeGroq(keys, wavBuffer, { timestamps = false, language = "" } = {}) {
  let lastStatus = 0;
  for (let i = 0; i < keys.length; i++) {
    const form = new FormData();
    form.append("file", new Blob([wavBuffer], { type: "audio/wav" }), "segment.wav");
    form.append("model", process.env.GROQ_WHISPER_MODEL || "whisper-large-v3-turbo");
    // verbose_json + word granularity gives per-word timestamps for
    // subtitle alignment; plain json is enough for script generation.
    form.append("response_format", timestamps ? "verbose_json" : "json");
    if (timestamps) {
      form.append("timestamp_granularities[]", "word");
      form.append("timestamp_granularities[]", "segment");
    }
    if (language) form.append("language", language);
    form.append("temperature", "0");
    let response;
    try {
      response = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${keys[i]}` },
        body: form,
      });
    } catch {
      console.error("Groq transcribe network error on key index", i);
      lastStatus = 0;
      continue;
    }
    if (response.ok) {
      const data = await response.json().catch(() => null);
      const text = typeof data?.text === "string" ? data.text.trim() : "";
      if (text) return { transcript: text, words: cleanWords(data?.words) };
      lastStatus = response.status;
      break; // empty transcript: another key won't change it
    }
    console.error("Groq transcribe failed with status", response.status, "on key index", i);
    lastStatus = response.status;
    if (!(response.status === 429 || response.status >= 500)) break;
  }
  const err = new Error("groq-failed");
  err.status = lastStatus;
  throw err;
}

async function assemblyAttempt(key, wavBuffer, { language = "" } = {}) {
  const headers = { authorization: key };
  const upload = await fetch("https://api.assemblyai.com/v2/upload", {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/octet-stream" },
    body: wavBuffer,
  });
  if (!upload.ok) {
    const err = new Error("assembly-upload");
    err.status = upload.status;
    throw err;
  }
  const { upload_url: uploadUrl } = await upload.json();
  if (!uploadUrl) throw new Error("assembly-no-upload-url");

  // Current flagship first, Universal-2 fallback for wider language coverage.
  // If the account/model rejects the list (400), retry with Universal-2 only.
  let jobId = null;
  let lastStatus = 0;
  // Narration alignment knows the language (Burmese); script transcription
  // of the original clip keeps auto-detection. If a model rejects the
  // language code (400), the last variant retries with detection.
  const variants = language
    ? [
        { models: ["assemblyai-stt-3-7", "universal-2"], lang: { language_code: language } },
        { models: ["universal-2"], lang: { language_code: language } },
        { models: ["universal-2"], lang: { language_detection: true } },
      ]
    : [
        { models: ["assemblyai-stt-3-7", "universal-2"], lang: { language_detection: true } },
        { models: ["universal-2"], lang: { language_detection: true } },
      ];
  for (const { models, lang } of variants) {
    const submit = await fetch("https://api.assemblyai.com/v2/transcript", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        audio_url: uploadUrl,
        speech_models: models,
        ...lang,
      }),
    });
    if (submit.ok) {
      const job = await submit.json().catch(() => null);
      jobId = job?.id || null;
      break;
    }
    lastStatus = submit.status;
    if (submit.status !== 400) break;
  }
  if (!jobId) {
    const err = new Error("assembly-submit");
    err.status = lastStatus;
    throw err;
  }

  const deadline = Date.now() + ASSEMBLY_POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const poll = await fetch(`https://api.assemblyai.com/v2/transcript/${jobId}`, {
      headers,
    });
    if (!poll.ok) {
      const err = new Error("assembly-poll");
      err.status = poll.status;
      throw err;
    }
    const job = await poll.json().catch(() => null);
    if (job?.status === "completed") {
      const text = typeof job.text === "string" ? job.text.trim() : "";
      // AssemblyAI word times are milliseconds.
      if (text) return { transcript: text, words: cleanWords(job.words, { ms: true }) };
      throw new Error("assembly-empty");
    }
    if (job?.status === "error") throw new Error("assembly-job-error");
  }
  throw new Error("assembly-timeout");
}

async function transcribeAssembly(keys, wavBuffer, options = {}) {
  let lastStatus = 0;
  for (let i = 0; i < keys.length; i++) {
    try {
      return await assemblyAttempt(keys[i], wavBuffer, options);
    } catch (err) {
      console.error("AssemblyAI transcribe failed on key index", i, "status", err.status || 0);
      lastStatus = err.status || 0;
      const retryable = [401, 403, 429].includes(lastStatus) || lastStatus >= 500 || !lastStatus;
      if (!retryable) break;
    }
  }
  const err = new Error("assembly-failed");
  err.status = lastStatus;
  throw err;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return sendError(res, 405, "ဒီနည်းလမ်းကို သုံးလို့မရပါဘူး။");
  }
  const body = await readJsonBody(req);
  if (!body) return sendError(res, 400, "ပို့လိုက်တဲ့ အချက်အလက် ပုံစံမမှန်ပါဘူး။ ထပ်စမ်းကြည့်ပါ။");
  if (body.consent !== true) {
    return sendError(res, 400, "အသံကို စာသားပြောင်းခင် ခွင့်ပြုချက်ကို အရင် အမှန်ခြစ်ပေးပါ။");
  }
  const audio = body.audio;
  if (!audio || audio.mimeType !== "audio/wav" || !isValidBase64(audio.data)) {
    return sendError(res, 400, "အသံဖိုင်ပုံစံ မမှန်ပါဘူး။ ထပ်စမ်းကြည့်ပါ။");
  }
  if (base64DecodedSize(audio.data) > MAX_AUDIO_DECODED) {
    return sendError(res, 413, "အသံဖိုင် ကြီးလွန်းပါတယ်။ ပိုတိုတဲ့ အပိုင်းနဲ့ ထပ်စမ်းကြည့်ပါ။");
  }

  const groqKeys = getGroqKeys();
  const assemblyKeys = getAssemblyKeys();
  if (!groqKeys.length && !assemblyKeys.length) {
    return sendJson(res, 501, {
      error: "Groq / AssemblyAI key မထည့်ရသေးလို့ Gemini နဲ့ပဲ ဆက်လုပ်ပါမယ်။",
      code: "NO_TRANSCRIBER",
    });
  }

  const timestamps = body.timestamps === true;
  const language = typeof body.language === "string" && /^[a-z]{2,3}$/.test(body.language)
    ? body.language
    : "";
  const wavBuffer = Buffer.from(audio.data, "base64");
  if (groqKeys.length) {
    try {
      const { transcript, words } = await transcribeGroq(groqKeys, wavBuffer, { timestamps, language });
      // When alignment was requested but Groq returned no word times,
      // still try AssemblyAI below if it is configured.
      if (!timestamps || words.length || !assemblyKeys.length) {
        return sendJson(res, 200, { transcript, provider: "groq", ...(timestamps ? { words } : {}) });
      }
    } catch {
      if (!assemblyKeys.length) {
        return sendJson(res, 502, {
          error: "Groq နဲ့ အသံကို စာသားပြောင်းလို့ မရခဲ့ပါဘူး။",
          code: "TRANSCRIBE_FAILED",
        });
      }
      // Fall through to AssemblyAI.
    }
  }
  try {
    const { transcript, words } = await transcribeAssembly(assemblyKeys, wavBuffer, { language });
    return sendJson(res, 200, { transcript, provider: "assemblyai", ...(timestamps ? { words } : {}) });
  } catch {
    return sendJson(res, 502, {
      error: "အသံကို စာသားပြောင်းလို့ မရခဲ့ပါဘူး။",
      code: "TRANSCRIBE_FAILED",
    });
  }
}
