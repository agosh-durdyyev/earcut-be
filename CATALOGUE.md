# Music catalogue

Start the API normally to create catalogue_tracks and catalogue_requests. The dashboard uses /catalogue for signed-in users. MusicBrainz recording search is metadata-only, rate-limited per server instance, and cached for 15 minutes. Confirm a commercial MusicBrainz arrangement before production use. No audio is extracted from streaming services.

## Partner accounts

Set EARCUT_LABEL_IDS to a comma-separated list of verified account subject IDs. Verify each label or distributor and its authority off-platform first. Never allowlist a shared demo account. Removing an ID hides its listings from other users. The label owner can list and unlist metadata in Music, and review requests from brands. Each import accepts 1–100 tracks. The reference is unique per owner. Duplicate references are ignored.

```json
[{"reference":"DEMO-001","artist":"Mira Sol","title":"Slow Summer","tags":"warm, beauty, indie pop","bpm":88,"terms":"Illustrative only. Romania, 30 days, one organic Reel, EUR 120."}]
```

A brand needs an existing open or accepted offer. Select that offer and the specific usage before requesting terms. Verify the partner sees only its own requests and the brand sees its status after reopening Music. Decisions record commercial intent only. They grant no playback, sync, AI input, publishing or ad permissions. Do not enable rendering from these records without documenting separate master and composition rights, duration, territories, channels, payment and any allowed processing.

## Provider access

Only after contracting for in-app listening, configure RF_TOKEN and EARCUT_RF_USERS (comma-separated account subject IDs) on the server. Only allowlisted users can call the paid search route. The Rights Foundry charges for requests. Search uses GET /v1/tracks and returns temporary audio links for listening. Never expose the bearer token. There is no automatic license purchase, master download or export. See https://docs.therightsfoundry.com/ for provider terms and pricing.
