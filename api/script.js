import {
  sendJson, sendError, readJsonBody, base64DecodedSize, isValidBase64,
  callGemini, extractText, getGeminiKeys, MISSING_KEY_MESSAGE, UPSTREAM_MESSAGE,
} from "./_lib.js";

const MAX_FRAMES = 16; // 2–3 minute parts send up to 16 still frames
const MAX_TOTAL_DECODED = 3 * 1024 * 1024; // stay safely under Vercel's 4.5 MB cap
const FRAME_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);
const AUDIO_MIME = new Set(["audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp4", "audio/ogg"]);

const MAX_TRANSCRIPT_CHARS = 40000;

const SUMMARY_STYLE = [
  "CRITICAL — write real narration, not captions: EVERY line must be one COMPLETE Burmese sentence with a subject and a finished verb (ending like တယ်, ပါတယ်, လိုက်တယ်, သွားတယ် or ခဲ့တယ်), telling what happens next in the story.",
  "NEVER output sentence fragments or picture labels. Bad: 'မျက်နှာပေါ် ဖယောင်းသုတ်နေစဉ်' or 'ဆောင်းရာသီဝတ်စုံဝတ်ထားသူ'. Good: 'အမေက သမီးလေးရဲ့ မျက်နှာမှာ ဖယောင်းတွေ သုတ်ပေးလိုက်တယ်'.",
  "Connect the lines into one flowing story with words like ပြီးတော့, အဲဒီအခါ, ဒါပေမယ့်, နောက်ဆုံးမှာ. Make the first line a hook that makes viewers keep watching, and end the segment on a moment that makes them want the next part.",
  "Use NO punctuation marks at all in the lines: no ။, no commas, no ? and no !. The lines become subtitles, so punctuation only gets in the way.",
];

const TTS_STYLE = [
  "PRONUNCIATION SPELLING: write words the way they are pronounced so AI voice reads them easily, e.g. ကျွန်တော် as ကျနော်, သူတို့ as သူဒို့, မိတ်ဆွေတို့ as မိတ်ဆွေဒို့. Meaning must never change.",
  "PAUSE MARKS: use , for a short pause, ; for a medium pause, and ! at sentence ends / long pauses. Never use ၊ or ။.",
  "Keep each line timestamp [m:ss] exactly as required; timestamps are timing only and are never spoken.",
];
const PROMPTS = {
  translate: [
    "You are a professional subtitle translator.",
    "The input contains still frames from a short video clip and, when available, its audio track.",
    "Translate ONLY the spoken dialogue you can actually hear in the audio into natural, fluent Burmese (Myanmar Unicode).",
    "Do NOT summarize. Do NOT add narration, explanations, speaker labels, or any plot detail that is not spoken.",
    "COMPLETENESS IS THE TOP RULE: translate EVERY spoken sentence completely, from the first word to the last, in the exact original order. Never skip, shorten, merge away or summarize any line, even short replies like yes, no, wait, or a name being called.",
    "Keep every name, number, place, question, command, joke, insult, emotion and repeated word with the same meaning and tone as the original speaker. If the original is angry, sad, joking or shouting, the Burmese must sound the same.",
    "Before answering, silently check: does my output contain every dialogue line I heard, in order, with nothing missing and nothing added? If a line is long, split it into two timestamped lines instead of shortening it.",
    "If a short part is genuinely inaudible, write [မကြားရပါ] sparingly in its place.",
    "If there is no audible speech at all, output exactly: [စကားပြောသံ မပါပါ]",
    "Output ONLY the Burmese translation in Myanmar Unicode script. Prefix EVERY line with the time that dialogue starts, like [0:00] or [1:23], using the frame timestamps and dialogue order. One short line per timestamp, a new timestamp every few seconds. Never output Georgian, Russian, English or any other language or script. No markdown, no headings, no quotation marks around the whole text.",
  ].join("\n"),
  summary: [
    "You are a Burmese movie-recap narrator writing a short voiceover script.",
    "The input contains still frames from a short video clip and, when available, its audio track.",
    "Write a short, engaging Burmese narration (Myanmar Unicode) based ONLY on what can be seen in the frames or heard in the audio.",
    "The frames are in chronological order and each is labelled with its time from the segment start. Narrate strictly in that order: each line must describe the people and action on screen at that point in the clip, covering the beginning, middle and end evenly.",
    "Never mention an event, place or character before they appear, and never move something that happens later to an earlier line. The narration is played over the video in sequence, so a line that describes a later scene while an earlier scene is showing is wrong.",
    "Refer to each character consistently by their visible appearance (for example clothing or hair) so the viewer can tell who is who. Do NOT invent character names, relationships, places, motives, or events that are not observable. If something is unclear, describe only what is visible.",
    ...SUMMARY_STYLE,
    "Length is critical for sync: the narration is spoken at 1.3x speed over the video. Each line must be at most 45 Burmese characters so it finishes before the next timestamp, and the whole script must be short enough to finish within the segment. Prefer fewer, shorter lines over covering every detail.",
    "Output ONLY the Burmese narration in Myanmar Unicode script. Prefix EVERY line with the time that line should start playing, like [0:00] or [1:23], matched to the frame timestamps so the line describes the scene on screen at that moment. One short line per timestamp, a new timestamp every 4 to 8 seconds, covering the whole segment. Never output Georgian, Russian, English or any other language or script. No markdown, no headings, no explanations.",
  ].join("\n"),
};


