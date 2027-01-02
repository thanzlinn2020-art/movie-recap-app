"""LYNN STUDIO — Burmese Movie Recap Studio (FastAPI backend)."""
import json, logging, os, re, shutil, threading, time, uuid
from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from .services import ai, tts, video

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
log = logging.getLogger("lynn-studio")

ROOT = Path(__file__).resolve().parents[2]
STORAGE = ROOT / "storage"
PROJECTS = STORAGE / "projects"
FRONTEND = ROOT / "frontend"
for d in [PROJECTS, STORAGE/"uploads", STORAGE/"audio", STORAGE/"subtitles", STORAGE/"exports"]:
    d.mkdir(parents=True, exist_ok=True)

# load .env (simple, no dependency; never log values)
for env_file in [ROOT/".env", ROOT/"backend"/".env"]:
    if env_file.exists():
        for line in env_file.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1); os.environ.setdefault(k.strip(), v.strip().strip('"'))

app = FastAPI(title="LYNN STUDIO", version="1.0.0")
# Optional password gate for public tunnel access: set LYNN_PASSWORD in .env.
# Browser prompts for username (any) + this password. Health stays open.
import base64, secrets
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import Response as _Resp
class _PasswordGate(BaseHTTPMiddleware):
    async def dispatch(self, request, call_next):
        pw = os.environ.get("LYNN_PASSWORD", "") if os.environ.get("LYNN_REQUIRE_PASSWORD") == "1" else ""
        if pw and request.url.path != "/api/health":
            auth = request.headers.get("authorization", "")
            ok = False
            if auth.startswith("Basic "):
                try:
                    decoded = base64.b64decode(auth[6:]).decode()
                    ok = secrets.compare_digest(decoded.split(":", 1)[-1], pw)
                except Exception:
                    ok = False
            if not ok:
                return _Resp("Password required", status_code=401,
                             headers={"WWW-Authenticate": 'Basic realm="LYNN STUDIO"'})
        return await call_next(request)
app.add_middleware(_PasswordGate)
ALLOWED_EXT = {".mp4",".mov",".mkv",".avi",".webm"}
MAX_BYTES = int(os.environ.get("MAX_UPLOAD_MB","2048")) * 1024 * 1024
ID_RE = re.compile(r"^[a-f0-9]{12}$")
JOBS = {}  # job_id -> dict (in-memory; project.json persists results)
# Render free tier has ~512 MB RAM: two FFmpeg renders at once OOM-kill the
# whole service (seen 2027-01-02 11:59 & 12:46 Yangon, projects lost).
# Serialize heavy jobs so retries queue instead of crashing the server.
JOB_LOCK = threading.Lock()

def now(): return datetime.now(timezone.utc).isoformat()
def pdir(pid):
    if not ID_RE.match(pid or ""): raise HTTPException(400, "Invalid project id.")
    return PROJECTS / pid
def load(pid):
    f = pdir(pid) / "project.json"
    if not f.exists(): raise HTTPException(404, "Project not found.")
    return json.loads(f.read_text())
def save(p):
    p["updated_at"] = now()
    (pdir(p["id"]) / "project.json").write_text(json.dumps(p, ensure_ascii=False, indent=1))
    return p
def public(p):
    q = dict(p); q["has_video"] = bool(p.get("video_file")); q["has_voice"] = bool(p.get("voice_file"))
    q["has_export"] = bool(p.get("export_file")); return q

def run_job(pid, kind, fn):
    jid = uuid.uuid4().hex[:12]
    job = {"job_id":jid,"project_id":pid,"kind":kind,"status":"queued","progress":0,
           "message":"Queued","created_at":now(),"updated_at":now(),"_proc":{}}
    JOBS[jid] = job
    def work():
        if JOB_LOCK.locked():
            job.update(message="အရင်အလုပ် ပြီးအောင် စောင့်နေပါတယ်", updated_at=now())
        with JOB_LOCK:
            if job["status"] == "cancelled":
                return
            job.update(status="processing", message="Processing", updated_at=now())
            try:
                fn(job)
                if job["status"] != "cancelled":
                    job.update(status="completed", progress=100, message=job["message"] if job["message"].startswith("ပြီးပါပြီ") else "Complete", updated_at=now())
            except Exception as e:
                if job["status"] == "cancelled":
                    job.update(message="Cancelled", updated_at=now())
                else:
                    log.exception("job %s failed", kind)
                    job.update(status="failed", message=str(e), updated_at=now())
                    try:
                        p = load(pid); p["status"] = "Failed"; p["last_error"] = f"{kind}: {e}"; save(p)
                    except Exception: pass
    threading.Thread(target=work, daemon=True).start()
    return {k:v for k,v in job.items() if not k.startswith("_")}

