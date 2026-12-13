# Earcut architecture: how a song becomes a paid video

**Interactive version: [earcut.com/architecture](https://earcut.com/architecture).** Pick a flow and step through it. Each step's data flows between the boxes, the side panel shows the payload, and every box and arrow links to the code that does it.

The diagram was built with the open-source [architecture-diagram skill](https://github.com/konraddzbik/architecture-diagram-skill) (MIT) for Claude Code. It is **grounded**: it was drawn from the code at earcut-be `afab95e` and earcut-dashboard `25d49c7`, every component and step cites the lines it comes from, and the skill's lint passes with no warnings.

## Components

| Component | What it is | Evidence |
|---|---|---|
| Studio | app.earcut.com, the React 19 dashboard for artists and brands | [src/api.ts:3](https://github.com/agosh-durdyyev/earcut-dashboard/blob/25d49c7/src/api.ts#L3) |
| earcut-be API | Hono + TypeScript on Railway, api.earcut.com | [src/server.ts:109-120](https://github.com/agosh-durdyyev/earcut-be/blob/afab95e/src/server.ts#L109-L120) |
| Claude | claude-opus-5-5: openings, shot lists, the Studio agent | [src/plan.ts:9](https://github.com/agosh-durdyyev/earcut-be/blob/afab95e/src/plan.ts#L9) · [src/agent.ts:177-180](https://github.com/agosh-durdyyev/earcut-be/blob/afab95e/src/agent.ts#L177-L180) |
| Higgsfield Seedance 2.5 | AI shots, 9:16 720p, 5 s each; Veo 3.1 Fast via fal is the fallback | [src/aishots.ts:17-20](https://github.com/agosh-durdyyev/earcut-be/blob/2864ef2/src/aishots.ts#L17-L20) |
| Lyrics | LRCLIB, else ElevenLabs Scribe | [src/lyrics.ts:18-50](https://github.com/agosh-durdyyev/earcut-be/blob/afab95e/src/lyrics.ts#L18-L50) |
| Stock footage | Wikimedia Commons, Pixabay, Pexels | [src/footage.ts:70-90](https://github.com/agosh-durdyyev/earcut-be/blob/afab95e/src/footage.ts#L70-L90) |
| PostgreSQL | All data, Railway private network | [src/db.ts:6-16](https://github.com/agosh-durdyyev/earcut-be/blob/afab95e/src/db.ts#L6-L16) |
| Railway volume | Songs, clips and MP4 renders | [src/footage.ts:25](https://github.com/agosh-durdyyev/earcut-be/blob/afab95e/src/footage.ts#L25) |
| Render queue | @remotion/renderer, H.264 + AAC, resumes after restart | [src/render.ts:22-91](https://github.com/agosh-durdyyev/earcut-be/blob/afab95e/src/render.ts#L22-L91) |
| Video composition | The Studio's Remotion bundle at app.earcut.com/remotion/ | [render.ts:11](https://github.com/agosh-durdyyev/earcut-be/blob/afab95e/src/render.ts#L11) · [Root.tsx:1-8](https://github.com/agosh-durdyyev/earcut-dashboard/blob/25d49c7/src/video/Root.tsx#L1-L8) |
| Google sign-in | ID token verified by the API | [src/auth.ts:19-27](https://github.com/agosh-durdyyev/earcut-be/blob/afab95e/src/auth.ts#L19-L27) |
| Telegram bot | Sign-up alerts to the team | [src/telegram.ts:12-30](https://github.com/agosh-durdyyev/earcut-be/blob/afab95e/src/telegram.ts#L12-L30) |

## The six flows

1. **Add a song:** upload or link a released track. Earcut's own analysis finds the tempo, beats and hook, and the lyrics come from LRCLIB or Scribe.
2. **Make videos:** for an accepted offer, Claude writes Romanian openings and a shot per lyric line, Higgsfield renders the shots, stock fills the gaps, and each video is built as a beat-cut VideoSpec.
3. **Render MP4:** the queue renders with the Studio's own composition, so the MP4 matches the preview, and returns signed links and a zip pack.
4. **Brand deal:** an offer, an application, approval (which unlocks generation) and a proforma invoice with the band split.
5. **Agent:** "make it darker and faster" becomes a Claude tool call that updates the plan, streamed back over SSE.
6. **Sign up:** Google sign-in, then the user row and a queued alert are saved in one transaction, and the Telegram bot announces the sign-up.

## Flows (static)

The same flows as sequence diagrams, generated from the interactive page with the skill's `spec.js export --mermaid`:

### Add a song (POST /analyze)

Upload or link a released track; Earcut finds the beat and the hook itself.

```mermaid
sequenceDiagram
  participant n_user as Studio
  participant n_api as earcut-be API
  participant n_lyrics as Lyrics
  participant n_pg as PostgreSQL
  autonumber 1
  n_user->>n_api: Artist adds a released song — POST /analyze
  n_api->>n_api: Own beat detection, no music API — ffmpeg → analyzeSong()
  n_api->>n_lyrics: Find timed lyrics — GET lrclib.net/api/get
  n_lyrics->>n_api: Lines with timestamps — syncedLyrics
  n_api->>n_pg: Save the song and its analysis — insert into songs
  n_api->>n_user: Waveform, hook and lyrics in the Studio — 200 OK
```

### Make videos (POST /plan)

Claude writes; Higgsfield shoots; Earcut cuts every video on the beat as a VideoSpec.

```mermaid
sequenceDiagram
  participant n_user as Studio
  participant n_api as earcut-be API
  participant n_claude as Claude
  participant n_veo as Higgsfield Seedance 2.5
  participant n_stock as Stock footage
  participant n_pg as PostgreSQL
  autonumber 1
  n_user->>n_api: Make videos for an accepted offer — POST /plan
  n_api->>n_claude: Openings and a lyric-led shot list — messages.create
  n_api->>n_veo: Generate AI shots, once per song — fal.subscribe
  n_api->>n_stock: Fill gaps with licensed stock — search Commons / Pixabay / Pexels
  n_api->>n_api: Build a VideoSpec per video — buildSpec()
  n_api->>n_pg: Save versioned videos — video_versions
  n_api->>n_user: Live preview in the browser — GET /videos
```

### Render MP4 (POST /plans/:id/render)

The server renders with the Studio's own composition, so the MP4 matches the preview.

```mermaid
sequenceDiagram
  participant n_user as Studio
  participant n_api as earcut-be API
  participant n_render as Render queue
  participant n_bundle as Video composition
  participant n_volume as Railway volume
  participant n_pg as PostgreSQL
  autonumber 1
  n_user->>n_api: Render the plan — POST /plans/:id/render
  n_api->>n_render: Queue each video — enqueueRender()
  n_render->>n_bundle: Load the Studio's composition — selectComposition()
  n_render->>n_render: Render 1080×1920 — renderMedia()
  n_render->>n_volume: Store the MP4 — rename → uploads/renders
  n_render->>n_pg: Mark the video ready — update videos set status
  n_api->>n_user: Signed download link and pack — GET /plans/:id/pack-link
```

### Brand deal (offer → invoice)

Brands post offers; artists apply; approval unlocks the videos and the invoice.

```mermaid
sequenceDiagram
  participant n_user as Studio
  participant n_api as earcut-be API
  participant n_pg as PostgreSQL
  autonumber 1
  n_user->>n_api: Brand posts an offer — POST /offers
  n_api->>n_pg: Offer stored — insert into offers
  n_user->>n_api: Artist applies with a song — POST /offers/:id/apply
  n_user->>n_api: Brand approves — POST /applications/:id/approve
  n_api->>n_pg: Deal accepted — update offers
  n_api->>n_user: Proforma invoice PDF — GET /offers/:id/invoice.pdf
```

### Agent edits in plain words (/agent, SSE)

Claude calls Earcut's own functions as tools and streams every step back.

```mermaid
sequenceDiagram
  participant n_user as Studio
  participant n_api as earcut-be API
  participant n_claude as Claude
  participant n_pg as PostgreSQL
  autonumber 1
  n_user->>n_api: #34;Make it darker and faster#34; — POST /agent (SSE)
  n_api->>n_claude: Claude with 10 real tools — messages.stream
  n_claude->>n_api: Tool call: set_look — tool_use
  n_api->>n_pg: Plan updated — update plans
  n_api->>n_user: Streamed reply and refreshed videos — event: tool / text
```

### Sign up (Google + Telegram)

No passwords: Google sign-in, and the team hears about every new user.

```mermaid
sequenceDiagram
  participant n_user as Studio
  participant n_api as earcut-be API
  participant n_google as Google sign-in
  participant n_pg as PostgreSQL
  participant n_telegram as Telegram bot
  autonumber 1
  n_user->>n_api: Sign in with Google — POST /auth/google
  n_api->>n_google: Verify the ID token — verifyIdToken()
  n_api->>n_pg: Create the user, queue an alert — insert into users / registration_notifications
  n_api->>n_telegram: Alert the team — sendMessage
  n_api->>n_user: Session issued — 200 { token, user }
```
