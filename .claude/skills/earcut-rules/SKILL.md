---
name: earcut-rules
description: Product rules for any Earcut change — fictional data, music rights, AI and paid-partnership labels, Romanian only, allowed footage sources, no event branding. Load before writing copy, demo data, video features or anything public.
---

# Earcut product rules

These are decisions the team already made. Don't reopen them in code or copy.

## Data and people
- **Fictional artists, brands and data only.** Real brands next to real artists would imply partnerships that don't exist. Demo accounts: "Global Records roster (demo)" artist and "Fizz & Co" brand.
- **The artist posts from their own account.** No fan accounts, never fake fans. Earcut never posts on anyone's behalf.

## Music rights
- A song must be **released**, and the artist must confirm they **hold the rights**. The API rejects the song without both. Keep that check in every upload and import path.
- A brand video needs permission from whoever owns the recording and whoever wrote the song. The first market is independent artists who own both.
- **Generation lock:** drafts, MP4 renders and AI shots run only for a plan or song with an accepted offer.

## Labels
- Every brand video carries a **"Paid partnership"** tag and the product card, and its captions get `#ad`.
- An **"AI voice"** tag appears only when an ElevenLabs voiceover is used. There is **no "AI-assisted" badge** (the `label` field stays in the spec as hidden metadata).
- AI-generated examples on the sites are labelled as AI-generated.

## Footage
- Allowed: the artist's own music video and clips, AI shots (Higgsfield Seedance 2.5, with Veo via fal as fallback), Wikimedia Commons (open licences, credited), Pixabay, Pexels.
- Never other artists' music videos or songs. No logos, intros, title cards or animations from stock.

## Language and branding
- **Romanian only** (since 13 Dec; English was dropped to focus on the first market). Openings are written natively in Romanian, not translated.
- **No event branding** on the sites, legal pages or READMEs.
- Every tool and source used goes into `earcut-be/CREDITS.md` and the pitch credits.

## Money
- Bands: the brand pays one payee, and members split by their own agreement (shares total 100%). Earcut records the split but doesn't move money. Earcut's fee is `EARCUT_FEE`, 10% by default.