@app.exception_handler(Exception)
async def unhandled(_, exc):
    if isinstance(exc, HTTPException):
        return JSONResponse({"detail": exc.detail}, status_code=exc.status_code)
    log.exception("unhandled")
    return JSONResponse({"detail":"Something went wrong. Please retry."}, status_code=500)

@app.get("/api/health")
def health():
    return {"ok":True,"service":"LYNN STUDIO",
            "ffmpeg": bool(shutil.which("ffmpeg")),"ffprobe": bool(shutil.which("ffprobe")),
            "gemini_configured": bool(os.environ.get("GEMINI_API_KEY")),
            "groq_configured": bool(os.environ.get("GROQ_API_KEY"))}

class ProjectIn(BaseModel): name: str = "Untitled Project"
@app.post("/api/projects")
def create_project(body: ProjectIn):
    pid = uuid.uuid4().hex[:12]; pdir(pid).mkdir(parents=True)
    p = {"id":pid,"name":(body.name or "Untitled Project")[:120],"status":"Draft",
         "created_at":now(),"updated_at":now(),"video_file":None,"video_info":None,
         "transcript":[],"script":"","voice_file":None,"voice_settings":{"voice":"Thiha","speed":1.3,"volume":100},
         "subtitles":[],"subtitle_style":{"size":14,"position":"bottom","bg_opacity":0},
         "audio_settings":{"original_on":True,"original_volume":10,"voice_volume":100,"bgm_on":False,"bgm_volume":15},
         "bgm_file":None,"export_file":None,
         "export_settings":{"resolution":"720p","aspect":"9:16","fps":30,"trim_start":0,"trim_end":None}}
    save(p); log.info("project created %s", pid); return public(p)

@app.get("/api/projects")
def list_projects():
    out = []
    for d in sorted(PROJECTS.iterdir(), key=lambda x: x.stat().st_mtime, reverse=True):
        f = d / "project.json"
        if f.exists():
            try: out.append(public(json.loads(f.read_text())))
            except Exception: pass
    return out

@app.get("/api/projects/{pid}")
def get_project(pid: str): return public(load(pid))

@app.delete("/api/projects/{pid}")
def delete_project(pid: str):
    shutil.rmtree(pdir(pid), ignore_errors=True); return {"ok":True}

@app.post("/api/projects/{pid}/upload")
async def upload(pid: str, file: UploadFile = File(...)):
    p = load(pid)
    ext = Path(file.filename or "").suffix.lower()
    if ext not in ALLOWED_EXT:
        raise HTTPException(400, f"Unsupported format {ext}. Use MP4, MOV, MKV, AVI or WEBM.")
    dst = pdir(pid) / f"source{ext}"; size = 0
    with open(dst, "wb") as f:
        while chunk := await file.read(1024*1024):
            size += len(chunk)
            if size > MAX_BYTES:
                f.close(); dst.unlink(missing_ok=True)
                raise HTTPException(413, "File too large.")
            f.write(chunk)
    try:
        info = video.probe_video(str(dst))
    except video.VideoError as e:
        dst.unlink(missing_ok=True); raise HTTPException(400, str(e))
    info["filename"] = Path(file.filename).name
    p.update(video_file=dst.name, video_info=info, status="Ready")
    video.make_thumbnail(str(dst), str(pdir(pid)/"thumb.jpg"))
    log.info("upload %s %s bytes", pid, size); return public(save(p))

@app.get("/api/projects/{pid}/video-info")
def video_info(pid: str):
    p = load(pid)
    if not p.get("video_info"): raise HTTPException(404, "No video uploaded yet.")
    return p["video_info"]

@app.get("/api/projects/{pid}/media/{kind}")
def media(pid: str, kind: str):
    p = load(pid)
    names = {"video":p.get("video_file"),"voice":p.get("voice_file"),
             "export":p.get("export_file"),"thumb":"thumb.jpg","bgm":p.get("bgm_file"),
             "poster":"poster.png"}
    name = names.get(kind)
    if not name: raise HTTPException(404, "File not found.")
    f = pdir(pid) / Path(name).name
    if not f.exists(): raise HTTPException(404, "File not found.")
    return FileResponse(f)

@app.post("/api/projects/{pid}/extract-audio")
def extract_audio(pid: str):
    p = load(pid)
    if not p.get("video_file"): raise HTTPException(400, "Upload a video first.")
    def fn(job):
        job["message"] = "Extracting audio"
        video.extract_audio(str(pdir(pid)/p["video_file"]), str(pdir(pid)/"audio.wav"))
    return run_job(pid, "extract-audio", fn)

