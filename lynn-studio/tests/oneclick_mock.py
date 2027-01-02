"""One Click pipeline test with mocked AI/TTS (no keys, no network).

Groq raises 403 -> Gemini-audio fallback script -> fake voice (sine mp3)
-> subtitles -> real FFmpeg render. Asserts export.mp4 720x1280 + Exported.
Run: .venv/bin/python tests/oneclick_mock.py
"""
import shutil, subprocess, sys, time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from app import main
from app.services import ai

# --- mocks ---
def groq_403(path):
    raise ai.AIError("Transcription error (403). Check GROQ_API_KEY/quota and retry.")
ai.transcribe_groq = groq_403
ai.recap_from_audio = lambda path, mode="recap", style="Cinematic": (
    "ဒီဇာတ်လမ်းက အစမှာတင် စိတ်ဝင်စားဖို့ ကောင်းနေပါတယ်\n"
    "မိန်းကလေးတစ်ယောက်က အမှန်တရားကို ရှာဖွေနေပါတယ်\n"
    "နောက်ဆုံးမှာ သူမ အောင်မြင်သွားပါတယ်")

class FakeTTS:
    def synthesize(self, text, voice, speed, out_path):
        subprocess.run(["ffmpeg", "-y", "-f", "lavfi", "-i",
                        "sine=frequency=440:duration=4", "-b:a", "64k", out_path],
                       check=True, capture_output=True)
        return out_path
main.tts.get_provider = lambda name="edge": FakeTTS()

