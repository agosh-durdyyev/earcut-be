// Shared production constraints for generated b-roll. Grade and advertising artwork
// are added in the compositor, rather than asking a video model to redraw them.
export type PlannedShot = { subject: string; action: string; camera?: string; lens?: string; light?: string; mood?: string };

export const REALISM_DIRECTION = `Capture photorealistic live-action b-roll with natural textures, consistent geometry, stable exposure and a fixed focal length. Show one simple subject and one subtle, continuous action. Keep the camera locked off or moving very slowly in one direction. Maintain the same objects, proportions, materials and lighting throughout the take. Motion follows gravity and real-world inertia. Compose for vertical 9:16 with the subject inside the central area and room for captions. Deliver clean, neutrally graded footage; colour grading is added in editing. Any people are distant, unidentifiable background figures, without visible lip movement or detailed hand interactions. Brand artwork, product packaging, logos and all lettering are supplied separately in editing; the generated scene is only the surrounding environment.`;

export const REALISM_NEGATIVE = "text, captions, subtitles, lettering, logos, watermarks, product packaging, celebrity, identifiable face, talking face, detailed hands, extra fingers, extra limbs, distorted anatomy, morphing objects, disappearing objects, warped geometry, floating objects, impossible physics, flicker, strobing, exposure pumping, focus hunting, camera shake, whip pan, fast orbit, jump cuts, excessive motion blur, plastic skin, CGI, cartoon, oversharpening";

const PALETTE: Record<string, string> = {
  film: "warm practical light and restrained natural colours",
  teal_orange: "cool surroundings with warm practical light",
  vivid: "clear daylight and naturally colourful surroundings",
  dream: "soft daylight and gentle background separation",
  natural: "soft available light and neutral colour",
  vhs: "warm available light and an everyday setting",
  bw: "directional light and clear separation between subject and background",
};

export function realisticShotPrompt(shot: PlannedShot, grade = "natural", world?: string) {
  return [
    `Subject: ${shot.subject}.`,
    `Action: ${shot.action}.`,
    `Camera: ${shot.camera ?? "locked-off tripod"}. Lens: ${shot.lens ?? "35mm lens, moderate depth of field, fixed focus"}.`,
    `Lighting: ${shot.light ?? "soft natural light"}.`,
    world ? `Continuity: ${world}.` : "",
    shot.mood ? `Mood: ${shot.mood}.` : "",
    `Palette: ${PALETTE[grade] ?? PALETTE.natural}.`,
    REALISM_DIRECTION,
  ].filter(Boolean).join(" ");
}

// Promise.all preserves the director's order even when providers finish out of
// order. Progress distinguishes completed requests from usable shots.
export async function generateOrderedShots<T, R>(
  planned: T[], generate: (shot: T, index: number) => Promise<R>,
  onProgress: (progress: { done: number; generated: number; failed: number }) => Promise<void>,
): Promise<{ shots: R[]; failed: number }> {
  let done = 0, generated = 0, failed = 0;
  let updates = Promise.resolve();
  const results = await Promise.all(planned.map(async (shot, index) => {
    try {
      const result = await generate(shot, index);
      generated++;
      return result;
    } catch (error) {
      failed++;
      console.warn(`ai shot ${index + 1} failed:`, (error as Error).message);
      return undefined;
    } finally {
      done++;
      // Capture the counters before awaiting; persistence failures must not
      // turn a successfully generated shot into a failed one.
      const progress = { done, generated, failed };
      updates = updates.then(() => onProgress(progress)).catch(() => undefined);
      await updates;
    }
  }));
  return { shots: results.filter((result): result is Awaited<R> => result !== undefined), failed };
}