@app.post("/api/projects/{pid}/transcribe")
def transcribe(pid: str):
    p = load(pid)
    if not p.get("video_file"): raise HTTPException(400, "Upload a video first.")
    def fn(job):
        job.update(progress=20, message="Extracting audio")
        audio = pdir(pid)/"audio.mp3"
        video.extract_audio_mp3(str(pdir(pid)/p["video_file"]), str(audio))
        job.update(progress=50, message="Transcribing (Groq Whisper)")
        segs = ai.transcribe_groq(str(audio))
        q = load(pid); q["transcript"] = segs; q["status"] = "Ready"; save(q)
    return run_job(pid, "transcribe", fn)

class TranscriptIn(BaseModel): segments: list
@app.put("/api/projects/{pid}/transcript")
def put_transcript(pid: str, body: TranscriptIn):
    p = load(pid); segs = []
    for i, s in enumerate(body.segments[:5000]):
        segs.append({"id":i+1,"start":max(0,float(s.get("start",0))),"end":max(0,float(s.get("end",0))),
                     "text":str(s.get("text",""))[:2000],"speaker":str(s.get("speaker",""))[:60]})
    p["transcript"] = segs; return public(save(p))

class RecapIn(BaseModel):
    style: str = "Cinematic"; intensity: str = "Medium"; length: str = "Medium"; action: str = "generate"
@app.post("/api/projects/{pid}/recap")
def recap(pid: str, body: RecapIn):
    p = load(pid)
    source = "\n".join(s["text"] for s in p.get("transcript",[]))
    def fn(job):
        job.update(progress=30, message="Writing Burmese recap (Gemini)")
        script = ai.generate_recap(source, body.style, body.intensity, body.length,
                                   body.action, load(pid).get("script",""))
        q = load(pid); q["script"] = script; save(q)
    return run_job(pid, "recap", fn)

class ScriptIn(BaseModel): script: str
@app.put("/api/projects/{pid}/recap")
def put_script(pid: str, body: ScriptIn):
    p = load(pid); p["script"] = body.script[:60000]; return public(save(p))

class VoiceIn(BaseModel):
    voice: str = "Thiha"; speed: float = 1.3; volume: int = 100; provider: str = "edge"

def synthesize_voice(pid, script, voice, speed, job=None, p_from=30, p_to=90, provider="edge"):
    """Chunk long scripts, Edge TTS each chunk, concat. Returns voice.mp3 path."""
    text = " ".join(l.strip() for l in script.splitlines() if l.strip())
    if not text: raise ValueError("Script is empty.")
    out = pdir(pid)/"voice.mp3"
    chunks, cur = [], ""
    for line in text.split(". "):
        if len(cur) + len(line) > 1200 and cur: chunks.append(cur); cur = line
        else: cur = (cur + " " + line).strip()
    if cur: chunks.append(cur)
    if len(chunks) == 1:
        tts.get_provider(provider).synthesize(chunks[0], voice, speed, str(out))
    else:
        parts = []
        for i, c in enumerate(chunks):
            part = pdir(pid)/f"voice_part{i}.mp3"
            tts.get_provider(provider).synthesize(c, voice, speed, str(part))
            parts.append(part)
            if job is not None:
                job["progress"] = p_from + int((p_to-p_from)*(i+1)/len(chunks))
        lst = pdir(pid)/"voice_list.txt"
        lst.write_text("\n".join(f"file '{x.name}'" for x in parts))
        video._run(["ffmpeg","-y","-f","concat","-safe","0","-i",str(lst),"-c","copy",str(out)])
    return out

@app.post("/api/projects/{pid}/voiceover")
def voiceover(pid: str, body: VoiceIn):
    p = load(pid)
    if not p.get("script","").strip():
        raise HTTPException(400, "Script is empty. Write or generate the recap script first.")
    def fn(job):
        job.update(progress=30, message=f"Generating Burmese voice ({body.voice})")
        synthesize_voice(pid, load(pid).get("script",""), body.voice, body.speed, job)
        q = load(pid); q["voice_file"] = "voice.mp3"
        q["voice_settings"] = {"voice":body.voice,"speed":body.speed,"volume":body.volume}; save(q)
    return run_job(pid, "voiceover", fn)

