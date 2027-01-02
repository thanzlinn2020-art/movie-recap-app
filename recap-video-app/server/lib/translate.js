// Two-pass translate pipeline:
//   PASS 1 — analyze/transcribe the ORIGINAL audio (Groq Whisper first when a
//            key is configured, Gemini listening as fallback) into utterances
//            with exact start/end times, speaker, emotion, original text.
//   PASS 2 — Gemini translates EACH utterance into natural spoken Burmese,
//            keeping the exact start time and fitting the utterance's slot.
// Keys come ONLY from server env. Never log key values or transcript content.
import { callGemini } from "./gemini.js";
import { parseModelJson, isMostlyMyanmar, stamp } from "./text.js";

const GROQ_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
export const CHARS_PER_SECOND = 8; // natural Burmese TTS pace

export function getGroqKeys(env = process.env) {
  const raw = [];
  if (env.GROQ_API_KEYS) raw.push(...String(env.GROQ_API_KEYS).split(/[,\n]/));
  if (env.GROQ_API_KEY) raw.push(env.GROQ_API_KEY);
  for (let i = 2; i <= 5; i++) if (env[`GROQ_API_KEY_${i}`]) raw.push(env[`GROQ_API_KEY_${i}`]);
  return [...new Set(raw.map((k) => String(k).trim()).filter(Boolean))];
}

const round2 = (n) => Math.round(n * 100) / 100;

/** Character budget for a line that starts at `start` and must end by `limit`. */
export function slotCharBudget(start, limit) {
  const seconds = Math.max(0.5, (Number(limit) || 0) - (Number(start) || 0));
  return Math.max(24, Math.floor(seconds * CHARS_PER_SECOND));
}

/**
 * Normalize raw utterances: clamp to [0,duration], drop empties, sort,
 * merge tiny fragments (<0.8s) into a neighbour, split very long
 * utterances (>8s) at sentence/word boundaries with proportional times.
 */
export function normalizeUtterances(list, duration) {
  const d = Math.max(1, Number(duration) || 0);
  let items = (Array.isArray(list) ? list : [])
    .map((u) => ({
      start: round2(Math.min(d, Math.max(0, Number(u?.start) || 0))),
      end: round2(Math.min(d, Math.max(0, Number(u?.end) || 0))),
      speaker: String(u?.speaker || "").trim().slice(0, 12),
      emotion: String(u?.emotion || "").trim().slice(0, 40),
      originalText: String(u?.originalText ?? u?.text ?? "").trim(),
      unclear: Boolean(u?.unclear),
      words: Array.isArray(u?.words)
        ? u.words.filter((w) => w && String(w.word ?? w.text ?? "").trim())
          .map((w) => ({
            word: String(w.word ?? w.text).trim(),
            start: round2(Math.max(0, Number(w.start) || 0)),
            end: round2(Math.max(0, Number(w.end) || 0)),
          }))
        : [],
    }))
    .filter((u) => u.originalText && u.end > u.start)
    .sort((a, b) => a.start - b.start);

  // Split long utterances (>8s) so each translated line fits a speakable slot.
  const split = [];
  for (const u of items) {
    const span = u.end - u.start;
    if (span <= 8) { split.push(u); continue; }
    const chunks = splitText(u.originalText, Math.ceil(span / 6));
    if (chunks.length < 2) { split.push(u); continue; }
    const totalChars = chunks.reduce((a, c) => a + c.length, 0) || 1;
    let t = u.start;
    chunks.forEach((text, i) => {
      const end = i === chunks.length - 1 ? u.end : round2(t + (span * text.length) / totalChars);
      split.push({
        ...u, start: round2(t), end, originalText: text,
        words: (u.words || []).filter((w) => w.start >= t - 0.01 && w.start < end + 0.01),
      });
      t = end;
    });
  }
  items = split;

  // Merge tiny fragments into the previous utterance (or next if first).
  const merged = [];
  for (const u of items) {
    const prev = merged[merged.length - 1];
    if (u.end - u.start < 0.8 && prev && u.start - prev.end <= 0.6
      && (!u.speaker || !prev.speaker || u.speaker === prev.speaker)) {
      prev.end = u.end;
      prev.originalText = `${prev.originalText} ${u.originalText}`.trim();
      prev.unclear = prev.unclear || u.unclear;
      prev.words = [...(prev.words || []), ...(u.words || [])];
    } else {
      merged.push({ ...u });
    }
  }
  if (merged.length > 1 && merged[0].end - merged[0].start < 0.8
    && merged[1].start - merged[0].end <= 0.6) {
    merged[1].start = merged[0].start;
    merged[1].originalText = `${merged[0].originalText} ${merged[1].originalText}`.trim();
    merged[1].words = [...(merged[0].words || []), ...(merged[1].words || [])];
    merged.shift();
  }
  // No overlaps: a line may not run into the next speaker's start.
  for (let i = 0; i < merged.length - 1; i++) {
    if (merged[i].end > merged[i + 1].start) merged[i].end = merged[i + 1].start;
  }
  return merged.filter((u) => u.end > u.start);
}

