// System FFmpeg helpers: probe, frame/audio extraction, final render.
// Filter-string builders are pure functions (unit-tested).
import { spawn } from "node:child_process";

export function run(cmd, args, { onStderr, timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = timeoutMs
      ? setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`${cmd}-timeout`)); }, timeoutMs)
      : null;
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; if (onStderr) onStderr(String(d)); });
    child.on("error", (err) => { if (timer) clearTimeout(timer); reject(err); });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else {
        const err = new Error(`${cmd} exited ${code}: ${stderr.slice(-600)}`);
        err.code = code;
        reject(err);
      }
    });
  });
}

export async function probe(file) {
  const { stdout } = await run("ffprobe", [
    "-v", "error", "-show_format", "-show_streams", "-of", "json", file,
  ]);
  const data = JSON.parse(stdout);
  const video = (data.streams || []).find((s) => s.codec_type === "video");
  const audio = (data.streams || []).find((s) => s.codec_type === "audio");
  // Rotation metadata (phone videos): swap dims when rotated 90/270.
  let width = video?.width || 0;
  let height = video?.height || 0;
  const rotation = Math.abs(Number(
    video?.tags?.rotate ||
    (video?.side_data_list || []).find((d) => d.rotation !== undefined)?.rotation || 0,
  ));
  if (rotation === 90 || rotation === 270) [width, height] = [height, width];
  return {
    duration: Number(data.format?.duration || video?.duration || 0),
    width, height,
    hasAudio: Boolean(audio),
    videoCodec: video?.codec_name || null,
  };
}

export async function probeDuration(file) {
  try {
    const { stdout } = await run("ffprobe", [
      "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file,
    ]);
    return Number(stdout.trim()) || 0;
  } catch { return 0; }
}

/** Trim leading/trailing silence from a TTS clip in place (Edge TTS pads
 *  short lines; padding must not count against the locked slot). */
export async function trimSilence(file) {
  const tmp = file + ".trim.mp3";
  try {
    await run("ffmpeg", ["-y", "-i", file,
      "-af", "silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.05,areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.05,areverse",
      "-codec:a", "libmp3lame", "-q:a", "4", tmp], { timeoutMs: 30000 });
    const { rename } = await import("node:fs/promises");
    await rename(tmp, file);
  } catch { /* keep original clip */ }
}

/** Extract up to `count` JPEG frames evenly across [start, start+duration]. */
export async function extractFrames(file, start, duration, count, outPattern) {
  const frames = [];
  const n = Math.max(1, Math.min(count, Math.ceil(duration / 2)));
  for (let i = 0; i < n; i++) {
    const t = start + (duration * (i + 0.5)) / n;
    const out = outPattern.replace("%d", String(i));
    try {
      await run("ffmpeg", [
        "-y", "-ss", String(t), "-i", file, "-frames:v", "1",
        "-vf", "scale=640:-2", "-q:v", "5", out,
      ], { timeoutMs: 30000 });
      frames.push({ path: out, time: Math.round((t - start) * 10) / 10 });
    } catch { /* skip unreadable frame */ }
  }
  return frames;
}

/** Extract segment audio as 16 kHz mono MP3 (small enough for Gemini). */
export async function extractAudio(file, start, duration, out) {
  await run("ffmpeg", [
    "-y", "-ss", String(start), "-t", String(duration), "-i", file,
    "-vn", "-ac", "1", "-ar", "16000", "-b:a", "32k", out,
  ], { timeoutMs: 120000 });
  return out;
}

export const FILTER_PRESETS = {
  none: "",
  warm: "eq=saturation=1.15:gamma_r=1.06:gamma_b=0.94",
  cool: "eq=saturation=1.05:gamma_r=0.94:gamma_b=1.08",
  vivid: "eq=saturation=1.45:contrast=1.08",
  bw: "hue=s=0,eq=contrast=1.05",
};

export function outputSize(aspect, srcW, srcH) {
  if (aspect === "9:16") return { w: 720, h: 1280 };
  if (aspect === "16:9") return { w: 1280, h: 720 };
  const w = Math.max(2, Math.floor((srcW || 1280) / 2) * 2);
  const h = Math.max(2, Math.floor((srcH || 720) / 2) * 2);
  return { w, h };
}

/**
 * Video filter chain (without trim): flip, colour preset, aspect fit with
 * blurred background fill, optional blur band. Input label [0:v] -> [vout].
 */
export function buildVideoFilter({ aspect = "9:16", flip = false, filter = "none",
  blurBand = "none", blurSize = 18, srcW = 1280, srcH = 720 } = {}) {
  const { w, h } = outputSize(aspect, srcW, srcH);
  const pre = [];
  if (flip) pre.push("hflip");
  if (FILTER_PRESETS[filter]) pre.push(FILTER_PRESETS[filter]);
  const preStr = pre.length ? pre.join(",") + "," : "";
  let chain;
  if (aspect === "original") {
    chain = `[0:v]${preStr}scale=${w}:${h},setsar=1,format=yuv420p[base]`;
  } else {
    chain =
      `[0:v]${preStr}split=2[bgsrc][fgsrc];` +
      `[bgsrc]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},gblur=sigma=24,eq=brightness=-0.06[bg];` +
      `[fgsrc]scale=${w}:${h}:force_original_aspect_ratio=decrease,setsar=1[fg];` +
      `[bg][fg]overlay=(W-w)/2:(H-h)/2,format=yuv420p[base]`;
  }
  if (blurBand && blurBand !== "none") {
    const bandH = Math.max(40, Math.round((h * Math.min(60, Math.max(5, blurSize))) / 100 / 2) * 2);
    const y = blurBand === "top" ? 0 : blurBand === "center" ? Math.round((h - bandH) / 2) : h - bandH;
    chain +=
      `;[base]split=2[main][bandsrc];` +
      `[bandsrc]crop=${w}:${bandH}:0:${y},boxblur=lr=18:lp=2[band];` +
      `[main][band]overlay=0:${y}[vout]`;
  } else {
    chain += ";[base]null[vout]";
  }
  return chain;
}

