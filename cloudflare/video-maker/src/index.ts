import { DurableObject, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';

export interface Env {
  VIDEO_MAKER_PASSWORD: string;
  VIDEO_MAKER_WORKFLOW: Workflow<WorkflowParams>;
  VIDEO_MAKER_CONTAINER: DurableObjectNamespace<VideoMakerContainer>;
  VIDEO_BLUEPRINTS: R2Bucket;
  VIDEO_REFERENCES: R2Bucket;
  VIDEO_OUTPUTS: R2Bucket;
  AI: Ai;
  ALLOWED_ORIGIN: string;
}

interface WorkflowParams {
  jobId: string;
}

type AspectRatio = '9:16' | '16:9';

interface PromptDocument {
  prompt: string;
  createdAt: string;
  aspectRatio: AspectRatio;
  referenceKey: string;
}

interface Scene {
  narration: string;
  visual: string;
  emotion: string;
  pace: number;
  exaggeration: number;
}

interface Storyboard {
  title: string;
  description: string;
  hashtags: string[];
  language: string;
  aspectRatio: AspectRatio;
  imageKeys?: string[];
  scenes: Scene[];
}

const SCRIPT_MODEL = '@cf/deepseek-ai/deepseek-v4.1-flash-1017';
const IMAGE_MODEL = '@cf/black-forest-labs/flux-1-schnell';
const OUTPUT_PREFIX = 'jobs/';
const MAX_PROMPT_CHARS = 60_000;
const PORT = 8080;
const CONTAINER_INACTIVITY_MS = 30 * 60 * 1000;

function json(data: unknown, status = 200, headers: HeadersInit = {}) {
  const responseHeaders = new Headers(headers);
  if (!responseHeaders.has('Content-Type')) responseHeaders.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(data), {
    status,
    headers: responseHeaders,
  });
}

function corsHeaders(request: Request, env: Env): Headers {
  const origin = request.headers.get('Origin') || '';
  const allowedOrigins = env.ALLOWED_ORIGIN.split(',').map((value) => value.trim()).filter(Boolean);
  const allowed = allowedOrigins.includes(origin) || /^https?:\/\/localhost(:\d+)?$/.test(origin);
  const headers = new Headers({
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  });
  if (allowed) headers.set('Access-Control-Allow-Origin', origin);
  return headers;
}

