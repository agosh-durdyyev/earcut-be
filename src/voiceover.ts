import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { writeVoiceoverScript } from "./claude.js";
import { db } from "./db.js";
import { fileSize } from "./media.js";
import { MARKETS, type MarketCode } from "./plan.js";
import { getPlan } from "./store.js";
import { getVideo, matchesPost, saveVideoVersion, type Line, type VoiceoverLayer } from "./video.js";

const MODEL = "eleven_flash_v2_5";
const FORMAT = "mp3_44100_128";
const DIR = resolve(process.env.UPLOAD_DIR ?? "uploads", "voiceovers");
// Infinity voices first, with their documented legacy defaults for accounts
// that still have default-voice access but cannot use the Voice Library.
const STOCK = {
  alicia: ["BFd5oBc2DDna33pSi4Gf", "Xb7hH8MSUJpSbSDYk0k2"],
  darian: ["gOupLcAkjEnguROwi4oS", "CwhRBWXzGAHq8TQ4Fs17"],
  elowen: ["dvbL7qkNGZY1IqPGZAjM", "SAz9YHcvj6GT2YYXdXww"],
  jade: ["g7LVvkPWALzPxOQbF6OE", "cgSgspJ2msm6clMCkdW9"],
} as const;
const marketVoices = {
  RO: ["ro", STOCK.alicia], ES: ["es", STOCK.alicia], LATAM: ["es", STOCK.jade], BR: ["pt", STOCK.elowen],
  TR: ["tr", STOCK.darian], PL: ["pl", STOCK.alicia], DE: ["de", STOCK.darian], FR: ["fr", STOCK.alicia],
  IT: ["it", STOCK.elowen], US: ["en", STOCK.elowen],
} satisfies Record<MarketCode, [string, readonly string[]]>;
const allowedVoices: string[] = Object.values(STOCK).flat();

const alignment = z.object({
  characters: z.array(z.string()),
  character_start_times_seconds: z.array(z.number().nonnegative()),
  character_end_times_seconds: z.array(z.number().nonnegative()),
});
const speech = z.object({
  audio_base64: z.string().min(1),
  alignment: alignment.nullish(),
  normalized_alignment: alignment.nullish(),
});

function wordsFromAlignment(timing: z.infer<typeof alignment>): Line[] {
  const { characters, character_start_times_seconds: starts, character_end_times_seconds: ends } = timing;
  if (characters.length !== starts.length || characters.length !== ends.length) return [];
  const words: Line[] = [];
  let word: Line | undefined;
  for (const [i, char] of characters.entries()) {
    if (!char.trim()) { word = undefined; continue; }
    if (!word) {
      word = { t: starts[i], end: ends[i], text: "" };
      words.push(word);
    }
    word.text += char;
    word.end = Math.max(word.end, ends[i]);
  }
  return words.filter(({ text, t, end }) => /[\p{L}\p{N}]/u.test(text) && end > t);
}

export class VoiceoverError extends Error {
  readonly status: 400 | 402 | 409 | 422 | 502 | 503;
  constructor(message: string, status: VoiceoverError["status"]) { super(message); this.status = status; }
}

export const voiceoverEnabled = () => !!process.env.ELEVENLABS_API_KEY?.trim();

