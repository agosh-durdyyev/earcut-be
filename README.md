# earcut-be

API and video engine for **Earcut** — drop a song, get a week of TikToks. Built at HACKSTAGE 2026.

- Claude (`claude-opus-5-5`) writes hooks and plans Release Packs
- Song analysis (beats, hook section, timed lyrics) — in progress
- Remotion UGC templates + render worker — in progress

## Run

```bash
npm install
cp .env.example .env   # add ANTHROPIC_API_KEY, or run: ant auth login
npm run dev            # http://localhost:8787
```

Contract: [API.md](API.md). Frontends: `earcut-dashboard` (studio), `earcut-fe` (landing site).

## Credits
AI: Claude (Anthropic) for hooks/pack planning; code written with Claude Code. Libraries: Hono, Zod, Anthropic SDK.
