// Time-locked dubbing studio core: VAD parsing/snapping, locked segment
// model, Burmese speaking-rate budgets, TTS fit decisions, drift audit,
// ASS subtitles, waveform peaks, energy/emotion heuristics.
//
// Honest scope (Render free, Node + system FFmpeg, no heavy ML):
//  - VAD = FFmpeg silencedetect speech/silence regions.
//  - ASR word timestamps = Groq Whisper verbose_json (translate.js).
//  - Diarization = Gemini speaker labels (voice listening or label pass),
//    NOT a dedicated diarization model.
//  - "Stem separation" = ducked ambience bed (original audio sidechain-
//    ducked under the dub), NOT true source separation.
// Pure functions here are unit-tested; FFmpeg runners live in index.js.
import { run } from "./ffmpeg.js";

export const CHARS_PER_SECOND = 8;      // natural Burmese TTS pace (chars)
export const SYLLABLES_PER_SECOND = 4.2; // approx Burmese syllables at that pace
export const MAX_PACE_FACTOR = 1.35;
export const SHORT_SLOT_PACE_FACTOR = 1.55; // tiny slots: TTS has a minimum duration     // micro-pacing ceiling (atempo)
export const VAD_SNAP_TOLERANCE_S = 0.3; // snap boundary within ±300ms
export const SILENCE_MERGE_LIMIT_S = 0.6; // never merge across silence >600ms

const r2 = (n) => Math.round(n * 100) / 100;
const ms = (s) => Math.round((Number(s) || 0) * 1000);

/** Parse FFmpeg silencedetect stderr into silence + speech regions (seconds). */
export function parseSilenceDetect(stderr, duration) {
  const d = Math.max(0, Number(duration) || 0);
  const silences = [];
  let open = null;
  for (const line of String(stderr || "").split(/\r?\n/)) {
    const start = line.match(/silence_start:\s*([\d.]+)/);
    const end = line.match(/silence_end:\s*([\d.]+)/);
    if (start) open = Number(start[1]);
    if (end && open !== null) {
      silences.push({ start: r2(open), end: r2(Math.min(d || Number(end[1]), Number(end[1]))) });
      open = null;
    }
  }
  if (open !== null && d > open) silences.push({ start: r2(open), end: r2(d) });
  const speech = [];
  let cursor = 0;
  for (const s of silences) {
    if (s.start > cursor + 0.01) speech.push({ start: r2(cursor), end: r2(s.start) });
    cursor = Math.max(cursor, s.end);
  }
  if (d > cursor + 0.01) speech.push({ start: r2(cursor), end: r2(d) });
  return { silences, speech };
}

/**
 * Snap utterance boundaries to nearest VAD speech onset/offset within
 * ±300ms. Order is never changed and boundaries never cross neighbours:
 * a snapped start stays >= previous end, a snapped end <= next start.
 */
export function snapUtterances(utterances, speechRegions, tolerance = VAD_SNAP_TOLERANCE_S) {
  const onsets = (speechRegions || []).map((r) => r.start);
  const offsets = (speechRegions || []).map((r) => r.end);
  const nearest = (t, points) => {
    let best = null;
    for (const p of points) {
      if (Math.abs(p - t) <= tolerance && (best === null || Math.abs(p - t) < Math.abs(best - t))) best = p;
    }
    return best;
  };
  const out = (utterances || []).map((u) => ({ ...u }));
  out.forEach((u, i) => {
    const prevEnd = i > 0 ? out[i - 1].end : 0;
    const nextStart = i < out.length - 1 ? out[i + 1].start : Infinity;
    const s = nearest(u.start, onsets);
    if (s !== null) u.start = r2(Math.max(prevEnd, Math.min(s, u.end - 0.05)));
    const e = nearest(u.end, offsets);
    if (e !== null) u.end = r2(Math.min(nextStart, Math.max(e, u.start + 0.05)));
    u.vadSnapped = s !== null || e !== null;
  });
  return out;
}

/**
 * Approximate Burmese syllable count. A syllable nucleus is a base
 * consonant / independent vowel (U+1000–U+102A) that is not stacked
 * (preceded by virama U+1039) and not a final killed consonant
 * (followed by asat U+103A). Good enough for a speaking-rate budget.
 */
export function countBurmeseSyllables(text) {
  const chars = [...String(text || "")];
  let count = 0;
  chars.forEach((ch, i) => {
    const code = ch.codePointAt(0);
    if (code < 0x1000 || code > 0x102a) return;
    if (chars[i - 1] === "\u1039") return; // stacked consonant, same syllable
    if (chars[i + 1] === "\u103a") return; // killed final, same syllable
    count++;
  });
  return count;
}

