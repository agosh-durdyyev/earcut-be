import { createHash } from "node:crypto";
import { fal } from "@fal-ai/client";
import { db } from "./db.js";
import { localizeFootage } from "./footage.js";
import { aiShotsConfigured, checkAiShot } from "./aishots.js";
import type { Deal } from "./deal.js";

// Product shots: short, smooth "TV ad" clips animated from the brand's own product photo (Veo 3.1 Fast
// image-to-video on fal). Made once per product photo and reused by every video of the deal, where they
// replace two beat-aligned cuts in the body. Billable: 2 x 6 s at ~$0.10/s = ~$1.20 per product.

export const PRODUCT_MODEL = "fal-ai/veo3.1/fast/image-to-video";
const SECONDS = 6;
export type ProductShot = { src: string; duration: number };
export type ProductShotsState = { state: "running" | "done" | "failed"; done: number; total: number; error?: string };

const MOVES = [
  "Smooth slow orbit around the product on a motorised gimbal, a subtle soft highlight glides along its surface, glossy reflections, no lens flare",
  "Slow cinematic push-in from a medium shot to a close macro of the product, gentle rack focus, warm rim light, a few floating dust particles in the light",
];
const NEGATIVE = "lens flare, light burst, text, captions, logos changing, warped product, melted shape, extra objects, hands, people, faces, watermark, flicker, jitter, fast motion, low quality";

function prompt(deal: Deal, move: string) {
  return [
    `Premium commercial product shot of ${deal.product} by ${deal.brand}.`,
    "The product from the image stays exactly the same: same shape, colours, materials and label.",
    `${move}.`,
    "Elegant studio lighting, shallow depth of field, clean background, high-end beauty and tech ad look.",
    "Vertical 9:16, product centred, buttery smooth steady camera, one continuous take, realistic physics.",
  ].join(" ");
}

export const productKey = (d: Deal) => createHash("sha1").update(JSON.stringify([d.image, d.product, d.brand, 3])).digest("hex").slice(0, 16);

export async function getProductShots(deal?: Deal): Promise<{ state?: ProductShotsState; shots: ProductShot[] }> {
  if (!deal?.image) return { shots: [] };
  const [row] = await db()`select state, shots from product_shots where key = ${productKey(deal)}`;
  return { state: row?.state ?? undefined, shots: (row?.shots as ProductShot[] | null) ?? [] };
}

// Claims the product and generates in the background. Returns false when shots exist or are being made.
export async function startProductShots(deal?: Deal) {
  if (!deal?.image || !aiShotsConfigured()) return false;
  const key = productKey(deal);
  const total = MOVES.length;
  const state: ProductShotsState = { state: "running", done: 0, total };
  const [claimed] = await db()`insert into product_shots (key, state, shots, updated_at) values (${key}, ${db().json(state as never)}, '[]', now())
    on conflict (key) do update set state = excluded.state, shots = '[]', updated_at = now()
      where (product_shots.state->>'state' = 'failed' and product_shots.updated_at < now() - interval '10 minutes')
         or (product_shots.state->>'state' = 'running' and product_shots.updated_at < now() - interval '15 minutes')
    returning key`;
  if (!claimed) return false;
  void generate(deal, key, total);
  return true;
}

async function generate(deal: Deal, key: string, total: number) {
  let done = 0;
  try {
    const results = await Promise.all(MOVES.map(async (move): Promise<ProductShot | null> => {
      let stage = "generate";
      try {
        const r = await fal.subscribe(PRODUCT_MODEL, { input: {
          prompt: prompt(deal, move), negative_prompt: NEGATIVE, image_url: deal.image!, aspect_ratio: "9:16",
          duration: `${SECONDS}s`, resolution: "720p", generate_audio: false,
        } as never });
        const url = (r.data as { video?: { url?: string } }).video?.url;
        if (!url) throw new Error("no video returned");
        stage = "save";
        const [local] = await localizeFootage([{ src: url }]);
        stage = "check";
        return { src: local.src, duration: await checkAiShot(local.src) };
      } catch (err) {
        const e = err as Error & { status?: number; body?: unknown };
        console.warn(`product shot failed at ${stage}:`, e.status ?? "", e.message, JSON.stringify(e.body ?? "").slice(0, 400));
        return null;
      } finally {
        done++;
        await db()`update product_shots set state = ${db().json({ state: "running", done, total } as never)}, updated_at = now() where key = ${key}`.catch(() => {});
      }
    }));
    const shots = results.filter((s): s is ProductShot => s !== null);
    if (!shots.length) throw new Error("no usable product shot was made");
    await db()`update product_shots set state = ${db().json({ state: "done", done: total, total } as never)}, shots = ${db().json(shots as never)}, updated_at = now() where key = ${key}`;
  } catch (err) {
    await db()`update product_shots set state = ${db().json({ state: "failed", done, total, error: (err as Error).message.slice(0, 200) } as never)}, updated_at = now() where key = ${key}`.catch(() => {});
  }
}

// Put the product shots on two body moments (after the opening, before the end card). Each one spans two
// beat-aligned cuts (about 3 s) so the smooth camera move reads; the cut grid stays on the beat.
export function placeProductShots<T extends { src: string; from: number; to: number; offset: number }>(cuts: T[], shots: ProductShot[], bodyStart: number, bodyEnd: number) {
  if (!shots.length || cuts.length < 3) return cuts;
  const inBody = (c: T) => c.from >= bodyStart - 0.01 && c.to <= bodyEnd + 0.01;
  const body = cuts.flatMap((c, i) => (inBody(c) ? [i] : []));
  if (!body.length) return cuts;
  const picks = [...new Set([body[0], body[Math.max(0, body.length - 3)]])];
  const out: T[] = [];
  let n = 0;
  for (let i = 0; i < cuts.length; i++) {
    const cut = { ...cuts[i] };
    if (picks.includes(i) && n < shots.length) {
      const shot = shots[n % shots.length];
      const next = cuts[i + 1];
      const merged = next && inBody(next) && !picks.includes(i + 1) && shot.duration >= next.to - cut.from + 0.1;
      const to = merged ? next.to : cut.to;
      if (shot.duration >= to - cut.from + 0.1) {
        out.push({ ...cut, src: shot.src, to, sourceDuration: shot.duration, offset: Math.round(Math.min(0.5, shot.duration - (to - cut.from) - 0.05) * 100) / 100 });
        n++;
        if (merged) i++;
        continue;
      }
    }
    out.push(cut);
  }
  return out;
}
