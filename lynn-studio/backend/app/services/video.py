"""FFmpeg/FFprobe service. All subprocess calls use arg arrays, never shell."""
import json, os, re, subprocess, threading

class VideoError(Exception): pass

def _run(args, timeout=3600, proc_holder=None):
    try:
        p = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    except FileNotFoundError:
        raise VideoError("FFmpeg/FFprobe not found. Install FFmpeg and retry.")
    if proc_holder is not None: proc_holder["proc"] = p
    try:
        out, err = p.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        p.kill(); raise VideoError("Video processing timed out.")
    if p.returncode != 0:
        raise VideoError("FFmpeg failed: " + (err.strip().splitlines()[-1] if err.strip() else "unknown error"))
    return out, err

def probe_video(path):
    out, _ = _run(["ffprobe","-v","error","-print_format","json","-show_format","-show_streams",path], timeout=120)
    d = json.loads(out); fmt = d.get("format",{}); streams = d.get("streams",[])
    v = next((s for s in streams if s["codec_type"]=="video"), None)
    a = next((s for s in streams if s["codec_type"]=="audio"), None)
    if not v: raise VideoError("No video stream found. The file may be corrupted.")
    fps = 0
    try:
        n, dn = v.get("avg_frame_rate","0/1").split("/"); fps = round(int(n)/max(1,int(dn)),2)
    except Exception: pass
    w,h = int(v.get("width",0)), int(v.get("height",0))
    return {"filename":os.path.basename(path),"file_size":int(fmt.get("size",0) or 0),
      "duration":float(fmt.get("duration",0) or 0),"width":w,"height":h,"fps":fps,
      "video_codec":v.get("codec_name"),"audio_codec":a.get("codec_name") if a else None,
      "aspect_ratio":f"{w}:{h}" if w and h else None}

def probe_duration(path):
    """Duration of any media file (audio or video)."""
    out, _ = _run(["ffprobe","-v","error","-print_format","json","-show_format",path], timeout=120)
    return float(json.loads(out).get("format",{}).get("duration",0) or 0)

def extract_audio(src, dst):
    _run(["ffmpeg","-y","-i",src,"-vn","-ac","1","-ar","16000",dst]); return dst

def extract_audio_mp3(src, dst, bitrate="32k"):
    # Small upload for Whisper/Gemini: 16 kHz mono MP3 (~0.24 MB/min at 32k)
    _run(["ffmpeg","-y","-i",src,"-vn","-ac","1","-ar","16000","-b:a",bitrate,dst]); return dst

def make_thumbnail(src, dst, at=1.0):
    try: _run(["ffmpeg","-y","-ss",str(at),"-i",src,"-frames:v","1","-vf","scale=480:-2",dst], timeout=120)
    except VideoError: pass
    return dst if os.path.exists(dst) else None

def trim_video(src,dst,start,end):
    _run(["ffmpeg","-y","-ss",str(start),"-to",str(end),"-i",src,"-c","copy",dst]); return dst
cut_video = trim_video

def _esc_filter_path(p):  # escape for ffmpeg subtitles filter
    return p.replace("\\","/").replace(":","\\:").replace("'","\\'")

def render_final_video(src, dst, *, voice=None, bgm=None, srt=None, width=720, height=1280,
                       fps=30, trim_start=0, trim_end=None, orig_vol=0.10, voice_vol=1.0,
                       bgm_vol=0.15, sub_size=14, sub_pos="bottom", sub_bg=0.0,
                       progress_cb=None, proc_holder=None):
    """Render H.264+AAC MP4 with burned subtitles and mixed audio."""
    info = probe_video(src); dur = info["duration"]
    if trim_end: dur = min(dur, trim_end) - trim_start
    # Low-memory render for Render free tier (~512 MB): cap decode/filter/
    # encoder threads so x264 frame buffers cannot OOM-kill the service.
    args = ["ffmpeg","-y","-threads","2","-filter_threads","2",
            "-filter_complex_threads","2","-ss",str(trim_start)]
    if trim_end: args += ["-to",str(trim_end)]
    args += ["-i",src]
    idx = 1; voice_i = bgm_i = None
    if voice and os.path.exists(voice): args += ["-i",voice]; voice_i = idx; idx += 1
    if bgm and os.path.exists(bgm): args += ["-stream_loop","-1","-i",bgm]; bgm_i = idx; idx += 1
    vf = (f"scale={width}:{height}:force_original_aspect_ratio=increase,"
          f"crop={width}:{height},fps={fps}")
    if srt and os.path.exists(srt):
        align = {"bottom":2,"middle":5,"top":8}.get(sub_pos,2)
        style = (f"FontName=Noto Sans Myanmar,FontSize={sub_size},PrimaryColour=&HFFFFFF,"
                 f"OutlineColour=&H000000,Outline=1.5,Shadow=0,Alignment={align},MarginL=12,MarginR=12,MarginV=36,"
                 f"BackColour=&H{int(sub_bg*255):02X}000000,BorderStyle={3 if sub_bg>0 else 1}")
        vf += f",subtitles='{_esc_filter_path(os.path.abspath(srt))}':force_style='{style}'"
    fc = [f"[0:v]{vf}[v]"]
    labels = []
    if info["audio_codec"]:
        fc.append(f"[0:a]volume={orig_vol}[a0]"); labels.append("[a0]")
    if voice_i is not None:
        fc.append(f"[{voice_i}:a]volume={voice_vol},apad[a1]"); labels.append("[a1]")
    if bgm_i is not None:
        fc.append(f"[{bgm_i}:a]volume={bgm_vol}[a2]"); labels.append("[a2]")
    if labels:
        fc.append("".join(labels)+f"amix=inputs={len(labels)}:duration=first:dropout_transition=0[a]")
    else:
        fc.append("anullsrc=channel_layout=stereo:sample_rate=44100[a]")
    args += ["-filter_complex",";".join(fc),"-map","[v]","-map","[a]",
             "-t",str(max(0.1,dur)),"-c:v","libx264","-preset","ultrafast","-crf","23",
             "-x264-params","threads=2:lookahead-threads=1:rc-lookahead=10:sync-lookahead=0:ref=1:bframes=0",
             "-c:a","aac","-b:a","160k","-movflags","+faststart","-progress","pipe:2",dst]
    # stream progress
    try:
        p = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    except FileNotFoundError:
        raise VideoError("FFmpeg not found. Install FFmpeg and retry.")
    if proc_holder is not None: proc_holder["proc"] = p
    tail = []
    for line in p.stderr:
        tail.append(line.strip()); tail = tail[-30:]
        m = re.search(r"out_time_ms=(\d+)", line)
        if m and progress_cb and dur > 0:
            progress_cb(min(99, int(int(m.group(1))/1e6/dur*100)))
    p.wait()
    if p.returncode != 0:
        raise VideoError("Render failed: " + (tail[-1] if tail else "unknown error"))
    if progress_cb: progress_cb(100)
    return dst