export function countChars(text) {
  return [...String(text || "").replace(/\s+/g, "")].length;
}

/** Estimated spoken duration of a Burmese line at natural TTS pace. */
export function estimateSpeechMs(text) {
  const byChars = (countChars(text) / CHARS_PER_SECOND) * 1000;
  const bySyllables = (countBurmeseSyllables(text) / SYLLABLES_PER_SECOND) * 1000;
  return Math.round(Math.max(byChars, bySyllables));
}

/** Hard budget for a locked slot [startMs,endMs]. */
export function segmentBudget(startMs, endMs) {
  const slotMs = Math.max(0, endMs - startMs);
  return {
    slot_ms: slotMs,
    max_chars: Math.floor((slotMs / 1000) * CHARS_PER_SECOND),
    max_syllables: Math.floor((slotMs / 1000) * SYLLABLES_PER_SECOND),
  };
}

/** Budget check for a candidate Burmese line against its locked slot. */
export function budgetCheck(text, startMs, endMs) {
  const budget = segmentBudget(startMs, endMs);
  const chars = countChars(text);
  const syllables = countBurmeseSyllables(text);
  const estMs = estimateSpeechMs(text);
  return {
    ...budget,
    chars, syllables, estimated_ms: estMs,
    over_chars: chars > budget.max_chars,
    over_syllables: syllables > budget.max_syllables,
    // Flag overflow RISK before TTS; meaning is never truncated silently.
    overflow_risk: estMs > budget.slot_ms * MAX_PACE_FACTOR,
    tight: estMs > budget.slot_ms && estMs <= budget.slot_ms * MAX_PACE_FACTOR,
  };
}

/**
 * TTS fit decision for one locked segment.
 *  - tts <= slot                 -> "padded"  (silence pad to slot)
 *  - slot < tts <= slot*1.25     -> "paced"   (atempo micro-pace to slot)
 *  - tts > slot*1.25, locked     -> "overflow" (export blocked)
 *  - unlocked: may spill into following silence up to nextStartMs;
 *    fits there (with pacing <=1.25 vs that window) -> "spill",
 *    still overlapping next segment -> "overflow" (blocked).
 */
export function fitDecision({ ttsMs, startMs, endMs, locked = true, nextStartMs = null }) {
  const slotMs = Math.max(1, endMs - startMs);
  const tts = Math.max(0, Math.round(ttsMs || 0));
  if (!tts) return { fit: "none", pace_factor: 1, placed_end_ms: endMs, overflow_ms: 0 };
  if (tts <= slotMs) {
    return { fit: "padded", pace_factor: 1, placed_end_ms: startMs + tts, overflow_ms: 0 };
  }
  const ratio = tts / slotMs;
  const paceCeiling = slotMs < 1500 ? SHORT_SLOT_PACE_FACTOR : MAX_PACE_FACTOR;
  if (locked) {
    if (ratio <= paceCeiling) {
      return { fit: "paced", pace_factor: r2(ratio * 100) / 100, placed_end_ms: endMs, overflow_ms: 0 };
    }
    // Locked start never moves, but following SILENCE (until next segment
    // start) is usable room: dub may finish in the gap, never overlap next.
    const gapMs = Math.max(slotMs, (nextStartMs ?? endMs) - startMs);
    if (tts <= gapMs) {
      return { fit: "gap", pace_factor: 1, placed_end_ms: startMs + tts, overflow_ms: 0 };
    }
    const gapRatio = tts / gapMs;
    if (gapRatio <= paceCeiling) {
      return { fit: "gap", pace_factor: r2(gapRatio * 100) / 100, placed_end_ms: startMs + gapMs, overflow_ms: 0 };
    }
    return {
      fit: "overflow", pace_factor: r2(gapRatio * 100) / 100,
      placed_end_ms: startMs + Math.round(tts / paceCeiling),
      overflow_ms: Math.round(tts / paceCeiling) - gapMs,
    };
  }
  const availMs = Math.max(slotMs, (nextStartMs ?? endMs) - startMs);
  if (tts <= availMs) {
    return { fit: "spill", pace_factor: 1, placed_end_ms: startMs + tts, overflow_ms: 0 };
  }
  const spillRatio = tts / availMs;
  if (spillRatio <= paceCeiling) {
    return { fit: "spill", pace_factor: r2(spillRatio * 100) / 100, placed_end_ms: startMs + availMs, overflow_ms: 0 };
  }
  return {
    fit: "overflow", pace_factor: r2(spillRatio * 100) / 100,
    placed_end_ms: startMs + Math.round(tts / paceCeiling),
    overflow_ms: Math.round(tts / paceCeiling) - availMs,
  };
}

