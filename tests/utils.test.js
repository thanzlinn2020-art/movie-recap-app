import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatSrtTime, splitCues, buildSrt, cueTimeline,
  encodeWav, base64DecodedSize, estimateNarrationSeconds,
  createLatestToken, computeFraming, outputSizeForAspect, easyStepStates,
} from "../public/utils.js";

test("formatSrtTime formats HH:MM:SS,mmm", () => {
  assert.equal(formatSrtTime(0), "00:00:00,000");
  assert.equal(formatSrtTime(1.5), "00:00:01,500");
  assert.equal(formatSrtTime(61.25), "00:01:01,250");
  assert.equal(formatSrtTime(3661.001), "01:01:01,001");
  assert.equal(formatSrtTime(-5), "00:00:00,000");
});

test("splitCues splits Burmese sentences", () => {
  const cues = splitCues("သူက အိမ်ထဲ ဝင်လာတယ်။ ပြီးတော့ တံခါး ပိတ်လိုက်တယ်။");
  assert.equal(cues.length, 2);
  assert.match(cues[0], /ဝင်လာတယ်/);
  assert.match(cues[1], /ပိတ်လိုက်တယ်/);
});

test("splitCues caps long cues", () => {
  const long = "ဒီဇာတ်လမ်းထဲမှာ ".repeat(20).trim();
  const cues = splitCues(long, 42);
  assert.ok(cues.length > 1);
  for (const cue of cues) assert.ok(cue.length <= 42, `cue too long: ${cue.length}`);
});

test("splitCues handles empty input", () => {
  assert.deepEqual(splitCues(""), []);
  assert.deepEqual(splitCues("   "), []);
  assert.deepEqual(splitCues(null), []);
});

test("cueTimeline is proportional and ends at duration", () => {
  const timeline = cueTimeline("တိုတယ်။ ဒီတစ်ခုက ပိုရှည်တဲ့ စာကြောင်းပါ။", 10);
  assert.equal(timeline.length, 2);
  assert.equal(timeline[0].start, 0);
  assert.equal(timeline[1].end, 10);
  assert.ok(timeline[0].end < timeline[1].end);
  assert.ok(timeline[1].end - timeline[1].start > timeline[0].end - timeline[0].start);
});

test("buildSrt produces valid numbered cues", () => {
  const srt = buildSrt("ပထမ စာကြောင်း။ ဒုတိယ စာကြောင်း။", 6);
  assert.match(srt, /^1\n00:00:00,000 --> /);
  assert.match(srt, /\n2\n/);
  assert.match(srt, /ပထမ/);
  assert.match(srt, /ဒုတိယ/);
  assert.match(srt, /--> 00:00:06,000/);
});

test("buildSrt returns empty string for empty script", () => {
  assert.equal(buildSrt("", 10), "");
});

test("encodeWav writes a valid RIFF header", () => {
  const wav = encodeWav(new Float32Array([0, 0.5, -0.5, 1]), 16000);
  assert.equal(wav.length, 44 + 8);
  assert.equal(String.fromCharCode(...wav.slice(0, 4)), "RIFF");
  assert.equal(String.fromCharCode(...wav.slice(8, 12)), "WAVE");
  const view = new DataView(wav.buffer);
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint16(22, true), 1); // mono
});

test("base64DecodedSize accounts for padding", () => {
  assert.equal(base64DecodedSize(""), 0);
  assert.equal(base64DecodedSize("QQ=="), 1);
  assert.equal(base64DecodedSize("QUE="), 2);
  assert.equal(base64DecodedSize("QUFB"), 3);
});

test("estimateNarrationSeconds grows with text", () => {
  assert.equal(estimateNarrationSeconds(""), 0);
  assert.ok(estimateNarrationSeconds("က".repeat(120)) >= 9);
});

import { splitTextChunks, parseWav, concatWavBuffers } from "../public/utils.js";

