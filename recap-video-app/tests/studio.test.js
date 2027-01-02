import test from "node:test";
import assert from "node:assert/strict";
import {
  parseSilenceDetect, snapUtterances, countBurmeseSyllables, budgetCheck,
  fitDecision, buildSegments, exportBlockers, buildAudit, buildAss,
  waveformPeaks, parseVolumeDetect, emotionFromEnergy,
} from "../server/lib/studio.js";
import { buildRenderFilter } from "../server/lib/ffmpeg.js";
import { normalizeUtterances, parseGroqTranscript } from "../server/lib/translate.js";

test("VAD parse: silence + speech regions", () => {
  const stderr = [
    "[silencedetect @ 0x1] silence_start: 0",
    "[silencedetect @ 0x1] silence_end: 1.02 | silence_duration: 1.02",
    "[silencedetect @ 0x1] silence_start: 3.5",
    "[silencedetect @ 0x1] silence_end: 5.0 | silence_duration: 1.5",
    "[silencedetect @ 0x1] silence_start: 8.0",
  ].join("\n");
  const vad = parseSilenceDetect(stderr, 10);
  assert.deepEqual(vad.silences, [
    { start: 0, end: 1.02 }, { start: 3.5, end: 5 }, { start: 8, end: 10 },
  ]);
  assert.deepEqual(vad.speech, [{ start: 1.02, end: 3.5 }, { start: 5, end: 8 }]);
});

test("VAD snap: boundaries within ±300ms only, order/neighbours kept", () => {
  const speech = [{ start: 1.02, end: 3.5 }, { start: 5, end: 8 }];
  const out = snapUtterances([
    { start: 1.2, end: 3.35, originalText: "a" },   // snaps to 1.02 / 3.5
    { start: 4.4, end: 7.9, originalText: "b" },    // start too far, end snaps 8
  ], speech);
  assert.equal(out[0].start, 1.02);
  assert.equal(out[0].end, 3.5);
  assert.equal(out[1].start, 4.4);
  assert.equal(out[1].end, 8);
  assert.ok(out[0].end <= out[1].start);
});

test("normalize: never merge across silence >600ms, words preserved", () => {
  const out = normalizeUtterances([
    { start: 0, end: 2, speaker: "A", originalText: "Hello.", words: [{ word: "Hello", start: 0, end: 0.5 }] },
    { start: 2.8, end: 3.2, speaker: "A", originalText: "yes" }, // 800ms gap: NO merge
    { start: 3.5, end: 3.9, speaker: "A", originalText: "ok" },  // tiny but gap 300ms from prev tiny
  ], 70);
  assert.equal(out[0].originalText, "Hello.");
  assert.equal(out[0].words.length, 1);
  assert.ok(out.length >= 2);
  assert.ok(out.every((u, i) => i === 0 || u.start >= out[i - 1].start)); // never reordered
});

test("parseGroqTranscript: word timestamps attached to segments", () => {
  const parsed = parseGroqTranscript({
    language: "english",
    segments: [{ start: 0, end: 2, text: "Hello world", no_speech_prob: 0 }],
    words: [
      { word: "Hello", start: 0.1, end: 0.6 },
      { word: "world", start: 0.7, end: 1.4 },
      { word: "outside", start: 9, end: 9.5 },
    ],
  }, 70);
  assert.deepEqual(parsed.utterances[0].words.map((w) => w.word), ["Hello", "world"]);
  assert.equal(parsed.utterances[0].words[1].start, 0.7);
});

test("Burmese syllables + budget overflow risk", () => {
  assert.equal(countBurmeseSyllables("မင်္ဂလာပါ"), 3); // min-ga-la-pa approx nuclei
  assert.ok(countBurmeseSyllables("ကျွန်တော်တို့ သူတို့ကို တွေ့ခဲ့ပါတယ်") >= 6);
  const ok = budgetCheck("မသွားပါနဲ့နော်", 0, 2500);
  assert.equal(ok.max_chars, 20);
  assert.equal(ok.overflow_risk, false);
  const over = budgetCheck("ဒီစာကြောင်းက အရမ်းရှည်လွန်းပြီး သတ်မှတ်အချိန်ထဲ လုံးဝ မဝင်နိုင်ပါဘူး ထပ်ပြီး ရှည်နေပါတယ်", 0, 1000);
  assert.equal(over.overflow_risk, true);
  assert.equal(over.over_chars, true);
});

test("fitDecision: pad / pace / overflow / unlock spill / still blocked", () => {
  assert.equal(fitDecision({ ttsMs: 1800, startMs: 1000, endMs: 3500 }).fit, "padded");
  const paced = fitDecision({ ttsMs: 3000, startMs: 1000, endMs: 3500 });
  assert.equal(paced.fit, "paced");
  assert.equal(paced.pace_factor, 1.2);
  assert.equal(paced.placed_end_ms, 3500);
  const over = fitDecision({ ttsMs: 4000, startMs: 1000, endMs: 3500 });
  assert.equal(over.fit, "overflow");
  assert.equal(over.overflow_ms, 463); // 4000/1.35=2963 - 2500 slot
  assert.equal(fitDecision({ ttsMs: 4000, startMs: 1000, endMs: 3500, nextStartMs: 9000 }).fit, "gap"); // silence gap usable, no overlap
  const spill = fitDecision({ ttsMs: 4000, startMs: 1000, endMs: 3500, locked: false, nextStartMs: 6000 });
  assert.equal(spill.fit, "spill");
  assert.equal(spill.placed_end_ms, 5000);
  const stillBlocked = fitDecision({ ttsMs: 9000, startMs: 1000, endMs: 3500, locked: false, nextStartMs: 6000 });
  assert.equal(stillBlocked.fit, "overflow"); // would overlap next segment
});

