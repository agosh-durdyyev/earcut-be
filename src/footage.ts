import { db } from "./db.js";
import type { Shot } from "./look.js";

// Stock footage from Pexels (free license, no attribution required; we still credit authors in the pack).
// Results are cached per query in Postgres so a release week costs a handful of API calls.

export type Clip = { id: string; src: string; duration: number; author: string; page: string; query: string };

const key = () => process.env.PEXELS_API_KEY?.trim();
export const footageConfigured = () => !!key();

type PexelsFile = { link: string; width: number | null; height: number | null; quality: string | null; file_type: string };
type PexelsVideo = { id: number; url: string; duration: number; width: number; height: number; user: { name: string }; video_files: PexelsFile[] };

function bestFile(v: PexelsVideo) {
  // Portrait mp4, at least 720 wide, smallest that qualifies: renders fast and still looks sharp at 1080x1920.
  const files = v.video_files
    .filter((f) => f.file_type === "video/mp4" && f.width && f.height && f.height > f.width && f.width >= 720)
    .sort((a, b) => a.width! - b.width!);
  return files[0];
}

async function search(query: string): Promise<Clip[]> {
  const q = query.toLowerCase().replace(/\s+/g, " ").trim();
  const [cached] = await db()`select results from footage_cache where query = ${q} and fetched_at > now() - interval '7 days'`;
  if (cached) return cached.results as Clip[];
  const url = new URL("https://api.pexels.com/videos/search");
  url.search = new URLSearchParams({ query: q, orientation: "portrait", size: "medium", per_page: "12" }).toString();
  const res = await fetch(url, { headers: { Authorization: key()! }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Pexels search failed (${res.status})`);
  const data = (await res.json()) as { videos: PexelsVideo[] };
  const clips = data.videos
    .filter((v) => v.duration >= 4)
    .flatMap((v) => {
      const f = bestFile(v);
      return f ? [{ id: `pexels:${v.id}`, src: f.link, duration: v.duration, author: v.user.name, page: v.url, query: q }] : [];
    });
  await db()`insert into footage_cache (query, results) values (${q}, ${db().json(clips as never)})
    on conflict (query) do update set results = excluded.results, fetched_at = now()`;
  return clips;
}

// Up to 4 clips per shot, in shot order; shots that find nothing are skipped.
export async function footageFor(shots: Shot[]): Promise<Clip[][]> {
  if (!footageConfigured() || !shots.length) return [];
  const results = await Promise.allSettled(shots.map((s) => search(s.query)));
  const pools = results.flatMap((r) => (r.status === "fulfilled" && r.value.length ? [r.value.slice(0, 4)] : []));
  if (results.some((r) => r.status === "rejected")) console.warn("some footage searches failed");
  return pools;
}
