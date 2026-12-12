// Generate test clips for the Clips feature with Higgsfield (Seedance 2.5, text to video).
// Billable: 6 clips x 5 s at the 480p draft rate (about $0.12 per second, ~$3.50 in total).
// Run: npx tsx --env-file-if-exists=.env.local scripts/gen-clips.mts [outDir]
// Needs HF_CREDENTIALS=key-id:key-secret in .env.local (git-ignored). The value is never printed.
import { config, higgsfield } from "@higgsfield/client/v2";
import { shotPrompt, type Shot } from "../src/genclip.ts";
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
// No identifiable people: AI likeness is only allowed for Global Records artists. Prompts are built shot by shot (see src/genclip.ts).
const shots: [string, string][] = ([
  ["night-drive", { subject: "Rain-streaked windshield of a car driving through a city at night", action: "neon signs and streetlights streaking past", camera: "locked-off from the passenger seat, gentle sway", lens: "24mm lens, background bokeh", light: "neon pink and cyan reflections", mood: "restless, late night" }, "teal_orange"],
  ["ocean-dawn", { subject: "Ocean waves rolling onto a dark sand beach", action: "foam spreading slowly toward the camera", camera: "low angle, slow dolly forward", light: "first light of dawn, pink and gold sky", mood: "calm, hopeful" }, "dream"],
  ["stage-lights", { subject: "An empty concert stage filled with haze", action: "beam lights sweeping toward the camera and strobing on the beat", camera: "slow crane up from the barrier", lens: "wide 18mm lens", light: "white and violet beams, backlit haze", mood: "euphoric, about to drop" }, "vivid"],
  ["neon-window", { subject: "Rain running down a window, blurred neon signs behind it", action: "drops merging and sliding down", camera: "static macro close-up, slow focus pull", lens: "100mm macro", light: "pink and blue neon glow", mood: "melancholic" }, "film"],
  ["vhs-street", { subject: "An empty city street at dusk", action: "streetlights flickering on one by one", camera: "handheld walk forward", lens: "camcorder zoom lens", light: "warm sodium streetlights, blue hour sky", mood: "nostalgic" }, "vhs"],
  ["smoke-bw", { subject: "Thick smoke swirling on a dark stage", action: "rising through a single hard spotlight", camera: "slow orbit around the light beam", lens: "50mm lens", light: "one hard top light, deep shadows", mood: "dramatic, poster-like" }, "bw"],
] as [string, Shot, string][]).map(([name, shot, grade]) => [name, shotPrompt(shot, grade)]);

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
