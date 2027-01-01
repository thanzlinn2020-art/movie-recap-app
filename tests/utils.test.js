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
