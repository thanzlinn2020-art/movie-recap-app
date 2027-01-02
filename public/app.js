import {
  formatBytes, formatDuration, buildSrtFromCues, cueTimeline,
  cueTimelineFromChunks, scaleCues, applyCueOffset, alignCuesToWords,
  estimateNarrationSeconds, encodeWav, bytesToBase64, clamp,
  splitTextChunks, concatAudioBlobs, FILTERS,
  effectiveDuration, appliedPlaybackRate, autoFitSpeed, clampSubtitlePos,
  segmentCount, audioChunkRanges, splitSamples, frameCountForSegment, speechBounds,
  framesForChunk, snapSubtitlePos, fontFamilyFromFileName, isSupportedFontFile,
  parseTimedScript, stripTimedScript, timedSegmentCues,
  formatScriptTime, parseScriptTime, buildTimedScript,
  createLatestToken, computeFraming, outputSizeForAspect, easyStepStates,
  detectSceneCuts, snapToSceneCuts, subtitlePreset, fitSegmentRate,
  FRAMING_ASPECTS, FRAMING_MODES,
} from "./utils.js";

const $ = (id) => document.getElementById(id);
// One automatic retry on network failure: on slow mobile/VPN connections
// a large upload can drop mid-flight ("Failed to fetch") and a single
// retry usually gets through without the user starting over.
async function fetchWithRetry(url, options) {
  try {
    return await fetch(url, options);
  } catch (err) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    try {
      return await fetch(url, options);
    } catch {
      throw new Error("အင်တာနက် ချိတ်ဆက်မှု ပြတ်သွားပါတယ်။ လိုင်းကောင်းတဲ့နေရာမှာ ထပ်စမ်းကြည့်ပါ။");
    }
  }
}
const MAX_VIDEO_BYTES = Math.floor(1.5 * 1024 * 1024 * 1024);
const WARN_VIDEO_BYTES = 200 * 1024 * 1024;
const DECODE_AUDIO_MAX_BYTES = 150 * 1024 * 1024;
const MAX_VIDEO_SECONDS = 60 * 60;
const SEGMENT_LENGTHS = [60, 120, 180]; // selectable part lengths (seconds)
const AUDIO_CHUNK_SECONDS = 55; // max WAV chunk sent per AI request (body cap)
const MAX_TRANSCRIPT_CHARS = 40000;
const MAX_NARRATION_BYTES = 100 * 1024 * 1024;
const MAX_SCRIPT_CHARS = 16000;
// Small TTS chunks (~10 s of speech each): subtitle cues anchor to each
// chunk's real duration, so timing drift cannot accumulate past one chunk.
const TTS_CHUNK_CHARS = 150;
const MAX_PAYLOAD_CHARS = 3_700_000; // safely under Vercel's 4.5 MB body cap

const state = {
  step: 1,
  videoFile: null,
  videoUrl: null,
  videoDuration: 0,
  videoWidth: 0,
  videoHeight: 0,
  segmentSeconds: (() => {
    try {
      const saved = Number(localStorage.getItem("segmentSeconds"));
      return SEGMENT_LENGTHS.includes(saved) ? saved : 60;
    } catch { return 60; }
  })(),
  segmentIndex: 0, // 0-based part number
  segmentStart: 0,
  segmentEnd: 0,
  audioCaptureCancelled: false,
  narrationBlob: null,
  narrationUrl: null,
  narrationDuration: 0,
  narrationName: "narration.wav",
  narrationIsAi: false,
  narrationBakedSpeed: 1, // speed already baked into the narration file
  narrationSpeedApplied: false, // true when generation baked the slider speed
  narrationChunks: null, // [{text, duration}] per TTS chunk, file timeline
  narrationSegments: null, // [{start, text, duration, blob}] time-anchored narration
  narrationScript: null, // script snapshot the narration was generated from
  alignedCues: null, // word-aligned cues, narration-file timeline
  alignedScript: null, // script snapshot the alignment was computed for
  alignBusy: false,
  narrationId: 0, // bumps on every new/cleared narration (race guard)
  alignAttemptKey: null, // "narrationId:script" last auto/manual attempt
  autoAlignNoTranscriberNoted: false, // 501 note shown once per session
  flip: false,
  logo: false, // LYNN AI STORIES watermark on export
  sceneCuts: [], // detected scene-cut times (seconds from segment start)
  // Output framing (aspect / background-blur fill / crop), persisted.
  framing: (() => {
    const fallback = { aspect: "original", fit: "crop", zoom: 1, panX: 0, panY: 0 };
    try {
      const saved = JSON.parse(localStorage.getItem("framingSettings") || "null");
      if (!saved || typeof saved !== "object") return fallback;
      return {
        aspect: FRAMING_ASPECTS.includes(saved.aspect) ? saved.aspect : "original",
        fit: FRAMING_MODES.includes(saved.fit) ? saved.fit : "crop",
        zoom: clamp(Number(saved.zoom) || 1, 1, 2.5),
        panX: clamp(Number(saved.panX) || 0, -1, 1),
        panY: clamp(Number(saved.panY) || 0, -1, 1),
      };
    } catch { return fallback; }
  })(),
  subtitlePos: { x: 0.5, y: 0.9 }, // dragged subtitle centre, normalized
  thumbnailBlob: null,
  thumbnailUrl: null,
  thumbnailSource: null, // "frame" (manual) | "ai"
  aiThumbnailImage: null, // HTMLImageElement drawn by Gemini (no text in it)
  aiThumbnailUrl: null,
  aiThumbnailBusy: false,
  blurRect: null, // normalized {x, y, w, h} relative to the OUTPUT frame
  drawingBlur: false,
  resultBlob: null,
  resultUrl: null,
  resultExt: "mp4",
  exporting: false,
  exportCancelled: false,
  easyBusy: false, // one-tap Generate flow is running
};

// Latest-wins guard: a background alignment that finishes after the
// narration/script/part changed must never overwrite newer state.
const alignGuard = createLatestToken();
function invalidateAlignment() {
  alignGuard.invalidate();
  state.alignBusy = false;
  const btn = $("alignBtn");
  if (btn) btn.textContent = "🎯 အသံနဲ့ စာတန်းထိုး အချိန်ညှိမယ်";
}

// ---------- status ----------
let statusTimer = null;
function showStatus(message, kind = "info", sticky = false) {
  const el = $("status");
  el.textContent = message;
  el.className = `status ${kind}`;
  el.hidden = false;
  el.scrollIntoView({ behavior: "smooth", block: "nearest" });
  clearTimeout(statusTimer);
  if (!sticky && kind !== "error") {
    statusTimer = setTimeout(() => { el.hidden = true; }, 6000);
  }
}
function clearStatus() { $("status").hidden = true; }

// ---------- segments (1 / 2 / 3-minute parts) ----------
function segmentLengthLabel(seconds = state.segmentSeconds) {
  if (seconds === 120) return "၂ မိနစ်";
  if (seconds === 180) return "၃ မိနစ်";
  return "၁ မိနစ် (စက္ကန့် ၆၀)";
}
function totalSegments() {
  return segmentCount(state.videoDuration, state.segmentSeconds);
}
function updateSegmentLengthUi() {
  $("segmentLengthSelect").value = String(state.segmentSeconds);
  const parts60 = segmentCount(MAX_VIDEO_SECONDS, state.segmentSeconds);
  $("partLengthLimit").textContent =
    `တစ်ခါလုပ်ရင် ${segmentLengthLabel()} စာ အပိုင်းတစ်ပိုင်းစီ လုပ်ရပါတယ် ` +
    `(အပိုင်းကြာချိန် ၁ / ၂ / ၃ မိနစ် ရွေးနိုင်ပါတယ်)`;
  $("segmentLengthInfo").textContent =
    `အပိုင်းတစ်ပိုင်းက ${segmentLengthLabel()} ကြာပါမယ်။ မိနစ် ၆၀ ဗီဒီယိုဆိုရင် ` +
    `အပိုင်း ${parts60} ပိုင်း ဖြစ်ပါမယ်။ အပိုင်း ရှည်လေလေ AI အကြိမ်ရေ၊ quota နဲ့ ` +
    `ထုတ်ချိန် (realtime မို့ အပိုင်းကြာချိန်လောက်) ပိုကုန်လေလေပါ။ ` +
    "ထုတ်နေချိန် ဖုန်း screen ကို ဖွင့်ထားပေးပါ။";
  $("consentFramesText").textContent =
    `ပုံ အများဆုံး ${frameCountForSegment(state.segmentSeconds)} ပုံနဲ့ ` +
    "အဲဒီအပိုင်းရဲ့ ထုတ်ယူထားတဲ့ အသံ (အသံရှည်ရင် အပိုင်းငယ်ခွဲပြီး) ကိုပဲ";
  $("exportRealtimeInfo").textContent =
    `ရွေးထားတဲ့ အပိုင်းကိုပဲ ပြင်ပြီး ထုတ်မှာပါ။ ပြင်ဆင်တာနဲ့ ထုတ်တာအားလုံး ` +
    `ဖုန်းပေါ်မှာပဲ လုပ်တာပါ။ ဆာဗာဆီ မတင်ပါဘူး။ ထုတ်တာက realtime ဖြစ်လို့ ` +
    `${segmentLengthLabel()} စာ အပိုင်းဆိုရင် ထုတ်ချိန် ${segmentLengthLabel()} လောက် ` +
    "ကြာနိုင်ပါတယ်။ ထုတ်နေချိန် ဖုန်း screen ကို ဖွင့်ထားပေးပါ။";
}
function segmentLength() {
  return Math.max(0, state.segmentEnd - state.segmentStart);
}
function partLabel() {
  return `အပိုင်း ${state.segmentIndex + 1}`;
}
function applySegment(index) {
  state.segmentIndex = clamp(index, 0, totalSegments() - 1);
  state.segmentStart = state.segmentIndex * state.segmentSeconds;
  state.segmentEnd = Math.min(state.videoDuration, state.segmentStart + state.segmentSeconds);
  $("segmentInput").value = String(state.segmentIndex + 1);
  $("segmentInput").max = String(totalSegments());
  $("segmentInfo").textContent =
    `${partLabel()} / စုစုပေါင်း ${totalSegments()} ပိုင်း · ` +
    `${formatDuration(state.segmentStart)}–${formatDuration(state.segmentEnd)} ` +
    `(ကြာချိန် ${formatDuration(segmentLength())})`;
  $("prevSegmentBtn").disabled = state.segmentIndex <= 0;
  $("nextSegmentBtn").disabled = state.segmentIndex >= totalSegments() - 1;
  $("trimStart").value = "0";
  $("trimEnd").value = String(segmentLength());
  const preview = $("videoPreview");
  if (preview.src) preview.currentTime = state.segmentStart;
  if (typeof refreshSpeedInfo === "function") refreshSpeedInfo();
  $("generateCaptionBtn").disabled =
    captionBusy || !($("captionConsent").checked && $("scriptText").value.trim());
  maybeRenderLineEditor();
  updateEasyPanel();
}
function clearPartWork() {
  invalidateAlignment();
  state.narrationId += 1;
  state.alignAttemptKey = null;
  $("scriptText").value = "";
  if (state.narrationUrl) URL.revokeObjectURL(state.narrationUrl);
  if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
  state.narrationBlob = null;
  state.narrationUrl = null;
  state.narrationDuration = 0;
  state.narrationBakedSpeed = 1;
  state.narrationSpeedApplied = false;
  state.narrationChunks = null;
  state.narrationSegments = null;
  state.narrationScript = null;
  state.alignedCues = null;
  state.alignedScript = null;
  $("subtitleOffsetRange").value = "0";
  if (state.thumbnailUrl) URL.revokeObjectURL(state.thumbnailUrl);
  state.thumbnailBlob = null;
  state.thumbnailUrl = null;
  state.thumbnailSource = null;
  if (state.aiThumbnailUrl) URL.revokeObjectURL(state.aiThumbnailUrl);
  state.aiThumbnailImage = null;
  state.aiThumbnailUrl = null;
  $("thumbnailWrap").hidden = true;
  $("aiTitleWrap").hidden = true;
  $("aiTitleChips").innerHTML = "";
  $("aiThumbnailRegenBtn").hidden = true;
  state.resultBlob = null;
  state.resultUrl = null;
  $("narrationWrap").hidden = true;
  $("resultWrap").hidden = true;
  refreshButtons();
  refreshTimingInfo();
}
function hasPartWork() {
  return Boolean($("scriptText").value.trim() || state.narrationBlob || state.resultBlob);
}
function confirmClearPartWork(actionText) {
  if (!hasPartWork()) return true;
  const ok = confirm(
    `${actionText} လက်ရှိအပိုင်းရဲ့ စာသား၊ အသံနဲ့ ထုတ်ပြီးသား ဗီဒီယို ပျောက်သွားပါမယ်။\n` +
    "လိုရင် အရင် ဒေါင်းလုဒ် လုပ်ထားပါ။ ပြောင်းမလား။",
  );
  if (ok) clearPartWork();
  return ok;
}
function switchSegment(index) {
  const target = clamp(index, 0, totalSegments() - 1);
  if (target === state.segmentIndex) { applySegment(target); return; }
  if (!confirmClearPartWork(`အပိုင်း ${target + 1} ကို ပြောင်းရင်`)) {
    applySegment(state.segmentIndex);
    return;
  }
  applySegment(target);
  showStatus(`${partLabel()} (${formatDuration(state.segmentStart)}–${formatDuration(state.segmentEnd)}) ကို ရွေးပြီးပါပြီ။`, "ok");
}
function switchSegmentLength(seconds) {
  const next = SEGMENT_LENGTHS.includes(seconds) ? seconds : 60;
  if (next === state.segmentSeconds) { updateSegmentLengthUi(); return; }
  if (!confirmClearPartWork(`အပိုင်းကြာချိန်ကို ${segmentLengthLabel(next)} သို့ ပြောင်းရင်`)) {
    updateSegmentLengthUi(); // revert the select to the current length
    return;
  }
  const keepStart = state.segmentStart;
  state.segmentSeconds = next;
  try { localStorage.setItem("segmentSeconds", String(next)); } catch { /* private mode */ }
  updateSegmentLengthUi();
  // Keep the same point in the video: map the old start time to its new part.
  applySegment(Math.floor(keepStart / next));
  showStatus(
    state.videoFile
      ? `အပိုင်းကြာချိန်ကို ${segmentLengthLabel()} လို့ ပြောင်းပြီးပါပြီ။ ` +
        `စုစုပေါင်း ${totalSegments()} ပိုင်း ရှိပြီး ${partLabel()} ` +
        `(${formatDuration(state.segmentStart)}–${formatDuration(state.segmentEnd)}) ကို ရွေးထားပါတယ်။`
      : `အပိုင်းကြာချိန်ကို ${segmentLengthLabel()} လို့ သတ်မှတ်ပြီးပါပြီ။`,
    "ok",
  );
}
$("segmentLengthSelect").addEventListener("change", () => {
  switchSegmentLength(Number($("segmentLengthSelect").value));
});
updateSegmentLengthUi();
$("prevSegmentBtn").addEventListener("click", () => switchSegment(state.segmentIndex - 1));
$("nextSegmentBtn").addEventListener("click", () => switchSegment(state.segmentIndex + 1));
$("segmentInput").addEventListener("change", () => {
  const n = Number($("segmentInput").value);
  if (!Number.isFinite(n) || n < 1) { applySegment(state.segmentIndex); return; }
  switchSegment(Math.round(n) - 1);
});

// ---------- step navigation ----------
function canGoTo(step) {
  if (step === 1) return true;
  if (step === 2) return Boolean(state.videoFile);
  if (step === 3) return Boolean(state.videoFile && $("scriptText").value.trim());
  if (step === 4) return Boolean(state.videoFile && $("scriptText").value.trim());
  return false;
}
function goToStep(step) {
  if (!canGoTo(step)) {
    showStatus(
      step === 2
        ? "အရင်ဆုံး ဗီဒီယို ရွေးပေးပါ။"
        : "အရင်ဆုံး စာသား ရှိအောင် လုပ်ပေးပါ။",
      "error",
    );
    return;
  }
  state.step = step;
  if (step !== 4) $("editVideo").pause(); // preview loop stops itself too
  for (let i = 1; i <= 4; i++) $(`step${i}`).hidden = i !== step;
  document.querySelectorAll("#stepIndicator button").forEach((btn) => {
    const n = Number(btn.dataset.goto);
    if (n === step) btn.setAttribute("aria-current", "step");
    else btn.removeAttribute("aria-current");
    btn.classList.toggle("done", n < step);
    btn.disabled = !canGoTo(n) && n !== step;
  });
  if (step === 3) refreshSpeedInfo();
  if (step === 4) {
    setupEditStep();
    // Panel was hidden a moment ago; reposition once layout is real.
    requestAnimationFrame(() => {
      updateSubtitlePreview();
      renderBlurRect();
    });
  }
  clearStatus();
  window.scrollTo({ top: 0, behavior: "smooth" });
  refreshButtons();
}
document.querySelectorAll("#stepIndicator button").forEach((btn) => {
  btn.addEventListener("click", () => goToStep(Number(btn.dataset.goto)));
});
document.querySelectorAll("[data-back]").forEach((btn) => {
  btn.addEventListener("click", () => goToStep(Number(btn.dataset.back)));
});
$("toStep2Btn").addEventListener("click", () => goToStep(2));
$("toStep3Btn").addEventListener("click", () => goToStep(3));
$("toStep4Btn").addEventListener("click", () => {
  if (!state.narrationBlob) {
    const ok = confirm("ဇာတ်လမ်းပြောအသံ မရှိသေးပါဘူး။ အသံမပါဘဲ ဆက်သွားမလား။");
    if (!ok) return;
  }
  goToStep(4);
});

function refreshButtons() {
  $("toStep2Btn").disabled = !state.videoFile;
  $("generateScriptBtn").disabled = !($("scriptConsent").checked && state.videoFile);
  $("toStep3Btn").disabled = !$("scriptText").value.trim();
  $("generateTtsBtn").disabled = !($("ttsConsent").checked && $("scriptText").value.trim());
  $("aiThumbnailBtn").disabled =
    state.aiThumbnailBusy || !($("aiThumbnailConsent").checked && state.videoFile);
  $("aiThumbnailRegenBtn").disabled = state.aiThumbnailBusy;
  $("scriptCount").textContent = `စာလုံး ${$("scriptText").value.trim().length} လုံး`;
  $("alignBtn").disabled = state.alignBusy ||
    !(state.narrationBlob && $("scriptText").value.trim());
  $("generateCaptionBtn").disabled =
    captionBusy || !($("captionConsent").checked && $("scriptText").value.trim());
  maybeRenderLineEditor();
  updateEasyPanel();
}
$("scriptConsent").addEventListener("change", refreshButtons);
$("ttsConsent").addEventListener("change", refreshButtons);
$("aiThumbnailConsent").addEventListener("change", refreshButtons);
$("captionConsent").addEventListener("change", refreshButtons);
// Auto-align opt-out: default ON, remembered on this phone.
try {
  $("autoAlign").checked = localStorage.getItem("autoAlignSubtitles") !== "0";
} catch { /* private mode: keep the default checked */ }
$("autoAlign").addEventListener("change", () => {
  try {
    localStorage.setItem("autoAlignSubtitles", $("autoAlign").checked ? "1" : "0");
  } catch { /* private mode */ }
  refreshButtons();
});
$("scriptText").addEventListener("input", () => {
  // Editing the script invalidates chunk/aligned timing automatically:
  // currentCues() compares against the narration/alignment snapshots.
  // An alignment still running for the old script is stale: drop it.
  if (state.alignBusy) invalidateAlignment();
  refreshButtons();
  refreshTimingInfo();
  updateSubtitlePreview();
});

// ---------- step 1: video ----------
function loadVideoMetadata(url) {
  return new Promise((resolve, reject) => {
    const v = document.createElement("video");
    v.preload = "metadata";
    v.muted = true;
    v.playsInline = true;
    v.onloadedmetadata = () => resolve({
      duration: v.duration, width: v.videoWidth, height: v.videoHeight,
    });
    v.onerror = () => reject(new Error("metadata"));
    v.src = url;
  });
}

