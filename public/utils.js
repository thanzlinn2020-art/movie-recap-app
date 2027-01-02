// Shared pure helpers. Used by the browser app and by Node tests (ESM).

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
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
  return buildSrtFromCues(cueTimeline(text, durationSec));
}

/** Build an SRT document from an explicit cue list [{start, end, text}]. */
export function buildSrtFromCues(cues) {
  if (!Array.isArray(cues) || !cues.length) return "";
  return cues
    .map((cue, i) =>
      `${i + 1}\n${formatSrtTime(cue.start)} --> ${formatSrtTime(cue.end)}\n${cue.text}\n`)
    .join("\n");
}

/**
 * Cue timeline anchored to real TTS chunk boundaries.
 * `chunks` is [{ text, duration }] in narration-file time: each chunk's cues
 * are distributed proportionally WITHIN that chunk only, and the chunk's
 * last cue ends exactly where the chunk's audio ends. Drift therefore can
 * never accumulate past one chunk, unlike whole-narration proportionality.
 */
export function cueTimelineFromChunks(chunks) {
  if (!Array.isArray(chunks) || !chunks.length) return [];
  const cues = [];
  let chunkStart = 0;
  for (const chunk of chunks) {
    const text = String(chunk?.text || "").trim();
    let duration = Number(chunk?.duration);
    if (!Number.isFinite(duration) || duration <= 0) {
      duration = estimateNarrationSeconds(text);
    }
    if (text && duration > 0) {
      // TTS chunks carry leading/trailing silence. When the real speech
      // bounds were measured, distribute cues inside the spoken window
      // only — spreading them across the silence makes subtitles run
      // progressively late within the chunk.
      let speechStart = Number(chunk?.speechStart);
      let speechEnd = Number(chunk?.speechEnd);
      if (!Number.isFinite(speechStart) || speechStart < 0 || speechStart >= duration) {
        speechStart = 0;
      }
      if (!Number.isFinite(speechEnd) || speechEnd <= speechStart || speechEnd > duration) {
        speechEnd = duration;
      }
      for (const cue of cueTimeline(text, speechEnd - speechStart)) {
        cues.push({
          start: chunkStart + speechStart + cue.start,
          end: chunkStart + speechStart + cue.end,
          text: cue.text,
        });
      }
    }
    chunkStart += Math.max(0, duration || 0);
  }
  return cues;
}

/**
 * Map cues from narration-file time to the effective playback timeline.
 * When the slider speed differs from the speed baked into the file, audio
 * plays at appliedRate = slider/baked, so a file time t is heard at
 * t * baked/slider. `factor` is that baked/slider ratio (1 = no change).
 */
export function scaleCues(cues, factor) {
  const f = Number.isFinite(factor) && factor > 0 ? factor : 1;
  if (!Array.isArray(cues)) return [];
  if (f === 1) return cues.map((c) => ({ ...c }));
  return cues.map((c) => ({ start: c.start * f, end: c.end * f, text: c.text }));
}

/**
 * Shift every cue by `offsetSec` (manual fine-tune, −2..+2 s).
 * Starts clamp at 0; every cue keeps a positive duration and cues stay
 * sorted without overlaps.
 */
export function applyCueOffset(cues, offsetSec) {
  const offset = clamp(Number(offsetSec) || 0, -2, 2);
  if (!Array.isArray(cues) || !cues.length) return [];
  const shifted = cues.map((c) => ({
    start: Math.max(0, c.start + offset),
    end: Math.max(0, c.end + offset),
    text: c.text,
  }));
  for (let i = 0; i < shifted.length; i++) {
    if (shifted[i].end <= shifted[i].start) {
      shifted[i].end = shifted[i].start + 0.1;
    }
    if (i > 0 && shifted[i].start < shifted[i - 1].end) {
      // A negative offset squeezed early cues against 0 — keep order.
      shifted[i].start = shifted[i - 1].end;
      if (shifted[i].end <= shifted[i].start) {
        shifted[i].end = shifted[i].start + 0.1;
      }
    }
  }
  return shifted;
}

/**
 * Normalize text for alignment matching: keep letters, numbers and combining
 * marks (Burmese vowel signs are marks), drop spaces/punctuation/symbols,
 * lowercase Latin. Returns an array of code points.
 */
export function normalizeAlignChars(text) {
  return [...String(text || "").toLowerCase().replace(/[^\p{L}\p{N}\p{M}]/gu, "")];
}

const ALIGN_LOOKAHEAD = 60;