test("splitTextChunks keeps short text as one chunk", () => {
  assert.deepEqual(splitTextChunks("တိုတယ်။"), ["တိုတယ်။"]);
  assert.deepEqual(splitTextChunks(""), []);
  assert.deepEqual(splitTextChunks("   "), []);
});

test("splitTextChunks splits at sentence boundaries within the cap", () => {
  const sentence = "ဒီဇာတ်လမ်းက စိတ်ဝင်စားဖို့ ကောင်းပါတယ်။ ";
  const chunks = splitTextChunks(sentence.repeat(60), 1200);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.length <= 1200, `chunk too long: ${chunk.length}`);
  assert.equal(chunks.join(" ").replace(/\s+/g, " "), sentence.repeat(60).replace(/\s+/g, " ").trim());
});

test("splitTextChunks hard-splits a single very long sentence", () => {
  const chunks = splitTextChunks("က".repeat(5000), 1200);
  assert.ok(chunks.length >= 5);
  for (const chunk of chunks) assert.ok(chunk.length <= 1200);
});

test("concatWavBuffers joins PCM data and keeps the format", () => {
  const a = encodeWav(new Float32Array([0, 0.5, -0.5]), 24000);
  const b = encodeWav(new Float32Array([0.25, -0.25]), 24000);
  const joined = concatWavBuffers([a, b]);
  const info = parseWav(joined);
  assert.equal(info.sampleRate, 24000);
  assert.equal(info.channels, 1);
  assert.equal(info.bitsPerSample, 16);
  assert.equal(info.dataLength, (3 + 2) * 2);
  assert.equal(joined.length, 44 + 10);
  // PCM payload is a's data followed by b's data.
  assert.deepEqual([...joined.slice(44, 44 + 6)], [...a.slice(44)]);
  assert.deepEqual([...joined.slice(44 + 6)], [...b.slice(44)]);
});

test("concatWavBuffers rejects mismatched sample rates", () => {
  const a = encodeWav(new Float32Array([0]), 24000);
  const b = encodeWav(new Float32Array([0]), 16000);
  assert.throws(() => concatWavBuffers([a, b]), /wav-format-mismatch/);
  assert.throws(() => concatWavBuffers([]), /no-wav-buffers/);
});

import {
  FILTERS, effectiveDuration, appliedPlaybackRate, autoFitSpeed,
  concatMp3Buffers, concatAudioBlobs,
} from "../public/utils.js";

test("FILTERS has original plus professional colour filters", () => {
  for (const name of [
    "original", "warm", "cinematic", "bw", "vivid", "cool",
    "vintage", "bright", "moody", "rose", "tealOrange",
  ]) {
    assert.equal(typeof FILTERS[name], "string", name);
    assert.ok(FILTERS[name].length > 0, name);
  }
  assert.equal(FILTERS.original, "none");
});

test("effectiveDuration applies only the un-baked speed ratio", () => {
  assert.equal(effectiveDuration(60, 1, 1), 60);
  assert.equal(effectiveDuration(60, 1.2, 1), 50);
  // Speed already baked at generation: same slider value = no change.
  assert.equal(effectiveDuration(50, 1.2, 1.2), 50);
  // Slider moved after generation: only the ratio applies.
  assert.ok(Math.abs(effectiveDuration(50, 1.5, 1.2) - 40) < 1e-9);
  assert.equal(effectiveDuration(0, 1.2, 1), 0);
});

test("appliedPlaybackRate is slider divided by baked speed", () => {
  assert.equal(appliedPlaybackRate(1, 1), 1);
  assert.ok(Math.abs(appliedPlaybackRate(1.5, 1.2) - 1.25) < 1e-9);
  assert.equal(appliedPlaybackRate(9, 1), 1.5); // clamped
});

test("autoFitSpeed fits narration to clip within 0.70-1.50", () => {
  assert.equal(autoFitSpeed(60, 60), 1);
  assert.equal(autoFitSpeed(72, 60), 1.2);
  assert.equal(autoFitSpeed(42, 60), 0.7);
  assert.equal(autoFitSpeed(120, 60), 1.5); // clamped
  assert.equal(autoFitSpeed(30, 60), 0.7); // clamped low
  assert.equal(autoFitSpeed(0, 60), 1);
  // Already baked at 1.2x: fitting needs slider = baked * narration / clip.
  assert.equal(autoFitSpeed(50, 60, 1.2), 1);
});

