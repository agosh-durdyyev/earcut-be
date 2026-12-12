# Earcut API contract (earcut-be ⇄ earcut-dashboard)

Base URL: `http://localhost:8787` (dashboard reads `VITE_API_URL`). JSON in, JSON out. Errors: `{ "error": string }`.

| Method | Path | Body | Returns | Status |
|---|---|---|---|---|
| GET | `/health` | — | `{ ok: true }` | ✅ |
| POST | `/hooks` | `{ artist, title, genre?, lyrics?, template, count? }` | `{ hooks: [{ text, angle, why }] }` | ✅ |
| POST | `/analyze` | multipart: `audio` (mp3/wav/m4a), `lyrics?` (one line per row), `title?`, `artist?`, `hookLength?` (s, default 15) | `Song` (below) | ✅ |
| GET | `/songs/:id` | — | `Song` | ✅ |
| PATCH | `/songs/:id` | `{ hook?: { start, end }, lyrics?: string }` — hook handles moved / lyrics edited; re-times lyrics | `Song` | ✅ |
| GET | `/songs/:id/audio` | — | the audio file (for the waveform player) | ✅ |
| GET | `/markets` | — | `{ markets: {RO, ES, LATAM, BR, TR, PL, DE, FR, IT, US}, templates }` | ✅ |
| POST | `/plan` | `{ songId? \| artist+title, genre?, lyrics?, markets: string[], templates?, postsPerMarket? (7) }` | `Plan` (below) — one Claude call per market, in parallel (~12 s for 3) | ✅ |
| GET | `/plan/:id` | — | `Plan` | ✅ |
| POST | `/pack` | `{ songId, templates: string[], hooksPerTemplate: 3 }` | `{ packId, videos: [{ id, template, hook, status }] }` | ⏳ |
| GET | `/pack/:packId` | — | same as above, `status: queued|rendering|ready`, `url` when ready | ⏳ |
| POST | `/render` | `{ videoId, hook }` (swap hook) | `{ videoId, version, status }` | ⏳ |

Templates: `pov_text`, `reply_to_fan`, `green_screen`, `lyric_react`.
Hook angles: `relatable`, `curiosity`, `lyric_spotlight`, `challenge`, `story`.
Every video carries `label: "ai_assisted" | "human_filmed" | "mixed"`.

## Auth and storage

- Every endpoint except `GET /health`, `POST /auth/google` and `GET /markets` needs `Authorization: Bearer <token>`.
  Get the token from `POST /auth/google { credential }` (Google Identity Services ID token) → `{ token, user }`. Tokens last 7 days.
- Data lives in Railway Postgres (`DATABASE_URL`); schema is created on boot by `src/db.ts`.
  Tables: users, songs, plans, brand_kits, videos, video_versions, approvals.
- Songs and plans belong to the user who created them. Other users get `404`.
- Audio and renders are stored on a Railway volume mounted at `/app/uploads`.
- `GET /songs` and `GET /plans` list the signed-in user's items, newest first.

## Song

```ts
{
  songId: string; title?: string; artist?: string;
  durationSec: number; bpm: number;          // tempo folded into 85–175
  beats: number[]; bars: number[];           // seconds; bars = every 4th beat
  hook: { start: number; end: number; score: number }; // loudest 15 s, starts on a bar
  lyrics: { t: number; end: number; text: string }[];  // lines spread over the hook on bar lines
  peaks: number[];                           // 240 values 0..1 for drawing the waveform
}
```

Analysis runs locally (ffmpeg decode + energy-based tempo/beat tracking), ~0.1 s for a 90 s song.
Lyric timing is an even spread, not speech recognition — the studio lets the user nudge lines.

## Plan (multi-market release week)

```ts
{
  planId: string; songId?: string; song: { artist, title }; createdAt: string;
  markets: {
    market: "RO" | "ES" | ...; name: string; language: string; tz: string;
    localNote: string;                 // what was adapted for this audience (English)
    posts: {                           // sorted by day, then time
      day: number;                     // -3..6, 0 = release day
      time: string;                    // local HH:MM
      template: "pov_text" | "reply_to_fan" | "green_screen" | "lyric_react";
      hook: string; caption: string;   // in the market language
      angle: "relatable" | "curiosity" | "lyric_spotlight" | "challenge" | "story";
      goal: string;                    // what the post does in the week (English)
    }[];
  }[];
  errors: { market, error }[];         // markets that failed (others still returned)
}
```

## Videos and rendering

| Method | Path | What it does |
|---|---|---|
| POST | /videos `{planId, market, index}` | Builds (or returns) the video for one planned post. Rebuilds a new version if the post's hook, caption or template changed. |
| GET | /videos?planId= | Videos of a plan, with `status` (draft, queued, rendering, ready, failed), `progress`, `downloadUrl` (signed, 24 h, only when the MP4 matches the current version) and `stale`. Also returns `voiceoverEnabled` for Studio. |
| GET | /videos/:id | One video, same shape, plus its VideoSpec. |
| PATCH | /videos/:id/text `{version, edits: [{key, text}]}` | Saves edits to on-screen text as a new video version. Keys use `sceneId/layerId/field`, with `line-N` for zero-based lyric lines. Returns 409 if the submitted version is stale. |
| POST | /videos/:id/voiceover `{voiceId?}` | Generates a localized script and stock voice for a green-screen or story post. Returns the video with the updated `spec.voiceover` layer and signed `voiceoverUrl`. Omit `voiceId` to use the market default. Repeating the request for the current voice reuses the saved version. |
| POST | /videos/:id/render | Queues an MP4 render (Remotion, 1080×1920, H.264 + AAC). Poll GET /videos/:id. |
| POST | /plans/:id/render | Queues every video of the plan without a current MP4. |
| GET | /plans/:id/pack-link | Signed link (1 h) to a zip of the finished MP4s, `schedule.csv` and a README. |
| GET | /media/audio/:songId, /media/voiceover/:hash, /media/video/:id, /media/pack/:id | Signed, expiring media links (no auth header needed; HMAC with a per-kind prefix). Both audio routes support byte ranges. |

Renders run one at a time in the API process. The composition is loaded from `REMOTION_SERVE_URL` (default `https://app.earcut.com/remotion/`, built by the dashboard), so preview and render use identical code. Renders interrupted by a restart are re-queued on boot. MP4s live on the volume under `uploads/renders/`.

Voiceover generation requires `ELEVENLABS_API_KEY`. The API caches narration MP3s under `uploads/voiceovers/` with word timings in Postgres. Generating a voiceover creates a video version. Render that version to include narration, music ducking, timed captions and the **AI voice** label in the MP4.