/**
 * Align script cues to transcribed word timestamps.
 * `words` is [{ text, start, end }] in seconds (narration-file time).
 * The script's normalized character stream is matched sequentially against
 * the transcript's; each cue takes the time span of its matched characters.
 * Returns { cues, matchRatio } or null when the transcript matches too
 * little of the script (e.g. garbled/romanized Burmese) to trust — callers
 * must then fall back to chunk/proportional timing.
 */
export function alignCuesToWords(script, words, options = {}) {
  const minMatchRatio = options.minMatchRatio ?? 0.4;
  const duration = Number(options.duration) || 0;
  const cueTexts = splitCues(script);
  if (!cueTexts.length || !Array.isArray(words) || !words.length) return null;

  // Script char stream, remembering which cue each char belongs to.
  const scriptChars = [];
  const scriptCue = [];
  cueTexts.forEach((text, cueIndex) => {
    for (const ch of normalizeAlignChars(text)) {
      scriptChars.push(ch);
      scriptCue.push(cueIndex);
    }
  });
  if (!scriptChars.length) return null;

  // Transcript char stream with an interpolated time per character.
  const sortedWords = words
    .filter((w) => w && Number.isFinite(w.start) && Number.isFinite(w.end))
    .slice()
    .sort((a, b) => a.start - b.start);
  const heardChars = [];
  const heardStart = [];
  const heardEnd = [];
  for (const word of sortedWords) {
    const chars = normalizeAlignChars(word.text);
    if (!chars.length) continue;
    const span = Math.max(0, word.end - word.start);
    chars.forEach((ch, i) => {
      heardChars.push(ch);
      heardStart.push(word.start + (span * i) / chars.length);
      heardEnd.push(word.start + (span * (i + 1)) / chars.length);
    });
  }
  if (!heardChars.length) return null;

  // Longest-common-subsequence alignment of the two char streams.
  // Greedy matching derails when a whole sentence is misheard (it finds a
  // stray matching char far ahead); LCS keeps the best global alignment.
  // Full DP is fine for a part's narration (~2–3k chars); beyond the cap
  // we fall back to bounded-lookahead sequential matching.
  const matchedAt = new Array(scriptChars.length).fill(-1);
  let matched = 0;
  const n = scriptChars.length;
  const m = heardChars.length;
  if ((n + 1) * (m + 1) <= 12_000_000) {
    const dp = new Uint16Array((n + 1) * (m + 1));
    for (let a = 1; a <= n; a++) {
      const row = a * (m + 1);
      const prev = (a - 1) * (m + 1);
      const sc = scriptChars[a - 1];
      for (let b = 1; b <= m; b++) {
        dp[row + b] = sc === heardChars[b - 1]
          ? dp[prev + b - 1] + 1
          : Math.max(dp[prev + b], dp[row + b - 1]);
      }
    }
    let a = n;
    let b = m;
    while (a > 0 && b > 0) {
      if (
        scriptChars[a - 1] === heardChars[b - 1] &&
        dp[a * (m + 1) + b] === dp[(a - 1) * (m + 1) + b - 1] + 1
      ) {
        matchedAt[a - 1] = b - 1;
        matched++;
        a--;
        b--;
      } else if (dp[(a - 1) * (m + 1) + b] >= dp[a * (m + 1) + b - 1]) {
        a--;
      } else {
        b--;
      }
    }
  } else {
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (scriptChars[i] === heardChars[j]) {
        matchedAt[i] = j;
        matched++;
        i++;
        j++;
        continue;
      }
      let skipHeard = -1;
      for (let k = 1; k <= ALIGN_LOOKAHEAD && j + k < m; k++) {
        if (heardChars[j + k] === scriptChars[i]) { skipHeard = k; break; }
      }
      let skipScript = -1;
      for (let k = 1; k <= ALIGN_LOOKAHEAD && i + k < n; k++) {
        if (scriptChars[i + k] === heardChars[j]) { skipScript = k; break; }
      }
      if (skipHeard === -1 && skipScript === -1) {
        i++;
        j++;
      } else if (skipScript === -1 || (skipHeard !== -1 && skipHeard <= skipScript)) {
        j += skipHeard;
      } else {
        i += skipScript;
      }
    }
  }
  const matchRatio = matched / scriptChars.length;
  if (matchRatio < minMatchRatio) return null;

  // Raw span per cue from its matched characters.
  const raw = cueTexts.map(() => null);
  for (let s = 0; s < scriptChars.length; s++) {
    const h = matchedAt[s];
    if (h < 0) continue;
    const cueIndex = scriptCue[s];
    if (!raw[cueIndex]) {
      raw[cueIndex] = { start: heardStart[h], end: heardEnd[h] };
    } else {
      raw[cueIndex].end = Math.max(raw[cueIndex].end, heardEnd[h]);
    }
  }

  // Fill unmatched cues by interpolation between matched neighbours.
  const total = duration > 0
    ? duration
    : Math.max(...sortedWords.map((w) => w.end), 0);
  const cues = cueTexts.map((text, cueIndex) => ({ text, start: null, end: null }));
  let prevEnd = 0;
  for (let c = 0; c < cues.length; c++) {
    if (raw[c]) {
      cues[c].start = Math.max(prevEnd, raw[c].start);
      cues[c].end = Math.max(cues[c].start, raw[c].end);
      prevEnd = cues[c].end;
    }
  }
  // Leading unmatched cues share the time before the first matched cue.
  const firstMatched = raw.findIndex(Boolean);
  if (firstMatched > 0) {
    const boundary = cues[firstMatched].start;
    for (let c = 0; c < firstMatched; c++) {
      cues[c].start = (boundary * c) / firstMatched;
      cues[c].end = (boundary * (c + 1)) / firstMatched;
    }
  }
  // Interior/trailing unmatched cues share the gap to the next matched cue
  // (or to the end of the narration).
  for (let c = 0; c < cues.length; c++) {
    if (cues[c].start !== null) continue;
    let next = c;
    while (next < cues.length && cues[next].start === null) next++;
    const gapStart = c > 0 ? cues[c - 1].end : 0;
    const gapEnd = next < cues.length ? cues[next].start : Math.max(total, gapStart);
    const count = next - c;
    for (let k = 0; k < count; k++) {
      cues[c + k].start = gapStart + ((gapEnd - gapStart) * k) / count;
      cues[c + k].end = gapStart + ((gapEnd - gapStart) * (k + 1)) / count;
    }
    c = next - 1;
  }

  // Enforce sorted, non-overlapping cues with a minimum on-screen time
  // (capped by the next cue's start when cues are dense).
  for (let c = 0; c < cues.length; c++) {
    if (c > 0 && cues[c].start < cues[c - 1].end) cues[c].start = cues[c - 1].end;
    const nextStart = c + 1 < cues.length ? cues[c + 1].start : Infinity;
    cues[c].end = Math.min(
      Math.max(cues[c].end, cues[c].start + 0.8),
      Math.max(cues[c].start + 0.1, nextStart),
    );
    if (total > 0) cues[c].end = Math.min(cues[c].end, Math.max(total, cues[c].start + 0.1));
  }
  return { cues, matchRatio };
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