def srt_time(s):
    s = max(0.0, s); h = int(s//3600); m = int(s%3600//60); sec = s%60
    return f"{h:02d}:{m:02d}:{sec:06.3f}".replace(".", ",")
def _wrap_sub(text, width=24):
    words, lines, cur = text.split(), [], ""
    for w in words:
        if cur and len(cur) + 1 + len(w) > width:
            lines.append(cur); cur = w
        else:
            cur = (cur + " " + w).strip()
    if cur: lines.append(cur)
    return "\n".join(lines[:2]) if lines else text
def build_srt(cues):
    return "\n\n".join(f"{i+1}\n{srt_time(c['start'])} --> {srt_time(c['end'])}\n{_wrap_sub(c['text'])}"
                        for i, c in enumerate(cues)) + "\n"

def build_subtitle_cues(lines, total):
    """Proportional cues: each line gets time by its length."""
    split = []
    for l in lines:
        while len(l) > 48:
            cut = l.rfind(" ", 0, 48)
            if cut < 20: cut = 48
            split.append(l[:cut].strip()); l = l[cut:].strip()
        if l: split.append(l)
    lines = split
    weights = [max(4, len(l)) for l in lines]; tw = sum(weights); t = 0.0; cues = []
    for l, w in zip(lines, weights):
        d = total * w / tw; cues.append({"start":round(t,3),"end":round(t+d,3),"text":l}); t += d
    return cues

@app.post("/api/projects/{pid}/subtitles")
def make_subtitles(pid: str):
    p = load(pid)
    lines = [l.strip() for l in p.get("script","").splitlines() if l.strip()]
    if not lines: raise HTTPException(400, "Script is empty.")
    total = (p.get("video_info") or {}).get("duration") or 60
    if p.get("voice_file") and (pdir(pid)/p["voice_file"]).exists():
        try: total = video.probe_duration(str(pdir(pid)/p["voice_file"])) or total
        except Exception: pass
    cues = build_subtitle_cues(lines, total)
    p["subtitles"] = cues
    (pdir(pid)/"subtitles.srt").write_text(build_srt(cues), encoding="utf-8")
    return public(save(p))

class SubsIn(BaseModel): cues: list; style: dict | None = None
@app.put("/api/projects/{pid}/subtitles")
def put_subtitles(pid: str, body: SubsIn):
    p = load(pid); cues = []
    for c in body.cues[:5000]:
        cues.append({"start":max(0,float(c.get("start",0))),"end":max(0,float(c.get("end",0))),
                     "text":str(c.get("text",""))[:500]})
    p["subtitles"] = cues
    if body.style: p["subtitle_style"].update(body.style)
    (pdir(pid)/"subtitles.srt").write_text(build_srt(cues), encoding="utf-8")
    return public(save(p))

@app.get("/api/projects/{pid}/subtitles.srt")
def download_srt(pid: str):
    p = load(pid); f = pdir(pid)/"subtitles.srt"
    if not f.exists():
        if p.get("subtitles"): f.write_text(build_srt(p["subtitles"]), encoding="utf-8")
        else: raise HTTPException(404, "No subtitles yet. Generate them first.")
    return FileResponse(f, media_type="text/plain", filename=f"{p['name']}.srt")

@app.post("/api/projects/{pid}/bgm")
async def upload_bgm(pid: str, file: UploadFile = File(...)):
    p = load(pid); ext = Path(file.filename or "").suffix.lower()
    if ext not in {".mp3",".wav",".m4a",".ogg"}: raise HTTPException(400, "BGM must be MP3/WAV/M4A/OGG.")
    dst = pdir(pid)/f"bgm{ext}"; dst.write_bytes(await file.read())
    p["bgm_file"] = dst.name; p["audio_settings"]["bgm_on"] = True
    return public(save(p))

class RenderIn(BaseModel):
    resolution: str = "720p"; aspect: str = "9:16"; fps: int = 30
    trim_start: float = 0; trim_end: float | None = None
    original_volume: int = 10; voice_volume: int = 100
    bgm_on: bool = False; bgm_volume: int = 15; burn_subtitles: bool = True
@app.post("/api/projects/{pid}/render")
def render(pid: str, body: RenderIn):
    p = load(pid)
    if not p.get("video_file"): raise HTTPException(400, "Upload a video first.")
    sizes = {("720p","16:9"):(1280,720),("720p","9:16"):(720,1280),("720p","1:1"):(720,720),
             ("1080p","16:9"):(1920,1080),("1080p","9:16"):(1080,1920),("1080p","1:1"):(1080,1080)}
    w, h = sizes.get((body.resolution, body.aspect), (720,1280))
    fps = body.fps if body.fps in (24,25,30,60) else 30
    def fn(job):
        job.update(progress=5, message="Preparing render")
        q = load(pid)
        srt = pdir(pid)/"subtitles.srt"
        if body.burn_subtitles and q.get("subtitles"):
            srt.write_text(build_srt(q["subtitles"]), encoding="utf-8")
        out = pdir(pid)/"export.mp4"
        style = q.get("subtitle_style",{})
        video.render_final_video(
            str(pdir(pid)/q["video_file"]), str(out),
            voice=str(pdir(pid)/q["voice_file"]) if q.get("voice_file") else None,
            bgm=str(pdir(pid)/q["bgm_file"]) if (body.bgm_on and q.get("bgm_file")) else None,
            srt=str(srt) if (body.burn_subtitles and srt.exists()) else None,
            width=w, height=h, fps=fps, trim_start=max(0,body.trim_start), trim_end=body.trim_end,
            orig_vol=max(0,min(100,body.original_volume))/100,
            voice_vol=max(0,min(100,body.voice_volume))/100,
            bgm_vol=max(0,min(100,body.bgm_volume))/100,
            sub_size=min(16,int(style.get("size",14))), sub_pos=style.get("position","bottom"),
            sub_bg=float(style.get("bg_opacity",0)),
            progress_cb=lambda pct: job.update(progress=pct, message=f"Rendering {pct}%"),
            proc_holder=job["_proc"])
        q = load(pid); q["export_file"] = "export.mp4"; q["status"] = "Exported"
        q["export_settings"] = body.model_dump(); save(q)
        shutil.copy(out, STORAGE/"exports"/f"{pid}.mp4")
    return run_job(pid, "render", fn)


ASPECT_SIZES = {"9:16":(720,1280), "1:1":(720,720), "16:9":(1280,720)}

def voice_subs_render(pid, script, voice, speed, aspect, burn_subs, orig_on, job):
    """Shared tail of oneclick/rerender: TTS -> subtitles -> final MP4."""
    src = str(pdir(pid)/load(pid)["video_file"])
    job.update(progress=45, message="အသံထုတ်နေပါတယ်")
    synthesize_voice(pid, script, voice, speed, job, p_from=45, p_to=65)
    q = load(pid); q["voice_file"] = "voice.mp3"
    q["voice_settings"] = {"voice":voice,"speed":speed,"volume":100}; save(q)
    voice_dur = video.probe_duration(str(pdir(pid)/"voice.mp3"))
    job.update(progress=70, message="စာတန်းထိုးထည့်နေပါတယ်")
    lines = [l.strip() for l in script.splitlines() if l.strip()]
    cues = build_subtitle_cues(lines, voice_dur)
    srt = pdir(pid)/"subtitles.srt"
    srt.write_text(build_srt(cues), encoding="utf-8")
    q = load(pid); q["subtitles"] = cues; save(q)
    job.update(progress=78, message="video ထုတ်နေပါတယ်")
    video_dur = (load(pid).get("video_info") or {}).get("duration") or 0
    trim_end = voice_dur if (voice_dur and video_dur and voice_dur < video_dur) else None
    w, h = ASPECT_SIZES.get(aspect, (720,1280))
    out = pdir(pid)/"export.mp4"
    video.render_final_video(
        src, str(out), voice=str(pdir(pid)/"voice.mp3"),
        srt=str(srt) if burn_subs else None,
        width=w, height=h, fps=30, trim_start=0, trim_end=trim_end,
        orig_vol=0.10 if orig_on else 0.0, voice_vol=1.0,
        progress_cb=lambda pct: job.update(
            progress=78 + int(21*pct/100), message=f"video ထုတ်နေပါတယ် {pct}%"),
        proc_holder=job["_proc"])
    q = load(pid); q["export_file"] = "export.mp4"; q["status"] = "Exported"
    q["export_settings"] = {"resolution":"720p","aspect":aspect,"fps":30,
                            "trim_start":0,"trim_end":trim_end}; save(q)
    shutil.copy(out, STORAGE/"exports"/f"{pid}.mp4")
    job.update(progress=100, message="ပြီးပါပြီ")


def generate_script(pid, mode="recap", style="Cinematic", job=None):
    """Extract audio -> Groq transcript+recap, ANY failure -> Gemini listens.
    Saves script on project, returns it. Shared by oneclick + script-only."""
    src = str(pdir(pid)/load(pid)["video_file"])
    if job is not None: job.update(progress=10, message="အသံခွဲနေပါတယ်")
    audio = pdir(pid)/"audio.mp3"
    video.extract_audio_mp3(src, str(audio))
    if job is not None: job.update(progress=25, message="ဇာတ်လမ်း နားထောင်ပြီး script ရေးနေပါတယ်")
    script = ""
    try:
        segs = ai.transcribe_groq(str(audio))
        source = "\n".join(x["text"] for x in segs if x.get("text"))
        if not source.strip(): raise ai.AIError("Transcript empty")
        q = load(pid); q["transcript"] = segs; save(q)
        script = ai.generate_recap(source, style=style, mode=mode)
    except Exception as groq_err:
        log.warning("script: Groq path failed (%s); falling back to Gemini audio", groq_err)
        gemini_audio = audio
        if audio.stat().st_size > 18 * 1024 * 1024:
            gemini_audio = pdir(pid)/"audio_small.mp3"
            video.extract_audio_mp3(src, str(gemini_audio), bitrate="24k")
        try:
            script = ai.recap_from_audio(str(gemini_audio), mode=mode, style=style)
        except Exception as gemini_err:
            raise ai.AIError(
                "Script ရေးလို့ မရပါ။ GEMINI_API_KEY မှန်/မမှန်နဲ့ quota ကို စစ်ပြီး ထပ်စမ်းပါ။ "
                f"(Groq: {groq_err} | Gemini: {gemini_err})")
    if not script.strip():
        raise ai.AIError("Script ရေးလို့ မရပါ။ ထပ်စမ်းကြည့်ပါ။ (Empty script.)")
    q = load(pid); q["script"] = script; q["status"] = "Ready"; q.pop("last_error", None); save(q)
    if job is not None: job.update(progress=90, message="Script ပြီးပါပြီ")
    return script

class ScriptOnlyIn(BaseModel):
    mode: str = "ai"          # ai | pro
    style: str = "recap"      # recap | translate (narration kind)
    script: str = ""          # Pro: user's own script
@app.post("/api/projects/{pid}/script-only")
def script_only(pid: str, body: ScriptOnlyIn):
    """Step: generate (AI) or accept (Pro) a script for review, no render yet."""
    p = load(pid)
    if not p.get("video_file"):
        raise HTTPException(400, "Video အရင် ထည့်ပေးပါ။ (Add a video first.)")
    if body.mode not in ("ai", "pro"):
        raise HTTPException(400, "Mode မမှန်ပါ။ AI သို့မဟုတ် Pro ရွေးပါ။")
    if body.mode == "pro":
        script = ai.clean_narration(body.script or "")
        if len(script) < 10:
            raise HTTPException(400, "ကိုယ်ပိုင် script ထည့်ပေးပါ။ (Paste your script first.)")
        def fn(job):
            job.update(progress=50, message="Script သိမ်းနေပါတယ်")
            q = load(pid); q["script"] = script; q["status"] = "Ready"
            q.pop("last_error", None); save(q)
            job.update(progress=100, message="ပြီးပါပြီ")
        return run_job(pid, "script-only", fn)
    kind = body.style if body.style in ("recap", "translate") else "recap"
    def fn(job):
        generate_script(pid, mode=kind, job=job)
        job.update(progress=100, message="ပြီးပါပြီ")
    return run_job(pid, "script-only", fn)

ALLOWED_LINK_HOSTS = ("youtube.com", "youtu.be", "tiktok.com",
                      "facebook.com", "fb.watch", "fb.com")
class ImportLinkIn(BaseModel):
    url: str = ""
@app.post("/api/import-link")
def import_link(body: ImportLinkIn):
    """Download a YouTube/TikTok/Facebook video (<=720p) into a new project."""
    from urllib.parse import urlparse
    url = (body.url or "").strip()
    host = (urlparse(url).hostname or "").lower()
    if not url.startswith(("http://", "https://")) or not any(
            host == h or host.endswith("." + h) for h in ALLOWED_LINK_HOSTS):
        raise HTTPException(400, "Link မမှန်ပါ။ YouTube / TikTok / Facebook link ပဲ ထည့်ပေးပါ။ "
                                 "(Only YouTube, TikTok or Facebook links.)")
    proj = create_project(ProjectIn(name="Link video"))
    pid = proj["id"]
    def fn(job):
        import subprocess, sys
        job.update(progress=10, message="Link ကနေ video ဒေါင်းလုဒ် လုပ်နေပါတယ်")
        out_tmpl = str(pdir(pid) / "source.%(ext)s")
        cmd = [sys.executable, "-m", "yt_dlp", "--no-playlist", "--no-warnings",
               "-f", "bv*[height<=720]+ba/b[height<=720]/b",
               "--merge-output-format", "mp4", "-o", out_tmpl, url]
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=900)
        except subprocess.TimeoutExpired:
            raise ValueError("ဒေါင်းလုဒ် ကြာလွန်းလို့ ရပ်လိုက်ပါတယ်။ Video တိုတိုနဲ့ ထပ်စမ်းပါ။ (Download timed out.)")
        except Exception as e:
            raise ValueError(f"ဒေါင်းလုဒ် မရပါ။ ({e.__class__.__name__}) Video ကို ကိုယ်တိုင် upload လုပ်ပေးပါ။")
        files = [f for f in pdir(pid).glob("source.*")
                 if f.suffix.lower() in ALLOWED_EXT and f.stat().st_size > 0]
        if r.returncode != 0 or not files:
            tail = (r.stderr or "").strip().splitlines()
            hint = tail[-1][:160] if tail else ""
            raise ValueError("ဒီ link ကနေ ဒေါင်းလုဒ် မရပါ။ Platform က ပိတ်ထားတာ ဖြစ်နိုင်ပါတယ်။ "
                             "Video ကို ကိုယ်တိုင် upload လုပ်ပေးပါ။ " + hint)
        dst = files[0]
        if dst.stat().st_size > MAX_BYTES:
            dst.unlink(missing_ok=True)
            raise ValueError("Video ကြီးလွန်းပါတယ်။ တိုတိုလေး ဖြတ်ပြီး upload လုပ်ပေးပါ။")
        job.update(progress=85, message="Video စစ်နေပါတယ်")
        info = video.probe_video(str(dst))
        info["filename"] = dst.name
        q = load(pid)
        q.update(video_file=dst.name, video_info=info, status="Ready",
                 name=(info.get("filename") or "Link video")[:120])
        q.pop("last_error", None); save(q)
        video.make_thumbnail(str(dst), str(pdir(pid)/"thumb.jpg"))
        job.update(progress=100, message="ပြီးပါပြီ")
    job = run_job(pid, "import-link", fn)
    return {"project": public(load(pid)), "job": job}

