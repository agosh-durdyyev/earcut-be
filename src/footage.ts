import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const run = promisify(execFile);
import { db } from "./db.js";
import type { Shot } from "./look.js";
import { validateGeneratedMedia } from "./generated-media.js";

// Stock footage, searched per shot of the creative direction. Providers: Pixabay (PIXABAY_API_KEY) or
// Pexels (PEXELS_API_KEY); both licenses are free and need no attribution, but we credit authors in the pack.
// Search results are cached in Postgres; clips a video actually uses are downloaded once to the volume and
// served from /media/clip/:file, so previews and renders don't hotlink the provider.

export type Clip = { id: string; src: string; duration: number; author: string; page: string; query: string };

const pexelsKey = () => process.env.PEXELS_API_KEY?.trim();
const pixabayKey = () => process.env.PIXABAY_API_KEY?.trim();
// Wikimedia Commons needs no key, so footage is always available; Pixabay/Pexels add more and better results.
export const footageConfigured = () => true;
const keyedFootage = () => !!(pixabayKey() || pexelsKey());
export const CLIP_DIR = join(process.env.UPLOAD_DIR ?? join(process.cwd(), "uploads"), "clips");
const PUBLIC_URL = process.env.PUBLIC_API_URL ?? "https://api.earcut.com";

type PexelsFile = { link: string; width: number | null; height: number | null; file_type: string };
type PexelsVideo = { id: number; url: string; duration: number; user: { name: string }; video_files: PexelsFile[] };