test("concatMp3Buffers joins bytes in order", () => {
  const out = concatMp3Buffers([
    new Uint8Array([0xff, 0xfb, 1]),
    new Uint8Array([2, 3]),
    new Uint8Array([4]),
  ]);
  assert.deepEqual([...out], [0xff, 0xfb, 1, 2, 3, 4]);
  assert.throws(() => concatMp3Buffers([]));
});

test("concatAudioBlobs joins mp3 chunks by bytes", async () => {
  const blob = await concatAudioBlobs([
    new Blob([new Uint8Array([1, 2])], { type: "audio/mpeg" }),
    new Blob([new Uint8Array([3])], { type: "audio/mpeg" }),
  ]);
  assert.equal(blob.type, "audio/mpeg");
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [1, 2, 3]);
});

import { clampSubtitlePos } from "../public/utils.js";

test("clampSubtitlePos keeps dragged subtitle inside the frame", () => {
  assert.deepEqual(clampSubtitlePos({ x: 0.5, y: 0.9 }), { x: 0.5, y: 0.9 });
  assert.deepEqual(clampSubtitlePos({ x: -1, y: 2 }), { x: 0.08, y: 0.95 });
  assert.deepEqual(clampSubtitlePos({}), { x: 0.5, y: 0.9 });
});

import {
  segmentCount, audioChunkRanges, splitSamples,
  frameCountForSegment, framesForChunk,
} from "../public/utils.js";

test("segmentCount for 1/2/3-minute parts of a 60-minute video", () => {
  assert.equal(segmentCount(3600, 60), 60);
  assert.equal(segmentCount(3600, 120), 30);
  assert.equal(segmentCount(3600, 180), 20);
  assert.equal(segmentCount(90, 60), 2);
  assert.equal(segmentCount(90, 120), 1);
  assert.equal(segmentCount(0, 60), 1);
  assert.equal(segmentCount(3600, 0), 60); // falls back to 60s parts
});

test("audioChunkRanges splits 2/3-minute parts into <=55s chunks", () => {
  assert.deepEqual(audioChunkRanges(55, 55), [{ start: 0, end: 55, duration: 55 }]);
  assert.deepEqual(
    audioChunkRanges(120, 55).map((r) => r.duration),
    [55, 55, 10],
  );
  assert.deepEqual(
    audioChunkRanges(180, 55).map((r) => r.duration),
    [55, 55, 55, 15],
  );
  const ranges = audioChunkRanges(180, 55);
  assert.equal(ranges[1].start, 55);
  assert.equal(ranges.at(-1).end, 180);
  assert.deepEqual(audioChunkRanges(0, 55), []);
});

test("splitSamples chunks align with audioChunkRanges", () => {
  const sampleRate = 16000;
  const samples = new Float32Array(120 * sampleRate);
  const chunks = splitSamples(samples, sampleRate, 55);
  assert.equal(chunks.length, 3);
  assert.deepEqual(chunks.map((c) => c.duration), [55, 55, 10]);
  assert.deepEqual(
    chunks.map((c) => c.samples.length),
    [55 * sampleRate, 55 * sampleRate, 10 * sampleRate],
  );
  assert.equal(
    chunks.reduce((sum, c) => sum + c.samples.length, 0),
    samples.length,
  );
  assert.deepEqual(splitSamples(new Float32Array(0), sampleRate, 55), []);
});

test("frameCountForSegment scales with part length, capped at 16", () => {
  assert.equal(frameCountForSegment(60), 8);
  assert.equal(frameCountForSegment(120), 16);
  assert.equal(frameCountForSegment(180), 16);
  assert.equal(frameCountForSegment(10), 2);
});