class OneClickIn(BaseModel):
    voice: str = "Thiha"; speed: float = 1.3
    mode: str = "recap"; aspect: str = "9:16"
    subtitles: bool = True; original_audio: bool = True
@app.post("/api/projects/{pid}/oneclick")
def oneclick(pid: str, body: OneClickIn):
    """One button: audio -> script (Groq, else Gemini listens) -> voice -> subs -> MP4."""
    p = load(pid)
    if not p.get("video_file"): raise HTTPException(400, "Video အရင် ရွေးပေးပါ။ (Upload a video first.)")
    voice = body.voice if body.voice in ("Thiha", "Nilar") else "Thiha"
    speed = max(0.5, min(2.0, body.speed or 1.3))
    mode = body.mode if body.mode in ("recap", "translate") else "recap"
    aspect = body.aspect if body.aspect in ASPECT_SIZES else "9:16"
    def fn(job):
        script = generate_script(pid, mode=mode, job=job)
        # 3-5) voice -> subtitles -> render
        voice_subs_render(pid, script, voice, speed, aspect,
                          body.subtitles, body.original_audio, job)
    return run_job(pid, "oneclick", fn)


class RerenderIn(BaseModel):
    script: str; voice: str = "Thiha"; speed: float = 1.3
    aspect: str = "9:16"; subtitles: bool = True; original_audio: bool = True
    title: str = ""
