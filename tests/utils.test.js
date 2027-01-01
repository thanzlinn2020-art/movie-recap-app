import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatSrtTime, splitCues, buildSrt, cueTimeline,
  encodeWav, base64DecodedSize, estimateNarrationSeconds,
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