test("framesForChunk distributes frames by timestamp", () => {
  const frames = [{ at: 10 }, { at: 54.9 }, { at: 55 }, { at: 119 }];
  assert.deepEqual(
    framesForChunk(frames, { start: 0, end: 55 }).map((f) => f.at),
    [10, 54.9],
  );
  assert.deepEqual(
    framesForChunk(frames, { start: 55, end: 110 }).map((f) => f.at),
    [55],
  );
  assert.deepEqual(framesForChunk(frames, { start: 110, end: 120 }).map((f) => f.at), [119]);
});

import {
  snapSubtitlePos, fontFamilyFromFileName, isSupportedFontFile,
} from "../public/utils.js";

test("snapSubtitlePos snaps to centre lines within threshold", () => {
  assert.deepEqual(snapSubtitlePos({ x: 0.51, y: 0.9 }),
    { x: 0.5, y: 0.9, snappedX: true, snappedY: false });
  assert.deepEqual(snapSubtitlePos({ x: 0.2, y: 0.49 }),
    { x: 0.2, y: 0.5, snappedX: false, snappedY: true });
  assert.equal(snapSubtitlePos({ x: 0.2, y: 0.2 }).snappedX, false);
});

test("fontFamilyFromFileName sanitizes label and family", () => {
  const a = fontFamilyFromFileName("Myanmar_Yinmar-Regular.ttf", "abc123");
  assert.equal(a.label, "Myanmar Yinmar Regular");
  assert.equal(a.family, "CustomFont-myanmar-yinmar-regular-abc123");
  const b = fontFamilyFromFileName("မြန်မာဖောင့်.woff2", "x9");
  assert.equal(b.family, "CustomFont-font-x9");
  assert.ok(b.label.length > 0);
  assert.equal(fontFamilyFromFileName('a"b\\c.otf', "s").label, "c");
});

test("isSupportedFontFile accepts font extensions only", () => {
  for (const ok of ["a.ttf", "a.OTF", "a.woff", "a.woff2"]) {
    assert.equal(isSupportedFontFile(ok), true, ok);
  }
  for (const bad of ["a.zip", "a.mp4", "font", "a.ttf.exe"]) {
    assert.equal(isSupportedFontFile(bad), false, bad);
  }
});

import {
  cueTimelineFromChunks, scaleCues, applyCueOffset,
  alignCuesToWords, buildSrtFromCues, normalizeAlignChars, speechBounds,
  parseTimedScript, stripTimedScript, timedSegmentCues,
  formatScriptTime, parseScriptTime, buildTimedScript,
} from "../public/utils.js";

test("cueTimelineFromChunks anchors cues to real chunk durations", () => {
  const cues = cueTimelineFromChunks([
    { text: "ပထမ စာကြောင်း။ ဒုတိယ စာကြောင်း။", duration: 4 },
    { text: "တတိယ စာကြောင်း။", duration: 6 },
  ]);
  assert.equal(cues.length, 3);
  assert.equal(cues[0].start, 0);
  // Chunk 1 cues end exactly at the chunk boundary, never drift past it.
  assert.equal(cues[1].end, 4);
  assert.equal(cues[2].start, 4);
  assert.equal(cues[2].end, 10);
});

test("cueTimelineFromChunks estimates missing durations", () => {
  const cues = cueTimelineFromChunks([{ text: "က".repeat(120), duration: 0 }]);
  assert.ok(cues.length >= 1);
  assert.ok(cues[cues.length - 1].end >= 9);
  assert.deepEqual(cueTimelineFromChunks([]), []);
  assert.deepEqual(cueTimelineFromChunks(null), []);
});

test("scaleCues maps file time to effective playback time", () => {
  const cues = [{ start: 2, end: 4, text: "a" }];
  // baked 1.0, slider 1.25 -> factor 0.8: heard earlier.
  assert.deepEqual(scaleCues(cues, 0.8), [{ start: 1.6, end: 3.2, text: "a" }]);
  assert.deepEqual(scaleCues(cues, 1), cues);
  assert.deepEqual(scaleCues(cues, 0), cues);
});

