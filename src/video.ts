import { timeLyrics } from "./analyze.js";
import { createHash, randomUUID } from "node:crypto";
import { db } from "./db.js";
import { MARKETS } from "./plan.js";
import { getProductShots, placeProductShots, startProductShots } from "./productshots.js";
import { getVideoShots, startVideoShots, videoShotsKey, type VideoShot } from "./videoshots.js";
import { getPlan, isId, OfferRequired, UserError } from "./store.js";
import { aiShotsConfigured, MIN_AI_SHOTS, startAiShots, type AiShotsState } from "./aishots.js";
import { signedLink } from "./media.js";
import { findBrandKit, type BrandPalette } from "./brand.js";
import type { Direction, Look } from "./look.js";
import { cachedClipFile, footageFor, localizeFootage, type Clip } from "./footage.js";
import { clipPools, userClipFile } from "./clips.js";
import { stat } from "node:fs/promises";
import { lineVisuals } from "./linevisuals.js";
import type { Deal } from "./deal.js";
import { fitSource } from "./footage-timing.js";
import { visualKey } from "./visual-key.js";

// VideoSpec: every video is JSON. Templates are pure functions song + post + style -> spec.
// Remotion (in earcut-dashboard/src/video) draws any spec; the server renders the same component.

export type Line = { t: number; end: number; text: string };
export type VoiceoverLayer = {
  type: "voiceover";
  hash: string;
  voiceId: string;
  label: "AI voice";
  start: number;
  end: number;
  rate: number;
  words: Line[]; // timings in the source audio, before playback-rate adjustment
};
export type Layer =
  | { id: string; type: "background"; colors: [string, string]; image?: string; zoom: number }
  | { id: string; type: "text"; role: "hook" | "caption" | "reaction" | "story"; text: string; anim: "pop" | "type" | "fade"; position: "top" | "center" | "bottom" }
  | { id: string; type: "reply"; username: string; comment: string }
  | { id: string; type: "lyrics"; lines: Line[]; position: "center" | "bottom" }
  | { id: string; type: "waveform"; peaks: number[] }
  | { id: string; type: "endcard"; title: string; artist: string; cta: string }
  | { id: string; type: "product"; image?: string; brand: string; product: string };
export type Scene = { id: string; role: "hook" | "body" | "end"; start: number; end: number; layers: Layer[] };
export type VideoSpec = {
  version: number;
  template: string;
  format: { width: number; height: number; fps: number };
  song: { songId: string; start: number; end: number; title: string; artist: string };
  style: { accent: string; text: string; bg: [string, string]; filter: "none" | "grain" | "warm" | "mono"; captionPosition: "top" | "center"; pulse: number; look?: SpecLook };
  beats: number[]; // seconds from video start, for beat-synced motion
  scenes: Scene[];
  voiceover?: VoiceoverLayer; // spans scenes on the video timeline
  brandPalette?: BrandPalette;
  footage?: FootageCut[]; // background clips on the video timeline, cut on the beat
  credits?: { author: string; page: string }[];
  partner?: { brand: string }; // paid partnership: shown as a tag for the whole video
  clean?: boolean; // generated videos: footage and music only, no text, cards or logo (the partner tag stays)
  label: "ai_assisted";
  market?: string;
  source?: { hook: string; caption: string; template: string; look?: string; visuals?: string }; // the post (and look) this was built from; a change triggers a new version
};
export type SpecLook = Omit<Look, "vibe" | "pace"> & { vibe: string; aiLabel?: boolean };
export type FootageCut = { src: string; from: number; to: number; offset: number; sourceDuration?: number };

const PALETTES: [string, string][] = [["#222222", "#3b5a2a"], ["#1d2a33", "#3f7f8f"], ["#2a2233", "#6a5c8f"], ["#332a1d", "#a8873f"], ["#331d24", "#8f3f55"], ["#1f2b24", "#2f6f55"]];
const FILTERS: VideoSpec["style"]["filter"][] = ["none", "grain", "warm", "none"];
const REACTIONS: Record<string, string[]> = { default: ["wait for it…", "this part >>>", "the second line though", "replaying this all day"] };

