import asyncio
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse

APP_DIR = Path('/app')
TMP_DIR = APP_DIR / 'tmp'
TMP_DIR.mkdir(parents=True, exist_ok=True)
MODEL_ID = 'ai4bharat/IndicF5'
MODEL: Any = None
MODEL_LOCK = asyncio.Lock()
app = FastAPI(title='MecoPay Video Renderer', docs_url=None, redoc_url=None)


def run_command(args: list[str], timeout: int = 3600) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(args, check=True, capture_output=True, text=True, timeout=timeout)
    except subprocess.CalledProcessError as exc:
        details = (exc.stderr or exc.stdout or 'process failed')[-1200:]
        raise RuntimeError(details) from exc
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f'process timed out after {timeout} seconds') from exc


@app.get('/health')
async def health():
    return {'ok': True, 'service': 'mecopay-video-renderer'}


@app.post('/extract-reference')
async def extract_reference(request: Request):
    source_path = TMP_DIR / 'voice-reference-source.bin'
    sample_path = TMP_DIR / 'voice-reference-prompt.wav'
    written = 0
    max_bytes = 3 * 1024 * 1024 * 1024
    with source_path.open('wb') as destination:
        async for chunk in request.stream():
            written += len(chunk)
            if written > max_bytes:
                raise HTTPException(status_code=413, detail='Reference video exceeds the 3 GiB processing limit.')
            destination.write(chunk)
    if written == 0:
        raise HTTPException(status_code=400, detail='Reference video body is empty.')

    duration_result = run_command([
        'ffprobe', '-v', 'error', '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1', str(source_path),
    ], timeout=120)
    try:
        total_duration = float(duration_result.stdout.strip())
    except ValueError as exc:
        raise HTTPException(status_code=422, detail='Could not read reference video duration.') from exc

    detection = run_command([
        'ffmpeg', '-hide_banner', '-nostats', '-i', str(source_path), '-vn',
        '-af', 'silencedetect=noise=-36dB:d=0.45', '-f', 'null', '-',
    ], timeout=2 * 60 * 60)
    log = detection.stderr or ''
    silence_starts = [float(x) for x in re.findall(r'silence_start:\s*([0-9.]+)', log)]
    silence_ends = [float(x) for x in re.findall(r'silence_end:\s*([0-9.]+)', log)]
    speech: list[tuple[float, float]] = []
    cursor = 0.0
    end_cursor = 0
    for start in silence_starts:
        if start - cursor >= 5.0:
            speech.append((cursor, start))
        while end_cursor < len(silence_ends) and silence_ends[end_cursor] < start:
            end_cursor += 1
        if end_cursor < len(silence_ends):
            cursor = silence_ends[end_cursor]
            end_cursor += 1
        else:
            cursor = start
    if total_duration - cursor >= 5.0:
        speech.append((cursor, total_duration))
    speech = [interval for interval in speech if interval[1] - interval[0] >= 5.0]
    if speech:
        # Prefer a clean sustained speech segment, but keep the reference prompt short.
        start, end = max(speech, key=lambda interval: interval[1] - interval[0])
        start = min(max(0.0, start + 0.3), max(0.0, end - 5.0))
        sample_seconds = min(15.0, end - start)
    else:
        start = max(0.0, min(10.0, total_duration - 5.0))
        sample_seconds = min(12.0, total_duration)

    run_command([
        'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-ss', f'{start:.3f}',
        '-i', str(source_path), '-vn', '-ac', '1', '-ar', '24000',
        '-t', f'{sample_seconds:.3f}', '-c:a', 'pcm_s16le', str(sample_path),
    ], timeout=300)
    if not sample_path.exists() or sample_path.stat().st_size < 4096:
        raise HTTPException(status_code=422, detail='Could not extract a clear speech segment from the reference video.')
    return FileResponse(sample_path, media_type='audio/wav', filename='voice-reference-prompt.wav')


def load_model():
    global MODEL
    if MODEL is not None:
        return MODEL
    token = os.environ.get('INDICF5_HF_TOKEN', '').strip()
    if not token:
        raise RuntimeError('Cloudflare secret INDICF5_HF_TOKEN is required after accepting the model access terms.')
    try:
        import torch
        from transformers import AutoModel
        torch.set_num_threads(max(1, min(4, os.cpu_count() or 1)))
        MODEL = AutoModel.from_pretrained(MODEL_ID, trust_remote_code=True, token=token)
        MODEL.eval()
        return MODEL
    except Exception as exc:
        raise RuntimeError(f'IndicF5 model could not be loaded. Confirm Hugging Face access and token. ({type(exc).__name__})') from exc


