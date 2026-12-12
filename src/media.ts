import { createHmac, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { isId } from "./store.js";

type MediaKind = "audio" | "voiceover" | "video" | "pack";
const SECRET = process.env.SESSION_SECRET ?? "";
const PUBLIC_URL = process.env.PUBLIC_API_URL ?? "https://api.earcut.com";
const sign = (kind: MediaKind, id: string, exp: number) => createHmac("sha256", SECRET).update(`${kind}:${id}:${exp}`).digest("base64url");

export function signedLink(kind: MediaKind, id: string, ttlSec = 24 * 3600, base = PUBLIC_URL) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  return `${base}/media/${kind}/${id}?exp=${exp}&sig=${sign(kind, id, exp)}`;
}

export function verifyLink(kind: MediaKind, id: string, exp?: string, sig?: string) {
  const validId = kind === "voiceover" ? /^[0-9a-f]{64}$/.test(id) : isId(id);
  const expires = Number(exp);
  if (!SECRET || !validId || !sig || !Number.isSafeInteger(expires) || expires < Date.now() / 1000) return false;
  const expected = Buffer.from(sign(kind, id, expires));
  const actual = Buffer.from(sig);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export async function fileSize(file: string) {
  try { return (await stat(file)).size; } catch { return 0; }
}

export async function serveAudio(file: string, range?: string) {
  const size = await fileSize(file);
  if (!size) return Response.json({ error: "audio not found" }, { status: 404 });
  const type = file.endsWith(".mp4") ? "video/mp4" : file.endsWith(".wav") ? "audio/wav" : file.endsWith(".m4a") ? "audio/mp4" : "audio/mpeg";
  const headers = new Headers({ "content-type": type, "accept-ranges": "bytes", "cache-control": "private, max-age=3600" });
  let start = 0;
  let end = size - 1;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match?.[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(end, Number(match[2]));
    } else if (match?.[2]) {
      start = Math.max(0, size - Number(match[2]));
    } else {
      start = size;
    }
    if (start > end) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
    headers.set("content-range", `bytes ${start}-${end}/${size}`);
  }
  headers.set("content-length", String(end - start + 1));
  const stream = Readable.toWeb(createReadStream(file, { start, end })) as ReadableStream;
  return new Response(stream, { status: range ? 206 : 200, headers });
}
