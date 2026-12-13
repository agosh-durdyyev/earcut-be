import { test } from "node:test";
import assert from "node:assert/strict";
import { fitSource, assertSourceFits } from "../src/footage-timing.ts";
import { generateOrderedShots, realisticShotPrompt } from "../src/shot-quality.ts";
import { validateGeneratedMedia } from "../src/generated-media.ts";
import { visualKey } from "../src/visual-key.ts";

test("long holds are split without reading past a four-second AI source", () => {
  const cuts = fitSource({ src: "shot", from: 0, to: 11.73, offset: 2, sourceDuration: 4 });
  assert.equal(cuts[0].from, 0);
  assert.equal(Math.round(cuts.at(-1)!.to * 30), Math.round(11.73 * 30));
  for (const [i, cut] of cuts.entries()) {
    assertSourceFits(cut);
    if (i) assert.equal(cut.from, cuts[i - 1].to);
  }
});

test("source bounds remain safe around fractional source and beat boundaries", () => {
  for (const duration of [1.01, 3.97, 3.999, 4, 4.01, 6.17]) {
    for (let end = 0.45; end < 17; end += 0.317) {
      for (const cut of fitSource({ src: "shot", from: 0, to: end, offset: 2.891, sourceDuration: duration })) {
        assertSourceFits(cut);
        assert.ok(cut.to > cut.from);
      }
    }
  }
});

test("edited cuts that overrun known source frames are rejected", () => {
  assert.throws(() => assertSourceFits({ src: "shot", from: 0, to: 4, offset: 0.1, sourceDuration: 4 }), /past the end/);
  assert.doesNotThrow(() => assertSourceFits({ src: "legacy", from: 0, to: 4, offset: 0 }));
  assert.throws(() => fitSource({ src: "broken", from: 0, to: 4, offset: 0, sourceDuration: 0 }), /usable frames/);
});

test("concurrent generations keep storyboard order and report partial failure", async () => {
  const resolve: ((value: string) => void)[] = [];
  const progress: { done: number; generated: number; failed: number }[] = [];
  const work = generateOrderedShots([0, 1, 2], async (_, index) => {
    if (index === 1) throw new Error("provider failed");
    return new Promise<string>((done) => { resolve[index] = done; });
  }, async (value) => { progress.push(value); });
  resolve[2]("third");
  await Promise.resolve();
  resolve[0]("first");
  const result = await work;
  assert.deepEqual(result, { shots: ["first", "third"], failed: 1 });
  assert.deepEqual(progress.at(-1), { done: 3, generated: 2, failed: 1 });
});

test("progress persistence failure does not discard generated footage", async () => {
  const result = await generateOrderedShots([1, 2], async (value) => value, async () => { throw new Error("offline"); });
  assert.deepEqual(result.shots, [1, 2]);
  assert.equal(result.failed, 0);
});

test("regenerating the same number of shots invalidates the video cache", () => {
  const first = { aiShots: [{ src: "first.mp4", duration: 4, line: "lyric" }] };
  const next = { aiShots: [{ src: "next.mp4", duration: 4, line: "lyric" }] };
  assert.notEqual(visualKey(first, "ai"), visualKey(next, "ai"));
  assert.equal(visualKey(first, "clips"), visualKey(next, "clips"));
  assert.notEqual(visualKey(first, "ai"), visualKey(first, "clips"));
  assert.notEqual(visualKey(first, "ai"), visualKey({ aiShots: [{ ...first.aiShots[0], line: "other lyric" }] }, "ai"));
});

test("technical validation rejects soft, short, malformed and incompatible clips", () => {
  const probe = { streams: [{ codec_name: "h264", width: 1080, height: 1920, duration: "3.98" }], format: { duration: "4.0" } };
  assert.equal(validateGeneratedMedia(probe).duration, 3.98);
  assert.throws(() => validateGeneratedMedia({ streams: [{ ...probe.streams[0], width: 720, height: 1280 }] }), /1080p/);
  assert.throws(() => validateGeneratedMedia({ streams: [{ ...probe.streams[0], duration: "1" }] }), /shorter/);
  assert.throws(() => validateGeneratedMedia({ streams: [{ ...probe.streams[0], codec_name: "hevc" }] }), /H.264/);
  assert.throws(() => validateGeneratedMedia({}), /H.264/);
  assert.throws(() => validateGeneratedMedia({ streams: [{ ...probe.streams[0], duration: "N/A" }] }), /missing/);
});

test("realism constraints keep advertising artwork out of generated footage", () => {
  const prompt = realisticShotPrompt({ subject: "a wet pavement", action: "rain falls gently" }, "vhs", "one street at dusk");
  assert.match(prompt, /locked-off tripod/);
  assert.match(prompt, /one street at dusk/);
  assert.match(prompt, /logos and all lettering are supplied separately/);
  assert.match(prompt, /neutrally graded/);
  assert.doesNotMatch(prompt, /soft focus|colour bleed|Prefer strong motion/);
});
