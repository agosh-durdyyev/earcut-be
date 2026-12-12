# Earcut API contract (earcut-be ⇄ earcut-dashboard)

Base URL: `http://localhost:8787` (dashboard reads `VITE_API_URL`). JSON in, JSON out. Errors: `{ "error": string }`.

| Method | Path | Body | Returns | Status |
|---|---|---|---|---|
| GET | `/health` | — | `{ ok: true }` | ✅ |
| POST | `/hooks` | `{ artist, title, genre?, lyrics?, template, count? }` | `{ hooks: [{ text, angle, why }] }` | ✅ |
| POST | `/analyze` | multipart: `audio` file, `lyrics?` | `{ songId, bpm, beats: number[], durationSec, hook: { start, end }, lyrics: [{ t, text }] }` | ⏳ |
| POST | `/pack` | `{ songId, templates: string[], hooksPerTemplate: 3 }` | `{ packId, videos: [{ id, template, hook, status }] }` | ⏳ |
| GET | `/pack/:packId` | — | same as above, `status: queued|rendering|ready`, `url` when ready | ⏳ |
| POST | `/render` | `{ videoId, hook }` (swap hook) | `{ videoId, version, status }` | ⏳ |

Templates: `pov_text`, `reply_to_fan`, `green_screen`, `lyric_react`.
Hook angles: `relatable`, `curiosity`, `lyric_spotlight`, `challenge`, `story`.
Every video carries `label: "ai_assisted" | "human_filmed" | "mixed"`.