test("applyCueOffset shifts, clamps at zero and keeps order", () => {
  const cues = [
    { start: 0, end: 2, text: "a" },
    { start: 2, end: 4, text: "b" },
  ];
  assert.deepEqual(applyCueOffset(cues, 0.5).map((c) => c.start), [0.5, 2.5]);
  const early = applyCueOffset(cues, -1.5);
  assert.equal(early[0].start, 0);
  assert.ok(early[0].end > early[0].start);
  assert.ok(early[1].start >= early[0].end);
  assert.ok(early[1].end > early[1].start);
  // Offset is clamped to ±2 s.
  assert.equal(applyCueOffset(cues, 99)[0].start, 2);
});

test("normalizeAlignChars strips punctuation and spaces, keeps marks", () => {
  assert.deepEqual(normalizeAlignChars("သူက, အိမ်ထဲ!"), [..."သူကအိမ်ထဲ"]);
  assert.deepEqual(normalizeAlignChars("Hello, World!"), [..."helloworld"]);
});

test("alignCuesToWords uses real word times per cue", () => {
  const script = "သူက အိမ်ထဲ ဝင်လာတယ်။ ပြီးတော့ တံခါး ပိတ်လိုက်တယ်။";
  const words = [
    { text: "သူက", start: 0.5, end: 1.0 },
    { text: "အိမ်ထဲ", start: 1.0, end: 1.6 },
    { text: "ဝင်လာတယ်", start: 1.6, end: 2.4 },
    { text: "ပြီးတော့", start: 3.0, end: 3.6 },
    { text: "တံခါး", start: 3.6, end: 4.1 },
    { text: "ပိတ်လိုက်တယ်", start: 4.1, end: 5.0 },
  ];
  const result = alignCuesToWords(script, words, { duration: 5.5 });
  assert.ok(result);
  assert.equal(result.matchRatio, 1);
  assert.equal(result.cues.length, 2);
  assert.equal(result.cues[0].start, 0.5);
  assert.ok(Math.abs(result.cues[0].end - 2.4) < 0.01);
  assert.equal(result.cues[1].start, 3.0);
  assert.ok(Math.abs(result.cues[1].end - 5.0) < 0.01);
});

test("alignCuesToWords rejects garbled transcripts", () => {
  const script = "သူက အိမ်ထဲ ဝင်လာတယ်။ ပြီးတော့ တံခါး ပိတ်လိုက်တယ်။";
  const words = [
    { text: "thuka", start: 0, end: 0.5 },
    { text: "eintal", start: 0.5, end: 1 },
    { text: "winlatel", start: 1, end: 1.5 },
  ];
  assert.equal(alignCuesToWords(script, words, { duration: 2 }), null);
  assert.equal(alignCuesToWords(script, [], {}), null);
  assert.equal(alignCuesToWords("", words, {}), null);
});

test("alignCuesToWords tolerates small ASR errors and gaps", () => {
  const script = "သူက အိမ်ထဲ ဝင်လာတယ်။ ပြီးတော့ တံခါး ပိတ်လိုက်တယ်။ နောက်ဆုံးမှာ သူ ပြုံးလိုက်တယ်။";
  const words = [
    { text: "သူက", start: 0, end: 0.5 },
    { text: "အိမ်ထဲ", start: 0.5, end: 1.1 },
    { text: "ဝင်လာတယ်", start: 1.1, end: 1.9 },
    // middle sentence misheard entirely
    { text: "အင်း", start: 2.2, end: 2.5 },
    { text: "နောက်ဆုံးမှာ", start: 4.0, end: 4.8 },
    { text: "သူ", start: 4.8, end: 5.1 },
    { text: "ပြုံးလိုက်တယ်", start: 5.1, end: 6.0 },
  ];
  const result = alignCuesToWords(script, words, { duration: 6.5 });
  assert.ok(result);
  assert.equal(result.cues.length, 3);
  for (let i = 0; i < result.cues.length; i++) {
    assert.ok(result.cues[i].end > result.cues[i].start);
    if (i > 0) assert.ok(result.cues[i].start >= result.cues[i - 1].end);
  }
  assert.equal(result.cues[2].start, 4.0);
});

