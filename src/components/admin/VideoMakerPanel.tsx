import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Clapperboard, Download, Loader2, LockKeyhole, Play, Sparkles } from 'lucide-react';

type JobState = {
  id: string;
  status: string;
  message?: string;
  outputKey?: string;
  storyboard?: { title?: string; description?: string; hashtags?: string[] };
};

const API_BASE = String((import.meta as any).env?.VITE_VIDEO_MAKER_API_URL || '').replace(/\/$/, '');
const ACTIVE_STATES = new Set(['queued', 'running', 'step_wait', 'pending']);

export default function VideoMakerPanel() {
  const [prompt, setPrompt] = useState('');
  const [password, setPassword] = useState('');
  const [job, setJob] = useState<JobState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [consent, setConsent] = useState(false);
  const [copied, setCopied] = useState('');
  const timer = useRef<number | null>(null);

  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);

  const requestJson = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${password}`,
        'Content-Type': 'application/json',
        ...(init.headers || {}),
      },
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
    return data;
  };

  const poll = async (jobId: string) => {
    try {
      const data = await requestJson(`/jobs/${encodeURIComponent(jobId)}`, { method: 'GET' });
      let current: JobState = { id: jobId, status: data.status || 'unknown', message: data.message, outputKey: data.outputKey };
      if (current.status === 'complete' || current.status === 'success') {
        try {
          current = { ...current, storyboard: await requestJson(`/jobs/${encodeURIComponent(jobId)}/storyboard`, { method: 'GET' }) };
        } catch {
          // The video remains downloadable even if metadata retrieval is temporarily unavailable.
        }
      }
      setJob(current);
      if (ACTIVE_STATES.has(current.status)) {
        timer.current = window.setTimeout(() => void poll(jobId), 5000);
      } else {
        setBusy(false);
      }
    } catch (e) {
      setBusy(false);
      setError(e instanceof Error ? e.message : 'Could not read job status');
    }
  };

  const generate = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    if (!API_BASE) {
      setError('Video Maker API is not configured yet. Set VITE_VIDEO_MAKER_API_URL to the deployed Worker URL.');
      return;
    }
    if (!prompt.trim()) {
      setError('Enter a topic or paste a draft script first.');
      return;
    }
    if (!password) {
      setError('Enter the Video Maker password.');
      return;
    }
    if (!consent) {
      setError('Confirm that you have permission to use the voice reference before generating.');
      return;
    }
    setBusy(true);
    setJob(null);
    try {
      const data = await requestJson('/jobs', {
        method: 'POST',
        body: JSON.stringify({ prompt: prompt.trim() }),
      });
      const accepted: JobState = { id: data.id, status: data.status || 'queued', message: data.message };
      setJob(accepted);
      setPrompt('');
      void poll(data.id);
    } catch (e) {
      setBusy(false);
      setError(e instanceof Error ? e.message : 'Could not start the video job');
    }
  };

  const download = async () => {
    if (!job || !API_BASE) return;
    setError('');
    try {
      const response = await fetch(`${API_BASE}/jobs/${encodeURIComponent(job.id)}/video`, {
        headers: { Authorization: `Bearer ${password}` },
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || `Download failed (${response.status})`);
      }
      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = `video-maker-${job.id}.mp4`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      setPassword('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not download the video');
    }
  };

  const copyText = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      window.setTimeout(() => setCopied(''), 1800);
    } catch {
      setError('Clipboard access is unavailable in this browser.');
    }
  };

  const statusLabel = (status: string) => status.replaceAll('_', ' ').replace(/^./, (c) => c.toUpperCase());

  return (
    <section className="mx-auto w-full max-w-5xl space-y-6" aria-labelledby="video-maker-title">
      <header className="rounded-2xl border border-cyan-500/20 bg-gradient-to-br from-slate-900 via-slate-900 to-cyan-950/40 p-6 sm:p-8">
        <div className="flex items-start gap-4">
          <span className="rounded-xl border border-cyan-400/20 bg-cyan-400/10 p-3 text-cyan-300"><Clapperboard className="h-6 w-6" /></span>
          <div>
            <p className="text-xs font-bold uppercase tracking-[0.2em] text-cyan-300">Admin · Video workflow</p>
            <h1 id="video-maker-title" className="mt-1 text-2xl font-black text-white sm:text-3xl">Video Maker</h1>
            <p className="mt-2 max-w-3xl text-sm leading-6 text-slate-300">Paste a topic or draft script. The configured blueprint guides the script, narration, motion graphics, and final video output.</p>
          </div>
        </div>
      </header>

      <form onSubmit={generate} className="space-y-5 rounded-2xl border border-slate-800 bg-slate-900/70 p-5 sm:p-7">
        <div>
          <label htmlFor="video-prompt" className="mb-2 block text-sm font-bold text-slate-100">Topic or script</label>
          <textarea
            id="video-prompt"
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            rows={12}
            placeholder="Write a topic, paste a rough script, or combine both. Add the key facts and any instructions for the final documentary."
            className="w-full resize-y rounded-xl border border-slate-700 bg-slate-950 p-4 text-sm leading-6 text-slate-100 outline-none transition placeholder:text-slate-500 focus:border-cyan-400 focus:ring-2 focus:ring-cyan-400/20"
            required
          />
          <div className="mt-2 flex justify-between text-xs text-slate-500"><span>Long-form input supported within the Worker/Workflow request limits.</span><span>{prompt.length.toLocaleString()} characters</span></div>
        </div>

        <div>
          <label htmlFor="video-maker-password" className="mb-2 flex items-center gap-2 text-sm font-bold text-slate-100"><LockKeyhole className="h-4 w-4 text-amber-300" />Video Maker password</label>
          <input
            id="video-maker-password"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="current-password"
            placeholder="Enter the password configured as VIDEO_MAKER_PASSWORD"
            className="w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-white outline-none transition placeholder:text-slate-500 focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20"
            required
          />
          <p className="mt-2 text-xs text-slate-500">The password is sent over HTTPS for server-side verification and is not saved in browser storage.</p>
        </div>

        <label className="flex items-start gap-3 rounded-xl border border-slate-800 bg-slate-950/60 p-4 text-xs leading-5 text-slate-400">
          <input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} className="mt-0.5 accent-cyan-400" />
          <span>I own or have permission to use the voice reference selected for this video.</span>
        </label>

        <button type="submit" disabled={busy} className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-cyan-500 px-5 py-3 font-bold text-slate-950 shadow-lg shadow-cyan-950/30 transition hover:bg-cyan-400 disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto">
          {busy ? <><Loader2 className="h-4 w-4 animate-spin" />Generating…</> : <><Play className="h-4 w-4 fill-current" /><Sparkles className="h-4 w-4" />Generate video</>}
        </button>
      </form>

      {!API_BASE && <div className="flex items-start gap-3 rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 text-sm text-amber-100"><AlertCircle className="mt-0.5 h-5 w-5 shrink-0" /><span>Worker URL is not set. Configure <code>VITE_VIDEO_MAKER_API_URL</code> after the dedicated Worker is deployed.</span></div>}
      {error && <div role="alert" className="flex items-start gap-3 rounded-xl border border-red-500/30 bg-red-500/5 p-4 text-sm text-red-200"><AlertCircle className="mt-0.5 h-5 w-5 shrink-0" /><span>{error}</span></div>}

      {job && <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs font-bold uppercase tracking-wider text-slate-500">Generation job</p>
            <p className="mt-1 font-mono text-xs text-slate-400">{job.id}</p>
          </div>
          <span className={`inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-xs font-bold ${job.status === 'complete' || job.status === 'success' ? 'bg-emerald-500/10 text-emerald-300' : job.status === 'failed' ? 'bg-red-500/10 text-red-300' : 'bg-cyan-500/10 text-cyan-300'}`}>
            {job.status === 'complete' || job.status === 'success' ? <CheckCircle2 className="h-4 w-4" /> : job.status === 'failed' ? <AlertCircle className="h-4 w-4" /> : <Loader2 className="h-4 w-4 animate-spin" />}
            {statusLabel(job.status)}
          </span>
        </div>
        {job.message && <p className="mt-3 text-sm text-slate-300">{job.message}</p>}
        {job.storyboard && <div className="mt-5 space-y-3 rounded-xl border border-slate-800 bg-slate-950/70 p-4">
          <p className="text-xs font-bold uppercase tracking-wider text-slate-500">Generated metadata</p>
          {job.storyboard.title && <div><p className="text-xs text-slate-500">Title</p><p className="mt-1 text-sm font-semibold text-white">{job.storyboard.title}</p><button onClick={() => void copyText('title', job.storyboard?.title || '')} className="mt-2 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800">{copied === 'title' ? 'Copied' : 'Copy title'}</button></div>}
          {job.storyboard.description && <div><p className="text-xs text-slate-500">Description</p><p className="mt-1 text-sm text-slate-300">{job.storyboard.description}</p><button onClick={() => void copyText('description', job.storyboard?.description || '')} className="mt-2 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800">{copied === 'description' ? 'Copied' : 'Copy description'}</button></div>}
          {!!job.storyboard.hashtags?.length && <div><p className="text-xs text-slate-500">Hashtags</p><p className="mt-1 text-sm text-cyan-300">{job.storyboard.hashtags.join(' ')}</p><button onClick={() => void copyText('hashtags', job.storyboard?.hashtags?.join(' ') || '')} className="mt-2 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800">{copied === 'hashtags' ? 'Copied' : 'Copy hashtags'}</button></div>}
        </div>}
        {(job.status === 'complete' || job.status === 'success') && <button onClick={download} className="mt-4 inline-flex items-center gap-2 rounded-lg bg-emerald-500 px-4 py-2.5 text-sm font-bold text-slate-950 hover:bg-emerald-400"><Download className="h-4 w-4" />Download final MP4</button>}
      </div>}
    </section>
  );
}
