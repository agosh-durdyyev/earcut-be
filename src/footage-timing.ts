export type TimedCut = { src: string; from: number; to: number; offset: number; sourceDuration?: number };

// Spend whole source frames, so rounding a trim in the 30fps compositor can
// never request a frame past the source's end. Split long holds into safe cuts.
export function fitSource<T extends TimedCut>(cut: T, fps = 30): T[] {
  if (cut.sourceDuration === undefined) return [cut]; // legacy specs lack metadata
  if (!Number.isFinite(cut.sourceDuration) || cut.sourceDuration < 1 / fps) throw new Error("clip has no usable frames");
  const sourceFrames = Math.floor(cut.sourceDuration * fps);
  const firstFrame = Math.round(cut.from * fps), lastFrame = Math.round(cut.to * fps);
  if (lastFrame <= firstFrame) return [];
  const result: T[] = [];
  let at = firstFrame;
  let offset = Math.min(Math.max(0, Math.round(cut.offset * fps)), Math.max(0, sourceFrames - Math.min(lastFrame - at, sourceFrames)));
  while (at < lastFrame) {
    const end = Math.min(lastFrame, at + sourceFrames - offset);
    result.push({ ...cut, from: at / fps, to: end / fps, offset: offset / fps });
    at = end;
    offset = 0;
  }
  return result;
}

export function assertSourceFits(cut: TimedCut, fps = 30) {
  if (cut.sourceDuration === undefined) return;
  const length = Math.round(cut.to * fps) - Math.round(cut.from * fps);
  if (!Number.isFinite(cut.sourceDuration) || Math.round(cut.offset * fps) + length > Math.floor(cut.sourceDuration * fps)) {
    throw new Error("this cut runs past the end of its clip; shorten it or choose a longer clip");
  }
}