async function equalSecret(candidate: string, expected: string): Promise<boolean> {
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

async function isAuthorized(request: Request, env: Env): Promise<boolean> {
  const header = request.headers.get('Authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? equalSecret(match[1], env.VIDEO_MAKER_PASSWORD) : false;
}

function normalizeStatus(raw: any): { status: string; message?: string } {
  const status = String(raw?.status || 'unknown').toLowerCase();
  const message = raw?.error?.message || raw?.error || raw?.output?.message;
  if (status === 'complete') return { status: 'complete', message: typeof message === 'string' ? message : undefined };
  if (status === 'errored' || status === 'failed') return { status: 'failed', message: typeof message === 'string' ? message : 'The workflow failed. Check its Cloudflare logs.' };
  if (status === 'queued' || status === 'pending') return { status: 'queued' };
  return { status: 'running' };
}

function pickObject(objects: R2Object[], extensions: string[]): R2Object | undefined {
  return objects
    .filter((object) => extensions.some((extension) => object.key.toLowerCase().endsWith(extension)))
    .sort((a, b) => b.uploaded.getTime() - a.uploaded.getTime())[0];
}

function parseStoryboard(text: string): Storyboard {
  const clean = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = clean.indexOf('{');
  const end = clean.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('The script model did not return a valid storyboard JSON.');
  const value = JSON.parse(clean.slice(start, end + 1));
  if (!Array.isArray(value.scenes) || value.scenes.length === 0) throw new Error('The generated storyboard has no scenes.');
  return {
    title: String(value.title || 'Video Maker documentary').slice(0, 180),
    description: String(value.description || '').slice(0, 2000),
    hashtags: Array.isArray(value.hashtags) ? value.hashtags.map(String).slice(0, 30) : [],
    language: String(value.language || 'English'),
    aspectRatio: value.aspectRatio === '16:9' ? '16:9' : '9:16',
    imageKeys: [],
    scenes: value.scenes.map((scene: any) => ({
      narration: String(scene.narration || '').slice(0, 8_000),
      visual: String(scene.visual || '').slice(0, 800),
      emotion: String(scene.emotion || 'neutral').slice(0, 100),
      pace: Math.min(1.25, Math.max(0.75, Number(scene.pace) || 1)),
      exaggeration: Math.min(0.8, Math.max(0.2, Number(scene.exaggeration) || 0.5)),
    })).filter((scene: Scene) => scene.narration.trim()),
  };
}

function validAspectRatio(value: unknown): value is AspectRatio {
  return value === '9:16' || value === '16:9';
}

function extensionFor(name: string, fallback = '.bin'): string {
  const match = /\.[a-z0-9]{1,8}$/i.exec(name);
  return match ? match[0].toLowerCase() : fallback;
}

function imageDimensions(aspectRatio: AspectRatio) {
  return aspectRatio === '9:16' ? { width: 768, height: 1344 } : { width: 1344, height: 768 };
}

async function imageBytes(value: any): Promise<Uint8Array> {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value?.image instanceof Uint8Array) return value.image;
  if (value?.response instanceof Uint8Array) return value.response;
  if (value instanceof ReadableStream) return new Uint8Array(await new Response(value).arrayBuffer());
  throw new Error('Flux returned an unsupported image response.');
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') {
      if (!cors.has('Access-Control-Allow-Origin')) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: cors });
    }
    const url = new URL(request.url);
    if (url.pathname === '/health' && request.method === 'GET') return json({ ok: true, service: 'video-maker' }, 200, cors);
    if (!cors.has('Access-Control-Allow-Origin')) return json({ error: 'Origin not allowed.' }, 403, cors);
    if (!(await isAuthorized(request, env))) return json({ error: 'Password not accepted.' }, 401, cors);

    if (url.pathname === '/jobs' && request.method === 'POST') {
      let prompt = '';
      let aspectRatio: AspectRatio = '9:16';
      let reference: File | null = null;
      try {
        if ((request.headers.get('Content-Type') || '').includes('multipart/form-data')) {
          const form = await request.formData();
          prompt = typeof form.get('prompt') === 'string' ? String(form.get('prompt')).trim() : '';
          const selectedRatio = form.get('aspectRatio');
          if (validAspectRatio(selectedRatio)) aspectRatio = selectedRatio;
          const scriptFile = form.get('scriptFile');
          if (!prompt && scriptFile instanceof File) prompt = (await scriptFile.text()).trim();
          const uploaded = form.get('reference');
          if (uploaded instanceof File) reference = uploaded;
        } else {
          const body: any = await request.json();
          prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
          if (validAspectRatio(body?.aspectRatio)) aspectRatio = body.aspectRatio;
        }
      } catch { return json({ error: 'Request must be valid JSON or multipart form data.' }, 400, cors); }
      if (!prompt) return json({ error: 'Enter a topic or script.' }, 400, cors);
      if (prompt.length > MAX_PROMPT_CHARS) return json({ error: `Input is too long (maximum ${MAX_PROMPT_CHARS.toLocaleString()} characters).` }, 413, cors);
      if (!reference || reference.size <= 0) return json({ error: 'A reference audio or video file is required.' }, 400, cors);
      const jobId = crypto.randomUUID();
      const inputKey = `${OUTPUT_PREFIX}${jobId}/request.json`;
      const referenceKey = `${OUTPUT_PREFIX}${jobId}/reference${extensionFor(reference.name)}`;
      const requestData: PromptDocument = { prompt, aspectRatio, referenceKey, createdAt: new Date().toISOString() };
      await env.VIDEO_OUTPUTS.put(inputKey, JSON.stringify(requestData), {
        httpMetadata: { contentType: 'application/json; charset=utf-8' },
      });
      await env.VIDEO_REFERENCES.put(referenceKey, reference.stream(), {
        httpMetadata: { contentType: reference.type || 'application/octet-stream' },
      });
      try {
        await env.VIDEO_MAKER_WORKFLOW.create({ id: jobId, params: { jobId } });
      } catch (error) {
        await env.VIDEO_OUTPUTS.delete(inputKey);
        await env.VIDEO_REFERENCES.delete(referenceKey);
        throw error;
      }
      return json({ id: jobId, status: 'queued' }, 202, cors);
    }

    const match = /^\/jobs\/([0-9a-f-]{36})(?:\/(video|storyboard))?$/.exec(url.pathname);
    if (match && request.method === 'GET') {
      const jobId = match[1];
      const isVideo = Boolean(match[2]);
      const isStoryboard = match[2] === 'storyboard';
      if (isStoryboard) {
        const object = await env.VIDEO_OUTPUTS.get(`${OUTPUT_PREFIX}${jobId}/storyboard.json`);
        if (!object) return json({ error: 'Generated metadata is not ready yet.' }, 404, cors);
        return json(await object.json(), 200, cors);
      }
      if (isVideo) {
        const object = await env.VIDEO_OUTPUTS.get(`${OUTPUT_PREFIX}${jobId}/video.mp4`);
        if (!object) return json({ error: 'The final video is not ready yet.' }, 404, cors);
        const headers = new Headers(cors);
        headers.set('Content-Type', 'video/mp4');
        headers.set('Content-Disposition', `attachment; filename="video-maker-${jobId}.mp4"`);
        headers.set('Cache-Control', 'private, no-store');
        if (object.size) headers.set('Content-Length', String(object.size));
        return new Response(object.body, { headers });
      }
      try {
        const instance = await env.VIDEO_MAKER_WORKFLOW.get(jobId);
        const normalized = normalizeStatus(await instance.status());
        const output = normalized.status === 'complete' ? `${OUTPUT_PREFIX}${jobId}/video.mp4` : undefined;
        return json({ id: jobId, ...normalized, outputKey: output }, 200, cors);
      } catch {
        return json({ error: 'Job not found.' }, 404, cors);
      }
    }
    return json({ error: 'Not found.' }, 404, cors);
  },
};

