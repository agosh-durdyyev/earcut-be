---
name: video-spec
description: Change how Earcut videos are built or drawn — the VideoSpec type, scenes, layers, cuts, looks, text. Use for any change to earcut-be/src/video*.ts or earcut-dashboard/src/video/. Covers keeping both repos in sync and the deploy order.
---

# Changing the VideoSpec

Every Earcut video is a JSON **VideoSpec**: scenes (`hook`, `body`, `end`) with layers inside them (footage cuts, text, lyrics, product card, voiceover).

- **The backend builds it:** `earcut-be/src/video.ts` (`buildSpec`, `cutFootage`), plus `video-text.ts` and `video-sequence.ts`.
- **The dashboard draws it:** `earcut-dashboard/src/video/EarcutVideo.tsx`, both in the browser preview and in the server render.
- **The type is copied:** `earcut-dashboard/src/video/spec.ts` starts with `// Copied from earcut-be/src/video.ts — keep in sync.`

## Steps
1. Change the types in `earcut-be/src/video.ts` and copy them **exactly** into `earcut-dashboard/src/video/spec.ts`.
2. Update `buildSpec` in the backend and `EarcutVideo.tsx` in the dashboard.
3. Check both: run `npm run typecheck` in earcut-be, and `npm run build` in earcut-dashboard (this also builds the Remotion bundle).
4. **Deploy the dashboard first.** The renderer loads the composition from `https://app.earcut.com/remotion/` (`REMOTION_SERVE_URL`). A backend that emits a new spec before the dashboard can draw it gives broken renders.
5. Then deploy the backend (see `deploy-backend`).

## Rules for cuts
- Cuts land on the beat grid from `analyze.ts`.
- A cut must never outlast its footage clip, or the video freezes on the last frame. Prefer clips with 0.1 s to spare, and split long cuts (`fitCuts`).
- Shots that follow the lyrics replace a cut's clip only when the new clip is long enough.
