# MecoPay Video Maker

A new Cloudflare stack for the admin Video Maker. It is deliberately isolated under `cloudflare/video-maker/`; the only existing app integration is a new Admin menu item and a guarded component render in `src/components/DashboardShell.tsx`.

## Runtime flow

1. The existing Admin Panel shows **Video Maker** only for the account's existing admin check.
2. The page accepts a topic, a free-length script text area, the Worker password, and one **Generate Video** button. It shows only running elapsed time or completion/failure text.
3. `POST /api/jobs` checks `VIDEO_MAKER_PASSWORD`, checks the required R2 inputs, claims a global Durable Object lock, saves the topic/script temporarily to R2, and creates a Cloudflare Workflow. Script/password are not printed in logs; the password is not written to R2.
4. The Workflow reads `blueprint.pdf` from R2, converts it to Markdown with Workers AI, asks Llama 4 Scout for a Bengali narration and blueprint-driven scene plan, and stores the temporary plan in R2.
5. The first run extracts a short speech segment from the one-time reference video in the Container, transcribes that segment with Workers AI Whisper, and caches the WAV + transcript in the references bucket. Later runs reuse that cached prompt. The full 15-minute source video is not resent to TTS for every job.
6. The standard-4 Container uses IndicF5 to synthesize Bengali narration and Remotion/FFmpeg to render the motion-graphics MP4. The Workflow streams the result to `outputs/<job-id>.mp4` in the private output bucket.
7. A single named Container Durable Object plus the coordinator lock ensures only one render runs at a time. The Container sleeps after its configured inactivity timeout.

## R2 buckets and keys

Create/use exactly these new private buckets:

- `mecopay-video-blueprints` — upload the PDF as `blueprint.pdf`.
- `mecopay-video-references` — upload the source reference video as `voice-reference.mp4`. The first successful workflow adds `voice-reference-prompt.wav` and `voice-reference-prompt.txt` here; keep these files to reuse the sample. To replace the voice sample, delete the two cached prompt files before replacing the source video.
- `mecopay-video-outputs` — final videos are stored under `outputs/<job-id>.mp4`; temporary job inputs/plans are deleted when the workflow ends.

Buckets are private. The app intentionally has no file upload, download, copy, or publishing controls; R2 management remains manual.

## Cloudflare Worker secrets

Set these in the `mecopay-video-maker` Worker after deploying:

- `VIDEO_MAKER_PASSWORD` — the password the admin types on the page.
- `INDICF5_HF_TOKEN` — a Hugging Face token for an account that has first accepted the gated `ai4bharat/IndicF5` model access conditions. IndicF5's model card requires explicit permission for every cloned voice.

IndicF5 is gated at Hugging Face. Without the accepted model access and `INDICF5_HF_TOKEN`, the page will reject generation before starting a job. The HF token is forwarded only to the private Container environment and is never sent to the browser.

## Local validation and deployment

From this directory:

```sh
npm ci
npm run check
npm run deploy
```

The GitHub Actions workflow deploys the Worker when changes to this folder land on `main`. Configure the repository Actions secret `CLOUDFLARE_API_TOKEN` for CI. The Worker URL is `https://mecopay-video-maker.robiulontherise.workers.dev`.

## Practical limits

The form has no HTML character cap, but Cloudflare request and Workflow payload limits still apply; Worker requests above the configured safety ceiling are rejected. The standard-4 has 4 vCPU, 12 GiB RAM, and 20 GB disk, but no guaranteed GPU. Fifteen-minute output is supported as a target; CPU-only voice synthesis and rendering time must be benchmarked with the uploaded blueprint and reference media. Cloudflare's Container, Workers AI, Workflow, and R2 usage may incur charges beyond the base Workers Paid plan.