/**
 * Split a long script into TTS-sized chunks at sentence boundaries.
 * Each chunk is at most maxChars; very long sentences are hard-split.
 */
export function splitTextChunks(text, maxChars = 1200) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const sentences = clean.split(SENTENCE_END).map((s) => s.trim()).filter(Boolean);
  const chunks = [];
  let buffer = "";
  const flush = () => { if (buffer) { chunks.push(buffer); buffer = ""; } };
  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      flush();
      chunks.push(...hardSplit(sentence, maxChars));
    } else if (!buffer) {
      buffer = sentence;
    } else if ((buffer + " " + sentence).length <= maxChars) {
      buffer = buffer + " " + sentence;
    } else {
      flush();
      buffer = sentence;
    }
  }
  flush();
  return chunks;
}

/** Parse a PCM WAV buffer's format and data-chunk location. */
export function parseWav(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 44) throw new Error("wav-too-small");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset) => String.fromCharCode(...bytes.slice(offset, offset + 4));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not-wav");
  let offset = 12;
  let format = null;
  while (offset + 8 <= bytes.length) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      format = {
        audioFormat: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bitsPerSample: view.getUint16(body + 14, true),
      };
    } else if (id === "data") {
      if (!format) throw new Error("wav-no-fmt");
      return {
        ...format,
        dataStart: body,
        dataLength: Math.min(size, bytes.length - body),
      };
    }
    offset = body + size + (size % 2);
  }
  throw new Error("wav-no-data");
}

/**
 * Concatenate same-format PCM WAV buffers into one WAV (Uint8Array).
 * Used to join per-chunk TTS results into a single narration file.
 */