test("buildSrtFromCues renders explicit cue times", () => {
  const srt = buildSrtFromCues([
    { start: 0.5, end: 2.4, text: "ပထမ" },
    { start: 3, end: 5, text: "ဒုတိယ" },
  ]);
  assert.match(srt, /00:00:00,500 --> 00:00:02,400/);
  assert.match(srt, /00:00:03,000 --> 00:00:05,000/);
  assert.equal(buildSrtFromCues([]), "");
});

test("createLatestToken makes earlier runs stale", () => {
  const guard = createLatestToken();
  const first = guard.next();
  assert.equal(guard.isCurrent(first), true);
  const second = guard.next();
  assert.equal(guard.isCurrent(first), false);
  assert.equal(guard.isCurrent(second), true);
  guard.invalidate();
  assert.equal(guard.isCurrent(second), false);
  const third = guard.next();
  assert.equal(guard.isCurrent(third), true);
});

test("outputSizeForAspect presets and original cap", () => {
  assert.deepEqual(outputSizeForAspect("9:16", 1920, 1080), { w: 720, h: 1280 });
  assert.deepEqual(outputSizeForAspect("16:9", 1080, 1920), { w: 1280, h: 720 });
  assert.deepEqual(outputSizeForAspect("1:1", 1920, 1080), { w: 1080, h: 1080 });
  assert.deepEqual(outputSizeForAspect("4:5", 1920, 1080), { w: 1080, h: 1350 });
  assert.deepEqual(outputSizeForAspect("original", 1920, 1080), { w: 1280, h: 720 });
  assert.deepEqual(outputSizeForAspect("original", 1080, 1920), { w: 720, h: 1280 });
  assert.deepEqual(outputSizeForAspect("original", 640, 480), { w: 640, h: 480 });
  assert.deepEqual(outputSizeForAspect("bogus", 0, 0), { w: 720, h: 1280 });
});

test("computeFraming blur fill: 16:9 into 9:16 fits width, bg covers", () => {
  const f = computeFraming(1920, 1080, 720, 1280, "blur");
  assert.equal(f.fg.dw, 720);
  assert.equal(f.fg.dh, 405);
  assert.equal(f.fg.dx, 0);
  assert.equal(f.fg.dy, (1280 - 405) / 2);
  // Background covers the whole output with oversize for blur edges.
  assert.ok(f.bg.dw >= 720 && f.bg.dh >= 1280);
  assert.ok(f.bg.dx <= 0 && f.bg.dy <= 0);
  assert.ok(f.bg.dx + f.bg.dw >= 720 && f.bg.dy + f.bg.dh >= 1280);
  // Whole source visible in fit mode.
  assert.deepEqual(f.source, { x: 0, y: 0, w: 1920, h: 1080 });
});

test("computeFraming crop: 16:9 into 9:16 fills height, crops sides", () => {
  const f = computeFraming(1920, 1080, 720, 1280, "crop");
  assert.equal(f.bg, null);
  assert.equal(f.fg.dh, 1280);
  assert.ok(f.fg.dw > 720);
  assert.equal(f.fg.dy, 0);
  assert.ok(Math.abs(f.fg.dx - (720 - f.fg.dw) / 2) < 1e-9); // centred
  assert.equal(f.source.h, 1080);
  assert.ok(f.source.w < 1920 && f.source.x > 0);
  assert.ok(Math.abs(f.source.x - (1920 - f.source.w) / 2) < 1e-6);
});

test("computeFraming bars: 9:16 into 16:9 fits height, no bg", () => {
  const f = computeFraming(1080, 1920, 1280, 720, "bars");
  assert.equal(f.bg, null);
  assert.equal(f.fg.dh, 720);
  assert.equal(f.fg.dw, 405);
  assert.equal(f.fg.dx, (1280 - 405) / 2);
  assert.equal(f.fg.dy, 0);
});