function splitText(text, want) {
  const sentences = String(text).match(/[^.!?…。！？]+[.!?…。！？]*/g)?.map((s) => s.trim()).filter(Boolean) || [];
  if (sentences.length >= want) {
    const per = Math.ceil(sentences.length / want);
    const out = [];
    for (let i = 0; i < sentences.length; i += per) out.push(sentences.slice(i, i + per).join(" "));
    return out;
  }
  const words = String(text).split(/\s+/).filter(Boolean);
  if (words.length < want * 2) return [text];
  const per = Math.ceil(words.length / want);
  const out = [];
  for (let i = 0; i < words.length; i += per) out.push(words.slice(i, i + per).join(" "));
  return out;
}

/** Parse a Groq verbose_json transcription into utterances. */
export function parseGroqTranscript(json, duration) {
  const segments = Array.isArray(json?.segments) ? json.segments : [];
  const words = Array.isArray(json?.words) ? json.words : [];
  const utterances = segments.map((s) => ({
    words: words
      .filter((w) => Number(w.start) >= Number(s.start) - 0.05 && Number(w.start) < Number(s.end) + 0.05)
      .map((w) => ({ word: String(w.word || "").trim(), start: Number(w.start) || 0, end: Number(w.end) || 0 })),
    start: Number(s.start) || 0,
    end: Number(s.end) || 0,
    speaker: "", // Whisper has no diarization; Pass 2 infers from frames/context
    emotion: "",
    originalText: String(s.text || "").trim(),
    unclear: Number(s.no_speech_prob) > 0.6 || Number(s.avg_logprob) < -1.2,
  }));
  return {
    language: String(json?.language || ""),
    utterances: normalizeUtterances(utterances, duration),
  };
}

/** Groq Whisper transcription. Throws (code GROQ_FAILED) on any failure. */
export async function transcribeGroq({ audioBuffer, filename = "segment-audio.mp3", fetchImpl = fetch }) {
  const keys = getGroqKeys();
  if (!keys.length) {
    const e = new Error("no-groq-key"); e.code = "NO_GROQ_KEY"; throw e;
  }
  const model = process.env.GROQ_WHISPER_MODEL || "whisper-large-v3-turbo";
  let lastStatus = 0;
  for (let ki = 0; ki < keys.length; ki++) {
    for (const granularities of [["segment", "word"], ["segment"]]) {
      const form = new FormData();
      form.append("file", new Blob([audioBuffer], { type: "audio/mpeg" }), filename);
      form.append("model", model);
      form.append("response_format", "verbose_json");
      for (const g of granularities) form.append("timestamp_granularities[]", g);
      let response;
      try {
        response = await fetchImpl(GROQ_URL, {
          method: "POST",
          headers: { Authorization: `Bearer ${keys[ki]}` },
          body: form,
          signal: AbortSignal.timeout(120000),
        });
      } catch (e) {
        console.error("Groq request failed", e?.name, "key index", ki);
        break; // next key
      }
      if (response.ok) return response.json();
      console.error("Groq status", response.status, "key index", ki);
      lastStatus = response.status;
      if (response.status === 400 && granularities.length > 1) continue; // retry segment-only
      break; // 401/403/429/5xx: next key
    }
  }
  const e = new Error("groq-failed"); e.code = "GROQ_FAILED"; e.status = lastStatus; throw e;
}

