# How the Earcut platform works

This one page explains the whole platform. The same file lives in all three repos, so you can start from any of them.

**Interactive diagram:** [earcut.com/architecture](https://earcut.com/architecture). Step through each flow and watch the data move, with every box linked to its code. The text version is [ARCHITECTURE.md](ARCHITECTURE.md).

| Start here | |
|---|---|
| **How we worked** (team, timeline, AI workflow) | README of any repo: [earcut-be](https://github.com/agosh-durdyyev/earcut-be#readme) · [earcut-dashboard](https://github.com/agosh-durdyyev/earcut-dashboard#readme) · [earcut-fe](https://github.com/agosh-durdyyev/earcut-fe#readme) |
| **API contract** | [earcut-be/API.md](https://github.com/agosh-durdyyev/earcut-be/blob/main/API.md) |
| **Credits for every tool and source** | [earcut-be/CREDITS.md](https://github.com/agosh-durdyyev/earcut-be/blob/main/CREDITS.md) |
| **Agent skills** (how AI agents work on each repo) | [Skills index](#7-agent-skills) below |

---

## 1. The three repos and how they connect

```mermaid
flowchart LR
  subgraph Vercel["Vercel (deploys on every push to main)"]
    FE["<b>earcut-fe</b><br/>earcut.com<br/>landing, pitch, /links"]
    DASH["<b>earcut-dashboard</b><br/>app.earcut.com<br/>Studio for artists and brands"]
    BUNDLE["/remotion/ bundle<br/>(the video composition)"]
  end
  subgraph Railway["Railway"]
    BE["<b>earcut-be</b><br/>api.earcut.com<br/>API, analysis, video engine"]
    PG[("PostgreSQL<br/>private network")]
    VOL[("Volume<br/>songs, clips, renders")]
  end

  FE -- "Open Studio links<br/>+ shared theme cookie" --> DASH
  DASH -- "REST + SSE<br/>(Google ID token → session JWT)" --> BE
  DASH -. "builds" .-> BUNDLE
  BE -- "renderer loads the<br/>same composition" --> BUNDLE
  BE --> PG
  BE --> VOL
```

- **earcut-fe** is the public site. It links into the Studio and shares the light/dark theme through a `.earcut.com` cookie.
- **earcut-dashboard** is the Studio. It talks only to the API.
- **earcut-dashboard** also publishes the Remotion video composition at `app.earcut.com/remotion/`. The backend's renderer loads that exact bundle, so **the browser preview and the final MP4 come from the same code**.
- **earcut-be** owns all data, all AI calls and all rendering.

## 2. The outside services

```mermaid
flowchart TB
  BE["earcut-be"]
  BE --> CLAUDE["Claude (Anthropic API)<br/>Studio agent, openings, shot lists"]
  BE --> VEO["Higgsfield Seedance 2.5<br/>AI shots (Veo via fal as fallback)"]
  BE --> EL["ElevenLabs<br/>Scribe lyrics, voiceover"]
  BE --> LRC["LRCLIB<br/>timed lyrics"]
  BE --> STOCK["Wikimedia Commons, Pixabay, Pexels<br/>stock footage"]
  BE --> YT["yt-dlp<br/>YouTube / SoundCloud import"]
  BE --> TG["Telegram bot<br/>sign-up alerts"]
  DASH["earcut-dashboard"] --> GOOGLE["Google Identity<br/>sign-in"]
  BE --> GOOGLE
```

## 3. From a song to finished videos

```mermaid
sequenceDiagram
  actor A as Artist
  participant S as Studio (app.earcut.com)
  participant API as API (earcut-be)
  participant AI as Claude / Higgsfield / ElevenLabs
  participant R as Render queue (Remotion)

  A->>S: Add a song (file, music video or link)
  S->>API: POST /analyze or /analyze-link (confirms released + rights)
  API->>API: ffmpeg decode → tempo, beat grid, hook, strongest moments
  API->>AI: timed lyrics (LRCLIB, else Scribe)
  A->>S: Make videos (look, languages, footage)
  S->>API: create plan
  API->>AI: Romanian openings, shot list per lyric line
  API->>AI: AI shots (Higgsfield, once per song)
  API->>API: build a VideoSpec per video (scenes, layers, beat-snapped cuts)
  S-->>A: live preview from the same spec
  A->>S: edit text, cuts, look (or ask the agent in plain words)
  S->>API: render MP4
  API->>R: queue job (resumes after restart)
  R-->>S: progress, then a signed MP4 link and a zip pack with schedule.csv
  A->>A: posts from their own account
```

**The VideoSpec** is the centre of the engine. It's a JSON description of a video: scenes (hook, body, end), and layers inside them (footage cuts, text, lyrics, product card, voiceover). The backend builds it (`earcut-be/src/video.ts`), and the dashboard draws it (`earcut-dashboard/src/video/EarcutVideo.tsx`). The type lives in both repos and must be kept in sync.

## 4. A brand deal from offer to invoice

```mermaid
stateDiagram-v2
  [*] --> Open: brand posts offer
  Open --> Applied: artist applies with a song
  Open --> Bid: brand bids on a premium artist
  Applied --> Accepted: brand approves
  Applied --> Rejected: brand declines
  Bid --> Accepted: artist accepts
  Accepted --> Making: videos unlocked, product card, paid partnership tag
  Making --> Invoiced: proforma invoice PDF with fees and band split
  Invoiced --> Paid: brand records payment
  Paid --> [*]
```

- **Generation lock:** drafts, MP4 renders and AI shots only run once an offer is accepted. Rights and AI spend follow a real deal.
- **Messages:** one thread per offer and artist. An artist can write on any offer they can see, and a brand can write to artists who applied, were bid on or won.

## 5. The data model (simplified)

```mermaid
erDiagram
  users ||--o{ songs : owns
  users ||--o{ plans : owns
  users ||--o{ offers : "posts (brand)"
  songs ||--o{ plans : "used in"
  plans ||--o{ videos : contains
  videos ||--o{ video_versions : "has versions"
  offers ||--o{ applications : receives
  users ||--o{ applications : "applies (artist)"
  offers ||--o{ messages : "threads per artist"
  users ||--o{ thread_reads : tracks
  users ||--o| registration_notifications : "queued sign-up alert"
```

Other tables: `brand_kits`, `voiceovers`, `approvals`, `chats` (agent history), `footage_cache`, `clips`. A user's artist and brand profiles live in `users.profile`.

## 6. How code gets to production

```mermaid
flowchart LR
  DEV["Agent session<br/>(Claude Code)"] --> BR["feature branch"]
  BR -- "preview URL<br/>(Vercel)" --> REVIEW["review + LLM judge"]
  REVIEW --> PR["pull request → main"]
  PR -- "earcut-fe / earcut-dashboard" --> VER["Vercel builds and<br/>goes live in seconds"]
  PR -- "earcut-be" --> RW["railway up from a clean<br/>checkout → Docker on Railway"]
```

- **Order matters for video changes:** deploy the dashboard first, because the renderer loads the composition from `app.earcut.com/remotion/`.
- **Secrets** live only in Railway, Vercel and git-ignored `.env` files.

## 7. Agent skills

We packaged our recurring workflows as [Claude Code skills](https://docs.claude.com/en/docs/claude-code/skills): short instructions any agent session loads when it does that job. They live in `.claude/skills/` in each repo.

| Repo | Skill | What it teaches an agent |
|---|---|---|
| all three | [`earcut-rules`](https://github.com/agosh-durdyyev/earcut-be/blob/main/.claude/skills/earcut-rules/SKILL.md) | The product rules: fictional data, rights, labels, languages, footage sources |
| earcut-be | [`deploy-backend`](https://github.com/agosh-durdyyev/earcut-be/blob/main/.claude/skills/deploy-backend/SKILL.md) | Deploy to Railway without dropping anything that's live |
| earcut-be | [`video-spec`](https://github.com/agosh-durdyyev/earcut-be/blob/main/.claude/skills/video-spec/SKILL.md) | Change the VideoSpec in both repos, in the right deploy order |
| earcut-be | [`prod-smoke-test`](https://github.com/agosh-durdyyev/earcut-be/blob/main/.claude/skills/prod-smoke-test/SKILL.md) | Check the live API with a short-lived test token |
| earcut-dashboard | [`ship-studio`](https://github.com/agosh-durdyyev/earcut-dashboard/blob/main/.claude/skills/ship-studio/SKILL.md) | Build, check and ship the Studio (a push to main is a production deploy) |
| earcut-dashboard | [`video-spec`](https://github.com/agosh-durdyyev/earcut-dashboard/blob/main/.claude/skills/video-spec/SKILL.md) | The dashboard side of a VideoSpec change |
| earcut-fe | [`ship-site`](https://github.com/agosh-durdyyev/earcut-fe/blob/main/.claude/skills/ship-site/SKILL.md) | Build, check and ship earcut.com |
| earcut-fe | [`pitch-deck`](https://github.com/agosh-durdyyev/earcut-fe/blob/main/.claude/skills/pitch-deck/SKILL.md) | Edit the pitch at `/pitch` without breaking the rules |
