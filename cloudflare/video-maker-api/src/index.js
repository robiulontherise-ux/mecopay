const SCRIPT_MODEL = '@cf/deepseek-ai/deepseek-v4.1-flash-1017';
const IMAGE_MODEL = '@cf/black-forest-labs/flux-1-schnell';
const MAX_PROMPT_CHARS = 60_000;

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = String(env.ALLOWED_ORIGINS || env.ALLOWED_ORIGIN || '').split(',').map((value) => value.trim()).includes(origin) || /^https?:\/\/localhost(:\d+)?$/.test(origin);
  const headers = new Headers({
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  });
  if (allowed) headers.set('Access-Control-Allow-Origin', origin);
  return headers;
}

async function equalSecret(candidate, expected) {
  if (!candidate || !expected) return false;
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(candidate)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  const a = new Uint8Array(left);
  const b = new Uint8Array(right);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

async function isAuthorized(request, env) {
  const header = request.headers.get('Authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? equalSecret(match[1], env.VIDEO_MAKER_PASSWORD) : false;
}

function extensionFor(name, fallback = '.bin') {
  const match = /\.[a-z0-9]{1,8}$/i.exec(name || '');
  return match ? match[0].toLowerCase() : fallback;
}

function parseStoryboard(text, aspectRatio) {
  const clean = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = clean.indexOf('{');
  const end = clean.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('The script model did not return valid storyboard JSON.');
  const value = JSON.parse(clean.slice(start, end + 1));
  if (!Array.isArray(value.scenes) || !value.scenes.length) throw new Error('The generated storyboard contains no scenes.');
  const scenes = value.scenes.slice(0, 6).map((scene) => ({
    narration: String(scene.narration || '').slice(0, 8_000),
    visual: String(scene.visual || '').slice(0, 800),
    emotion: String(scene.emotion || 'neutral').slice(0, 100),
    pace: Math.min(1.25, Math.max(0.75, Number(scene.pace) || 1)),
    exaggeration: Math.min(0.8, Math.max(0.2, Number(scene.exaggeration) || 0.5)),
  })).filter((scene) => scene.narration.trim());
  if (!scenes.length) throw new Error('The generated storyboard contains no usable narration.');
  return {
    title: String(value.title || 'Video Maker').slice(0, 180),
    description: String(value.description || '').slice(0, 2000),
    hashtags: Array.isArray(value.hashtags) ? value.hashtags.map(String).slice(0, 30) : [],
    language: String(value.language || 'Bengali').slice(0, 80),
    aspectRatio,
    imageKeys: [],
    scenes,
  };
}

function imageDimensions(aspectRatio) {
  return aspectRatio === '9:16' ? { width: 768, height: 1344 } : { width: 1344, height: 768 };
}

async function imageBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value?.image instanceof Uint8Array) return value.image;
  if (value?.response instanceof Uint8Array) return value.response;
  if (value instanceof ReadableStream) return new Uint8Array(await new Response(value).arrayBuffer());
  throw new Error('Flux returned an unsupported image response.');
}