export function buildAnalysisPrompt({ duration }) {
  const d = Math.round(duration);
  return [
    "You are an audio analysis expert. Listen to the segment audio VERY carefully, together with the still frames (labelled with their time from the segment start).",
    "TASK: transcribe EXACTLY what is spoken, in the ORIGINAL language. Do NOT translate anything in this pass.",
    `The segment is ${d} seconds. For every utterance (one speaker speaking continuously), report:`,
    "- start and end time in seconds from the segment start, as exact as you can hear (one decimal place). Timing accuracy is critical.",
    "- speaker: label distinct voices consistently as A, B, C... by voice (and visible person in frames when clear).",
    "- emotion: short label (e.g. angry, sad, happy, scared, calm, shouting, whispering, laughing, crying).",
    "- originalText: the exact words spoken, in the original language and script, including names and numbers exactly.",
    "- unclear: true if words are inaudible/mumbled — transcribe only what you can actually hear, NEVER invent inaudible words.",
    "Note laughter, shouting, crying, long pauses inside the emotion field when they occur. Do not merge different speakers into one utterance. Do not skip short replies like 'yes', 'no', names being called.",
    "If there is no speech at all, return an empty utterances array.",
    "Output ONLY strict JSON, no markdown, in exactly this shape:",
    '{"language":"detected language name","utterances":[{"start":0.0,"end":2.5,"speaker":"A","emotion":"calm","originalText":"exact words","unclear":false}]}',
  ].join("\n");
}

function framesContent(frames) {
  const content = [];
  for (const frame of frames || []) {
    content.push({ type: "text", text: `Frame at ${stamp(frame.time)} (${frame.time}s):` });
    content.push({ type: "image", data: frame.base64, mime_type: "image/jpeg" });
  }
  return content;
}

/**
 * PASS 1: analyze original audio. Groq Whisper first when configured;
 * any Groq failure (403/quota/network) falls back to Gemini listening.
 * Returns {source, language, utterances, speakers:[...]}.
 */
export async function analyzeAudio({ frames, audioBase64, audioBuffer, duration, deps = {} }) {
  const groq = deps.transcribeGroq || transcribeGroq;
  const call = deps.callGemini || callGemini;
  if (audioBuffer?.length && (deps.groqKeys ?? getGroqKeys()).length) {
    try {
      const json = await groq({ audioBuffer });
      const parsed = parseGroqTranscript(json, duration);
      if (parsed.utterances.length) {
        // Whisper has no diarization: light Gemini label pass over the
        // utterance table + frames. Honest label: "gemini-label", not a
        // dedicated diarization model. Failure keeps speakers unknown.
        let utterances = parsed.utterances;
        let diarization = "unknown";
        try {
          utterances = await labelSpeakers({ frames, utterances, deps });
          if (utterances.some((u) => u.speaker)) diarization = "gemini-label";
        } catch (e) {
          console.error("Speaker label pass failed:", e.code || e.message);
        }
        return {
          source: "groq", language: parsed.language, utterances, diarization,
          speakers: [...new Set(utterances.map((u) => u.speaker).filter(Boolean))],
        };
      }
      console.error("Groq returned no utterances; falling back to Gemini analysis");
    } catch (e) {
      console.error("Groq transcription failed, falling back to Gemini:", e.code || e.message);
    }
  }
  const content = [{ type: "text", text: buildAnalysisPrompt({ duration }) }, ...framesContent(frames)];
  if (audioBase64) {
    content.push({ type: "text", text: "Segment audio (listen carefully):" });
    content.push({ type: "audio", data: audioBase64, mime_type: "audio/mpeg" });
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const extra = attempt === 1
      ? [{ type: "text", text: "IMPORTANT: Output ONLY the strict JSON object with utterances in the ORIGINAL language. Do not translate." }]
      : [];
    const text = await call([...extra, ...content], { deadlineMs: 180000 });
    const json = parseModelJson(text);
    if (json && Array.isArray(json.utterances)) {
      const utterances = normalizeUtterances(json.utterances, duration);
      return {
        source: "gemini", diarization: "gemini-voice",
        language: String(json.language || ""),
        utterances,
        speakers: [...new Set(utterances.map((u) => u.speaker).filter(Boolean))],
      };
    }
    console.error("Gemini audio analysis not usable JSON; attempt", attempt + 1);
  }
  const e = new Error("bad-output"); e.code = "BAD_OUTPUT"; throw e;
}

