import { z } from "zod";
import { footageFor, localizeFootage, clipUrl } from "./footage.js";
import { UserError } from "./store.js";
import type { Direction } from "./look.js";
import type { FootageCut, VideoSpec } from "./video.js";
import { assertSourceFits } from "./footage-timing.js";

// Sequence edits on a video: where the hook scene ends and the end card starts, and the footage cuts
// (move a cut, remove one, swap a clip for another from the plan's shot list). Saved as a new version.

export const sequencePatch = z.object({
  version: z.number().int().min(1),
  hookEnd: z.number().optional(),
  endStart: z.number().optional(),
  cuts: z.array(z.object({ from: z.number(), to: z.number(), src: z.string().max(500), offset: z.number().min(0).max(600) })).max(60).optional(),
  swap: z.number().int().min(0).optional(), // index of a cut to give a different clip
});

const round = (t: number) => Math.round(t * 1000) / 1000;

export async function editSequence(spec: VideoSpec, patch: z.infer<typeof sequencePatch>, direction?: Direction): Promise<VideoSpec> {
  const len = round(spec.song.end - spec.song.start);
  const next: VideoSpec = structuredClone(spec);

  if (patch.hookEnd !== undefined || patch.endStart !== undefined) {
    const [hook, body, end] = [next.scenes.find((s) => s.role === "hook"), next.scenes.find((s) => s.role === "body"), next.scenes.find((s) => s.role === "end")];
    if (!hook || !body || !end) throw new UserError("this video has no hook / body / end scenes to move");
    const hookEnd = round(patch.hookEnd ?? hook.end), endStart = round(patch.endStart ?? end.start);
    if (hookEnd < 1 || endStart - hookEnd < 1 || len - endStart < 1) throw new UserError("each scene needs at least 1 second");
    hook.end = hookEnd; body.start = hookEnd; body.end = endStart; end.start = endStart; end.end = len;
  }

  if (patch.cuts) {
    const allowed = new Map((spec.footage ?? []).map((c) => [c.src, c.sourceDuration]));
    const cuts = patch.cuts.map((c) => ({ from: round(c.from), to: round(c.to), src: c.src, offset: round(c.offset), sourceDuration: allowed.get(c.src) }));
    if (!cuts.length) throw new UserError("keep at least one cut");
    if (cuts[0].from !== 0 || Math.abs(cuts.at(-1)!.to - len) > 0.01) throw new UserError("cuts must cover the whole video");
    for (const [i, c] of cuts.entries()) {
      if (!allowed.has(c.src)) throw new UserError("cuts can only use this video's clips");
      if (c.to - c.from < 0.3) throw new UserError("each cut needs at least 0.3 seconds");
      if (i > 0 && Math.abs(c.from - cuts[i - 1].to) > 0.001) throw new UserError("cuts must follow each other without gaps");
    }
    cuts[cuts.length - 1].to = len;
    for (const cut of cuts) {
      try { assertSourceFits(cut, spec.format.fps); }
      catch (error) { throw new UserError((error as Error).message); }
    }
    next.footage = cuts;
  }

  if (patch.swap !== undefined) {
    const cuts = next.footage;
    const cut = cuts?.[patch.swap];
    if (!cuts || !cut) throw new UserError("no such cut");
    if (!direction?.shots.length) throw new UserError("this plan has no shot list to pick clips from");
    const used = new Set(cuts.map((c) => c.src));
    const span = cut.to - cut.from;
    const pool = (await footageFor(direction.shots)).flat().filter((c) => !used.has(clipUrl(c.src)) && !used.has(c.src) && Math.floor(c.duration * spec.format.fps) >= Math.round(cut.to * spec.format.fps) - Math.round(cut.from * spec.format.fps));
    if (!pool.length) throw new UserError("no other clips found for this plan's shots");
    const clip = pool[Math.floor(Math.random() * pool.length)];
    const [local] = await localizeFootage([{ src: clip.src }]);
    cuts[patch.swap] = { ...cut, src: local.src, sourceDuration: clip.duration, offset: round(Math.random() * Math.max(0, clip.duration - span - 0.5)) } satisfies FootageCut;
    next.credits = [...(next.credits ?? []).filter((c) => c.page !== clip.page), { author: clip.author, page: clip.page }];
  }
  return next;
}
