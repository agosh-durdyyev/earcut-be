import { z } from "zod";
import { UserError } from "./store.js";
import type { VideoSpec } from "./video.js";

export const videoTextPatch = z.object({
  version: z.number().int().positive(),
  edits: z.array(z.object({ key: z.string().max(180), text: z.string().trim().min(1).max(500) })).min(1).max(100),
});

export function editVideoText(spec: VideoSpec, edits: z.infer<typeof videoTextPatch>["edits"]) {
  const pending = new Map(edits.map(({ key, text }) => [key, text]));
  if (pending.size !== edits.length) throw new UserError("Each text field can be edited once per save.");
  const next = structuredClone(spec);
  let changed = false;
  for (const scene of next.scenes) {
    for (const layer of scene.layers) {
      const read = (field: string, current: string) => {
        const key = `${scene.id}/${layer.id}/${field}`;
        const replacement = pending.get(key);
        if (replacement === undefined) return current;
        pending.delete(key);
        changed ||= replacement !== current;
        return replacement;
      };
      switch (layer.type) {
        case "text": layer.text = read("text", layer.text); break;
        case "reply":
          layer.username = read("username", layer.username);
          layer.comment = read("comment", layer.comment);
          break;
        case "lyrics":
          layer.lines.forEach((line, i) => { line.text = read(`line-${i}`, line.text); });
          break;
        case "endcard":
          layer.title = read("title", layer.title);
          layer.artist = read("artist", layer.artist);
          layer.cta = read("cta", layer.cta);
          break;
      }
    }
  }
  if (pending.size) throw new UserError("One or more text fields are unavailable on this video.");
  return changed ? next : spec;
}
