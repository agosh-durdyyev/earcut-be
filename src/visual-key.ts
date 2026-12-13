import { createHash } from "node:crypto";

export function visualKey(song: {
  video?: { src: string; duration: number };
  aiShots?: { src: string; duration: number; line?: string }[];
}, background?: string) {
  const selected = song.video ? { video: song.video } : background === "ai" ? { shots: song.aiShots ?? [] } : { background };
  return `quality1:${createHash("sha256").update(JSON.stringify(selected)).digest("hex").slice(0, 20)}`;
}
