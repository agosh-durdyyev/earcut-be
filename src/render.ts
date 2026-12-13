import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { db } from "./db.js";
import { getVideo, requireOfferForVideo, videoAudioLinks } from "./video.js";

// Server-side MP4 rendering with Remotion. The composition is the same bundle the dashboard ships
// (app.earcut.com/remotion/), so preview and render are pixel-identical.
// Renders run one at a time in-process; restarts re-queue anything that was mid-render.

const SERVE_URL = process.env.REMOTION_SERVE_URL ?? "https://app.earcut.com/remotion/";
const OUT_DIR = path.resolve(process.env.UPLOAD_DIR ?? "uploads", "renders");
const PORT = process.env.PORT ?? "8787";
const CONCURRENCY = Number(process.env.RENDER_CONCURRENCY ?? 2);

const queue: string[] = [];
let running = false;
const progress = new Map<string, number>();

export const renderProgress = (id: string) => progress.get(id);

export async function enqueueRender(owner: string, videoId: string) {
  const v = await getVideo(owner, videoId);
  if (!v) return null;
  await requireOfferForVideo(owner, v);
  if (v.status === "rendering" || v.status === "queued") return v;
  const [queued] = await db()`update videos set status = 'queued', error = null
    where id = ${videoId} and status not in ('queued','rendering') returning id`;
  if (!queued) return getVideo(owner, videoId);
  if (!queue.includes(videoId)) queue.push(videoId);
  void pump();
  return { ...v, status: "queued" };
}

// After a redeploy any render in flight was killed: put it back in the queue.
export async function resumeRenders() {
  const rows = await db()`update videos set status = 'queued' where status in ('rendering','queued') returning id`;
  for (const r of rows) if (!queue.includes(r.id)) queue.push(r.id);
  if (rows.length) console.log(`re-queued ${rows.length} render(s)`);
  void pump();
}

async function pump() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const id = queue.shift()!;
      try { await renderOne(id); }
      catch (err) {
        console.error("render failed", id, err);
        await db()`update videos set status = 'failed', error = ${String((err as Error).message ?? err).slice(0, 500)} where id = ${id}`;
      } finally { progress.delete(id); }
    }
  } finally { running = false; }
}

async function renderOne(id: string) {
  const [row] = await db()`select owner_id from videos where id = ${id}`;
  if (!row) return;
  const v = await getVideo(row.owner_id, id);
  if (!v) return;
  await requireOfferForVideo(row.owner_id, v);
  await db()`update videos set status = 'rendering' where id = ${id}`;
  progress.set(id, 0);
  const { renderMedia, selectComposition } = await import("@remotion/renderer");
  // The renderer fetches both audio tracks directly from this process.
  const inputProps = { spec: v.spec, ...videoAudioLinks(v.spec, 3600, `http://localhost:${PORT}`) };
  const composition = await selectComposition({ serveUrl: SERVE_URL, id: "EarcutVideo", inputProps, timeoutInMilliseconds: 120_000 });
  await mkdir(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `${id}-v${v.version}.mp4`);
  const temporary = path.join(OUT_DIR, `${id}-${randomUUID()}.tmp.mp4`);
  const started = Date.now();
  try {
    await renderMedia({
      composition, serveUrl: SERVE_URL, codec: "h264", outputLocation: temporary, inputProps,
      concurrency: CONCURRENCY, timeoutInMilliseconds: 120_000, crf: 18, audioCodec: "aac",
      chromiumOptions: { gl: "swangle" },
      onProgress: ({ progress: p }) => progress.set(id, Math.round(p * 100)),
    });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
  const [prev] = await db()`select file from videos where id = ${id}`;
  await db()`update videos set status = case when current_version = ${v.version} then 'ready' else 'draft' end,
    file = ${file}, rendered_version = ${v.version}, error = null where id = ${id}`;
  if (prev?.file && prev.file !== file) await rm(prev.file, { force: true }).catch(() => console.warn("Could not remove previous render", id));
  console.log(`rendered ${id} v${v.version} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
}
