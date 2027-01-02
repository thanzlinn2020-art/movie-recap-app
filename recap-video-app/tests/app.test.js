import test from "node:test";
import assert from "node:assert/strict";
import { parseScript, toPhonetic, buildSrt, parseModelJson, isMostlyMyanmar } from "../server/lib/text.js";
import { buildVideoFilter, buildRenderFilter, buildRenderArgs, outputSize } from "../server/lib/ffmpeg.js";
import { buildScriptPrompt } from "../server/lib/gemini.js";
import { splitParts, partStatus, ensureParts, getPart, syncTop } from "../server/lib/parts.js";

test("parseScript: timestamped lines", () => {
  const lines = parseScript("[0:00] ပထမ\n[0:04] ဒုတိယ\n1:12 နောက်ဆုံး");
  assert.deepEqual(lines.map((l) => l.time), [0, 4, 72]);
  assert.equal(lines[1].text, "ဒုတိယ");
});

test("parseScript: plain lines auto-spaced, SRT input", () => {
  assert.deepEqual(parseScript("တစ်ကြောင်း\nနှစ်ကြောင်း").map((l) => l.time), [0, 4]);
  const srt = parseScript("1\n00:00:00,000 --> 00:00:04,000\nမင်္ဂလာပါ\n\n2\n00:00:04,000 --> 00:00:08,000\nနေကောင်းလား");
  assert.deepEqual(srt.map((l) => l.time), [0, 4]);
});

test("toPhonetic: pronunciation spelling + pause marks, meaning kept", () => {
  const out = toPhonetic("ကျွန်တော်တို့ သူတို့ကို တွေ့ခဲ့ပါတယ်။ မိတ်ဆွေတို့၊ လာပါ။");
  assert.match(out, /ကျနော်ဒို့/);
  assert.match(out, /သူဒို့/);
  assert.match(out, /မိတ်ဆွေဒို့,/);
  assert.ok(!out.includes("။") && !out.includes("၊"));
  assert.ok(out.endsWith("!"));
});

test("buildSrt: cues end at next line, capped at duration", () => {
  const srt = buildSrt([{ time: 0, text: "a" }, { time: 4, text: "b" }], 8);
  assert.match(srt, /00:00:00,000 --> 00:00:04,000\na/);
  assert.match(srt, /00:00:04,000 --> 00:00:08,000\nb/);
});

test("parseModelJson: fences and trailing commas", () => {
  assert.equal(parseModelJson('```json\n{"a":1,}\n```').a, 1);
  assert.equal(parseModelJson("no json"), null);
});

test("isMostlyMyanmar", () => {
  assert.ok(isMostlyMyanmar("ဒီဇာတ်လမ်းက အရမ်းကောင်းပါတယ်"));
  assert.ok(!isMostlyMyanmar("This is English only text"));
});

test("outputSize", () => {
  assert.deepEqual(outputSize("9:16", 1920, 1080), { w: 720, h: 1280 });
  assert.deepEqual(outputSize("16:9", 720, 1280), { w: 1280, h: 720 });
  assert.deepEqual(outputSize("original", 1279, 719), { w: 1278, h: 718 });
});

test("buildVideoFilter: blurred-bg 9:16, flip, filter, blur band", () => {
  const f = buildVideoFilter({ aspect: "9:16", flip: true, filter: "vivid", blurBand: "bottom", blurSize: 20 });
  assert.match(f, /hflip/);
  assert.match(f, /gblur=sigma=24/);
  assert.match(f, /scale=720:1280:force_original_aspect_ratio=decrease/);
  assert.match(f, /boxblur/);
  assert.match(f, /\[vout\]$/);
  const plain = buildVideoFilter({ aspect: "original", srcW: 1280, srcH: 720 });
  assert.match(plain, /scale=1280:720/);
  assert.ok(!plain.includes("gblur"));
});

test("buildRenderFilter: narration delayed to timestamps, mixed, padded to duration", () => {
  const f = buildRenderFilter({
    start: 0, duration: 20, aspect: "9:16", hasAudio: true,
    originalVolume: 0.15, voiceTimes: [0, 4.5], hasMusic: true, musicVolume: 0.1,
  });
  assert.match(f, /trim=start=0:duration=20/);
  assert.match(f, /adelay=0\|0/);
  assert.match(f, /adelay=4500\|4500/);
  assert.match(f, /amix=inputs=4:duration=longest:normalize=0/);
  assert.match(f, /apad,atrim=0:20/);
  assert.match(f, /\[aout\]$/);
});

