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
  "Pause marks only: use , for a short pause, ; for a medium pause and ! at sentence ends. Never use ၊ or ။.",
];

const TTS_STYLE = [
  "PRONUNCIATION SPELLING: write words the way they are pronounced so AI voice reads them easily, e.g. ကျွန်တော် as ကျနော်, သူတို့ as သူဒို့, မိတ်ဆွေတို့ as မိတ်ဆွေဒို့. Meaning must never change.",
  "PAUSE MARKS: use , for a short pause, ; for a medium pause, and ! at sentence ends / long pauses. Never use ၊ or ။.",
  "Keep each line timestamp [m:ss] exactly as required; timestamps are timing only and are never spoken.",
];
export const SCRIPT_LANGS = {
  my: { name: "Burmese", script: "Myanmar Unicode" },
  en: { name: "English", script: "Latin (English) script" },
  th: { name: "Thai", script: "Thai script" },
  ja: { name: "Japanese", script: "Japanese script (kana/kanji)" },
};

const SPEAKER_RULE = [
  "SPEAKER SEPARATION: listen to who is speaking. Prefix EVERY line after its timestamp with a speaker label like (A) or (B): [0:03] (A) text. The same person always keeps the same letter; a new voice gets the next letter (C), (D). Never write speaker names.",
].join("\n");

// Spoken characters per second at natural 1.0x voice speed, per language.
// Burmese is the reference rate the user calibrated against (7.5 chars/s):
// a 180s segment needs ~1350 Burmese characters of voice, not ~675 (which
// is why a 3-minute part used to come back as only ~1:30 of voice).
const CHARS_PER_SECOND = { my: 7.5, en: 14, th: 9, ja: 7 };

function clampSeconds(value, fallback, min, max) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, n)) : fallback;
}

function stamp(seconds) {
  const total = Math.max(0, Math.round(seconds));
  return `[${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}]`;
}

/**
 * Length target for one script call. `segmentSeconds` is the whole part the
 * user selected; when a long part is sent as several audio chunks,
 * `windowSeconds`/`offsetSeconds` describe the slice this one call must
 * fill, with absolute timestamps from the segment start.
 */
export function scriptLengthGuide(segmentSeconds, lang = "my", offsetSeconds = 0, windowSeconds = null) {
  const segment = clampSeconds(segmentSeconds, 60, 10, 360);
  const offset = clampSeconds(offsetSeconds, 0, 0, 360);
  const window = Math.min(
    clampSeconds(windowSeconds, segment, 5, 360),
    Math.max(5, segment - offset),
  );
  const rate = CHARS_PER_SECOND[lang] || CHARS_PER_SECOND.my;
  const target = Math.round(window * rate);
  return {
    segmentSeconds: segment,
    offsetSeconds: offset,
    windowSeconds: window,
    targetChars: target,
    minChars: Math.round(window * rate * 0.9),
    maxChars: Math.round(window * rate * 1.1),
    minLines: Math.max(2, Math.round(window / 5)),
    maxLines: Math.max(3, Math.round(window / 3)),
    firstStamp: stamp(offset),
    lastStamp: stamp(Math.max(offset, offset + window - 4)),
    endStamp: stamp(offset + window),
  };
}