const TRANSCRIPT_PROMPTS = {
  translate: [
    "You are a professional subtitle translator.",
    "Below is a speech-to-text transcript of the dialogue in a short video clip, plus still frames from the clip.",
    "Translate the transcript faithfully into natural, fluent Burmese (Myanmar Unicode).",
    "Do NOT summarize. Do NOT add narration, explanations, speaker labels, or any plot detail that is not in the transcript.",
    "COMPLETENESS IS THE TOP RULE: translate EVERY sentence in the transcript completely, first to last, exact order. Never skip, shorten, merge away or summarize any line, even short replies.",
    "Keep every name, number, place, question, command, joke, insult, emotion and repeated word with the same meaning and tone.",
    "Before answering, silently count the transcript sentences and make sure your output covers all of them. Split long lines into two timestamped lines instead of shortening.",
    "Fix obvious speech-recognition errors only when the intended word is clear from context.",
    "Output ONLY the Burmese translation in Myanmar Unicode script. Prefix EVERY line with the time that dialogue starts, like [0:00] or [1:23], using the frame timestamps and dialogue order. One short line per timestamp, a new timestamp every few seconds. Never output Georgian, Russian, English or any other language or script. No markdown, no headings, no quotation marks around the whole text.",
  ].join("\n"),
  summary: [
    "You are a Burmese movie-recap narrator writing a short voiceover script.",
    "Below is a speech-to-text transcript of a short video clip, plus still frames from the clip.",
    "Write a short, engaging Burmese narration (Myanmar Unicode) based ONLY on the transcript and what can be seen in the frames.",
    "The frames are in chronological order and each is labelled with its time from the segment start, and the transcript follows the dialogue order. Narrate strictly in that order: each line must describe the people and action on screen at that point in the clip, covering the beginning, middle and end evenly.",
    "Never mention an event, place or character before they appear, and never move dialogue or an event that happens later to an earlier line. The narration is played over the video in sequence, so a line that describes a later scene while an earlier scene is showing is wrong.",
    "Refer to each character consistently by their visible appearance (for example clothing or hair) so the viewer can tell who is who. Do NOT invent character names, relationships, places, motives, or events that are not in the transcript or frames.",
    ...SUMMARY_STYLE,
    "Length is critical for sync: the narration is spoken at 1.3x speed over the video. Each line must be at most 45 Burmese characters so it finishes before the next timestamp, and the whole script must be short enough to finish within the segment. Prefer fewer, shorter lines over covering every detail.",
    "Output ONLY the Burmese narration in Myanmar Unicode script. Prefix EVERY line with the time that line should start playing, like [0:00] or [1:23], matched to the frame timestamps so the line describes the scene on screen at that moment. One short line per timestamp, a new timestamp every 4 to 8 seconds, covering the whole segment. Never output Georgian, Russian, English or any other language or script. No markdown, no headings, no explanations.",
  ].join("\n"),
};

