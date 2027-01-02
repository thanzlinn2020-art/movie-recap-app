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
  "VOICE: sound like a real Burmese recap narrator talking to viewers, warm and emotional, not a textbook and not a literal translation. Use natural spoken Burmese word order and everyday words; short punchy sentences; vary sentence length so it does not sound robotic.",
  "CLARITY: every line must make clear WHO does WHAT and WHY it matters. Name the same character the same way every time (by appearance if no name is heard). Never use vague pronouns when the viewer cannot tell who is meant. Show feelings and stakes (fear, love, anger, surprise) only when the scene supports them.",
  "Do not describe camera work, subtitles, watermarks or the video itself. Do not repeat the same information twice. Skip boring filler and keep only story beats.",
  "Use NO punctuation marks at all in the lines: no ။, no commas, no ? and no !. The lines become subtitles, so punctuation only gets in the way.",
];

export function scriptLengthGuide(segmentSeconds, speed = 1.3) {
  const secs = Math.min(600, Math.max(10, Number(segmentSeconds) || 60));
  const spd = Math.min(2, Math.max(0.5, Number(speed) || 1.3));
  // Moderate target (~500 chars per 60 s at 1.3x): enough to fill the
  // segment without forcing rushed, padded narration.
  const charsPerSec = 8.3 * (spd / 1.3);
  const target = Math.round(secs * charsPerSec);
  const low = Math.round(target * 0.88), high = Math.round(target * 1.02);
  const lines = Math.max(3, Math.round(secs / 5.5));
  const lastAt = Math.max(0, secs - 6);
  const lastTs = `${Math.floor(lastAt / 60)}:${String(Math.floor(lastAt % 60)).padStart(2, "0")}`;
  return { secs, spd, target, low, high, lines, lastTs };
}
function lengthBlock(mode, segmentSeconds, speed) {
  const g = scriptLengthGuide(segmentSeconds, speed);
  if (mode === "translate") return [
    `FULL-DURATION RULE: this segment is ${g.secs} seconds long and the Burmese voice plays at ${g.spd}x (about 8 Burmese characters per second at 1.3x). Translate ALL audible dialogue completely without dropping or shortening lines, splitting long dialogue into lines of at most 55 Burmese characters, a new timestamp every 4 to 6 seconds, so the voice fills the segment instead of ending early. If the dialogue is genuinely sparse, keep honest timestamps and do not invent speech to fill silence.`,
  ];
  return [
    `FULL-DURATION RULE (most important): this segment is ${g.secs} seconds long and the narration is spoken at ${g.spd}x, about 8 Burmese characters per second at 1.3x. Write about ${g.lines} lines totalling ${g.low}-${g.high} Burmese characters (target about ${g.target}), so the voice fills most of the segment naturally. Do not pad with filler just to reach the count; story quality comes first.`,
    `Put a new timestamp every 4 to 6 seconds, start at [0:00] or [0:01], cover beginning, middle and end evenly, and make the LAST line start near [${g.lastTs}] as a cliffhanger for the next part. Each line is one complete sentence of at most 55 Burmese characters; if a moment needs more, add another line a few seconds later instead of leaving silent gaps.`,
  ];
}
function buildPrompt(mode, hasTranscript, segmentSeconds, speed) {
  const base = hasTranscript ? TRANSCRIPT_PROMPTS[mode] : PROMPTS[mode];
  return base + "\n" + lengthBlock(mode, segmentSeconds, speed).join("\n");
}

const PROMPTS = {
  translate: [
    "You are a professional subtitle translator.",
    "The input contains still frames from a short video clip and, when available, its audio track.",
    "Translate ONLY the spoken dialogue you can actually hear in the audio into natural spoken Burmese (Myanmar Unicode), the way a Burmese person would actually say it — meaning and emotion first, NEVER word-for-word. Keep names and key terms consistent.",
    "Do NOT summarize. Do NOT add narration, explanations, speaker labels, or any plot detail that is not spoken.",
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
    "Output ONLY the Burmese narration in Myanmar Unicode script. Prefix EVERY line with the time that line should start playing, like [0:00] or [1:23], matched to the frame timestamps so the line describes the scene on screen at that moment. One short line per timestamp, a new timestamp every 4 to 6 seconds, covering the whole segment. Never output Georgian, Russian, English or any other language or script. No markdown, no headings, no explanations.",
  ].join("\n"),
};


const TRANSCRIPT_PROMPTS = {
  translate: [
    "You are a professional subtitle translator.",
    "Below is a speech-to-text transcript of the dialogue in a short video clip, plus still frames from the clip.",
    "Translate the transcript faithfully into natural spoken Burmese (Myanmar Unicode), the way a Burmese person would actually say it — meaning and emotion first, NEVER word-for-word. Keep names and key terms consistent.",
    "Do NOT summarize. Do NOT add narration, explanations, speaker labels, or any plot detail that is not in the transcript.",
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
    "Output ONLY the Burmese narration in Myanmar Unicode script. Prefix EVERY line with the time that line should start playing, like [0:00] or [1:23], matched to the frame timestamps so the line describes the scene on screen at that moment. One short line per timestamp, a new timestamp every 4 to 6 seconds, covering the whole segment. Never output Georgian, Russian, English or any other language or script. No markdown, no headings, no explanations.",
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

  const prompt = buildPrompt(mode, Boolean(transcript), body.segmentSeconds, body.speed);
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
    if (script && !isMostlyMyanmar(script)) {
      // Wrong language/script entirely: one retry with the rule shouted,
      // still inside the same overall budget.
      console.error("Gemini script was not Burmese; retrying once");
      const retryContent = [
        {
          type: "text",
          text: "IMPORTANT: Your previous answer was in the wrong language. " +
            "Write the entire output ONLY in Burmese (Myanmar Unicode script). " +
            "Do not use Georgian, Russian, English or any other script.",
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
    if (mode === "summary") {
      // Subtitles carry no punctuation (user preference); enforce it even
      // when the model ignores the prompt.
      script = script.replace(/[။,!?]/g, "");
    }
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