# --- project with a generated 6s sample video (with audio) ---
proj = main.create_project(main.ProjectIn(name="oneclick-mock-test"))
pid = proj["id"]
try:
    src = main.pdir(pid) / "source.mp4"
    subprocess.run(["ffmpeg", "-y", "-f", "lavfi", "-i",
                    "testsrc=size=720x1280:rate=30:duration=6",
                    "-f", "lavfi", "-i", "sine=frequency=220:duration=6",
                    "-shortest", "-c:v", "libx264", "-c:a", "aac", str(src)],
                   check=True, capture_output=True)
    p = main.load(pid)
    p.update(video_file="source.mp4",
             video_info=main.video.probe_video(str(src)), status="Ready")
    main.save(p)

    job = main.oneclick(pid, main.OneClickIn(voice="Thiha", speed=1.3))
    for _ in range(120):
        j = main.JOBS[job["job_id"]]
        if j["status"] in ("completed", "failed", "cancelled"):
            break
        time.sleep(0.5)
    print("job:", j["status"], j["progress"], j["message"])
    assert j["status"] == "completed", j["message"]

    p = main.load(pid)
    assert p["status"] == "Exported", p["status"]
    assert "မိန်းကလေး" in p["script"]
    assert len(p["subtitles"]) >= 3, p["subtitles"]  # long lines split into cues
    export = main.pdir(pid) / "export.mp4"
    assert export.exists() and export.stat().st_size > 0
    info = main.video.probe_video(str(export))
    print("export:", info["width"], "x", info["height"],
          round(info["duration"], 1), "s", export.stat().st_size, "bytes")
    assert (info["width"], info["height"]) == (720, 1280)
    assert info["duration"] <= 4.6, "trimmed to narration length"
    # --- rerender with edited script (Editor flow) ---
    job = main.rerender(pid, main.RerenderIn(
        script="ပြင်ထားတဲ့ စာကြောင်း တစ်ကြောင်းပါ\nနောက်တစ်ကြောင်းလည်း ပါပါတယ်",
        voice="Nilar", speed=1.3, aspect="1:1"))
    for _ in range(120):
        j = main.JOBS[job["job_id"]]
        if j["status"] in ("completed", "failed", "cancelled"):
            break
        time.sleep(0.5)
    print("rerender:", j["status"], j["message"])
    assert j["status"] == "completed", j["message"]
    info = main.video.probe_video(str(export))
    assert (info["width"], info["height"]) == (720, 720), info
    assert "ပြင်ထားတဲ့" in main.load(pid)["script"]

    # --- thumbnail poster PNG ---
    out = main.thumbnail(pid, main.ThumbnailIn(title="သူမရဲ့ လျှို့ဝှက်ချက်", at_seconds=1.0))
    poster = main.pdir(pid) / "poster.png"
    assert out["ok"] and poster.exists() and poster.stat().st_size > 1000
    from PIL import Image
    assert Image.open(poster).size == (720, 1280)
    print("poster:", poster.stat().st_size, "bytes")


    # --- script-only AI (Groq 403 -> Gemini audio mock) + Pro ---
    job = main.script_only(pid, main.ScriptOnlyIn(mode="ai", style="recap"))
    for _ in range(120):
        j = main.JOBS[job["job_id"]]
        if j["status"] in ("completed", "failed", "cancelled"): break
        time.sleep(0.5)
    print("script-only ai:", j["status"], j["message"])
    assert j["status"] == "completed", j["message"]
    assert "မိန်းကလေး" in main.load(pid)["script"]
    job = main.script_only(pid, main.ScriptOnlyIn(
        mode="pro", script="ကိုယ်ပိုင် စာကြောင်း တစ်ကြောင်းပါ\nနောက်တစ်ကြောင်းပါ"))
    for _ in range(60):
        j = main.JOBS[job["job_id"]]
        if j["status"] in ("completed", "failed", "cancelled"): break
        time.sleep(0.5)
    assert j["status"] == "completed", j["message"]
    assert "ကိုယ်ပိုင်" in main.load(pid)["script"]
    print("script-only pro OK")
    # validation: pro without script, bad mode
    for body in [main.ScriptOnlyIn(mode="pro", script=""),
                 main.ScriptOnlyIn(mode="nope")]:
        try:
            main.script_only(pid, body); raise AssertionError("should 400")
        except main.HTTPException as e:
            assert e.status_code == 400
    # --- import-link validation (no network) ---
    for bad in ["", "not-a-url", "https://example.com/video", "ftp://youtube.com/x"]:
        try:
            main.import_link(main.ImportLinkIn(url=bad)); raise AssertionError("should 400")
        except main.HTTPException as e:
            assert e.status_code == 400, (bad, e.detail)
    print("import-link validation OK")
    # --- caption pack: title + captions (mocked Gemini) ---
    _orig_gemini_text = ai.gemini_text
    ai.gemini_text = lambda prompt: ("TITLE: သူမရဲ့ လျှို့ဝှက်ချက်\n"
        "1. ဒီဇာတ်လမ်းရဲ့ အဆုံးကို ကြည့်လိုက်ပါ #movierecap #fyp\n"
        "2. သူမ ဘာကို ဖုံးကွယ်ထားတာလဲ #recap #fyp\n"
        "3. နောက်ဆုံးအခန်းက အံ့ဩစရာပါ #movie #fyp")
    pack = main.caption(pid)
    assert pack["title"] and len(pack["captions"]) == 3, pack
    print("caption pack OK:", pack["title"])

    ai.gemini_text = _orig_gemini_text
    # --- caption without Gemini key: clear error ---
    import os
    saved = os.environ.pop("GEMINI_API_KEY", None)
    try:
        try:
            main.caption(pid)
            raise AssertionError("caption should fail without key")
        except main.HTTPException as e:
            assert "GEMINI_API_KEY" in e.detail, e.detail
            print("caption no-key error OK:", e.detail[:60])
    finally:
        if saved: os.environ["GEMINI_API_KEY"] = saved
    print("ONECLICK MOCK TEST PASSED")
finally:
    shutil.rmtree(main.pdir(pid), ignore_errors=True)
    (main.STORAGE / "exports" / f"{pid}.mp4").unlink(missing_ok=True)