$("videoInput").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file) return;
  const isMp4 = file.type === "video/mp4" || /\.mp4$/i.test(file.name);
  if (!isMp4) {
    showStatus("MP4 ဖိုင်ပဲ ရွေးလို့ရပါတယ်။ တခြားဖိုင်ပုံစံ ရွေးပေးပါ။", "error");
    return;
  }
  if (file.size > MAX_VIDEO_BYTES) {
    showStatus(`ဖိုင်က ${formatBytes(file.size)} ရှိပြီး 1.5 GB ထက် ကြီးနေပါတယ်။ ပိုသေးတဲ့ ဖိုင် ရွေးပေးပါ။`, "error");
    return;
  }
  const url = URL.createObjectURL(file);
  let meta;
  try {
    meta = await loadVideoMetadata(url);
  } catch {
    URL.revokeObjectURL(url);
    showStatus("ဒီဗီဒီယိုကို ဖတ်လို့မရပါဘူး။ တခြား MP4 ဖိုင် စမ်းကြည့်ပါ။", "error");
    return;
  }
  if (!Number.isFinite(meta.duration) || meta.duration <= 0) {
    URL.revokeObjectURL(url);
    showStatus("ဗီဒီယို ကြာချိန်ကို ဖတ်လို့မရပါဘူး။ တခြားဖိုင် စမ်းကြည့်ပါ။", "error");
    return;
  }
  if (meta.duration > MAX_VIDEO_SECONDS + 0.5) {
    URL.revokeObjectURL(url);
    showStatus(`ဗီဒီယိုက ${formatDuration(meta.duration)} ကြာပြီး မိနစ် ၆၀ ထက် ရှည်နေပါတယ်။ တိုအောင် ဖြတ်ပြီးမှ ပြန်ရွေးပေးပါ။`, "error");
    return;
  }
  if (state.videoUrl) URL.revokeObjectURL(state.videoUrl);
  state.videoFile = file;
  state.videoUrl = url;
  state.videoDuration = meta.duration;
  state.videoWidth = meta.width;
  state.videoHeight = meta.height;
  state.blurRect = null;
  clearPartWork();
  $("resultWrap").hidden = true;
  $("videoPreview").src = url;
  $("videoInfo").textContent =
    `${file.name} · ${formatBytes(file.size)} · ကြာချိန် ${formatDuration(meta.duration)} · ${meta.width}×${meta.height}`;
  $("videoPreviewWrap").hidden = false;
  applySegment(0);
  if (file.size > WARN_VIDEO_BYTES) {
    showStatus(
      `ဗီဒီယို ရွေးပြီးပါပြီ။ ဖိုင်က ${formatBytes(file.size)} ကြီးလို့ ဖုန်း memory လေးနိုင်ပါတယ်။ ` +
      `${segmentLengthLabel()} စာ အပိုင်းလိုက် (${totalSegments()} ပိုင်း) လုပ်ရပါမယ်။`,
      "info",
    );
  } else {
    showStatus(
      `ဗီဒီယို ရွေးပြီးပါပြီ။ စုစုပေါင်း ${totalSegments()} ပိုင်း ရှိပါတယ်။ လုပ်မယ့် အပိုင်း ရွေးပြီး ရှေ့ဆက်နိုင်ပါပြီ။`,
      "ok",
    );
  }
  refreshButtons();
});

$("removeVideoBtn").addEventListener("click", () => {
  $("videoPreview").pause();
  $("videoPreview").removeAttribute("src");
  $("videoPreview").load();
  if (state.videoUrl) URL.revokeObjectURL(state.videoUrl);
  state.videoFile = null;
  state.videoUrl = null;
  state.videoDuration = 0;
  state.segmentIndex = 0;
  state.segmentStart = 0;
  state.segmentEnd = 0;
  clearPartWork();
  $("videoPreviewWrap").hidden = true;
  refreshButtons();
});

// ---------- step 2: script ----------
$("useOwnScriptBtn").addEventListener("click", () => {
  const own = $("ownScript").value.trim();
  if (!own) {
    showStatus("ကိုယ်ပိုင်စာသား မရေးရသေးပါဘူး။ အဆင့် ၁ မှာ ရေးနိုင်သလို အောက်က စာသားကွက်ထဲမှာလည်း တိုက်ရိုက် ရေးနိုင်ပါတယ်။", "error");
    $("scriptText").focus();
    return;
  }
  $("scriptText").value = own;
  showStatus("ကိုယ်ပိုင်စာသားကို သုံးလိုက်ပါပြီ။ ပြင်ချင်တာ ပြင်ပြီးရင် ရှေ့ဆက်နိုင်ပါပြီ။", "ok");
  refreshButtons();
});

$("copyScriptBtn").addEventListener("click", async () => {
  const text = $("scriptText").value.trim();
  if (!text) { showStatus("ကူးဖို့ စာသား မရှိသေးပါဘူး။", "error"); return; }
  try {
    await navigator.clipboard.writeText(text);
    showStatus("စာသားကို ကူးပြီးပါပြီ။", "ok");
  } catch {
    $("scriptText").select();
    showStatus("အလိုအလျောက် ကူးလို့မရလို့ စာသားကို ရွေးပေးထားပါတယ်။ ကိုယ်တိုင် ကူးပေးပါ။", "error");
  }
});

// ---------- per-line script editor ----------
// Rows mirror the timestamped script; applying rewrites the textarea.
// Narration staleness needs no extra flag: currentCues()/export compare
// the script against state.narrationScript, so any edit automatically
// stops the old narration segments from being treated as current.
let lineEditorRenderedFor = null;
function lineRowElement(line) {
  const row = document.createElement("div");
  row.className = "line-row";
  const time = document.createElement("input");
  time.type = "text";
  time.className = "line-time";
  time.value = formatScriptTime(line.start);
  time.inputMode = "numeric";
  time.setAttribute("aria-label", "စမယ့် အချိန် မိနစ် စက္ကန့်");
  const text = document.createElement("textarea");
  text.className = "line-text";
  text.rows = 2;
  text.value = line.text;
  text.setAttribute("aria-label", "စာကြောင်း စာသား");
  const del = document.createElement("button");
  del.type = "button";
  del.className = "btn btn-small btn-ghost line-delete";
  del.textContent = "ဖျက်";
  del.setAttribute("aria-label", "ဒီစာကြောင်း ဖျက်မယ်");
  del.addEventListener("click", () => row.remove());
  row.append(time, text, del);
  return row;
}
function maybeRenderLineEditor() {
  const script = $("scriptText").value.trim();
  if (script === lineEditorRenderedFor) return;
  lineEditorRenderedFor = script;
  const lines = parseTimedScript(script);
  $("lineEditorWrap").hidden = !lines;
  const rows = $("lineEditorRows");
  rows.replaceChildren();
  if (lines) for (const line of lines) rows.appendChild(lineRowElement(line));
}
$("addLineBtn").addEventListener("click", () => {
  const rows = [...$("lineEditorRows").querySelectorAll(".line-row")];
  const lastTime = rows.length
    ? parseScriptTime(rows[rows.length - 1].querySelector(".line-time").value) ?? 0
    : 0;
  const row = lineRowElement({ start: lastTime + 5, text: "" });
  $("lineEditorRows").appendChild(row);
  row.querySelector(".line-text").focus();
});
$("applyLinesBtn").addEventListener("click", () => {
  const lines = [];
  for (const row of $("lineEditorRows").querySelectorAll(".line-row")) {
    const timeText = row.querySelector(".line-time").value;
    const text = row.querySelector(".line-text").value.trim();
    if (!text) continue;
    const start = parseScriptTime(timeText);
    if (start === null) {
      $("lineEditorNote").textContent =
        `အချိန် "${timeText}" ပုံစံ မမှန်ပါဘူး။ 0:07 လို မိနစ်:စက္ကန့် ပုံစံ ရေးပေးပါ။`;
      return;
    }
    lines.push({ start, text });
  }
  if (lines.length < 2) {
    $("lineEditorNote").textContent = "စာကြောင်း အနည်းဆုံး ၂ ကြောင်း ရှိရပါမယ်။";
    return;
  }
  const hadNarration = Boolean(state.narrationBlob);
  $("scriptText").value = buildTimedScript(lines);
  lineEditorRenderedFor = null; // re-render rows from the applied script
  $("scriptText").dispatchEvent(new Event("input", { bubbles: true }));
  const stale = hadNarration && state.narrationScript !== $("scriptText").value.trim();
  $("lineEditorNote").textContent = stale
    ? "စာသား ပြင်ပြီးပါပြီ။ အသံက စာသားဟောင်းနဲ့ ထုတ်ထားတာမို့ အဆင့် ၃ မှာ အသံ ပြန်ထုတ်ပေးပါ။"
    : "စာသား ပြင်ပြီးပါပြီ။";
  showStatus("စာကြောင်းလိုက် ပြင်ထားတာကို စာသားထဲ ထည့်ပြီးပါပြီ။", "ok");
});

// ---------- caption / title generator ----------
let captionBusy = false;
async function copyText(text, okMessage) {
  try {
    await navigator.clipboard.writeText(text);
    showStatus(okMessage, "ok");
  } catch {
    showStatus("အလိုအလျောက် ကူးလို့မရပါဘူး။ စာသားကို ဖိနှိပ်ပြီး ကိုယ်တိုင် ကူးပေးပါ။", "error");
  }
}
$("copyOwnCaptionBtn").addEventListener("click", () => {
  const text = $("ownCaption").value.trim();
  if (!text) { showStatus("ကိုယ်ပိုင် caption မရေးရသေးပါဘူး။", "error"); return; }
  copyText(text, "ကိုယ်ပိုင် caption ကို ကူးပြီးပါပြီ။");
});
$("generateCaptionBtn").addEventListener("click", async () => {
  const script = $("scriptText").value.trim();
  if (!script || captionBusy) return;
  captionBusy = true;
  const btn = $("generateCaptionBtn");
  btn.textContent = "Caption ထုတ်နေပါတယ်… ခဏစောင့်ပါ";
  refreshButtons();
  try {
    const response = await fetchWithRetry("/api/caption", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ consent: true, script: script.slice(0, 4000) }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.captions?.length) {
      throw new Error(data?.error || "Caption မထုတ်ပေးနိုင်ခဲ့ပါဘူး။ ထပ်စမ်းကြည့်ပါ။");
    }
    const wrap = $("captionOptions");
    wrap.replaceChildren();
    for (const caption of data.captions) {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "btn btn-ghost caption-option";
      option.textContent = caption;
      option.addEventListener("click", () => {
        $("ownCaption").value = caption;
        copyText(caption, "Caption ကို ကူးပြီးပါပြီ။");
      });
      wrap.appendChild(option);
    }
    $("captionOptionsWrap").hidden = false;
    showStatus("Caption ၃ ခု ရပါပြီ။ ကြိုက်တာကို နှိပ်ရင် ကူးပေးပါမယ်။", "ok");
  } catch (err) {
    showStatus(err.message || "Caption ထုတ်တာ အဆင်မပြေဖြစ်သွားပါတယ်။", "error");
  } finally {
    captionBusy = false;
    btn.textContent = "AI နဲ့ caption ထုတ်မယ်";
    refreshButtons();
  }
});

function seekVideo(video, time) {
  return new Promise((resolve, reject) => {
    // Already there with a frame ready: setting currentTime again may not
    // fire "seeked" at all, which used to hang until the timeout.
    if (Math.abs(video.currentTime - time) < 0.05 && video.readyState >= 2) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("seek-timeout"));
    }, 10000);
    const onSeeked = () => { cleanup(); resolve(); };
    const onError = () => { cleanup(); reject(new Error("seek-error")); };
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("error", onError);
    };
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("error", onError);
    video.currentTime = time;
  });
}

async function extractFrames() {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = state.videoUrl;
  await new Promise((resolve, reject) => {
    video.onloadedmetadata = resolve;
    video.onerror = () => reject(new Error("load"));
  });
  const duration = segmentLength();
  const count = frameCountForSegment(duration);
  const scale = Math.min(1, 480 / (video.videoWidth || 480));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(2, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(2, Math.round(video.videoHeight * scale));
  const ctx = canvas.getContext("2d");
  const frames = [];
  for (let i = 0; i < count; i++) {
    const t = state.segmentStart + ((i + 0.5) * duration) / count;
    await seekVideo(video, Math.min(t, Math.max(state.segmentStart, state.segmentEnd - 0.05)));
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.6));
    if (!blob) continue;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    // `at` = seconds from segment start, used to distribute frames to
    // audio chunks and sent to the server so the script stays in sync
    // with who/what is on screen at each point.
    frames.push({
      mimeType: "image/jpeg",
      data: bytesToBase64(bytes),
      at: ((i + 0.5) * duration) / count,
    });
  }
  video.removeAttribute("src");
  video.load();
  if (!frames.length) throw new Error("no-frames");
  return frames;
}

/**
 * Scene-cut scan: sample mean brightness every ~1.5 s on a tiny canvas;
 * sharp luma jumps mark cuts. Best-effort — failures leave cuts empty and
 * narration keeps its script timestamps.
 */
async function scanSceneCuts() {
  try {
    const video = document.createElement("video");
    video.muted = true; video.playsInline = true; video.preload = "auto";
    video.src = state.videoUrl;
    await new Promise((resolve, reject) => {
      video.onloadedmetadata = resolve; video.onerror = () => reject(new Error("load"));
    });
    const canvas = document.createElement("canvas");
    canvas.width = 48; canvas.height = 48;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const duration = segmentLength();
    const step = Math.max(1.5, duration / 60);
    const samples = [];
    for (let t = 0; t < duration; t += step) {
      await seekVideo(video, Math.min(state.segmentStart + t, Math.max(state.segmentStart, state.segmentEnd - 0.05)));
      ctx.drawImage(video, 0, 0, 48, 48);
      const data = ctx.getImageData(0, 0, 48, 48).data;
      let sum = 0, n = 0;
      for (let i = 0; i < data.length; i += 16) {
        sum += (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) / 255;
        n++;
      }
      samples.push({ at: t, luma: n ? sum / n : 0 });
    }
    video.removeAttribute("src"); video.load();
    state.sceneCuts = detectSceneCuts(samples);
  } catch { state.sceneCuts = []; }
  return state.sceneCuts;
}

async function decodeSegmentAudioChunks() {
  // Whole-file decode + slice. Only for files small enough for phone memory.
  const arrayBuffer = await state.videoFile.arrayBuffer();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) throw new Error("no-audiocontext");
  const ctx = new AudioCtx();
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(arrayBuffer);
  } finally {
    ctx.close().catch(() => {});
  }
  return renderSegmentAudioChunks(decoded);
}

/**
 * Render the segment audio at 16 kHz mono and split it into WAV chunks.
 * A 2–3 minute WAV would exceed Vercel's 4.5 MB request cap, so longer
 * parts are sent as ≤55-second chunks. Parts of ≤60 seconds stay a single
 * chunk, exactly as before. Silent chunks are kept as placeholders
 * (audio: null) so chunk order/timing stays aligned; only if every chunk
 * is silent does this throw "silent".
 * Returns [{ start, end, duration, audio: {mimeType, data} | null }].
 */
async function renderSegmentAudioChunks(decoded, alreadySegment = false) {
  const sampleRate = 8000;
  const duration = alreadySegment
    ? Math.min(decoded.duration, segmentLength() || decoded.duration)
    : segmentLength();
  const length = Math.max(1, Math.ceil(duration * sampleRate));
  const offline = new OfflineAudioContext(1, length, sampleRate);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  if (alreadySegment) source.start(0);
  else source.start(0, state.segmentStart, duration);
  const rendered = await offline.startRendering();
  const samples = rendered.getChannelData(0);
  const maxChunk = duration <= 60 ? duration : AUDIO_CHUNK_SECONDS;
  const chunks = splitSamples(samples, sampleRate, maxChunk).map((chunk) => {
    let peak = 0;
    for (let i = 0; i < chunk.samples.length; i += 16) {
      peak = Math.max(peak, Math.abs(chunk.samples[i]));
    }
    return {
      start: chunk.start,
      end: chunk.end,
      duration: chunk.duration,
      audio: peak < 0.0005
        ? null
        : { mimeType: "audio/wav", data: bytesToBase64(encodeWav(chunk.samples, sampleRate)) },
    };
  });
  if (!chunks.length || chunks.every((c) => !c.audio)) throw new Error("silent");
  return chunks;
}

// Cancel button for realtime segment audio capture (created once).
const cancelCaptureBtn = document.createElement("button");
cancelCaptureBtn.type = "button";
cancelCaptureBtn.className = "btn btn-ghost btn-block";
cancelCaptureBtn.textContent = "အသံဖမ်းနေတာ ရပ်မယ်";
cancelCaptureBtn.hidden = true;
cancelCaptureBtn.addEventListener("click", () => { state.audioCaptureCancelled = true; });
$("generateScriptBtn").after(cancelCaptureBtn);

async function captureSegmentAudioChunks() {
  // Realtime capture of just the selected segment (up to 3 minutes), then
  // decode + slice into ≤55-second WAV chunks. Used for large files where
  // decoding the whole file would exhaust phone memory.
  const video = document.createElement("video");
  video.src = state.videoUrl;
  video.playsInline = true;
  video.preload = "auto";
  video.style.cssText = "position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:0.01;pointer-events:none";
  document.body.appendChild(video);
  const cleanup = () => {
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.remove();
    cancelCaptureBtn.hidden = true;
  };
  try {
    await new Promise((resolve, reject) => {
      video.onloadedmetadata = resolve;
      video.onerror = () => reject(new Error("load"));
    });
    const capture = video.captureStream || video.mozCaptureStream;
    if (!capture || !window.MediaRecorder) throw new Error("no-capture");
    await seekVideo(video, state.segmentStart);
    const stream = capture.call(video);
    const audioTracks = stream.getAudioTracks();
    if (!audioTracks.length) throw new Error("no-audio-track");
    const mimeType = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", ""]
      .find((m) => !m || MediaRecorder.isTypeSupported(m));
    const recorder = new MediaRecorder(
      new MediaStream(audioTracks),
      mimeType ? { mimeType } : undefined,
    );
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
    state.audioCaptureCancelled = false;
    cancelCaptureBtn.hidden = false;
    recorder.start(250);
    await video.play();
    const duration = segmentLength();
    const startedAt = performance.now();
    await new Promise((resolve) => {
      const tick = () => {
        const elapsed = (performance.now() - startedAt) / 1000;
        if (state.audioCaptureCancelled || elapsed >= duration ||
            video.currentTime >= state.segmentEnd || video.ended) {
          resolve();
          return;
        }
        showStatus(
          `${partLabel()} အသံ ဖမ်းနေပါတယ်… ${formatDuration(elapsed)} / ${formatDuration(duration)} ` +
          "(အသံ ကြားရနိုင်ပါတယ်၊ screen ဖွင့်ထားပေးပါ)",
          "info", true,
        );
        setTimeout(tick, 500);
      };
      tick();
    });
    if (recorder.state !== "inactive") recorder.stop();
    await stopped;
    if (state.audioCaptureCancelled) {
      const err = new Error("အသံဖမ်းနေတာ ရပ်လိုက်ပါပြီ။");
      err.code = "cancelled";
      throw err;
    }
    const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
    if (!blob.size) throw new Error("empty-capture");
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) throw new Error("no-audiocontext");
    const ctx = new AudioCtx();
    let decoded;
    try {
      decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    } finally {
      ctx.close().catch(() => {});
    }
    return renderSegmentAudioChunks(decoded, true);
  } finally {
    cleanup();
  }
}

async function extractAudioChunks() {
  if (state.videoFile.size <= DECODE_AUDIO_MAX_BYTES) {
    try {
      return await decodeSegmentAudioChunks();
    } catch (err) {
      if (err.message === "silent") throw err;
      // Decode failed (codec/memory): fall through to realtime capture.
    }
  }
  return captureSegmentAudioChunks();
}