export function concatWavBuffers(buffers) {
  if (!buffers?.length) throw new Error("no-wav-buffers");
  const parts = buffers.map((b) => {
    const bytes = b instanceof Uint8Array ? b : new Uint8Array(b);
    return { bytes, info: parseWav(bytes) };
  });
  const first = parts[0].info;
  for (const { info } of parts) {
    if (
      info.sampleRate !== first.sampleRate ||
      info.channels !== first.channels ||
      info.bitsPerSample !== first.bitsPerSample ||
      info.audioFormat !== first.audioFormat
    ) {
      throw new Error("wav-format-mismatch");
    }
  }
  const totalData = parts.reduce((sum, p) => sum + p.info.dataLength, 0);
  const out = new Uint8Array(44 + totalData);
  const view = new DataView(out.buffer);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  const blockAlign = first.channels * (first.bitsPerSample / 8);
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + totalData, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, first.audioFormat, true);
  view.setUint16(22, first.channels, true);
  view.setUint32(24, first.sampleRate, true);
  view.setUint32(28, first.sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, first.bitsPerSample, true);
  writeStr(36, "data");
  view.setUint32(40, totalData, true);
  let cursor = 44;
  for (const { bytes, info } of parts) {
    out.set(bytes.subarray(info.dataStart, info.dataStart + info.dataLength), cursor);
    cursor += info.dataLength;
  }
  return out;
}

/** Concatenate WAV Blobs (e.g. TTS chunks) into one audio/wav Blob. */
export async function concatWavBlobs(blobs) {
  if (!blobs?.length) throw new Error("no-wav-blobs");
  if (blobs.length === 1) return blobs[0];
  const buffers = [];
  for (const blob of blobs) buffers.push(new Uint8Array(await blob.arrayBuffer()));
  return new Blob([concatWavBuffers(buffers)], { type: "audio/wav" });
}

/**
 * Colour filters: single source of truth. The same CSS filter string is used
 * for the preview element, the export canvas and the thumbnail canvas, so
 * what the user sees is what gets rendered.
 */
export const FILTERS = {
  original: "none",
  warm: "sepia(0.35) saturate(1.3) hue-rotate(-8deg) brightness(1.05)",
  cinematic: "contrast(1.15) saturate(0.85) brightness(0.95)",
  bw: "grayscale(1)",
  vivid: "saturate(1.6) contrast(1.12) brightness(1.04)",
  cool: "saturate(1.1) hue-rotate(12deg) brightness(1.02) contrast(1.05)",
  vintage: "sepia(0.55) contrast(0.92) brightness(1.06) saturate(0.8)",
  bright: "brightness(1.18) contrast(0.98) saturate(1.08)",
  moody: "brightness(0.82) contrast(1.22) saturate(0.82)",
  rose: "sepia(0.28) hue-rotate(-18deg) saturate(1.35) brightness(1.06)",
  tealOrange: "contrast(1.18) saturate(1.28) hue-rotate(-6deg) brightness(1.0)",
};

/**
 * Effective narration duration after speed adjustment.
 * `sliderSpeed` is the user's chosen speed; `bakedSpeed` is the speed already
 * baked into the audio file at generation time (Edge/Gemini TTS), or 1 for an
 * uploaded narration. Only the ratio slider/baked is applied on top, so speed
 * is never double-applied.
 */
export function effectiveDuration(duration, sliderSpeed, bakedSpeed = 1) {
  const d = Number(duration) || 0;
  const slider = clamp(Number(sliderSpeed) || 1, 0.7, 1.5);
  const baked = clamp(Number(bakedSpeed) || 1, 0.7, 1.5);
  return d > 0 ? (d * baked) / slider : 0;
}

/** Playback rate to apply on top of the baked-in speed. */
export function appliedPlaybackRate(sliderSpeed, bakedSpeed = 1) {
  const slider = clamp(Number(sliderSpeed) || 1, 0.7, 1.5);
  const baked = clamp(Number(bakedSpeed) || 1, 0.7, 1.5);
  return slider / baked;
}

/**
 * Speed that makes the narration fit the clip/segment duration.
 * Rounded to the slider's 0.05 step and clamped to 0.70–1.50.
 */
export function autoFitSpeed(narrationDuration, clipDuration, bakedSpeed = 1) {
  const narration = Number(narrationDuration) || 0;
  const clip = Number(clipDuration) || 0;
  if (narration <= 0 || clip <= 0) return 1;
  const baked = clamp(Number(bakedSpeed) || 1, 0.7, 1.5);
  const raw = (baked * narration) / clip;
  return Math.round(clamp(Math.round(raw / 0.05) * 0.05, 0.7, 1.5) * 100) / 100;
}

/**
 * Clamp a dragged subtitle centre (normalized 0–1 coordinates) so the
 * subtitle box stays inside the video frame.
 */
export function clampSubtitlePos(pos) {
  const x = Number(pos?.x);
  const y = Number(pos?.y);
  return {
    x: clamp(Number.isFinite(x) ? x : 0.5, 0.08, 0.92),
    y: clamp(Number.isFinite(y) ? y : 0.9, 0.05, 0.95),
  };
}

