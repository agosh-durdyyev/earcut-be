export type ProbeResult = {
  streams?: { width?: number; height?: number; codec_name?: string; duration?: string }[];
  format?: { duration?: string };
};

// Technical checks only: passing these checks does not approve visual realism.
export function validateGeneratedMedia(probe: ProbeResult) {
  const stream = probe.streams?.[0];
  if (!stream || stream.codec_name !== "h264") throw new Error("generated shot is not browser-compatible H.264 video");
  const width = stream.width ?? 0, height = stream.height ?? 0;
  if (width < 1080 || height < 1920 || Math.abs(width / height - 9 / 16) > 0.01) {
    throw new Error("generated shot did not meet the requested 1080p portrait format");
  }
  const durations = [Number(stream.duration), Number(probe.format?.duration)].filter((value) => Number.isFinite(value) && value > 0);
  const duration = Math.min(...durations);
  if (!durations.length || duration < 3.5) throw new Error("generated shot is missing or shorter than the requested take");
  return { width, height, duration };
}