def split_text(text: str, max_chars: int = 320) -> list[str]:
    cleaned = re.sub(r'\s+', ' ', text).strip()
    sentences = re.split(r'(?<=[।!?])\s+', cleaned)
    chunks: list[str] = []
    current = ''
    for sentence in sentences:
        sentence = sentence.strip()
        if not sentence:
            continue
        while len(sentence) > max_chars:
            cut = sentence.rfind(' ', 0, max_chars)
            if cut < 80:
                cut = max_chars
            part, sentence = sentence[:cut].strip(), sentence[cut:].strip()
            if current:
                chunks.append(current)
                current = ''
            if part:
                chunks.append(part)
        if not current:
            current = sentence
        elif len(current) + len(sentence) + 1 <= max_chars:
            current += ' ' + sentence
        else:
            chunks.append(current)
            current = sentence
    if current:
        chunks.append(current)
    return chunks


def to_float_audio(audio: Any) -> np.ndarray:
    if hasattr(audio, 'detach'):
        audio = audio.detach().cpu().numpy()
    result = np.asarray(audio).squeeze()
    if result.ndim > 1:
        result = result.reshape(-1)
    if result.dtype == np.int16:
        result = result.astype(np.float32) / 32768.0
    else:
        result = result.astype(np.float32)
    if result.size == 0:
        raise RuntimeError('IndicF5 returned an empty audio segment.')
    return np.clip(result, -1.0, 1.0)


def synthesize(narration: str, reference_path: Path, reference_text: str, output_path: Path) -> float:
    model = load_model()
    chunks = split_text(narration)
    if not chunks:
        raise RuntimeError('The generated narration is empty.')
    import torch
    silence = np.zeros(int(0.28 * 24000), dtype=np.float32)
    audio_parts: list[np.ndarray] = []
    for index, text in enumerate(chunks):
        with torch.inference_mode():
            generated = model(text, ref_audio_path=str(reference_path), ref_text=reference_text)
        audio_parts.append(to_float_audio(generated))
        if index < len(chunks) - 1:
            audio_parts.append(silence)
    full_audio = np.concatenate(audio_parts)
    sf.write(str(output_path), full_audio, 24000, subtype='PCM_16')
    return float(len(full_audio) / 24000)


@app.post('/render')
async def render(request: Request):
    if not os.environ.get('INDICF5_HF_TOKEN', '').strip():
        raise HTTPException(status_code=503, detail='INDICF5_HF_TOKEN secret is not configured.')
    form = await request.form()
    plan_file = form.get('plan')
    reference_file = form.get('referenceAudio')
    reference_transcript = str(form.get('referenceTranscript') or '').strip()
    if plan_file is None or reference_file is None or not reference_transcript:
        raise HTTPException(status_code=400, detail='Plan, reference audio, and reference transcript are required.')
    try:
        plan = json.loads((await plan_file.read()).decode('utf-8'))
    except Exception as exc:
        raise HTTPException(status_code=400, detail='Generated video plan is not valid JSON.') from exc
    narration = str(plan.get('narration') or '').strip()
    scenes = plan.get('scenes')
    if not narration or not isinstance(scenes, list) or not scenes:
        raise HTTPException(status_code=400, detail='Video plan needs narration and scenes.')

    job_dir = Path(tempfile.mkdtemp(prefix='render-', dir=TMP_DIR))
    reference_path = job_dir / 'voice-reference.wav'
    reference_path.write_bytes(await reference_file.read())
    audio_path = job_dir / 'narration.wav'
    output_path = job_dir / 'final.mp4'
    try:
        await asyncio.to_thread(synthesize, narration, reference_path, reference_transcript, audio_path)
        narration_duration_result = await asyncio.to_thread(run_command, [
            'ffprobe', '-v', 'error', '-show_entries', 'format=duration',
            '-of', 'default=noprint_wrappers=1:nokey=1', str(audio_path),
        ], 120)
        narration_duration = float(narration_duration_result.stdout.strip())
        if narration_duration <= 0:
            raise RuntimeError('Synthesized narration has no measurable duration.')
        render_input = {
            'title': str(plan.get('title') or ''),
            'scenes': scenes,
            'durationInFrames': int(round(narration_duration * 30)),
            'audioPath': str(audio_path),
            'outputPath': str(output_path),
            'publicDir': str(APP_DIR / 'remotion' / 'public'),
        }
        render_config_path = job_dir / 'render-config.json'
        render_config_path.write_text(json.dumps(render_input, ensure_ascii=False), encoding='utf-8')
        await asyncio.to_thread(run_command, ['node', str(APP_DIR / 'render_video.cjs'), str(render_config_path)], 12 * 60 * 60)
        if not output_path.exists() or output_path.stat().st_size < 1024:
            raise RuntimeError('Remotion produced no MP4 file.')
        return FileResponse(output_path, media_type='video/mp4', filename='video.mp4')
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f'Video rendering failed: {str(exc)[:700]}') from exc