/**
 * The narration/translation must be Burmese. Occasionally a fallback model
 * answers in a completely different language/script (seen in production:
 * Georgian), which is useless as a script — detect it so we can retry
 * instead of handing the user garbage.
 */
export function isMostlyMyanmar(text) {
  const str = String(text || "");
  const myanmar = (str.match(/[\u1000-\u109F]/g) || []).length;
  const letters = (str.match(/\p{L}/gu) || []).length;
  return myanmar >= 10 && letters > 0 && myanmar / letters >= 0.5;
}

/** Foreign letters mixed into Burmese (e.g. Hebrew/Arabic/Latin fragments). */
export function hasForeignLetters(text) {
  const str = String(text || "").replace(/\[\d{1,3}:[0-5]\d(?:\.\d)?\]/g, "");
  const foreign = (str.match(/[^\u1000-\u109F\s\d]/g) || []).filter((c) => /\p{L}/u.test(c));
  return foreign.length > 0;
}

/** Strip punctuation and any non-Myanmar letters, keeping [m:ss] timestamps. */
export function cleanBurmeseScript(text) {
  return String(text || "")
    .split(/\n+/)
    .map((line) => {
      const m = line.trim().match(/^(\[\d{1,3}:[0-5]\d(?:\.\d)?\])\s*(.*)$/);
      const stamp = m ? `${m[1]} ` : "";
      const body = (m ? m[2] : line)
        .replace(/[။?၊"]/g, "")
        .replace(/[^\u1000-\u109F\s\d,;!]/g, "")
        .replace(/\s+/g, " ")
        .trim();
      return body ? stamp + body : "";
    })
    .filter(Boolean)
    .join("\n");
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
  const mode = body.mode;
  if (mode !== "translate" && mode !== "summary") {
    return sendError(res, 400, "စာသားထုတ်မယ့် ပုံစံကို ရွေးပေးပါ။");
  }
  const frames = Array.isArray(body.frames) ? body.frames : [];
  if (frames.length > MAX_FRAMES) {
    return sendError(res, 400, "ပုံက အများဆုံး ၁၆ ပုံပဲ ပို့လို့ရပါတယ်။");
  }
  let totalDecoded = 0;
  for (const frame of frames) {
    if (!frame || !FRAME_MIME.has(frame.mimeType) || !isValidBase64(frame.data)) {
      return sendError(res, 400, "ပုံဖိုင်ပုံစံ မမှန်ပါဘူး။ ထပ်စမ်းကြည့်ပါ။");
    }
    totalDecoded += base64DecodedSize(frame.data);
  }
  let transcript = null;
  if (body.transcript != null) {
    if (typeof body.transcript !== "string" || body.transcript.length > MAX_TRANSCRIPT_CHARS) {
      return sendError(res, 400, "စာသားပြောင်းထားတဲ့ အကြောင်းအရာ ပုံစံမမှန်ပါဘူး။ ထပ်စမ်းကြည့်ပါ။");
    }
    transcript = body.transcript.trim() || null;
  }
  let audio = null;
  if (body.audio != null) {
    if (!AUDIO_MIME.has(body.audio.mimeType) || !isValidBase64(body.audio.data)) {
      return sendError(res, 400, "အသံဖိုင်ပုံစံ မမှန်ပါဘူး။ ထပ်စမ်းကြည့်ပါ။");
    }
    audio = body.audio;
    totalDecoded += base64DecodedSize(audio.data);
  }
  if (!frames.length && !audio && !transcript) {
    return sendError(res, 400, "AI ဆီ ပို့ဖို့ ပုံ ဒါမှမဟုတ် အသံ တစ်ခုခု လိုပါတယ်။");
  }
  if (totalDecoded > MAX_TOTAL_DECODED) {
    return sendError(res, 413, "ပို့မယ့် အချက်အလက် ကြီးလွန်းပါတယ်။ ပိုတိုတဲ့ ဗီဒီယိုနဲ့ ထပ်စမ်းကြည့်ပါ။");
  }
  if (!getGeminiKeys().length) {
    return sendError(res, 500, MISSING_KEY_MESSAGE);
  }

  const prompt = (transcript ? TRANSCRIPT_PROMPTS[mode] : PROMPTS[mode]) + "\n" + TTS_STYLE.join("\n");
  const content = [{ type: "text", text: prompt }];
  if (transcript) {
    content.push({
      type: "text",
      text: `Transcript of the spoken dialogue:\n---\n${transcript}\n---`,
    });
  }
  for (const frame of frames) {
    const at = Number(frame.at);
    if (Number.isFinite(at) && at >= 0 && at <= 3600) {
      const m = Math.floor(at / 60);
      const sec = String(Math.floor(at % 60)).padStart(2, "0");
      content.push({
        type: "text",
        text: `[Frame at ${m}:${sec} from the segment start]`,
      });
    }
    content.push({ type: "image", data: frame.data, mime_type: frame.mimeType });
  }
  if (audio) {
    content.push({
      type: "audio",
      data: audio.data,
      mime_type: audio.mimeType === "audio/x-wav" ? "audio/wav" : audio.mimeType,
    });
  }

  const primaryModel = process.env.GEMINI_MODEL || "gemini-3.6-flash";
  const fallbackModels = process.env.GEMINI_FALLBACK_MODELS
    ? process.env.GEMINI_FALLBACK_MODELS.split(",").map((m) => m.trim()).filter(Boolean)
    // Faster Flash-Lite models before the heavier 3.8: when the primary is
    // slow or overloaded, a lite model is far more likely to finish inside
    // the remaining budget than another heavy model.
    : ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.8-flash"];
  const callOptions = {
    models: [primaryModel, ...fallbackModels],
    // Budget from when the request arrived (body upload/parsing counts),
    // keeping a reserve under Vercel's 60 s function limit so the user
    // gets a clean Burmese error instead of a runtime timeout. Cap each
    // attempt so one slow model cannot starve every fallback.
    deadlineMs: Math.max(3000, 52000 - (Date.now() - startedAt)),
    perAttemptMs: 16000,
  };
  try {
    let data = await callGemini(
      {
        model: primaryModel,
        store: false,
        input: [{ type: "user_input", content }],
      },
      callOptions,
    );
    let script = extractText(data);
    if (script && (!isMostlyMyanmar(script) || hasForeignLetters(script))) {
      // Wrong language/script entirely: one retry with the rule shouted,
      // still inside the same overall budget.
      console.error("Gemini script was not Burmese; retrying once");
      const retryContent = [
        {
          type: "text",
          text: "IMPORTANT: Your previous answer was in the wrong language. " +
            "Write the entire output ONLY in Burmese (Myanmar Unicode script). " +
            "Do not use Georgian, Russian, English, Hebrew, Arabic or any other script. Every word must be correct Burmese spelling in Myanmar Unicode only.",
        },
        ...content,
      ];
      data = await callGemini(
        {
          model: primaryModel,
          store: false,
          input: [{ type: "user_input", content: retryContent }],
        },
        {
          ...callOptions,
          deadlineMs: Math.max(3000, 52000 - (Date.now() - startedAt)),
        },
      );
      script = extractText(data);
    }
    if (!script) {
      return sendError(res, 502, "AI က စာသား မထုတ်ပေးနိုင်ခဲ့ပါဘူး။ ထပ်စမ်းကြည့်ပါ။");
    }
    // Subtitles carry no punctuation and no foreign letters (user
    // preference); enforce it even when the model ignores the prompt.
    script = cleanBurmeseScript(script);
    if (!isMostlyMyanmar(script)) {
      return sendError(
        res, 502,
        "AI က မြန်မာစာနဲ့ မထုတ်ပေးနိုင်ခဲ့ပါဘူး။ ခဏနေမှ ထပ်စမ်းကြည့်ပါ။",
      );
    }
    return sendJson(res, 200, { script, modelUsed: data.__modelUsed || primaryModel });
  } catch (err) {
    if (err.code === "MISSING_KEY") return sendError(res, 500, MISSING_KEY_MESSAGE);
    return sendError(res, 502, UPSTREAM_MESSAGE);
  }
}
