// "INNA - Cola Song (feat. J Balvin) | Official Music Video" -> "Cola Song (feat. J Balvin)" (same rules as the renderer's cleanTitle).
export function tidyTitle(raw: string | null, artist?: string | null): string | null {
  if (!raw) return raw;
  let t = raw.replace(/\s*[|｜].*$/, "").replace(/\s*[([](?:official|lyric|audio|video|visuali[sz]er|4k|hd|hq|clip oficial|videoclip)[^)\]]*[)\]]/gi, "").trim();
  if (artist) t = t.replace(new RegExp(`^${artist.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[-–—:]\\s*`, "i"), "");
  return t || raw;
}
