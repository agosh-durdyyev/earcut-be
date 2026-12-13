import { test } from "node:test";
import assert from "node:assert/strict";
import { assertSourceFits } from "../src/footage-timing.ts";
import type { Direction } from "../src/look.ts";

// These tests exercise pure spec construction and edits. No provider or DB calls.
delete process.env.DATABASE_URL;
process.env.ANTHROPIC_API_KEY = "unused-test-key";
const { buildSpec } = await import("../src/video.ts");
const { editSequence } = await import("../src/video-sequence.ts");

const direction: Direction = {
  id: "test", vibe: "raw", font: "bold", lyricStyle: "wipe", grade: "natural", pace: "calm",
  transition: "cut", textCase: "none", caption: "clean", vignette: 0, background: "ai", shots: [], rationale: "test",
};
const song = {
  songId: "test", title: "Test", artist: "Test", durationSec: 60,
  hook: { start: 10, end: 25 }, bars: [10, 15, 20, 25], beats: [10, 12.5, 15, 17.5, 20, 22.5], lyrics: [], peaks: [],
};
const post = { template: "pov_text", hook: "A hook", caption: "A caption" };
const clip = { id: "ai:0", src: "shot.mp4", duration: 4, author: "", page: "", query: "" };

test("full spec construction keeps every four-second source in bounds", () => {
  const spec = buildSpec(song, post, "fixed", direction, [[clip]]);
  assert.ok(spec.footage!.length >= 4);
  assert.equal(spec.footage![0].from, 0);
  assert.equal(spec.footage!.at(-1)!.to, 15);
  for (const cut of spec.footage!) assertSourceFits(cut);
});

test("original performance footage remains synchronized through every cut", () => {
  const spec = buildSpec({ ...song, beats: Array.from({ length: 31 }, (_, i) => 10 + i * 0.5), video: { src: "performance.mp4", duration: 60 } }, post, "fixed", { ...direction, pace: "frantic" });
  assert.ok(spec.footage!.length > 3);
  for (const cut of spec.footage!) assert.equal(cut.offset, song.hook.start + cut.from);
});

test("timeline edits cannot extend a source beyond its available duration", async () => {
  const spec = buildSpec(song, post, "fixed", direction, [[clip]]);
  await assert.rejects(editSequence(spec, {
    version: 1, cuts: [{ from: 0, to: 15, src: clip.src, offset: 0 }],
  }), /past the end/);
  const next = await editSequence(spec, { version: 1, cuts: spec.footage });
  assert.equal(next.footage![0].sourceDuration, 4);
});

test("the incoming duration fix keeps long source choices for slow cuts", () => {
  const long = { ...clip, id: "long", src: "long.mp4", duration: 12 };
  const spec = buildSpec({ ...song, bars: [11, 12, 16, 17, 22, 23] }, post, "fixed", direction, [[clip, long]]);
  const longHolds = spec.footage!.filter((cut) => cut.to - cut.from > 4);
  assert.ok(longHolds.length > 0);
  assert.ok(longHolds.every((cut) => cut.src === long.src));
  for (const cut of spec.footage!) assertSourceFits(cut);
});

test("the incoming lyric fix skips a line-specific source that is too short", () => {
  const short = { ...clip, src: "too-short.mp4", duration: 1.2 };
  const spec = buildSpec({ ...song, lyrics: [{ t: 10, end: 25, text: "a line" }] }, post, "fixed", direction, [[clip]], [], { "a line": [short] });
  assert.ok(spec.footage!.every((cut) => cut.src === clip.src));
  for (const cut of spec.footage!) assertSourceFits(cut);
});
