import React from 'react';
import { registerRoot, Composition, useCurrentFrame, useVideoConfig, interpolate, Easing, Audio, staticFile, AbsoluteFill, Img } from 'remotion';

type Scene = { narration: string; visual: string; emotion: string };
type Props = { title: string; description?: string; aspectRatio: '9:16' | '16:9'; scenes: Scene[]; sceneDurations: number[]; durationInFrames: number; audioFile: string; images?: string[] };

const colors: Record<string, string> = { calm: '#0f172a', serious: '#111827', urgent: '#3f1015', hopeful: '#082f49', neutral: '#07111f', curious: '#172554' };

const VideoMaker: React.FC<Props> = ({ title, scenes, sceneDurations, durationInFrames, audioFile, images = [] }) => {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  let start = 0;
  let activeIndex = 0;
  for (let i = 0; i < sceneDurations.length; i++) {
    if (frame < start + sceneDurations[i]) { activeIndex = i; break; }
    start += sceneDurations[i]; activeIndex = Math.min(i + 1, sceneDurations.length - 1);
  }
  const scene = scenes[activeIndex] || { narration: '', visual: '', emotion: 'neutral' };
  const localFrame = Math.max(0, frame - sceneDurations.slice(0, activeIndex).reduce((sum, value) => sum + value, 0));
  const opacity = interpolate(localFrame, [0, Math.max(1, fps * 0.5)], [0, 1], { extrapolateRight: 'clamp', easing: Easing.out(Easing.cubic) });
  const zoom = interpolate(localFrame, [0, Math.max(1, (sceneDurations[activeIndex] || fps * 8))], [1.02, 1.12], { extrapolateRight: 'clamp' });
  const background = colors[(scene.emotion || 'neutral').toLowerCase()] || colors.neutral;
  const accent = activeIndex % 2 === 0 ? '#22d3ee' : '#34d399';
  const vertical = height > width;
  const image = images[activeIndex];
  const sidePadding = vertical ? width * 0.075 : width * 0.09;
  const titleSize = Math.max(24, Math.round(width * (vertical ? 0.035 : 0.018)));
  const visualSize = Math.max(34, Math.round(width * (vertical ? 0.075 : 0.045)));
  const bodySize = Math.max(20, Math.round(width * (vertical ? 0.032 : 0.018)));

  return <AbsoluteFill style={{ backgroundColor: background, color: 'white', fontFamily: 'Arial, sans-serif', overflow: 'hidden' }}>
    <Audio src={staticFile(audioFile)} />
    {image && <AbsoluteFill style={{ opacity: 0.42, transform: `scale(${zoom})` }}><Img src={staticFile(image)} style={{ width: '100%', height: '100%', objectFit: 'cover' }} /></AbsoluteFill>}
    <AbsoluteFill style={{ opacity: 0.28, backgroundColor: background, backgroundImage: `linear-gradient(135deg, transparent 49.8%, ${accent} 50%, transparent 50.2%), linear-gradient(45deg, transparent 49.8%, ${accent} 50%, transparent 50.2%)`, backgroundSize: vertical ? '70px 70px' : '100px 100px' }} />
    <AbsoluteFill style={{ padding: `${height * (vertical ? 0.055 : 0.085)}px ${sidePadding}px`, justifyContent: 'space-between', opacity }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: titleSize, letterSpacing: vertical ? 1 : 3, textTransform: 'uppercase', color: accent }}><span>{title}</span><span>{String(activeIndex + 1).padStart(2, '0')} / {String(scenes.length).padStart(2, '0')}</span></div>
      <div style={{ maxWidth: vertical ? '94%' : '88%', transform: `translateY(${Math.sin(frame / fps) * 5}px)` }}><div style={{ width: vertical ? 70 : 90, height: 7, borderRadius: 9, backgroundColor: accent, marginBottom: vertical ? 22 : 32 }} /><div style={{ fontSize: visualSize, lineHeight: 1.12, fontWeight: 800, textShadow: '0 6px 30px rgba(0,0,0,0.6)' }}>{scene.visual || scene.narration.slice(0, 160)}</div><div style={{ marginTop: vertical ? 20 : 28, maxWidth: vertical ? '100%' : 1050, fontSize: bodySize, lineHeight: 1.45, color: '#e2e8f0', textShadow: '0 3px 16px rgba(0,0,0,0.65)' }}>{scene.narration.slice(0, vertical ? 180 : 230)}</div></div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, fontSize: Math.max(16, Math.round(width * (vertical ? 0.022 : 0.014))), color: '#cbd5e1' }}><span style={{ width: 55, height: 2, background: accent }} /><span>{(scene.emotion || 'neutral').toUpperCase()}</span><span style={{ marginLeft: 'auto' }}>MECOPAY DOCUMENTARY</span></div>
    </AbsoluteFill>
  </AbsoluteFill>;
};

const Root: React.FC = () => <Composition id="VideoMaker" component={VideoMaker} width={1920} height={1080} fps={30} durationInFrames={300} defaultProps={{ title: 'Documentary', description: '', aspectRatio: '16:9', scenes: [{ narration: '', visual: '', emotion: 'neutral' }], sceneDurations: [300], durationInFrames: 300, audioFile: 'narration.wav', images: [] }} calculateMetadata={({ props }) => ({ width: props.aspectRatio === '9:16' ? 1080 : 1920, height: props.aspectRatio === '9:16' ? 1920 : 1080, durationInFrames: Math.max(30, props.durationInFrames) })} />;

registerRoot(Root);
