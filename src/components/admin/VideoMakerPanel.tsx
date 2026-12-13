import React, { useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Clapperboard, Download, FileText, Loader2, LockKeyhole, Play, Sparkles, Upload } from 'lucide-react';

type AspectRatio = '9:16' | '16:9';
type JobState = {
  id: string;
  status: string;
  message?: string;
  outputKey?: string;
  storyboard?: { title?: string; description?: string; hashtags?: string[]; aspectRatio?: AspectRatio };
};

const API_BASE = String((import.meta as any).env?.VITE_VIDEO_MAKER_API_URL || '').replace(/\/$/, '');
const ACTIVE_STATES = new Set(['queued', 'running', 'step_wait', 'pending']);

export default function VideoMakerPanel() {
  const [prompt, setPrompt] = useState('');
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>('9:16');
  const [scriptFile, setScriptFile] = useState<File | null>(null);
  const [referenceFile, setReferenceFile] = useState<File | null>(null);
  const [password, setPassword] = useState('');
  const [job, setJob] = useState<JobState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [consent, setConsent] = useState(false);
  const [copied, setCopied] = useState('');
  const timer = useRef<number | null>(null);

  useEffect(() => () => { if (timer.current !== null) window.clearTimeout(timer.current); }, []);

  const requestJson = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${password}`, ...(init.headers || {}) },
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
    return data;
  };

  const poll = async (jobId: string) => {
    try {
      const data = await requestJson(`/jobs/${encodeURIComponent(jobId)}`);
      let current: JobState = { id: jobId, status: data.status || 'unknown', message: data.message, outputKey: data.outputKey };
      if (current.status === 'complete' || current.status === 'success') {
        try { current = { ...current, storyboard: await requestJson(`/jobs/${encodeURIComponent(jobId)}/storyboard`) }; } catch { /* metadata may lag the status */ }
      }
      setJob(current);
      if (ACTIVE_STATES.has(current.status)) timer.current = window.setTimeout(() => void poll(jobId), 5000);
      else setBusy(false);
    } catch (e) { setBusy(false); setError(e instanceof Error ? e.message : 'Could not read job status'); }
  };

  const generate = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    if (!API_BASE) return setError('Video Maker API is not configured yet. Set VITE_VIDEO_MAKER_API_URL.');
    if (!prompt.trim() && !scriptFile) return setError('Enter a topic/script or select a text file first.');
    if (!password) return setError('Enter the Video Maker password.');
    if (!referenceFile) return setError('Select a reference audio or video file for voice generation.');
    if (!consent) return setError('Confirm that you have permission to use the voice reference before generating.');
    setBusy(true); setJob(null);
    try {
      const form = new FormData();
      form.set('prompt', prompt.trim());
      form.set('aspectRatio', aspectRatio);
      if (scriptFile) form.set('scriptFile', scriptFile);
      form.set('reference', referenceFile);
      const data = await requestJson('/jobs', { method: 'POST', body: form });
      setJob({ id: data.id, status: data.status || 'queued', message: data.message });
      setPrompt(''); setScriptFile(null); setReferenceFile(null);
      void poll(data.id);
    } catch (e) { setBusy(false); setError(e instanceof Error ? e.message : 'Could not start the video job'); }
  };

  const download = async () => {
    if (!job || !API_BASE) return;
    setError('');
    try {
      const response = await fetch(`${API_BASE}/jobs/${encodeURIComponent(job.id)}/video`, { headers: { Authorization: `Bearer ${password}` } });
      if (!response.ok) { const data = await response.json().catch(() => ({})); throw new Error(data.error || `Download failed (${response.status})`); }
      const objectUrl = URL.createObjectURL(await response.blob());
      const link = document.createElement('a'); link.href = objectUrl; link.download = `video-maker-${job.id}.mp4`; link.click();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000); setPassword('');
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not download the video'); }
  };

  const copyText = async (label: string, value: string) => {
    try { await navigator.clipboard.writeText(value); setCopied(label); window.setTimeout(() => setCopied(''), 1800); }
    catch { setError('Clipboard access is unavailable in this browser.'); }
  };
  const statusLabel = (status: string) => status.replaceAll('_', ' ').replace(/^./, c => c.toUpperCase());

  return <section className="mx-auto w-full max-w-5xl space-y-6" aria-labelledby="video-maker-title">
    <header className="rounded-2xl border border-cyan-500/20 bg-gradient-to-br from-slate-900 via-slate-900 to-cyan-950/40 p-6 sm:p-8">
      <div className="flex items-start gap-4"><span className="rounded-xl border border-cyan-400/20 bg-cyan-400/10 p-3 text-cyan-300"><Clapperboard className="h-6 w-6" /></span><div><p className="text-xs font-bold uppercase tracking-[0.2em] text-cyan-300">Admin · Video workflow</p><h1 id="video-maker-title" className="mt-1 text-2xl font-black text-white sm:text-3xl">Video Maker</h1><p className="mt-2 max-w-3xl text-sm leading-6 text-slate-300">Generate a blueprint-guided Bengali or multilingual video in vertical or landscape format.</p></div></div>
    </header>
    <form onSubmit={generate} className="space-y-5 rounded-2xl border border-slate-800 bg-slate-900/70 p-5 sm:p-7">
      <div><label htmlFor="video-prompt" className="mb-2 block text-sm font-bold text-slate-100">Topic or script</label><textarea id="video-prompt" value={prompt} onChange={e => setPrompt(e.target.value)} rows={10} placeholder="Write a topic or paste a draft script. A selected .txt/.md file is also accepted." className="w-full resize-y rounded-xl border border-slate-700 bg-slate-950 p-4 text-sm leading-6 text-slate-100 outline-none placeholder:text-slate-500 focus:border-cyan-400" /></div>
      <div className="grid gap-4 md:grid-cols-2">
        <label className="rounded-xl border border-slate-700 bg-slate-950/70 p-4"><span className="mb-3 block text-sm font-bold text-white">Output format</span><span className="grid grid-cols-2 gap-2"><button type="button" onClick={() => setAspectRatio('9:16')} className={`rounded-lg border px-3 py-3 text-left text-sm ${aspectRatio === '9:16' ? 'border-cyan-400 bg-cyan-400/10 text-cyan-200' : 'border-slate-700 text-slate-400'}`}><b>9:16</b><span className="mt-1 block text-xs">Vertical · Shorts/Reels</span></button><button type="button" onClick={() => setAspectRatio('16:9')} className={`rounded-lg border px-3 py-3 text-left text-sm ${aspectRatio === '16:9' ? 'border-cyan-400 bg-cyan-400/10 text-cyan-200' : 'border-slate-700 text-slate-400'}`}><b>16:9</b><span className="mt-1 block text-xs">Landscape · YouTube</span></button></span></label>
        <label className="rounded-xl border border-slate-700 bg-slate-950/70 p-4 text-sm text-slate-300"><span className="mb-3 flex items-center gap-2 font-bold text-white"><FileText className="h-4 w-4" />Optional script file</span><input type="file" accept=".txt,.md,text/plain,text/markdown" onChange={e => setScriptFile(e.target.files?.[0] || null)} className="block w-full text-xs text-slate-400 file:mr-3 file:rounded-lg file:border-0 file:bg-slate-700 file:px-3 file:py-2 file:text-xs file:text-white" />{scriptFile && <span className="mt-2 block text-xs text-cyan-300">{scriptFile.name}</span>}</label>
      </div>
      <label className="block rounded-xl border border-slate-700 bg-slate-950/70 p-4 text-sm text-slate-300"><span className="mb-3 flex items-center gap-2 font-bold text-white"><Upload className="h-4 w-4" />Reference audio or video</span><input required type="file" accept="audio/*,video/*,.wav,.mp3,.m4a,.mp4,.webm" onChange={e => setReferenceFile(e.target.files?.[0] || null)} className="block w-full text-xs text-slate-400 file:mr-3 file:rounded-lg file:border-0 file:bg-slate-700 file:px-3 file:py-2 file:text-xs file:text-white" />{referenceFile && <span className="mt-2 block text-xs text-cyan-300">{referenceFile.name}</span>}</label>
      <div><label htmlFor="video-maker-password" className="mb-2 flex items-center gap-2 text-sm font-bold text-slate-100"><LockKeyhole className="h-4 w-4 text-amber-300" />Video Maker password</label><input id="video-maker-password" type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" className="w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-sm text-white outline-none placeholder:text-slate-500 focus:border-amber-400" required /></div>
      <label className="flex items-start gap-3 rounded-xl border border-slate-800 bg-slate-950/60 p-4 text-xs leading-5 text-slate-400"><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} className="mt-0.5 accent-cyan-400" /><span>I own or have permission to use the voice reference selected for this video.</span></label>
      <button type="submit" disabled={busy} className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl bg-cyan-500 px-5 py-3 font-bold text-slate-950 disabled:cursor-not-allowed disabled:opacity-60">{busy ? <><Loader2 className="h-4 w-4 animate-spin" />Generating…</> : <><Play className="h-4 w-4 fill-current" /><Sparkles className="h-4 w-4" />Generate {aspectRatio} video</>}</button>
    </form>
    {!API_BASE && <div className="flex items-start gap-3 rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 text-sm text-amber-100"><AlertCircle className="h-5 w-5 shrink-0" /><span>Set <code>VITE_VIDEO_MAKER_API_URL</code> after the Worker is deployed.</span></div>}
    {error && <div role="alert" className="flex items-start gap-3 rounded-xl border border-red-500/30 bg-red-500/5 p-4 text-sm text-red-200"><AlertCircle className="h-5 w-5 shrink-0" /><span>{error}</span></div>}
    {job && <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5"><div className="flex flex-wrap items-center justify-between gap-3"><div><p className="text-xs font-bold uppercase tracking-wider text-slate-500">Generation job</p><p className="mt-1 font-mono text-xs text-slate-400">{job.id}</p></div><span className="inline-flex items-center gap-2 rounded-full bg-cyan-500/10 px-3 py-1.5 text-xs font-bold text-cyan-300">{job.status === 'complete' ? <CheckCircle2 className="h-4 w-4" /> : <Loader2 className="h-4 w-4 animate-spin" />}{statusLabel(job.status)}</span></div>{job.message && <p className="mt-3 text-sm text-slate-300">{job.message}</p>}{job.storyboard && <div className="mt-5 space-y-3 rounded-xl border border-slate-800 bg-slate-950/70 p-4"><p className="text-xs font-bold uppercase tracking-wider text-slate-500">Generated metadata · {job.storyboard.aspectRatio}</p>{job.storyboard.title && <div><p className="text-xs text-slate-500">Title</p><p className="mt-1 text-sm font-semibold text-white">{job.storyboard.title}</p><button onClick={() => void copyText('title', job.storyboard?.title || '')} className="mt-2 rounded-md border border-slate-700 px-2.5 py-1 text-xs text-slate-300">{copied === 'title' ? 'Copied' : 'Copy title'}</button></div>}{job.storyboard.description && <div><p className="text-xs text-slate-500">Description</p><p className="mt-1 text-sm text-slate-300">{job.storyboard.description}</p></div>}{!!job.storyboard.hashtags?.length && <div><p className="text-xs text-slate-500">Hashtags</p><p className="mt-1 text-sm text-cyan-300">{job.storyboard.hashtags.join(' ')}</p></div>}</div>}{job.status === 'complete' && <button onClick={download} className="mt-4 inline-flex items-center gap-2 rounded-lg bg-emerald-500 px-4 py-2.5 text-sm font-bold text-slate-950"><Download className="h-4 w-4" />Download final MP4</button>}</div>}
  </section>;
}