const samplePart = () => ({
  start: 70, duration: 20, settings: { syncLock: true },
  studio: { diarization: "gemini-label", vad: { speech: [1, 2], silences: [1] } },
  lines: [
    { time: 1.2, end: 3.7, speaker: "A", emotion: "angry", originalText: "Why did you lie?",
      text: "ဘာလို့ လိမ်ခဲ့တာလဲ", locked: true, energyDb: -18.5,
      words: [{ word: "Why", start: 1.2, end: 1.5 }] },
    { time: 9, end: 10.5, speaker: "B", originalText: "Sorry.", text: "တောင်းပန်ပါတယ်", locked: false },
  ],
  voice: { name: "Thiha", speed: 1, files: [{ duration: 2.0 }, { duration: 4.0 }] },
});

test("buildSegments: locked model, drift 0, fit per segment", () => {
  const segs = buildSegments(samplePart());
  assert.equal(segs[0].start_ms, 1200);
  assert.equal(segs[0].end_ms, 3700);
  assert.equal(segs[0].duration_ms, 2500);
  assert.equal(segs[0].drift_ms, 0);
  assert.equal(segs[0].placed_start_ms, 1200);
  assert.equal(segs[0].tts.fit, "padded");
  assert.equal(segs[0].energy_db, -18.5);
  assert.equal(segs[1].locked, false);
  assert.equal(segs[1].tts.fit, "spill"); // 4s TTS, slot 1.5s, silence until 20s
});

test("export blockers + audit JSON shape", () => {
  const part = samplePart();
  part.voice.files[0].duration = 12.0; // locked, exceeds slot+silence gap -> overflow
  const segs = buildSegments(part);
  const blockers = exportBlockers(segs);
  assert.equal(blockers.length, 1);
  assert.equal(blockers[0].id, 0);
  assert.ok(blockers[0].overflow_ms > 0);
  const audit = buildAudit(part, { projectId: "abc", partNumber: 2 });
  assert.equal(audit.kind, "timing-audit");
  assert.equal(audit.export_blocked, true);
  assert.equal(audit.max_drift_ms, 0);
  assert.equal(audit.diarization, "gemini-label");
  assert.match(audit.ambience, /not true stem separation/);
  const s0 = audit.segments[0];
  for (const k of ["start_ms", "end_ms", "duration_ms", "drift_ms", "speaker_id",
    "emotion_tag", "source_text", "burmese_text", "words", "budget", "tts"]) {
    assert.ok(k in s0, k);
  }
});

test("ASS: exact times, Myanmar font, narration marker stripped", () => {
  const ass = buildAss([
    { time: 1.2, end: 3.7, speaker: "A", text: "ဘာလို့ လိမ်ခဲ့တာလဲ" },
    { time: 5.5, text: "(N) သူ မျက်နှာလွှဲလိုက်တယ်" },
  ], 20, { width: 720, height: 1280 });
  assert.match(ass, /PlayResX: 720/);
  assert.match(ass, /Noto Sans Myanmar/);
  assert.match(ass, /Dialogue: 0,0:00:01\.20,0:00:03\.70,Default,A/);
  assert.ok(!ass.includes("(N)"));
});

test("waveform peaks from synthetic PCM", () => {
  const pcm = Buffer.alloc(8000 * 2); // 1s at 8kHz, silence
  for (let i = 4000; i < 4400; i++) pcm.writeInt16LE(16000, i * 2); // burst middle
  const peaks = waveformPeaks(pcm, 10);
  assert.equal(peaks.length, 10);
  assert.equal(peaks[0], 0);
  assert.ok(peaks[5] > 0.4);
  assert.deepEqual(waveformPeaks(Buffer.alloc(0)), []);
});

test("energy parse + emotion heuristic", () => {
  const e = parseVolumeDetect("mean_volume: -18.5 dB\nmax_volume: -2.1 dB");
  assert.equal(e.meanDb, -18.5);
  assert.equal(e.peakDb, -2.1);
  assert.equal(emotionFromEnergy(-10), "shout");
  assert.equal(emotionFromEnergy(-42), "whisper");
  assert.equal(emotionFromEnergy(-25), "normal");
  assert.equal(emotionFromEnergy(-10, "angry"), "angry"); // Gemini emotion wins
});

test("render filter: locked clips adelay exact, atempo, clamp, duck, burn subs", () => {
  const f = buildRenderFilter({
    duration: 20, aspect: "9:16", hasAudio: true, originalVolume: 0.3,
    voiceClips: [
      { startMs: 1200, paceFactor: 1.2, trimMs: 2500 },
      { startMs: 9000, paceFactor: 1, trimMs: 1500 },
    ],
    duckAmbience: true, subtitleFile: "/tmp/burn-subs.ass",
  });
  assert.match(f, /adelay=1200\|1200/);
  assert.match(f, /adelay=9000\|9000/);
  assert.match(f, /atempo=1\.200/);
  assert.match(f, /atrim=0:2\.500/);
  assert.match(f, /sidechaincompress/);
  assert.match(f, /subtitles='\/tmp\/burn-subs\.ass'/);
  // No burn/duck by default: subtitle-free, plain mix
  const plain = buildRenderFilter({
    duration: 20, aspect: "9:16", hasAudio: true, originalVolume: 0.15, voiceTimes: [0],
  });
  assert.ok(!plain.includes("subtitles="));
  assert.ok(!plain.includes("sidechaincompress"));
});