function fullDurationRule(mode, lang, segmentSeconds, offsetSeconds, windowSeconds) {
  const g = scriptLengthGuide(segmentSeconds, lang, offsetSeconds, windowSeconds);
  const unit = lang === "my" ? "Burmese characters" : "characters";
  const lines = [
    `FULL-DURATION RULE (critical for sync): this segment is ${Math.round(g.segmentSeconds)} seconds long` +
      (g.windowSeconds < g.segmentSeconds
        ? ` and this call covers ${g.firstStamp} to ${g.endStamp} of it (${Math.round(g.windowSeconds)} seconds)`
        : "") +
      `. The voice is spoken at natural 1.0x speed and must fill the WHOLE ${Math.round(g.windowSeconds)} seconds with no long silent gaps — a script that ends halfway leaves the voice and subtitles out of sync with the picture.`,
    `Length target: about ${g.targetChars} ${unit} of spoken text in total (acceptable range ${g.minChars}–${g.maxChars}), split into ${g.minLines}–${g.maxLines} lines, one line every 3 to 5 seconds. The first line starts at ${g.firstStamp} and the LAST line must start near the end, around ${g.lastStamp}, so speech continues until ${g.endStamp}. Do not stop early and do not write a short script.`,
  ];
  if (mode === "translate") {
    lines.push(
      "Translate ALL dialogue completely as required above. Where there is a silent or no-dialogue gap of more than about 4 seconds, do NOT leave it empty: add a short natural narration line describing only the visible action, expression or emotion on screen at that moment, labelled (N) like [0:12] (N) text. (N) lines fill the gap so the voice never stops; they must never invent plot, names, motives or events that are not visible, and must never replace or shorten real dialogue.",
    );
  } else {
    lines.push(
      "Narrate continuously across the beginning, middle and end: describe each new action, reaction and emotion as it appears so there is always something being said. Never compress the whole segment into a few short lines.",
    );
  }
  lines.push(
    "Before answering, silently check the timestamps: lines every 3 to 5 seconds from the first stamp to near the end stamp, total length inside the target range, no gap longer than about 5 seconds. If it is too short, add more true detail from the frames/audio instead of ending early.",
  );
  return lines.join("\n");
}

/** Full prompt for mode/lang. Burmese keeps phonetic+pause rules. */
export function buildScriptPrompt(mode, lang, hasTranscript, segmentSeconds, offsetSeconds = 0, windowSeconds = null) {
  const base = hasTranscript ? TRANSCRIPT_PROMPTS[mode] : PROMPTS[mode];
  const parts = [base];
  if (mode === "translate") parts.push(SPEAKER_RULE);
  parts.push(fullDurationRule(mode, lang, segmentSeconds, offsetSeconds, windowSeconds));
  if (lang === "my") {
    parts.push(TTS_STYLE.join("\n"));
  } else {
    const L = SCRIPT_LANGS[lang];
    parts.push([
      `OUTPUT LANGUAGE OVERRIDE: write the ENTIRE output in natural, fluent ${L.name} using ${L.script} only, ignoring any earlier instruction to write Burmese.`,
      "Keep the same [m:ss] timestamp at the start of every line, the same line order, and complete faithful meaning — nothing skipped, shortened or added.",
      "Use natural punctuation for that language. Timestamps and speaker labels are timing/identity marks only and are never spoken.",
    ].join("\n"));
  }
  return parts.join("\n");
}

const PROMPTS = {
  translate: [
    "You are a professional subtitle translator.",
    "The input contains still frames from a short video clip and, when available, its audio track.",
    "Translate the spoken dialogue you can actually hear in the audio into natural, fluent Burmese (Myanmar Unicode), and fill silent gaps with (N) narration lines as described in the FULL-DURATION RULE below.",
    "Do NOT summarize the dialogue. Apart from (N) gap-narration lines describing visible action/emotion, do NOT add explanations or any plot detail that is not spoken or visible. The ONLY labels allowed are the speaker labels described below.",
    "COMPLETENESS IS THE TOP RULE: translate EVERY spoken sentence completely, from the first word to the last, in the exact original order. Never skip, shorten, merge away or summarize any line, even short replies like yes, no, wait, or a name being called.",
    "Keep every name, number, place, question, command, joke, insult, emotion and repeated word with the same meaning and tone as the original speaker. If the original is angry, sad, joking or shouting, the Burmese must sound the same.",
    "Before answering, silently check: does my output contain every dialogue line I heard, in order, with no dialogue missing and nothing added except (N) gap narration? If a line is long, split it into two timestamped lines instead of shortening it.",
    "If a short part is genuinely inaudible, write [မကြားရပါ] sparingly in its place.",
    "If there is no audible speech at all, narrate the visible action for the whole segment with (N) lines instead of returning an empty or one-line script.",
    "Output ONLY the Burmese translation in Myanmar Unicode script. Prefix EVERY line with the time that dialogue starts, like [0:00] or [1:23], using the frame timestamps and dialogue order. One line per timestamp, a new timestamp every 3 to 5 seconds including (N) lines in silent gaps. Never output Georgian, Russian, English or any other language or script. No markdown, no headings, no quotation marks around the whole text.",
  ].join("\n"),
  summary: [
    "You are a Burmese movie-recap narrator writing a full-duration voiceover script.",
    "The input contains still frames from a short video clip and, when available, its audio track.",
    "Write an engaging Burmese narration (Myanmar Unicode) based ONLY on what can be seen in the frames or heard in the audio.",
    "The frames are in chronological order and each is labelled with its time from the segment start. Narrate strictly in that order: each line must describe the people and action on screen at that point in the clip, covering the beginning, middle and end evenly.",
    "Never mention an event, place or character before they appear, and never move something that happens later to an earlier line. The narration is played over the video in sequence, so a line that describes a later scene while an earlier scene is showing is wrong.",
    "Refer to each character consistently by their visible appearance (for example clothing or hair) so the viewer can tell who is who. Do NOT invent character names, relationships, places, motives, or events that are not observable. If something is unclear, describe only what is visible.",
    ...SUMMARY_STYLE,
    "Output ONLY the Burmese narration in Myanmar Unicode script. Prefix EVERY line with the time that line should start playing, like [0:00] or [1:23], matched to the frame timestamps so the line describes the scene on screen at that moment. One short line per timestamp, a new timestamp every 3 to 5 seconds, covering the whole segment until near its end. Never output Georgian, Russian, English or any other language or script. No markdown, no headings, no explanations.",
  ].join("\n"),
};