// Strip client-only fields and shrink frames until the payload fits the
// server body cap. Returns null when it still does not fit.
function fitScriptPayload(payload) {
  const frames = (payload.frames || []).map(
    ({ mimeType, data, at }) => (
      Number.isFinite(at) ? { mimeType, data, at } : { mimeType, data }
    ),
  );
  let fitted = { ...payload, frames };
  while (JSON.stringify(fitted).length > MAX_PAYLOAD_CHARS && frames.length > 2) {
    frames.splice(Math.floor(frames.length / 2), 1);
    fitted = { ...payload, frames };
  }
  return JSON.stringify(fitted).length > MAX_PAYLOAD_CHARS ? null : fitted;
}

async function callScriptApi(payload) {
  const fitted = fitScriptPayload(payload);
  if (!fitted) throw new Error("ပို့မယ့် အချက်အလက် ကြီးလွန်းနေပါတယ်။ ထပ်စမ်းကြည့်ပါ။");
  const response = await fetchWithRetry("/api/script", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(fitted),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.script) {
    throw new Error(data?.error || "AI က စာသား မထုတ်ပေးနိုင်ခဲ့ပါဘူး။ ထပ်စမ်းကြည့်ပါ။");
  }
  return data.script;
}

$("generateScriptBtn").addEventListener("click", async () => {
  if (!state.videoFile || !$("scriptConsent").checked) return;
  const mode = document.querySelector('input[name="scriptMode"]:checked').value;
  const btn = $("generateScriptBtn");
  btn.disabled = true;
  btn.textContent = "လုပ်နေပါတယ်… ခဏစောင့်ပါ";
  try {
    showStatus(`${partLabel()} ထဲက ပုံတွေ ထုတ်နေပါတယ်…`, "info", true);
    const frames = await extractFrames();
    await scanSceneCuts();

    let audioChunks = null;
    try {
      showStatus(`${partLabel()} အသံ ထုတ်နေပါတယ်…`, "info", true);
      audioChunks = await extractAudioChunks();
    } catch (audioErr) {
      if (audioErr.code === "cancelled") {
        showStatus("အသံဖမ်းနေတာ ရပ်လိုက်ပါပြီ။ ခလုတ်ကို ထပ်နှိပ်ပြီး ပြန်စမ်းနိုင်ပါတယ်။", "info");
        return;
      }
      const proceed = confirm(
        "ဒီဗီဒီယိုကနေ အသံ ထုတ်လို့မရပါဘူး (စကားပြောသံ မပါတာလည်း ဖြစ်နိုင်ပါတယ်)။\n\n" +
        "ပုံတွေချည်းနဲ့ပဲ AI ဆီ ပို့ပြီး ဆက်လုပ်မလား။\n" +
        "ဘာသာပြန် ပုံစံဆိုရင် အသံမပါဘဲ ပြန်လို့ မရနိုင်ပါဘူး။",
      );
      if (!proceed) {
        showStatus("ရပ်လိုက်ပါပြီ။ တခြားဗီဒီယို ရွေးနိုင်သလို ကိုယ်ပိုင်စာသားလည်း သုံးနိုင်ပါတယ်။", "info");
        return;
      }
    }
    const audibleChunks = (audioChunks || []).filter((c) => c.audio);

    // Fast path: Groq/AssemblyAI transcription first (when keys are set on
    // the server), one ≤55-second audio chunk at a time, then one Gemini
    // call writes from the full transcript + frames. Any failure (including
    // 501 = no transcriber configured) falls back to the Gemini audio path.
    let transcript = null;
    let transcriptProvider = null;
    let transcriptTruncated = false;
    if (audibleChunks.length) {
      try {
        const parts = [];
        for (let i = 0; i < audibleChunks.length; i++) {
          showStatus(
            audibleChunks.length > 1
              ? `Groq/AssemblyAI နဲ့ အသံကို စာသားပြောင်းနေပါတယ်… အသံအပိုင်း ${i + 1}/${audibleChunks.length}`
              : "Groq/AssemblyAI နဲ့ အသံကို စာသားပြောင်းနေပါတယ်…",
            "info", true,
          );
          const tRes = await fetchWithRetry("/api/transcribe", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ consent: true, audio: audibleChunks[i].audio }),
          });
          const tData = await tRes.json().catch(() => null);
          if (!tRes.ok || !tData?.transcript) {
            throw new Error(tData?.error || "transcribe-unavailable");
          }
          parts.push(tData.transcript.trim());
          transcriptProvider = transcriptProvider || tData.provider;
        }
        transcript = parts.filter(Boolean).join("\n");
        if (transcript.length > MAX_TRANSCRIPT_CHARS) {
          transcript = transcript.slice(0, MAX_TRANSCRIPT_CHARS);
          transcriptTruncated = true;
        }
        if (!transcript) transcript = null;
      } catch {
        transcript = null;
        transcriptProvider = null;
      }
    }

    let script;
    const notes = [];
    if (transcript) {
      showStatus(`${partLabel()} အတွက် Gemini AI ဆီ ပို့ပြီး စာသား ထုတ်နေပါတယ်…`, "info", true);
      script = await callScriptApi({ mode, consent: true, frames, transcript, segmentSeconds: segmentLength(), speed: currentSpeed() });
      notes.push(transcriptProvider === "groq"
        ? "Groq နဲ့ အသံကို စာသားပြောင်းပြီး Gemini က ရေးပေးတာပါ။"
        : "AssemblyAI နဲ့ အသံကို စာသားပြောင်းပြီး Gemini က ရေးပေးတာပါ။");
      if (transcriptTruncated) {
        notes.push("စာသားပြောင်းထားတာ အရမ်းရှည်လို့ အစပိုင်းကိုပဲ သုံးလိုက်ပါတယ်။");
      }
    } else if (audioChunks?.length) {
      // Gemini fallback: one call per audio chunk with that chunk's frames,
      // scripts joined in order. For summary mode each chunk gets its own
      // short narration and they are joined — acceptable for longer parts.
      const scripts = [];
      let failedChunks = 0;
      let firstError = null;
      for (let i = 0; i < audioChunks.length; i++) {
        const chunk = audioChunks[i];
        if (!chunk.audio && mode === "translate") continue; // silent: no dialogue
        showStatus(
          audioChunks.length > 1
            ? `Gemini AI ဆီ ပို့ပြီး စာသား ထုတ်နေပါတယ်… အသံအပိုင်း ${i + 1}/${audioChunks.length}`
            : `${partLabel()} အတွက် Gemini AI ဆီ ပို့ပြီး စာသား ထုတ်နေပါတယ်…`,
          "info", true,
        );
        try {
          const chunkFrames = framesForChunk(frames, chunk);
          scripts.push(await callScriptApi({
            mode,
            consent: true,
            frames: chunkFrames.length ? chunkFrames : frames.slice(0, 2),
            audio: chunk.audio,
            segmentSeconds: chunk.duration || segmentLength(),
            speed: currentSpeed(),
          }));
        } catch (err) {
          failedChunks++;
          firstError = firstError || err;
        }
      }
      if (!scripts.length) throw firstError || new Error("AI က စာသား မထုတ်ပေးနိုင်ခဲ့ပါဘူး။ ထပ်စမ်းကြည့်ပါ။");
      script = scripts.map((t) => t.trim()).filter(Boolean).join("\n");
      if (audioChunks.length > 1 && mode === "summary") {
        notes.push("အပိုင်းရှည်လို့ အသံအပိုင်းငယ်အလိုက် အကျဉ်းချုပ် ရေးပြီး ဆက်ထားတာပါ။");
      }
      if (failedChunks) {
        notes.push(`အသံအပိုင်း ${failedChunks} ပိုင်း မအောင်မြင်လို့ ကျန်တာကိုပဲ ဆက်ထားပါတယ်။`);
      }
    } else {
      // Frames only (no usable audio).
      showStatus(`${partLabel()} အတွက် Gemini AI ဆီ ပို့ပြီး စာသား ထုတ်နေပါတယ်…`, "info", true);
      script = await callScriptApi({ mode, consent: true, frames, audio: null, segmentSeconds: segmentLength(), speed: currentSpeed() });
    }

    const timedForSnap = parseTimedScript(script);
    if (timedForSnap && state.sceneCuts.length) {
      script = buildTimedScript(snapToSceneCuts(timedForSnap, state.sceneCuts));
      notes.push("စာကြောင်းတွေကို ဇာတ်ဝင်ခန်း အပြောင်းအလဲနဲ့ ညှိထားပါတယ်။");
    }
    $("scriptText").value = script;
    showStatus(
      `${notes.join(" ")}${notes.length ? " " : ""}စာသား ရပါပြီ။ သေချာ စစ်ပြီး ပြင်ချင်တာ ပြင်ပေးပါ။ အသံကို အလိုအလျောက် မထုတ်ထားပါဘူး။`,
      "ok",
    );
  } catch (err) {
    showStatus(`${err.message || "အဆင်မပြေဖြစ်သွားပါတယ်။"} ခလုတ်ကို ထပ်နှိပ်ပြီး ပြန်စမ်းနိုင်ပါတယ်။`, "error");
  } finally {
    btn.textContent = "AI နဲ့ စာသားထုတ်မယ်";
    refreshButtons();
  }
});

// ---------- downloads ----------
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function subtitleOffset() {
  return clamp(Number($("subtitleOffsetRange").value) || 0, -2, 2);
}

/**
 * The one cue list used by export, preview and SRT — same origin
 * (narration start) and same effective playback timeline everywhere.
 * Layered timing, best first:
 *  1. "aligned"  — word timestamps from Groq/AssemblyAI.
 *  2. "chunk"    — anchored to each TTS chunk's real duration.
 *  3. "estimate" — character-proportional across the narration.
 * Chunk/aligned cues live in narration-file time and are scaled by
 * baked/slider, exactly matching the playbackRate applied to the audio,
 * so speed is never double-applied. The manual offset is added last.
 */
function currentCues() {
  const script = $("scriptText").value.trim();
  if (!script) return { cues: [], mode: "estimate" };
  const offset = subtitleOffset();
  if (!state.narrationBlob || !(state.narrationDuration > 0)) {
    const timed = parseTimedScript(script);
    if (timed) {
      return {
        cues: applyCueOffset(timedSegmentCues(timed), offset),
        mode: "timed",
      };
    }
    const duration = estimateNarrationSeconds(script) / currentSpeed();
    return { cues: applyCueOffset(cueTimeline(script, duration), offset), mode: "estimate" };
  }
  const factor = state.narrationBakedSpeed / currentSpeed();
  if (state.narrationSegments?.length && state.narrationScript === script) {
    // Time-anchored: segment start times are fixed to their scenes; only
    // each segment's speech duration scales with the speed slider.
    const segs = state.narrationSegments.map((seg) => ({
      start: seg.start,
      text: seg.text,
      duration: (seg.duration || 0) * factor,
    }));
    return { cues: applyCueOffset(timedSegmentCues(segs), offset), mode: "timed" };
  }
  let base;
  let mode;
  if (state.alignedCues?.length && state.alignedScript === script) {
    base = state.alignedCues;
    mode = "aligned";
  } else if (state.narrationChunks?.length && state.narrationScript === script) {
    base = cueTimelineFromChunks(state.narrationChunks);
    mode = "chunk";
  } else {
    base = cueTimeline(stripTimedScript(script), state.narrationDuration);
    mode = "estimate";
  }
  return { cues: applyCueOffset(scaleCues(base, factor), offset), mode };
}

function timingModeLabel(mode) {
  if (mode === "timed") return "ဇာတ်ဝင်ခန်းအချိန်နဲ့ ချိန်ပြီး";
  if (mode === "aligned") return "အသံနဲ့ ညှိပြီး";
  if (mode === "chunk") return "အပိုင်းလိုက် ခန့်မှန်း";
  return "ခန့်မှန်းချက်";
}

function refreshTimingInfo() {
  const { mode } = currentCues();
  let text;
  if (mode === "timed") {
    text = "စာတန်းထိုး အချိန် — ဇာတ်ဝင်ခန်းအချိန်နဲ့ ချိန်ပြီး ဖြစ်ပါတယ်။ စာကြောင်းတိုင်းမှာ အချိန်တပ်ထားလို့ အသံနဲ့ စာတန်းထိုးက အဲဒီဇာတ်ဝင်ခန်းမှာပဲ ပေါ်ပါမယ်။";
  } else if (mode === "aligned") {
    text = "စာတန်းထိုး အချိန် — အသံနဲ့ ညှိပြီး ဖြစ်ပါတယ်။ စကားလုံးတစ်လုံးချင်းရဲ့ အချိန်အတိုင်း ချိန်ထားလို့ အသံနဲ့ အတိအကျ ကိုက်ပါမယ်။";
  } else if (mode === "chunk") {
    text = "စာတန်းထိုး အချိန် — အပိုင်းလိုက် ခန့်မှန်း ဖြစ်ပါတယ်။ အသံအပိုင်းတစ်ခုချင်းရဲ့ ကြာချိန်အတိအကျနဲ့ ချိန်ထားလို့ အရင်ထက် အများကြီး ပိုကိုက်ပါမယ်။";
  } else if (state.narrationBlob) {
    text = "စာတန်းထိုး အချိန် — ခန့်မှန်းချက် ဖြစ်ပါတယ် (စာလုံးအရေအတွက်အပေါ် မူတည်ပါတယ်)။";
  } else {
    text = "စာတန်းထိုး အချိန် — ခန့်မှန်းချက် ဖြစ်ပါတယ်။ အသံ ထုတ်ပြီး/တင်ပြီးတာနဲ့ အလိုအလျောက် ညှိပေးပါမယ်။";
  }
  if (state.alignBusy) {
    text = "🎯 စာတန်းထိုးအချိန် အလိုအလျောက် ညှိနေပါတယ်… ပြီးရင် အသံနဲ့ အတိအကျ ကိုက်ပါမယ်။";
  }
  $("timingInfo").textContent = text;
  $("timingInfo2").textContent = text;
  $("srtInfo").textContent =
    `SRT အချိန်က “${timingModeLabel(mode)}” ပုံစံနဲ့ ထုတ်ပေးပါမယ်။ ` +
    "ထုတ်တဲ့ ဗီဒီယိုထဲက စာတန်းထိုးနဲ့ အချိန်အတူတူပါပဲ။";
  const step4Note = $("alignStep4Note");
  step4Note.hidden = !state.alignBusy;
  if (state.alignBusy) {
    step4Note.textContent =
      "🎯 စာတန်းထိုးအချိန် ညှိနေဆဲပါ။ အခု ထုတ်ရင် လက်ရှိအချိန်ကို သုံးပါမယ် — " +
      "ညှိပြီးမှ ထုတ်ရင် ပိုတိကျပါမယ်။";
  }
  const offset = subtitleOffset();
  $("subtitleOffsetVal").textContent =
    `(${offset > 0 ? "+" : ""}${offset.toFixed(1)} စက္ကန့်)`;
}

function currentSrt() {
  const { cues } = currentCues();
  if (!cues.length) return null;
  return buildSrtFromCues(cues);
}
function downloadSrt() {
  const srt = currentSrt();
  if (!srt) { showStatus("SRT ထုတ်ဖို့ စာသား အရင် လိုပါတယ်။", "error"); return; }
  downloadBlob(
    new Blob(["\ufeff" + srt], { type: "application/x-subrip;charset=utf-8" }),
    `movie-recap-part-${state.segmentIndex + 1}.srt`,
  );
  const { mode } = currentCues();
  showStatus(
    mode === "aligned"
      ? "SRT ဖိုင် ဒေါင်းလုဒ် စတင်ပါပြီ။ အချိန်က အသံနဲ့ ညှိထားတာပါ။"
      : mode === "chunk"
        ? "SRT ဖိုင် ဒေါင်းလုဒ် စတင်ပါပြီ။ အချိန်က အပိုင်းလိုက် ခန့်မှန်းထားတာပါ။"
        : "SRT ဖိုင် ဒေါင်းလုဒ် စတင်ပါပြီ။ အချိန်က ခန့်မှန်းချက်ဖြစ်ပြီး အတိအကျ မဟုတ်ပါဘူး။",
    "ok",
  );
}
$("downloadSrtBtn").addEventListener("click", downloadSrt);
$("downloadSrtBtn2").addEventListener("click", downloadSrt);

function downloadNarration() {
  if (!state.narrationBlob) {
    showStatus("ဒေါင်းလုဒ်လုပ်ဖို့ အသံဖိုင် မရှိသေးပါဘူး။", "error");
    return;
  }
  downloadBlob(state.narrationBlob, state.narrationName);
}
$("downloadNarrationBtn").addEventListener("click", downloadNarration);
$("downloadNarrationBtn2").addEventListener("click", downloadNarration);


// ---------- narration speed ----------
function currentSpeed() {
  return clamp(Number($("speedRange").value) || 1, 0.7, 1.5);
}
function narrationEffectiveDuration() {
  if (state.narrationSegments?.length) {
    const factor = state.narrationBakedSpeed / currentSpeed();
    const last = state.narrationSegments[state.narrationSegments.length - 1];
    return last.start + (last.duration || 0) * factor;
  }
  return effectiveDuration(state.narrationDuration, currentSpeed(), state.narrationBakedSpeed);
}
function refreshSpeedInfo() {
  const speed = currentSpeed();
  $("speedVal").textContent = `(${speed.toFixed(2)}×)`;
  const player = $("narrationPlayer");
  const rate = appliedPlaybackRate(speed, state.narrationBakedSpeed);
  player.playbackRate = rate;
  if ("preservesPitch" in player) player.preservesPitch = true;
  if (state.narrationDuration > 0) {
    const eff = narrationEffectiveDuration();
    const clip = segmentLength();
    $("speedInfo").textContent =
      `အသံ ကြာချိန် ${formatDuration(state.narrationDuration)} → အမြန်နှုန်း ${speed.toFixed(2)}× နဲ့ ` +
      `${formatDuration(eff)} ဖြစ်ပါမယ်။ ${partLabel()} ကြာချိန်က ${formatDuration(clip)} ပါ။` +
      (Math.abs(eff - clip) <= 1 ? " ကိုက်ညီနေပါပြီ။" : "");
    $("narrationInfo").textContent =
      `ကြာချိန် ${formatDuration(state.narrationDuration)} · ${formatBytes(state.narrationBlob?.size || 0)}` +
      (rate !== 1 ? ` · ဗီဒီယိုထဲမှာ ${formatDuration(eff)} ဖြစ်အောင် ချိန်ပေးပါမယ်` : "");
  } else {
    $("speedInfo").textContent =
      `အသံ ထုတ်တဲ့အခါ ${speed.toFixed(2)}× နှုန်းနဲ့ ထုတ်ပေးပါမယ်။ ` +
      `${partLabel()} ကြာချိန်က ${formatDuration(segmentLength())} ပါ။`;
  }
  refreshTrimLabels();
  refreshTimingInfo();
}
$("speedRange").addEventListener("input", refreshSpeedInfo);
$("autoFitSpeedBtn").addEventListener("click", () => {
  if (!state.narrationDuration) {
    showStatus("အရင်ဆုံး အသံ ထုတ်ပေးပါ၊ ဒါမှမဟုတ် ကိုယ်ပိုင်အသံ တင်ပေးပါ။ ပြီးမှ clip နဲ့ ကိုက်အောင် ညှိလို့ ရပါမယ်။", "error");
    return;
  }
  const { start, end } = trimValues();
  const clip = end > start ? end - start : segmentLength();
  const speed = autoFitSpeed(state.narrationDuration, clip, state.narrationBakedSpeed);
  $("speedRange").value = String(speed);
  refreshSpeedInfo();
  const eff = narrationEffectiveDuration();
  showStatus(
    `အမြန်နှုန်းကို ${speed.toFixed(2)}× ထားလိုက်ပါပြီ။ အသံက ${formatDuration(eff)} ဖြစ်ပြီး ` +
    `clip က ${formatDuration(clip)} ပါ။` +
    (Math.abs(eff - clip) > 1
      ? " အမြန်နှုန်း ကန့်သတ်ချက် (0.70×–1.50×) ကြောင့် အတိအကျ မကိုက်နိုင်သေးပါဘူး။ စာသားကို တို/ရှည် ပြင်ကြည့်ပါ။"
      : ""),
    "ok",
  );
});

