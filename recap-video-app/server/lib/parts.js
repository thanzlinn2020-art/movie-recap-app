import { buildSegments } from "./studio.js";
// Parts workflow: split a long source video into exportable parts.
// Each part owns its script, voice, settings snapshot and output files.
export const PART_LENGTHS = [60, 70, 90, 120];
export const DEFAULT_SETTINGS = {
  aspect: "9:16", flip: false, filter: "none", blurBand: "none", blurSize: 18,
  originalVolume: 0.15, musicVolume: 0.12,
  // Time-locked studio: block export on overflow, ducked ambience bed,
  // burned-in subtitles opt-in (default subtitle-free).
  syncLock: true, duckAmbience: true, burnSubs: false,
};

export function clampPartLength(value) {
  const n = Number(value);
  return PART_LENGTHS.includes(n) ? n : 70;
}

/**
 * Split totalDuration into consecutive parts of partLength.
 * Last part is the remainder; a remainder under 10s merges into the
 * previous part (so 145s at 70 -> [70, 75], 150s at 70 -> [70, 70, 10]).
 */
export function splitParts(totalDuration, partLength = 70) {
  const total = Math.max(0, Number(totalDuration) || 0);
  const len = Math.min(180, Math.max(5, Number(partLength) || 70));
  if (total <= 0) return [{ n: 1, start: 0, duration: len }];
  const ranges = [];
  let start = 0;
  while (start < total - 0.01) {
    const duration = Math.min(len, total - start);
    ranges.push({ start: round2(start), duration: round2(duration) });
    start += duration;
  }
  if (ranges.length > 1 && ranges[ranges.length - 1].duration < 10) {
    const last = ranges.pop();
    ranges[ranges.length - 1].duration = round2(ranges[ranges.length - 1].duration + last.duration);
  }
  return ranges.map((r, i) => ({ n: i + 1, ...r }));
}

const round2 = (n) => Math.round(n * 100) / 100;

export function emptyPart(range, settings = DEFAULT_SETTINGS) {
  return {
    n: range.n, start: range.start, duration: range.duration,
    dir: `parts/${range.n}`,
    hook: "", titles: [], captions: [], rightsNote: "", lines: [], analysis: null, studio: null,
    voice: null, musicFile: null, output: null,
    settings: { ...DEFAULT_SETTINGS, ...settings },
  };
}

/** Status key for badges: none | script | voice | done */
export function partStatus(part) {
  if (part?.output) return "done";
  if (part?.voice?.files?.length) return "voice";
  if (part?.lines?.length) return "script";
  return "none";
}

export function withStatus(part) {
  return { ...part, status: partStatus(part) };
}

/**
 * Ensure project.parts exists (migrates legacy single-segment projects:
 * their existing script/voice/output become Part 1, files stay in place).
 * Also mirrors the active part onto the legacy top-level fields so old
 * clients/fields keep working.
 */
export function ensureParts(project) {
  if (!Array.isArray(project.parts) || !project.parts.length) {
    const seg = project.segment || { start: 0, duration: 70 };
    project.parts = [{
      n: 1, start: seg.start || 0, duration: seg.duration || 70,
      dir: "", // legacy files live at project root (voice/, output.mp4)
      hook: project.hook || "", titles: project.titles || [],
      captions: project.captions || [], rightsNote: project.rightsNote || "",
      lines: project.lines || [], analysis: project.analysis || null, studio: project.studio || null, voice: project.voice || null,
      musicFile: project.musicFile || null, output: project.output || null,
      settings: { ...DEFAULT_SETTINGS, ...(project.settings || {}) },
    }];
    project.partLength = project.partLength || 70;
    project.activePart = 1;
  }
  if (!project.parts.some((p) => p.n === project.activePart)) {
    project.activePart = project.parts[0].n;
  }
  return syncTop(project);
}

export function getPart(project, n) {
  ensureParts(project);
  const num = Number(n) || project.activePart;
  return project.parts.find((p) => p.n === num) || project.parts[0];
}

/** Mirror active part onto legacy top-level fields. */
export function syncTop(project) {
  const part = project.parts.find((p) => p.n === project.activePart) || project.parts[0];
  if (part) {
    project.segment = { start: part.start, duration: part.duration };
    project.hook = part.hook; project.titles = part.titles;
    project.captions = part.captions; project.rightsNote = part.rightsNote;
    project.lines = part.lines; project.analysis = part.analysis || null; project.studio = part.studio || null; project.voice = part.voice;
    project.musicFile = part.musicFile; project.output = part.output;
    project.settings = part.settings;
  }
  return project;
}

/** Public shape: parts carry status badges + locked studio segments. */
export function publicParts(project) {
  ensureParts(project);
  const parts = project.parts.map((part) => ({
    ...withStatus(part),
    segments: buildSegments(part),
  }));
  const active = parts.find((x) => x.n === project.activePart) || parts[0];
  return { ...project, parts, segments: active?.segments || [] };
}