export class VideoMakerWorkflow extends WorkflowEntrypoint<Env, WorkflowParams> {
  async run(event: WorkflowEvent<WorkflowParams>, step: WorkflowStep): Promise<{ outputKey: string }> {
    const { jobId } = event.payload;
    const prefix = `${OUTPUT_PREFIX}${jobId}/`;

    const input = await step.do('load-topic-or-script', async () => {
      const object = await this.env.VIDEO_OUTPUTS.get(`${prefix}request.json`);
      if (!object) throw new Error('Job input is missing from R2.');
      return await object.json<PromptDocument>();
    });

    const blueprint = await step.do('load-and-extract-blueprint', async () => {
      const objects = await this.env.VIDEO_BLUEPRINTS.list({ limit: 100 });
      const object = pickObject(objects.objects, ['.pdf', '.txt', '.md']);
      if (!object) throw new Error('No PDF/TXT/Markdown blueprint was found in the video-blueprints bucket.');
      const stored = await this.env.VIDEO_BLUEPRINTS.get(object.key);
      if (!stored) throw new Error('Blueprint object disappeared while the job was running.');
      const bytes = await stored.arrayBuffer();
      const response = await this.renderer(jobId).fetch(new Request('http://container/extract-blueprint', {
        method: 'POST',
        headers: { 'Content-Type': object.key.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'text/plain' },
        body: bytes,
      }));
      if (!response.ok) throw new Error(`Blueprint extraction failed (${response.status}).`);
      const extracted = await response.json<any>();
      const text = String(extracted.text || '').trim();
      if (!text) throw new Error('The selected blueprint contains no extractable text.');
      return { key: object.key, text: text.slice(0, 20_000) };
    });

    const storyboard = await step.do('write-blueprint-aligned-script', async () => {
      const prompt = [
        `Create a documentary video script and storyboard in the language used by the user. Follow the blueprint strictly. The output format is ${input.aspectRatio}.`,
        input.aspectRatio === '9:16' ? 'For 9:16, use a strong opening hook, short sentences, fast pacing, large mobile captions, and concise vertical visual prompts.' : 'For 16:9, use detailed narration, longer landscape scenes, documentary pacing, and wide visual prompts.',
        'For a topic-only request, aim for a complete long-form documentary subject to the output token limit. For a supplied script, preserve its intent and facts rather than padding it.',
        `Return only JSON: {"title":"...","description":"...","hashtags":["..."],"language":"...","aspectRatio":"${input.aspectRatio}","scenes":[{"narration":"...","visual":"...","emotion":"...","pace":1.0,"exaggeration":0.5}]}.`,
        'For every scene provide concise visual-motion instructions, narration, pace (0.75=slow, 1.0=normal, 1.25=fast), and vocal emphasis/exaggeration from 0.2 to 0.8. Do not invent factual claims; mark uncertainty in narration.',
        `BLUEPRINT:\n${blueprint.text}`,
        `TOPIC OR DRAFT SCRIPT:\n${input.prompt}`,
      ].join('\n\n');
      const result = await this.env.AI.run(SCRIPT_MODEL, { prompt, max_tokens: 8_000 });
      const response = typeof (result as any)?.response === 'string' ? (result as any).response : JSON.stringify(result);
      const parsed = parseStoryboard(response);
      await this.env.VIDEO_OUTPUTS.put(`${prefix}storyboard.json`, JSON.stringify(parsed, null, 2), {
        httpMetadata: { contentType: 'application/json; charset=utf-8' },
      });
      return parsed;
    });

    const imageKeys = await step.do('generate-scene-images', async () => {
      const dimensions = imageDimensions(input.aspectRatio);
      const keys: string[] = [];
      for (let index = 0; index < storyboard.scenes.length; index++) {
        const scene = storyboard.scenes[index];
        const result = await this.env.AI.run(IMAGE_MODEL, {
          prompt: `${scene.visual}. Documentary visual, cinematic composition, no text, aspect ratio ${input.aspectRatio}.`,
          width: dimensions.width,
          height: dimensions.height,
        } as any);
        const key = `${prefix}images/scene-${String(index + 1).padStart(3, '0')}.png`;
        await this.env.VIDEO_OUTPUTS.put(key, await imageBytes(result), { httpMetadata: { contentType: 'image/png' } });
        keys.push(key);
      }
      return keys;
    });
    storyboard.imageKeys = imageKeys;
    await step.do('save-storyboard-with-images', async () => {
      await this.env.VIDEO_OUTPUTS.put(`${prefix}storyboard.json`, JSON.stringify(storyboard, null, 2), {
        httpMetadata: { contentType: 'application/json; charset=utf-8' },
      });
      return { count: imageKeys.length };
    });

    const voiceReference = await step.do('find-voice-reference', async () => {
      const object = await this.env.VIDEO_REFERENCES.get(input.referenceKey);
      if (!object) throw new Error('The requested voice-reference file was not found in the video-references bucket.');
      return { key: input.referenceKey, size: object.size };
    });

    const started = await step.do('start-container-render', async () => {
      const reference = await this.env.VIDEO_REFERENCES.get(voiceReference.key);
      if (!reference) throw new Error('Voice reference object disappeared while the job was running.');
      const upload = await this.renderer(jobId).fetch(new Request(`http://container/jobs/${jobId}/reference`, {
        method: 'PUT',
        headers: { 'Content-Type': reference.httpMetadata?.contentType || 'application/octet-stream', 'Content-Length': String(reference.size) },
        body: reference.body,
      }));
      if (!upload.ok) throw new Error(`Could not send the R2 voice reference to the renderer (${upload.status}).`);
      for (let index = 0; index < (storyboard.imageKeys || []).length; index++) {
        const imageKey = storyboard.imageKeys![index];
        const image = await this.env.VIDEO_OUTPUTS.get(imageKey);
        if (!image) throw new Error(`Generated scene image is missing: ${imageKey}`);
        const imageUpload = await this.renderer(jobId).fetch(new Request(`http://container/jobs/${jobId}/image/${index + 1}`, {
          method: 'PUT',
          headers: { 'Content-Type': image.httpMetadata?.contentType || 'image/png', 'Content-Length': String(image.size) },
          body: image.body,
        }));
        if (!imageUpload.ok) throw new Error(`Could not send generated image ${index + 1} to the renderer (${imageUpload.status}).`);
      }
      const response = await this.renderer(jobId).fetch(new Request(`http://container/jobs/${jobId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ storyboard, aspectRatio: input.aspectRatio, voiceReferenceKey: voiceReference.key, outputKey: `${prefix}video.mp4` }),
      }));
      if (!response.ok) throw new Error(`The renderer rejected the job (${response.status}).`);
      return await response.json<any>();
    });

    if (!started.jobId) throw new Error('The renderer did not return a job ID.');
    let completed = false;
    for (let attempt = 0; attempt < 360; attempt++) {
      const current = await step.do(`poll-renderer-${attempt}`, async () => {
        const response = await this.renderer(jobId).fetch(new Request(`http://container/jobs/${jobId}/status`));
        if (!response.ok) throw new Error(`Renderer status check failed (${response.status}).`);
        return await response.json<any>();
      });
      if (current.status === 'failed') throw new Error(current.error || 'Renderer failed to generate the video.');
      if (current.status === 'complete') { completed = true; break; }
      await step.sleep(`wait-renderer-${attempt}`, '15 seconds');
    }
    if (!completed) throw new Error('Video rendering exceeded the 90-minute workflow window.');

    const outputKey = `${prefix}video.mp4`;
    await step.do('save-final-mp4-to-r2', async () => {
      const response = await this.renderer(jobId).fetch(new Request(`http://container/jobs/${jobId}/video`));
      if (!response.ok || !response.body) throw new Error(`Renderer video download failed (${response.status}).`);
      await this.env.VIDEO_OUTPUTS.put(outputKey, response.body, {
        httpMetadata: { contentType: 'video/mp4' },
      });
      return { outputKey };
    });

    await this.env.VIDEO_OUTPUTS.delete(`${prefix}request.json`);
    return { outputKey };
  }

  private renderer(jobId: string): DurableObjectStub<VideoMakerContainer> {
    return this.env.VIDEO_MAKER_CONTAINER.getByName(jobId);
  }
}

export class VideoMakerContainer extends DurableObject<Env> {
  private starting?: Promise<void>;

  async fetch(request: Request): Promise<Response> {
    this.starting ??= this.startContainer().finally(() => { this.starting = undefined; });
    await this.starting;
    const url = new URL(request.url);
    url.protocol = 'http:';
    url.hostname = 'container';
    const forwarded = new Request(url, request);
    forwarded.headers.delete('host');
    return this.ctx.container!.getTcpPort(PORT).fetch(forwarded);
  }

  private async startContainer() {
    const container = this.ctx.container;
    if (!container) throw new Error('Cloudflare Container runtime is not available.');
    if (!container.running) {
      container.start({
        image: container.images.base,
        instance: 'standard-4',
        enableInternet: true,
      });
    }
    await container.setInactivityTimeout(CONTAINER_INACTIVITY_MS);
  }
}
