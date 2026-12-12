import React from 'react';
import {
  AbsoluteFill,
  Audio,
  Composition,
  interpolate,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';

const clamp = { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' };

function VisualPanel({ visual, frame, localFrame, sceneNumber }) {
  const text = String(visual || '').toLowerCase();
  const pulse = 0.92 + 0.08 * Math.sin(localFrame / 13);
  const common = { position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', overflow: 'hidden' };

  if (/chart|graph|পরিসংখ্যান|তথ্যচিত্র/.test(text)) {
    const heights = [38, 64, 48, 83, 58, 94];
    return <div style={{ ...common, alignItems: 'end', gridTemplateColumns: 'repeat(6, 1fr)', gap: 16, padding: 60, borderBottom: '2px solid #34d399' }}>
      {heights.map((height, index) => <div key={index} style={{ height: `${height}%`, width: '100%', borderRadius: 12, background: index === (sceneNumber % heights.length) ? 'linear-gradient(180deg,#5eead4,#10b981)' : 'linear-gradient(180deg,#334155,#0f766e)', transform: `scaleY(${pulse})`, transformOrigin: 'bottom', boxShadow: '0 0 35px #10b98133' }} />)}
    </div>;
  }
  if (/timeline|সময়রেখা|ধাপ/.test(text)) {
    return <div style={{ ...common, padding: 56 }}>
      <div style={{ width: '100%', height: 8, borderRadius: 20, background: '#1e293b', position: 'relative' }}>
        <div style={{ width: `${35 + (sceneNumber * 11) % 60}%`, height: '100%', background: 'linear-gradient(90deg,#38bdf8,#34d399)', borderRadius: 20 }} />
        {[0, 1, 2, 3].map((i) => <div key={i} style={{ position: 'absolute', left: `${i * 32}%`, top: -15, width: 38, height: 38, borderRadius: 99, background: i === sceneNumber % 4 ? '#5eead4' : '#334155', border: '4px solid #0f172a', boxShadow: i === sceneNumber % 4 ? '0 0 24px #5eead4' : 'none' }} />)}
      </div>
    </div>;
  }
  if (/diagram|flow|চিত্র|সংযোগ/.test(text)) {
    return <div style={{ ...common, padding: 32 }}>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 26, width: '86%', transform: `scale(${pulse})` }}>
        {['A', 'B', 'C', 'D'].map((label, index) => <div key={label} style={{ minHeight: 104, display: 'grid', placeItems: 'center', borderRadius: 24, border: '1px solid #5eead466', background: index === sceneNumber % 4 ? '#0f766e' : '#0f172a', color: '#ecfeff', fontSize: 28, fontWeight: 800, boxShadow: '0 12px 35px #0008' }}>{label}</div>)}
      </div>
    </div>;
  }
  if (/quote|উদ্ধৃতি|বক্তব্য/.test(text)) {
    return <div style={{ ...common, padding: 30 }}>
      <div style={{ width: '88%', padding: 50, borderRadius: 28, background: 'linear-gradient(135deg,#0f172a,#134e4a)', border: '1px solid #5eead455', boxShadow: '0 20px 70px #0008', transform: `translateY(${Math.sin(localFrame / 20) * 8}px)` }}>
        <div style={{ color: '#5eead4', fontSize: 74, lineHeight: 0.8, fontWeight: 900 }}>“</div>
        <div style={{ height: 12, width: '82%', margin: '28px 0 16px', borderRadius: 10, background: '#ccfbf1' }} />
        <div style={{ height: 10, width: '58%', borderRadius: 10, background: '#94a3b8' }} />
      </div>
    </div>;
  }
  return <div style={{ ...common }}>
    <div style={{ position: 'absolute', width: 440, height: 440, borderRadius: '50%', border: '1px solid #5eead433', transform: `scale(${pulse}) rotate(${frame / 4}deg)` }} />
    <div style={{ position: 'absolute', width: 300, height: 300, borderRadius: '50%', border: '2px solid #38bdf866', transform: `scale(${1.1 - pulse / 10}) rotate(${-frame / 5}deg)` }} />
    <div style={{ width: 190, height: 190, borderRadius: 42, background: 'linear-gradient(135deg,#0f766e,#0e7490)', transform: `rotate(${Math.sin(localFrame / 22) * 12}deg) scale(${pulse})`, boxShadow: '0 0 90px #14b8a655' }} />
  </div>;
}

function BlueprintVideo({ title, scenes, audioFileName }) {
  const frame = useCurrentFrame();
  const { durationInFrames } = useVideoConfig();
  const safeScenes = Array.isArray(scenes) && scenes.length ? scenes : [{ heading: title, body: '', visual: '', motion: '' }];
  const weights = safeScenes.map((scene) => Math.max(4, Number(scene.seconds) || 15));
  const totalWeight = weights.reduce((sum, value) => sum + value, 0);
  let cursor = 0;
  const boundaries = weights.map((weight) => {
    cursor += Math.max(1, Math.round((weight / totalWeight) * durationInFrames));
    return cursor;
  });
  boundaries[boundaries.length - 1] = durationInFrames;
  let sceneIndex = boundaries.findIndex((end) => frame < end);
  if (sceneIndex < 0) sceneIndex = safeScenes.length - 1;
  const sceneStart = sceneIndex === 0 ? 0 : boundaries[sceneIndex - 1];
  const scene = safeScenes[sceneIndex] || safeScenes[safeScenes.length - 1];
  const localFrame = Math.max(0, frame - sceneStart);
  const fadeIn = interpolate(localFrame, [0, 18], [0, 1], clamp);
  const fadeOutStart = Math.max(0, boundaries[sceneIndex] - sceneStart - 12);
  const fadeOut = interpolate(localFrame, [fadeOutStart, Math.max(fadeOutStart + 1, boundaries[sceneIndex] - sceneStart)], [1, 0], clamp);
  const opacity = Math.min(fadeIn, Math.max(0, fadeOut));
  const lift = interpolate(localFrame, [0, 24], [32, 0], clamp);

  return <AbsoluteFill style={{ backgroundColor: '#050b16', color: '#f8fafc', fontFamily: 'Noto Sans Bengali, Noto Sans, sans-serif', overflow: 'hidden' }}>
    <Audio src={staticFile(audioFileName || 'narration.wav')} />
    <AbsoluteFill style={{ background: 'radial-gradient(circle at 78% 44%, #0f766e33 0%, transparent 38%), radial-gradient(circle at 12% 16%, #0369a122 0%, transparent 32%), linear-gradient(145deg,#06101d,#080d17 65%,#071b1b)' }} />
    <div style={{ position: 'absolute', inset: 0, opacity: 0.08, backgroundImage: 'linear-gradient(#94a3b8 1px, transparent 1px), linear-gradient(90deg, #94a3b8 1px, transparent 1px)', backgroundSize: '72px 72px' }} />
    <div style={{ position: 'absolute', top: 52, left: 76, right: 76, display: 'flex', justifyContent: 'space-between', alignItems: 'center', color: '#a7f3d0', fontSize: 20, fontWeight: 700, letterSpacing: 3 }}>
      <span>{String(title || 'VIDEO').toUpperCase()}</span><span>{String(sceneIndex + 1).padStart(2, '0')} / {String(safeScenes.length).padStart(2, '0')}</span>
    </div>
    <div style={{ position: 'absolute', left: 76, top: 180, bottom: 150, width: '49%', display: 'flex', flexDirection: 'column', justifyContent: 'center', opacity, transform: `translateY(${lift}px)` }}>
      <div style={{ width: 94, height: 6, borderRadius: 6, background: 'linear-gradient(90deg,#5eead4,#38bdf8)', marginBottom: 34 }} />
      <div style={{ fontSize: 56, fontWeight: 800, lineHeight: 1.22, letterSpacing: -1 }}>{scene.heading || ''}</div>
      <div style={{ marginTop: 28, maxWidth: 820, color: '#cbd5e1', fontSize: 30, lineHeight: 1.55 }}>{scene.body || ''}</div>
      <div style={{ marginTop: 40, color: '#5eead4', fontSize: 16, letterSpacing: 2, textTransform: 'uppercase' }}>{String(scene.motion || 'Blueprint motion').slice(0, 80)}</div>
    </div>
    <div style={{ position: 'absolute', right: 64, top: 170, bottom: 145, width: '42%', borderRadius: 36, background: 'linear-gradient(155deg,#0f172acc,#0b1f28dd)', border: '1px solid #94a3b833', boxShadow: '0 30px 90px #0008', opacity, overflow: 'hidden' }}>
      <VisualPanel visual={scene.visual} frame={frame} localFrame={localFrame} sceneNumber={sceneIndex} />
    </div>
    <div style={{ position: 'absolute', left: 76, right: 76, bottom: 64, height: 4, borderRadius: 10, background: '#1e293b' }}>
      <div style={{ width: `${Math.min(100, (frame / Math.max(1, durationInFrames - 1)) * 100)}%`, height: '100%', borderRadius: 10, background: 'linear-gradient(90deg,#34d399,#38bdf8)' }} />
    </div>
  </AbsoluteFill>;
}

export function RemotionRoot() {
  return <Composition
    id="BlueprintVideo"
    component={BlueprintVideo}
    width={1920}
    height={1080}
    fps={30}
    durationInFrames={300}
    defaultProps={{ title: '', scenes: [], durationInFrames: 300, audioFileName: 'narration.wav' }}
    calculateMetadata={({ props }) => ({ durationInFrames: Math.max(1, Number(props.durationInFrames) || 300) })}
  />;
}