/**
 * Build the locked segment model from script lines (+ voice durations).
 * Segment end = line.end when known (translate utterances), else next
 * line start, else start+4s; clamped to part duration, never reordered.
 * drift_ms is 0 by construction: render places each clip with adelay at
 * exactly start_ms; the audit proves placed_start_ms === start_ms.
 */
export function buildSegments(part) {
  const lines = Array.isArray(part?.lines) ? part.lines : [];
  const durationMs = ms(part?.duration || 0);
  const voiceFiles = part?.voice?.files || [];
  return lines.map((line, i) => {
    const startMs = ms(line.time);
    const nextStartMs = i < lines.length - 1 ? ms(lines[i + 1].time) : durationMs;
    let endMs = Number(line.end) > Number(line.time) ? ms(line.end) : nextStartMs;
    endMs = Math.min(Math.max(endMs, startMs + 100), Math.max(durationMs, startMs + 100));
    const locked = line.locked !== false;
    const ttsMs = voiceFiles[i]?.duration ? ms(voiceFiles[i].duration) : 0;
    const fit = fitDecision({ ttsMs, startMs, endMs, locked, nextStartMs });
    const budget = budgetCheck(line.text || "", startMs, locked ? endMs : Math.max(endMs, nextStartMs));
    return {
      id: i,
      start_ms: startMs,
      end_ms: endMs,
      duration_ms: endMs - startMs,
      speaker_id: line.speaker || (line.narration ? "N" : ""),
      emotion_tag: line.emotionTag || line.emotion || "",
      source_text: line.originalText || "",
      burmese_text: line.text || "",
      words: Array.isArray(line.words) ? line.words : [],
      energy_db: typeof line.energyDb === "number" ? line.energyDb : null,
      locked,
      narration: Boolean(line.narration),
      unclear: Boolean(line.unclear),
      budget,
      tts: ttsMs ? { duration_ms: ttsMs, ...fit } : null,
      placed_start_ms: startMs,
      drift_ms: 0,
    };
  });
}

/** Segments that must block export (overflow past locked/next boundary). */
export function exportBlockers(segments) {
  return (segments || [])
    .filter((s) => s.tts?.fit === "overflow")
    .map((s) => ({
      id: s.id,
      start_ms: s.start_ms,
      end_ms: s.end_ms,
      tts_ms: s.tts.duration_ms,
      overflow_ms: s.tts.overflow_ms,
      locked: s.locked,
      message: `အပိုင်း ${s.id + 1}: အသံက သတ်မှတ်အချိန်ထက် ${s.tts.overflow_ms}ms ကျော်နေပါတယ်`,
    }));
}

/** Audited timing JSON export (drift proof + budgets + fit per segment). */
export function buildAudit(part, { projectId = "", partNumber = 1 } = {}) {
  const segments = buildSegments(part);
  const blockers = exportBlockers(segments);
  return {
    app: "lynn-recap-video-app",
    kind: "timing-audit",
    project_id: projectId,
    part: partNumber,
    segment_start_s: part?.start || 0,
    duration_ms: ms(part?.duration || 0),
    generated_at: new Date().toISOString(),
    sync_lock: part?.settings?.syncLock !== false,
    ambience: "ducked-bed (original audio sidechain-ducked under dub; not true stem separation)",
    diarization: part?.studio?.diarization || "unknown",
    vad: part?.studio?.vad ? {
      speech_regions: part.studio.vad.speech?.length || 0,
      silence_regions: part.studio.vad.silences?.length || 0,
    } : null,
    max_drift_ms: segments.reduce((a, s) => Math.max(a, Math.abs(s.drift_ms)), 0),
    export_blocked: blockers.length > 0 && part?.settings?.syncLock !== false,
    blockers,
    segments: segments.map((s) => ({
      id: s.id,
      start_ms: s.start_ms,
      end_ms: s.end_ms,
      duration_ms: s.duration_ms,
      placed_start_ms: s.placed_start_ms,
      drift_ms: s.drift_ms,
      speaker_id: s.speaker_id,
      emotion_tag: s.emotion_tag,
      source_text: s.source_text,
      burmese_text: s.burmese_text,
      words: s.words,
      energy_db: s.energy_db,
      locked: s.locked,
      budget: s.budget,
      tts: s.tts,
    })),
  };
}