// ---------- step 3: narration ----------
function loadAudioDuration(url) {
  return new Promise((resolve) => {
    const audio = document.createElement("audio");
    audio.preload = "metadata";
    audio.onloadedmetadata = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        resolve(audio.duration);
      } else {
        // Some formats report Infinity until seeked.
        audio.ontimeupdate = () => {
          audio.ontimeupdate = null;
          resolve(Number.isFinite(audio.duration) ? audio.duration : 0);
        };
        audio.currentTime = 1e7;
        setTimeout(() => resolve(0), 3000);
      }
    };
    audio.onerror = () => resolve(0);
    audio.src = url;
  });
}

async function setNarration(blob, { isAi, name, bakedSpeed = 1, label = null, chunks = null, script = null, segments = null }) {
  // A new narration makes any in-flight alignment stale.
  invalidateAlignment();
  state.narrationId += 1;
  state.alignAttemptKey = null;
  if (state.narrationUrl) URL.revokeObjectURL(state.narrationUrl);
  state.narrationBlob = blob;
  state.narrationUrl = URL.createObjectURL(blob);
  state.narrationIsAi = isAi;
  state.narrationName = name;
  state.narrationBakedSpeed = bakedSpeed;
  state.narrationSpeedApplied = isAi && bakedSpeed !== 1;
  // New narration invalidates any previous alignment; chunk timing only
  // applies to the exact script this audio was generated from.
  state.narrationChunks = chunks?.length ? chunks : null;
  state.narrationSegments = segments?.length ? segments : null;
  state.narrationScript = (chunks?.length || segments?.length) ? script : null;
  state.alignedCues = null;
  state.alignedScript = null;
  state.narrationDuration = await loadAudioDuration(state.narrationUrl);
  $("narrationPlayer").src = state.narrationUrl;
  $("narrationLabel").textContent = label || (isAi
    ? "AI ဖြင့် ထုတ်ထားသော အသံ — မသိမ်းခင် အရင် နားထောင်ကြည့်ပါ"
    : "ကိုယ်ပိုင် တင်ထားသော အသံ");
  $("narrationWrap").hidden = false;
  refreshSpeedInfo();
  refreshButtons();
  refreshTimingInfo();
}

async function measureChunkSpeech(blob) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) throw new Error("no-audiocontext");
    const ctx = new AudioCtx();
    let decoded;
    try {
      decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    } finally {
      ctx.close().catch(() => {});
    }
    const duration = decoded.duration;
    // Mix channels by max absolute value so quiet-channel speech counts.
    const channels = [];
    for (let c = 0; c < decoded.numberOfChannels; c++) {
      channels.push(decoded.getChannelData(c));
    }
    let samples = channels[0];
    if (channels.length > 1) {
      samples = new Float32Array(decoded.length);
      for (let i = 0; i < decoded.length; i++) {
        let v = 0;
        for (const ch of channels) v = Math.max(v, Math.abs(ch[i] || 0));
        samples[i] = v;
      }
    }
    const bounds = speechBounds(samples, decoded.sampleRate);
    return bounds
      ? { duration, speechStart: bounds.start, speechEnd: bounds.end }
      : { duration };
  } catch {
    const url = URL.createObjectURL(blob);
    const duration = await loadAudioDuration(url);
    URL.revokeObjectURL(url);
    return { duration };
  }
}

$("generateTtsBtn").addEventListener("click", async () => {
  const text = $("scriptText").value.trim();
  if (!text || !$("ttsConsent").checked) return;
  if (text.length > MAX_SCRIPT_CHARS) {
    showStatus(`စာသားက လုံး ${MAX_SCRIPT_CHARS} ထက် ရှည်နေပါတယ်။ တိုအောင် ပြင်ပြီး ထပ်စမ်းကြည့်ပါ။`, "error");
    return;
  }
  const [provider, voice] = $("voiceSelect").value.split(":");
  const speed = currentSpeed();
  const voiceName = provider === "edge"
    ? (voice === "Nilar" ? "နီလာ" : "သီဟ")
    : voice;
  const parsedTimed = parseTimedScript(text);
  const timedLines = parsedTimed && state.sceneCuts.length
    ? snapToSceneCuts(parsedTimed, state.sceneCuts) : parsedTimed;
  // Time-anchored script: group nearby lines into one TTS call each,
  // keeping the group's scene start time so export can place the audio
  // (and its subtitles) on the right scene with silence in between.
  const timedGroups = [];
  if (timedLines) {
    for (const line of timedLines) {
      const last = timedGroups[timedGroups.length - 1];
      if (last && last.text.length + line.text.length <= 45 && line.start - last.start < 8) {
        last.text += ` ${line.text}`;
      } else {
        timedGroups.push({ start: line.start, text: line.text });
      }
    }
  }
  const chunks = timedLines
    ? timedGroups.map((g) => g.text)
    : splitTextChunks(text, TTS_CHUNK_CHARS);
  const btn = $("generateTtsBtn");
  btn.disabled = true;
  btn.textContent = "အသံ ထုတ်နေပါတယ်… ခဏစောင့်ပါ";
  try {
    const blobs = [];
    const chunkMeta = [];
    for (let i = 0; i < chunks.length; i++) {
      showStatus(
        chunks.length > 1
          ? `${partLabel()} ${voiceName} အသံ ထုတ်နေပါတယ်… အပိုင်း ${i + 1}/${chunks.length}`
          : provider === "edge"
            ? `${partLabel()} အတွက် ${voiceName} (အခမဲ့) အသံ ထုတ်နေပါတယ်…`
            : `${partLabel()} အတွက် Gemini AI ဆီ စာသားပို့ပြီး အသံ ထုတ်နေပါတယ်…`,
        "info", true,
      );
      const response = await fetchWithRetry("/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ consent: true, text: chunks[i], provider, voice, speed }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw new Error(data?.error || "AI အသံ မထုတ်နိုင်ခဲ့ပါဘူး။ ထပ်စမ်းကြည့်ပါ၊ ဒါမှမဟုတ် ကိုယ်ပိုင်အသံ တင်ပေးပါ။");
      }
      const chunkBlob = await response.blob();
      blobs.push(chunkBlob);
      // Exact decoded duration + measured speech bounds of this chunk
      // anchor its subtitle cues (silence at the edges excluded).
      const measured = await measureChunkSpeech(chunkBlob);
      chunkMeta.push({ text: chunks[i], ...measured });
    }
    const usableChunks = chunkMeta.every((c) => c.duration > 0) ? chunkMeta : null;
    const segments = timedLines && usableChunks
      ? timedGroups.map((g, i) => ({
          start: g.start,
          text: g.text,
          duration: chunkMeta[i].duration,
          blob: blobs[i],
        }))
      : null;
    const blob = await concatAudioBlobs(blobs);
    const ext = provider === "edge" ? "mp3" : "wav";
    await setNarration(blob, {
      isAi: true,
      chunks: usableChunks,
      segments,
      script: text,
      name: `narration-part-${state.segmentIndex + 1}.${ext}`,
      bakedSpeed: speed,
      label: provider === "edge"
        ? `AI ဖြင့် ထုတ်ထားသော အသံ (${voiceName} — အခမဲ့) — မသိမ်းခင် အရင် နားထောင်ကြည့်ပါ`
        : "AI ဖြင့် ထုတ်ထားသော အသံ (Gemini) — မသိမ်းခင် အရင် နားထောင်ကြည့်ပါ",
    });
    showStatus(
      `${voiceName} အသံ ရပါပြီ။ ကြာချိန် ${formatDuration(state.narrationDuration)}၊ ` +
      `${partLabel()} က ${formatDuration(segmentLength())} ပါ။ မကိုက်ရင် ` +
      `"clip ကြာချိန်နဲ့ ကိုက်အောင် အလိုအလျောက် ညှိမယ်" ခလုတ် နှိပ်နိုင်ပါတယ်။`,
      "ok",
    );
    if (!segments) maybeAutoAlign();
  } catch (err) {
    showStatus(`${err.message || "အဆင်မပြေဖြစ်သွားပါတယ်။"} ခလုတ်ကို ထပ်နှိပ်ပြီး ပြန်စမ်းနိုင်ပါတယ်။`, "error");
  } finally {
    btn.textContent = "AI အသံထုတ်မယ်";
    refreshButtons();
  }
});

$("narrationInput").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file) return;
  if (file.size > MAX_NARRATION_BYTES) {
    showStatus(`အသံဖိုင်က ${formatBytes(file.size)} ရှိပြီး 100 MB ထက် ကြီးနေပါတယ်။ ပိုသေးတဲ့ ဖိုင် ရွေးပေးပါ။`, "error");
    return;
  }
  const ext = (file.name.split(".").pop() || "mp3").toLowerCase().replace(/[^a-z0-9]/g, "") || "mp3";
  await setNarration(file, {
    isAi: false,
    name: `narration-part-${state.segmentIndex + 1}.${ext}`,
    chunks: null,
    script: null,
  });
  if (!state.narrationDuration) {
    showStatus("အသံဖိုင် တင်ပြီးပေမယ့် ကြာချိန် ဖတ်လို့မရပါဘူး။ ဖွင့်ကြည့်လို့ ရရင် ဆက်သုံးနိုင်ပါတယ်။", "error");
  } else {
    showStatus("ကိုယ်ပိုင်အသံ တင်ပြီးပါပြီ။", "ok");
    maybeAutoAlign();
  }
});


// ---------- subtitle auto-align (word timestamps) ----------
async function decodeNarrationChunks(blob) {
  // Decode the narration and split it into ≤55 s 16 kHz mono WAV chunks,
  // same payload-safe shape as segment audio extraction.
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) throw new Error("no-audiocontext");
  const ctx = new AudioCtx();
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
  } finally {
    ctx.close().catch(() => {});
  }
  if (decoded.duration > 900) throw new Error("narration-too-long");
  const sampleRate = 16000;
  const length = Math.max(1, Math.ceil(decoded.duration * sampleRate));
  const offline = new OfflineAudioContext(1, length, sampleRate);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start(0);
  const rendered = await offline.startRendering();
  const samples = rendered.getChannelData(0);
  return splitSamples(samples, sampleRate, AUDIO_CHUNK_SECONDS).map((chunk) => {
    let peak = 0;
    for (let i = 0; i < chunk.samples.length; i += 16) {
      peak = Math.max(peak, Math.abs(chunk.samples[i]));
    }
    return {
      start: chunk.start,
      audio: peak < 0.0005
        ? null
        : { mimeType: "audio/wav", data: bytesToBase64(encodeWav(chunk.samples, sampleRate)) },
    };
  });
}

function alignFallbackMessage(script) {
  return state.narrationChunks?.length && state.narrationScript === script
    ? "အသံနဲ့ ညှိလို့မရလို့ အပိုင်းလိုက် အချိန်ကို သုံးထားပါတယ်"
    : "အသံနဲ့ ညှိလို့မရလို့ ခန့်မှန်းအချိန်ကို သုံးထားပါတယ်";
}

/**
 * Word-timestamp alignment. Runs automatically in the background right
 * after narration is generated/uploaded (unless the user opted out);
 * the 🎯 button re-runs it manually. Export stays available meanwhile —
 * it simply uses whatever cues exist at that moment.
 */
async function runAlignment({ automatic }) {
  const script = $("scriptText").value.trim();
  const blob = state.narrationBlob;
  const duration = state.narrationDuration;
  if (!blob || !script || !(duration > 0) || state.alignBusy) return;
  state.alignAttemptKey = `${state.narrationId}:${script}`;
  const token = alignGuard.next();
  const btn = $("alignBtn");
  state.alignBusy = true;
  btn.disabled = true;
  btn.textContent = "အချိန် ညှိနေပါတယ်… ခဏစောင့်ပါ";
  refreshTimingInfo();
  try {
    showStatus(
      automatic
        ? "🎯 စာတန်းထိုးအချိန် အလိုအလျောက် ညှိနေပါတယ်…"
        : "ဇာတ်လမ်းပြောအသံကို ပြင်ဆင်နေပါတယ်…",
      "info", true,
    );
    const chunks = await decodeNarrationChunks(blob);
    if (!alignGuard.isCurrent(token)) return; // stale: newer state wins
    const words = [];
    let provider = "";
    for (let i = 0; i < chunks.length; i++) {
      if (!chunks[i].audio) continue; // silent piece: no words, offset kept
      showStatus(
        automatic
          ? `🎯 စာတန်းထိုးအချိန် အလိုအလျောက် ညှိနေပါတယ်…${chunks.length > 1 ? ` အပိုင်း ${i + 1}/${chunks.length}` : ""}`
          : chunks.length > 1
            ? `အသံနဲ့ အချိန်ညှိနေပါတယ်… အပိုင်း ${i + 1}/${chunks.length}`
            : "အသံနဲ့ အချိန်ညှိနေပါတယ်…",
        "info", true,
      );
      const response = await fetchWithRetry("/api/transcribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          consent: true,
          timestamps: true,
          language: "my",
          audio: chunks[i].audio,
        }),
      });
      const data = await response.json().catch(() => null);
      if (!alignGuard.isCurrent(token)) return;
      if (!response.ok) {
        if (data?.code === "NO_TRANSCRIBER") {
          const err = new Error(
            "Groq / AssemblyAI key မထည့်ရသေးလို့ အသံနဲ့ အချိန်ညှိလို့ မရသေးပါဘူး။ " +
            "Vercel မှာ key ထည့်ပြီးမှ ထပ်စမ်းပါ။ လက်ရှိ စာတန်းထိုး အချိန်ကိုပဲ ဆက်သုံးထားပါတယ်။",
          );
          err.code = "NO_TRANSCRIBER";
          throw err;
        }
        throw new Error(
          (data?.error || "အသံကို စာသားပြောင်းလို့ မရခဲ့ပါဘူး။") +
          " လက်ရှိ စာတန်းထိုး အချိန်ကိုပဲ ဆက်သုံးထားပါတယ်။",
        );
      }
      provider = data.provider || provider;
      for (const word of data.words || []) {
        words.push({
          text: word.text,
          start: word.start + chunks[i].start,
          end: word.end + chunks[i].start,
        });
      }
    }
    if (!alignGuard.isCurrent(token)) return;
    const result = alignCuesToWords(script, words, { duration });
    if (!result) {
      // Burmese ASR is weak (Whisper especially): never apply a bad match.
      if (automatic) {
        showStatus(alignFallbackMessage(script), "info");
      } else {
        showStatus(
          "အသံကို မှတ်မိမှု အားနည်းလို့ အချိန်ညှိတာ မအောင်မြင်ပါဘူး။ " +
          "လက်ရှိ စာတန်းထိုး အချိန်ကိုပဲ ဆက်သုံးထားပါတယ်။ " +
          "AssemblyAI key ထည့်ထားရင် ပိုကောင်းနိုင်ပါတယ်။",
          "error",
        );
      }
      return;
    }
    state.alignedCues = result.cues;
    state.alignedScript = script;
    refreshTimingInfo();
    updateSubtitlePreview();
    showStatus(
      automatic
        ? `✅ စာတန်းထိုးအချိန် အသံနဲ့ ညှိပြီးပါပြီ (${provider === "assemblyai" ? "AssemblyAI" : "Groq"}၊ ` +
          `စာသား ${Math.round(result.matchRatio * 100)}% ကိုက်ပါတယ်)`
        : `အသံနဲ့ စာတန်းထိုး အချိန် ညှိပြီးပါပြီ (${provider === "assemblyai" ? "AssemblyAI" : "Groq"}၊ ` +
          `စာသား ${Math.round(result.matchRatio * 100)}% ကိုက်ပါတယ်)။ ` +
          "ထုတ်တဲ့ ဗီဒီယိုနဲ့ SRT မှာ ဒီအချိန်ကိုပဲ သုံးပါမယ်။",
      "ok",
    );
  } catch (err) {
    if (!alignGuard.isCurrent(token)) return;
    if (automatic && err?.code === "NO_TRANSCRIBER") {
      // No transcriber keys: keep chunk timing, mention it only once.
      if (!state.autoAlignNoTranscriberNoted) {
        state.autoAlignNoTranscriberNoted = true;
        showStatus(
          "Groq / AssemblyAI key မရှိသေးလို့ အသံနဲ့ အလိုအလျောက် မညှိနိုင်သေးပါ။ " +
          `${alignFallbackMessage(script)}။`,
          "info",
        );
      } else {
        clearStatus();
      }
    } else if (automatic) {
      showStatus(alignFallbackMessage(script), "info");
    } else {
      showStatus(
        err?.message && /[က-႟]/.test(err.message)
          ? err.message
          : "အချိန်ညှိတာ အဆင်မပြေဖြစ်သွားပါတယ်။ လက်ရှိ စာတန်းထိုး အချိန်ကိုပဲ ဆက်သုံးထားပါတယ်။",
        "error",
      );
    }
  } finally {
    // Only the current run may reset the busy state; a stale run that
    // finishes late must not unlock a newer run (or vice versa).
    if (alignGuard.isCurrent(token)) {
      state.alignBusy = false;
      btn.textContent = "🎯 အသံနဲ့ စာတန်းထိုး အချိန်ညှိမယ်";
      refreshButtons();
      refreshTimingInfo();
    }
  }
}

function maybeAutoAlign() {
  if (!$("autoAlign").checked || state.alignBusy) return;
  const script = $("scriptText").value.trim();
  if (!state.narrationBlob || !script || !(state.narrationDuration > 0)) return;
  // Never auto-align the same narration + script twice.
  if (state.alignAttemptKey === `${state.narrationId}:${script}`) return;
  if (state.alignedCues?.length && state.alignedScript === script) return;
  void runAlignment({ automatic: true });
}

$("alignBtn").addEventListener("click", () => {
  void runAlignment({ automatic: false });
});

// Manual offset + timed preview share the same cue list as export/SRT.
$("subtitleOffsetRange").addEventListener("input", () => {
  refreshTimingInfo();
  updateSubtitlePreview();
});
let lastPreviewCueText = null;
$("narrationPlayer").addEventListener("timeupdate", () => {
  const player = $("narrationPlayer");
  if (player.paused || !state.narrationDuration) return;
  // Player time is file time; cues are effective-timeline time.
  const elapsed = player.currentTime * (state.narrationBakedSpeed / currentSpeed());
  const cue = currentCues().cues.find((c) => elapsed >= c.start && elapsed < c.end);
  const text = cue?.text || "";
  if (text !== lastPreviewCueText) {
    lastPreviewCueText = text;
    if (text) $("subtitleText").textContent = text;
  }
});

// ---------- step 4: edit ----------
function trimValues() {
  return {
    start: Number($("trimStart").value),
    end: Number($("trimEnd").value),
  };
}
function refreshTrimLabels() {
  const { start, end } = trimValues();
  $("trimStartVal").textContent = `(${start.toFixed(1)} စက္ကန့်)`;
  $("trimEndVal").textContent = `(${end.toFixed(1)} စက္ကန့်)`;
  $("trimInfo").textContent =
    `ဖြတ်ပြီးရင် ကြာချိန် ${formatDuration(Math.max(0, end - start))}` +
    (state.narrationDuration
      ? ` · ဇာတ်လမ်းပြောအသံ ${formatDuration(narrationEffectiveDuration())} (အမြန်နှုန်း ${currentSpeed().toFixed(2)}×)`
      : " · ဇာတ်လမ်းပြောအသံ မရှိသေးပါ");
}
function refreshVolumeLabels() {
  const o = Number($("originalVolume").value);
  const n = Number($("narrationVolume").value);
  $("originalVolumeVal").textContent = o === 0 ? "(အသံပိတ်ထားပါတယ်)" : `(${o}%)`;
  $("narrationVolumeVal").textContent = n === 0 ? "(အသံပိတ်ထားပါတယ်)" : `(${n}%)`;
}