/**
 * Full render filter_complex.
 * Inputs: 0 = source video, 1..voiceCount = narration lines,
 * optional last input = music. Narration delayed to line timestamps,
 * mixed over original audio + music; output padded/trimmed to duration.
 */
export function escapeFilterPath(file) {
  return String(file).replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

/**
 * voiceClips (time-locked): [{startMs, paceFactor, trimMs}] placed with
 * adelay at EXACTLY startMs (drift 0), micro-paced with atempo, clamped
 * with atrim so a clip can never spill past its locked window.
 * voiceTimes (legacy seconds) still supported.
 * duckAmbience: original audio is a ducked ambience bed, sidechain-
 * compressed under the dub (not true stem separation).
 * subtitleFile: optional ASS burn-in (opt-in; default subtitle-free).
 */
export function buildRenderFilter({
  start = 0, duration, aspect, flip, filter, blurBand, blurSize, srcW, srcH,
  hasAudio = true, originalVolume = 0.15, voiceTimes = [], voiceClips = null,
  musicVolume = 0.12, hasMusic = false, duckAmbience = false, subtitleFile = null,
}) {
  let video = buildVideoFilter({ aspect, flip, filter, blurBand, blurSize, srcW, srcH })
    .replace("[0:v]", `[0:v]trim=start=${start}:duration=${duration},setpts=PTS-STARTPTS,`);
  if (subtitleFile) {
    video = video.replace(/\[vout\]$/, "[vpre]")
      + `;[vpre]subtitles='${escapeFilterPath(subtitleFile)}'[vout]`;
  }
  const clips = voiceClips || voiceTimes.map((t) => ({ startMs: Math.round(t * 1000) }));
  const parts = [video];
  const mixLabels = [];
  const hasOrig = hasAudio && originalVolume > 0;
  if (hasOrig) {
    parts.push(
      `[0:a]atrim=start=${start}:duration=${duration},asetpts=PTS-STARTPTS,` +
      `aresample=44100,volume=${originalVolume}[orig]`,
    );
  }
  clips.forEach((clip, i) => {
    const ms = Math.max(0, Math.round(clip.startMs || 0));
    const pace = Number(clip.paceFactor) > 1.001
      ? `atempo=${Math.min(1.25, Number(clip.paceFactor)).toFixed(3)},` : "";
    const clamp = clip.trimMs > 0
      ? `atrim=0:${(clip.trimMs / 1000).toFixed(3)},asetpts=PTS-STARTPTS,` : "";
    parts.push(`[${i + 1}:a]aresample=44100,${pace}${clamp}adelay=${ms}|${ms},volume=1.0[v${i}]`);
  });
  // Dub bus: mix voice clips first so the ambience bed can duck under it.
  let dubLabel = null;
  if (clips.length === 1) dubLabel = "[v0]";
  else if (clips.length > 1) {
    parts.push(
      `${clips.map((_, i) => `[v${i}]`).join("")}amix=inputs=${clips.length}:duration=longest:normalize=0[dub]`,
    );
    dubLabel = "[dub]";
  }
  if (hasOrig && dubLabel && duckAmbience) {
    parts.push(`${dubLabel}asplit=2[dubmix][dubside]`);
    parts.push(
      `[orig][dubside]sidechaincompress=threshold=0.02:ratio=8:attack=20:release=300:makeup=1[ducked]`,
    );
    mixLabels.push("[ducked]", "[dubmix]");
  } else {
    if (hasOrig) mixLabels.push("[orig]");
    if (dubLabel) mixLabels.push(dubLabel);
  }
  if (hasMusic && musicVolume > 0) {
    const idx = clips.length + 1;
    parts.push(
      `[${idx}:a]atrim=0:${duration},asetpts=PTS-STARTPTS,aresample=44100,volume=${musicVolume}[mus]`,
    );
    mixLabels.push("[mus]");
  }
  if (!mixLabels.length) {
    parts.push(`anullsrc=r=44100:cl=stereo,atrim=0:${duration}[aout]`);
  } else if (mixLabels.length === 1) {
    parts.push(`${mixLabels[0]}apad,atrim=0:${duration},loudnorm=I=-16:TP=-1.5:LRA=11[aout]`);
  } else {
    parts.push(
      `${mixLabels.join("")}amix=inputs=${mixLabels.length}:duration=longest:normalize=0,` +
      `apad,atrim=0:${duration},loudnorm=I=-16:TP=-1.5:LRA=11[aout]`,
    );
  }
  return parts.join(";");
}

export function buildRenderArgs({ source, start = 0, voiceFiles = [], musicFile = null,
  out, duration, filterComplex }) {
  // Input seeking (accurate in modern FFmpeg) so a late segment in a long
  // source does not decode everything before it. Filter then uses start=0.
  const args = ["-y", "-ss", String(start), "-i", source];
  for (const f of voiceFiles) args.push("-i", f);
  if (musicFile) args.push("-stream_loop", "-1", "-i", musicFile);
  args.push(
    "-filter_complex", filterComplex,
    "-map", "[vout]", "-map", "[aout]",
    "-t", String(duration),
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
    "-pix_fmt", "yuv420p", "-r", "30",
    "-c:a", "aac", "-b:a", "160k", "-ar", "44100",
    "-movflags", "+faststart",
    out,
  );
  return args;
}
