from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

ROOT = Path('/app')
JOBS = ROOT / 'jobs'
PORT = 8080
JOBS.mkdir(parents=True, exist_ok=True)
STATUSES: dict[str, dict[str, Any]] = {}
LOCK = threading.Lock()


def run(command: list[str], *, timeout: int = 3600, cwd: str | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(command, check=True, capture_output=True, text=True, timeout=timeout, cwd=cwd)


def safe_id(value: str) -> str:
    if not re.fullmatch(r'[0-9a-f-]{36}', value):
        raise ValueError('Invalid job ID')
    return value


def update(job_id: str, **values: Any) -> None:
    with LOCK:
        STATUSES.setdefault(job_id, {'status': 'queued', 'progress': 0})
        STATUSES[job_id].update(values, updatedAt=time.time())


def extract_reference_audio(source: Path, destination: Path) -> None:
    run([
        'ffmpeg', '-y', '-i', str(source), '-vn', '-ac', '1', '-ar', '24000',
        '-t', '15', '-af', 'silenceremove=start_periods=1:start_duration=0.15:start_threshold=-45dB',
        str(destination),
    ], timeout=300)


def load_bangla_model():
    from chatterbox.models.t3.t3 import T3
    from chatterbox.tts import ChatterboxTTS
    from huggingface_hub import hf_hub_download
    from safetensors.torch import load_file

    cache = Path(os.environ.get('HF_HOME', '/opt/model-cache')) / 'bangla-chatterbox'
    cache.mkdir(parents=True, exist_ok=True)
    base = cache / 'pretrained_models'
    base.mkdir(exist_ok=True)
    for filename in ('ve.safetensors', 't3_cfg.safetensors', 's3gen.safetensors', 'conds.pt'):
        target = base / filename
        if not target.exists():
            downloaded = hf_hub_download('ResembleAI/chatterbox', filename=filename, local_dir=str(base))
            if Path(downloaded) != target: shutil.copy2(downloaded, target)
    model_repo = os.environ.get('BANGLA_TTS_MODEL', 'EMTIAZZ/bangladeshi-bangla-tts-chatterbox-888k')
    hf_hub_download(model_repo, filename='tokenizer.json', local_dir=str(base))
    weights = hf_hub_download(model_repo, filename='t3_bangla_888k.safetensors', local_dir=str(cache))
    tts = ChatterboxTTS.from_local(str(base), device='cpu')
    tts.t3.hp.text_tokens_dict_size = 4240
    new_t3 = T3(hp=tts.t3.hp)
    state = load_file(weights, device='cpu')
    if any(key.startswith('t3.') for key in state): state = {key[3:]: value for key, value in state.items() if key.startswith('t3.')}
    new_t3.load_state_dict(state, strict=True)
    tts.t3 = new_t3
    return tts


def synthesize_and_render(job_id: str, job_dir: Path, storyboard: dict[str, Any]) -> None:
    try:
        update(job_id, status='running', stage='Preparing the reference voice', progress=5)
        reference = job_dir / 'reference.bin'
        ref_wav = job_dir / 'voice-reference.wav'
        extract_reference_audio(reference, ref_wav)

        language = str(storyboard.get('language') or 'English').lower()
        language_aliases = {
            'arabic': 'ar', 'ar': 'ar', 'danish': 'da', 'da': 'da', 'german': 'de', 'de': 'de',
            'greek': 'el', 'el': 'el', 'english': 'en', 'en-us': 'en', 'en': 'en', 'spanish': 'es', 'es': 'es',
            'finnish': 'fi', 'fi': 'fi', 'french': 'fr', 'fr': 'fr', 'hebrew': 'he', 'he': 'he',
            'hindi': 'hi', 'hi': 'hi', 'italian': 'it', 'it': 'it', 'japanese': 'ja', 'ja': 'ja',
            'korean': 'ko', 'ko': 'ko', 'malay': 'ms', 'ms': 'ms', 'dutch': 'nl', 'nl': 'nl',
            'norwegian': 'no', 'no': 'no', 'polish': 'pl', 'pl': 'pl', 'portuguese': 'pt', 'pt': 'pt',
            'russian': 'ru', 'ru': 'ru', 'swedish': 'sv', 'sv': 'sv', 'swahili': 'sw', 'sw': 'sw',
            'turkish': 'tr', 'tr': 'tr', 'chinese': 'zh', 'zh': 'zh',
        }
        language_id = language_aliases.get(language)
        is_bangla = language in ('bn', 'bn-bd', 'bengali', 'bangla') or any('\u0980' <= char <= '\u09ff' for scene in storyboard.get('scenes', []) for char in str(scene.get('narration') or ''))
        if language_id is None and not is_bangla:
            raise RuntimeError(
                f"Chatterbox's current open-source multilingual model does not declare '{language}' as supported. "
                'Choose a supported language or replace the TTS engine before retrying.'
            )

        update(job_id, stage='Generating cloned narration', progress=12)
        import soundfile as sf
        import torch
        from chatterbox.mtl_tts import ChatterboxMultilingualTTS

        model = load_bangla_model() if is_bangla else ChatterboxMultilingualTTS.from_pretrained(device='cpu', t3_model='v3')
        scene_audio: list[Path] = []
        scene_props: list[dict[str, Any]] = []
        if not is_bangla: model.prepare_conditionals(str(ref_wav))
        for index, scene in enumerate(storyboard.get('scenes', [])):
            narration = str(scene.get('narration') or '').strip()
            if not narration:
                continue
            update(job_id, stage=f'Generating narration segment {index + 1}', progress=min(15 + int(index / max(1, len(storyboard['scenes'])) * 35), 48))
            emphasis = min(0.8, max(0.2, float(scene.get('exaggeration', 0.5))))
            pace = min(1.25, max(0.75, float(scene.get('pace', 1.0))))
            if is_bangla:
                generated = model.generate(text=narration, audio_prompt_path=str(ref_wav), exaggeration=emphasis, cfg_weight=0.5, temperature=0.3, repetition_penalty=1.2, min_new_tokens=150)
            else:
                generated = model.generate(narration, language_id=language_id, exaggeration=emphasis)
            raw_chunk = job_dir / f'narration-raw-{index:04d}.wav'
            chunk = job_dir / f'narration-{index:04d}.wav'
            audio = generated.detach().cpu().squeeze().numpy()
            sf.write(str(raw_chunk), audio, model.sr)
            run(['ffmpeg', '-y', '-i', str(raw_chunk), '-af', f'atempo={pace:.3f}', str(chunk)], timeout=300)
            raw_chunk.unlink(missing_ok=True)
            scene_audio.append(chunk)
            scene_props.append(scene)
        del model
        if not scene_audio:
            raise RuntimeError('The storyboard contains no narration segments.')
        if hasattr(torch, 'cuda'):
            torch.cuda.empty_cache()

        update(job_id, stage='Combining narration and timing scenes', progress=52)
        concat_file = job_dir / 'audio-list.txt'
        concat_file.write_text(''.join(f"file '{p.as_posix()}'\n" for p in scene_audio), encoding='utf-8')
        narration_wav = job_dir / 'narration.wav'
        run(['ffmpeg', '-y', '-f', 'concat', '-safe', '0', '-i', str(concat_file), '-ac', '1', '-ar', '48000', str(narration_wav)], timeout=900)
        probe = json.loads(run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'json', str(narration_wav)]).stdout)
        duration_seconds = float(probe['format']['duration'])

        update(job_id, stage='Rendering animated scenes with Remotion', progress=60)
        public_dir = ROOT / 'renderer' / 'public'
        public_dir.mkdir(parents=True, exist_ok=True)
        render_public = job_dir / 'public'
        render_public.mkdir(exist_ok=True)
        shutil.copy2(narration_wav, render_public / 'narration.wav')
        image_dir = job_dir / 'images'
        image_dir.mkdir(exist_ok=True)
        image_files = sorted(image_dir.glob('*'))
        for image_path in image_files:
            shutil.copy2(image_path, render_public / image_path.name)
        durations = []
        remaining_frames = int(duration_seconds * 30)
        for i, audio_path in enumerate(scene_audio):
            detail = json.loads(run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'json', str(audio_path)]).stdout)
            frames = max(30, round(float(detail['format']['duration']) * 30))
            durations.append(frames)
            remaining_frames -= frames
        if durations and remaining_frames > 0:
            durations[-1] += remaining_frames
        props = {
            'title': storyboard.get('title', 'Video Maker'),
            'description': storyboard.get('description', ''),
            'aspectRatio': str(storyboard.get('aspectRatio') or '9:16'),
            'scenes': scene_props,
            'sceneDurations': durations,
            'durationInFrames': max(30, int(duration_seconds * 30)),
            'audioFile': 'narration.wav',
            'images': [path.name for path in image_files],
        }
        props_file = job_dir / 'props.json'
        props_file.write_text(json.dumps(props, ensure_ascii=False), encoding='utf-8')
        out_path = job_dir / 'video.mp4'
        env = os.environ.copy()
        env['VIDEO_JOB_PUBLIC_DIR'] = str(render_public)
        proc = subprocess.run(
            ['node', '/app/renderer/render.mjs', str(props_file), str(out_path)],
            check=True, capture_output=True, text=True, timeout=3 * 60 * 60, cwd='/app/renderer', env=env,
        )
        if not out_path.exists() or out_path.stat().st_size < 1024:
            raise RuntimeError('The renderer exited without producing a valid MP4.')
        update(job_id, status='complete', stage='Video rendered', progress=100, output=str(out_path), size=out_path.stat().st_size)
    except Exception as error:
        update(job_id, status='failed', stage='Generation failed', error=str(error)[:1200])


