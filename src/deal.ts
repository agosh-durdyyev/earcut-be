import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

// A brand deal attached to a plan: the brand's product shows in the videos, captions disclose the partnership.

const PUBLIC_URL = process.env.PUBLIC_API_URL ?? "https://api.earcut.com";
export const DEAL_DIR = join(process.env.UPLOAD_DIR ?? join(process.cwd(), "uploads"), "deals");
export const dealImageUrl = (name: string) => `${PUBLIC_URL}/media/deal/${name}`;
export const isDealImageName = (n: string) => /^[0-9a-f-]{36}\.(png|jpg|webp)$/.test(n);

export const DealSchema = z.object({
  brand: z.string().trim().min(1).max(80),
  product: z.string().trim().min(1).max(120),
  brief: z.string().trim().max(600).default(""),
  cta: z.string().trim().max(60).default(""),
  image: z.string().url().max(300).refine((u) => u.startsWith(`${PUBLIC_URL}/media/deal/`), "upload the image first").optional(),
});
export type Deal = z.infer<typeof DealSchema>;

const TYPES: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
export async function saveDealImage(file: File): Promise<string> {
  const ext = TYPES[file.type];
  if (!ext) throw new Error("Use a PNG, JPG or WebP image.");
  if (file.size > 8 * 1024 * 1024) throw new Error("Images can be up to 8 MB.");
  await mkdir(DEAL_DIR, { recursive: true });
  const name = `${randomUUID()}.${ext}`;
  await writeFile(join(DEAL_DIR, name), Buffer.from(await file.arrayBuffer()));
  return dealImageUrl(name);
}

// For the planner: how to weave the partnership into hooks and captions honestly.
export const dealContext = (d: Deal) => [
  `<brand_deal>Brand: ${d.brand}. Product: ${d.product}.${d.brief ? ` Brief: ${d.brief}` : ""}${d.cta ? ` Call to action: ${d.cta}` : ""}</brand_deal>`,
  "This campaign is a paid partnership. In most posts, connect the song to the product naturally (a moment, a feeling, a use), never like a TV ad, and never claim things the brief doesn't say.",
  "Every caption must disclose the partnership (end it with #ad, or #reclama in Romanian posts). Keep the song the hero.",
].join("\n");
