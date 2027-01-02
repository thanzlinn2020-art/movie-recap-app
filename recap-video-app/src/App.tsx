import { useCallback, useEffect, useRef, useState } from "react";

type Line = {
  time: number; text: string; end?: number; speaker?: string;
  originalText?: string; emotion?: string; narration?: boolean; unclear?: boolean;
  locked?: boolean; words?: { word: string; start: number; end: number }[];
  energyDb?: number; emotionTag?: string;
};
type Segment = {
  id: number; start_ms: number; end_ms: number; duration_ms: number;
  speaker_id: string; emotion_tag: string; source_text: string; burmese_text: string;
  words: { word: string; start: number; end: number }[]; energy_db: number | null;
  locked: boolean; drift_ms: number;
  budget: { slot_ms: number; max_chars: number; max_syllables: number; chars: number;
    syllables: number; estimated_ms: number; overflow_risk: boolean; tight: boolean };
  tts: { duration_ms: number; fit: string; pace_factor: number; overflow_ms: number } | null;
};
type Studio = {
  stages: Record<string, string>; diarization: string; ambience: string;
  vad: { silences: { start: number; end: number }[]; speech: { start: number; end: number }[] } | null;
  waveform: { buckets: number; duration: number; peaks: number[] } | null;
} | null;
type Analysis = {
  source: string; language: string; speakers?: string[];
  utterances: { start: number; end: number; speaker: string; emotion: string; originalText: string; unclear?: boolean }[];
} | null;
type Settings = {
  aspect: string; flip: boolean; filter: string; blurBand: string;
  blurSize: number; originalVolume: number; musicVolume: number;
  syncLock?: boolean; duckAmbience?: boolean; burnSubs?: boolean;
};
type Part = {
  n: number; start: number; duration: number; status: string;
  hook: string; titles: string[]; captions: string[]; rightsNote: string; lines: Line[]; analysis?: Analysis;
  voice: { name: string; speed: number; files: { duration: number }[] } | null;
  musicFile: string | null; output: { duration: number } | null; settings: Settings;
  segments?: Segment[]; studio?: Studio;
};
type Project = {
  id: string; name: string; source: { duration: number; width: number; height: number; hasAudio: boolean };
  segment: { start: number; duration: number }; rights: string; mode: string;
  hook: string; titles: string[]; captions: string[]; rightsNote: string; lines: Line[]; analysis?: Analysis;
  voice: { name: string; speed: number; files: { duration: number }[] } | null;
  musicFile: string | null; output: { duration: number } | null; settings: Settings;
  parts: Part[]; activePart: number; partLength: number;
  segments?: Segment[]; studio?: Studio;
};
type ProjectSummary = { id: string; name: string; updatedAt: string; hasOutput: boolean; partCount?: number; partsDone?: number };

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error || "အမှားတစ်ခု ဖြစ်သွားပါတယ်။");
  return data as T;
}
const jsonInit = (method: string, body: unknown): RequestInit => ({
  method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const stamp = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const stampMs = (msVal: number) => {
  const s = msVal / 1000;
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}.${String(Math.floor(msVal % 1000)).padStart(3, "0")}`;
};
const SPEAKER_COLORS = ["#f2c94c", "#56ccf2", "#bb6bd9", "#6fcf97", "#f2994a", "#eb5757"];
const speakerColor = (id: string) =>
  SPEAKER_COLORS[Math.abs([...(id || "N")].reduce((a, c) => a + c.charCodeAt(0), 0)) % SPEAKER_COLORS.length];

const STEPS = ["၁။ Video", "၂။ Script", "၃။ အသံ", "၄။ ထုတ်မယ်"];
const PART_LENGTHS = [60, 70, 90, 120];
const STATUS_LABEL: Record<string, string> = {
  none: "မလုပ်ရသေး", script: "Script ရပြီး", voice: "အသံရပြီး", done: "Video ပြီးပြီး",
};
const myNum = (n: number) => String(n).replace(/\d/g, (d) => "၀၁၂၃၄၅၆၇၈၉"[Number(d)]);


function StudioPanel(props: {
  project: Project; busy: string;
  onAnalyze: () => void; onToggleLock: (i: number) => void;
  onShorten: (i: number) => void; onRegenVoice: (i: number) => void;
  onEditLine: (i: number, text: string) => void; onSaveLines: () => void;
}) {
  const { project } = props;
  const part = project.parts?.find((x) => x.n === project.activePart) || project.parts?.[0];
  const segments = part?.segments || project.segments || [];
  const studio = part?.studio || project.studio || null;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [relTime, setRelTime] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);
  const duration = part?.duration || project.segment.duration;
  const partStart = part?.start || 0;
  const current = segments.find((sg) => relTime * 1000 >= sg.start_ms && relTime * 1000 < sg.end_ms) || null;
  const blockers = segments.filter((sg) => sg.tts?.fit === "overflow");

  const seek = (relSeconds: number) => {
    const v = videoRef.current;
    if (v) { v.currentTime = partStart + relSeconds; }
    setRelTime(relSeconds);
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const W = canvas.width; const H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    // Locked regions colored by speaker
    for (const sg of segments) {
      ctx.fillStyle = speakerColor(sg.speaker_id) + "33";
      ctx.fillRect((sg.start_ms / 1000 / duration) * W, 0, Math.max(2, (sg.duration_ms / 1000 / duration) * W), H);
    }
    const peaks = studio?.waveform?.peaks || [];
    ctx.fillStyle = "#f5eeda";
    if (peaks.length) {
      const bw = W / peaks.length;
      peaks.forEach((peak, i) => {
        const h = Math.max(1, peak * (H - 6));
        ctx.fillRect(i * bw, (H - h) / 2, Math.max(1, bw - 0.5), h);
      });
    }
    // Playhead
    ctx.fillStyle = "#f2c94c";
    ctx.fillRect((relTime / duration) * W - 1, 0, 2, H);
  }, [studio, segments, relTime, duration]);

  const stageLabel: Record<string, string> = {
    extract: "အသံခွဲထုတ် (extract)", vad: "VAD (စကားပြော/တိတ်ဆိတ်မှု)",
    asrWords: "ASR word timestamps", diarization: "Speaker diarization",
    energy: "Energy / emotion", ambienceBed: "Ambience bed (ducked)",
  };
  const stageIcon = (v?: string) => v === "done" ? "✅" : v === "failed" ? "❌"
    : v === "ducked-bed" ? "🎚️" : v === "segment-only" ? "🟡" : v === "unknown" ? "❔" : "⏳";

  return (
    <div className="rounded-2xl bg-black/30 p-3 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <p className="font-bold text-goldlight">🎛️ Time-Locked Studio (drift 0ms ရည်မှန်း)</p>
        <button disabled={Boolean(props.busy)} onClick={props.onAnalyze}
          className="shrink-0 rounded-full border border-gold px-3 py-1.5 text-sm font-bold text-goldlight disabled:opacity-50">
          ↻ Re-align to original audio
        </button>
      </div>

      <div className="grid grid-cols-2 gap-1 text-xs sm:grid-cols-3">
        {Object.entries(stageLabel).map(([key, label]) => (
          <p key={key}>{stageIcon(studio?.stages?.[key])} {label}
            {key === "diarization" && studio?.diarization ? ` (${studio.diarization})` : ""}</p>
        ))}
      </div>
      <p className="text-xs text-cream/60">
        မှတ်ချက်: stem separation အစစ် မဟုတ်ပါ — မူရင်းအသံကို dub အောက်မှာ duck လုပ်ထားတဲ့ ambience bed ဖြစ်ပါတယ်။
        Diarization က Gemini speaker label ဖြစ်ပြီး သီးသန့် model မဟုတ်ပါ။
      </p>

      <div className="relative">
        <video ref={videoRef} controls playsInline preload="metadata"
          src={`/api/projects/${project.id}/files/source`}
          className="w-full rounded-2xl bg-black"
          onLoadedMetadata={() => seek(0)}
          onTimeUpdate={(e) => {
            const rel = e.currentTarget.currentTime - partStart;
            if (rel >= duration) { e.currentTarget.pause(); setRelTime(duration); }
            else setRelTime(Math.max(0, rel));
          }} />
        {current && (
          <div className="pointer-events-none absolute inset-x-2 bottom-10 rounded-lg bg-black/70 px-2 py-1 text-center font-bold">
            {current.burmese_text.replace(/^\(N\)\s*/, "")}
          </div>
        )}
      </div>
      <div className="relative h-3 rounded-full bg-cream/15"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          seek(((e.clientX - r.left) / r.width) * duration);
        }}>
        {segments.map((sg) => (
          <button key={sg.id} title={`#${sg.id + 1} ${stampMs(sg.start_ms)}`}
            onClick={(e) => { e.stopPropagation(); setSelected(sg.id); seek(sg.start_ms / 1000); }}
            className="absolute top-0 h-3 w-2 -translate-x-1/2 rounded"
            style={{ left: `${(sg.start_ms / 1000 / duration) * 100}%`, background: speakerColor(sg.speaker_id) }} />
        ))}
        <div className="absolute top-0 h-3 w-0.5 bg-gold" style={{ left: `${(relTime / duration) * 100}%` }} />
      </div>
      <canvas ref={canvasRef} width={720} height={72} className="w-full rounded-xl bg-black/50"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          seek(((e.clientX - r.left) / r.width) * duration);
        }} />
      <p className="text-xs text-cream/60">
        {stampMs(relTime * 1000)} / {stampMs(duration * 1000)}
        {current ? ` · Segment #${current.id + 1} · ပြောသူ ${current.speaker_id || "?"} · drift ${current.drift_ms}ms` : ""}
      </p>

      {blockers.length > 0 && (
        <div className="rounded-xl border border-red-300/40 bg-red-900/40 p-2 text-sm">
          ⛔ Sync-lock: export ပိတ်ထားပါတယ် —
          {blockers.map((b) => (
            <p key={b.id}>Segment #{b.id + 1} ({stampMs(b.start_ms)}–{stampMs(b.end_ms)}): အသံ {b.tts!.duration_ms}ms, {b.tts!.overflow_ms}ms ကျော်နေပါတယ်</p>
          ))}
          <p>စာကြောင်း တိုပါ (✂️ Shorten)၊ အသံ ပြန်ထုတ်ပါ၊ ဒါမှမဟုတ် unlock လုပ်ပါ။</p>
        </div>
      )}

      {segments.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-xs">
            <thead>
              <tr className="text-goldlight">
                <th className="p-1">#</th><th className="p-1">Start</th><th className="p-1">End</th>
                <th className="p-1">Dur</th><th className="p-1">Drift</th><th className="p-1">Lock</th>
                <th className="p-1">ပြောသူ/ခံစားချက်</th><th className="p-1">မူရင်း → မြန်မာ (budget)</th><th className="p-1">လုပ်ဆောင်ချက်</th>
              </tr>
            </thead>
            <tbody>
              {segments.map((sg) => (
                <tr key={sg.id}
                  className={`border-t border-cream/10 align-top ${selected === sg.id || current?.id === sg.id ? "bg-gold/10" : ""}`}
                  onClick={() => { setSelected(sg.id); seek(sg.start_ms / 1000); }}>
                  <td className="p-1 font-bold" style={{ color: speakerColor(sg.speaker_id) }}>{sg.id + 1}</td>
                  <td className="p-1 whitespace-nowrap">{stampMs(sg.start_ms)}</td>
                  <td className="p-1 whitespace-nowrap">{stampMs(sg.end_ms)}</td>
                  <td className="p-1">{sg.duration_ms}ms</td>
                  <td className="p-1">
                    <span className={`rounded-full px-2 py-0.5 font-bold ${sg.tts?.fit === "overflow" ? "bg-red-600 text-white" : "bg-green-700 text-white"}`}>
                      {sg.tts?.fit === "overflow" ? `+${sg.tts.overflow_ms}ms` : `${sg.drift_ms}ms`}
                    </span>
                  </td>
                  <td className="p-1">
                    <button disabled={Boolean(props.busy)} title={sg.locked ? "Locked — unlock ရင် နောက် segment မတိုင်ခင် silence ထဲ စီးနိုင်ပါတယ်" : "Unlocked"}
                      onClick={(e) => { e.stopPropagation(); props.onToggleLock(sg.id); }}
                      className="text-base">{sg.locked ? "🔒" : "🔓"}</button>
                  </td>
                  <td className="p-1">{sg.speaker_id || "?"}{sg.emotion_tag ? ` · ${sg.emotion_tag}` : ""}
                    {sg.energy_db !== null ? <span className="block text-cream/50">{sg.energy_db.toFixed(1)}dB</span> : null}
                    {sg.words.length ? <span className="block text-cream/50">word {sg.words.length} လုံး</span> : null}
                  </td>
                  <td className="p-1 min-w-[220px]">
                    {sg.source_text && <p className="text-cream/55" dir="auto">{sg.source_text}</p>}
                    <textarea rows={2} value={project.lines[sg.id]?.text || sg.burmese_text}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => props.onEditLine(sg.id, e.target.value)}
                      onBlur={props.onSaveLines} className="mt-1 !text-sm" />
                    <div className="mt-1 h-1.5 overflow-hidden rounded bg-cream/15">
                      <div className={`h-full ${sg.budget.overflow_risk ? "bg-red-500" : sg.budget.tight ? "bg-yellow-400" : "bg-green-500"}`}
                        style={{ width: `${Math.min(100, (sg.budget.estimated_ms / Math.max(1, sg.budget.slot_ms)) * 100)}%` }} />
                    </div>
                    <p className={sg.budget.overflow_risk ? "text-red-300" : "text-cream/55"}>
                      {sg.budget.chars}/{sg.budget.max_chars} chars · {sg.budget.syllables}/{sg.budget.max_syllables} syll · ခန့်မှန်း {sg.budget.estimated_ms}ms / slot {sg.budget.slot_ms}ms
                      {sg.budget.overflow_risk ? " ⚠️ ကျော်နိုင်ပါတယ်" : ""}
                      {sg.tts ? ` · TTS ${sg.tts.duration_ms}ms (${sg.tts.fit}${sg.tts.pace_factor > 1 ? ` ×${sg.tts.pace_factor}` : ""})` : ""}
                    </p>
                  </td>
                  <td className="p-1 whitespace-nowrap">
                    <button disabled={Boolean(props.busy)} title="အသံ ပြန်ထုတ်"
                      onClick={(e) => { e.stopPropagation(); props.onRegenVoice(sg.id); }}
                      className="mr-1 rounded-lg border border-gold px-2 py-1 font-bold text-goldlight disabled:opacity-50">🎙️</button>
                    <button disabled={Boolean(props.busy)} title="Slot ဝင်အောင် စာကြောင်း တို"
                      onClick={(e) => { e.stopPropagation(); props.onShorten(sg.id); }}
                      className="rounded-lg border border-gold px-2 py-1 font-bold text-goldlight disabled:opacity-50">✂️ Shorten</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [step, setStep] = useState(0);
  const [project, setProject] = useState<Project | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // Step 1 form
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoUrl, setVideoUrl] = useState("");
  const [start, setStart] = useState(0);
  const [duration, setDuration] = useState(70);
  const [rights, setRights] = useState("unknown");
  const [mode, setMode] = useState("recap");
  const [consent, setConsent] = useState(false);
  const [partLength, setPartLength] = useState(70);
  const [split, setSplit] = useState(true);
  const [sourceDuration, setSourceDuration] = useState(0);

  // Step 2
  const [manual, setManual] = useState("");
  // Step 3
  const [voiceName, setVoiceName] = useState("Thiha");
  const [speed, setSpeed] = useState(1);
  // Step 4
  const [render, setRender] = useState<{ status: string; progress: number; error?: string } | null>(null);
  const pollRef = useRef<number | null>(null);

  const loadProjects = useCallback(async () => {
    try {
      const d = await api<{ projects: ProjectSummary[] }>("/api/projects");
      setProjects(d.projects);
    } catch { /* list is optional */ }
  }, []);
  useEffect(() => { loadProjects(); }, [loadProjects]);

  const activePart = project?.parts?.find((x) => x.n === project.activePart) || project?.parts?.[0] || null;
  const partCount = project?.parts?.length || 1;

  const applyProject = (proj: Project) => {
    setProject(proj);
    const part = proj.parts?.find((x) => x.n === proj.activePart) || proj.parts?.[0];
    if (part) { setStart(part.start); setDuration(part.duration); }
    if (proj.partLength) setPartLength(proj.partLength);
  };

  const selectPart = (n: number, goStep?: number) => run(`အပိုင်း ${myNum(n)} ဖွင့်နေပါတယ်…`, async () => {
    if (!project) return;
    const d = await api<{ project: Project }>(
      `/api/projects/${project.id}/parts/${n}/select`, jsonInit("POST", {}));
    applyProject(d.project);
    setRender(null);
    setNotice(`အပိုင်း ${myNum(n)} / ${myNum(d.project.parts.length)} — ${stamp(d.project.segment.start)}–${stamp(d.project.segment.start + d.project.segment.duration)}`);
    if (goStep !== undefined) setStep(goStep);
  });

  const resplit = (len: number) => run("အပိုင်းတွေ ပြန်ခွဲနေပါတယ်…", async () => {
    setPartLength(len);
    if (!project) return;
    const d = await api<{ project: Project }>(
      `/api/projects/${project.id}/parts`, jsonInit("POST", { partLength: len }));
    applyProject(d.project);
    setNotice(`အပိုင်း ${myNum(d.project.parts.length)} ပိုင်း ခွဲပြီးပါပြီ။`);
  });

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label); setError(""); setNotice("");
    try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const createProject = () => run("Video တင်နေပါတယ်…", async () => {
    if (!videoFile) throw new Error("Video file အရင် ရွေးပေးပါ။");
    if (videoFile.size > 300 * 1024 * 1024) throw new Error("File ကြီးလွန်းပါတယ်။ 300MB အောက် video ရွေးပေးပါ။");
    const form = new FormData();
    form.append("video", videoFile);
    form.append("start", String(start));
    form.append("duration", String(duration));
    form.append("rights", rights);
    form.append("mode", mode);
    form.append("split", String(split));
    form.append("partLength", String(partLength));
    const d = await api<{ project: Project }>("/api/projects", { method: "POST", body: form });
    applyProject(d.project);
    setNotice(d.project.parts.length > 1
      ? `Video ရပါပြီ — မူရင်း ${stamp(d.project.source.duration)} ကို အပိုင်း ${myNum(d.project.parts.length)} ပိုင်း ခွဲထားပါတယ်။ အပိုင်း ၁ ကနေ စလုပ်ပါ။`
      : `Video ရပါပြီ — မူရင်း ${stamp(d.project.source.duration)}၊ သုံးမယ့်အပိုင်း ${d.project.segment.duration} စက္ကန့်။`);
    setStep(1);
    loadProjects();
  });

  const openProject = (id: string) => run("Project ဖွင့်နေပါတယ်…", async () => {
    const d = await api<{ project: Project }>(`/api/projects/${id}`);
    applyProject(d.project);
    setRights(d.project.rights); setMode(d.project.mode);
    setStep(d.project.lines.length ? 2 : 1);
  });

  const saveLines = async (lines: Line[]) => {
    if (!project) return;
    const d = await api<{ project: Project }>(`/api/projects/${project.id}`, jsonInit("PATCH", { lines, part: project.activePart }));
    applyProject(d.project);
  };

  const generateScript = () => run(
    mode === "translate"
      ? "မူရင်းအသံကို သေချာ နားထောင် analysis လုပ်နေပါတယ်…"
      : "AI က ဇာတ်လမ်းကြည့်ပြီး script ရေးနေပါတယ်… (၁ မိနစ်ခန့် ကြာနိုင်ပါတယ်)",
    async () => {
    if (!project) return;
    if (!consent) throw new Error("AI ဆီ မပို့ခင် ခွင့်ပြုချက်ကို အရင် အမှန်ခြစ်ပေးပါ။");
    await api(`/api/projects/${project.id}`, jsonInit("PATCH", {
      ...(partCount > 1 ? {} : { segment: { start, duration } }), mode, rights, part: project.activePart,
    }));
    if (mode === "translate") {
      // Pass 1: analyze original audio (exact timing/speaker/original words).
      const a = await api<{ project: Project }>(
        `/api/projects/${project.id}/script/analyze`, jsonInit("POST", { consent: true, part: project.activePart }));
      applyProject(a.project);
      const an = a.project.analysis;
      setBusy(`အသံ analysis ပြီးပါပြီ${an ? ` — ${an.language || "မူရင်းဘာသာ"}၊ စကားပြော ${myNum(an.utterances.length)} ကြောင်း` : ""}။ သဘာဝကျတဲ့ မြန်မာစကားပြောပုံစံနဲ့ ဘာသာပြန်နေပါတယ်…`);
      // Pass 2: natural Burmese translation, exact timing kept.
      const d = await api<{ project: Project }>(
        `/api/projects/${project.id}/script/translate`, jsonInit("POST", { consent: true, part: project.activePart }));
      applyProject(d.project);
      setNotice("ဘာသာပြန် script ရပါပြီ။ မူရင်းစာကြောင်းနဲ့ အချိန်အတိအကျ တွဲပြထားပါတယ် — မြန်မာစာကြောင်းတွေ ပြင်လို့ရပါတယ်။");
      return;
    }
    const d = await api<{ project: Project }>(
      `/api/projects/${project.id}/script/generate`, jsonInit("POST", { consent: true, part: project.activePart }));
    applyProject(d.project);
    setNotice("Script ရပါပြီ။ စာကြောင်းတွေ ပြင်လို့ရပါတယ် — ပြင်ရင် အလိုအလျောက် သိမ်းပါတယ်။");
  });

  const applyManual = () => run("Script သိမ်းနေပါတယ်…", async () => {
    if (!project) return;
    const d = await api<{ project: Project }>(
      `/api/projects/${project.id}/script/manual`, jsonInit("POST", { text: manual, part: project.activePart }));
    applyProject(d.project);
    setNotice(`Script ${d.project.lines.length} ကြောင်း သိမ်းပြီးပါပြီ။`);
  });

  const generateVoice = () => run("အသံထုတ်နေပါတယ်…", async () => {
    if (!project) return;
    const d = await api<{ project: Project }>(
      `/api/projects/${project.id}/voice`, jsonInit("POST", { voice: voiceName, speed, part: project.activePart }));
    applyProject(d.project);
    setNotice("အသံရပါပြီ။ တစ်ကြောင်းချင်း နားထောင်ကြည့်လို့ ရပါတယ်။");
  });

  const studioAnalyze = () => run("VAD / waveform / energy analysis လုပ်ပြီး re-align လုပ်နေပါတယ်…", async () => {
    if (!project) return;
    const d = await api<{ project: Project }>(
      `/api/projects/${project.id}/studio/analyze`, jsonInit("POST", { part: project.activePart }));
    applyProject(d.project);
    setNotice("Re-align ပြီးပါပြီ — segment အချိန်တွေကို မူရင်းအသံ VAD နဲ့ တိုက်ညှိထားပါတယ်။");
  });

  const toggleLock = (i: number) => run("Lock ပြောင်းနေပါတယ်…", async () => {
    if (!project) return;
    const lines = project.lines.map((l, j) => (j === i ? { ...l, locked: l.locked === false ? true : false } : l));
    await saveLines(lines);
  });

  const shortenLineUi = (i: number) => run("စာကြောင်းကို slot ဝင်အောင် တိုနေပါတယ်…", async () => {
    if (!project) return;
    if (!consent) throw new Error("AI ဆီ မပို့ခင် ခွင့်ပြုချက်ကို အရင် အမှန်ခြစ်ပေးပါ။");
    const d = await api<{ project: Project }>(
      `/api/projects/${project.id}/script/shorten`, jsonInit("POST", { consent: true, index: i, part: project.activePart }));
    applyProject(d.project);
    setNotice(`စာကြောင်း ${i + 1} တိုပြီးပါပြီ — 🎙️ နဲ့ အသံ ပြန်ထုတ်ပေးပါ။`);
  });

  const regenVoiceLine = (i: number) => run(`စာကြောင်း ${i + 1} အသံ ပြန်ထုတ်နေပါတယ်…`, async () => {
    if (!project) return;
    const d = await api<{ project: Project }>(
      `/api/projects/${project.id}/voice`, jsonInit("POST", { voice: voiceName, speed, index: i, part: project.activePart }));
    applyProject(d.project);
    setNotice(`စာကြောင်း ${i + 1} အသံ ပြန်ရပါပြီ။`);
  });

  const updateSettings = async (patch: Partial<Settings>) => {
    if (!project) return;
    const settings = { ...project.settings, ...patch };
    setProject({
      ...project, settings,
      parts: project.parts.map((x) => (x.n === project.activePart ? { ...x, settings } : x)),
    });
    await api(`/api/projects/${project.id}`, jsonInit("PATCH", { settings, part: project.activePart })).catch(() => {});
  };

  const uploadMusic = (file: File) => run("Music တင်နေပါတယ်…", async () => {
    if (!project) return;
    const form = new FormData();
    form.append("music", file);
    const d = await api<{ project: Project }>(`/api/projects/${project.id}/music?part=${project.activePart}`, { method: "POST", body: form });
    applyProject(d.project);
    setNotice("Background music ထည့်ပြီးပါပြီ။");
  });

  const startRender = () => run("Render စတင်နေပါတယ်…", async () => {
    if (!project) return;
    const d = await api<{ render: { status: string; progress: number } }>(
      `/api/projects/${project.id}/render`, jsonInit("POST", { settings: project.settings, part: project.activePart }));
    setRender(d.render);
    if (pollRef.current) window.clearInterval(pollRef.current);
    pollRef.current = window.setInterval(async () => {
      try {
        const s = await api<{ render: { status: string; progress: number; error?: string } | null; output: Project["output"] }>(
          `/api/projects/${project.id}/render/status?part=${project.activePart}`);
        setRender(s.render);
        if (s.render?.status === "done" || s.render?.status === "error") {
          if (pollRef.current) window.clearInterval(pollRef.current);
          const fresh = await api<{ project: Project }>(`/api/projects/${project.id}`);
          applyProject(fresh.project);
          if (s.render.status === "error") setError(s.render.error || "Render မအောင်မြင်ပါဘူး။");
          else setNotice("Recap video ပြီးပါပြီ။ အောက်မှာ ကြည့်ပြီး download ဆွဲလို့ ရပါတယ်။");
          loadProjects();
        }
      } catch { /* keep polling */ }
    }, 2000);
  });

  const btn = "w-full rounded-2xl bg-gold text-black font-bold py-3.5 text-lg disabled:opacity-50 active:scale-[0.99]";
  const card = "rounded-3xl bg-emeraldpanel/70 border border-gold/25 p-4 space-y-3 shadow-lg";
  const label = "block text-sm text-goldlight font-semibold mb-1";

  return (
    <div className="mx-auto max-w-xl px-4 pb-28 pt-5">
      <header className="flex items-center gap-3 pb-4">
        <div className="grid h-12 w-12 place-items-center rounded-2xl bg-gold text-2xl text-black">▶</div>
        <div>
          <h1 className="text-xl font-extrabold leading-tight">Lynn Recap Video</h1>
          <p className="text-sm text-cream/70">Movie Recap video အပြီးထုတ် app — စာတန်းထိုးကိုတော့ ကိုယ်တိုင် ထည့်ရပါမယ်</p>
        </div>
      </header>

      {error && <div className="mb-3 rounded-2xl border border-red-300/40 bg-red-900/40 p-3">{error}</div>}
      {notice && <div className="mb-3 rounded-2xl border border-gold/40 bg-gold/10 p-3">{notice}</div>}
      {busy && <div className="mb-3 rounded-2xl border border-cream/20 bg-black/30 p-3">⏳ {busy}</div>}

      {project && step > 0 && (
        <section className={`${card} mb-3`}>
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-bold text-goldlight">
              အပိုင်းများ ({myNum(partCount)} ပိုင်း) — မူရင်း {stamp(project.source.duration)}
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-cream/70">တစ်ပိုင်းကြာချိန်:</span>
            {PART_LENGTHS.map((len) => (
              <button key={len} disabled={Boolean(busy)} onClick={() => resplit(len)}
                className={`rounded-full px-3 py-1.5 font-bold ${partLength === len ? "bg-gold text-black" : "bg-black/30"}`}>
                {myNum(len)}s
              </button>
            ))}
          </div>
          <div className="space-y-2">
            {project.parts.map((part) => (
              <button key={part.n} disabled={Boolean(busy)} onClick={() => selectPart(part.n)}
                className={`flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-left ${
                  part.n === project.activePart ? "border border-gold bg-gold/15" : "bg-black/30"}`}>
                <span className="font-bold">
                  အပိုင်း {myNum(part.n)} · {stamp(part.start)}–{stamp(part.start + part.duration)}
                </span>
                <span className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-bold ${
                  part.status === "done" ? "bg-green-600 text-white"
                    : part.status === "none" ? "bg-cream/20 text-cream/80" : "bg-gold text-black"}`}>
                  {STATUS_LABEL[part.status] || part.status}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {step === 0 && (
        <section className={card}>
          <h2 className="text-lg font-bold text-goldlight">အဆင့် ၁ — Video ရွေးပါ</h2>
          <label className={label}>Video file (300MB အောက်)</label>
          <input type="file" accept="video/*" className="w-full"
            onChange={(e) => {
              const f = e.target.files?.[0] || null;
              setVideoFile(f);
              if (f) setVideoUrl(URL.createObjectURL(f));
            }} />
          {videoUrl && (
            <video src={videoUrl} controls className="w-full rounded-2xl bg-black"
              onLoadedMetadata={(e) => setSourceDuration(e.currentTarget.duration || 0)} />
          )}
          {videoFile && videoFile.size > 120 * 1024 * 1024 && (
            <p className="rounded-xl bg-gold/10 border border-gold/30 p-2 text-sm">
              ⚠️ File ကြီးပါတယ် — Render free မှာ တင်တာ/render ကြာနိုင်ပြီး server restart ဖြစ်ရင် project ပျောက်နိုင်ပါတယ်။ ပြီးတဲ့ MP4 ကို ချက်ချင်း download ဆွဲထားပါ။
            </p>
          )}
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={split} onChange={(e) => setSplit(e.target.checked)} className="mt-1 h-5 w-5" />
            Video တစ်ခုလုံးကို အပိုင်းခွဲပြီး တစ်ပိုင်းချင်း ထုတ်မယ်
            {sourceDuration > 0 && split
              ? ` (မူရင်း ${stamp(sourceDuration)} → အပိုင်း ${myNum(Math.max(1, Math.ceil(sourceDuration / partLength - (sourceDuration % partLength > 0 && sourceDuration % partLength < 10 ? 1 : 0))))} ပိုင်းခန့်)`
              : ""}
          </label>
          {split ? (
            <div>
              <label className={label}>တစ်ပိုင်း ကြာချိန်</label>
              <div className="grid grid-cols-4 gap-2">
                {PART_LENGTHS.map((len) => (
                  <button key={len} onClick={() => setPartLength(len)}
                    className={`rounded-xl py-2.5 font-bold ${partLength === len ? "bg-gold text-black" : "bg-black/30"}`}>
                    {myNum(len)} စက္ကန့်
                  </button>
                ))}
              </div>
            </div>
          ) : (
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={label}>စမယ့်အချိန် (စက္ကန့်)</label>
              <input type="number" min={0} value={start} onChange={(e) => setStart(Number(e.target.value))} />
            </div>
            <div>
              <label className={label}>ကြာချိန် (စက္ကန့်၊ အများဆုံး ၁၈၀)</label>
              <input type="number" min={5} max={180} value={duration} onChange={(e) => setDuration(Number(e.target.value))} />
            </div>
          </div>
          )}
          <div>
            <label className={label}>ပုံစံ</label>
            <select value={mode} onChange={(e) => setMode(e.target.value)}>
              <option value="recap">Recap ဇာတ်ကြောင်းပြော</option>
              <option value="translate">ဘာသာပြန် — မူရင်းအသံ analysis အရင်လုပ်၊ အချိန်အတိအကျ၊ သဘာဝကျကျ</option>
            </select>
          </div>
          <div>
            <label className={label}>အသုံးပြုခွင့် (Rights)</label>
            <select value={rights} onChange={(e) => setRights(e.target.value)}>
              <option value="unknown">မသေချာသေးဘူး</option>
              <option value="own">ကိုယ်ပိုင် video</option>
              <option value="licensed">License ရှိတယ်</option>
              <option value="public-domain">Public domain</option>
              <option value="permission">ခွင့်ပြုချက် ရထားတယ်</option>
            </select>
            {rights === "unknown" && (
              <p className="mt-2 rounded-xl bg-gold/10 border border-gold/30 p-2 text-sm">
                ⚠️ Rights verification required — ၃ စက္ကန့်ပဲ သုံးတာ၊ crop/mirror/speed ပြောင်းတာတွေက copyright လွတ်တယ်လို့ မဆိုလိုပါဘူး။
              </p>
            )}
          </div>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-1 h-5 w-5" />
            နားလည်ပါတယ်၊ video ရဲ့ ပုံတွေနဲ့ အသံကို AI ဆီ ပို့ရန် ခွင့်ပြုသည်။
          </label>
          <button className={btn} disabled={Boolean(busy) || !videoFile} onClick={createProject}>
            Video တင်ပြီး ဆက်လုပ်မယ်
          </button>

          {projects.length > 0 && (
            <div className="pt-2">
              <h3 className="font-bold text-goldlight">အရင် project များ</h3>
              {projects.map((p) => (
                <button key={p.id} onClick={() => openProject(p.id)}
                  className="mt-2 flex w-full items-center justify-between rounded-xl bg-black/30 px-3 py-2.5 text-left">
                  <span className="truncate">{p.name}</span>
                  <span className="text-xs text-cream/60">{p.partCount && p.partCount > 1 ? `အပိုင်း ${myNum(p.partsDone || 0)}/${myNum(p.partCount)} ပြီးပြီး` : p.hasOutput ? "video ပြီးပြီး" : "ဆက်လုပ်ရန်"}</span>
                </button>
              ))}
            </div>
          )}
        </section>
      )}

      {step === 1 && project && (
        <section className={card}>
          <h2 className="text-lg font-bold text-goldlight">အဆင့် ၂ — Script</h2>
          <p className="text-sm text-cream/70">
            {project.name} · အပိုင်း {myNum(project.activePart)}/{myNum(partCount)} · {stamp(project.segment.start)}–{stamp(project.segment.start + project.segment.duration)}
          </p>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-1 h-5 w-5" />
            AI ဆီ ပို့ရန် ခွင့်ပြုသည်။
          </label>
          <button className={btn} disabled={Boolean(busy)} onClick={generateScript}>
            AI နဲ့ Script ထုတ်မယ်
          </button>
          <details>
            <summary className="cursor-pointer text-goldlight">Script ကိုယ်တိုင် ကူးထည့်မယ်</summary>
            <textarea rows={6} value={manual} onChange={(e) => setManual(e.target.value)}
              placeholder={"[0:00] ပထမစာကြောင်း\n[0:04] ဒုတိယစာကြောင်း"} className="mt-2" />
            <button className="mt-2 w-full rounded-2xl border border-gold py-2.5 font-bold text-goldlight"
              disabled={Boolean(busy) || !manual.trim()} onClick={applyManual}>
              ဒီ script ကို သုံးမယ်
            </button>
          </details>

          {project.hook && (
            <div className="rounded-2xl bg-black/30 p-3">
              <p className="text-sm font-bold text-goldlight">Hook</p>
              <p>{project.hook}</p>
              {project.titles.length > 0 && <p className="mt-2 text-sm">Title: {project.titles.join(" / ")}</p>}
              {project.captions.length > 0 && <p className="mt-1 text-sm">Caption: {project.captions[0]}</p>}
              {project.rightsNote && <p className="mt-1 text-sm text-goldlight">{project.rightsNote}</p>}
            </div>
          )}

          {project.analysis && (
            <div className="rounded-2xl bg-black/30 p-3 text-sm">
              <p className="font-bold text-goldlight">🎧 မူရင်းအသံ analysis</p>
              <p>
                ဘာသာစကား: {project.analysis.language || "—"} · စကားပြော {myNum(project.analysis.utterances.length)} ကြောင်း
                {project.analysis.speakers?.length ? ` · ပြောသူ ${project.analysis.speakers.join(", ")}` : ""}
                {" "}· {project.analysis.source === "groq" ? "Whisper" : "Gemini နားထောင်ပြီး"}
              </p>
              <p className="text-cream/70">စာကြောင်းတိုင်းကို မူရင်းအချိန်အတိအကျနဲ့ ဘာသာပြန်ထားပါတယ်။</p>
            </div>
          )}

          {project.lines.length > 0 && (
            <StudioPanel project={project} busy={busy}
              onAnalyze={studioAnalyze} onToggleLock={toggleLock}
              onShorten={shortenLineUi} onRegenVoice={regenVoiceLine}
              onEditLine={(i, text) => {
                const lines = [...project.lines];
                lines[i] = { ...lines[i], text };
                setProject({ ...project, lines });
              }}
              onSaveLines={() => saveLines(project.lines).catch(() => {})} />
          )}

          {project.lines.length > 0 && (
            <div className="space-y-2">
              <p className="font-bold text-goldlight">စာကြောင်း {project.lines.length} ကြောင်း (ပြင်လို့ရပါတယ်)</p>
              {project.lines.map((line, i) => (
                <div key={i}>
                {(line.originalText || line.speaker) && (
                  <p className="mb-1 pl-24 text-xs text-cream/55">
                    {line.narration ? "ဇာတ်ကြောင်းပြော (N)" : `ပြောသူ ${line.speaker || "?"}${line.emotion ? ` · ${line.emotion}` : ""}${line.unclear ? " · ⚠️ အသံမရှင်း" : ""}`}
                    {line.originalText ? <> — <span dir="auto">{line.originalText}</span></> : null}
                  </p>
                )}
                <div className="flex gap-2">
                  <input type="text" value={stamp(line.time)} className="!w-20 shrink-0 text-center"
                    onChange={(e) => {
                      const m = e.target.value.match(/^(\d+):([0-5]\d)$/);
                      if (!m) return;
                      const lines = [...project.lines];
                      lines[i] = { ...line, time: Number(m[1]) * 60 + Number(m[2]) };
                      setProject({ ...project, lines });
                    }}
                    onBlur={() => saveLines(project.lines).catch(() => {})} />
                  <textarea rows={2} value={line.text}
                    onChange={(e) => {
                      const lines = [...project.lines];
                      lines[i] = { ...line, text: e.target.value };
                      setProject({ ...project, lines });
                    }}
                    onBlur={() => saveLines(project.lines).catch(() => {})} />
                </div>
                </div>
              ))}
              <button className={btn} onClick={() => setStep(2)}>အသံအဆင့်ကို သွားမယ် →</button>
            </div>
          )}
        </section>
      )}

      {step === 2 && project && (
        <section className={card}>
          <h2 className="text-lg font-bold text-goldlight">အဆင့် ၃ — အသံ</h2>
          <div className="grid grid-cols-2 gap-3">
            <button onClick={() => setVoiceName("Thiha")}
              className={`rounded-2xl py-3 font-bold ${voiceName === "Thiha" ? "bg-gold text-black" : "bg-black/30"}`}>
              သီဟ (ကျား)
            </button>
            <button onClick={() => setVoiceName("Nilar")}
              className={`rounded-2xl py-3 font-bold ${voiceName === "Nilar" ? "bg-gold text-black" : "bg-black/30"}`}>
              နီလာ (မ)
            </button>
          </div>
          <div>
            <label className={label}>အသံမြန်နှုန်း {speed.toFixed(2)}x</label>
            <input type="range" min={0.8} max={1.5} step={0.05} value={speed}
              onChange={(e) => setSpeed(Number(e.target.value))} className="w-full" />
          </div>
          <button className={btn} disabled={Boolean(busy) || !project.lines.length} onClick={generateVoice}>
            အသံထုတ်မယ်
          </button>
          {project.voice && (
            <div className="space-y-2">
              {project.lines.map((line, i) => {
                const vf = project.voice!.files[i];
                const windowEnd = project.lines[i + 1]?.time ?? project.segment.duration;
                const win = windowEnd - line.time;
                const over = vf && vf.duration > win + 0.5;
                return (
                  <div key={i} className="rounded-xl bg-black/30 p-2.5">
                    <p className="text-sm"><span className="text-goldlight">[{stamp(line.time)}]</span> {line.text}</p>
                    {vf && (
                      <>
                        <audio controls src={`/api/projects/${project.id}/voice/${i}?part=${project.activePart}`} className="mt-1 w-full" />
                        <p className={`text-xs ${over ? "text-red-300" : "text-cream/60"}`}>
                          အသံ {vf.duration.toFixed(1)}s / အခန်းနေရာ {win.toFixed(1)}s
                          {over ? " — ⚠️ အသံ ရှည်နေပါတယ်၊ စာကြောင်း တိုပေးပါ ဒါမှမဟုတ် speed တင်ပါ" : ""}
                        </p>
                      </>
                    )}
                  </div>
                );
              })}
              <button className={btn} onClick={() => setStep(3)}>Video ထုတ်တဲ့အဆင့်ကို သွားမယ် →</button>
            </div>
          )}
        </section>
      )}

      {step === 3 && project && (
        <section className={card}>
          <h2 className="text-lg font-bold text-goldlight">အဆင့် ၄ — Edit နဲ့ Video ထုတ်မယ်</h2>
          <div>
            <label className={label}>အရွယ်အစား</label>
            <div className="grid grid-cols-3 gap-2">
              {[["9:16", "9:16 TikTok"], ["16:9", "16:9 YouTube"], ["original", "မူရင်း"]].map(([v, t]) => (
                <button key={v} onClick={() => updateSettings({ aspect: v })}
                  className={`rounded-xl py-2.5 font-bold ${project.settings.aspect === v ? "bg-gold text-black" : "bg-black/30"}`}>
                  {t}
                </button>
              ))}
            </div>
          </div>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={project.settings.flip}
              onChange={(e) => updateSettings({ flip: e.target.checked })} className="h-5 w-5" />
            ဘယ်ညာ ပြောင်းပြန် (flip) — မှတ်ချက်: ဒါက copyright ကာကွယ်မှု မဟုတ်ပါ
          </label>
          <div>
            <label className={label}>အရောင် filter</label>
            <select value={project.settings.filter} onChange={(e) => updateSettings({ filter: e.target.value })}>
              <option value="none">မူရင်းအတိုင်း</option>
              <option value="warm">နွေးထွေးတဲ့ အရောင်</option>
              <option value="cool">အေးတဲ့ အရောင်</option>
              <option value="vivid">တောက်ပတဲ့ အရောင်</option>
              <option value="bw">အဖြူအမည်း</option>
            </select>
          </div>
          <div>
            <label className={label}>Blur ကွက် (စာတန်းဟောင်း/လိုဂို ဖုံးဖို့)</label>
            <select value={project.settings.blurBand} onChange={(e) => updateSettings({ blurBand: e.target.value })}>
              <option value="none">မထည့်ဘူး</option>
              <option value="bottom">အောက်ပိုင်း</option>
              <option value="top">အပေါ်ပိုင်း</option>
              <option value="center">အလယ်ပိုင်း</option>
            </select>
            {project.settings.blurBand !== "none" && (
              <>
                <label className={label}>Blur အမြင့် {project.settings.blurSize}%</label>
                <input type="range" min={5} max={60} value={project.settings.blurSize}
                  onChange={(e) => updateSettings({ blurSize: Number(e.target.value) })} className="w-full" />
              </>
            )}
          </div>
          <div>
            <label className={label}>မူရင်းအသံ ပမာဏ {Math.round(project.settings.originalVolume * 100)}%</label>
            <input type="range" min={0} max={1} step={0.05} value={project.settings.originalVolume}
              onChange={(e) => updateSettings({ originalVolume: Number(e.target.value) })} className="w-full" />
          </div>
          <div>
            <label className={label}>Background music (မထည့်လည်း ရပါတယ်၊ အသုံးပြုခွင့်ရှိတဲ့ music ပဲ သုံးပါ)</label>
            <input type="file" accept="audio/*" className="w-full"
              onChange={(e) => { const f = e.target.files?.[0]; if (f) uploadMusic(f); }} />
            {project.musicFile && <p className="text-sm text-cream/70">Music: {project.musicFile}</p>}
            <label className={label}>Music ပမာဏ {Math.round(project.settings.musicVolume * 100)}%</label>
            <input type="range" min={0} max={1} step={0.02} value={project.settings.musicVolume}
              onChange={(e) => updateSettings({ musicVolume: Number(e.target.value) })} className="w-full" />
          </div>

          <div className="space-y-2 rounded-2xl bg-black/30 p-3">
            <p className="font-bold text-goldlight">🎛️ Sync-lock export</p>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" checked={project.settings.syncLock !== false}
                onChange={(e) => updateSettings({ syncLock: e.target.checked })} className="mt-1 h-5 w-5" />
              Sync-lock ဖွင့်ထားမယ် — segment အသံက သတ်မှတ်အချိန်ကျော်ရင် export ပိတ်မယ် (drift 0ms)
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" checked={project.settings.duckAmbience !== false}
                onChange={(e) => updateSettings({ duckAmbience: e.target.checked })} className="mt-1 h-5 w-5" />
              မူရင်းအသံကို ambience bed အဖြစ် dub အောက်မှာ duck လုပ်မယ် (stem separation အစစ် မဟုတ်ပါ)
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" checked={Boolean(project.settings.burnSubs)}
                onChange={(e) => updateSettings({ burnSubs: e.target.checked })} className="mt-1 h-5 w-5" />
              မြန်မာစာတန်းထိုး video ထဲ ထည့်ထုတ်မယ် (ပုံမှန်က စာတန်းမပါ — ကိုယ်တိုင်ထည့်ဖို့)
            </label>
            {(project.segments || []).filter((sg) => sg.tts?.fit === "overflow").map((sg) => (
              <p key={sg.id} className="rounded-lg bg-red-900/40 p-2 text-sm">
                ⛔ Segment #{sg.id + 1} ({stampMs(sg.start_ms)}–{stampMs(sg.end_ms)}): {sg.tts!.overflow_ms}ms ကျော်နေပါတယ် — Script အဆင့်မှာ ✂️ Shorten / unlock လုပ်ပါ။
              </p>
            ))}
            <div className="grid grid-cols-3 gap-2 text-center text-sm font-bold">
              <a href={`/api/projects/${project.id}/files/srt?part=${project.activePart}`} download
                className="rounded-xl border border-gold py-2 text-goldlight">.srt</a>
              <a href={`/api/projects/${project.id}/files/ass?part=${project.activePart}`} download
                className="rounded-xl border border-gold py-2 text-goldlight">.ass</a>
              <a href={`/api/projects/${project.id}/files/audit?part=${project.activePart}`} download
                className="rounded-xl border border-gold py-2 text-goldlight">Timing audit JSON</a>
            </div>
          </div>

          <button className={btn} disabled={Boolean(busy) || render?.status === "rendering" || render?.status === "queued"}
            onClick={startRender}>
            🎬 Recap Video ထုတ်မယ်
          </button>
          {render && (render.status === "queued" || render.status === "rendering") && (
            <div>
              <div className="h-3 overflow-hidden rounded-full bg-black/40">
                <div className="h-full bg-gold transition-all" style={{ width: `${render.progress}%` }} />
              </div>
              <p className="mt-1 text-sm">{render.status === "queued" ? "အလှည့်စောင့်နေပါတယ်…" : `ထုတ်နေပါတယ် ${render.progress}%`}</p>
            </div>
          )}

          {project.output && (
            <div className="space-y-2">
              <video controls src={`/api/projects/${project.id}/files/output?part=${project.activePart}`} className="w-full rounded-2xl bg-black" />
              <a href={`/api/projects/${project.id}/files/output?part=${project.activePart}`} download
                className="block rounded-2xl bg-gold py-3.5 text-center text-lg font-bold text-black">
                ⬇️ အပိုင်း {myNum(project.activePart)} MP4 Download
              </a>
              <a href={`/api/projects/${project.id}/files/srt?part=${project.activePart}`} download
                className="block rounded-2xl border border-gold py-3 text-center font-bold text-goldlight">
                စာတန်းထိုးအတွက် .srt Download
              </a>
              <p className="text-sm text-cream/70">
                Video ထဲမှာ စာတန်းထိုး မပါပါဘူး — .srt ကို သုံးပြီး ကိုယ်တိုင် ထည့်ပါ။
              </p>
              {project.activePart < partCount && (
                <button className={btn} disabled={Boolean(busy)}
                  onClick={() => selectPart(project.activePart + 1, 1)}>
                  နောက်အပိုင်း ဆက်လုပ်မယ် (အပိုင်း {myNum(project.activePart + 1)}) →
                </button>
              )}
              {project.activePart >= partCount && partCount > 1 && (
                <p className="rounded-xl bg-green-900/40 border border-green-300/30 p-2 text-center font-bold">
                  အပိုင်းအားလုံး ပြီးပါပြီ 🎉
                </p>
              )}
            </div>
          )}
        </section>
      )}

      {step > 0 && !project && (
        <section className={card}>
          <p>အရင်ဆုံး အဆင့် ၁ မှာ video တင်ပေးပါ။</p>
          <button className={btn} onClick={() => setStep(0)}>အဆင့် ၁ ကို သွားမယ်</button>
        </section>
      )}

      <nav className="fixed inset-x-0 bottom-0 border-t border-gold/25 bg-emeralddeep/95 backdrop-blur">
        <div className="mx-auto grid max-w-xl grid-cols-4">
          {STEPS.map((s, i) => (
            <button key={s} onClick={() => setStep(i)}
              className={`py-3.5 text-sm font-bold ${step === i ? "text-gold" : "text-cream/60"}`}>
              {s}
            </button>
          ))}
        </div>
      </nav>
    </div>
  );
}
