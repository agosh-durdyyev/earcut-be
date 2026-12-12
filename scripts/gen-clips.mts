// Generate test clips for the Clips feature with Higgsfield (Seedance 2.5, text to video).
// Billable: 6 clips x 5 s at the 480p draft rate (about $0.12 per second, ~$3.50 in total).
// Run: npx tsx --env-file-if-exists=.env.local scripts/gen-clips.mts [outDir]
// Needs HF_CREDENTIALS=key-id:key-secret in .env.local (git-ignored). The value is never printed.
import { config, higgsfield } from "@higgsfield/client/v2";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// Also accept HIGGSFIELDAPI_KEY from .env (written as "NAME = value").
if (!process.env.HF_CREDENTIALS) {
  const line = (await readFile(".env", "utf8").catch(() => "")).split(/\r?\n/).find((l) => /^\s*HIGGSFIELDAPI_KEY\s*=/.test(l));
  if (line) process.env.HF_CREDENTIALS = line.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");
}
if (!process.env.HF_CREDENTIALS?.includes(":")) {
  console.error("HF_CREDENTIALS is missing. Add HF_CREDENTIALS=key-id:key-secret to earcut-be/.env.local");
  process.exit(1);
}
config({ credentials: process.env.HF_CREDENTIALS });

const out = process.argv[2] ?? join(homedir(), "Desktop", "earcut-test-clips");
// No identifiable people: AI likeness is only allowed for Global Records artists.
const shots: [string, string][] = [
  ["night-drive", "Vertical shot from inside a car at night, city lights streaking past the windshield, rain drops, neon reflections, cinematic, shallow depth of field, no people"],
  ["ocean-dawn", "Vertical slow-motion waves rolling onto a dark sand beach at dawn, soft pink and gold light, mist, dreamy film look, no people"],
  ["stage-lights", "Vertical view of an empty concert stage, haze and moving beam lights sweeping toward the camera, strobes, high energy, no faces"],
  ["neon-window", "Vertical close-up of rain running down a window with blurred pink and blue neon signs behind it, moody, slow"],
  ["vhs-street", "Vertical handheld shot of an empty city street at dusk, 90s camcorder look, warm streetlights flickering on, nostalgic"],
  ["smoke-bw", "Vertical black and white shot of thick smoke swirling in a single hard spotlight on a dark stage, dramatic, poster-like"],
];

await mkdir(out, { recursive: true });
const results = await Promise.allSettled(shots.map(async ([name, prompt]) => {
  const res = await higgsfield.subscribe("bytedance/seedance-2.5/text-to-video", {
    input: { prompt, duration: 5, resolution: "480p", aspect_ratio: "9:16", output_format: "mp4", generate_audio: false, draft: true },
    withPolling: true,
  });
  if (res.status !== "completed" || !res.video?.url) throw new Error(`${res.status === "nsfw" ? "blocked by moderation" : res.status} (request ${res.request_id})`);
  const file = join(out, `${name}.mp4`);
  const dl = await fetch(res.video.url);
  if (!dl.ok) throw new Error(`download failed: HTTP ${dl.status}`);
  await writeFile(file, Buffer.from(await dl.arrayBuffer()));
  return { name, file, url: res.video.url };
}));

let ok = 0;
results.forEach((r, i) => {
  if (r.status === "fulfilled") { ok++; console.log(`OK   ${r.value.name}: ${r.value.file}`); }
  else console.log(`FAIL ${shots[i][0]}: ${(r.reason as Error).message}`);
});
console.log(`${ok}/${shots.length} clips generated`);
process.exit(ok ? 0 : 1);