function parseJobId(pathname) {
  const match = /^\/jobs\/([0-9a-f-]{36})(?:\/(video|storyboard))?$/.exec(pathname);
  return match ? { id: match[1], type: match[2] || 'status' } : null;
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      if (!cors.has('Access-Control-Allow-Origin')) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: cors });
    }
    if (url.pathname === '/health' && request.method === 'GET') {
      return json({ ok: true, service: 'mecopay-video-maker-api', stages: ['frontend-ingress', 'workers-ai-script', 'workers-ai-images', 'r2-storage'] }, 200, cors);
    }
    if (!cors.has('Access-Control-Allow-Origin')) return json({ error: 'Origin not allowed.' }, 403, cors);
    if (request.method !== 'GET' && request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, cors);
    if (!env.VIDEO_MAKER_PASSWORD) return json({ error: 'Video Maker is not configured yet. Set the VIDEO_MAKER_PASSWORD secret.' }, 503, cors);
    if (!(await isAuthorized(request, env))) return json({ error: 'Password not accepted.' }, 401, cors);

    if (url.pathname === '/jobs' && request.method === 'POST') {
      let prompt = '';
      let aspectRatio = '9:16';
      let reference;
      try {
        const form = await request.formData();
        prompt = typeof form.get('prompt') === 'string' ? String(form.get('prompt')).trim() : '';
        const selectedRatio = form.get('aspectRatio');
        if (selectedRatio === '9:16' || selectedRatio === '16:9') aspectRatio = selectedRatio;
        const scriptFile = form.get('scriptFile');
        if (!prompt && scriptFile instanceof File) prompt = (await scriptFile.text()).trim();
        const uploaded = form.get('reference');
        if (uploaded instanceof File) reference = uploaded;
      } catch {
        return json({ error: 'Request must be multipart form data.' }, 400, cors);
      }
      if (!prompt) return json({ error: 'Enter a topic or script.' }, 400, cors);
      if (prompt.length > MAX_PROMPT_CHARS) return json({ error: 'Input is too long.' }, 413, cors);
      if (!reference || reference.size <= 0) return json({ error: 'A reference audio or video file is required.' }, 400, cors);

      const jobId = crypto.randomUUID();
      const prefix = `jobs/${jobId}/`;
      const referenceKey = `jobs/${jobId}/reference${extensionFor(reference.name)}`;
      await env.VIDEO_REFERENCES.put(referenceKey, reference.stream(), {
        httpMetadata: { contentType: reference.type || 'application/octet-stream' },
      });
      const requestDoc = { jobId, prompt, aspectRatio, referenceKey, createdAt: new Date().toISOString() };
      await env.VIDEO_OUTPUTS.put(`${prefix}request.json`, JSON.stringify(requestDoc), {
        httpMetadata: { contentType: 'application/json; charset=utf-8' },
      });
      await env.VIDEO_OUTPUTS.put(`${prefix}status.json`, JSON.stringify({
        id: jobId,
        status: 'running',
        message: 'Generating the storyboard and scene images with Workers AI.',
      }), { httpMetadata: { contentType: 'application/json; charset=utf-8' } });

      try {
        const blueprintText = [
          'Create documentary video content in the language used by the topic/script. Do not invent factual claims; express uncertainty when needed.',
          'For 9:16: use a strong opening hook, short narration, fast pacing, concise vertical imagery and mobile-first captions.',
          'For 16:9: use detailed narration, documentary pacing and wide landscape imagery.',
          'Create 3 to 6 scenes. Return only JSON with this schema: {"title":"...","description":"...","hashtags":["..."],"language":"...","scenes":[{"narration":"...","visual":"...","emotion":"...","pace":1.0,"exaggeration":0.5}]}.',
          `Selected aspect ratio: ${aspectRatio}.`,
          `Topic or script:\n${prompt}`,
        ].join('\n\n');
        const scriptResult = await env.AI.run(SCRIPT_MODEL, { prompt: blueprintText, max_tokens: 8_000 });
        const storyboard = parseStoryboard(scriptResult?.response || JSON.stringify(scriptResult), aspectRatio);
        const dims = imageDimensions(aspectRatio);
        const imageKeys = [];
        for (let index = 0; index < storyboard.scenes.length; index++) {
          const scene = storyboard.scenes[index];
          const imageResult = await env.AI.run(IMAGE_MODEL, {
            prompt: `${scene.visual}. Documentary visual, cinematic composition, no text, aspect ratio ${aspectRatio}.`,
            width: dims.width,
            height: dims.height,
          });
          const imageKey = `${prefix}images/scene-${String(index + 1).padStart(3, '0')}.png`;
          await env.VIDEO_OUTPUTS.put(imageKey, await imageBytes(imageResult), { httpMetadata: { contentType: 'image/png' } });
          imageKeys.push(imageKey);
        }
        storyboard.imageKeys = imageKeys;
        await env.VIDEO_OUTPUTS.put(`${prefix}storyboard.json`, JSON.stringify(storyboard, null, 2), {
          httpMetadata: { contentType: 'application/json; charset=utf-8' },
        });
        const status = {
          id: jobId,
          status: 'awaiting_renderer',
          message: 'Storyboard and scene images are ready. Final video rendering will start after the Workflow and Container stages are deployed.',
        };
        await env.VIDEO_OUTPUTS.put(`${prefix}status.json`, JSON.stringify(status), {
          httpMetadata: { contentType: 'application/json; charset=utf-8' },
        });
        return json(status, 202, cors);
      } catch (error) {
        const status = { id: jobId, status: 'failed', message: error instanceof Error ? error.message : 'Workers AI generation failed.' };
        await env.VIDEO_OUTPUTS.put(`${prefix}status.json`, JSON.stringify(status), {
          httpMetadata: { contentType: 'application/json; charset=utf-8' },
        });
        return json(status, 502, cors);
      }
    }

    const job = parseJobId(url.pathname);
    if (job && request.method === 'GET') {
      const prefix = `jobs/${job.id}/`;
      if (job.type === 'status') {
        const object = await env.VIDEO_OUTPUTS.get(`${prefix}status.json`);
        if (!object) return json({ error: 'Job not found.' }, 404, cors);
        return json(await object.json(), 200, cors);
      }
      if (job.type === 'storyboard') {
        const object = await env.VIDEO_OUTPUTS.get(`${prefix}storyboard.json`);
        if (!object) return json({ error: 'Storyboard is not ready yet.' }, 404, cors);
        return json(await object.json(), 200, cors);
      }
      const object = await env.VIDEO_OUTPUTS.get(`${prefix}video.mp4`);
      if (!object) return json({ error: 'Final video is not available until the Workflow and Container stages are deployed.' }, 409, cors);
      const headers = new Headers(cors);
      headers.set('Content-Type', 'video/mp4');
      headers.set('Content-Disposition', `attachment; filename="video-maker-${job.id}.mp4"`);
      return new Response(object.body, { headers });
    }
    return json({ error: 'Not found.' }, 404, cors);
  },
};