class Handler(BaseHTTPRequestHandler):
    server_version = 'VideoMakerRenderer/1.0'
    MAX_REFERENCE_BYTES = 512 * 1024 * 1024

    def log_message(self, format: str, *args: Any) -> None:
        # Avoid logging request headers or any submitted prompt/secret.
        print(f'{self.log_date_time_string()} {self.command} {self.path.split("?")[0]}')

    def respond(self, status: int, data: Any, content_type: str = 'application/json') -> None:
        body = data if isinstance(data, bytes) else json.dumps(data, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def read_body(self, limit: int = 1_000_000_000) -> bytes:
        length = int(self.headers.get('Content-Length', '0'))
        if length <= 0 or length > limit:
            raise ValueError('Invalid or oversized request body')
        return self.rfile.read(length)

    def do_GET(self) -> None:
        path = urllib.parse.urlparse(self.path).path
        if path == '/health':
            return self.respond(200, {'ok': True})
        match = re.fullmatch(r'/jobs/([0-9a-f-]{36})/status', path)
        if match:
            job_id = match.group(1)
            with LOCK:
                state = dict(STATUSES.get(job_id, {'status': 'unknown'}))
            state.pop('output', None)
            return self.respond(200, state)
        match = re.fullmatch(r'/jobs/([0-9a-f-]{36})/video', path)
        if match:
            job_id = match.group(1)
            out = JOBS / job_id / 'video.mp4'
            if not out.exists():
                return self.respond(404, {'error': 'Video is not ready'})
            size = out.stat().st_size
            self.send_response(200)
            self.send_header('Content-Type', 'video/mp4')
            self.send_header('Content-Length', str(size))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            with out.open('rb') as stream:
                shutil.copyfileobj(stream, self.wfile, length=1024 * 1024)
            return
        self.respond(404, {'error': 'Not found'})

    def do_POST(self) -> None:
        path = urllib.parse.urlparse(self.path).path
        if path == '/extract-blueprint':
            try:
                raw = self.read_body(40 * 1024 * 1024)
                content_type = self.headers.get('Content-Type', '')
                if 'pdf' in content_type or raw.startswith(b'%PDF'):
                    pdf = JOBS / f'blueprint-{int(time.time() * 1000)}.pdf'
                    pdf.write_bytes(raw)
                    text = run(['pdftotext', '-layout', str(pdf), '-'], timeout=120).stdout
                    pdf.unlink(missing_ok=True)
                else:
                    text = raw.decode('utf-8', errors='replace')
                return self.respond(200, {'text': text[:200_000]})
            except Exception as error:
                return self.respond(422, {'error': f'Could not extract blueprint text: {error}'})
        match = re.fullmatch(r'/jobs/([0-9a-f-]{36})/reference', path)
        if match:
            try:
                job_id = safe_id(match.group(1))
                data = self.read_body()
                job_dir = JOBS / job_id
                job_dir.mkdir(parents=True, exist_ok=True)
                (job_dir / 'reference.bin').write_bytes(data)
                update(job_id, status='queued', stage='Reference voice staged', progress=0)
                return self.respond(201, {'ok': True})
            except Exception as error:
                return self.respond(400, {'error': str(error)})
        match = re.fullmatch(r'/jobs/([0-9a-f-]{36})', path)
        if match:
            try:
                job_id = safe_id(match.group(1))
                payload = json.loads(self.read_body(4 * 1024 * 1024))
                if not (JOBS / job_id / 'reference.bin').exists():
                    return self.respond(409, {'error': 'Voice reference has not been staged'})
                with LOCK:
                    if STATUSES.get(job_id, {}).get('status') in ('queued', 'running'):
                        return self.respond(409, {'error': 'A render for this job is already running'})
                    STATUSES[job_id] = {'status': 'queued', 'stage': 'Queued for rendering', 'progress': 0, 'updatedAt': time.time()}
                thread = threading.Thread(target=synthesize_and_render, args=(job_id, JOBS / job_id, payload['storyboard']), daemon=True)
                thread.start()
                return self.respond(202, {'jobId': job_id, 'status': 'queued'})
            except Exception as error:
                return self.respond(400, {'error': str(error)})
        self.respond(404, {'error': 'Not found'})

    def do_PUT(self) -> None:
        path = urllib.parse.urlparse(self.path).path
        image_match = re.fullmatch(r'/jobs/([0-9a-f-]{36})/image/(\d+)', path)
        if image_match:
            try:
                job_id = safe_id(image_match.group(1))
                index = int(image_match.group(2))
                if index < 1 or index > 999:
                    raise ValueError('Invalid image index')
                data = self.read_body(64 * 1024 * 1024)
                job_dir = JOBS / job_id / 'images'
                job_dir.mkdir(parents=True, exist_ok=True)
                (job_dir / f'scene-{index:03d}.png').write_bytes(data)
                return self.respond(201, {'ok': True})
            except Exception as error:
                return self.respond(400, {'error': str(error)[:500]})
        match = re.fullmatch(r'/jobs/([0-9a-f-]{36})/reference', path)
        if not match:
            return self.respond(404, {'error': 'Not found'})
        try:
            job_id = safe_id(match.group(1))
            length = int(self.headers.get('Content-Length', '0'))
            if length <= 0 or length > self.MAX_REFERENCE_BYTES:
                return self.respond(413, {'error': 'Voice reference must be between 1 byte and 512 MiB.'})
            job_dir = JOBS / job_id
            job_dir.mkdir(parents=True, exist_ok=True)
            destination = job_dir / 'reference.bin'
            remaining = length
            with destination.open('wb') as stream:
                while remaining:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        raise ValueError('Voice reference upload ended before its declared length.')
                    stream.write(chunk)
                    remaining -= len(chunk)
            update(job_id, status='queued', stage='Reference voice staged', progress=0)
            return self.respond(201, {'ok': True})
        except Exception as error:
            return self.respond(400, {'error': str(error)[:500]})


if __name__ == '__main__':
    ThreadingHTTPServer(('0.0.0.0', PORT), Handler).serve_forever()