test("buildRenderFilter: no audio anywhere -> silence track", () => {
  const f = buildRenderFilter({ duration: 10, aspect: "original", hasAudio: false, voiceTimes: [] });
  assert.match(f, /anullsrc/);
});

test("buildRenderArgs: input seeking, x264/aac/faststart", () => {
  const args = buildRenderArgs({
    source: "in.mp4", start: 30, voiceFiles: ["v0.mp3"], musicFile: "m.mp3",
    out: "out.mp4", duration: 70, filterComplex: "X",
  });
  assert.deepEqual(args.slice(0, 4), ["-y", "-ss", "30", "-i"]);
  assert.ok(args.includes("-stream_loop"));
  assert.ok(args.includes("libx264") && args.includes("+faststart"));
});

test("script prompt: full-duration + rights rules", () => {
  const p = buildScriptPrompt({ mode: "recap", duration: 70, rights: "unknown" });
  assert.match(p, /FULL-DURATION RULE/);
  assert.match(p, /Rights verification required/);
  assert.match(p, /never claim short clips/i);
  const t = buildScriptPrompt({ mode: "translate", duration: 60, rights: "own" });
  assert.match(t, /TRANSLATE DIALOGUE FAITHFULLY/);
});

test("splitParts: whole video covered, remainder rules", () => {
  assert.deepEqual(splitParts(150, 70).map((p) => [p.n, p.start, p.duration]),
    [[1, 0, 70], [2, 70, 70], [3, 140, 10]]);
  assert.deepEqual(splitParts(145, 70).map((p) => [p.start, p.duration]), [[0, 70], [70, 75]]);
  assert.deepEqual(splitParts(65, 70).map((p) => p.duration), [65]);
  assert.deepEqual(splitParts(240, 60).map((p) => p.start), [0, 60, 120, 180]);
  assert.deepEqual(splitParts(0, 70), [{ n: 1, start: 0, duration: 70 }]);
  const parts = splitParts(479, 90);
  assert.equal(parts.reduce((a, p) => a + p.duration, 0), 479);
});

test("partStatus badges", () => {
  assert.equal(partStatus({}), "none");
  assert.equal(partStatus({ lines: [{ time: 0, text: "x" }] }), "script");
  assert.equal(partStatus({ lines: [1], voice: { files: [1] } }), "voice");
  assert.equal(partStatus({ output: { file: "o.mp4" }, voice: { files: [1] } }), "done");
});

test("ensureParts: legacy project migrates to Part 1, work preserved per part", () => {
  const legacy = {
    segment: { start: 10, duration: 60 }, hook: "h", titles: [], captions: [],
    rightsNote: "", lines: [{ time: 0, text: "a" }], voice: null,
    musicFile: null, output: { file: "output.mp4" }, settings: { aspect: "16:9" },
  };
  ensureParts(legacy);
  assert.equal(legacy.parts.length, 1);
  assert.equal(legacy.parts[0].start, 10);
  assert.equal(legacy.parts[0].dir, "");
  assert.equal(partStatus(legacy.parts[0]), "done");
  assert.equal(legacy.segment.duration, 60);
  // switching parts mirrors that part only
  legacy.parts.push({ n: 2, start: 70, duration: 60, dir: "parts/2", hook: "", titles: [],
    captions: [], rightsNote: "", lines: [], voice: null, musicFile: null, output: null, settings: {} });
  legacy.activePart = 2; syncTop(legacy);
  assert.equal(legacy.segment.start, 70);
  assert.equal(legacy.lines.length, 0);
  assert.equal(getPart(legacy, 1).lines.length, 1);
});

test("script prompt: part context", () => {
  const p1 = buildScriptPrompt({ duration: 70, partNumber: 1, partCount: 3 });
  assert.match(p1, /Part 1 of 3/);
  const p2 = buildScriptPrompt({ duration: 70, partNumber: 2, partCount: 3 });
  assert.match(p2, /Part 2 of 3/);
  assert.match(p2, /continuation/i);
  assert.match(p2, /0-based/);
});