@app.post("/api/projects/{pid}/rerender")
def rerender(pid: str, body: RerenderIn):
    """Editor: edited script -> new voice + subtitles + MP4 (no AI script step)."""
    p = load(pid)
    if not p.get("video_file"): raise HTTPException(400, "Video မရှိသေးပါ။ Recap အရင် ထုတ်ပါ။")
    script = ai.clean_narration(body.script or "")
    if len(script) < 10:
        raise HTTPException(400, "Script တိုလွန်းပါတယ်။ စာကြောင်းတွေ ဖြည့်ပေးပါ။ (Script too short.)")
    voice = body.voice if body.voice in ("Thiha", "Nilar") else "Thiha"
    speed = max(0.5, min(2.0, body.speed or 1.3))
    aspect = body.aspect if body.aspect in ASPECT_SIZES else "9:16"
    def fn(job):
        q = load(pid); q["script"] = script; q.pop("last_error", None); save(q)
        voice_subs_render(pid, script, voice, speed, aspect,
                          body.subtitles, body.original_audio, job)
        if (body.title or "").strip():
            try: thumbnail(pid, ThumbnailIn(title=body.title.strip()[:120], at_seconds=1.0))
            except Exception: log.warning("auto poster failed", exc_info=True)
            job.update(progress=100, message="ပြီးပါပြီ")
    return run_job(pid, "rerender", fn)

