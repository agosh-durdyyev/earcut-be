import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { db } from "./db.js";
import { artistCampaignContext, findBrandKit } from "./brand.js";
import { getPlan, songContext } from "./store.js";
import { writeCalendarIdeas } from "./claude.js";

const run = promisify(execFile);

// A contact sheet captures the opening, middle and closing composition without sending a video URL.
export async function sampleVideo(file: string, seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  try {
    const { stdout } = await run("ffmpeg", ["-v", "error", "-threads", "1", "-i", file,
      "-vf", `fps=3/${seconds},scale=216:384,tile=3x1`, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "mjpeg", "-"],
      { encoding: "buffer", timeout: 8000, maxBuffer: 1024 * 1024 });
    return stdout.length ? stdout.toString("base64") : null;
  } catch { return null; }
}

type Result = { ideas: Awaited<ReturnType<typeof writeCalendarIdeas>>; videos: number };
const cache = new Map<string, { expires: number; result: Promise<Result> }>();

export async function calendarIdeas(owner: string, id: string, market: string, index: number, platform: string) {
  const plan = await getPlan(owner, id);
  const local = plan?.markets.find(m => m.market === market);
  const post = local?.posts[index];
  if (!plan?.deal || !local || !post || post.status !== "draft") return null;
  const { brand, product, brief, cta } = plan.deal;
  // Match by brand account AND brand name. Only use posted renders or this artist's approved work.
  const history = await db()`
    select v.id, v.file, v.rendered_version, vv.spec->'song' as song
    from offers active
    join offers prior on prior.owner_id = active.owner_id and prior.status = 'accepted'
      and lower(prior.deal->>'brand') = lower(active.deal->>'brand')
    join plans p on p.id = prior.plan_id and p.owner_id = prior.accepted_by
    join videos v on v.plan_id = p.id and v.owner_id = p.owner_id
    join video_versions vv on vv.video_id = v.id and vv.version = v.rendered_version
    where active.plan_id = ${id} and active.accepted_by = ${owner} and active.status = 'accepted'
      and active.deal->>'brand' = ${brand}
      and v.status = 'ready' and v.file is not null and v.rendered_version = v.current_version
      and vv.spec->'partner'->>'brand' = ${brand}
      and not (v.plan_id = ${id} and v.market = ${market} and v.post_index = ${index})
      and (exists (select 1 from jsonb_array_elements(p.data->'markets') m
        where m->>'market' = v.market and m->'posts'->v.post_index->>'status' = 'posted')
        or (v.owner_id = ${owner} and exists (select 1 from messages msg where msg.offer_id = prior.id
          and msg.video_id = v.id and msg.video_version = v.rendered_version and msg.review = 'approved')))
    order by v.created_at desc, v.id limit 3`;
  const [kit, song] = await Promise.all([findBrandKit(owner, plan.song.artist),
    plan.songId ? songContext(owner, plan.songId) : null]);
  const context = {
    brand, product, brief, cta, ...plan.song, artistContext: artistCampaignContext(kit, plan.song.title),
    bpm: song?.bpm, energy: song?.energy, lyrics: song?.lyrics.slice(0, 2400),
    language: local.language, platform, template: post.template, goal: post.goal, angle: post.angle,
    avoidRepeating: local.posts.map(p => p.hook).slice(0, 20),
  };
  const key = createHash("sha256").update(JSON.stringify([owner, id, market, index, context, history])).digest("hex");
  const now = Date.now();
  for (const [k, entry] of cache) if (entry.expires <= now) cache.delete(k);
  const hit = cache.get(key);
  if (hit) return hit.result;
  if (cache.size >= 256) cache.delete(cache.keys().next().value!);
  const result = (async () => {
    const frames: string[] = [];
    for (const row of history) {
      const frame = await sampleVideo(row.file, row.song?.end - row.song?.start);
      if (frame) frames.push(frame);
    }
    return { ideas: await writeCalendarIdeas(context, frames, market), videos: frames.length };
  })();
  cache.set(key, { expires: now + 900_000, result });
  try { return await result; } catch (error) { cache.delete(key); throw error; }
}