/** Number of parts a video of `duration` seconds makes at `segmentSeconds` each. */
export function segmentCount(duration, segmentSeconds) {
  const d = Number(duration) || 0;
  const len = Number(segmentSeconds) || 60;
  if (d <= 0 || len <= 0) return 1;
  return Math.max(1, Math.ceil(d / len));
}

/**
 * Split a segment duration into consecutive audio chunk ranges of at most
 * `maxChunkSeconds` each, so each WAV upload stays under the server body cap.
 * Returns [{ start, end, duration }] in seconds, relative to the segment.
 */
export function audioChunkRanges(duration, maxChunkSeconds = 55) {
  const d = Number(duration) || 0;
  const max = Number(maxChunkSeconds) || 55;
  if (d <= 0 || max <= 0) return [];
  const ranges = [];
  for (let start = 0; start < d; start += max) {
    const end = Math.min(d, start + max);
    ranges.push({ start, end, duration: end - start });
  }
  return ranges;
}

/**
 * Split rendered mono samples into chunk views of at most
 * `maxChunkSeconds` each (same boundaries as audioChunkRanges).
 */
export function splitSamples(samples, sampleRate, maxChunkSeconds = 55) {
  if (!samples?.length || !sampleRate) return [];
  const duration = samples.length / sampleRate;
  return audioChunkRanges(duration, maxChunkSeconds).map((range) => ({
    ...range,
    samples: samples.subarray(
      Math.floor(range.start * sampleRate),
      Math.min(samples.length, Math.ceil(range.end * sampleRate)),
    ),
  }));
}

/** Still frames to extract for a segment: ~8 per minute, capped at 16. */
export function frameCountForSegment(duration) {
  const d = Number(duration) || 0;
  if (d <= 60) return clamp(Math.round(d / 5), 1, 8);
  return clamp(Math.ceil(d / 60) * 8, 1, 16);
}

/** Frames whose timestamp falls inside an audio chunk range. */
export function framesForChunk(frames, range) {
  if (!Array.isArray(frames) || !range) return [];
  return frames.filter(
    (f) => Number(f?.at) >= range.start && Number(f?.at) < range.end,
  );
}

/**
 * Concatenate same-format MP3 buffers by byte concatenation. MP3 is a frame
 * stream, so joining complete same-format files this way plays correctly in
 * browsers and editors.
 */