function setupEditStep() {
  const video = $("editVideo");
  if (state.videoUrl && video.src !== state.videoUrl) video.src = state.videoUrl;
  syncFramingUi();
  applyStageFraming();
  for (const id of ["trimStart", "trimEnd"]) {
    $(id).max = String(Math.max(0.1, segmentLength()));
  }
  if (Number($("trimEnd").value) > segmentLength() || Number($("trimEnd").value) <= 0) {
    $("trimEnd").value = String(segmentLength());
  }
  if (Number($("trimStart").value) >= Number($("trimEnd").value)) {
    $("trimStart").value = "0";
  }
  $("burnSubtitles").checked = Boolean($("scriptText").value.trim());
  $("editInfo").textContent = state.videoFile
    ? `${partLabel()} · ${formatDuration(segmentLength())} · ${state.videoWidth}×${state.videoHeight}`
    : "";
  $("editSegmentInfo").textContent = state.videoFile
    ? `${partLabel()} / စုစုပေါင်း ${totalSegments()} ပိုင်း · မူရင်းဗီဒီယိုရဲ့ ${formatDuration(state.segmentStart)}–${formatDuration(state.segmentEnd)}`
    : "";
  if (state.videoFile && Math.abs(video.currentTime - state.segmentStart) > 0.5) {
    // Seeking before metadata loads can be dropped by the browser, leaving
    // a black preview at the segment start; wait for metadata first.
    const seekToSegmentStart = () => {
      try { video.currentTime = state.segmentStart; } catch { /* ignore */ }
    };
    if (video.readyState >= 1) seekToSegmentStart();
    else video.addEventListener("loadedmetadata", seekToSegmentStart, { once: true });
  }
  applyFilterPreview();
  applyFlipPreview();
  updateSubtitlePreview();
  if (!$("thumbnailTitle").value.trim()) {
    const firstLine = $("scriptText").value.trim().split("\n")[0] || "";
    if (firstLine) $("thumbnailTitle").value = firstLine.slice(0, 60);
  }
  refreshSpeedInfo();
  refreshTrimLabels();
  refreshVolumeLabels();
  markPreviewDirty();
  startPreviewLoop();
  requestAnimationFrame(() => {
    renderBlurRect();
    updateSubtitlePreview();
  });
}

function currentFilterCss() {
  return FILTERS[$("filterSelect").value] || "none";
}
function applyFilterPreview() {
  // Filter is baked into the preview canvas draw (same as export).
  markPreviewDirty();
}
$("filterSelect").addEventListener("change", applyFilterPreview);

function applyFlipPreview() {
  state.flip = $("flipToggle").checked;
  $("videoPreview").classList.toggle("flipped", state.flip);
  markPreviewDirty();
}
$("flipToggle").addEventListener("change", () => {
  applyFlipPreview();
  showStatus(
    state.flip
      ? "ဗီဒီယိုကို ဘယ်ညာ ပြောင်းပြန် လုပ်ထားပါပြီ။ ထုတ်တဲ့ ဗီဒီယိုနဲ့ Thumbnail မှာလည်း ပါပါမယ်။"
      : "Flip ကို ပိတ်လိုက်ပါပြီ။",
    "ok",
  );
});

// ---------- output framing: aspect / background blur / crop ----------
// The Step 4 preview is a canvas drawn with the SAME drawFramedFrame()
// as export, so aspect, blur-fill, crop, zoom/pan, flip and filter in
// the preview are exactly what gets rendered. Subtitle drag and the
// blur rectangle are positioned relative to this output frame.
let previewDirty = true;
let previewLoopRunning = false;
function markPreviewDirty() { previewDirty = true; }

function currentOutputSize() {
  return outputSizeForAspect(
    state.framing.aspect, state.videoWidth || 720, state.videoHeight || 1280,
  );
}
function currentFraming(outW, outH) {
  const f = state.framing;
  // Flip mirrors the whole frame layer; negating pan keeps the sliders
  // moving the picture in the same on-screen direction when flipped.
  return computeFraming(
    state.videoWidth || outW, state.videoHeight || outH, outW, outH,
    f.fit, f.zoom, state.flip ? -f.panX : f.panX, f.panY,
  );
}
function saveFraming() {
  try { localStorage.setItem("framingSettings", JSON.stringify(state.framing)); }
  catch { /* private mode */ }
}
const FIT_LABELS = {
  blur: "နောက်ခံ blur ဖြည့်မယ်",
  crop: "Crop ဖြတ်မယ်",
  bars: "အမည်းဘောင် ဖြည့်မယ်",
};
function syncFramingUi() {
  const f = state.framing;
  $("aspectSelect").value = f.aspect;
  $("fitModeSelect").value = f.fit;
  $("zoomRange").value = String(Math.round(f.zoom * 100));
  $("panXRange").value = String(Math.round(f.panX * 100));
  $("panYRange").value = String(Math.round(f.panY * 100));
  $("zoomVal").textContent = `(${f.zoom.toFixed(2)}×)`;
  $("panXVal").textContent = `(${Math.round(f.panX * 100)}%)`;
  $("panYVal").textContent = `(${Math.round(f.panY * 100)}%)`;
  const { w, h } = currentOutputSize();
  const aspectLabel = f.aspect === "original" ? "မူရင်းအတိုင်း" : f.aspect;
  $("framingInfo").textContent =
    `ထုတ်မယ့် အရွယ် ${w}×${h} (${aspectLabel}) · ${FIT_LABELS[f.fit]}` +
    (f.zoom > 1 ? ` · Zoom ${f.zoom.toFixed(2)}×` : "");
}
/** Size the stage to the output aspect and the preview canvas to match. */
function applyStageFraming() {
  const stage = $("editStage");
  const { w, h } = currentOutputSize();
  stage.style.aspectRatio = `${w} / ${h}`;
  stage.style.maxHeight = "62vh";
  stage.style.margin = "0 auto";
  stage.style.width = h > w ? `min(100%, calc(62vh * ${w} / ${h}))` : "100%";
  // Preview resolution: reduced for phone performance (export is full).
  const scale = Math.min(1, 540 / w, 720 / h);
  const canvas = $("editPreviewCanvas");
  canvas.width = Math.max(2, Math.round(w * scale));
  canvas.height = Math.max(2, Math.round(h * scale));
  markPreviewDirty();
}
function drawPreviewFrame() {
  const video = $("editVideo");
  const canvas = $("editPreviewCanvas");
  if (!video.videoWidth || video.readyState < 2) return;
  const ctx = canvas.getContext("2d");
  drawFramedFrame(ctx, video, canvas.width, canvas.height,
    currentFraming(canvas.width, canvas.height), currentFilterCss(), state.flip);
  previewDirty = false;
}
function startPreviewLoop() {
  if (previewLoopRunning) return;
  previewLoopRunning = true;
  let lastDrawAt = 0;
  const tick = (now) => {
    if (state.step !== 4) { previewLoopRunning = false; return; }
    const video = $("editVideo");
    // Only redraw while playing (throttled to ~30fps — the blur pass is
    // the expensive part) or when something changed; idle preview is free.
    const playing = !video.paused && !video.ended;
    if (previewDirty || (playing && now - lastDrawAt >= 33)) {
      drawPreviewFrame();
      lastDrawAt = now;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
function onFramingChanged() {
  saveFraming();
  syncFramingUi();
  applyStageFraming();
  requestAnimationFrame(() => {
    updateSubtitlePreview();
    renderBlurRect();
  });
}
$("aspectSelect").addEventListener("change", () => {
  state.framing.aspect = $("aspectSelect").value;
  onFramingChanged();
});
$("fitModeSelect").addEventListener("change", () => {
  state.framing.fit = $("fitModeSelect").value;
  onFramingChanged();
});
$("zoomRange").addEventListener("input", () => {
  state.framing.zoom = clamp(Number($("zoomRange").value) / 100, 1, 2.5);
  onFramingChanged();
});
$("panXRange").addEventListener("input", () => {
  state.framing.panX = clamp(Number($("panXRange").value) / 100, -1, 1);
  onFramingChanged();
});
$("panYRange").addEventListener("input", () => {
  state.framing.panY = clamp(Number($("panYRange").value) / 100, -1, 1);
  onFramingChanged();
});
$("resetFramingBtn").addEventListener("click", () => {
  state.framing.zoom = 1;
  state.framing.panX = 0;
  state.framing.panY = 0;
  onFramingChanged();
  showStatus("Zoom နဲ့ နေရာကို အလယ်တည့်တည့် ပြန်ထားလိုက်ပါပြီ။", "ok");
});
for (const eventName of ["loadeddata", "seeked", "canplay"]) {
  $("editVideo").addEventListener(eventName, markPreviewDirty);
}

// ---------- subtitle / thumbnail font style ----------
function subtitleStyle() {
  return {
    family: $("fontFamilySelect").value,
    sizeScale: Number($("fontSizeRange").value) / 100,
    color: $("fontColorSelect").value,
    position: $("subtitlePositionSelect").value,
    x: state.subtitlePos.x,
    y: state.subtitlePos.y,
    outline: $("subtitleOutline").checked,
    background: $("subtitleBackground").checked,
  };
}
async function ensureFontLoaded(family) {
  try {
    await document.fonts.load(`700 40px "${family}"`, "မြန်မာ စာတန်းထိုး");
    await document.fonts.ready;
  } catch { /* fall back to system Myanmar font */ }
}

// ---------- custom fonts (stay on the phone, IndexedDB) ----------
const MAX_FONT_BYTES = 10 * 1024 * 1024;
const customFonts = new Map(); // family -> { family, label, persisted }
let fontDbPromise = null;
function openFontDb() {
  if (!("indexedDB" in window)) return Promise.reject(new Error("no-idb"));
  if (!fontDbPromise) {
    fontDbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open("movie-recap-studio", 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains("fonts")) {
          req.result.createObjectStore("fonts", { keyPath: "family" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("idb-open"));
    });
  }
  return fontDbPromise;
}
async function fontDbOp(mode, run) {
  const db = await openFontDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("fonts", mode);
    const req = run(tx.objectStore("fonts"));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error || new Error("idb-tx"));
    tx.onabort = () => reject(tx.error || new Error("idb-abort"));
  });
}
function renderCustomFontUi() {
  const group = $("customFontGroup");
  const list = $("customFontList");
  group.innerHTML = "";
  list.innerHTML = "";
  const fonts = [...customFonts.values()];
  group.hidden = !fonts.length;
  for (const font of fonts) {
    const option = document.createElement("option");
    option.value = font.family;
    option.textContent = `${font.label} — ကိုယ်ပိုင်`;
    group.appendChild(option);

    const li = document.createElement("li");
    const labelWrap = document.createElement("span");
    labelWrap.className = "font-label";
    labelWrap.textContent = font.label;
    const sample = document.createElement("span");
    sample.className = "font-sample";
    sample.textContent = "မြန်မာ စာတန်းထိုး နမူနာ";
    sample.style.fontFamily = `"${font.family}", "Myanmar Text", sans-serif`;
    labelWrap.appendChild(sample);
    const del = document.createElement("button");
    del.type = "button";
    del.className = "btn btn-small btn-ghost";
    del.textContent = "ဖျက်မယ်";
    del.setAttribute("aria-label", `${font.label} font ကို ဖျက်မယ်`);
    del.addEventListener("click", () => removeCustomFont(font.family));
    li.append(labelWrap, del);
    list.appendChild(li);
  }
}
async function registerCustomFont({ family, label, blob, persisted }) {
  const buffer = await blob.arrayBuffer();
  const face = new FontFace(family, buffer);
  await face.load();
  document.fonts.add(face);
  customFonts.set(family, { family, label, persisted });
  renderCustomFontUi();
}
async function removeCustomFont(family) {
  const font = customFonts.get(family);
  if (!font) return;
  customFonts.delete(family);
  try { await fontDbOp("readwrite", (store) => store.delete(family)); } catch { /* session-only */ }
  const wasSelected = $("fontFamilySelect").value === family;
  renderCustomFontUi();
  if (wasSelected) {
    $("fontFamilySelect").value = "Noto Sans Myanmar";
    updateSubtitlePreview();
  }
  showStatus(`“${font.label}” font ကို ဖျက်ပြီးပါပြီ။`, "ok");
}
async function loadStoredFonts() {
  let records = [];
  try {
    records = await fontDbOp("readonly", (store) => store.getAll()) || [];
  } catch {
    $("customFontNote").textContent =
      "ဒီ browser မှာ font ကို အမြဲသိမ်းထားလို့ မရပါဘူး။ ထည့်ထားတဲ့ font က ဒီတစ်ခါ ဖွင့်ထားချိန်ပဲ သုံးလို့ ရပါမယ်။";
    return;
  }
  for (const record of records) {
    try {
      await registerCustomFont({ ...record, persisted: true });
    } catch { /* skip a corrupt stored font */ }
  }
  if (customFonts.size) {
    $("customFontNote").textContent =
      `ကိုယ်ပိုင် font ${customFonts.size} ခု သိမ်းထားပါတယ်။ Font ရွေးတဲ့နေရာမှာ ရွေးသုံးနိုင်ပါတယ်။`;
  }
}
$("fontInput").addEventListener("change", async (event) => {
  const files = [...(event.target.files || [])];
  event.target.value = ""; // allow re-adding the same file later
  if (!files.length) return;
  let added = 0;
  let lastFamily = null;
  for (const file of files) {
    if (!isSupportedFontFile(file.name)) {
      showStatus(`“${file.name}” က font ဖိုင် မဟုတ်ပါဘူး။ .ttf / .otf / .woff / .woff2 ဖိုင်ပဲ ရပါတယ်။`, "error");
      continue;
    }
    if (file.size > MAX_FONT_BYTES) {
      showStatus(`“${file.name}” က ${formatBytes(file.size)} ရှိပြီး 10 MB ထက် ကြီးနေပါတယ်။ ပိုသေးတဲ့ font ဖိုင် ရွေးပေးပါ။`, "error");
      continue;
    }
    const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
    const { label, family } = fontFamilyFromFileName(file.name, suffix);
    try {
      await registerCustomFont({ family, label, blob: file, persisted: false });
    } catch {
      showStatus(`“${file.name}” font ကို ဖတ်လို့မရပါဘူး။ ဖိုင် ပျက်နေတာ ဖြစ်နိုင်ပါတယ်။ တခြား font ဖိုင်နဲ့ စမ်းကြည့်ပါ။`, "error");
      continue;
    }
    try {
      await fontDbOp("readwrite", (store) => store.put({ family, label, blob: file }));
      customFonts.get(family).persisted = true;
    } catch {
      $("customFontNote").textContent =
        "Font ကို ဒီတစ်ခါပဲ သုံးလို့ ရပါမယ် (browser က အမြဲသိမ်းခွင့် မပေးလို့ပါ)။";
    }
    added++;
    lastFamily = family;
  }
  if (added && lastFamily) {
    $("fontFamilySelect").value = lastFamily;
    await ensureFontLoaded(lastFamily);
    updateSubtitlePreview();
    showStatus(
      `ကိုယ်ပိုင် font ${added} ခု ထည့်ပြီးပါပြီ။ အခု အဲဒီ font ကို ရွေးထားပေးပါတယ်။ ` +
      "စာတန်းထိုးနဲ့ Thumbnail မှာ သုံးနိုင်ပါတယ်။ Font က ဖုန်းပေါ်မှာပဲ ရှိပါတယ်။",
      "ok",
    );
  }
});
loadStoredFonts();
function syncSubtitlePosUi() {
  const xPct = Math.round(state.subtitlePos.x * 100);
  const yPct = Math.round(state.subtitlePos.y * 100);
  $("subtitleXRange").value = String(xPct);
  $("subtitleYRange").value = String(yPct);
  $("subtitleXVal").textContent = `(${xPct}%)`;
  $("subtitleYVal").textContent = `(${yPct}%)`;
  $("subtitlePosReadout").textContent = `ဘယ်–ညာ ${xPct}% · အပေါ်–အောက် ${yPct}%`;
}
function setSubtitlePos(pos, { preset = null } = {}) {
  state.subtitlePos = clampSubtitlePos(pos);
  $("subtitlePositionSelect").value = preset || "custom";
  syncSubtitlePosUi();
  updateSubtitlePreview();
}
function updateSubtitlePreview() {
  const style = subtitleStyle();
  $("fontSizeVal").textContent = `(${Math.round(style.sizeScale * 100)}%)`;
  const el = $("subtitlePreview");
  const script = $("scriptText").value.trim();
  const sample = script
    ? (currentCues().cues[0]?.text || script.split("\n")[0])
    : "မြန်မာ စာတန်းထိုး နမူနာ";
  $("subtitleText").textContent = sample;
  const c = contentRect();
  if (c.w > 0 && c.h > 0) {
    el.style.left = `${c.x + style.x * c.w}px`;
    el.style.top = `${c.y + style.y * c.h}px`;
    // Centre guides follow the letterboxed video content box.
    $("subtitleGuideX").style.left = `${c.x + c.w / 2}px`;
    $("subtitleGuideX").style.top = `${c.y}px`;
    $("subtitleGuideX").style.height = `${c.h}px`;
    $("subtitleGuideY").style.top = `${c.y + c.h / 2}px`;
    $("subtitleGuideY").style.left = `${c.x}px`;
    $("subtitleGuideY").style.width = `${c.w}px`;
  }
  el.style.fontFamily = `"${style.family}", "Myanmar Text", sans-serif`;
  const stageW = $("editStage").clientWidth || 360;
  $("subtitleText").style.fontSize = `${clamp(stageW * 0.052 * style.sizeScale, 14, 44)}px`;
  el.style.color = style.color;
  el.style.background = style.background ? "rgba(0,0,0,0.58)" : "transparent";
  el.style.textShadow = style.outline
    ? "-1.5px 0 #000, 1.5px 0 #000, 0 -1.5px #000, 0 1.5px #000, 0 2px 6px rgba(0,0,0,.8)"
    : "none";
  el.hidden = !$("burnSubtitles").checked;
  syncSubtitlePosUi();
}
for (const id of [
  "fontFamilySelect", "fontSizeRange", "fontColorSelect",
  "subtitleOutline", "subtitleBackground", "burnSubtitles",
]) {
  $(id).addEventListener("input", updateSubtitlePreview);
  $(id).addEventListener("change", updateSubtitlePreview);
}
window.addEventListener("resize", () => {
  requestAnimationFrame(updateSubtitlePreview);
});
window.addEventListener("orientationchange", () => {
  setTimeout(() => requestAnimationFrame(updateSubtitlePreview), 120);
});

// Preset positions set the centre; dragging/sliders switch to "custom".
$("subtitlePositionSelect").addEventListener("change", () => {
  const value = $("subtitlePositionSelect").value;
  if (value === "top") setSubtitlePos({ x: 0.5, y: 0.1 }, { preset: "top" });
  else if (value === "middle") setSubtitlePos({ x: 0.5, y: 0.5 }, { preset: "middle" });
  else if (value === "bottom") setSubtitlePos({ x: 0.5, y: 0.9 }, { preset: "bottom" });
});
$("subtitleCenterBtn").addEventListener("click", () => {
  setSubtitlePos({ x: 0.5, y: 0.5 }, { preset: "middle" });
  showStatus("စာတန်းထိုးကို အလယ်ဗဟိုမှာ ထားလိုက်ပါပြီ။ “✥ ရွှေ့မယ်” ကို ဖိဆွဲပြီးဖြစ်စေ၊ slider တွေနဲ့ဖြစ်စေ နေရာရွှေ့နိုင်ပါတယ်။", "ok");
});