async function searchPexels(q: string): Promise<Clip[]> {
  const url = new URL("https://api.pexels.com/videos/search");
  url.search = new URLSearchParams({ query: q, orientation: "portrait", size: "medium", per_page: "12" }).toString();
  const res = await fetch(url, { headers: { Authorization: pexelsKey()! }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Pexels search failed (${res.status})`);
  const data = (await res.json()) as { videos: PexelsVideo[] };
  return data.videos.filter((v) => v.duration >= 4).flatMap((v) => {
    // Portrait mp4, at least 720 wide, smallest that qualifies: renders fast and still looks sharp at 1080x1920.
    const f = v.video_files.filter((x) => x.file_type === "video/mp4" && x.width && x.height && x.height > x.width && x.width >= 720).sort((a, b) => a.width! - b.width!)[0];
    return f ? [{ id: `pexels-${v.id}`, src: f.link, duration: v.duration, author: v.user.name, page: v.url, query: q }] : [];
  });
}

type PixabayFile = { url: string; width: number; height: number; size: number };
type PixabayHit = { id: number; pageURL: string; duration: number; user: string; videos: Record<"large" | "medium" | "small" | "tiny", PixabayFile> };

async function searchPixabay(q: string): Promise<Clip[]> {
  const url = new URL("https://pixabay.com/api/videos/");
  url.search = new URLSearchParams({ key: pixabayKey()!, q, safesearch: "true", per_page: "40", video_type: "film" }).toString();
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Pixabay search failed (${res.status})`);
  const data = (await res.json()) as { hits: PixabayHit[] };
  const pick = (h: PixabayHit) => {
    const files = Object.values(h.videos).filter((f) => f?.url && f.size > 0 && f.size < 40e6);
    // Vertical footage first (720+ wide); otherwise landscape tall enough to crop to 9:16 without going soft.
    const portrait = files.filter((f) => f.height > f.width && f.width >= 720).sort((a, b) => a.width - b.width)[0];
    if (portrait) return { file: portrait, rank: 0 };
    const land = files.filter((f) => f.height >= 1080).sort((a, b) => a.height - b.height)[0];
    return land ? { file: land, rank: 1 } : null;
  };
  return data.hits
    .filter((h) => h.duration >= 4)
    .flatMap((h) => { const p = pick(h); return p ? [{ h, ...p }] : []; })
    .sort((a, b) => a.rank - b.rank)
    .slice(0, 12)
    .map(({ h, file }) => ({ id: `pixabay-${h.id}`, src: file.url, duration: h.duration, author: h.user, page: h.pageURL, query: q }));
}

// One provider's results for a query, cached 7 days (Pixabay asks for at least 24 h).
async function searchOne(provider: "pixabay" | "pexels" | "commons", q: string): Promise<Clip[]> {
  const key = `${provider}:v2:${q}`;
  const [cached] = await db()`select results from footage_cache where query = ${key} and fetched_at > now() - interval '7 days'`;
  if (cached) return cached.results as Clip[];
  const run = provider === "pixabay" ? searchPixabay : provider === "commons" ? searchCommons : searchPexels;
  const clips = await run(q);
  await db()`insert into footage_cache (query, results) values (${key}, ${db().json(clips as never)})
    on conflict (query) do update set results = excluded.results, fetched_at = now()`;
  return clips;
}

// Wikimedia Commons: openly licensed filmed footage (public domain / CC). Short clips, at least 640 px, under 80 MB.
type CommonsPage = { title: string; imageinfo?: { url: string; descriptionurl: string; width: number; height: number; size: number; mime: string; duration?: number; extmetadata?: Record<string, { value: string }> }[] };
export async function searchCommons(query: string): Promise<Clip[]> {
  const params = new URLSearchParams({ action: "query", format: "json", generator: "search", gsrsearch: `filetype:video ${query}`, gsrnamespace: "6", gsrlimit: "20", prop: "imageinfo", iiprop: "url|size|mime|extmetadata", iiextmetadatafilter: "LicenseShortName|Artist" });
  const res = await fetch(`https://commons.wikimedia.org/w/api.php?${params}`, { headers: { "user-agent": "Earcut/1.0 (https://earcut.com)" }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) return [];
  const pages = Object.values(((await res.json()) as { query?: { pages?: Record<string, CommonsPage> } }).query?.pages ?? {});
  const strip = (h = "") => h.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
  return pages.flatMap((p) => {
    const i = p.imageinfo?.[0];
    if (!i || !/^video\//.test(i.mime) || !i.duration || i.duration < 4 || i.size > 80e6 || Math.min(i.width, i.height) < 640) return [];
    // Not footage: logos, idents, intros, title cards, maps, diagrams, screen recordings, animations.
    if (/logo|ident|intro|outro|title ?card|emblem|flag|icon|map|diagram|chart|screen ?(cast|record)|animation|animated|rendering|render|3d|cgi|slideshow|timelapse of (a )?(map|graph)/i.test(p.title)) return [];
    // Never another artist's music: music videos, songs, lyric videos, "Artist - Title" uploads, "copyright free" channels.
    if (/music|song|lyric|copyright|official|remix|album|single|feat\.|\bft\.|cover|karaoke|concert|live at|\s[-–]\s|neffex|ncs/i.test(p.title)) return [];
    const license = i.extmetadata?.LicenseShortName?.value ?? "";
    if (/nc|nd/i.test(license.replace(/cc0/i, ""))) return []; // no non-commercial / no-derivatives
    return [{ id: `commons:${p.title}`, src: i.url, duration: Math.min(i.duration, 30), author: `${strip(i.extmetadata?.Artist?.value) || "Wikimedia Commons"} (${license || "free licence"})`, page: i.descriptionurl, query, portrait: i.height > i.width }];
  }).sort((a, b) => Number(b.portrait) - Number(a.portrait)).map(({ portrait: _p, ...c }) => c).slice(0, 8);
}

// Every connected library is searched; results are interleaved so a shot mixes sources.
async function search(query: string): Promise<Clip[]> {
  const q = query.toLowerCase().replace(/\s+/g, " ").trim();
  const providers = [...(pixabayKey() ? ["pixabay" as const] : []), ...(pexelsKey() ? ["pexels" as const] : []), ...(keyedFootage() ? [] : ["commons" as const])];
  const lists = (await Promise.allSettled(providers.map((p) => searchOne(p, q)))).flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  const mixed: Clip[] = [];
  for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (l[i]) mixed.push(l[i]);
  return mixed;
}

// Keep the top matches per shot in their original rank and skip queries with no results.
export async function footageFor(shots: Shot[]): Promise<Clip[][]> {
  if (!footageConfigured() || !shots.length) return [];
  const results = await Promise.allSettled(shots.map((s) => search(s.query)));
  if (results.some((r) => r.status === "rejected")) console.warn("some footage searches failed");
  return results.flatMap((r) => (r.status === "fulfilled" && r.value.length ? [r.value.slice(0, 3)] : []));
}

const clipName = (src: string) => createHash("sha256").update(src).digest("hex").slice(0, 32) + ".mp4";
export const clipUrl = (src: string) => `${PUBLIC_URL}/media/clip/${clipName(src)}`;
export const isClipName = (name: string) => /^[0-9a-f]{32}\.mp4$/.test(name);
export function cachedClipFile(src: string) {
  const prefix = `${PUBLIC_URL}/media/clip/`;
  const name = src.startsWith(prefix) ? src.slice(prefix.length) : "";
  return isClipName(name) ? join(CLIP_DIR, name) : undefined;
}

export async function inspectGeneratedFootage(src: string) {
  const prefix = `${PUBLIC_URL}/media/clip/`;
  const name = src.startsWith(prefix) ? src.slice(prefix.length) : "";
  if (!isClipName(name)) throw new Error("generated shot could not be saved locally");
  const { stdout } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries",
    "stream=width,height,codec_name,duration:format=duration", "-of", "json", join(CLIP_DIR, name)], { timeout: 15_000 });
  return validateGeneratedMedia(JSON.parse(stdout));
}
const downloads = new Map<string, Promise<void>>();

async function download(src: string, file: string) {
  try { if ((await stat(file)).size > 0) return; } catch { /* not cached yet */ }
  await mkdir(CLIP_DIR, { recursive: true });
  if (/^https:\/\/upload\.wikimedia\.org\//.test(src)) {
    // Commons serves WebM/Ogg originals: make a 30 s vertical H.264 copy like the other providers' MP4s.
    const tmp = `${file}.${process.pid}.part.mp4`;
    try {
      await run("ffmpeg", ["-v", "error", "-y", "-user_agent", "Earcut/1.0 (https://earcut.com)", "-t", "30", "-i", src,
        "-vf", "scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,fps=30", "-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-pix_fmt", "yuv420p", "-an", "-movflags", "+faststart", tmp], { timeout: 180_000 });
      await rename(tmp, file);
    } finally { await rm(tmp, { force: true }); }
    return;
  }
  const res = await fetch(src, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok || !res.body) throw new Error(`clip download failed (${res.status})`);
  if (Number(res.headers.get("content-length")) > 60e6) throw new Error("clip too large");
  const tmp = `${file}.${process.pid}.part`;
  try {
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(tmp));
    await rename(tmp, file);
  } finally { await rm(tmp, { force: true }); }
}

// Swap provider URLs in the cuts for our own copies. Clips that fail to download keep the provider URL.
export async function localizeFootage<T extends { src: string }>(cuts: T[]): Promise<T[]> {
  const urls = [...new Set(cuts.map((c) => c.src).filter((s) => /^https:\/\/(videos\.pexels\.com|player\.vimeo\.com|cdn\.pixabay\.com|upload\.wikimedia\.org|([a-z0-9-]+\.)*fal\.media)\//.test(s)))];
  const local = new Map<string, string>();
  await Promise.all(urls.map(async (src) => {
    const name = clipName(src);
    const file = join(CLIP_DIR, name);
    let job = downloads.get(file);
    if (!job) { job = download(src, file).finally(() => downloads.delete(file)); downloads.set(file, job); }
    try { await job; local.set(src, `${PUBLIC_URL}/media/clip/${name}`); } catch (err) { console.warn("footage clip kept remote:", (err as Error).message); }
  }));
  return cuts.map((c) => (local.has(c.src) ? { ...c, src: local.get(c.src)! } : c));
}