export function buildTranslationPrompt({ utterances, duration, rights = "unknown", partNumber = 1, partCount = 1, language = "" }) {
  const d = Math.round(duration);
  const rows = utterances.map((u, i) => {
    const nextStart = utterances[i + 1]?.start ?? d;
    // May use silence after the utterance, but never overlap the next speaker.
    const budget = slotCharBudget(u.start, nextStart);
    return `#${i} [${u.start.toFixed(1)}s–${u.end.toFixed(1)}s] speaker=${u.speaker || "?"} emotion=${u.emotion || "-"}${u.unclear ? " UNCLEAR-AUDIO" : ""} maxChars=${budget} original: ${JSON.stringify(u.originalText)}`;
  });
  return [
    "You are a professional Burmese dialogue translator/dubbing writer for the channel 'Lynn - Movie Recap' (Myanmar audience).",
    `The original audio${language ? ` (${language})` : ""} has already been analyzed utterance by utterance. The frames show the scene at each time. Translate EACH numbered utterance below into Burmese.`,
    "",
    "EXACT MEANING RULE (critical): translate completely and faithfully — nothing omitted, nothing added, nothing summarized. Names, numbers, places, and who-did-what must stay exact. If an utterance is marked UNCLEAR-AUDIO, translate only the words given; do not invent the rest.",
    "NATURAL SPOKEN BURMESE RULE (critical): write how a real Burmese person would actually SAY it in that emotion and relationship — spoken style, not formal/written style. No word-for-word translation. Use natural particles (ပါ၊ နော်၊ ဟာ၊ လေ၊ တယ်/မယ် endings as fits), correct pronouns/register for the relationship and emotion (angry lines sound angry, sad lines sound sad, lovers/family/elders each with fitting tone), and idioms/slang become natural Burmese equivalents with the same meaning. Short replies stay short and natural (e.g. 'Yes.' → 'ဟုတ်တယ်' / 'အင်း' as fits). Clean correct Burmese spelling (Myanmar Unicode), no phonetic spelling (this is also the subtitle text).",
    "EXACT TIMING RULE (critical): each translated line keeps its utterance number and starts at that utterance's exact start time. Burmese TTS speaks about 8 characters per second: maxChars is a TARGET length for the slot. MEANING WINS OVER LENGTH: never truncate, drop, or distort meaning to fit maxChars — a complete natural translation slightly over budget (up to about 1.6x) is correct, a short wrong one is a failure. Use compact natural phrasing and the silence after the utterance first. Before answering, re-read each original next to your translation and fix any line where meaning was lost, changed, or made unnatural (e.g. a long sentence must not become a 3-word summary; terms of endearment, threats, jokes, and questions must keep their force).",
    "HARD SLOT BUDGET: each utterance is a LOCKED time slot [start-end]; maxChars is the hard speaking-rate budget for that slot (about 8 Burmese characters/second, about 4.2 syllables/second). Aim inside the budget with compact natural phrasing. If exact meaning truly cannot fit, keep the meaning complete and let the app flag the overflow for the user — never silently truncate or distort meaning to fit.",
    "SPEAKER RULE: keep the same speaker label per utterance. If speaker is '?', infer consistent labels A/B/C from the frames and context. The speaker label is metadata only — never put it inside the Burmese text.",
    "SILENT GAPS: where there is a gap longer than 4 seconds with no dialogue, you may add ONE short narration line marked narration=true describing only visible action/emotion in the frames, timed inside the gap, at most 32 characters. Never talk over dialogue. Do not invent story facts.",
    partCount > 1
      ? `PART CONTEXT: Part ${partNumber} of ${partCount}. Translate only this part's utterances; do not add recap of other parts.`
      : "",
    rights === "unknown"
      ? "RIGHTS: usage rights are unverified. Never claim short clips, cropping, mirroring, or speed changes make footage copyright-free. In rightsNote state 'Rights verification required' in Burmese."
      : `RIGHTS: source rights status is '${rights}'. Still never guarantee copyright safety in rightsNote.`,
    "",
    "UTTERANCES:",
    ...rows,
    "",
    "Also give: hook (first translated line, or a short true-to-scene hook in Burmese), 3 Burmese title options, 3 Burmese captions with hashtags, rightsNote in Burmese.",
    "Output ONLY strict JSON, no markdown, in exactly this shape:",
    '{"hook":"...","titles":["...","...","..."],"captions":["...","...","..."],"rightsNote":"...","lines":[{"index":0,"speaker":"A","text":"Burmese translation"},{"index":null,"time":12.5,"narration":true,"text":"(N) short narration"}]}',
    "Every utterance index must appear exactly once, in order. Narration lines have index null and their own time.",
  ].filter(Boolean).join("\n");
}

