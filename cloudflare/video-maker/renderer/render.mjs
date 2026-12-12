import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { bundle } from '@remotion/bundler';
import { renderMedia, selectComposition } from '@remotion/renderer';

const [propsPath, outputPath] = process.argv.slice(2);
if (!propsPath || !outputPath) throw new Error('Usage: node render.mjs <props.json> <output.mp4>');
const inputProps = JSON.parse(await readFile(propsPath, 'utf8'));
const serveUrl = await bundle({
  entryPoint: path.resolve('/app/renderer/src/index.tsx'),
  publicDir: process.env.VIDEO_JOB_PUBLIC_DIR,
  onProgress: (progress) => process.stdout.write(`bundle ${Math.round(progress * 100)}%\n`),
});
const browserExecutable = process.env.CHROME_EXECUTABLE || '/usr/bin/chromium';
const composition = await selectComposition({
  serveUrl,
  id: 'VideoMaker',
  inputProps,
  browserExecutable,
});
await renderMedia({
  composition,
  serveUrl,
  codec: 'h264',
  outputLocation: outputPath,
  inputProps,
  browserExecutable,
  concurrency: 2,
  onProgress: ({ progress }) => process.stdout.write(`render ${Math.round(progress * 100)}%\n`),
});