// Precise sliders — the reliable fallback when dragging feels awkward.
$("subtitleXRange").addEventListener("input", () => {
  setSubtitlePos({ x: Number($("subtitleXRange").value) / 100, y: state.subtitlePos.y });
});
$("subtitleYRange").addEventListener("input", () => {
  setSubtitlePos({ x: state.subtitlePos.x, y: Number($("subtitleYRange").value) / 100 });
});
document.querySelectorAll("[data-nudge]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const [dx, dy] = btn.dataset.nudge.split(",").map(Number);
    setSubtitlePos({ x: state.subtitlePos.x + dx, y: state.subtitlePos.y + dy });
  });
});

// Drag the subtitle anywhere on the video with a finger. The whole box
// (handle + padded area) is the hit target; touch-action:none plus
// preventDefault keeps the page from scrolling mid-drag.
let subtitleDrag = null; // { pointerId, offsetX, offsetY }
function endSubtitleDrag(showMessage) {
  if (!subtitleDrag) return;
  subtitleDrag = null;
  $("subtitlePreview").classList.remove("dragging");
  $("subtitleGuideX").hidden = true;
  $("subtitleGuideY").hidden = true;
  $("subtitlePosReadout").hidden = true;
  if (showMessage) {
    showStatus("စာတန်းထိုး နေရာ သတ်မှတ်ပြီးပါပြီ။ ထုတ်တဲ့ ဗီဒီယိုမှာလည်း ဒီနေရာမှာပဲ ပေါ်ပါမယ်။", "ok");
  }
}
$("subtitlePreview").addEventListener("pointerdown", (event) => {
  if (state.drawingBlur) return;
  event.preventDefault();
  try { $("subtitlePreview").setPointerCapture(event.pointerId); } catch { /* older browser */ }
  const p = pointerToNormalized(event);
  subtitleDrag = {
    pointerId: event.pointerId,
    offsetX: state.subtitlePos.x - p.x,
    offsetY: state.subtitlePos.y - p.y,
  };
  $("subtitlePreview").classList.add("dragging");
  $("subtitlePosReadout").hidden = false;
  syncSubtitlePosUi();
});
$("subtitlePreview").addEventListener("pointermove", (event) => {
  if (!subtitleDrag || event.pointerId !== subtitleDrag.pointerId) return;
  event.preventDefault();
  const p = pointerToNormalized(event);
  const snapped = snapSubtitlePos({
    x: p.x + subtitleDrag.offsetX,
    y: p.y + subtitleDrag.offsetY,
  });
  state.subtitlePos = { x: snapped.x, y: snapped.y };
  $("subtitlePositionSelect").value = "custom";
  $("subtitleGuideX").hidden = !snapped.snappedX;
  $("subtitleGuideY").hidden = !snapped.snappedY;
  updateSubtitlePreview();
});
$("subtitlePreview").addEventListener("pointerup", (event) => {
  if (subtitleDrag && event.pointerId === subtitleDrag.pointerId) endSubtitleDrag(true);
});
$("subtitlePreview").addEventListener("pointercancel", () => endSubtitleDrag(false));
$("subtitlePreview").addEventListener("lostpointercapture", () => endSubtitleDrag(false));
// Keyboard arrows nudge the focused subtitle box too.
$("subtitlePreview").addEventListener("keydown", (event) => {
  const step = event.shiftKey ? 0.05 : 0.02;
  const moves = {
    ArrowLeft: [-step, 0], ArrowRight: [step, 0],
    ArrowUp: [0, -step], ArrowDown: [0, step],
  };
  const move = moves[event.key];
  if (!move) return;
  event.preventDefault();
  setSubtitlePos({ x: state.subtitlePos.x + move[0], y: state.subtitlePos.y + move[1] });
});

$("trimStart").addEventListener("input", () => {
  const start = Number($("trimStart").value);
  if (start >= Number($("trimEnd").value) - 0.2) {
    $("trimStart").value = String(Math.max(0, Number($("trimEnd").value) - 0.2));
  }
  $("editVideo").currentTime = state.segmentStart + Number($("trimStart").value);
  refreshTrimLabels();
});
$("trimEnd").addEventListener("input", () => {
  const end = Number($("trimEnd").value);
  if (end <= Number($("trimStart").value) + 0.2) {
    $("trimEnd").value = String(Math.min(segmentLength(), Number($("trimStart").value) + 0.2));
  }
  refreshTrimLabels();
});
$("originalVolume").addEventListener("input", refreshVolumeLabels);
$("narrationVolume").addEventListener("input", refreshVolumeLabels);

$("playTrimBtn").addEventListener("click", async () => {
  const video = $("editVideo");
  if (!video.paused) { video.pause(); return; }
  const { start } = trimValues();
  video.volume = Number($("originalVolume").value) / 100;
  video.playbackRate = $("videoSpeedSync")?.checked ? Math.min(currentSpeed(), 1.3) : 1;
  // Wait for the seek to the segment start to finish before playing:
  // calling play() mid-seek on Android Chrome rejects and the preview
  // stays black, especially for later segments (e.g. starting at 3:00).
  try { await seekVideo(video, state.segmentStart + start); } catch { /* try playing anyway */ }
  try {
    await video.play();
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 400));
    try { await video.play(); } catch {
      showStatus("ဗီဒီယို ဖွင့်လို့မရပါဘူး။ ထပ်နှိပ်ကြည့်ပါ။", "error");
    }
  }
});
$("editVideo").addEventListener("timeupdate", () => {
  const video = $("editVideo");
  if (!video.paused && video.currentTime >= state.segmentStart + trimValues().end) video.pause();
});
$("editVideo").addEventListener("play", () => { $("playTrimBtn").textContent = "⏸ ရပ်မယ်"; });
$("editVideo").addEventListener("pause", () => { $("playTrimBtn").textContent = "▶ ဖြတ်ထားတဲ့ အပိုင်း ကြည့်မယ်"; });

// ---------- blur rectangle ----------
function contentRect() {
  // The stage IS the output frame now (preview canvas fills it), so
  // subtitle drag / blur-rectangle coordinates are output-relative.
  const stage = $("editStage");
  return { x: 0, y: 0, w: stage.clientWidth, h: stage.clientHeight };
}
function renderBlurRect() {
  const el = $("blurRect");
  if (!state.blurRect) { el.hidden = true; return; }
  const c = contentRect();
  el.hidden = false;
  el.style.left = `${c.x + state.blurRect.x * c.w}px`;
  el.style.top = `${c.y + state.blurRect.y * c.h}px`;
  el.style.width = `${state.blurRect.w * c.w}px`;
  el.style.height = `${state.blurRect.h * c.h}px`;
}
window.addEventListener("resize", () => {
  renderBlurRect();
  markPreviewDirty();
});

$("drawBlurBtn").addEventListener("click", () => {
  state.drawingBlur = !state.drawingBlur;
  $("blurOverlay").classList.toggle("drawing", state.drawingBlur);
  $("blurOverlay").style.pointerEvents = state.drawingBlur ? "auto" : "none";
  $("subtitlePreview").style.pointerEvents = state.drawingBlur ? "none" : "auto";
  $("drawBlurBtn").setAttribute("aria-pressed", String(state.drawingBlur));
  $("drawBlurBtn").textContent = state.drawingBlur ? "ဆွဲတာ ပြီးပြီ" : "ဝေဝါးကွက် ဆွဲမယ်";
  if (state.drawingBlur) showStatus("ဗီဒီယိုပေါ်မှာ လက်ချောင်းနဲ့ ဖုံးချင်တဲ့ နေရာကို ဆွဲပါ။", "info");
});
$("clearBlurBtn").addEventListener("click", () => {
  state.blurRect = null;
  renderBlurRect();
  showStatus("ဝေဝါးကွက် ဖျက်ပြီးပါပြီ။", "ok");
});
$("blurOverlay").style.pointerEvents = "none";

let blurDragStart = null;
function pointerToNormalized(event) {
  const stageRect = $("editStage").getBoundingClientRect();
  const c = contentRect();
  return {
    x: clamp((event.clientX - stageRect.left - c.x) / c.w, 0, 1),
    y: clamp((event.clientY - stageRect.top - c.y) / c.h, 0, 1),
  };
}
$("blurOverlay").addEventListener("pointerdown", (event) => {
  if (!state.drawingBlur) return;
  event.preventDefault();
  $("blurOverlay").setPointerCapture(event.pointerId);
  blurDragStart = pointerToNormalized(event);
  state.blurRect = { x: blurDragStart.x, y: blurDragStart.y, w: 0, h: 0 };
  renderBlurRect();
});
$("blurOverlay").addEventListener("pointermove", (event) => {
  if (!state.drawingBlur || !blurDragStart) return;
  event.preventDefault();
  const p = pointerToNormalized(event);
  state.blurRect = {
    x: Math.min(blurDragStart.x, p.x),
    y: Math.min(blurDragStart.y, p.y),
    w: Math.abs(p.x - blurDragStart.x),
    h: Math.abs(p.y - blurDragStart.y),
  };
  renderBlurRect();
});
$("blurOverlay").addEventListener("pointerup", () => {
  if (!blurDragStart) return;
  blurDragStart = null;
  if (state.blurRect && (state.blurRect.w < 0.02 || state.blurRect.h < 0.02)) {
    state.blurRect = null;
    renderBlurRect();
    showStatus("ကွက်က သေးလွန်းပါတယ်။ ပိုကြီးအောင် ဆွဲပေးပါ။", "error");
  } else if (state.blurRect) {
    showStatus("ဝေဝါးကွက် သတ်မှတ်ပြီးပါပြီ။ ထုတ်တဲ့အခါ ဒီနေရာကိုပဲ ဖုံးပေးပါမယ်။", "ok");
  }
});

// ---------- step 4: export (entirely on the phone) ----------
function pickRecorderMime() {
  const candidates = [
    "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
    "video/mp4",
    "video/webm;codecs=vp9,opus",
    "video/webm",
  ];
  for (const mime of candidates) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return null;
}

function wrapSubtitleLines(ctx, text, maxWidth) {
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const word of words) {
    const trial = line ? `${line} ${word}` : word;
    if (ctx.measureText(trial).width <= maxWidth || !line) {
      line = trial;
    } else {
      lines.push(line);
      line = word;
    }
    while (ctx.measureText(line).width > maxWidth && line.length > 4) {
      let cut = line.length - 1;
      while (cut > 4 && ctx.measureText(line.slice(0, cut)).width > maxWidth) cut--;
      lines.push(line.slice(0, cut));
      line = line.slice(cut);
    }
  }
  if (line) lines.push(line);
  return lines.slice(0, 3);
}

