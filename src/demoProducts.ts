import { copyFile, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { DEAL_DIR, dealImageUrl } from "./deal.js";

// Product photos for the demo brand's offers (fictional products, AI-generated with nano-banana on fal; see CREDITS.md).
// They ship in assets/demo-products and are copied into the deal-image folder under fixed names, so they're served
// at /media/deal/ like an uploaded photo and pass DealSchema's image check.
const DEMO_PRODUCTS = {
  "Fizz & Co": ["fizz-lime.jpg", "97de279c-8e51-4fa9-8b54-2de9679aa3d3.jpg"],
  Nordwind: ["nordwind-pulse.jpg", "6afba8fd-d5e2-476e-9041-dafb64589d6f.jpg"],
  Lumen: ["lumen-x.jpg", "6b1da495-d6fb-40fb-8e7e-1caf4e9bff3a.jpg"],
  Velour: ["velour-coral.jpg", "716a3b07-9ddf-4eba-bdef-bc143158a9a9.jpg"],
  // Digital products: the app or ticket shown on a phone screen.
  "Sunline Festival": ["sunline-pass.jpg", "d0a46815-fd00-4f92-beb8-b777fdd0bca0.jpg"],
  Ride: ["ride-scooter.jpg", "5b4f92f8-310b-45ff-908f-4d5fd86f20d9.jpg"],
  "Pocket Studio": ["pocket-studio.jpg", "1627f817-56e8-4bcb-ac98-24580d469178.jpg"],
} as const satisfies Record<string, readonly [string, string]>;

const ASSETS = join(process.cwd(), "assets", "demo-products");

// The served URL of a demo brand's product photo, copying it into place the first time. Undefined if there's none.
export async function demoProductImage(brand: string): Promise<string | undefined> {
  const entry = (DEMO_PRODUCTS as Record<string, readonly [string, string]>)[brand];
  if (!entry) return undefined;
  const [asset, name] = entry;
  const target = join(DEAL_DIR, name);
  if (!(await stat(target).catch(() => null))) {
    await mkdir(DEAL_DIR, { recursive: true });
    await copyFile(join(ASSETS, asset), target).catch(() => undefined);
    if (!(await stat(target).catch(() => null))) return undefined;
  }
  return dealImageUrl(name);
}
