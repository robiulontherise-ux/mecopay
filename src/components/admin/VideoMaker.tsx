import { FormEvent, useEffect, useRef, useState } from 'react';

const API_BASE = (import.meta as any).env.VITE_VIDEO_MAKER_API_URL || 'https://mecopay-video-maker.robiulontherise.workers.dev';

type JobStatus = {
  id: string;
  state: 'queued' | 'running' | 'completed' | 'failed';
  startedAt?: number;
  message?: string;
};

function formatElapsed(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours} ঘণ্টা ${minutes} মিনিট ${seconds} সেকেন্ড`;
  if (minutes > 0) return `${minutes} মিনিট ${seconds} সেকেন্ড`;
  return `${seconds} সেকেন্ড`;
}

const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export default function VideoMaker() {
  const [topic, setTopic] = useState('');
  const [script, setScript] = useState('');
  const [password, setPassword] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [status, setStatus] = useState('');
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    if (!isGenerating || !startedAt) return;
    const timer = window.setInterval(() => setElapsed(Date.now() - startedAt), 1000);
    return () => window.clearInterval(timer);
  }, [isGenerating, startedAt]);

  async function pollJob(jobId: string, submittedPassword: string) {
    while (alive.current) {
      await wait(5000);
      if (!alive.current) return;
      try {
        const response = await fetch(`${API_BASE}/api/jobs/${encodeURIComponent(jobId)}`, {
          method: 'GET',
          headers: { 'X-Video-Maker-Password': submittedPassword },
          credentials: 'omit',
          cache: 'no-store',
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'স্ট্যাটাস পাওয়া যায়নি।');
        const job = data.job as JobStatus;
        if (job.startedAt) setStartedAt(job.startedAt);
        if (job.state === 'completed') {
          setStatus('সম্পন্ন হয়েছে।');
          setIsGenerating(false);
          return;
        }
        if (job.state === 'failed') {
          setStatus(job.message || 'কাজটি সম্পন্ন হয়নি।');
          setIsGenerating(false);
          return;
        }
        setStatus(`ভিডিও তৈরি চলছে — ${formatElapsed(Date.now() - (job.startedAt || Date.now()))} ধরে চলছে।`);
      } catch (error) {
        if (!alive.current) return;
        setStatus(error instanceof Error ? error.message : 'স্ট্যাটাস যাচাই করা যায়নি।');
        setIsGenerating(false);
        return;
      }
    }
  }

  async function handleGenerate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isGenerating) return;
    if (!topic.trim() || !script.trim() || !password) {
      setStatus('টপিক, স্ক্রিপ্ট ও পাসওয়ার্ড পূরণ করুন।');
      return;
    }

    setIsGenerating(true);
    setStatus('অনুরোধ পাঠানো হচ্ছে…');
    setElapsed(0);
    const submittedPassword = password;

    try {
      const response = await fetch(`${API_BASE}/api/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'omit',
        body: JSON.stringify({ topic, script, password: submittedPassword }),
      });
      const data = await response.json();
      if (response.status === 409 && data.jobId) {
        const startTime = data.job?.startedAt || Date.now();
        setStartedAt(startTime);
        setStatus(`একটি ভিডিও তৈরি চলছে — ${formatElapsed(Date.now() - startTime)} ধরে চলছে।`);
        await pollJob(data.jobId, submittedPassword);
        return;
      }
      if (!response.ok) throw new Error(data.error || 'অনুরোধ গ্রহণ করা যায়নি।');

      const startTime = data.job?.startedAt || Date.now();
      setStartedAt(startTime);
      setStatus(`ভিডিও তৈরি চলছে — ${formatElapsed(Date.now() - startTime)} ধরে চলছে।`);
      await pollJob(data.jobId, submittedPassword);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Worker-এর সঙ্গে সংযোগ করা যায়নি।');
      setIsGenerating(false);
    }
  }

  return (
    <section className="mx-auto w-full max-w-5xl">
      <div className="mb-7">
        <p className="text-xs font-bold uppercase tracking-[0.24em] text-emerald-400">Admin Panel</p>
        <h1 className="mt-2 text-3xl font-bold text-white">Video Maker</h1>
        <p className="mt-2 text-sm text-slate-400">টপিক ও স্ক্রিপ্ট দিন, তারপর ভিডিও তৈরি শুরু করুন।</p>
      </div>

      <form onSubmit={handleGenerate} className="space-y-5 rounded-2xl border border-slate-800 bg-slate-900/50 p-5 sm:p-7">
        <label className="block">
          <span className="mb-2 block text-sm font-semibold text-slate-200">টপিকের নাম</span>
          <input
            value={topic}
            onChange={(event) => setTopic(event.target.value)}
            autoComplete="off"
            className="w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-white outline-none transition focus:border-emerald-500"
            placeholder="ভিডিওর টপিক লিখুন"
            required
          />
        </label>

        <label className="block">
          <span className="mb-2 block text-sm font-semibold text-slate-200">স্ক্রিপ্ট</span>
          <textarea
            value={script}
            onChange={(event) => setScript(event.target.value)}
            className="min-h-[300px] w-full resize-y rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-white outline-none transition focus:border-emerald-500"
            placeholder="আপনার স্ক্রিপ্ট এখানে copy-paste করুন"
            required
          />
        </label>

        <label className="block">
          <span className="mb-2 block text-sm font-semibold text-slate-200">Worker Password</span>
          <input
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="current-password"
            className="w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-3 text-white outline-none transition focus:border-emerald-500"
            placeholder="Cloudflare Worker Secret-এর password"
            required
          />
        </label>

        <button
          type="submit"
          disabled={isGenerating}
          className="w-full rounded-xl bg-emerald-500 px-5 py-3.5 text-sm font-bold text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto sm:min-w-48"
        >
          {isGenerating ? 'তৈরি হচ্ছে…' : 'Generate Video'}
        </button>

        {status && (
          <p role="status" aria-live="polite" className="rounded-lg border border-slate-800 bg-slate-950/80 px-4 py-3 text-sm text-slate-200">
            {status}
            {isGenerating && startedAt && <span className="ml-1 text-slate-400">({formatElapsed(elapsed)})</span>}
          </p>
        )}
      </form>
    </section>
  );
}
