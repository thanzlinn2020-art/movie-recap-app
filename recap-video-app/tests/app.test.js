import test from "node:test";
import assert from "node:assert/strict";
import { parseScript, toPhonetic, buildSrt, parseModelJson, isMostlyMyanmar } from "../server/lib/text.js";
import { buildVideoFilter, buildRenderFilter, buildRenderArgs, outputSize } from "../server/lib/ffmpeg.js";
import { buildScriptPrompt } from "../server/lib/gemini.js";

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
