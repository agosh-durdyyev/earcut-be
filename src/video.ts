import { createHmac, createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { db } from "./db.js";
import { getPlan, isId, UserError } from "./store.js";

// VideoSpec: every video is JSON. Templates are pure functions song + post + style -> spec.
// Remotion (in earcut-dashboard/src/video) draws any spec; the server renders the same component.

export type Line = { t: number; end: number; text: string };
export type Layer =
  | { id: string; type: "background"; colors: [string, string]; image?: string; zoom: number }
  | { id: string; type: "text"; role: "hook" | "caption" | "reaction" | "story"; text: string; anim: "pop" | "type" | "fade"; position: "top" | "center" | "bottom" }
  | { id: string; type: "reply"; username: string; comment: string }
  | { id: string; type: "lyrics"; lines: Line[]; position: "center" | "bottom" }
  | { id: string; type: "waveform"; peaks: number[] }
  | { id: string; type: "endcard"; title: string; artist: string; cta: string };
export type Scene = { id: string; role: "hook" | "body" | "end"; start: number; end: number; layers: Layer[] };
export type VideoSpec = {
  version: number;
  template: string;
  format: { width: number; height: number; fps: number };
  song: { songId: string; start: number; end: number; title: string; artist: string };
  style: { accent: string; text: string; bg: [string, string]; filter: "none" | "grain" | "warm" | "mono"; captionPosition: "top" | "center"; pulse: number };
  beats: number[]; // seconds from video start, for beat-synced motion
  scenes: Scene[];
  label: "ai_assisted";
  market?: string;
  source?: { hook: string; caption: string; template: string }; // the post this was built from; a change triggers a new version
};

const PALETTES: [string, string][] = [["#222222", "#3b5a2a"], ["#1d2a33", "#3f7f8f"], ["#2a2233", "#6a5c8f"], ["#332a1d", "#a8873f"], ["#331d24", "#8f3f55"], ["#1f2b24", "#2f6f55"]];
const FILTERS: VideoSpec["style"]["filter"][] = ["none", "grain", "warm", "none"];
const REACTIONS: Record<string, string[]> = { default: ["wait for it…", "this part >>>", "the second line though", "replaying this all day"] };

function seeded(seed: string) {
  let h = createHash("sha256").update(seed).digest().readUInt32LE(0);
  return () => ((h = (h * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

type SongRow = { songId: string; title: string; artist: string; durationSec: number; bars: number[]; beats: number[]; hook: { start: number; end: number }; lyrics: Line[]; peaks: number[] };
type PostIn = { template: string; hook: string; caption: string; market?: string };

export function buildSpec(song: SongRow, post: PostIn, seed: string): VideoSpec {
  const rnd = seeded(seed);
  const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
  const start = song.hook.start, end = Math.min(song.hook.end, song.durationSec);
  const len = end - start;
  const rel = (t: number) => Math.round((t - start) * 1000) / 1000;
  const bars = song.bars.map(rel).filter((t) => t > 0.5 && t < len - 0.5);
  const beats = song.beats.map(rel).filter((t) => t >= 0 && t <= len);
  // hook scene = first 2 bars (or ~3 s); end card = last bar (or ~2.5 s); body in between
  const hookEnd = bars[1] ?? Math.min(3, len * 0.25);
  const endStart = [...bars].reverse().find((b) => b < len - 1.8 && b > hookEnd + 2) ?? len - 2.5;
  const lines = song.lyrics.filter((l) => l.end > start && l.t < end).map((l) => ({ t: Math.max(0, rel(l.t)), end: Math.min(len, rel(l.end)), text: l.text }));
  const style: VideoSpec["style"] = { accent: "#74A54D", text: "#ffffff", bg: pick(PALETTES), filter: pick(FILTERS), captionPosition: rnd() < 0.5 ? "top" : "center", pulse: 0.03 + rnd() * 0.04 };
  const bg = (id: string): Layer => ({ id, type: "background", colors: style.bg, zoom: 1.04 + rnd() * 0.08 });
  const wave: Layer = { id: "wave", type: "waveform", peaks: song.peaks.slice(Math.floor((start / song.durationSec) * song.peaks.length), Math.ceil((end / song.durationSec) * song.peaks.length)) };
  const endcard: Scene = { id: "s3", role: "end", start: endStart, end: len, layers: [bg("s3.bg"), { id: "s3.card", type: "endcard", title: song.title, artist: song.artist, cta: post.caption || "out now" }] };
  const lyricLayer: Layer = { id: "s2.lyrics", type: "lyrics", lines, position: lines.length ? "bottom" : "center" };

  let hookLayers: Layer[];
  let bodyLayers: Layer[];
  switch (post.template) {
    case "reply_to_fan":
      hookLayers = [bg("s1.bg"), { id: "s1.reply", type: "reply", username: "@" + pick(["nightowl", "radiofan_", "maria.listens", "late.drives"]), comment: pick(["what is this song about??", "song name pls", "the bridge 😭", "is there a full version?"]) }, { id: "s1.hook", type: "text", role: "hook", text: post.hook, anim: "type", position: "center" }];
      bodyLayers = [bg("s2.bg"), wave, lyricLayer];
      break;
    case "green_screen":
      hookLayers = [bg("s1.bg"), { id: "s1.hook", type: "text", role: "story", text: post.hook, anim: "type", position: "bottom" }];
      bodyLayers = [bg("s2.bg"), { id: "s2.story", type: "text", role: "story", text: post.hook, anim: "fade", position: "bottom" }, { ...lyricLayer, position: "center" }];
      break;
    case "lyric_react":
      hookLayers = [bg("s1.bg"), { id: "s1.react", type: "text", role: "reaction", text: pick(REACTIONS.default), anim: "pop", position: "top" }, { id: "s1.hook", type: "text", role: "hook", text: post.hook, anim: "pop", position: "center" }];
      bodyLayers = [bg("s2.bg"), { id: "s2.react", type: "text", role: "reaction", text: pick(REACTIONS.default), anim: "fade", position: "top" }, { ...lyricLayer, position: "center" }, wave];
      break;
    default: // pov_text
      hookLayers = [bg("s1.bg"), { id: "s1.hook", type: "text", role: "hook", text: post.hook, anim: "pop", position: style.captionPosition }];
      bodyLayers = [bg("s2.bg"), { id: "s2.hook", type: "text", role: "caption", text: post.hook, anim: "fade", position: "top" }, lyricLayer, wave];
  }
  return {
    version: 1, template: post.template, market: post.market,
    format: { width: 1080, height: 1920, fps: 30 },
    song: { songId: song.songId, start, end, title: song.title, artist: song.artist },
    style, beats,
    scenes: [{ id: "s1", role: "hook", start: 0, end: hookEnd, layers: hookLayers }, { id: "s2", role: "body", start: hookEnd, end: endStart, layers: bodyLayers }, endcard],
    label: "ai_assisted",
    source: { hook: post.hook, caption: post.caption, template: post.template },
  };
}

async function songRow(owner: string, songId: string): Promise<SongRow | null> {
  const [r] = await db()`select id, title, artist, analysis from songs where id = ${songId} and owner_id = ${owner}`;
  if (!r) return null;
  return { songId: r.id, title: r.title ?? "Untitled", artist: r.artist ?? "", ...r.analysis };
}

// One video per planned post (idempotent): returns the existing one if already made.
export async function videoForPost(owner: string, planId: string, market: string, index: number) {
  const plan = await getPlan(owner, planId);
  if (!plan) throw new UserError("plan not found");
  if (!plan.songId) throw new UserError("this plan has no uploaded song, so there is no audio to cut");
  const m = plan.markets.find((x) => x.market === market);
  const post = m?.posts[index];
  if (!post) throw new UserError("post not found");
  const song = await songRow(owner, plan.songId);
  if (!song) throw new UserError("song not found");
  const [existing] = await db()`select id from videos where plan_id = ${planId} and market = ${market} and post_index = ${index} and owner_id = ${owner}`;
  if (existing) {
    const v = await getVideo(owner, existing.id);
    const src = v?.spec.source;
    if (v && src && src.hook === post.hook && src.caption === post.caption && src.template === post.template) return v;
    // post changed since the video was built: store a new version, keep the old ones for undo/compare
    const spec = buildSpec(song, { template: post.template, hook: post.hook, caption: post.caption, market }, `${planId}:${market}:${index}`);
    const version = (v?.version ?? 0) + 1;
    spec.version = version;
    await db().begin(async (tx) => {
      await tx`insert into video_versions (video_id, version, spec) values (${existing.id}, ${version}, ${tx.json(spec as never)})`;
      await tx`update videos set current_version = ${version}, template = ${post.template}, status = case when status in ('queued','rendering') then status else 'draft' end where id = ${existing.id}`;
    });
    return getVideo(owner, existing.id);
  }
  const id = randomUUID();
  const spec = buildSpec(song, { template: post.template, hook: post.hook, caption: post.caption, market }, `${planId}:${market}:${index}`);
  await db().begin(async (tx) => {
    await tx`insert into videos (id, owner_id, song_id, plan_id, market, post_index, template) values (${id}, ${owner}, ${song.songId}, ${planId}, ${market}, ${index}, ${post.template})`;
    await tx`insert into video_versions (video_id, version, spec) values (${id}, 1, ${tx.json(spec as never)})`;
  });
  return getVideo(owner, id);
}

export async function getVideo(owner: string, id: string) {
  if (!isId(id)) return null;
  const [v] = await db()`select v.*, vv.spec from videos v join video_versions vv on vv.video_id = v.id and vv.version = v.current_version where v.id = ${id} and v.owner_id = ${owner}`;
  if (!v) return null;
  return {
    videoId: v.id, planId: v.plan_id, market: v.market, index: v.post_index, template: v.template,
    status: v.status as string, error: v.error as string | null, version: v.current_version as number,
    renderedVersion: v.rendered_version as number | null, file: v.file as string | null,
    spec: v.spec as VideoSpec, audioUrl: signedAudioUrl(v.song_id),
  };
}

export async function listVideos(owner: string, planId?: string) {
  const rows = planId && isId(planId)
    ? await db()`select v.id from videos v where owner_id = ${owner} and plan_id = ${planId} order by created_at`
    : await db()`select v.id from videos v where owner_id = ${owner} order by created_at desc limit 60`;
  return (await Promise.all(rows.map((r) => getVideo(owner, r.id)))).filter(Boolean);
}

// ---- Signed media links: players and the renderer can't send our auth header ----
const SECRET = process.env.SESSION_SECRET ?? "";
const PUBLIC_URL = process.env.PUBLIC_API_URL ?? "https://api.earcut.com";
const sign = (songId: string, exp: number) => createHmac("sha256", SECRET).update(`audio:${songId}:${exp}`).digest("base64url");

export function signedAudioUrl(songId: string, ttlSec = 6 * 3600, base = PUBLIC_URL) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  return `${base}/media/audio/${songId}?exp=${exp}&sig=${sign(songId, exp)}`;
}
export function verifyAudio(songId: string, exp: string | undefined, sig: string | undefined) {
  if (!SECRET || !isId(songId) || !exp || !sig || Number(exp) < Date.now() / 1000) return false;
  const a = Buffer.from(sign(songId, Number(exp))), b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}
