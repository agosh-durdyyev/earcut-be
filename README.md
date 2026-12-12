# earcut-be

API and video engine for **Earcut** — drop a song, get a week of TikToks.

- Claude (`claude-opus-5-5`) writes hooks and plans Release Packs
- Song analysis (beats, hook section, timed lyrics) — in progress
- Remotion UGC templates + render worker — in progress

## Run

```bash
npm install
cp .env.example .env   # add ANTHROPIC_API_KEY, or run: ant auth login
npm run dev            # http://localhost:8787
```

Set `ELEVENLABS_API_KEY` in `.env` to enable localized voiceovers in Studio. The key needs Text to Speech access and access to the stock voices. Earcut uses ElevenLabs Infinity voices and falls back to their legacy defaults when the account can still use them. Set the same variable on Railway to enable production generation.

Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_REGISTRATIONS_CHAT_ID` on the API service to receive first-time Studio registration alerts in Telegram. The recipient must start the bot in the destination chat. Each alert contains the registration time in Bucharest, and failed deliveries are retried independently of sign-in.

Contract: [API.md](API.md). Frontends: `earcut-dashboard` (studio), `earcut-fe` (landing site).

## Credits

See [CREDITS.md](CREDITS.md).