test("computeFraming original aspect is identity at zoom 1", () => {
  const f = computeFraming(1280, 720, 1280, 720, "crop");
  assert.deepEqual(f.fg, { dx: 0, dy: 0, dw: 1280, dh: 720 });
  assert.deepEqual(f.source, { x: 0, y: 0, w: 1280, h: 720 });
});

test("computeFraming zoom and pan clamp to the slack/overflow", () => {
  // Zoom scales the foreground.
  const z = computeFraming(1920, 1080, 720, 1280, "blur", 2);
  assert.equal(z.fg.dw, 1440);
  assert.equal(z.fg.dh, 810);
  // Zoom clamps to 1–2.5, pan clamps to −1..1.
  const c = computeFraming(1920, 1080, 720, 1280, "crop", 99, 5, -5);
  assert.equal(c.zoom, 2.5);
  assert.equal(c.panX, 1);
  assert.equal(c.panY, -1);
  // Pan extremes align edges exactly (crop overflow).
  const left = computeFraming(1920, 1080, 720, 1280, "crop", 1, 1, 0);
  assert.equal(left.fg.dx, 0);
  const right = computeFraming(1920, 1080, 720, 1280, "crop", 1, -1, 0);
  assert.equal(right.fg.dx, 720 - right.fg.dw);
  // Pan extremes in fit mode push the picture to the frame edge.
  const fitDown = computeFraming(1920, 1080, 720, 1280, "blur", 1, 0, 1);
  assert.equal(fitDown.fg.dy, 1280 - fitDown.fg.dh);
  const fitUp = computeFraming(1920, 1080, 720, 1280, "blur", 1, 0, -1);
  assert.equal(fitUp.fg.dy, 0);
  // Unknown mode falls back to crop.
  assert.equal(computeFraming(1920, 1080, 720, 1280, "nope").mode, "crop");
});


test("speechBounds ignores leading and trailing silence", () => {
  const rate = 1000;
  const samples = new Float32Array(3000); // 3 s
  for (let i = 500; i < 2500; i++) samples[i] = 0.5; // speech 0.5s..2.5s
  const bounds = speechBounds(samples, rate);
  assert.ok(Math.abs(bounds.start - 0.5) < 0.05, bounds.start);
  assert.ok(Math.abs(bounds.end - 2.5) < 0.05, bounds.end);
  assert.equal(speechBounds(new Float32Array(1000), rate), null);
  assert.equal(speechBounds(null, rate), null);
});

test("cueTimelineFromChunks keeps cues inside measured speech bounds", () => {
  const cues = cueTimelineFromChunks([
    { text: "ပထမ စာကြောင်း။ ဒုတိယ စာကြောင်း။", duration: 5, speechStart: 0.5, speechEnd: 4.5 },
    { text: "တတိယ စာကြောင်း။", duration: 5, speechStart: 0.25, speechEnd: 4 },
  ]);
  assert.equal(cues[0].start, 0.5);
  assert.equal(cues[1].end, 4.5);
  assert.equal(cues[2].start, 5.25);
  assert.equal(cues[2].end, 9);
});


test("parseTimedScript reads scene timestamps and rejects untimed text", () => {
  const timed = parseTimedScript("[0:00] ပထမ စာကြောင်း\n[0:07] ဒုတိယ စာကြောင်း\n[1:23] တတိယ");
  assert.deepEqual(timed.map((t) => t.start), [0, 7, 83]);
  assert.equal(timed[1].text, "ဒုတိယ စာကြောင်း");
  assert.equal(parseTimedScript("အချိန်မပါတဲ့ စာသား\nနောက်တစ်ကြောင်း"), null);
  assert.equal(parseTimedScript("[0:07] နောက်ကျ\n[0:03] စော"), null);
  assert.equal(stripTimedScript("[0:00] ပထမ\n[0:07] ဒုတိယ"), "ပထမ\nဒုတိယ");
});