@app.post("/api/projects/{pid}/caption")
def caption(pid: str):
    p = load(pid)
    try:
        pack = ai.generate_caption_pack(p.get("script",""))
    except ai.AIError as e:
        raise HTTPException(400, str(e))
    q = load(pid); q["captions"] = pack["captions"]; q["suggested_title"] = pack["title"]; save(q)
    return pack

class ThumbnailIn(BaseModel):
    title: str = ""; at_seconds: float = 1.0; style: str = "gold"
@app.post("/api/projects/{pid}/thumbnail")
def thumbnail(pid: str, body: ThumbnailIn):
    """Poster PNG: video frame + gradient + big Burmese title (Pillow)."""
    p = load(pid)
    if not p.get("video_file"): raise HTTPException(400, "Video မရှိသေးပါ။ Recap အရင် ထုတ်ပါ။")
    title = (body.title or p.get("name") or "LYNN AI STORIES").strip()[:120]
    dur = (p.get("video_info") or {}).get("duration") or 0
    at = max(0.0, min(float(body.at_seconds or 1.0), max(0.0, dur - 0.1) if dur else 1e9))
    frame = pdir(pid)/"poster_frame.jpg"
    video._run(["ffmpeg","-y","-ss",str(at),"-i",str(pdir(pid)/p["video_file"]),
                "-frames:v","1","-q:v","2",str(frame)], timeout=120)
    try:
        from PIL import Image, ImageDraw, ImageFont, ImageFilter
    except ImportError:
        raise HTTPException(500, "Pillow မရှိပါ။ Server ပြန် deploy လုပ်ပေးပါ။ (Pillow missing.)")
    img = Image.open(frame).convert("RGB")
    W, H = 720, 1280
    scale = max(W/img.width, H/img.height)
    img = img.resize((int(img.width*scale)+1, int(img.height*scale)+1))
    x = (img.width - W)//2; y = (img.height - H)//2
    img = img.crop((x, y, x+W, y+H))
    # bottom gradient
    grad = Image.new("L", (1, H))
    for yy in range(H):
        grad.putpixel((0, yy), int(235 * max(0.0, (yy - H*0.45) / (H*0.55)) ** 1.4))
    black = Image.new("RGB", (W, H), (4, 26, 18))
    img = Image.composite(black, img, grad.resize((W, H)))
    d = ImageDraw.Draw(img)
    font_paths = ["/usr/share/fonts/truetype/noto/NotoSansMyanmar-Bold.ttf",
                  "/usr/share/fonts/truetype/noto/NotoSansMyanmar-Regular.ttf",
                  "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"]
    def font(size):
        for fp in font_paths:
            if Path(fp).exists():
                try: return ImageFont.truetype(fp, size)
                except Exception: pass
        return ImageFont.load_default()
    # wrap title by measured width, shrink to fit <=3 lines
    size = 64
    while size > 30:
        f = font(size); lines, cur = [], ""
        for w in title.split():
            t = (cur + " " + w).strip()
            if d.textlength(t, font=f) <= W - 72 or not cur: cur = t
            else: lines.append(cur); cur = w
        if cur: lines.append(cur)
        if len(lines) <= 3: break
        size -= 6
    f = font(size)
    lh = int(size * 1.45); ty = H - 70 - lh*len(lines)
    # gold rule above title
    d.rectangle([36, ty-26, 36+120, ty-18], fill=(212, 175, 55))
    for line in lines:
        tw = d.textlength(line, font=f)
        d.text(((W-tw)/2, ty), line, font=f, fill=(255, 255, 255),
               stroke_width=3, stroke_fill=(0, 0, 0))
        ty += lh
    # brand footer
    bf = font(30)
    for fp in ["/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
               "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"]:
        if Path(fp).exists():
            try: bf = ImageFont.truetype(fp, 30); break
            except Exception: pass
    brand = "LYNN AI STORIES"
    tw = d.textlength(brand, font=bf)
    d.text(((W-tw)/2, H-52), brand, font=bf, fill=(212, 175, 55),
           stroke_width=2, stroke_fill=(0, 0, 0))
    out = pdir(pid)/"poster.png"; img.save(out, "PNG")
    q = load(pid); q["poster_file"] = "poster.png"; q["poster_title"] = title; save(q)
    return {"ok": True, "poster": f"/api/projects/{pid}/media/poster"}

