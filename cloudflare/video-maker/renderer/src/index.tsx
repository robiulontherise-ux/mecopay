import React from 'react';
import { registerRoot, Composition, useCurrentFrame, useVideoConfig, interpolate, Easing, Audio, staticFile, AbsoluteFill } from 'remotion';

type Scene = { narration: string; visual: string; emotion: string };
type Props = { title: string; description?: string; scenes: Scene[]; sceneDurations: number[]; durationInFrames: number; audioFile: string };

const colors: Record<string, string> = {
  calm: '#0f172a', serious: '#111827', urgent: '#3f1015', hopeful: '#082f49', neutral: '#07111f', curious: '#172554',
};

const VideoMaker: React.FC<Props> = ({ title, scenes, sceneDurations, durationInFrames, audioFile }) => {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  let start = 0;
  let activeIndex = 0;
  for (let i = 0; i < sceneDurations.length; i++) {
    if (frame < start + sceneDurations[i]) { activeIndex = i; break; }
    start += sceneDurations[i];
    activeIndex = Math.min(i + 1, sceneDurations.length - 1);
  }
  const scene = scenes[activeIndex] || { narration: '', visual: '', emotion: 'neutral' };
  const localFrame = Math.max(0, frame - sceneDurations.slice(0, activeIndex).reduce((sum, value) => sum + value, 0));
  const opacity = interpolate(localFrame, [0, Math.max(1, fps * 0.5)], [0, 1], { extrapolateRight: 'clamp', easing: Easing.out(Easing.cubic) });
  const zoom = interpolate(localFrame, [0, Math.max(1, (sceneDurations[activeIndex] || fps * 8))], [1.02, 1.12], { extrapolateRight: 'clamp' });
  const background = colors[(scene.emotion || 'neutral').toLowerCase()] || colors.neutral;
  const accent = activeIndex % 2 === 0 ? '#22d3ee' : '#34d399';

  return <AbsoluteFill style={{ backgroundColor: background, color: 'white', fontFamily: 'Arial, sans-serif', overflow: 'hidden' }}>
    <Audio src={staticFile(audioFile)} />
    <AbsoluteFill style={{ opacity: 0.2, transform: `scale(${zoom})`, backgroundImage: `linear-gradient(135deg, transparent 49.8%, ${accent} 50%, transparent 50.2%), linear-gradient(45deg, transparent 49.8%, ${accent} 50%, transparent 50.2%)`, backgroundSize: '100px 100px' }} />
    <AbsoluteFill style={{ padding: `${height * 0.085}px ${width * 0.09}px`, justifyContent: 'space-between', opacity }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: Math.round(width * 0.018), letterSpacing: 3, textTransform: 'uppercase', color: accent }}>
        <span>{title}</span><span>{String(activeIndex + 1).padStart(2, '0')} / {String(scenes.length).padStart(2, '0')}</span>
      </div>
      <div style={{ maxWidth: '88%', transform: `translateY(${Math.sin(frame / fps) * 5}px)` }}>
        <div style={{ width: 90, height: 7, borderRadius: 9, backgroundColor: accent, marginBottom: 32 }} />
        <div style={{ fontSize: Math.round(width * 0.045), lineHeight: 1.12, fontWeight: 800, textShadow: '0 6px 30px rgba(0,0,0,0.35)' }}>{scene.visual || scene.narration.slice(0, 160)}</div>
        <div style={{ marginTop: 28, maxWidth: 1050, fontSize: Math.round(width * 0.018), lineHeight: 1.55, color: '#cbd5e1' }}>{scene.narration.slice(0, 230)}</div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, fontSize: Math.round(width * 0.014), color: '#94a3b8' }}>
        <span style={{ width: 70, height: 2, background: accent }} /><span>{(scene.emotion || 'neutral').toUpperCase()}</span><span style={{ marginLeft: 'auto' }}>MECOPAY DOCUMENTARY</span>
      </div>
    </AbsoluteFill>
  </AbsoluteFill>;
};

const Root: React.FC = () => <Composition
  id="VideoMaker"
  component={VideoMaker}
  width={1920}
  height={1080}
  fps={30}
  durationInFrames={300}
  defaultProps={{ title: 'Documentary', description: '', scenes: [{ narration: '', visual: '', emotion: 'neutral' }], sceneDurations: [300], durationInFrames: 300, audioFile: 'narration.wav' }}
  calculateMetadata={({ props }) => ({ durationInFrames: Math.max(30, props.durationInFrames) })}
/>;

registerRoot(Root);
