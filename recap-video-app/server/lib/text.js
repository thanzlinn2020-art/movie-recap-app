// Script parsing, phonetic TTS conversion, SRT building. Pure functions (unit-tested).

export function stamp(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function parseStamp(str) {
  const m = String(str).trim().match(/^(?:(\d+):)?([0-5]?\d)(?:\.(\d+))?$/);
  if (!m) return null;
  return Number(m[1] || 0) * 60 + Number(m[2]) + Number(`0.${m[3] || 0}`);
}

/**
 * Parse a timestamped script into lines: [{time, text}].
 * Accepts "[0:04] text", "0:04 text", "00:00:04,000 --> ..." SRT-ish, or plain
 * lines (auto-spaced every `autoGap` seconds starting at 0).
 */
export function parseScript(input, { autoGap = 4, maxTime = Infinity } = {}) {
  const rawLines = String(input || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => !/^\d+$/.test(l)); // SRT index numbers
  const lines = [];
  let auto = 0;
  for (const raw of rawLines) {
    let time = null;
    let text = raw;
    let m = raw.match(/^\[(\d{1,3}:[0-5]\d(?:\.\d+)?)\]\s*(.*)$/);
    if (m) { time = parseStamp(m[1]); text = m[2]; }
    if (time === null) {
      m = raw.match(/^(\d{1,2}):([0-5]\d):([0-5]\d)[,.]\d+\s*-->\s*\S+\s*(.*)$/);
      if (m) { time = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]); text = m[4]; }
    }
    if (time === null) {
      m = raw.match(/^(\d{1,3}:[0-5]\d(?:\.\d+)?)\s*[-–—:]?\s+(.*)$/);
      if (m) { time = parseStamp(m[1]); text = m[2]; }
    }
    text = String(text || "").trim();
    if (!text) continue;
    if (time === null) { time = auto; }
    auto = time + autoGap;
    if (time > maxTime) continue;
    lines.push({ time: Math.round(time * 10) / 10, text });
  }
  lines.sort((a, b) => a.time - b.time);
  return lines;
}

export function linesToScript(lines) {
  return lines.map((l) => `[${stamp(l.time)}] ${l.text}`).join("\n");
}

// Phonetic pronunciation spelling for Burmese TTS (meaning never changes).
// Applied ONLY to voice generation; the editor/subtitles keep clean spelling.
const PHONETIC_MAP = [
  ["ကျွန်တော်တို့", "ကျနော်ဒို့"],
  ["ကျွန်တော်", "ကျနော်"],
  ["ကျွန်မတို့", "ကျမဒို့"],
  ["ကျွန်မ", "ကျမ"],
  ["မိတ်ဆွေတို့", "မိတ်ဆွေဒို့"],
  ["သူတို့", "သူဒို့"],
  ["ငါတို့", "ငါဒို့"],
  ["မင်းတို့", "မင်းဒို့"],
  ["ခင်ဗျားတို့", "ခင်ဗျားဒို့"],
  ["တို့", "ဒို့"],
  ["သည်", "တယ်"], // only sentence-final-ish; handled below more carefully
];

export function toPhonetic(text) {
  let out = String(text || "");
  // Remove speaker labels like (N), [N], မောင်လှ: at line start — never spoken.
  out = out.replace(/^\s*[\[(][^\])]{1,12}[\])]\s*/, "");
  for (const [from, to] of PHONETIC_MAP.slice(0, -1)) {
    out = out.split(from).join(to);
  }
  // သည် -> တယ် only when it ends a clause (before ၊/။/space+end), not inside words.
  out = out.replace(/သည်(?=[။၊\s]*$)/g, "တယ်");
  // Pause marks for TTS: ၊ short -> , ; ။ long -> !
  out = out.replace(/၊/g, ",").replace(/။/g, "!");
  out = out.replace(/\s+/g, " ").trim();
  if (out && !/[!,;…]$/.test(out)) out += "!";
  return out;
}

function srtTime(seconds) {
  const ms = Math.round(Math.max(0, seconds) * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const milli = ms % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(milli).padStart(3, "0")}`;
}

/** Build SRT from script lines; each cue ends at next line or +4s, capped at duration. */
export function buildSrt(lines, duration = Infinity) {
  const sorted = [...lines].sort((a, b) => a.time - b.time);
  return sorted
    .map((line, i) => {
      const next = sorted[i + 1]?.time ?? (Number.isFinite(duration) ? duration : line.time + 4);
      // Translated lines carry the utterance's exact end; respect it.
      const ownEnd = Number(line.end) > line.time ? Number(line.end) : next;
      const end = Math.min(Math.max(Math.min(ownEnd, next), line.time + 0.8), duration);
      return `${i + 1}\n${srtTime(line.time)} --> ${srtTime(end)}\n${line.text}\n`;
    })
    .join("\n");
}

export function isMostlyMyanmar(text) {
  const letters = String(text || "").replace(/[^A-Za-z\u1000-\u109F]/g, "");
  if (!letters.length) return false;
  const my = (letters.match(/[\u1000-\u109F]/g) || []).length;
  return my / letters.length >= 0.6;
}

/** Robust JSON extraction from a model reply (code fences, surrounding prose). */
export function parseModelJson(text) {
  const cleaned = String(text || "").replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  const slice = cleaned.slice(start, end + 1);
  try { return JSON.parse(slice); } catch { /* try repair */ }
  try { return JSON.parse(slice.replace(/,\s*([}\]])/g, "$1")); } catch { return null; }
}