/**
 * Merge Pass-2 output with Pass-1 utterances. Translated lines inherit the
 * utterance's EXACT start/end, speaker and original text — the model cannot
 * move timing. Narration lines keep their own time inside gaps.
 */
export function mergeTranslation(json, utterances, duration) {
  const d = Number(duration) || 0;
  const raw = Array.isArray(json?.lines) ? json.lines : [];
  const byIndex = new Map();
  const narration = [];
  for (const l of raw) {
    if (!l || typeof l.text !== "string" || !l.text.trim()) continue;
    const text = l.text.trim().replace(/^\s*[\[(][^\])]{1,12}[\])]\s*/, "");
    if (!text) continue;
    if (l.narration || l.index === null || l.index === undefined) {
      const time = Math.min(Math.max(0, Number(l.time) || 0), Math.max(0, d - 1));
      narration.push({ time: round2(time), text: text.startsWith("(N)") ? text : `(N) ${text}`, narration: true, speaker: "N" });
    } else {
      const idx = Number(l.index);
      if (Number.isInteger(idx) && utterances[idx] && !byIndex.has(idx)) {
        byIndex.set(idx, { text, speaker: String(l.speaker || "").trim().slice(0, 12) });
      }
    }
  }
  const lines = [];
  utterances.forEach((u, i) => {
    const t = byIndex.get(i);
    if (!t) return;
    lines.push({
      time: u.start, end: u.end,
      speaker: t.speaker || u.speaker || "",
      emotion: u.emotion || "",
      originalText: u.originalText,
      unclear: Boolean(u.unclear),
      words: Array.isArray(u.words) ? u.words : [],
      ...(typeof u.energyDb === "number" ? { energyDb: u.energyDb } : {}),
      emotionTag: u.emotionTag || u.emotion || "",
      locked: true,
      text: t.text,
    });
  });
  // Keep narration only where it does not talk over dialogue.
  for (const n of narration) {
    const overDialogue = utterances.some((u) => n.time >= u.start - 0.2 && n.time < u.end);
    if (!overDialogue) lines.push(n);
  }
  lines.sort((a, b) => a.time - b.time);
  return lines;
}