const TRANSCRIPT_PROMPTS = {
  translate: [
    "You are a professional subtitle translator.",
    "Below is a speech-to-text transcript of the dialogue in a short video clip, plus still frames from the clip.",
    "Translate the transcript faithfully into natural, fluent Burmese (Myanmar Unicode).",
    "Do NOT summarize the dialogue. Apart from (N) gap-narration lines describing visible action/emotion in the frames, do NOT add explanations or any plot detail that is not in the transcript or frames. The ONLY labels allowed are the speaker labels described below.",
    "COMPLETENESS IS THE TOP RULE: translate EVERY sentence in the transcript completely, first to last, exact order. Never skip, shorten, merge away or summarize any line, even short replies.",
    "Keep every name, number, place, question, command, joke, insult, emotion and repeated word with the same meaning and tone.",
    "Before answering, silently count the transcript sentences and make sure your output covers all of them. Split long lines into two timestamped lines instead of shortening.",
    "Fix obvious speech-recognition errors only when the intended word is clear from context.",
    "Output ONLY the Burmese translation in Myanmar Unicode script. Prefix EVERY line with the time that dialogue starts, like [0:00] or [1:23], using the frame timestamps and dialogue order. One line per timestamp, a new timestamp every 3 to 5 seconds including (N) lines in silent gaps. Never output Georgian, Russian, English or any other language or script. No markdown, no headings, no quotation marks around the whole text.",
  ].join("\n"),
  summary: [
    "You are a Burmese movie-recap narrator writing a full-duration voiceover script.",
    "Below is a speech-to-text transcript of a short video clip, plus still frames from the clip.",
    "Write an engaging Burmese narration (Myanmar Unicode) based ONLY on the transcript and what can be seen in the frames.",
    "The frames are in chronological order and each is labelled with its time from the segment start, and the transcript follows the dialogue order. Narrate strictly in that order: each line must describe the people and action on screen at that point in the clip, covering the beginning, middle and end evenly.",
    "Never mention an event, place or character before they appear, and never move dialogue or an event that happens later to an earlier line. The narration is played over the video in sequence, so a line that describes a later scene while an earlier scene is showing is wrong.",
    "Refer to each character consistently by their visible appearance (for example clothing or hair) so the viewer can tell who is who. Do NOT invent character names, relationships, places, motives, or events that are not in the transcript or frames.",
    ...SUMMARY_STYLE,
    "Output ONLY the Burmese narration in Myanmar Unicode script. Prefix EVERY line with the time that line should start playing, like [0:00] or [1:23], matched to the frame timestamps so the line describes the scene on screen at that moment. One short line per timestamp, a new timestamp every 3 to 5 seconds, covering the whole segment until near its end. Never output Georgian, Russian, English or any other language or script. No markdown, no headings, no explanations.",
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
  const str = String(text || "")
    .replace(/\[\d{1,3}:[0-5]\d(?:\.\d)?\]/g, "")
    .replace(/\([A-Z]\)/g, "");
  const foreign = (str.match(/[^\u1000-\u109F\s\d]/g) || []).filter((c) => /\p{L}/u.test(c));
  return foreign.length > 0;
}

/** Strip punctuation and any non-Myanmar letters, keeping [m:ss] timestamps. */
export function cleanBurmeseScript(text) {
  return String(text || "")
    .split(/\n+/)
    .map((line) => {
      const m = line.trim().match(/^(\[\d{1,3}:[0-5]\d(?:\.\d)?\])\s*(\([A-Z]\))?\s*(.*)$/);
      const stamp = m ? `${m[1]} ${m[2] ? `${m[2]} ` : ""}` : "";
      const body = (m ? m[3] : line)
        .replace(/[။?၊"]/g, "")
        .replace(/[^\u1000-\u109F\s\d,;!]/g, "")
        .replace(/\s+/g, " ")
        .trim();
      return body ? stamp + body : "";
    })
    .filter(Boolean)
    .join("\n");
}

const LANG_SCRIPT_RE = {
  my: /[\u1000-\u109F]/g,
  en: /[A-Za-z]/g,
  th: /[\u0E00-\u0E7F]/g,
  ja: /[\u3040-\u30FF\u4E00-\u9FFF]/g,
};

/** True when most letters belong to the chosen language's script. */
export function isMostlyLang(text, lang) {
  const str = String(text || "")
    .replace(/\[\d{1,3}:[0-5]\d(?:\.\d)?\]/g, "")
    .replace(/\([A-Z]\)/g, "");
  const letters = (str.match(/\p{L}/gu) || []).length;
  const mine = (str.match(LANG_SCRIPT_RE[lang] || LANG_SCRIPT_RE.my) || []).length;
  return mine >= 10 && letters > 0 && mine / letters >= 0.5;
}

/** Clean a non-Burmese script without stripping its own script. */
export function cleanLangScript(text) {
  return String(text || "")
    .replace(/```[a-z]*|```/g, "")
    .split(/\n+/)
    .map((line) => line.trim().replace(/^["“]|["”]$/g, "").trim())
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
  const lang = SCRIPT_LANGS[body.lang] ? body.lang : "my";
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

  const prompt = buildScriptPrompt(
    mode, lang, Boolean(transcript),
    body.segmentSeconds, body.segmentOffsetSeconds, body.windowSeconds,
  );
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
    if (script && (!isMostlyLang(script, lang) || (lang === "my" && hasForeignLetters(script)))) {
      // Wrong language/script entirely: one retry with the rule shouted,
      // still inside the same overall budget.
      console.error("Gemini script was in the wrong language; retrying once");
      const retryContent = [
        {
          type: "text",
          text: "IMPORTANT: Your previous answer was in the wrong language. " +
            `Write the entire output ONLY in ${SCRIPT_LANGS[lang].name} (${SCRIPT_LANGS[lang].script}). ` +
            "Do not mix in Georgian, Russian, Hebrew, Arabic or any other script. Every word must be correct spelling in that language only.",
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
    // Burmese: no foreign letters, pause marks kept. Other languages:
    // keep their own script/punctuation untouched.
    script = lang === "my" ? cleanBurmeseScript(script) : cleanLangScript(script);
    if (!isMostlyLang(script, lang)) {
      return sendError(
        res, 502,
        "AI က ရွေးထားတဲ့ ဘာသာစကားနဲ့ မထုတ်ပေးနိုင်ခဲ့ပါဘူး။ ခဏနေမှ ထပ်စမ်းကြည့်ပါ။",
      );
    }
    return sendJson(res, 200, { script, modelUsed: data.__modelUsed || primaryModel });
  } catch (err) {
    if (err.code === "MISSING_KEY") return sendError(res, 500, MISSING_KEY_MESSAGE);
    return sendError(res, 502, UPSTREAM_MESSAGE);
  }
}
