// AI b-roll for videos: ElevenLabs Flows video (Seedance 2.5 / Veo 3.1) with structured, cinematographer-style prompts.
// Billable per generation; failed generations are not charged (ElevenLabs docs).

const BASE = "https://api.elevenlabs.io/v1/flows/video";

// Higgsfield-style prompting: one subject, one action, one camera move, a lens, light and a film look.
export type Shot = { subject: string; action: string; camera?: string; lens?: string; light?: string; mood?: string };
const GRADE_STYLE: Record<string, string> = {
  film: "35mm film, soft grain, warm highlights, muted blacks",
  teal_orange: "teal and orange grade, cinematic contrast",
  vivid: "saturated colours, punchy contrast, music video look",
  dream: "pastel tones, soft bloom, hazy light",
  natural: "natural colour, handheld phone footage feel",
  vhs: "90s camcorder look, slight colour bleed, soft focus",
  bw: "high contrast black and white, deep shadows",
};
export function shotPrompt(shot: Shot, grade = "film"): string {
  return [
    `${shot.subject}, ${shot.action}.`,
    `Camera: ${shot.camera ?? "slow push-in"}, ${shot.lens ?? "35mm lens, shallow depth of field"}.`,
    `Light: ${shot.light ?? "soft natural light"}.`,
    shot.mood ? `Mood: ${shot.mood}.` : "",
    `Style: ${GRADE_STYLE[grade] ?? GRADE_STYLE.film}, vertical 9:16 composition with the subject centred.`,
    "One continuous shot, realistic physics, smooth motion. No text, no logos, no watermarks, no recognisable people or faces.",
  ].filter(Boolean).join(" ");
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
