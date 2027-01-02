# LYNN STUDIO — Burmese Movie Recap Studio

Upload movie → transcript → Burmese recap script → script edit → Burmese
voiceover → SRT subtitles → timeline/trim → final MP4 export.
Dark cinematic UI, emerald/gold, mobile responsive, works from Android browser.

## Stack choice
Backend: Python 3.12 + FastAPI + FFmpeg/FFprobe. Frontend: lean vanilla
HTML/CSS/JS single-page app served by FastAPI (chosen over React/Vite for
reliability and zero build step in this environment; same UI/workflow).
Storage: local filesystem, `storage/projects/<id>/project.json` (autosave).

## Requirements
- Python 3.12+, FFmpeg + FFprobe on PATH
- Internet for Edge TTS / Gemini / Groq (optional, see keys)

## Run (development / production, same command)
```sh
cd lynn-studio
cp .env.example .env        # fill keys if you have them (optional)
./scripts/run.sh            # creates .venv, installs deps, starts server
# open http://127.0.0.1:8000
```
Manual equivalent:
```sh
python3 -m venv .venv
.venv/bin/pip install -r backend/requirements.txt
.venv/bin/uvicorn app.main:app --app-dir backend --host 0.0.0.0 --port 8000
```

## Docker
```sh
cp .env.example .env
docker compose up --build   # http://127.0.0.1:8000, storage persisted via volume
```

## Environment variables (.env, server-side only)
| Var | Purpose |
|---|---|
| `GEMINI_API_KEY` | Burmese recap generation (optional) |
| `GEMINI_MODEL` | default `gemini-2.5-flash` |
| `GROQ_API_KEY` | Whisper transcription (optional) |
| `MAX_UPLOAD_MB` | upload cap, default 2048 |

Keys are never sent to the frontend and never logged. **Without keys the
full pipeline still works**: enter transcript/script manually, then
voiceover (free Edge Thiha/Nilar), subtitles and rendering all work.

## TTS
Modular `TTSProvider` (`backend/app/services/tts.py`). Default provider:
Microsoft Edge neural voices `my-MM-ThihaNeural` / `my-MM-NilarNeural`
via the `edge-tts` package, speed adjustable. Add providers by
implementing `synthesize(text, voice, speed, out_path)`.

## How to use
1. Dashboard → New Project.
2. Video → drag-drop MP4/MOV/MKV/AVI/WEBM (progress + cancel). FFprobe
   metadata and thumbnail are extracted automatically.
3. Transcript → Transcribe (Groq) or add/edit/split/merge segments manually.
4. Recap Script → pick style (Cinematic, Fast Viral, Emotional, Mystery,
   Action, Romance, Revenge, Documentary), intensity, length →
   Generate/Regenerate/Improve/Shorten/Expand/More Dramatic/More
   Conversational. Editor autosaves; counts + estimated duration shown.
   Narration rules: Myanmar Unicode, complete sentences, no punctuation.
5. Voiceover → Thiha/Nilar, speed, generate, preview. Mix: original 10%,
   voiceover 100%, optional BGM upload + volume.
6. Subtitles → generate SRT from script, edit/split/merge cues, style
   (size/position/background, live preview on video), download SRT.
7. Timeline → VIDEO/VOICEOVER/SUBTITLE/BGM tracks, click to seek, set trim.
8. Export → 720p/1080p, 16:9 / 9:16 / 1:1, 24/25/30/60 fps, burn
   subtitles, real FFmpeg progress, cancel/retry, download MP4
   (H.264 + AAC). Original video is never overwritten.

## API
`GET /api/health` · `POST/GET /api/projects` · `GET/DELETE /api/projects/{id}` ·
`POST /api/projects/{id}/upload` · `GET .../video-info` ·
`POST .../extract-audio` · `POST .../transcribe` · `PUT .../transcript` ·
`POST/PUT .../recap` · `POST .../voiceover` · `POST/PUT .../subtitles` ·
`GET .../subtitles.srt` · `POST .../bgm` · `POST .../render` ·
`GET .../status` · `POST /api/jobs/{id}/cancel` · `GET .../download`
Long work runs as background jobs (queued/processing/completed/failed/cancelled).

## Tests
```sh
.venv/bin/uvicorn app.main:app --app-dir backend --port 8000 &
.venv/bin/python tests/smoke.py   # create→upload→probe→script→SRT→voice→render→download
```

## Limitations
- Single-user local app; jobs are in-memory (project data persists on disk).
- Subtitle timing from script is proportional unless cues are hand-timed.
- Edge TTS/Gemini/Groq need internet; in sandboxed networks Edge TTS may
  fail with an SSL error — the app reports it clearly and other steps work.
- Render is CPU FFmpeg (veryfast preset); long movies take real time.