export function concatMp3Buffers(buffers) {
  if (!buffers?.length) throw new Error("no-mp3-buffers");
  const parts = buffers.map((b) => (b instanceof Uint8Array ? b : new Uint8Array(b)));
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

/**
 * Concatenate TTS chunk Blobs into one narration Blob.
 * MP3 chunks (Edge voices) join by bytes; WAV chunks (Gemini) join by PCM.
 */
export async function concatAudioBlobs(blobs) {
  if (!blobs?.length) throw new Error("no-audio-blobs");
  if (blobs.length === 1) return blobs[0];
  const type = blobs[0].type || "";
  if (type.includes("mpeg") || type.includes("mp3")) {
    const buffers = [];
    for (const blob of blobs) buffers.push(new Uint8Array(await blob.arrayBuffer()));
    return new Blob([concatMp3Buffers(buffers)], { type: "audio/mpeg" });
  }
  return concatWavBlobs(blobs);
}

/** Snap a subtitle centre to the frame centre lines when close (for dragging). */
export function snapSubtitlePos(pos, threshold = 0.02) {
  const p = clampSubtitlePos(pos);
  return {
    x: Math.abs(p.x - 0.5) <= threshold ? 0.5 : p.x,
    y: Math.abs(p.y - 0.5) <= threshold ? 0.5 : p.y,
    snappedX: Math.abs(p.x - 0.5) <= threshold,
    snappedY: Math.abs(p.y - 0.5) <= threshold,
  };
}

/**
 * Turn an uploaded font file name into a safe display label and a unique
 * CSS font-family name. The family is ASCII-only so canvas/CSS quoting is
 * always safe, even when the file name is Burmese.
 */
export function fontFamilyFromFileName(fileName, suffix = "") {
  const raw = String(fileName || "font").split(/[\\/]/).pop() || "font";
  const base = raw.replace(/\.(ttf|otf|woff2?|TTF|OTF|WOFF2?)$/, "");
  const label = base
    .replace(/[_-]+/g, " ")
    .replace(/["'\\<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40) || "ကိုယ်ပိုင် font";
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  let hash = 0;
  for (const ch of raw) hash = ((hash * 31) + ch.codePointAt(0)) >>> 0;
  const unique = String(suffix || hash.toString(36)).replace(/[^a-zA-Z0-9-]/g, "");
  return {
    label,
    family: `CustomFont-${slug || "font"}-${unique}`,
  };
}

/** True when a file name has a supported font extension. */
export function isSupportedFontFile(fileName) {
  return /\.(ttf|otf|woff|woff2)$/i.test(String(fileName || ""));
}

/**
 * Latest-wins token guard for async work: starting a new run (or
 * invalidating) makes every earlier token stale, so a slow background
 * job can never overwrite newer state.
 */
export function createLatestToken() {
  let current = 0;
  return {
    next() { current += 1; return current; },
    invalidate() { current += 1; },
    isCurrent(token) { return token === current; },
  };
}

/**
 * Output framing: aspect presets, background-blur fill and crop.
 * Modes: "blur" (fit inside, blurred copy fills the background),
 * "crop" (fill the frame, overflow cropped), "bars" (fit, black bars).
 */
export const FRAMING_ASPECTS = ["original", "9:16", "16:9", "1:1", "4:5"];
export const FRAMING_MODES = ["blur", "crop", "bars"];

const ASPECT_SIZES = {
  "9:16": [720, 1280],
  "16:9": [1280, 720],
  "1:1": [1080, 1080],
  "4:5": [1080, 1350],
};

/**
 * Export pixel size for an aspect preset. "original" keeps the source
 * aspect with the long edge capped at 1280; all sizes are even.
 */
export function outputSizeForAspect(aspect, srcW, srcH) {
  const preset = ASPECT_SIZES[aspect];
  if (preset) return { w: preset[0], h: preset[1] };
  const w0 = Number(srcW) > 0 ? Number(srcW) : 720;
  const h0 = Number(srcH) > 0 ? Number(srcH) : 1280;
  const scale = Math.min(1, 1280 / Math.max(w0, h0));
  return {
    w: Math.max(2, Math.round((w0 * scale) / 2) * 2),
    h: Math.max(2, Math.round((h0 * scale) / 2) * 2),
  };
}

/**
 * Framing math for drawing a srcW×srcH frame into an outW×outH output.
 * `zoom` 1–2.5 scales the foreground; `panX`/`panY` −1..1 position it
 * (0 = centred, ±1 = pushed fully to that side within the slack/overflow).
 * Returns { mode, zoom, panX, panY, bg, fg, source } where bg/fg are
 * destination rects {dx, dy, dw, dh} in output pixels (bg only in blur
 * mode, oversized so the blur has no hard edges) and source is the
 * visible region of the original frame {x, y, w, h} in source pixels.
 */
export function computeFraming(srcW, srcH, outW, outH, mode = "crop", zoom = 1, panX = 0, panY = 0) {
  const sw = Number(srcW) > 0 ? Number(srcW) : 16;
  const sh = Number(srcH) > 0 ? Number(srcH) : 9;
  const ow = Number(outW) > 0 ? Number(outW) : 720;
  const oh = Number(outH) > 0 ? Number(outH) : 1280;
  const m = FRAMING_MODES.includes(mode) ? mode : "crop";
  const z = clamp(Number(zoom) || 1, 1, 2.5);
  const px = clamp(Number(panX) || 0, -1, 1);
  const py = clamp(Number(panY) || 0, -1, 1);

  const baseScale = m === "crop"
    ? Math.max(ow / sw, oh / sh) // cover
    : Math.min(ow / sw, oh / sh); // contain (blur / bars)
  const dw = sw * baseScale * z;
  const dh = sh * baseScale * z;
  // One formula for fit and overflow: pan slides within |slack| either way.
  const dx = (ow - dw) / 2 + (px * Math.abs(ow - dw)) / 2;
  const dy = (oh - dh) / 2 + (py * Math.abs(oh - dh)) / 2;
  const fg = { dx, dy, dw, dh };

  let bg = null;
  if (m === "blur") {
    // Cover the frame, then oversize 15% so blurred edges stay covered.
    const bgScale = Math.max(ow / sw, oh / sh) * 1.15;
    const bw = sw * bgScale;
    const bh = sh * bgScale;
    bg = { dx: (ow - bw) / 2, dy: (oh - bh) / 2, dw: bw, dh: bh };
  }

  // Visible part of the source frame inside the output.
  const sx = clamp(((0 - dx) / dw) * sw, 0, sw);
  const sy = clamp(((0 - dy) / dh) * sh, 0, sh);
  const ex = clamp(((ow - dx) / dw) * sw, 0, sw);
  const ey = clamp(((oh - dy) / dh) * sh, 0, sh);
  const source = { x: sx, y: sy, w: Math.max(0, ex - sx), h: Math.max(0, ey - sy) };

  return { mode: m, zoom: z, panX: px, panY: py, bg, fg, source };
}

/**
 * Find where speech actually starts/ends in decoded samples, ignoring
 * leading/trailing silence. Returns { start, end } in seconds, or null
 * when nothing rises above the noise threshold. Uses 20 ms RMS windows
 * with a threshold relative to the loudest window.
 */
export function speechBounds(samples, sampleRate) {
  if (!samples?.length || !(sampleRate > 0)) return null;
  const win = Math.max(1, Math.round(sampleRate * 0.02));
  const windows = Math.floor(samples.length / win);
  if (!windows) return null;
  const rms = new Float32Array(windows);
  let peak = 0;
  for (let w = 0; w < windows; w++) {
    let sum = 0;
    const base = w * win;
    for (let i = 0; i < win; i++) {
      const v = samples[base + i] || 0;
      sum += v * v;
    }
    rms[w] = Math.sqrt(sum / win);
    if (rms[w] > peak) peak = rms[w];
  }
  if (peak <= 0) return null;
  const threshold = Math.max(0.004, peak * 0.06);
  let first = -1;
  let last = -1;
  for (let w = 0; w < windows; w++) {
    if (rms[w] >= threshold) {
      if (first < 0) first = w;
      last = w;
    }
  }
  if (first < 0) return null;
  return {
    start: (first * win) / sampleRate,
    end: Math.min(samples.length, (last + 1) * win) / sampleRate,
  };
}

/**
 * Time-anchored script lines: "[0:07] text". The script generator stamps
 * each line with when it should start so narration/subtitles land on the
 * scene they describe instead of drifting across the whole segment.
 * Returns [{ start, text }] or null when the script is not timed.
 */
export function parseTimedScript(text) {
  const lines = String(text || "").split(/\n+/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const out = [];
  for (const line of lines) {
    const m = line.match(/^\[(\d{1,3}):([0-5]\d)(?:\.(\d))?\]\s*(.+)$/);
    if (!m) return null;
    const start = Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(m[3]) / 10 : 0);
    if (out.length && start <= out[out.length - 1].start) return null;
    out.push({ start, text: m[4].trim() });
  }
  return out.length >= 2 ? out : null;
}

export function stripTimedScript(text) {
  return String(text || "")
    .replace(/^\s*\[\d{1,3}:[0-5]\d(?:\.\d)?\]\s*/gm, "")
    .trim();
}

/**
 * Cues for time-anchored narration segments [{ start, text, duration }]:
 * each segment's cues live inside its own window (its measured speech
 * duration, capped at the next segment's start), so a subtitle can never
 * wander into a different scene.
 */
export function timedSegmentCues(segments) {
  if (!Array.isArray(segments) || !segments.length) return [];
  const cues = [];
  segments.forEach((seg, i) => {
    const start = Math.max(0, Number(seg?.start) || 0);
    const nextStart = i + 1 < segments.length
      ? Math.max(start, Number(segments[i + 1]?.start) || start)
      : Infinity;
    let duration = Number(seg?.duration);
    if (!Number.isFinite(duration) || duration <= 0) {
      duration = Number.isFinite(nextStart) ? nextStart - start : 4;
    }
    duration = Math.min(duration, Math.max(0.5, nextStart - start));
    for (const cue of cueTimeline(String(seg?.text || ""), duration)) {
      cues.push({ start: start + cue.start, end: start + cue.end, text: cue.text });
    }
  });
  return cues;
}

/**
 * Checklist states for the easy one-tap Generate flow.
 * activeIndex = step currently running (total = all done).
 * failedIndex >= 0 marks that step as error, earlier steps done,
 * later steps still waiting.
 * Returns an array of "waiting" | "active" | "done" | "error".
 */
export function easyStepStates(total, activeIndex, failedIndex = -1) {
  const count = Math.max(0, Math.floor(Number(total) || 0));
  return Array.from({ length: count }, (_, i) => {
    if (failedIndex >= 0) {
      if (i < failedIndex) return "done";
      if (i === failedIndex) return "error";
      return "waiting";
    }
    if (activeIndex >= count) return "done";
    if (i < activeIndex) return "done";
    if (i === activeIndex) return "active";
    return "waiting";
  });
}

/** Seconds -> "m:ss" (with .d when there is a tenth), for script lines. */
export function formatScriptTime(seconds) {
  const total = Math.max(0, Number(seconds) || 0);
  const m = Math.floor(total / 60);
  const sec = total - m * 60;
  const whole = Math.floor(sec);
  const tenth = Math.round((sec - whole) * 10);
  const secText = tenth > 0
    ? `${String(whole).padStart(2, "0")}.${tenth}`
    : String(whole).padStart(2, "0");
  return `${m}:${secText}`;
}

/** "m:ss" / "m:ss.d" -> seconds, or null when unparseable. */
export function parseScriptTime(text) {
  const m = String(text || "").trim().match(/^(\d{1,3}):([0-5]\d)(?:\.(\d))?$/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(m[3]) / 10 : 0);
}

/**
 * Build a timestamped script from edited lines [{ start, text }]:
 * blank lines dropped, sorted by start, and times nudged so they are
 * strictly increasing (parseTimedScript rejects equal/out-of-order).
 */
export function buildTimedScript(lines) {
  const clean = (Array.isArray(lines) ? lines : [])
    .map((l) => ({
      start: Math.max(0, Number(l?.start) || 0),
      text: String(l?.text || "").trim(),
    }))
    .filter((l) => l.text)
    .sort((a, b) => a.start - b.start);
  let prev = -Infinity;
  return clean.map((l) => {
    const start = Math.max(l.start, prev + 0.1);
    prev = start;
    return `[${formatScriptTime(start)}] ${l.text}`;
  }).join("\n");
}

/**
 * Scene-cut detection from luma samples [{ at, luma }] (mean brightness
 * 0..1, sampled in time order). A cut is where brightness jumps sharply
 * between consecutive samples. Returns cut times (seconds), min gap 2 s.
 */
export function detectSceneCuts(samples, threshold = 0.18) {
  if (!Array.isArray(samples) || samples.length < 2) return [];
  const cuts = [];
  for (let i = 1; i < samples.length; i++) {
    const prev = Number(samples[i - 1]?.luma), cur = Number(samples[i]?.luma);
    const at = Number(samples[i]?.at);
    if (!Number.isFinite(prev) || !Number.isFinite(cur) || !Number.isFinite(at)) continue;
    if (Math.abs(cur - prev) >= threshold &&
        (!cuts.length || at - cuts[cuts.length - 1] >= 2)) cuts.push(at);
  }
  return cuts;
}

/**
 * Snap timed narration lines [{ start, text }] to nearby scene cuts so a
 * line starts on its scene instead of mid-shot. Only moves a start when a
 * cut is within `window` seconds; keeps starts strictly increasing and
 * never moves the first line away from ~0.
 */
export function snapToSceneCuts(lines, cuts, window = 2.5) {
  if (!Array.isArray(lines) || !lines.length) return [];
  const sortedCuts = (Array.isArray(cuts) ? cuts : [])
    .map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  let prev = -Infinity;
  return lines.map((line, i) => {
    let start = Math.max(0, Number(line?.start) || 0);
    if (i > 0 && sortedCuts.length) {
      let best = null, bestDist = Infinity;
      for (const cut of sortedCuts) {
        const d = Math.abs(cut - start);
        if (d < bestDist) { bestDist = d; best = cut; }
      }
      if (best !== null && bestDist <= window) start = best;
    }
    start = Math.max(start, prev + 0.5);
    prev = start;
    return { ...line, start: Math.round(start * 10) / 10 };
  });
}

/** Subtitle style presets for the easy panel. */
export const SUBTITLE_PRESETS = {
  plain: { color: "#ffffff", sizeScale: 1, background: false, outline: true },
  yellow: { color: "#ffe45e", sizeScale: 1.1, background: false, outline: true },
  bigwhite: { color: "#ffffff", sizeScale: 1.35, background: true, outline: true },
};
export function subtitlePreset(name) {
  return { ...(SUBTITLE_PRESETS[name] || SUBTITLE_PRESETS.plain) };
}

/**
 * Per-line fit (Recat-style): playback rate for one narration segment so
 * its speech fits the scene window. Speeds up at most `maxBoost` (1.6x)
 * relative to the base rate; never slows below base.
 */
export function fitSegmentRate(speechSeconds, availableSeconds, baseRate = 1, maxBoost = 1.6) {
  const base = Number(baseRate) > 0 ? Number(baseRate) : 1;
  const speech = Number(speechSeconds), avail = Number(availableSeconds);
  if (!Number.isFinite(speech) || speech <= 0) return base;
  if (!Number.isFinite(avail) || avail <= 0 || speech <= avail) return base;
  return base * Math.min(speech / avail, Math.max(1, Number(maxBoost) || 1.6));
}
