"""End-to-end smoke test against a running server (default :8000)."""
import json, subprocess, sys, time, urllib.request, uuid, os
BASE = os.environ.get("BASE", "http://127.0.0.1:8000")
def call(path, method="GET", body=None):
    req = urllib.request.Request(BASE+path, method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Content-Type":"application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read().decode())
def wait_job(pid, jid):
    for _ in range(240):
        st = call(f"/api/projects/{pid}/status")
        job = next(j for j in st["jobs"] if j["job_id"] == jid)
        if job["status"] in ("completed","failed","cancelled"):
            assert job["status"] == "completed", f"job failed: {job['message']}"
            return st
        time.sleep(1)
    raise AssertionError("job timeout")

# 1 health + project
h = call("/api/health"); assert h["ok"] and h["ffmpeg"], h; print("health", h)
p = call("/api/projects", "POST", {"name":"Smoke Test"}); pid = p["id"]; print("project", pid)
# 2 generate test video with audio
subprocess.run(["ffmpeg","-y","-f","lavfi","-i","testsrc2=size=720x1280:rate=30:duration=8",
  "-f","lavfi","-i","sine=frequency=440:duration=8","-c:v","libx264","-c:a","aac",
  "-shortest","/tmp/lynn-test.mp4"], check=True, capture_output=True)
# 3 upload (multipart)
b = uuid.uuid4().hex; data = open("/tmp/lynn-test.mp4","rb").read()
body = (f"--{b}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"test.mp4\"\r\n"
        f"Content-Type: video/mp4\r\n\r\n").encode()+data+f"\r\n--{b}--\r\n".encode()
req = urllib.request.Request(BASE+f"/api/projects/{pid}/upload", data=body, method="POST",
    headers={"Content-Type":f"multipart/form-data; boundary={b}"})
p = json.loads(urllib.request.urlopen(req, timeout=120).read())
print("video_info", p["video_info"]); assert p["video_info"]["width"] == 720
# 4 manual transcript + script (no AI keys needed)
call(f"/api/projects/{pid}/transcript","PUT",{"segments":[{"start":0,"end":4,"text":"hello story","speaker":"A"}]})
script = "အမေက ဖယောင်းကို အရည်ပျော်အောင် ကျိုနေပါတယ်\nပြီးတော့ သမီးလေးရဲ့ မျက်နှာမှာ သုတ်ပေးလိုက်ပါတယ်"
call(f"/api/projects/{pid}/recap","PUT",{"script":script}); print("script saved")
# 5 subtitles + SRT
p = call(f"/api/projects/{pid}/subtitles","POST"); assert len(p["subtitles"]) == 2
srt = urllib.request.urlopen(BASE+f"/api/projects/{pid}/subtitles.srt").read().decode()
assert "-->" in srt; print("srt ok:\n"+srt)
# 6 voiceover (Edge TTS, network) — non-fatal if offline
try:
    job = call(f"/api/projects/{pid}/voiceover","POST",{"voice":"Thiha","speed":1.3,"volume":100})
    wait_job(pid, job["job_id"]); print("voiceover OK")
except Exception as e:
    print("voiceover SKIPPED/FAILED (network?):", e)
# 7 render + download
job = call(f"/api/projects/{pid}/render","POST",
           {"resolution":"720p","aspect":"9:16","fps":30,"burn_subtitles":True})
st = wait_job(pid, job["job_id"]); print("render OK", st["project"]["status"])
out = urllib.request.urlopen(BASE+f"/api/projects/{pid}/download", timeout=120).read()
open("/tmp/lynn-export.mp4","wb").write(out)
probe = subprocess.run(["ffprobe","-v","error","-show_entries","stream=codec_name,width,height",
  "-of","csv","/tmp/lynn-export.mp4"], capture_output=True, text=True).stdout
print("export bytes", len(out), probe)
assert len(out) > 10000 and "720,1280" in probe
print("SMOKE TEST PASSED")