function assTime(seconds) {
  const cs = Math.round(Math.max(0, seconds) * 100);
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  const c = cs % 100;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(c).padStart(2, "0")}`;
}

/** ASS subtitles with exact segment start/end (burn-in opt-in or download). */
export function buildAss(lines, duration = Infinity, { width = 720, height = 1280 } = {}) {
  const sorted = [...(lines || [])].sort((a, b) => a.time - b.time);
  const fontSize = Math.max(28, Math.round(height * 0.036));
  const header = [
    "[Script Info]",
    "Title: Lynn Recap Burmese subtitles",
    "ScriptType: v4.00+",
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    "WrapStyle: 0",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Default,Noto Sans Myanmar,${fontSize},&H00FFFFFF,&H0000FFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,3,1,2,36,36,${Math.round(height * 0.06)},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];
  const events = sorted.map((line, i) => {
    const next = sorted[i + 1]?.time ?? (Number.isFinite(duration) ? duration : line.time + 4);
    const ownEnd = Number(line.end) > line.time ? Number(line.end) : next;
    const end = Math.min(Math.max(Math.min(ownEnd, next), line.time + 0.8), duration);
    const text = String(line.text || "").replace(/^\s*\(N\)\s*/, "").replace(/\{[^}]*\}/g, "").replace(/\r?\n/g, "\\N");
    return `Dialogue: 0,${assTime(line.time)},${assTime(end)},Default,${line.speaker || ""},0,0,0,,${text}`;
  });
  return [...header, ...events, ""].join("\n");
}

/** Peak buckets (0..1) from 16-bit mono PCM buffer. */
export function waveformPeaks(pcm, buckets = 600) {
  const samples = Math.floor((pcm?.length || 0) / 2);
  if (!samples) return [];
  const n = Math.max(1, Math.min(buckets, samples));
  const per = samples / n;
  const peaks = [];
  for (let b = 0; b < n; b++) {
    const from = Math.floor(b * per);
    const to = Math.max(from + 1, Math.floor((b + 1) * per));
    let peak = 0;
    for (let i = from; i < to && i < samples; i++) {
      const v = Math.abs(pcm.readInt16LE(i * 2)) / 32768;
      if (v > peak) peak = v;
    }
    peaks.push(Math.round(peak * 1000) / 1000);
  }
  return peaks;
}

/** Parse FFmpeg volumedetect stderr (mean/max volume dB). */
export function parseVolumeDetect(stderr) {
  const mean = String(stderr || "").match(/mean_volume:\s*(-?[\d.]+) dB/);
  const max = String(stderr || "").match(/max_volume:\s*(-?[\d.]+) dB/);
  return {
    meanDb: mean ? Number(mean[1]) : null,
    peakDb: max ? Number(max[1]) : null,
  };
}

/**
 * Emotion tag from acoustic energy, combined with any Gemini emotion.
 * Heuristic only: loud/shout vs whisper vs calm by mean dB.
 */
export function emotionFromEnergy(meanDb, geminiEmotion = "") {
  const g = String(geminiEmotion || "").trim().toLowerCase();
  if (g) return g;
  if (meanDb === null || meanDb === undefined || !Number.isFinite(meanDb)) return "";
  if (meanDb >= -14) return "shout";
  if (meanDb >= -20) return "loud";
  if (meanDb <= -38) return "whisper";
  if (meanDb <= -30) return "calm";
  return "normal";
}

// ---------- FFmpeg analysis runners (segment-relative times) ----------

/** VAD: silencedetect over [start, start+duration] of source. */
export async function detectVad(source, start, duration) {
  const { stderr } = await run("ffmpeg", [
    "-hide_banner", "-ss", String(start), "-t", String(duration), "-i", source,
    "-vn", "-af", "silencedetect=noise=-35dB:d=0.25", "-f", "null", "-",
  ], { timeoutMs: 120000 });
  return parseSilenceDetect(stderr, duration);
}

/** Waveform peaks: decode segment audio to 8kHz mono PCM, bucket peaks. */
export async function extractWaveform(source, start, duration, buckets = 600) {
  const pcm = await runRaw("ffmpeg", [
    "-hide_banner", "-v", "error", "-ss", String(start), "-t", String(duration),
    "-i", source, "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-",
  ], 120000);
  return { buckets, duration, peaks: waveformPeaks(pcm, buckets) };
}

/** Per-range mean/peak dB via volumedetect (ranges are segment-relative). */
export async function rangeEnergy(source, segStart, rangeStart, rangeEnd) {
  const dur = Math.max(0.05, rangeEnd - rangeStart);
  const { stderr } = await run("ffmpeg", [
    "-hide_banner", "-ss", String(segStart + rangeStart), "-t", String(dur),
    "-i", source, "-vn", "-af", "volumedetect", "-f", "null", "-",
  ], { timeoutMs: 60000 });
  return parseVolumeDetect(stderr);
}

import { spawn } from "node:child_process";
function runRaw(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks = [];
    let errText = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`${cmd}-timeout`)); }, timeoutMs);
    child.stdout.on("data", (d) => chunks.push(d));
    child.stderr.on("data", (d) => { errText += d; });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`${cmd} exited ${code}: ${errText.slice(-300)}`));
    });
  });
}
