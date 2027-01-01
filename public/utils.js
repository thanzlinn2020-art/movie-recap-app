// Shared pure helpers. Used by the browser app and by Node tests (ESM).

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.round(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatSrtTime(seconds) {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const ms = Math.round(safe * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const milli = ms % 1000;
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(milli, 3)}`;
}

const SENTENCE_END = /(?<=[။.!?…])\s+|\n+/u;

function hardSplit(text, maxChars) {
  const out = [];
  let rest = text.trim();
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf(" ", maxChars);
    if (cut < Math.floor(maxChars * 0.4)) cut = maxChars;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * Split a Burmese script into subtitle cues.
 * Sentence-aware first, then clause-aware, then length-capped.
 */
export function splitCues(text, maxChars = 42) {
  if (!text || !String(text).trim()) return [];
  const clean = String(text).replace(/\s+/g, " ").trim();
  const sentences = clean.split(SENTENCE_END).map((s) => s.trim()).filter(Boolean);
  const cues = [];
  for (const sentence of sentences) {
    if (sentence.length <= maxChars) {
      cues.push(sentence);
      continue;
    }
    const clauses = sentence.split(/(?<=[၊,;])\s*/u).map((s) => s.trim()).filter(Boolean);
    let buffer = "";
    for (const clause of clauses) {
      if (clause.length > maxChars) {
        if (buffer) { cues.push(buffer); buffer = ""; }
        cues.push(...hardSplit(clause, maxChars));
      } else if (!buffer) {
        buffer = clause;
      } else if ((buffer + " " + clause).length <= maxChars) {
        buffer = buffer + " " + clause;
      } else {
        cues.push(buffer);
        buffer = clause;
      }
    }
    if (buffer) cues.push(buffer);
  }
  return cues.filter(Boolean);
}

/**
 * Build a cue timeline. Timing is proportional to cue character count
 * across `durationSec`. This is an estimate, not forced alignment.
 */
export function cueTimeline(text, durationSec) {
  const cues = splitCues(text);
  if (!cues.length) return [];
  const duration = Number.isFinite(durationSec) && durationSec > 0
    ? durationSec
    : Math.max(2, cues.join("").length / 12); // rough Burmese reading pace
  const weights = cues.map((c) => Math.max(4, c.replace(/\s/g, "").length));
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  let cursor = 0;
  return cues.map((cue, i) => {
    const start = cursor;
    const end = i === cues.length - 1
      ? duration
      : cursor + (duration * weights[i]) / totalWeight;
    cursor = end;
    return { start, end, text: cue };
  });
}

export function buildSrt(text, durationSec) {
  const timeline = cueTimeline(text, durationSec);
  if (!timeline.length) return "";
  return timeline
    .map((cue, i) =>
      `${i + 1}\n${formatSrtTime(cue.start)} --> ${formatSrtTime(cue.end)}\n${cue.text}\n`)
    .join("\n");
}

/** Rough narration duration estimate from script length (seconds). */
export function estimateNarrationSeconds(text) {
  const chars = String(text || "").replace(/\s/g, "").length;
  return chars ? Math.max(2, chars / 12) : 0;
}

/** Encode mono Float32 samples as 16-bit PCM WAV bytes. */
export function encodeWav(samples, sampleRate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, samples.length * 2, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buffer);
}

export function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Decoded byte size of a base64 string, without decoding it. */
export function base64DecodedSize(b64) {
  if (typeof b64 !== "string" || !b64) return 0;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