test("timedSegmentCues keeps subtitles inside their scene window", () => {
  const cues = timedSegmentCues([
    { start: 0, text: "ပထမ စာကြောင်း", duration: 3 },
    { start: 10, text: "ဒုတိယ စာကြောင်း", duration: 20 },
    { start: 18, text: "တတိယ စာကြောင်း", duration: 4 },
  ]);
  assert.equal(cues[0].start, 0);
  assert.ok(cues[0].end <= 3);
  // Long narration is capped at the next scene, never spilling over.
  assert.equal(cues[1].start, 10);
  assert.ok(cues[1].end <= 18);
  assert.equal(cues[2].start, 18);
});

test("easyStepStates drives the one-tap Generate checklist", () => {
  assert.deepEqual(easyStepStates(4, 0), ["active", "waiting", "waiting", "waiting"]);
  assert.deepEqual(easyStepStates(4, 2), ["done", "done", "active", "waiting"]);
  assert.deepEqual(easyStepStates(4, 4), ["done", "done", "done", "done"]);
  assert.deepEqual(easyStepStates(4, 1, 1), ["done", "error", "waiting", "waiting"]);
  assert.deepEqual(easyStepStates(0, 0), []);
});

test("buildTimedScript sorts edited lines and keeps times increasing", () => {
  assert.equal(formatScriptTime(7), "0:07");
  assert.equal(formatScriptTime(83.5), "1:23.5");
  assert.equal(parseScriptTime("1:23"), 83);
  assert.equal(parseScriptTime("0:07.5"), 7.5);
  assert.equal(parseScriptTime("abc"), null);
  const built = buildTimedScript([
    { start: 10, text: "ဒုတိယ" },
    { start: 0, text: "ပထမ" },
    { start: 10, text: "တတိယ" },
    { start: 20, text: "  " },
  ]);
  assert.equal(built, "[0:00] ပထမ\n[0:10] ဒုတိယ\n[0:10.1] တတိယ");
  assert.ok(parseTimedScript(built));
});

import { detectSceneCuts, snapToSceneCuts, subtitlePreset, fitSegmentRate } from "../public/utils.js";

test("detectSceneCuts finds luma jumps with min gap", () => {
  const samples = [
    { at: 0, luma: 0.2 }, { at: 1.5, luma: 0.22 }, { at: 3, luma: 0.7 },
    { at: 4.5, luma: 0.72 }, { at: 6, luma: 0.25 }, { at: 7, luma: 0.8 },
  ];
  assert.deepEqual(detectSceneCuts(samples), [3, 6]);
  assert.deepEqual(detectSceneCuts([]), []);
  assert.deepEqual(detectSceneCuts([{ at: 0, luma: 0.5 }]), []);
});

test("snapToSceneCuts moves lines to nearby cuts only", () => {
  const lines = [
    { start: 0, text: "a" }, { start: 8, text: "b" },
    { start: 20, text: "c" }, { start: 21, text: "d" },
  ];
  const snapped = snapToSceneCuts(lines, [9.5, 30]);
  assert.equal(snapped[0].start, 0); // first line stays
  assert.equal(snapped[1].start, 9.5); // snapped within window
  assert.equal(snapped[2].start, 20); // no nearby cut
  assert.ok(snapped[3].start > snapped[2].start); // strictly increasing
});

test("subtitlePreset returns known presets and falls back", () => {
  assert.equal(subtitlePreset("yellow").color, "#ffe45e");
  assert.ok(subtitlePreset("bigwhite").sizeScale > 1.2);
  assert.equal(subtitlePreset("bigwhite").background, true);
  assert.equal(subtitlePreset("nope").color, "#ffffff");
});

test("fitSegmentRate speeds up to fit, capped at 1.6x boost", () => {
  assert.equal(fitSegmentRate(4, 6, 1.3), 1.3); // fits already
  assert.ok(Math.abs(fitSegmentRate(6, 5, 1) - 1.2) < 1e-9);
  assert.ok(Math.abs(fitSegmentRate(20, 5, 1) - 1.6) < 1e-9); // cap
  assert.equal(fitSegmentRate(6, Infinity, 1.3), 1.3);
});