async function synthesize(text: string, language: string, voiceId: string, apiKey: string) {
  const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/with-timestamps?output_format=${FORMAT}`, {
    method: "POST",
    headers: { "xi-api-key": apiKey, "content-type": "application/json" },
    body: JSON.stringify({ text, model_id: MODEL, language_code: language }),
    signal: AbortSignal.timeout(20_000),
  }).catch(() => { throw new VoiceoverError("ElevenLabs did not respond. Try again.", 502); });
  if (response.status === 401 || response.status === 403) throw new VoiceoverError("ElevenLabs denied access. Check the API key and stock voice access.", 502);
  if (response.status === 402) throw new VoiceoverError("Your ElevenLabs account does not have access to this stock voice.", 402);
  if (response.status === 429) throw new VoiceoverError("ElevenLabs is rate limited. Try again in a moment.", 502);
  if (!response.ok) throw new VoiceoverError(`ElevenLabs could not generate audio (${response.status}).`, 502);
  const result = speech.safeParse(await response.json().catch(() => null));
  if (!result.success) throw new VoiceoverError("ElevenLabs returned no usable audio or timestamps.", 502);
  const { alignment, normalized_alignment, audio_base64 } = result.data;
  const original = alignment ? wordsFromAlignment(alignment) : [];
  const words = original.length ? original : normalized_alignment ? wordsFromAlignment(normalized_alignment) : [];
  const audio = Buffer.from(audio_base64, "base64");
  if (!words.length || !audio.length) throw new VoiceoverError("ElevenLabs returned no usable audio or timestamps.", 502);
  return { audio, words };
}

async function cachedVoiceover(text: string, language: string, voices: readonly string[], apiKey: string) {
  const candidates = voices.map((voiceId) => ({
    voiceId, hash: createHash("sha256").update(JSON.stringify([MODEL, FORMAT, language, voiceId, text])).digest("hex"),
  }));
  const sql = db();
  const cached = await sql`select hash, file, words from voiceovers where hash in ${sql(candidates.map(({ hash }) => hash))}`;
  for (const candidate of candidates) {
    const match = cached.find(({ hash }) => hash === candidate.hash);
    if (match && await fileSize(match.file)) return { ...candidate, words: match.words as Line[] };
  }

  const [primary, fallback] = candidates;
  let selected = primary;
  const { audio, words } = await synthesize(text, language, primary.voiceId, apiKey).catch((err) => {
    if (!fallback || !(err instanceof VoiceoverError) || err.status !== 402) throw err;
    selected = fallback;
    return synthesize(text, language, fallback.voiceId, apiKey);
  });
  const { hash, voiceId } = selected;
  const file = resolve(DIR, `${hash}.mp3`);
  await mkdir(DIR, { recursive: true });
  return db().begin(async (tx) => {
    // Keep the winning audio and its matching timestamps together across concurrent writers.
    await tx`select pg_advisory_xact_lock(hashtextextended(${hash}, 0))`;
    const [existing] = await tx`select file, words from voiceovers where hash = ${hash}`;
    if (existing && await fileSize(existing.file)) return { hash, voiceId, words: existing.words as Line[] };
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, audio);
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
    await tx`insert into voiceovers (hash, language, voice_id, file, words)
      values (${hash}, ${language}, ${voiceId}, ${file}, ${tx.json(words)})
      on conflict (hash) do update set file = excluded.file, words = excluded.words`;
    return { hash, voiceId, words };
  });
}

type Video = NonNullable<Awaited<ReturnType<typeof getVideo>>>;
const pending = new Map<string, Promise<Video | null>>();

export async function addVoiceover(owner: string, video: Video, requestedVoice?: string) {
  if (!Object.hasOwn(MARKETS, video.market)) throw new VoiceoverError("Voiceovers are unavailable for this market.", 422);
  const market = video.market as MarketCode;
  const [language, stockVoices] = marketVoices[market];
  if (requestedVoice !== undefined && !allowedVoices.includes(requestedVoice)) throw new VoiceoverError("Choose a supported stock voice.", 400);
  const voices = requestedVoice === undefined ? stockVoices : [requestedVoice];
  const key = `${video.videoId}:${video.version}:${requestedVoice ?? "default"}`;
  const current = pending.get(key);
  if (current) return current;
  const task = generateVoiceover(owner, video, market, language, voices);
  pending.set(key, task);
  try { return await task; } finally { pending.delete(key); }
}

async function generateVoiceover(owner: string, video: Video, market: MarketCode, language: string, voices: readonly string[]) {
  const { spec } = video;
  async function currentPost() {
    const plan = await getPlan(owner, video.planId);
    return plan?.markets.find((m) => m.market === market)?.posts[video.index];
  }
  const post = await currentPost();
  if (!post || !matchesPost(spec, post)) throw new VoiceoverError("Sync with the plan before adding a voiceover.", 409);
  if (post.template !== "green_screen" && post.angle !== "story") throw new VoiceoverError("Voiceovers are available for green-screen and story posts.", 422);
  if (spec.voiceover && voices.includes(spec.voiceover.voiceId)) return video;
  const apiKey = process.env.ELEVENLABS_API_KEY?.trim();
  if (!apiKey) throw new VoiceoverError("Voiceover generation is unavailable. ElevenLabs is not configured.", 503);

  const endCard = spec.scenes.find(({ role }) => role === "end")?.start ?? spec.song.end - spec.song.start;
  const start = Math.round(spec.format.fps * 0.3) / spec.format.fps;
  const budget = Math.min(12, endCard - start - 0.2);
  if (budget < 1.5) throw new VoiceoverError("Choose a longer song hook before adding a voiceover.", 422);
  const context = {
    market: MARKETS[market].name, language: MARKETS[market].language, title: spec.song.title,
    artist: spec.song.artist, hook: post.hook, caption: post.caption,
  };
  let wordLimit = Math.max(2, Math.floor(budget * 2));
  let voiceover: VoiceoverLayer | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const text = await writeVoiceoverScript(context, wordLimit).catch(() => {
      throw new VoiceoverError("Claude could not write the voiceover script. Try again.", 502);
    });
    const { hash, voiceId, words } = await cachedVoiceover(text, language, voices, apiKey);
    const duration = Math.max(...words.map(({ end }) => end)) + 0.12;
    const rate = Math.max(1, duration / budget);
    if (rate <= 1.15) {
      voiceover = { type: "voiceover", hash, voiceId, label: "AI voice", start, end: start + duration / rate, rate, words };
      break;
    }
    wordLimit = Math.max(2, Math.floor(wordLimit * budget / duration * 0.8));
  }
  if (!voiceover) throw new VoiceoverError("The narration did not fit. Try again or choose a longer song hook.", 422);

  const latest = await currentPost();
  if (!latest || !matchesPost(spec, latest)) throw new VoiceoverError("The post changed. Sync with the plan and try again.", 409);
  const saved = await saveVideoVersion(owner, video.videoId, video.version, { ...spec, voiceover });
  const updated = await getVideo(owner, video.videoId);
  if (!saved && updated?.spec.voiceover?.hash !== voiceover.hash) throw new VoiceoverError("The video changed. Refresh and try again.", 409);
  return updated;
}