/** PASS 2: translate analyzed utterances into natural Burmese lines. */
export async function translateUtterances({ frames, analysis, duration, rights, partNumber = 1, partCount = 1, deps = {} }) {
  const call = deps.callGemini || callGemini;
  const utterances = analysis.utterances;
  const prompt = buildTranslationPrompt({
    utterances, duration, rights, partNumber, partCount, language: analysis.language,
  });
  const content = [{ type: "text", text: prompt }, ...framesContent(frames)];
  for (let attempt = 0; attempt < 2; attempt++) {
    const extra = attempt === 1
      ? [{ type: "text", text: "IMPORTANT: Output ONLY the strict JSON object. Every utterance index exactly once. All text values in natural spoken Burmese (Myanmar Unicode) only." }]
      : [];
    const text = await call([...extra, ...content], { deadlineMs: 180000 });
    const json = parseModelJson(text);
    const lines = json ? mergeTranslation(json, utterances, duration) : [];
    const translated = lines.filter((l) => !l.narration);
    // Require most utterances translated, in Burmese.
    if (translated.length >= Math.max(1, Math.ceil(utterances.length * 0.8))
      && isMostlyMyanmar(translated.map((l) => l.text).join(" "))) {
      return {
        hook: String(json.hook || translated[0].text),
        titles: Array.isArray(json.titles) ? json.titles.slice(0, 3).map(String) : [],
        captions: Array.isArray(json.captions) ? json.captions.slice(0, 3).map(String) : [],
        rightsNote: String(json.rightsNote || ""),
        lines,
      };
    }
    console.error("Gemini translation not usable; attempt", attempt + 1,
      "translated", translated.length, "of", utterances.length);
  }
  const e = new Error("bad-output"); e.code = "BAD_OUTPUT"; throw e;
}

/**
 * Light diarization: Gemini labels each Whisper utterance with a speaker
 * (A/B/C) + emotion from frames/context. Timing/text are never changed.
 */
export async function labelSpeakers({ frames, utterances, deps = {} }) {
  const call = deps.callGemini || callGemini;
  const rows = utterances.map((u, i) =>
    `#${i} [${u.start.toFixed(1)}s-${u.end.toFixed(1)}s] ${JSON.stringify(u.originalText)}`).join("\n");
  const prompt = [
    "Below are transcribed utterances from one video segment, in order, with exact times. The frames show who is on screen.",
    "Assign each utterance a consistent speaker label A, B, C... (same voice/person = same label; use dialogue turn-taking and frames) and a short emotion label (calm, angry, sad, happy, scared, shouting, whispering, laughing, crying, normal).",
    "Do NOT change, translate, or repeat the text. Output ONLY strict JSON:",
    '{"labels":[{"index":0,"speaker":"A","emotion":"calm"}]}',
    "UTTERANCES:",
    rows,
  ].join("\n");
  const text = await call(
    [{ type: "text", text: prompt }, ...framesContent(frames)],
    { deadlineMs: 90000 },
  );
  const json = parseModelJson(text);
  if (!json || !Array.isArray(json.labels)) return utterances;
  const byIndex = new Map(json.labels.map((l) => [Number(l.index), l]));
  return utterances.map((u, i) => {
    const l = byIndex.get(i);
    if (!l) return u;
    return {
      ...u,
      speaker: String(l.speaker || u.speaker || "").trim().slice(0, 12),
      emotion: String(l.emotion || u.emotion || "").trim().slice(0, 40),
    };
  });
}

/**
 * One-click shorten: rewrite ONE Burmese line to fit its locked slot
 * budget while keeping exact meaning. Returns the shortened text.
 */
export async function shortenLine({ text, originalText = "", maxChars, slotSeconds, deps = {} }) {
  const call = deps.callGemini || callGemini;
  const prompt = [
    "You are a Burmese dubbing writer. Rewrite the Burmese line below SHORTER so it fits its locked time slot when spoken.",
    `Slot: ${Number(slotSeconds).toFixed(1)} seconds. Hard budget: at most ${maxChars} Burmese characters (count every character).`,
    "Keep the exact meaning, emotion, names and numbers. Natural spoken Burmese, not formal/written style. Clean correct spelling, no phonetic spelling.",
    originalText ? `Original dialogue (meaning source): ${JSON.stringify(originalText)}` : "",
    `Current Burmese line: ${JSON.stringify(text)}`,
    'Output ONLY strict JSON: {"text":"shortened Burmese line"}',
  ].filter(Boolean).join("\n");
  const out = await call([{ type: "text", text: prompt }], { deadlineMs: 90000 });
  const json = parseModelJson(out);
  const shortened = String(json?.text || "").trim();
  if (!shortened || !isMostlyMyanmar(shortened)) {
    const e = new Error("bad-output"); e.code = "BAD_OUTPUT"; throw e;
  }
  return shortened;
}
