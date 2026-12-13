// AI b-roll for videos: ElevenLabs Flows video (Seedance 2.5 / Veo 3.1) with structured, cinematographer-style prompts.
// Billable per generation; failed generations are not charged (ElevenLabs docs).
import { realisticShotPrompt } from "./shot-quality.js";

const BASE = "https://api.elevenlabs.io/v1/flows/video";

// Higgsfield-style prompting: one subject, one action, one camera move, a lens, light and a film look.
export type Shot = { subject: string; action: string; camera?: string; lens?: string; light?: string; mood?: string };
export function shotPrompt(shot: Shot, grade = "film"): string {
  return realisticShotPrompt(shot, grade);
}

type Gen = { id: string; status: "pending" | "generating" | "completed" | "failed"; content_url?: string; error_message?: string; failure_reason?: string };

export async function generateClip(prompt: string, opts: { model?: string; seconds?: number; resolution?: string } = {}): Promise<string> {
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) throw new Error("ELEVENLABS_API_KEY is not set");
  const headers = { "xi-api-key": key, "content-type": "application/json" };
  const create = await fetch(BASE, {
    method: "POST", headers,
    body: JSON.stringify({ model_id: opts.model ?? "bytedance-seedance-v2.5", prompt, aspect_ratio: "9:16", duration_secs: opts.seconds ?? 5, resolution: opts.resolution ?? "720p", generate_audio: false }),
  });
  if (!create.ok) throw new Error(`create failed: HTTP ${create.status} ${(await create.text()).slice(0, 300)}`);
  const { id } = (await create.json()) as Gen;
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    const res = await fetch(`${BASE}/${id}`, { headers });
    if (!res.ok) continue;
    const g = (await res.json()) as Gen;
    if (g.status === "completed" && g.content_url) return g.content_url;
    if (g.status === "failed") throw new Error(`${g.failure_reason ?? "failed"}: ${g.error_message ?? ""}`.trim());
  }
  throw new Error("timed out after 10 minutes");
}
