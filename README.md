# How we worked: Earcut

**Team Kesir:** Agageldi Durdyyev (captain) and Meylis Durdyyev
**Built in:** about 23 hours, from the first commit on 12 Dec 2026 at 10:49 to the hand-in on 13 Dec at 10:00 (Bucharest time)
**Live:** https://earcut.com (landing site and pitch) · https://app.earcut.com (Studio) · https://api.earcut.com (API and video engine)

Earcut connects brands and artists. A brand posts an offer. An artist applies with a released song. Earcut then turns that song into short vertical videos with the product in them, cut on the beat and marked as a paid partnership. The artist posts the videos from their own account.


> **See it move:** [earcut.com/architecture](https://earcut.com/architecture) is an interactive diagram of the whole platform. Click a flow (add a song, make videos, render, brand deal, agent, sign up) and watch the data move step by step, with every box linked to the lines of code that do it. The companion doc is [ARCHITECTURE.md](ARCHITECTURE.md).
>
> **How the platform works:** [PLATFORM.md](PLATFORM.md) has diagrams of the system, the song-to-video pipeline, the brand-deal flow, the data model and the deploy pipeline, plus an index of all three repos and their agent skills.

---

## What we're proud of

- **Our own beat detection, with no music API.** ffmpeg decodes the song, and our own code finds the tempo, the beat grid and the hook. It catches the classic half-time mistake (hip-hop and ballads read at double speed) and refines tempo and beat timing together, so cuts stay on the beat for a whole song.
- **An AI agent that edits videos in plain words.** Claude runs the Studio agent with 10 real tools, including `create_plan`, `write_hooks`, `set_look`, `update_post` and `set_campaign_dates`. "Make it darker and faster" actually changes the video.
- **AI shots that follow the lyrics.** Claude writes a shot for each lyric line, and Higgsfield (Seedance 2.5) renders it. The edit shows that shot while the line is sung. It costs about $1.60 per song, generated once.
- **Rights are part of the product.** A song is blocked unless it's released and the artist holds the rights. Videos can't be generated until a brand deal is accepted, which keeps both permissions and AI costs under control.
- **What you preview is what renders.** The Studio preview and the final MP4 come from the same Remotion code. An MP4 takes about 26 s to render, and the render queue picks up where it left off after a restart.
- **Openings written natively in Romanian.** Claude writes them in Romanian from the start, not as translations. On the morning of 13 Dec we dropped English to focus on our first market, Romania.
- **Bands are covered.** An artist profile can list band members with fee shares that must add up to 100%. There's one payee, and the invoice shows the split. Invoice text is adjusted so Romanian letters (ă, ș, ț) don't break the PDF.
- **A liquid pointer drawn as vectors.** On earcut.com, the cursor's ink outline is traced from an invisible density field, so its edges stay sharp at any size.
- **A demo with no copyrighted music.** The piano pieces in the live pitch demo (Bach and Satie) were rendered by us from public-domain scores published in 1866 and 1888. The other tracks are synthesized, and their sources are documented.
- **Speed.** We wrote about 9,000 lines of TypeScript (4,000 backend, 3,300 Studio, 1,600 landing site) across 244 commits in about 23 hours. Railway recorded 59 backend deploys in a single day, and the product went through 5 pivots while staying live.
- **Realistic ads with Higgsfield.** Each brand deal gets a 15 s vertical ad: Higgsfield (Seedance 2.5) shots of a fictional lead, written from the brief and the deal's terms (helmet on a scooter, can in hand, no logos), cut on the song's hook and ending on the brand's real product photo with the paid-partnership label.

## Built with

Claude Opus 5.5 (Anthropic API) · Claude Code · Higgsfield (Seedance 2.5) · ElevenLabs · Remotion · React 19 · Vite · Tailwind · Hono · TypeScript · PostgreSQL · Vercel · Railway · Google sign-in · Telegram bot

## Architecture at a glance

```mermaid
flowchart LR
  U(["Artists and brands"]) --> FE["earcut.com<br/>earcut-fe"]
  FE -- "Open Studio" --> DASH["app.earcut.com<br/>earcut-dashboard"]
  U --> DASH
  DASH -- "REST + SSE" --> BE["api.earcut.com<br/>earcut-be"]
  BE --> PG[("PostgreSQL")]
  BE --> AI["Claude · Higgsfield · ElevenLabs"]
  BE -- "renders with the Studio's<br/>own Remotion bundle" --> DASH
  BE --> TG["Telegram<br/>sign-up alerts"]
```

More diagrams are in [PLATFORM.md](PLATFORM.md).

## 1. Setup

We split the product into three repositories from the first minute, so each part could be deployed on its own. Each has its own address:

- **earcut.com:** the public site (landing page, pitch, team page).
- **app.earcut.com:** the Studio, a separate dashboard app where artists and brands sign in and work.
- **api.earcut.com:** the backend that both of them call.

Keeping the dashboard on its own subdomain meant we could redesign the landing site without touching the product, and ship the Studio without touching the landing site.



| Repo | What it is | Stack | Hosted on |
|---|---|---|---|
| `earcut-be` | API, song analysis, video engine, render queue, invoices | Node 24, Hono, TypeScript, Postgres, Remotion renderer, ffmpeg, yt-dlp | Railway (Docker, Postgres, 5 GB volume) |
| `earcut-dashboard` | Studio for artists and brands | Vite, React 19, Tailwind v4, Remotion Player | Vercel |
| `earcut-fe` | Landing site, pitch deck, legal pages | Vite, React, Tailwind | Vercel |

**Accounts, data and sign-up alerts:**

- **PostgreSQL** holds all the backend data: users, songs, plans, videos, offers, deals, messages and the render queue. Every row is scoped to its owner. The database runs on Railway's private network, with no public address.
- **Google sign-in** is the only way to log in. We chose it so there are no passwords to store or reset. The Studio gets a Google ID token, and the backend verifies it and issues its own session.
- **A Telegram bot reports new users automatically.** When someone signs up for the first time, the backend queues an alert in Postgres. The bot posts it to our team chat with the person's name, sign-up time and the running user count. The queue survives restarts and retries failed sends, so we see every sign-up as it happens without checking the database.

One idea held the system together: **every video is a JSON `VideoSpec`** made of scenes and layers. The backend builds the spec. One Remotion composition draws it, both in the browser preview and in the server render. This let us change the look of videos in one place and see the result instantly in the Studio, before paying for a render.

## 2. Timeline

All times are 12 Dec unless marked. They come from the git history of the three repos.

| Time | What happened |
|---|---|
| 10:49 | Scaffolded all three repos. Song analysis came first: tempo, beat grid, hook section, timed lyrics, waveform. |
| 11:00–12:10 | Landing page, Vercel and Railway deploys, Google sign-in, Postgres with per-owner rows, logo and palette. |
| 12:20–13:00 | Claude agent (tool loop over SSE), release calendar, the VideoSpec engine, the Remotion preview, server-side MP4 rendering with a queue that survives restarts, and a zip "pack" with `schedule.csv`. |
| 14:56 | Checkpoint commit, then a large upgrade of the video engine: creative brief and looks, footage cut on the beat, link import. |
| 15:00–16:40 | Editing tools: hook handles, a sequence editor, My clips, text editor, end cards. Footage sources: Pixabay, Wikimedia Commons, and the artist's own music video cut in sync. Lyrics are found automatically (LRCLIB, else ElevenLabs Scribe). We narrowed languages to English and Romanian only. |
| 15:48 | Meylis started on the landing site's interactive layer: a voice waveform, then a liquid pointer. |
| 17:20 | AI shots: Claude writes a shot list line by line from the lyrics, and Veo 3.1 Fast (via fal) renders them. |
| 17:25–18:55 | **Pivot to brand deals.** Product cards and `#ad` in videos, an offers board, sign-in as artist or brand, demo accounts, then a full marketplace: detailed offers, applications with brand approval, bids for premium artists, proforma invoice PDFs. |
| 18:00–19:10 | Pitch deck at `/pitch`, light theme, credits for every tool, footage safety rules. |
| 19:53–20:45 | Campaign flow (dates, platform and promotion per post, payment status), artist and brand profiles (band members and fee split), onboarding per role, and messages between brand and artist. |
| 20:15–20:35 | The landing site was rewritten brand-offer-first, with an animated Studio walkthrough in the hero. |
| 20:42 | Meylis added the `/links` team page. |
| 13 Dec ~08:50 | AI shots moved to Higgsfield (Seedance 2.5); Veo via fal stays as the fallback. Applying to an offer now takes just a song. |
| 13 Dec 08:50–09:40 | The demo centres on The Motans ("Versus"): an Artist page with photos and the band's website, five accepted brand deals with their terms open, and 15 s Higgsfield ads for Fizz & Co, Ride and Nordwind. The built-in template video generator was removed: ads are made with Higgsfield only. |
| 13 Dec 05:29–05:48 | Meylis fixed cuts that outran their footage clip (the video froze on the last frame), and made the theme carry across earcut.com and app.earcut.com. |
| 13 Dec ~06:00 | Integration: we merged every working branch into `main` through pull requests, resolved the conflicts, deployed the backend and saved all unfinished work to branches. |
| 13 Dec ~06:45 | Romanian only: we dropped the English market to focus on Romania first. We added PLATFORM.md, agent skills and an interactive, code-grounded architecture diagram at earcut.com/architecture. |

**Totals:** 244 commits across the three repos (90 backend, 97 Studio, 57 landing site).

## 3. How the idea changed

We let the product change during the build instead of locking it at the start. Each pivot shows in the commit history:

1. **"One MP3 in, a week of videos out"** (11:05): a release-week plan for one song.
2. **Multi-market release plans** (11:25): localized openings and a calendar per market.
3. **A general song-to-video tool** (15:35): the per-market plan was too heavy. We kept English and Romanian (later, Romanian only), and a "Make videos" dialog replaced the release-week plan.
4. **Brand deals** (17:25): videos with a product in them gave the product a business model. Earcut takes a small share of each deal, 10% by default.
5. **Brand-offer-first** (20:15): the landing page and Studio now open on brand offers. The video engine is how the artist delivers the deal.

## 4. How we split the work

- **Meylis:** most of the design and many of the best ideas. Meylis shaped how Earcut looks and feels. In code, that includes the landing site's interactive pieces (voice waveform, liquid pointer, waveform footer with the Earcut wordmark), the `/links` team page, the theme shared between both sites, and a video-engine fix for footage that froze. Much of the design and idea work happened in conversation and in review, so it shows up in the product more than in the commit count.
- **Agageldi:** building the product with the AI agents (the backend, the Studio, the video engine), the pitch deck, deploys and the final merges.
- Each of us worked on our own branch and deployed our own part. On the morning of 13 Dec we brought everything together through pull requests, one per repo. Where both of us had changed the same code, the merge kept both changes. For example, the theme now comes from a link parameter, the saved choice or a shared cookie, in that order.

## 5. How we used AI tools

We built with AI coding agents and treated them like fast teammates whose work we review:

- **Claude Code (Claude Opus 5.5)** wrote most of the code from our instructions. 152 commits carry its `Co-Authored-By` line. Claude Sonnet 5.5 is on 5 commits and Codex on 6.
- **Tools and skills from [agosh.space/tools](https://agosh.space/tools).** We picked the tools and agent skills we built with from this collection.
- **An idea pool for new features.** New feature ideas went into `ideas.html` first. We weighed them there before building anything, and the features we built started from it. It's published, password-protected, at earcut.com/ideas.
- **We set the direction; the agents did the typing.** Product decisions, copy, what to cut and what to keep were ours. Many commits are reversals we asked for after looking at the result. Examples: no "AI-assisted" badge, lyrics off by default, the artist posts from their own account, no fan accounts.
- **An LLM as a judge.** A separate model reviewed the agents' work and sense-checked it before we accepted it. It was a second pair of eyes on what the coding agents produced, so mistakes were caught before they shipped.
- **Agent skills.** We turned our recurring workflows into Claude Code skills, stored in `.claude/skills/` in each repo: product rules, safe backend deploys, VideoSpec changes across both repos, production smoke tests, and shipping each site. Any new agent session loads them and follows the same steps we would. The full list is in [PLATFORM.md](PLATFORM.md#7-agent-skills).
- **An interactive architecture diagram from a skill.** We used the open-source [architecture-diagram skill](https://github.com/konraddzbik/architecture-diagram-skill) to draw [earcut.com/architecture](https://earcut.com/architecture) from our own code. Every box and step links to the lines that implement it, and the skill's lint checks it.
- **A handover file** recorded the state of the project: what's live, what's on which branch, the rules and decisions already made. That way every new agent session started from the facts instead of guessing. We rewrote it when the idea changed.
- **Inside the product,** Claude (Anthropic API, Opus 5.5) runs the Studio agent, writes the Romanian openings and writes the shot lists from lyrics. Higgsfield (Seedance 2.5) renders AI shots, with Veo 3.1 Fast via fal as the fallback and for product shots, and ElevenLabs does transcription and voiceover.

## 6. Shipping and checking

- **Vercel for the frontend, Railway for the backend.** Both frontends deploy to Vercel: the Studio at app.earcut.com and the landing site at earcut.com. The backend deploys to Railway as a Docker image, with its Postgres database and a volume for songs and renders, at api.earcut.com.
- **CI/CD on Vercel.** Both frontend repos are connected to Vercel through GitHub. Every push to `main` went live on earcut.com or app.earcut.com within seconds, with no manual deploy step. Pushes to any other branch got their own preview URL, so we could check a change before merging it.
- **Deploy early, deploy often.** Both were live from the first hour. We deployed many times a day; Railway records 59 backend deploys on 12 Dec alone.
- **Checkpoints before risky changes.** For example, the 14:56 commit "Checkpoint before video engine upgrade".
- **Branches for anything unfinished.** Campaign flow, profiles and the late catalogue work each lived on their own branch until they were ready.
- **Testing:**
  - API end-to-end checks and invoice renders against an in-memory Postgres (PGlite).
  - UI screenshots at phone and desktop widths.
  - A click-through on production after the big backend deploys.
- **Production safety:**
  - Before the final backend deploy, we confirmed that the code running in production matched the branch, so the deploy wouldn't remove anything live.
  - Secrets live only in Railway, Vercel and a local `.env` that git ignores.

## 7. Rules we kept

- **Fictional artists, brands and data only.** Real brands next to real artists would imply partnerships that don't exist.
- **Rights first.** A song must be released, and the artist must confirm they hold the rights; the API rejects it otherwise. Putting a song in a brand video needs permission from whoever owns the recording and whoever wrote it, so the first market is independent artists who own both.
- **Honest labels.** Every brand video shows a "Paid partnership" tag, and its captions get `#ad`. AI-generated examples are labelled. An "AI voice" tag appears whenever a voiceover is used.
- **Footage we may use.** Wikimedia Commons (open licences, credited), Pixabay and Pexels. Never other artists' music videos or songs, and no logos or title cards.
- **The artist stays in control.** They edit everything and post from their own account. Earcut never posts on anyone's behalf.
- **Bands.** The brand pays one payee, and members split the fee by their own agreement. Earcut records the split but doesn't move money.
- **Credits.** Every tool and source is listed in `earcut-be/CREDITS.md` and in the pitch: Claude and Anthropic, Remotion, Higgsfield, Veo via fal, ElevenLabs, LRCLIB, Wikimedia Commons, Pixabay, Pexels, yt-dlp, Google Fonts, Noto emoji and lucide.

## 8. Not finished yet

These are on branches, not live:

- Music catalogue, calendar ideas, and drafts sent and reviewed inside message threads (`catalogue-calendar-ideas`).
- AI product drafts on the pitch (`pitch-ai-drafts-slide`).

Not built yet:

- In the live demo, the Higgsfield ads were generated ahead of time and play behind the progress screen, because one shot takes 2–3 minutes. The Pocket Studio and Lumen ads aren't made yet (we ran out of Higgsfield credit).
- Prompts written by the artist to steer the videos.
- Offers for creators who aren't musicians (they get a waitlist today).

---

## This repo: earcut-be

The API and video engine behind Earcut: song analysis, the VideoSpec builder, the Remotion render queue, brand offers and deals, profiles, messages and invoice PDFs. Claude (`claude-opus-5-5`) writes the openings and shot lists and runs the Studio agent.

```bash
npm install
cp .env.example .env   # add ANTHROPIC_API_KEY, DATABASE_URL, SESSION_SECRET, GOOGLE_CLIENT_ID
npm run dev            # http://localhost:8787
```

- Set `ELEVENLABS_API_KEY` to enable lyrics transcription (Scribe) and voiceovers. The key needs Text to Speech access and access to the stock voices.
- Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_REGISTRATIONS_CHAT_ID` to get first-time sign-up alerts in Telegram. The recipient must start the bot in the destination chat. Failed deliveries are retried independently of sign-in.
- Set `HF_CREDENTIALS` (Higgsfield key id:secret) for AI shots and `FAL_KEY` for the fallback and product shots, and `PIXABAY_API_KEY` and `PEXELS_API_KEY` for stock footage.

API contract: [API.md](API.md). Credits: [CREDITS.md](CREDITS.md). Frontends: `earcut-dashboard` (the Studio) and `earcut-fe` (the landing site).