function seeded(seed: string) {
  let h = createHash("sha256").update(seed).digest().readUInt32LE(0);
  return () => ((h = (h * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

type SongRow = { songId: string; title: string; artist: string; durationSec: number; bars: number[]; beats: number[]; hook: { start: number; end: number }; lyrics: Line[]; peaks: number[]; lyricsTiming?: "bars" | "words"; hasVocals?: boolean; video?: { src: string; duration: number }; aiShots?: { src: string; duration: number; line?: string }[]; aiShotsState?: AiShotsState; lineVisuals?: Record<string, string>; highlights?: { start: number; end: number }[]; lrc?: string };
type PostIn = { template: string; hook: string; caption: string; market?: string };

export function matchesPost(spec: VideoSpec, post: PostIn) {
  const src = spec.source;
  return !!src && src.hook === post.hook && src.caption === post.caption && src.template === post.template;
}

// Cut points for the footage: on bar lines (calm: every 2 bars, groove: every bar) or every 2 beats (frantic).
function cutPoints(len: number, bars: number[], beats: number[], pace: Look["pace"]) {
  const grid = pace === "frantic" ? beats.filter((_, i) => i % 2 === 0) : pace === "calm" ? bars.filter((_, i) => i % 2 === 0) : bars;
  const min = pace === "frantic" ? 0.45 : 1.2;
  const points = [0];
  for (const t of grid) if (t - points.at(-1)! >= min && len - t >= min) points.push(t);
  if (points.length < 3) for (let t = 2.5; t < len - 1.5; t += 2.5) if (!points.includes(t)) points.push(t); // no beat grid: every 2.5 s
  points.sort((a, b) => a - b);
  return [...points, len];
}

// Original performance footage stays synchronized to the song; random jumps
// made visible singing drift away from the original audio.
function musicVideoCuts(video: { src: string; duration: number }, songStart: number, points: number[]): FootageCut[] {
  const cuts: FootageCut[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const from = points[i], to = points[i + 1], span = to - from;
    const offset = songStart + from;
    if (offset + span > video.duration + 1 / 30) throw new UserError("the selected song section extends beyond the source video");
    cuts.push({ src: video.src, from, to, offset, sourceDuration: video.duration });
  }
  return cuts;
}

function fitCuts(points: number[], maxDuration: number) {
  return points.flatMap((from, i) => {
    const to = points[i + 1];
    if (to === undefined) return [from];
    const parts = Math.ceil((to - from) / maxDuration);
    return Array.from({ length: parts }, (_, part) => from + part * (to - from) / parts);
  });
}

function cutFootage(pools: Clip[][], points: number[], rnd: () => number, opening: Clip[] = []) {
  const cuts: (FootageCut & { clip: Clip })[] = [];
  const all = [...pools.flat(), ...opening].filter((clip) => Number.isFinite(clip.duration) && clip.duration >= 1);
  if (!all.length) return cuts;
  const fitted = fitCuts(points, Math.max(...all.map((clip) => clip.duration)));
  for (let i = 0; i < fitted.length - 1; i++) {
    const pool = i === 0 && opening.length ? opening : pools[(i - (opening.length ? 1 : 0)) % pools.length] ?? opening;
    const span = fitted[i + 1] - fitted[i];
    // A cut must not outlast its clip (the tail would freeze on the last frame): prefer clips with 0.1 s to spare.
    const fitting = (clips: Clip[]) => { const roomy = clips.filter((clip) => clip.duration >= span + 0.1); return roomy.length ? roomy : clips.filter((clip) => clip.duration >= span - 0.001); };
    const usable = fitting(pool);
    const candidates = usable.length ? usable : fitting(all);
    const varied = candidates.filter((clip) => clip.src !== cuts.at(-1)?.src);
    const choices = varied.length ? varied : candidates;
    const clip = choices[Math.floor(rnd() * choices.length)];
    const offset = Math.round(rnd() * Math.max(0, clip.duration - span - 0.5) * 100) / 100;
    cuts.push({ src: clip.src, from: fitted[i], to: fitted[i + 1], offset, sourceDuration: clip.duration, clip });
  }
  return cuts;
}

export function buildSpec(song: SongRow, post: PostIn, seed: string, direction?: Direction, pools: Clip[][] = [], opening: Clip[] = [], linePools: Record<string, Clip[]> = {}): VideoSpec {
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
  // No lyrics: the body still needs words on screen, so the caption plays big in the middle.
  const lyricLayer: Layer = lines.length
    ? { id: "s2.lyrics", type: "lyrics", lines, position: "bottom" }
    : { id: "s2.lyrics", type: "lyrics", position: "center", lines: [{ t: hookEnd, end: endStart, text: post.caption || song.title }] };

  let hookLayers: Layer[];
  let bodyLayers: Layer[];
  switch (post.template) {
    case "reply_to_fan":
      hookLayers = [bg("s1.bg"), { id: "s1.reply", type: "reply", username: "@" + pick(["nightowl", "radiofan_", "maria.listens", "late.drives"]), comment: pick(["what is this song about??", "song name pls", "the bridge 😭", "is there a full version?"]) }, { id: "s1.hook", type: "text", role: "hook", text: post.hook, anim: "type", position: "center" }];
      bodyLayers = [bg("s2.bg"), wave, lyricLayer];
      break;
    case "green_screen":
      hookLayers = [bg("s1.bg"), { id: "s1.hook", type: "text", role: "story", text: post.hook, anim: "type", position: "bottom" }];
      bodyLayers = [bg("s2.bg"), ...(post.caption && post.caption !== post.hook ? [{ id: "s2.story", type: "text" as const, role: "story" as const, text: post.caption, anim: "fade" as const, position: "bottom" as const }] : []), { ...lyricLayer, position: "center" }];
      break;
    case "lyric_react":
      hookLayers = [bg("s1.bg"), { id: "s1.react", type: "text", role: "reaction", text: pick(REACTIONS.default), anim: "pop", position: "top" }, { id: "s1.hook", type: "text", role: "hook", text: post.hook, anim: "pop", position: "center" }];
      bodyLayers = [bg("s2.bg"), { id: "s2.react", type: "text", role: "reaction", text: pick(REACTIONS.default), anim: "fade", position: "top" }, { ...lyricLayer, position: "center" }, wave];
      break;
    default: // pov_text
      hookLayers = [bg("s1.bg"), { id: "s1.hook", type: "text", role: "hook", text: post.hook, anim: "pop", position: style.captionPosition }];
      bodyLayers = [bg("s2.bg"), { id: "s2.hook", type: "text", role: "caption", text: post.hook, anim: "fade", position: "top" }, lyricLayer, wave];
  }
  let footage: FootageCut[] | undefined;
  let credits: VideoSpec["credits"];
  if (direction) {
    // Word-level styles need real word timing; lyrics placed on bars are only line-accurate.
    const lyricStyle = song.lyricsTiming !== "words" && lines.length ? (direction.lyricStyle === "kinetic" ? "stack" : direction.lyricStyle === "karaoke" ? "wipe" : direction.lyricStyle) : direction.lyricStyle;
    style.look = { vibe: direction.vibe, font: direction.font, lyricStyle, grade: direction.grade, transition: direction.transition, textCase: direction.textCase, caption: direction.caption ?? "box", vignette: direction.vignette, aiLabel: direction.aiLabel };
    style.filter = "none";
    style.pulse = direction.pace === "frantic" ? 0.06 : direction.pace === "calm" ? 0.02 : 0.035;
    if (pools.length || opening.length) {
      const cuts = cutFootage(pools.length ? pools : [opening], cutPoints(len, song.bars.map(rel).filter((t) => t > 0 && t < len), beats, direction.pace), rnd, opening);
      // Follow the lyrics: while a line is sung, its cuts show that line's shot (still cut on the beat).
      for (const [i, cut] of cuts.entries()) {
        const line = lines.find((l) => cut.from >= l.t - 0.05 && cut.from < l.end);
        const pool = line && linePools[line.text.trim()];
        const span = cut.to - cut.from;
        // Keep the cut's own clip rather than freeze on a short one.
        const usable = pool && pool.filter((clip) => clip.duration >= span + 0.1 && clip.src !== cuts[i - 1]?.src && clip.src !== cuts[i + 1]?.src);
        if (!usable?.length) continue;
        const clip = usable[Math.floor(rnd() * usable.length)];
        Object.assign(cut, { clip, src: clip.src, sourceDuration: clip.duration, offset: Math.round(rnd() * Math.max(0, clip.duration - span - 0.5) * 100) / 100 });
      }
      footage = cuts.flatMap(({ clip: _clip, ...cut }) => fitSource(cut));
      const seen = new Set<string>();
      credits = cuts.flatMap(({ clip }) => (!clip.page || seen.has(clip.page) ? [] : (seen.add(clip.page), [{ author: clip.author, page: clip.page }])));
    }
  }
  if (song.video && song.video.duration >= 1) {
    const pace = direction?.pace ?? "groove";
    const points = cutPoints(len, song.bars.map(rel).filter((t) => t > 0 && t < len), beats, pace);
    footage = musicVideoCuts(song.video, start, fitCuts(points, song.video.duration));
    credits = undefined;
  }
  return {
    version: 1, template: post.template, market: post.market, footage, credits,
    format: { width: 1080, height: 1920, fps: 30 },
    song: { songId: song.songId, start, end, title: song.title, artist: song.artist },
    style, beats,
    scenes: [{ id: "s1", role: "hook", start: 0, end: hookEnd, layers: hookLayers }, { id: "s2", role: "body", start: hookEnd, end: endStart, layers: bodyLayers }, endcard],
    label: "ai_assisted",
    source: { visuals: visualKey(song, direction?.background), hook: post.hook, caption: post.caption, template: post.template, look: direction?.id },
  };
}

async function songRow(owner: string, songId: string): Promise<SongRow | null> {
  const [r] = await db()`select id, title, artist, analysis from songs where id = ${songId} and owner_id = ${owner}`;
  if (!r) return null;
  return { songId: r.id, title: r.title ?? "Untitled", artist: r.artist ?? "", ...r.analysis };
}

export const GENERATING = "AI footage is being prepared. Build the videos when all shots are ready.";
const FOOTAGE_REQUIRED = "This video needs usable footage. Add a music video or clips, or choose stock footage in Restyle.";

// Keep unfinished drafts out of the studio while leaving their plans available to rebuild.
export async function hasUsableFootage(spec: VideoSpec): Promise<boolean> {
  const cuts = spec.footage;
  if (!cuts?.length) return false;
  let end = 0;
  for (const cut of cuts) {
    if (!cut.src?.trim() || !Number.isFinite(cut.from) || !Number.isFinite(cut.to) || !Number.isFinite(cut.offset)
      || cut.offset < 0 || cut.to <= cut.from || Math.abs(cut.from - end) > 0.01) return false;
    end = cut.to;
  }
  if (Math.abs(end - (spec.song.end - spec.song.start)) > 0.02) return false;
  const sources = [...new Set(cuts.map((cut) => cut.src))];
  const aiCount = Number(spec.source?.visuals?.match(/^lines\d+:(\d+):/)?.[1] ?? 0);
  if (aiCount && (aiCount < MIN_AI_SHOTS || sources.length < 2)) return false;
  const base = process.env.PUBLIC_API_URL ?? "https://api.earcut.com";
  const files = sources.flatMap((src) => {
    const cached = cachedClipFile(src);
    if (cached) return [cached];
    const match = src.startsWith(`${base}/media/userclip/`) && src.slice(base.length).match(/^\/media\/userclip\/([a-f0-9-]{36})\.mp4$/);
    return match && isId(match[1]) ? [userClipFile(match[1])] : [];
  });
  return (await Promise.all(files.map((file) => stat(file).then((s) => s.isFile() && s.size > 0, () => false)))).every(Boolean);
}

function applyBrandPalette(spec: VideoSpec, palette: BrandPalette): VideoSpec {
  const channels = (color: string) => [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16));
  const mix = (color: string, withValue: number, amount: number) => `#${channels(color)
    .map((channel) => Math.round(channel + (withValue - channel) * amount).toString(16).padStart(2, "0")).join("")}`;
  const bg: [string, string] = [mix(palette[0], 0, 0.56), mix(palette[1], 0, 0.56)];
  const lum = channels(palette[2]).map((v) => ((v / 255 + 0.055) / 1.055) ** 2.4);
  const contrast = 0.2126 * lum[0] + 0.7152 * lum[1] + 0.0722 * lum[2];
  const accent = contrast >= 0.24 ? palette[2] : mix(palette[2], 255, 0.58);
  return {
    ...spec,
    brandPalette: palette,
    style: { ...spec.style, bg, accent },
    scenes: spec.scenes.map((scene) => ({
      ...scene, layers: scene.layers.map((layer) => layer.type === "background" ? { ...layer, colors: bg } : layer),
    })),
  };
}

// One video per planned post (idempotent): returns the existing one if already made.
export async function videoForPost(owner: string, planId: string, market: string, index: number): Promise<Awaited<ReturnType<typeof getVideo>>> {
  const plan = await getPlan(owner, planId);
  if (!plan) throw new UserError("plan not found");
  if (!plan.offerAccepted || !plan.deal) throw new OfferRequired();
  if (!plan.songId) throw new UserError("this plan has no uploaded song, so there is no audio to cut");
  const m = plan.markets.find((x) => x.market === market);
  const post = m?.posts[index];
  if (!post) throw new UserError("post not found");
  if ((post as { removed?: boolean }).removed) throw new UserError("this video was deleted");
  const loaded = await songRow(owner, plan.songId);
  if (!loaded) throw new UserError("song not found");
  // Video 1 of each language uses the chosen hook; the others use the song's other highlights, so a plan
  // shows different moments (essential for long live sets).
  const windows = [loaded.hook, ...(loaded.highlights ?? [])];
  const w = windows[index % windows.length];
  const song: SongRow = w === loaded.hook ? loaded : {
    ...loaded, hook: w,
    lyrics: loaded.lrc ? timeLyrics(loaded.lrc, w, loaded.bars) : loaded.lyrics.filter((l) => l.end > w.start && l.t < w.end),
  };
  const kit = await findBrandKit(owner, plan.song.artist);
  const palette = kit?.palette;
  const deal = plan.deal;
  // Lyrics on screen are optional (plans made before the switch keep them).
  const showLyrics = (plan.brief as { lyrics?: boolean } | undefined)?.lyrics ?? true;
  const direction = plan.direction;
  // Brand deals with AI footage generate every shot, even when the song has a music video.
  const useAi = direction?.background === "ai" && (!song.video || !!deal);
  // Paid partnerships generate each video's own shots from its opening line; other plans share the song's AI shots.
  const perVideo = useAi && !!deal;
  const shotsKey = perVideo ? videoShotsKey(planId, market, index, post.hook, deal) : "";
  const generated = perVideo ? await getVideoShots(shotsKey).catch(() => ({ shots: [] as VideoShot[], state: undefined })) : undefined;
  const ai = perVideo ? (generated?.shots ?? []).filter((s) => s.src && s.duration >= 3.8)
    : useAi ? [...new Map((song.aiShots ?? []).filter((s) => s.src && s.duration >= 3.8).map((s) => [s.src, s])).values()] : [];
  // Smooth ad-style shots of the brand's product, made once per product photo; videos pick them up when ready.
  const product = await getProductShots(deal).catch(() => ({ shots: [] as { src: string; duration: number }[], state: undefined }));
  const selectedVisuals = visualKey({ video: perVideo ? undefined : song.video, aiShots: [...ai, ...product.shots] }, useAi || product.shots.length ? "ai" : direction?.background);
  const source = `lines4:${perVideo ? `0:g${ai.length}c` : ai.length}:${product.shots.length ? `p${product.shots.length}:` : ""}${dealKey(deal)}:${showLyrics ? "l" : "n"}:${selectedVisuals}`;
  const build = async () => {
    // Only videos that are (re)built use product shots, so start making them here.
    if (!product.shots.length && product.state?.state !== "running") void startProductShots(deal).catch(() => {});
    if (!song.video && (!direction || direction.background === "gradient")) throw new UserError(FOOTAGE_REQUIRED);
    let pools: Clip[][] = [];
    let opening: Clip[] | undefined;
    if (!song.video && direction?.background === "clips") pools = await clipPools(owner);
    if (!song.video && direction?.background === "footage") {
      const query = post.visualQuery?.trim().slice(0, 60);
      const [shots, lead] = await Promise.all([
        footageFor(direction.shots).catch(() => []),
        query && !plan.brief?.footageNotes ? footageFor([{ concept: post.hook, query }]).catch(() => []) : [],
      ]);
      pools = shots;
      opening = lead[0];
    }
    // A shot per lyric line in this video's section.
    let linePools: Record<string, Clip[]> = {};
    if (perVideo && ai.length < 2) {
      if (generated?.state?.state !== "running")
        await startVideoShots({ key: shotsKey, song: { title: song.title, artist: song.artist, lyrics: song.lyrics }, hook: post.hook, deal: deal!, grade: direction?.grade, notes: plan.brief?.footageNotes, protagonist: plan.brief?.protagonist });
      throw new UserError(GENERATING);
    }
    if (useAi) {
      if (!perVideo && ai.length < MIN_AI_SHOTS) {
        if (song.aiShots?.length || song.aiShotsState?.state === "failed")
          throw new UserError("The AI footage is incomplete. Regenerate it in Songs or choose a different footage source.");
        if (!aiShotsConfigured()) throw new UserError("AI footage is unavailable. Choose stock footage or your own clips.");
        await startAiShots(owner, { songId: song.songId, title: song.title, artist: song.artist, lyrics: loaded.lyrics },
          { facts: kit?.facts, grade: direction.grade, notes: plan.brief?.footageNotes });
        throw new UserError("AI footage is being prepared. Build the videos when all shots are ready.");
      }
      const asClip = (s: (typeof ai)[number], i: number): Clip => ({ id: `ai:${i}`, src: s.src, duration: s.duration, author: "", page: "", query: s.line ?? "" });
      pools = ai.map((s, i) => [asClip(s, i)]);
      opening = undefined;
      for (const [i, s] of ai.entries()) if (s.line) (linePools[s.line] ??= []).push(asClip(s, i));
    } else if (!song.video && direction?.background === "footage" && song.lyrics.length) {
      const queries = await lineVisuals(song, song.lyrics.map((l) => l.text));
      const wanted = [...new Set(song.lyrics.map((l) => l.text.trim()))].filter((t) => queries[t]);
      const found = await Promise.all(wanted.map((t) => footageFor([{ concept: t, query: queries[t] } as never]).catch(() => [])));
      linePools = Object.fromEntries(wanted.flatMap((t, i) => (found[i][0]?.length ? [[t, found[i][0]]] : [])));
    }
    const base = perVideo ? { ...song, video: undefined } : song;
    const spec = buildSpec(showLyrics ? base : { ...base, lyrics: [] }, { ...post, market }, `${planId}:${market}:${index}`, direction, pools, opening, linePools);
    if (spec.footage && product.shots.length) {
      const body = spec.scenes.find((sc) => sc.role === "body");
      if (body) spec.footage = placeProductShots(spec.footage, product.shots, body.start, body.end);
    }
    if (spec.footage) spec.footage = await localizeFootage(spec.footage.flatMap((cut) => fitSource(cut, spec.format.fps)));
    if (perVideo) {
      // Generated videos are pure footage: no opening line, product card, end card or logo. The "Paid partnership"
      // tag stays, because the ad label is required; the opening line lives on in the post's caption.
      for (const sc of spec.scenes) sc.layers = [];
      spec.partner = { brand: deal.brand };
      spec.clean = true;
    } else applyDeal(spec, deal);
    if (spec.source) spec.source.visuals = source;
    if (!await hasUsableFootage(spec)) throw new UserError(FOOTAGE_REQUIRED);
    return palette ? applyBrandPalette(spec, palette) : spec;
  };
  const [existing] = await db()`select id from videos where plan_id = ${planId} and market = ${market} and post_index = ${index} and owner_id = ${owner}`;
  if (!existing) {
    const id = randomUUID();
    const spec = await build();
    const created = await db().begin(async (tx) => {
      const [row] = await tx`insert into videos (id, owner_id, song_id, plan_id, market, post_index, template)
        values (${id}, ${owner}, ${song.songId}, ${planId}, ${market}, ${index}, ${post.template})
        on conflict (plan_id, market, post_index) where plan_id is not null do nothing returning id`;
      if (!row) return false;
      await tx`insert into video_versions (video_id, version, spec) values (${id}, 1, ${tx.json(spec as never)})`;
      return true;
    });
    return created ? getVideo(owner, id) : videoForPost(owner, planId, market, index);
  }
  const v = await getVideo(owner, existing.id, true);
  if (!v) return v;
  // A moved hook (new audio window) or a new look rebuilds the video; text-only plan edits do too.
  const sameHook = Math.abs(v.spec.song.start - song.hook.start) < 0.01 && Math.abs(v.spec.song.end - Math.min(song.hook.end, song.durationSec)) < 0.01;
  // Footage a teammate applied by hand (uploaded AI footage) is kept: new product shots never replace it.
  const handFootage = !!(v.spec.source as { aiFootage?: boolean } | undefined)?.aiFootage;
  const sameSource = handFootage || v.spec.source?.visuals === source || v.spec.source?.visuals === source.replace(/^lines4:/, "lines3:");
  const samePost = matchesPost(v.spec, post) && v.spec.source?.look === direction?.id && sameHook && sameSource && await hasUsableFootage(v.spec);
  if (samePost && (!palette || palette.every((color, i) => color === v.spec.brandPalette?.[i]))) return v;
  // Changing only the palette keeps edited text, scenes, and narration intact.
  const updated = samePost && palette ? applyBrandPalette(v.spec, palette) : await build();
  const saved = await saveVideoVersion(owner, v.videoId, v.version, updated);
  return saved ? getVideo(owner, v.videoId) : videoForPost(owner, planId, market, index);
}

export async function saveVideoVersion(owner: string, id: string, expected: number, spec: VideoSpec) {
  if (!await hasUsableFootage(spec)) throw new UserError(FOOTAGE_REQUIRED);
  const version = expected + 1;
  return db().begin(async (tx) => {
    const [row] = await tx`update videos set current_version = ${version}, template = ${spec.template},
      status = case when status in ('queued','rendering') then status else 'draft' end, error = null
      where id = ${id} and owner_id = ${owner} and current_version = ${expected} returning id`;
    if (!row) return false;
    await tx`insert into video_versions (video_id, version, spec) values (${id}, ${version}, ${tx.json({ ...spec, version } as never)})`;
    return true;
  });
}

export async function getVideo(owner: string, id: string, includeIncomplete = false) {
  if (!isId(id)) return null;
  const [v] = await db()`select v.*, vv.spec from videos v join video_versions vv on vv.video_id = v.id and vv.version = v.current_version where v.id = ${id} and v.owner_id = ${owner}`;
  if (!v) return null;
  const spec = v.spec as VideoSpec;
  if (!includeIncomplete && !await hasUsableFootage(spec)) return null;
  return {
    videoId: v.id as string, planId: v.plan_id as string, market: v.market as string, index: v.post_index as number, template: v.template as string,
    status: v.status as string, error: v.error as string | null, version: v.current_version as number,
    renderedVersion: v.rendered_version as number | null, file: v.file as string | null,
    spec, ...videoAudioLinks(spec),
  };
}

export async function listVideos(owner: string, planId?: string) {
  const rows = planId && isId(planId)
    ? await db()`select v.id from videos v where owner_id = ${owner} and plan_id = ${planId} order by created_at`
    : await db()`select v.id from videos v where owner_id = ${owner} order by created_at desc limit 60`;
  return (await Promise.all(rows.map((r) => getVideo(owner, r.id)))).filter((v) => v && v.market in MARKETS);
}

export function videoAudioLinks(spec: VideoSpec, ttlSec = 6 * 3600, base?: string) {
  return {
    audioUrl: signedLink("audio", spec.song.songId, ttlSec, base),
    // Small file with only this video's section, for instant previews (the full song is for renders).
    previewAudioUrl: `${signedLink("audio", spec.song.songId, ttlSec, base)}&from=${spec.song.start}&to=${spec.song.end}`,
    voiceoverUrl: spec.voiceover && signedLink("voiceover", spec.voiceover.hash, ttlSec, base),
  };
}

// Brand deal: product card in the body, "paid partnership" tag throughout, brand CTA on the end card.
const dealKey = (d?: Deal) => (d ? createHash("sha1").update(JSON.stringify([d.brand, d.product, d.cta, d.image])).digest("hex").slice(0, 8) : "none");

export async function requireOfferForVideo(owner: string, video: { planId: string; spec: VideoSpec }) {
  const plan = video.planId ? await getPlan(owner, video.planId) : null;
  if (!plan?.deal || !plan.offerAccepted) throw new OfferRequired();
  if (video.spec.source?.visuals?.split(":").at(-2) !== dealKey(plan.deal))
    throw new UserError("Build the video for the accepted offer first.");
}

function applyDeal(spec: VideoSpec, d: Deal) {
  spec.partner = { brand: d.brand };
  const body = spec.scenes.find((sc) => sc.role === "body");
  if (body) body.layers.push({ id: "s2.product", type: "product", image: d.image, brand: d.brand, product: d.product });
  for (const sc of spec.scenes) for (const l of sc.layers) if (l.type === "endcard" && d.cta) l.cta = d.cta;
}