function drawBurnedSubtitle(ctx, W, H, text, style = subtitleStyle()) {
  const fontSize = clamp(Math.round(Math.min(W, H) * 0.052 * style.sizeScale), 18, 76);
  ctx.font = `800 ${fontSize}px "${style.family}", "Myanmar Text", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const lines = wrapSubtitleLines(ctx, text, W * 0.88);
  const lineHeight = fontSize * 1.45;
  const boxH = lines.length * lineHeight + fontSize * 0.7;
  const boxW = Math.min(
    W * 0.94,
    Math.max(...lines.map((l) => ctx.measureText(l).width)) + fontSize * 1.2,
  );
  const pos = clampSubtitlePos(style);
  const boxX = clamp(pos.x * W - boxW / 2, W * 0.02, Math.max(W * 0.02, W * 0.98 - boxW));
  const boxY = clamp(pos.y * H - boxH / 2, H * 0.03, Math.max(H * 0.03, H * 0.94 - boxH)); // bottom safe margin
  const textX = boxX + boxW / 2;
  if (style.background) {
    ctx.fillStyle = "rgba(0, 0, 0, 0.58)";
    ctx.beginPath();
    if (typeof ctx.roundRect === "function") ctx.roundRect(boxX, boxY, boxW, boxH, 14);
    else ctx.rect(boxX, boxY, boxW, boxH);
    ctx.fill();
  }
  lines.forEach((line, i) => {
    const y = boxY + fontSize * 0.35 + lineHeight * (i + 0.5);
    if (style.outline) {
      ctx.lineWidth = Math.max(4, fontSize * 0.18);
      ctx.shadowColor = "rgba(0,0,0,0.85)"; ctx.shadowBlur = fontSize * 0.18; ctx.shadowOffsetY = 2;
      ctx.strokeStyle = "rgba(0,0,0,0.9)";
      ctx.lineJoin = "round";
      ctx.strokeText(line, textX, y);
    }
    ctx.fillStyle = style.color;
    ctx.fillText(line, textX, y);
    ctx.shadowBlur = 0; ctx.shadowOffsetY = 0;
  });
}

/**
 * Draw one framed video frame: black base, optional blurred background
 * fill (same frame, cover-scaled, heavy blur + darken), then the
 * foreground with filter / flip / zoom / pan / crop applied.
 * Single source of truth for the Step 4 preview canvas AND export,
 * including the freeze-frame extension (paused video, same draw).
 */
function drawFramedFrame(ctx, video, W, H, framing, filterCss, flip) {
  ctx.save();
  ctx.filter = "none";
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, W, H);
  if (flip) {
    ctx.translate(W, 0);
    ctx.scale(-1, 1);
  }
  if (framing.bg) {
    const blurPx = Math.max(12, Math.round(W * 0.055)); // ~40px at 720 wide
    const base = filterCss && filterCss !== "none" ? `${filterCss} ` : "";
    ctx.filter = `${base}blur(${blurPx}px) brightness(0.72) saturate(1.25)`;
    const b = framing.bg;
    ctx.drawImage(video, b.dx, b.dy, b.dw, b.dh);
  }
  ctx.filter = filterCss || "none";
  const f = framing.fg;
  ctx.drawImage(video, f.dx, f.dy, f.dw, f.dh);
  ctx.restore();
  ctx.filter = "none";
}

const pixelCanvas = document.createElement("canvas");
/**
 * Obscure the blur rectangle (output-frame coordinates) by sampling the
 * already-drawn output canvas — so framing, flip, filter and the blurred
 * background are all accounted for automatically.
 */
function drawBlurRegion(ctx, W, H, rect) {
  const x = rect.x * W;
  const y = rect.y * H;
  const w = Math.max(2, rect.w * W);
  const h = Math.max(2, rect.h * H);
  // Pixelate first so the region is obscured even where ctx.filter blur
  // is unsupported, then add a real blur pass where available.
  const pw = Math.max(2, Math.round(w / 14));
  const ph = Math.max(2, Math.round(h / 14));
  pixelCanvas.width = pw;
  pixelCanvas.height = ph;
  const pctx = pixelCanvas.getContext("2d");
  pctx.filter = "none";
  pctx.drawImage(ctx.canvas, x, y, w, h, 0, 0, pw, ph);
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(pixelCanvas, 0, 0, pw, ph, x, y, w, h);
  ctx.imageSmoothingEnabled = true;
  try {
    ctx.filter = `blur(${Math.max(8, Math.round(W * 0.02))}px)`;
    // Oversize slightly so the blur does not fade at the rect edges.
    const pad = Math.max(6, W * 0.02);
    ctx.drawImage(pixelCanvas, 0, 0, pw, ph, x - pad, y - pad, w + pad * 2, h + pad * 2);
  } catch { /* pixelation already applied */ }
  ctx.restore();
  ctx.filter = "none";
}

$("cancelExportBtn").addEventListener("click", () => {
  state.exportCancelled = true;
  showStatus("ထုတ်နေတာ ရပ်နေပါတယ်…", "info", true);
});
$("retryExportBtn").addEventListener("click", () => exportVideo());
$("exportBtn").addEventListener("click", () => exportVideo());
$("downloadVideoBtn").addEventListener("click", () => {
  if (!state.resultBlob) {
    showStatus("ဒေါင်းလုဒ်လုပ်ဖို့ ဗီဒီယို မရှိသေးပါဘူး။ အရင် ထုတ်ပေးပါ။", "error");
    return;
  }
  downloadBlob(state.resultBlob, `movie-recap-part-${state.segmentIndex + 1}.${state.resultExt}`);
});

function drawLogo(ctx, W, H) {
  const fontSize = clamp(Math.round(Math.min(W, H) * 0.032), 14, 40);
  ctx.save();
  ctx.font = `800 ${fontSize}px "Noto Sans Myanmar", sans-serif`;
  ctx.textAlign = "right"; ctx.textBaseline = "top";
  const text = "LYNN AI STORIES";
  const pad = Math.round(W * 0.03);
  const tw = ctx.measureText(text).width;
  ctx.fillStyle = "rgba(11,61,46,0.55)";
  ctx.beginPath();
  const bw = tw + pad, bh = fontSize * 1.7;
  if (typeof ctx.roundRect === "function") ctx.roundRect(W - bw - pad / 2, pad / 2, bw, bh, 10);
  else ctx.rect(W - bw - pad / 2, pad / 2, bw, bh);
  ctx.fill();
  ctx.fillStyle = "#f5c542";
  ctx.fillText(text, W - pad, pad / 2 + fontSize * 0.32);
  ctx.restore();
}

async function exportVideo() {
  if (state.exporting) return;
  if (!state.videoFile) { showStatus("အရင်ဆုံး ဗီဒီယို ရွေးပေးပါ။", "error"); return; }
  if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) {
    showStatus(
      "ဒီ browser မှာ ဗီဒီယို ထုတ်တဲ့ လုပ်ဆောင်ချက် မရပါဘူး။ Chrome အသစ်နဲ့ စမ်းကြည့်ပါ။ " +
      "စာသား၊ အသံနဲ့ SRT ကိုတော့ ဒေါင်းလုဒ် လုပ်လို့ ရနေပါသေးတယ်။",
      "error",
    );
    return;
  }
  const mimeType = pickRecorderMime();
  if (!mimeType) {
    showStatus("ဒီ browser က ဗီဒီယို မှတ်တမ်းတင်တာကို မထောက်ပံ့ပါဘူး။ စာသား၊ အသံနဲ့ SRT ကိုတော့ ဒေါင်းလုဒ် လုပ်လို့ ရပါတယ်။", "error");
    return;
  }

  const { start: trimStart, end: trimEnd } = trimValues();
  const trimDuration = trimEnd - trimStart;
  if (trimDuration <= 0.2) {
    showStatus("ဖြတ်မယ့် အချိန် မမှန်ပါဘူး။ ဆုံးချိန်က စချိန်ထက် နောက်ကျရပါမယ်။", "error");
    return;
  }
  // Video speed follows the narration speed (when enabled) so scenes,
  // voice and subtitles stay locked together: speeding only the voice
  // makes it run ahead of the actors, speeding both keeps sync.
  const videoRate = $("videoSpeedSync")?.checked ? Math.min(currentSpeed(), 1.3) : 1; // cap: faster looks rushed
  const videoDurationOut = trimDuration / videoRate;
  const effNarrationRaw = narrationEffectiveDuration();
  const effNarration = state.narrationSegments?.length
    ? (() => {
        const factor = state.narrationBakedSpeed / currentSpeed();
        const last = state.narrationSegments[state.narrationSegments.length - 1];
        return (last.start - trimStart) / videoRate + (last.duration || 0) * factor;
      })()
    : effNarrationRaw;
  let renderDuration = videoDurationOut;
  if (state.narrationBlob && effNarration > videoDurationOut + 0.25) {
    const extend = confirm(
      `ဇာတ်လမ်းပြောအသံ (${formatDuration(effNarration)}, အမြန်နှုန်း ${currentSpeed().toFixed(2)}×) က ဖြတ်ထားတဲ့ ဗီဒီယို (${formatDuration(videoDurationOut)}) ထက် ရှည်နေပါတယ်။\n\n` +
      "အသံကို မဖြတ်ဘဲ နောက်ဆုံးပုံကို ရပ်ထားပြီး (ဗီဒီယိုပုံ ရပ်နေပါမယ်) အသံဆုံးတဲ့အထိ ဆက်ထုတ်မလား။\n" +
      "မလုပ်ချင်ရင် Cancel နှိပ်ပြီး ဖြတ်ချိန် ပြင်ပေးပါ။",
    );
    if (!extend) {
      showStatus("မထုတ်သေးပါဘူး။ အသံကို ဖြတ်မပစ်ပါဘူး။ ဖြတ်ချိန် ရှည်အောင် ပြင်နိုင်ပါတယ်။", "info");
      return;
    }
    renderDuration = effNarration;
  }

  const script = $("scriptText").value.trim();
  const burn = $("burnSubtitles").checked && Boolean(script);
  // Same cue list + origin as SRT/preview: t=0 is the narration start.
  // Without narration, cues spread across the trimmed clip instead.
  const timedScript = parseTimedScript(script);
  const cueResult = burn && (state.narrationBlob || timedScript)
    ? currentCues()
    : null;
  let timeline = !burn
    ? []
    : cueResult
      ? cueResult.cues
      : applyCueOffset(cueTimeline(script, trimDuration), subtitleOffset());
  if (cueResult?.mode === "timed" && videoRate !== 1) {
    // Scene start times compress/stretch with the video; each cue's own
    // spoken duration stays as-is.
    timeline = timeline.map((cue) => {
      const start = (cue.start - trimStart) / videoRate;
      return { start, end: start + (cue.end - cue.start), text: cue.text };
    });
  }
  const filterCss = currentFilterCss();
  const flip = state.flip;
  const subStyle = subtitleStyle();
  if (burn) await ensureFontLoaded(subStyle.family);

  // Canvas size from the framing aspect preset (original = source aspect,
  // long edge capped at 1280; presets 720×1280 / 1280×720 / 1080×1080 /
  // 1080×1350). Framing math is identical to the preview's.
  const { w: W, h: H } = currentOutputSize();
  const framing = currentFraming(W, H);
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");

  // Separate export video element so preview audio routing is untouched.
  const video = document.createElement("video");
  video.src = state.videoUrl;
  video.playsInline = true;
  video.preload = "auto";
  video.style.cssText = "position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:0.01;pointer-events:none";
  document.body.appendChild(video);

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const actx = new AudioCtx();
  let recorder = null;
  let narrationSource = null;
  const narrationSources = [];
  const chunks = [];

  state.exporting = true;
  state.exportCancelled = false;
  $("exportBtn").disabled = true;
  $("resultWrap").hidden = true;
  $("exportProgressWrap").hidden = false;
  $("exportProgress").value = 0;
  $("exportProgressText").textContent = "ပြင်ဆင်နေပါတယ်… ဖုန်း screen ကို ဖွင့်ထားပေးပါ";

  const cleanup = () => {
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.remove();
    if (narrationSource) { try { narrationSource.stop(); } catch { /* already stopped */ } }
    for (const src of narrationSources) { try { src.stop(); } catch { /* already stopped */ } }
    actx.close().catch(() => {});
    state.exporting = false;
    $("exportBtn").disabled = false;
    $("exportProgressWrap").hidden = true;
  };

  try {
    await actx.resume();
    await new Promise((resolve, reject) => {
      video.onloadedmetadata = resolve;
      video.onerror = () => reject(new Error("load"));
    });
    await seekVideo(video, state.segmentStart + trimStart);

    const streamDest = actx.createMediaStreamDestination();
    const originalSource = actx.createMediaElementSource(video);
    const originalGain = actx.createGain();
    originalGain.gain.value = Number($("originalVolume").value) / 100;
    originalSource.connect(originalGain).connect(streamDest);

    let narrationBuffer = null;
    const narrationSegmentBuffers = [];
    if (state.narrationSegments?.length && state.narrationScript === script) {
      for (const seg of state.narrationSegments) {
        const buf = await seg.blob.arrayBuffer();
        narrationSegmentBuffers.push({
          start: seg.start,
          buffer: await actx.decodeAudioData(buf.slice(0)),
        });
      }
    } else if (state.narrationBlob) {
      const buf = await state.narrationBlob.arrayBuffer();
      narrationBuffer = await actx.decodeAudioData(buf.slice(0));
    }

    const combined = new MediaStream([
      ...canvas.captureStream(30).getVideoTracks(),
      ...streamDest.stream.getAudioTracks(),
    ]);
    recorder = new MediaRecorder(combined, {
      mimeType,
      videoBitsPerSecond: 5_000_000,
      audioBitsPerSecond: 128_000,
    });
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    const stopped = new Promise((resolve) => { recorder.onstop = resolve; });

    // Draw the first frame before recording starts.
    drawFramedFrame(ctx, video, W, H, framing, filterCss, flip);

    recorder.start(250);
    // Origin audit: narration starts at startAt and cue elapsed time is
    // measured from the same startAt, so burned cues and narration share
    // t=0 (the ~80 ms recorded before startAt shifts both together in the
    // file). Trim start only seeks the video; freeze-frame extension just
    // pauses the video while elapsed/cues keep running. SRT uses the same
    // cue list with t=0 at narration start.
    const startAt = actx.currentTime + 0.08;
    const narrationGain = actx.createGain();
    narrationGain.gain.value = Number($("narrationVolume").value) / 100;
    narrationGain.connect(streamDest);
    const narrationRate = appliedPlaybackRate(currentSpeed(), state.narrationBakedSpeed);
    if (narrationSegmentBuffers.length) {
      // Each segment starts on its scene; gaps stay silent (original
      // audio only). Segments must never overlap: a segment that runs
      // long is sped up to fit before the next scene (capped), and the
      // next segment never starts before the previous one has finished.
      let prevEnd = startAt;
      narrationSegmentBuffers.forEach((seg, i) => {
        const sceneWhen = startAt + (seg.start - trimStart) / videoRate;
        const next = narrationSegmentBuffers[i + 1];
        const nextWhen = next
          ? startAt + (next.start - trimStart) / videoRate
          : Infinity;
        const when = Math.max(sceneWhen, prevEnd);
        const available = Number.isFinite(nextWhen)
          ? Math.max(0.5, nextWhen - when)
          : Infinity;
        const speechDuration = seg.buffer.duration / narrationRate;
        const rate = fitSegmentRate(speechDuration, available, narrationRate, 1.6);
        const src = actx.createBufferSource();
        src.buffer = seg.buffer;
        src.playbackRate.value = rate;
        src.connect(narrationGain);
        if (when >= startAt) {
          src.start(when);
          prevEnd = when + seg.buffer.duration / rate;
        } else {
          const offsetInBuffer = (startAt - when) * rate;
          if (offsetInBuffer < seg.buffer.duration) {
            src.start(startAt, offsetInBuffer);
            prevEnd = startAt + (seg.buffer.duration - offsetInBuffer) / rate;
          }
        }
        narrationSources.push(src);
      });
    } else if (narrationBuffer) {
      narrationSource = actx.createBufferSource();
      narrationSource.buffer = narrationBuffer;
      // Apply only the speed ratio not already baked into the file.
      narrationSource.playbackRate.value = narrationRate;
      narrationSource.connect(narrationGain);
      narrationSource.start(startAt);
    }
    video.playbackRate = videoRate;
    await video.play();

    // Stall watchdog: if the source video stops advancing well before the
    // trim end (decoder stall on the phone), try to resume it; if it stays
    // frozen, abort with a clear error instead of silently producing a
    // long frozen-frame video with only subtitles moving.
    let exportStalled = false;
    let lastVideoTime = video.currentTime;
    let lastAdvanceElapsed = 0;
    let lastResumeTry = 0;
    await new Promise((resolve) => {
      const tick = () => {
        const elapsed = actx.currentTime - startAt;
        if (state.exportCancelled || elapsed >= renderDuration) { resolve(); return; }
        if (!video.paused && video.currentTime >= state.segmentStart + trimEnd) video.pause();
        const beforeTrimEnd = video.currentTime < state.segmentStart + trimEnd - 0.3;
        if (beforeTrimEnd && elapsed > 1) {
          if (video.currentTime > lastVideoTime + 0.05) {
            lastVideoTime = video.currentTime;
            lastAdvanceElapsed = elapsed;
          } else if (elapsed - lastAdvanceElapsed > 6) {
            exportStalled = true;
            resolve();
            return;
          } else if (video.paused && elapsed - lastResumeTry > 2) {
            lastResumeTry = elapsed;
            video.play().catch(() => {});
          }
        }
        // Freeze-frame extension: video is paused past trimEnd, this same
        // framed draw keeps rendering the last frame with full framing.
        drawFramedFrame(ctx, video, W, H, framing, filterCss, flip);
        if (state.blurRect) drawBlurRegion(ctx, W, H, state.blurRect);
        if (state.logo) drawLogo(ctx, W, H);
        if (burn) {
          const cue = timeline.find((c) => elapsed >= c.start && elapsed < c.end);
          if (cue) drawBurnedSubtitle(ctx, W, H, cue.text, subStyle);
        }
        const pct = clamp(Math.round((elapsed / renderDuration) * 100), 0, 100);
        $("exportProgress").value = pct;
        $("exportProgressText").textContent =
          `ဗီဒီယို ထုတ်နေပါတယ်… ${pct}% (${formatDuration(Math.max(0, elapsed))} / ${formatDuration(renderDuration)}) — screen ဖွင့်ထားပေးပါ`;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    if (recorder.state !== "inactive") recorder.stop();
    await stopped;

    if (state.exportCancelled) {
      cleanup();
      showStatus("ထုတ်နေတာ ရပ်လိုက်ပါပြီ။ ထပ်ထုတ်ချင်ရင် ခလုတ် ထပ်နှိပ်ပါ။", "info");
      return;
    }
    if (exportStalled) {
      cleanup();
      showStatus(
        "ဗီဒီယိုပုံ ရပ်သွားလို့ ထုတ်တာ ရပ်လိုက်ပါပြီ။ " +
        "ဖြတ်မယ့် အချိန် (စမယ့်/ဆုံးမယ့် စက္ကန့်) ကို စစ်ပြီး ထပ်ထုတ်ကြည့်ပါ။ " +
        "စာသားနဲ့ အသံ မပျောက်ပါဘူး။",
        "error",
      );
      return;
    }
    const actualMime = recorder.mimeType || mimeType;
    const isMp4 = actualMime.includes("mp4");
    const blob = new Blob(chunks, { type: actualMime });
    if (!blob.size) throw new Error("empty-output");
    if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
    state.resultBlob = blob;
    state.resultUrl = URL.createObjectURL(blob);
    state.resultExt = isMp4 ? "mp4" : "webm";
    $("resultVideo").src = state.resultUrl;
    $("resultInfo").textContent = isMp4
      ? `MP4 ဖိုင် · ${W}×${H} · ${formatBytes(blob.size)} · ကြာချိန် ${formatDuration(renderDuration)}`
      : `ဒီ browser က MP4 ထုတ်လို့မရလို့ WebM ဖိုင် ဖြစ်သွားပါတယ် · ${W}×${H} · ${formatBytes(blob.size)} · ကြာချိန် ${formatDuration(renderDuration)} — TikTok တင်ဖို့ MP4 လိုရင် Chrome အသစ်နဲ့ ထပ်ထုတ်ကြည့်ပါ`;
    $("downloadVideoBtn").textContent = isMp4
      ? "နောက်ဆုံး MP4 ဗီဒီယို ဒေါင်းလုဒ်လုပ်မယ်"
      : "နောက်ဆုံး WebM ဗီဒီယို ဒေါင်းလုဒ်လုပ်မယ်";
    $("resultWrap").hidden = false;
    cleanup();
    showStatus("ဗီဒီယို ထုတ်ပြီးပါပြီ။ ကြည့်ပြီး ဒေါင်းလုဒ် လုပ်နိုင်ပါပြီ။", "ok");
    $("resultWrap").scrollIntoView({ behavior: "smooth" });
  } catch (err) {
    if (recorder && recorder.state !== "inactive") {
      try { recorder.stop(); } catch { /* ignore */ }
    }
    cleanup();
    showStatus(
      "ဗီဒီယို ထုတ်တာ အဆင်မပြေဖြစ်သွားပါတယ်။ ထပ်စမ်းကြည့်ပါ။ " +
      "စာသား၊ အသံနဲ့ SRT ကိုတော့ သီးခြား ဒေါင်းလုဒ် လုပ်လို့ ရနေပါသေးတယ်။",
      "error",
    );
  }
}


// ---------- easy one-tap Generate ----------
// One big button runs the existing manual pipeline end to end:
// summary script -> Thiha narration at 1.30x -> scene fitting ->
// step 4 export (full-segment trim, video speed sync, burned subtitles).
// It drives the same buttons/state as the manual flow and polls for
// completion, so every existing safeguard (consent, stall watchdog,
// no-overlap scheduling, freeze-frame confirm) still applies.
const EASY_STEP_COUNT = 4;

function setEasyChecklist(activeIndex, failedIndex = -1) {
  const states = easyStepStates(EASY_STEP_COUNT, activeIndex, failedIndex);
  const icons = { waiting: "○", active: "◌", done: "✓", error: "!" };
  document.querySelectorAll("#easyChecklist li").forEach((li, i) => {
    li.className = states[i] || "waiting";
    const icon = li.querySelector(".easy-check-icon");
    if (icon) icon.textContent = icons[states[i]] || "○";
  });
}

function showEasyError(message) {
  const el = $("easyError");
  el.textContent = message;
  el.hidden = false;
  showStatus(message, "error");
}

function updateEasyPanel() {
  const btn = $("easyGenerateBtn");
  if (!btn) return;
  $("easyVideoInfo").textContent = state.videoFile
    ? `${state.videoFile.name} · ${partLabel()} / စုစုပေါင်း ${totalSegments()} ပိုင်း · ` +
      `${formatDuration(state.segmentStart)}–${formatDuration(state.segmentEnd)}`
    : "ဗီဒီယို မရွေးရသေးပါဘူး";
  $("easySegmentLengthSelect").value = String(state.segmentSeconds);
  $("easySegmentInput").value = String(state.segmentIndex + 1);
  $("easySegmentInput").max = String(Math.max(1, totalSegments()));
  $("easyPrevSegmentBtn").disabled = !state.videoFile || state.segmentIndex <= 0;
  $("easyNextSegmentBtn").disabled =
    !state.videoFile || state.segmentIndex >= totalSegments() - 1;
  // The easy consent mirrors the two manual consent checkboxes.
  $("easyConsent").checked = $("scriptConsent").checked && $("ttsConsent").checked;
  btn.disabled = state.easyBusy || !state.videoFile || !$("easyConsent").checked;
  btn.textContent = state.easyBusy
    ? "လုပ်နေပါတယ်… screen ကို ဖွင့်ထားပေးပါ"
    : "✨ Generate — အကုန် အလိုအလျောက် လုပ်မယ်";
  $("easyDownloadWrap").hidden = !state.resultBlob;
}

$("easyConsent").addEventListener("change", () => {
  const ok = $("easyConsent").checked;
  $("scriptConsent").checked = ok;
  $("ttsConsent").checked = ok;
  refreshButtons();
});
$("easySegmentLengthSelect").addEventListener("change", () => {
  switchSegmentLength(Number($("easySegmentLengthSelect").value));
  updateEasyPanel();
});
$("easyPrevSegmentBtn").addEventListener("click", () => {
  switchSegment(state.segmentIndex - 1);
  updateEasyPanel();
});
$("easyNextSegmentBtn").addEventListener("click", () => {
  switchSegment(state.segmentIndex + 1);
  updateEasyPanel();
});
$("easySegmentInput").addEventListener("change", () => {
  const n = Number($("easySegmentInput").value);
  if (Number.isFinite(n) && n >= 1) switchSegment(Math.round(n) - 1);
  updateEasyPanel();
});
$("easyVoiceSelect").addEventListener("change", () => {
  $("voiceSelect").value = $("easyVoiceSelect").value;
});
$("easyDownloadBtn").addEventListener("click", () => $("downloadVideoBtn").click());
$("easyDownloadSrtBtn").addEventListener("click", () => downloadSrt());

function easyStatusText() {
  const el = $("status");
  return el.hidden ? "" : el.textContent.trim();
}
function easyStatusIsError() {
  const el = $("status");
  return !el.hidden && el.classList.contains("error");
}

/**
 * Poll until isDone() is true. Throws a Burmese Error when isFailed()
 * returns a message, or when the timeout passes — the caller marks the
 * checklist step as error and stops the flow there.
 */
async function waitForEasy(isDone, isFailed, timeoutMs, timeoutMessage) {
  const startedAt = Date.now();
  for (;;) {
    if (isDone()) return;
    const failure = isFailed ? isFailed() : null;
    if (failure) throw new Error(failure);
    if (Date.now() - startedAt > timeoutMs) throw new Error(timeoutMessage);
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

function applyEasyOptions() {
  state.logo = Boolean($("easyLogo")?.checked);
  const flip = Boolean($("easyFlip")?.checked);
  if ($("flipToggle")) $("flipToggle").checked = flip;
  state.flip = flip;
  $("videoPreview")?.classList.toggle("flipped", flip);
  if ($("easyBlurSubs")?.checked) {
    state.blurRect = { x: 0, y: 0.76, w: 1, h: 0.15 }; // bottom subtitle band
  } else if (state.blurRect && state.blurRect.y === 0.76 && state.blurRect.h === 0.15) {
    state.blurRect = null;
  }
  const preset = subtitlePreset($("easySubPreset")?.value);
  if ($("fontColorSelect")) $("fontColorSelect").value = preset.color;
  if ($("fontSizeRange")) $("fontSizeRange").value = String(Math.round(preset.sizeScale * 100));
  if ($("subtitleBackground")) $("subtitleBackground").checked = preset.background;
  if ($("subtitleOutline")) $("subtitleOutline").checked = preset.outline;
}
["easyBlurSubs", "easyLogo", "easyFlip", "easySubPreset"].forEach((id) => {
  $(id)?.addEventListener("change", applyEasyOptions);
});

$("easyGenerateBtn").addEventListener("click", async () => {
  if (state.easyBusy) return;
  if (!state.videoFile) {
    showEasyError("အရင်ဆုံး ဗီဒီယို ရွေးပေးပါရှင်။");
    return;
  }
  if (!$("easyConsent").checked) {
    showEasyError("AI သုံးခွင့် အမှန်ခြစ်လေး အရင် ခြစ်ပေးပါရှင်။");
    return;
  }
  state.easyBusy = true;
  $("easyError").hidden = true;
  clearStatus();
  let phase = 0;
  try {
    // Fixed easy-mode settings, mirrored into the manual controls.
    document.querySelector(`input[name="scriptMode"][value="${window.__studioMode === "translate" ? "translate" : "summary"}"]`).checked = true;
    $("voiceSelect").value = $("easyVoiceSelect").value;
    $("speedRange").value = "1.3";
    $("scriptConsent").checked = true;
    $("ttsConsent").checked = true;
    refreshSpeedInfo();
    refreshButtons();

    // 1) Summary script (timestamped lines from the existing generator).
    phase = 0;
    setEasyChecklist(phase);
    const prevScript = $("scriptText").value.trim();
    $("generateScriptBtn").click();
    await waitForEasy(
      () => !$("generateScriptBtn").disabled &&
        Boolean($("scriptText").value.trim()) &&
        ($("scriptText").value.trim() !== prevScript ||
          $("status").classList.contains("ok")),
      () => {
        if ($("generateScriptBtn").disabled) return null;
        if (easyStatusIsError()) return easyStatusText();
        if (easyStatusText().includes("ရပ်လိုက်ပါပြီ") &&
            $("scriptText").value.trim() === prevScript) {
          return "စာသားထုတ်တာ ရပ်သွားပါတယ်ရှင်။ Generate ကို ထပ်နှိပ်ပြီး ပြန်စမ်းနိုင်ပါတယ်။";
        }
        return null;
      },
      // Realtime audio capture can take the whole segment, plus API time.
      (segmentLength() + 480) * 1000,
      "စာသားထုတ်တာ အရမ်းကြာနေလို့ ရပ်လိုက်ပါတယ်ရှင်။ အင်တာနက် စစ်ပြီး Generate ကို ထပ်နှိပ်ပေးပါ။",
    );

    // 2) Narration at 1.30x with the chosen Burmese voice.
    phase = 1;
    setEasyChecklist(phase);
    $("voiceSelect").value = $("easyVoiceSelect").value;
    $("speedRange").value = "1.3";
    refreshSpeedInfo();
    refreshButtons();
    const prevNarrationId = state.narrationId;
    $("generateTtsBtn").click();
    await waitForEasy(
      () => state.narrationId !== prevNarrationId &&
        Boolean(state.narrationBlob) && !$("generateTtsBtn").disabled,
      () => (!$("generateTtsBtn").disabled && easyStatusIsError()
        ? easyStatusText()
        : null),
      5 * 60 * 1000,
      "အသံထုတ်တာ အရမ်းကြာနေလို့ ရပ်လိုက်ပါတယ်ရှင်။ Generate ကို ထပ်နှိပ်ပြီး ပြန်စမ်းနိုင်ပါတယ်။",
    );

    // 3) Fit lines to scenes: timed narration is already anchored; an
    // untimed script may still be auto-aligning in the background, so
    // give that a bounded chance to finish before exporting.
    phase = 2;
    setEasyChecklist(phase);
    if (state.alignBusy) {
      await waitForEasy(
        () => !state.alignBusy,
        null,
        2 * 60 * 1000,
        "ဇာတ်ဝင်ခန်းနဲ့ ညှိတာ ကြာနေပါတယ်ရှင်။",
      ).catch(() => { /* export with current timing instead of failing */ });
    }
    refreshTimingInfo();

    // 4) Export from step 4: full-segment trim, video speed sync on,
    // burned subtitles on. The freeze-frame confirm (if narration is
    // longer than the video) is the existing dialog, left as-is.
    phase = 3;
    setEasyChecklist(phase);
    goToStep(4);
    if (state.step !== 4) {
      throw new Error("နောက်ဆုံး video ထုတ်တဲ့ အဆင့်ကို သွားလို့မရပါဘူးရှင်။ စာသား ရှိမရှိ စစ်ပေးပါ။");
    }
    $("trimStart").value = "0";
    $("trimEnd").value = String(segmentLength());
    $("videoSpeedSync").checked = true; // previous style: video follows voice
    applyEasyOptions();
    $("burnSubtitles").checked = true;
    refreshTrimLabels();
    updateSubtitlePreview();
    const prevResult = state.resultBlob;
    const exportClickedAt = Date.now();
    $("exportBtn").click();
    await waitForEasy(
      () => Boolean(state.resultBlob) && state.resultBlob !== prevResult &&
        !state.exporting,
      () => {
        if (state.exporting || Date.now() - exportClickedAt < 800) return null;
        const text = easyStatusText();
        if (easyStatusIsError()) return text;
        if (/မထုတ်သေးပါဘူး|ရပ်လိုက်ပါပြီ|ရပ်သွားလို့/.test(text)) {
          return text || "နောက်ဆုံး video ထုတ်တာ ရပ်သွားပါတယ်ရှင်။";
        }
        return null;
      },
      (segmentLength() / 1.3 + 240) * 1000,
      "နောက်ဆုံး video ထုတ်တာ အရမ်းကြာနေလို့ ရပ်လိုက်ပါတယ်ရှင်။ screen ဖွင့်ထားပြီး Generate ကို ထပ်နှိပ်ပေးပါ။",
    );

    setEasyChecklist(EASY_STEP_COUNT);
    showStatus("ပြီးပါပြီရှင်။ နောက်ဆုံး video ကို ဒေါင်းလုဒ် လုပ်နိုင်ပါပြီ။", "ok");
    $("easyPanel").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (err) {
    setEasyChecklist(phase, phase);
    showEasyError(
      err?.message && /[က-႟]/.test(err.message)
        ? err.message
        : "အဆင်မပြေ ဖြစ်သွားပါတယ်ရှင်။ Generate ကို ထပ်နှိပ်ပြီး ပြန်စမ်းနိုင်ပါတယ်။",
    );
    $("easyPanel").scrollIntoView({ behavior: "smooth", block: "start" });
  } finally {
    state.easyBusy = false;
    refreshButtons();
  }
});


// ---------- thumbnail (manual frame + AI) ----------
function drawThumbnailTitle(ctx, W, H, style, title) {
  if (!title) return;
  const fontSize = clamp(Math.round(Math.min(W, H) * 0.085 * style.sizeScale), 28, 110);
  ctx.font = `800 ${fontSize}px "${style.family}", "Myanmar Text", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const lines = wrapSubtitleLines(ctx, title, W * 0.9).slice(0, 3);
  const lineHeight = fontSize * 1.4;
  const pos = clampSubtitlePos(style);
  const textX = clamp(pos.x * W, W * 0.1, W * 0.9);
  let startY;
  if (style.position === "top") startY = H * 0.06 + lineHeight / 2;
  else if (style.position === "middle") startY = H / 2 - (lines.length - 1) * lineHeight / 2;
  else if (style.position === "custom") {
    startY = clamp(
      pos.y * H - ((lines.length - 1) * lineHeight) / 2,
      lineHeight / 2,
      H - lineHeight / 2,
    );
  } else startY = H - H * 0.06 - (lines.length - 0.5) * lineHeight;
  lines.forEach((line, i) => {
    const y = startY + i * lineHeight;
    if (style.outline) {
      ctx.lineWidth = Math.max(4, fontSize * 0.16);
      ctx.strokeStyle = "rgba(0,0,0,0.92)";
      ctx.lineJoin = "round";
      ctx.strokeText(line, textX, y);
    }
    ctx.fillStyle = style.color;
    ctx.fillText(line, textX, y);
  });
}