@app.get("/api/projects/{pid}/status")
def status(pid: str):
    load(pid)
    jobs = [{k:v for k,v in j.items() if not k.startswith("_")}
            for j in JOBS.values() if j["project_id"] == pid]
    return {"project": public(load(pid)), "jobs": sorted(jobs, key=lambda x: x["created_at"])}

@app.post("/api/jobs/{jid}/cancel")
def cancel(jid: str):
    job = JOBS.get(jid)
    if not job: raise HTTPException(404, "Job not found.")
    job["status"] = "cancelled"
    proc = job.get("_proc",{}).get("proc")
    if proc and proc.poll() is None: proc.kill()
    return {k:v for k,v in job.items() if not k.startswith("_")}

@app.get("/api/projects/{pid}/download")
def download(pid: str):
    p = load(pid); f = pdir(pid)/"export.mp4"
    if not f.exists(): raise HTTPException(404, "No export yet. Render first.")
    return FileResponse(f, media_type="video/mp4", filename=f"{p['name']}-recap.mp4")

class SettingsIn(BaseModel): audio_settings: dict | None = None; export_settings: dict | None = None
@app.put("/api/projects/{pid}/settings")
def settings(pid: str, body: SettingsIn):
    p = load(pid)
    if body.audio_settings: p["audio_settings"].update(body.audio_settings)
    if body.export_settings: p["export_settings"].update(body.export_settings)
    return public(save(p))

if FRONTEND.exists():
    app.mount("/", StaticFiles(directory=FRONTEND, html=True), name="frontend")
