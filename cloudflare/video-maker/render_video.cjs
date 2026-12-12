const fs = require('node:fs');
const path = require('node:path');
const { bundle } = require('@remotion/bundler');
const { renderMedia, selectComposition } = require('@remotion/renderer');

async function main() {
  const configPath = process.argv[2];
  if (!configPath) throw new Error('render config path is required');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const publicDir = config.publicDir;
  fs.mkdirSync(publicDir, { recursive: true });
  fs.copyFileSync(config.audioPath, path.join(publicDir, 'narration.wav'));

  const serveUrl = await bundle({
    entryPoint: path.join(__dirname, 'remotion', 'index.jsx'),
    publicDir,
    outDir: path.join(path.dirname(configPath), 'remotion-bundle'),
    webpackOverride: (webpackConfig) => ({
      ...webpackConfig,
      resolve: {
        ...webpackConfig.resolve,
        fallback: { ...(webpackConfig.resolve?.fallback || {}), fs: false },
      },
    }),
  });

  const inputProps = {
    title: config.title || '',
    scenes: config.scenes || [],
    durationInFrames: config.durationInFrames,
    audioFileName: 'narration.wav',
  };
  const composition = await selectComposition({
    serveUrl,
    id: 'BlueprintVideo',
    inputProps,
  });

  await renderMedia({
    composition,
    serveUrl,
    codec: 'h264',
    outputLocation: config.outputPath,
    inputProps,
    concurrency: 2,
    crf: 22,
    pixelFormat: 'yuv420p',
    chromiumOptions: {
      executablePath: process.env.REMOTION_CHROME_EXECUTABLE || '/usr/bin/chromium',
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    },
    logLevel: 'error',
  });
}

main().catch((error) => {
  console.error('Remotion render error:', error?.stack || error);
  process.exit(1);
});