let thumbnailComposeToken = 0;
/**
 * Compose the thumbnail JPG. source "frame" = current video frame with
 * flip/filter; source "ai" = Gemini-drawn background (no text in it).
 * The Burmese title is always drawn here on the phone, so spelling is exact.
 */
async function composeThumbnail(source, { announce = true } = {}) {
  const [W, H] = $("thumbnailSizeSelect").value.split("x").map(Number);
  const style = subtitleStyle();
  await ensureFontLoaded(style.family);
  const token = ++thumbnailComposeToken;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");

  let srcEl, srcW, srcH;
  if (source === "ai") {
    if (!state.aiThumbnailImage) return false;
    srcEl = state.aiThumbnailImage;
    srcW = srcEl.naturalWidth;
    srcH = srcEl.naturalHeight;
  } else {
    const video = $("editVideo");
    if (!video.videoWidth) return false;
    srcEl = video;
    srcW = video.videoWidth;
    srcH = video.videoHeight;
  }
  // Crop-fill the source into the target size.
  const srcRatio = srcW / srcH;
  const dstRatio = W / H;
  let sw = srcW, sh = srcH, sx = 0, sy = 0;
  if (srcRatio > dstRatio) {
    sw = Math.round(srcH * dstRatio);
    sx = Math.round((srcW - sw) / 2);
  } else {
    sh = Math.round(srcW / dstRatio);
    sy = Math.round((srcH - sh) / 2);
  }
  ctx.save();
  if (source === "frame") {
    ctx.filter = currentFilterCss();
    if (state.flip) {
      ctx.translate(W, 0);
      ctx.scale(-1, 1);
    }
  }
  ctx.drawImage(srcEl, sx, sy, sw, sh, 0, 0, W, H);
  ctx.restore();
  ctx.filter = "none";

  if ($("thumbnailGradient").checked) {
    const grad = ctx.createLinearGradient(0, H * 0.45, 0, H);
    grad.addColorStop(0, "rgba(0,0,0,0)");
    grad.addColorStop(1, "rgba(0,0,0,0.78)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);
  }

  drawThumbnailTitle(ctx, W, H, style, $("thumbnailTitle").value.trim());

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.9));
  if (!blob || token !== thumbnailComposeToken) return false;
  if (state.thumbnailUrl) URL.revokeObjectURL(state.thumbnailUrl);
  state.thumbnailBlob = blob;
  state.thumbnailUrl = URL.createObjectURL(blob);
  state.thumbnailSource = source;
  $("thumbnailPreview").src = state.thumbnailUrl;
  $("thumbnailInfo").textContent =
    `Thumbnail ${W}×${H} · ${formatBytes(blob.size)} · ${partLabel()}` +
    (source === "ai"
      ? " · AI ပုံ (ခေါင်းစဉ်ကို app က ထည့်ထားပါတယ်)"
      : state.flip ? " · flip လုပ်ထားပါတယ်" : "");
  $("thumbnailWrap").hidden = false;
  if (announce) showStatus("Thumbnail ထုတ်ပြီးပါပြီ။ ကြည့်ပြီး ဒေါင်းလုဒ် လုပ်နိုင်ပါပြီ။", "ok");
  return true;
}

$("makeThumbnailBtn").addEventListener("click", async () => {
  if (!state.videoFile) { showStatus("အရင်ဆုံး ဗီဒီယို ရွေးပေးပါ။", "error"); return; }
  if (!$("editVideo").videoWidth) {
    showStatus("ဗီဒီယို မဖတ်ရသေးပါဘူး။ ခဏစောင့်ပြီး ထပ်နှိပ်ကြည့်ပါ။", "error");
    return;
  }
  const ok = await composeThumbnail("frame");
  if (!ok) showStatus("Thumbnail ထုတ်လို့မရခဲ့ပါဘူး။ ထပ်စမ်းကြည့်ပါ။", "error");
});

// Re-composite the AI thumbnail live when title/font/style changes.
let aiRecomposeTimer = null;
function scheduleAiRecompose() {
  if (state.thumbnailSource !== "ai" || !state.aiThumbnailImage) return;
  clearTimeout(aiRecomposeTimer);
  aiRecomposeTimer = setTimeout(() => composeThumbnail("ai", { announce: false }), 250);
}
$("thumbnailTitle").addEventListener("input", scheduleAiRecompose);
// Size change re-composites whichever thumbnail exists (AI or manual frame),
// so switching to e.g. 3:4 Poster updates preview + download immediately.
$("thumbnailSizeSelect").addEventListener("change", () => {
  if (state.thumbnailSource === "ai" && state.aiThumbnailImage) scheduleAiRecompose();
  else if (state.thumbnailSource === "frame" && state.thumbnailBlob) {
    clearTimeout(aiRecomposeTimer);
    aiRecomposeTimer = setTimeout(() => composeThumbnail("frame", { announce: false }), 250);
  }
});
$("thumbnailGradient").addEventListener("change", scheduleAiRecompose);
$("fontFamilySelect").addEventListener("change", scheduleAiRecompose);
$("fontSizeRange").addEventListener("input", scheduleAiRecompose);
$("fontColorSelect").addEventListener("change", scheduleAiRecompose);
$("subtitleOutline").addEventListener("change", scheduleAiRecompose);
$("subtitlePositionSelect").addEventListener("change", scheduleAiRecompose);

function renderAiTitleChips(titles) {
  const wrap = $("aiTitleChips");
  wrap.innerHTML = "";
  titles.forEach((title, i) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "title-chip" + (i === 0 ? " selected" : "");
    chip.textContent = title;
    chip.setAttribute("aria-pressed", i === 0 ? "true" : "false");
    chip.addEventListener("click", () => {
      wrap.querySelectorAll(".title-chip").forEach((c) => {
        c.classList.remove("selected");
        c.setAttribute("aria-pressed", "false");
      });
      chip.classList.add("selected");
      chip.setAttribute("aria-pressed", "true");
      $("thumbnailTitle").value = title;
      scheduleAiRecompose();
    });
    wrap.appendChild(chip);
  });
  $("aiTitleWrap").hidden = !titles.length;
}

/** Current frame as raw JPEG base64 (no flip/filter — AI redraws it). */
async function captureFrameForAi() {
  const video = $("editVideo");
  if (!video.videoWidth) return null;
  for (const [maxW, quality] of [[768, 0.8], [640, 0.7], [480, 0.6]]) {
    const scale = Math.min(1, maxW / video.videoWidth);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(2, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(2, Math.round(video.videoHeight * scale));
    canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    if (!blob) continue;
    const data = bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
    if (data.length <= 1_600_000) return { mimeType: "image/jpeg", data };
  }
  return null;
}

function base64ToBlob(data, mimeType) {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mimeType || "image/png" });
}

async function generateAiThumbnail() {
  if (state.aiThumbnailBusy) return;
  if (!state.videoFile) { showStatus("အရင်ဆုံး ဗီဒီယို ရွေးပေးပါ။", "error"); return; }
  if (!$("aiThumbnailConsent").checked) {
    showStatus("AI ဆီ မပို့ခင် ခွင့်ပြုချက်ကို အရင် အမှန်ခြစ်ပေးပါ။", "error");
    return;
  }
  const script = ($("scriptText").value.trim() || $("ownScript").value.trim()).slice(0, 4000);
  if (!script) {
    showStatus("ခေါင်းစဉ် ထုတ်ဖို့ စာသား အရင် ရှိရပါမယ်။ အဆင့် ၂ မှာ စာသား ထုတ်ပေးပါ။", "error");
    return;
  }
  state.aiThumbnailBusy = true;
  const btn = $("aiThumbnailBtn");
  const originalText = btn.textContent;
  btn.textContent = "🤖 AI က ခေါင်းစဉ်နဲ့ ပုံ ထုတ်နေပါတယ်… ခဏစောင့်ပါ";
  refreshButtons();
  showStatus("AI က ခေါင်းစဉ် ၅ ခုနဲ့ နောက်ခံပုံ ထုတ်နေပါတယ်။ တစ်မိနစ်လောက် ကြာနိုင်ပါတယ် — screen ဖွင့်ထားပေးပါ။", "info", true);
  try {
    const frame = await captureFrameForAi();
    const aspect = {
      "1280x720": "16:9",
      "1080x1920": "9:16",
      "1080x1440": "3:4",
    }[$("thumbnailSizeSelect").value] || "16:9";
    const res = await fetchWithRetry("/api/thumbnail", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        consent: true,
        script,
        frame,
        aspect,
        style: $("aiThumbnailStyle").value,
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error || "AI Thumbnail ထုတ်လို့မရခဲ့ပါဘူး။ ထပ်စမ်းကြည့်ပါ။");
    }
    const titles = Array.isArray(data.titles) ? data.titles.filter(Boolean) : [];
    if (titles.length) {
      renderAiTitleChips(titles);
      $("thumbnailTitle").value = titles[0];
    }
    $("aiThumbnailRegenBtn").hidden = false;
    if (data.image?.data) {
      const blob = base64ToBlob(data.image.data, data.image.mimeType);
      const url = URL.createObjectURL(blob);
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error("ai-image-load"));
        img.src = url;
      });
      if (state.aiThumbnailUrl) URL.revokeObjectURL(state.aiThumbnailUrl);
      state.aiThumbnailImage = img;
      state.aiThumbnailUrl = url;
      const ok = await composeThumbnail("ai", { announce: false });
      if (ok) {
        const providerNote = data.imageProvider === "pollinations"
          ? "AI ပုံ ရပါပြီ (အခမဲ့ ပုံထုတ်ဝန်ဆောင်မှု)။ "
          : "AI ပုံ ရပါပြီ။ ";
        showStatus(
          providerNote +
          (data.titlesNote ? data.titlesNote + " " : "") +
          "ခေါင်းစဉ် chip တွေ နှိပ်ပြီး ပြောင်းနိုင်ပါတယ်၊ " +
          "ခေါင်းစဉ်ကို ကိုယ်တိုင်လည်း ပြင်နိုင်ပါတယ်။ Font/အရွယ် ပြောင်းရင် ပုံက အလိုအလျောက် ပြန်ညှိပေးပါမယ်။",
          "ok",
        );
        $("thumbnailWrap").scrollIntoView({ behavior: "smooth", block: "nearest" });
      } else {
        showStatus("AI ပုံ ရပေမယ့် Thumbnail ပေါင်းစပ်လို့မရခဲ့ပါဘူး။ ထပ်စမ်းကြည့်ပါ။", "error");
      }
    } else {
      // Titles arrived but the image did not (quota etc.) — stay honest and
      // point at the manual frame thumbnail, which still works.
      showStatus(
        (data.imageError || "AI ပုံ ထုတ်လို့မရခဲ့ပါဘူး။") +
        " ခေါင်းစဉ်တစ်ခု ရွေးပြီး “လက်ရှိပုံကို သုံးပြီး Thumbnail ထုတ်မယ်” ကို နှိပ်နိုင်ပါတယ်။",
        "error",
      );
      $("aiTitleWrap").scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  } catch (err) {
    showStatus(
      err?.message && /[က-႟]/.test(err.message)
        ? err.message
        : "AI Thumbnail ထုတ်လို့မရခဲ့ပါဘူး။ အင်တာနက် စစ်ပြီး ထပ်စမ်းကြည့်ပါ။",
      "error",
    );
  } finally {
    state.aiThumbnailBusy = false;
    btn.textContent = originalText;
    refreshButtons();
  }
}
$("aiThumbnailBtn").addEventListener("click", generateAiThumbnail);
$("aiThumbnailRegenBtn").addEventListener("click", generateAiThumbnail);

$("downloadThumbnailBtn").addEventListener("click", () => {
  if (!state.thumbnailBlob) {
    showStatus("ဒေါင်းလုဒ်လုပ်ဖို့ Thumbnail မရှိသေးပါဘူး။ အရင် ထုတ်ပေးပါ။", "error");
    return;
  }
  downloadBlob(state.thumbnailBlob, `thumbnail-part-${state.segmentIndex + 1}.jpg`);
});

// ---------- restart ----------
$("restartBtn").addEventListener("click", () => {
  if (!confirm("အသစ်စမလား။ လက်ရှိ ဗီဒီယို၊ စာသားနဲ့ အသံတွေ ပျောက်သွားပါမယ်။")) return;
  if (state.videoUrl) URL.revokeObjectURL(state.videoUrl);
  if (state.narrationUrl) URL.revokeObjectURL(state.narrationUrl);
  if (state.resultUrl) URL.revokeObjectURL(state.resultUrl);
  if (state.thumbnailUrl) URL.revokeObjectURL(state.thumbnailUrl);
  if (state.aiThumbnailUrl) URL.revokeObjectURL(state.aiThumbnailUrl);
  Object.assign(state, {
    videoFile: null, videoUrl: null, videoDuration: 0,
    segmentIndex: 0, segmentStart: 0, segmentEnd: 0,
    narrationBlob: null, narrationUrl: null, narrationDuration: 0,
    narrationBakedSpeed: 1, narrationSpeedApplied: false, flip: false,
    narrationChunks: null, narrationScript: null,
    alignedCues: null, alignedScript: null, alignBusy: false,
    thumbnailBlob: null, thumbnailUrl: null, thumbnailSource: null,
    aiThumbnailImage: null, aiThumbnailUrl: null,
    blurRect: null, resultBlob: null, resultUrl: null,
  });
  $("videoPreview").removeAttribute("src");
  $("videoPreviewWrap").hidden = true;
  $("ownScript").value = "";
  $("scriptText").value = "";
  $("scriptConsent").checked = false;
  $("ttsConsent").checked = false;
  $("aiThumbnailConsent").checked = false;
  $("easyConsent").checked = false;
  setEasyChecklist(-1);
  $("easyError").hidden = true;
  invalidateAlignment();
  state.narrationId += 1;
  state.alignAttemptKey = null;
  $("subtitleOffsetRange").value = "0";
  $("narrationWrap").hidden = true;
  $("resultWrap").hidden = true;
  $("thumbnailWrap").hidden = true;
  $("aiTitleWrap").hidden = true;
  $("aiTitleChips").innerHTML = "";
  $("aiThumbnailRegenBtn").hidden = true;
  $("flipToggle").checked = false;
  applyFlipPreview();
  ["easyBlurSubs", "easyLogo", "easyFlip"].forEach((id) => { if ($(id)) $(id).checked = false; });
  if ($("easySubPreset")) $("easySubPreset").value = "plain";
  state.logo = false;
  state.sceneCuts = [];
  $("speedRange").value = "1.3";
  $("trimStart").value = "0";
  goToStep(1);
  showStatus("အသစ် စလိုက်ပါပြီ။ ဗီဒီယို အသစ် ရွေးနိုင်ပါပြီ။", "ok");
});

refreshButtons();
goToStep(1);
