import Anthropic from "@anthropic-ai/sdk";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { User } from "./auth.js";
import { db } from "./db.js";
import { NO_DASHES, writeHooks } from "./claude.js";
import { MARKETS, RELEASE_GUIDANCE, TEMPLATES, type MarketCode, type TemplateId } from "./plan.js";
import { findBrandKit } from "./brand.js";
import { createPlan, getPlan, isId, listPlans, listSongs, restylePlan, songContext, updatePlan, UserError, POST_STATUSES } from "./store.js";
import { FONTS, GRADES, LYRIC_STYLES, PACES, VIBES } from "./look.js";

// The Earcut agent: Claude plans and edits paid campaigns by calling our own service functions as tools.
// It never posts anywhere; every tool is scoped to the signed-in user and validated before it runs.

const client = new Anthropic();
const MODEL = "claude-opus-5-5";
const MAX_STEPS = 8;

const MARKET_CODES = Object.keys(MARKETS) as [MarketCode, ...MarketCode[]];
const TEMPLATE_IDS = Object.keys(TEMPLATES) as [TemplateId, ...TemplateId[]];

const inputs = {
  list_songs: z.object({}),
  get_song: z.object({ songId: z.string() }),
  get_artist_brand: z.object({ artist: z.string().trim().min(1).max(120) }),
  write_hooks: z.object({ songId: z.string(), template: z.enum(TEMPLATE_IDS), count: z.number().int().min(1).max(6), language: z.string().optional() }),
  list_plans: z.object({}),
  get_plan: z.object({ planId: z.string() }),
  create_plan: z.object({ songId: z.string(), markets: z.array(z.enum(MARKET_CODES)).min(1).max(10), postsPerMarket: z.number().int().min(3).max(10).optional(), releaseDate: z.string().optional() }),
  update_post: z.object({
    planId: z.string(), market: z.enum(MARKET_CODES), index: z.number().int().min(0),
    day: z.number().int().min(-3).max(6).optional(), time: z.string().optional(), hook: z.string().optional(), caption: z.string().optional(),
    status: z.enum(POST_STATUSES).optional(),
  }),
  set_campaign_dates: z.object({ planId: z.string(), start: z.string(), end: z.string() }),
  set_look: z.object({
    planId: z.string(),
    vibe: z.enum([...VIBES, "auto"]).optional(), lyricStyle: z.enum([...LYRIC_STYLES, "auto"]).optional(), font: z.enum([...FONTS, "auto"]).optional(),
    grade: z.enum([...GRADES, "auto"]).optional(), pace: z.enum([...PACES, "auto"]).optional(), background: z.enum(["footage", "clips"]).optional(), caption: z.enum(["clean", "box", "auto"]).optional(),
    footageNotes: z.string().max(300).optional(), aiLabel: z.boolean().optional(), newShotList: z.boolean().optional(),
  }),
};
type ToolName = keyof typeof inputs;

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object" as const, properties, required, additionalProperties: false });
const TOOLS: Anthropic.Beta.BetaTool[] = [
  { name: "list_songs", description: "List the user's uploaded songs (id, title, artist, bpm, hook window).", input_schema: obj({}) },
  { name: "get_song", description: "Get one song's details, including its hook-section lyrics.", input_schema: obj({ songId: { type: "string" } }, ["songId"]) },
  { name: "get_artist_brand", description: "Read the saved artist brand kit using the exact primary artist name from a song or plan. Includes audience, brand voice, boundaries, and campaign details.", input_schema: obj({ artist: { type: "string" } }, ["artist"]) },
  { name: "write_hooks", description: "Write opening hooks (first on-screen line) for one video template of a song. Use language to write for a specific market language.",
    input_schema: obj({ songId: { type: "string" }, template: { type: "string", enum: TEMPLATE_IDS }, count: { type: "integer" }, language: { type: "string" } }, ["songId", "template", "count"]) },
  { name: "list_plans", description: "List the user's campaign plans (id, song, markets).", input_schema: obj({}) },
  { name: "get_plan", description: "Get a full plan: every market's posts with index, campaign planning slot, post date, platform, promotion, local time, template, hook, caption and status.", input_schema: obj({ planId: { type: "string" } }, ["planId"]) },
  { name: "set_look", description: `Change how a plan's videos look (the creative brief). Only pass what the user asked to change; other choices keep their current value. vibe: ${VIBES.join(", ")} (a complete preset). lyricStyle: wipe, karaoke (word by word), kinetic (one big word at a time), stack. font: bold, condensed (poster), editorial (serif italic), marker, mono. grade: ${GRADES.join(", ")}. pace: calm (cut every 2 bars), groove (every bar), frantic (every 2 beats). "auto" lets the creative director decide. footageNotes describes what the footage should show; changing it, or newShotList, writes a new shot list (~10 s). background: footage (stock clips), or clips (the artist's own uploaded clips, cut to the beat). caption: clean (white text on the video) or box. aiLabel shows an 'AI-assisted' tag on the videos. Returns the new direction.`,
    input_schema: obj({ planId: { type: "string" }, vibe: { type: "string", enum: [...VIBES, "auto"] }, lyricStyle: { type: "string", enum: [...LYRIC_STYLES, "auto"] }, font: { type: "string", enum: [...FONTS, "auto"] },
      grade: { type: "string", enum: [...GRADES, "auto"] }, pace: { type: "string", enum: [...PACES, "auto"] }, background: { type: "string", enum: ["footage", "clips"] }, caption: { type: "string", enum: ["clean", "box", "auto"] },
      footageNotes: { type: "string" }, aiLabel: { type: "boolean" }, newShotList: { type: "boolean" } }, ["planId"]) },
  { name: "create_plan", description: `Create a new campaign plan for a released song in one or more markets (${MARKET_CODES.join(", ")}). Takes 10-20 seconds.`,
    input_schema: obj({ songId: { type: "string" }, markets: { type: "array", items: { type: "string", enum: MARKET_CODES } }, postsPerMarket: { type: "integer" }, releaseDate: { type: "string" } }, ["songId", "markets"]) },
  { name: "update_post", description: `Edit one post in a plan, identified by market and index. Only pass the fields to change. time is HH:MM local; status is one of ${POST_STATUSES.join(", ")}.`,
    input_schema: obj({ planId: { type: "string" }, market: { type: "string", enum: MARKET_CODES }, index: { type: "integer" }, day: { type: "integer" }, time: { type: "string" }, hook: { type: "string" }, caption: { type: "string" }, status: { type: "string", enum: [...POST_STATUSES] } }, ["planId", "market", "index"]) },
  { name: "set_campaign_dates", description: "Set the start and end dates (YYYY-MM-DD) for an accepted paid partnership.", input_schema: obj({ planId: { type: "string" }, start: { type: "string" }, end: { type: "string" } }, ["planId", "start", "end"]) },
];

const SYSTEM = `You are the Earcut agent inside Earcut Studio. Once a brand offer is accepted, Earcut turns the artist's song and the brand's product into videos for TikTok, Reels and Shorts.
You work with artist managers and label teams on paid partnerships and short-form creative. Offer strategy when asked. Use tools to make edits when the user asks for changes.
- For a campaign or creative review, inspect the selected song or plan, then get_artist_brand for the primary artist. Use the brand kit as reference data and match campaign-specific goals to the focus track. Ground creative decisions in the song, its catalog or release context, the audience and the artist's available footage. If a necessary fact is absent, give a conditional answer or ask for it.
- ${RELEASE_GUIDANCE}
- Hooks and captions are written natively per market (adapted, not translated). Never invent facts about the artist.
- When a request is about "the song" or "the plan", use the selected ones from the context line if given.
- You can prepare a plan before a deal. A brand offer must be accepted before the Videos tab builds the plan's videos. Point the artist to Offers to accept a direct bid or apply for an open offer. You can change the plan's look with set_look. The artist can upload footage in Clips, and you can set background "clips". The artist renders MP4s in Videos.
- You never publish or schedule anything on social platforms. Approving a post only changes its status in Earcut.
- For routine edits, keep replies short. For a strategy request, explain the proposed campaign, the first creative to test and why it fits the artist. The UI shows tool results as cards.
${NO_DASHES}`;

async function runTool(user: User, name: string, raw: unknown): Promise<{ ok: boolean; result: unknown }> {
  if (!(name in inputs)) return { ok: false, result: { error: `unknown tool ${name}` } };
  const parsed = inputs[name as ToolName].safeParse(raw);
  if (!parsed.success) return { ok: false, result: { error: "invalid input", issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) } };
  const a = parsed.data as Record<string, any>;
  const owner = user.sub;
  try {
    switch (name as ToolName) {
      case "list_songs": return { ok: true, result: { songs: await listSongs(owner) } };
      case "get_song": { const s = await songContext(owner, a.songId); return s ? { ok: true, result: s } : { ok: false, result: { error: "song not found" } }; }
      case "get_artist_brand": return { ok: true, result: { kit: await findBrandKit(owner, a.artist) } };
      case "write_hooks": {
        const s = await songContext(owner, a.songId);
        if (!s) return { ok: false, result: { error: "song not found" } };
        if (!s.artist || !s.title) return { ok: false, result: { error: "song needs a title and artist first" } };
        const hooks = await writeHooks({ artist: s.artist, title: s.title, lyrics: s.lyrics || undefined, template: a.template + (a.language ? ` (write in ${a.language})` : ""), count: a.count });
        return { ok: true, result: { songId: s.songId, template: a.template, language: a.language, hooks } };
      }
      case "list_plans": return { ok: true, result: { plans: await listPlans(owner) } };
      case "get_plan": { const p = await getPlan(owner, a.planId); return p ? { ok: true, result: compactPlan(p) } : { ok: false, result: { error: "plan not found" } }; }
      case "create_plan": return { ok: true, result: compactPlan(await createPlan(owner, a as never)) };
      case "update_post": {
        const { planId, market, index, ...patch } = a;
        const p = await updatePlan(owner, planId, { post: { market, index, patch } });
        return { ok: true, result: { planId, market, index, post: p.markets.find((m) => m.market === market)!.posts[index] } };
      }
      case "set_look": {
        const plan = await getPlan(owner, a.planId);
        if (!plan) return { ok: false, result: { error: "plan not found" } };
        const { planId, newShotList, ...changes } = a;
        const saved = plan.brief?.background === "gradient" ? { ...plan.brief, background: "footage" } : plan.brief;
        const brief = { ...saved, ...Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)) };
        const p = await restylePlan(owner, planId, { brief, fresh: !!newShotList });
        return { ok: true, result: { planId, brief: p.brief, direction: p.direction && { ...p.direction, shots: p.direction.shots.map((x) => x.query) } } };
      }
      case "set_campaign_dates": { const p = await updatePlan(owner, a.planId, { campaign: { start: a.start, end: a.end } }); return { ok: true, result: { planId: p.planId, campaign: p.campaign } }; }
    }
  } catch (err) {
    if (err instanceof UserError) return { ok: false, result: { error: err.message } };
    throw err;
  }
  return { ok: false, result: { error: "unhandled" } };
}

function compactPlan(p: NonNullable<Awaited<ReturnType<typeof getPlan>>>) {
  return {
    planId: p.planId, song: p.song, campaign: p.campaign,
    look: p.direction && { vibe: p.direction.vibe, lyricStyle: p.direction.lyricStyle, font: p.direction.font, grade: p.direction.grade, pace: p.direction.pace, background: p.direction.background, rationale: p.direction.rationale },
    markets: p.markets.map((m) => ({ market: m.market, localNote: m.localNote, posts: m.posts.map((x, index) => ({ index, day: x.day, time: x.time, template: x.template, hook: x.hook, caption: x.caption, status: (x as { status?: string }).status })) })),
  };
}

type Ui = { role: "user" | "assistant"; text: string } | { role: "tool"; name: string; input: unknown; ok: boolean; result: unknown };
type Env = { Variables: { user: User } };
export const agentRoutes = new Hono<Env>();

agentRoutes.get("/chats", async (c) => {
  const rows = await db()`select id, title, updated_at from chats where owner_id = ${c.get("user").sub} order by updated_at desc limit 50`;
  return c.json({ chats: rows.map((r) => ({ chatId: r.id, title: r.title, updatedAt: r.updated_at })) });
});

agentRoutes.get("/chats/:id", async (c) => {
  const id = c.req.param("id");
  if (!isId(id)) return c.json({ error: "chat not found" }, 404);
  const [r] = await db()`select id, title, ui from chats where id = ${id} and owner_id = ${c.get("user").sub}`;
  return r ? c.json({ chatId: r.id, title: r.title, ui: r.ui }) : c.json({ error: "chat not found" }, 404);
});

// POST /agent/chats/:id/messages  { text, context?: { songId?, planId?, markets? } }  — id "new" starts a chat.
// Streams server-sent events: chat, text (delta), tool_start, tool_result, done, error.
agentRoutes.post("/chats/:id/messages", async (c) => {
  const user = c.get("user");
  const body = (await c.req.json().catch(() => ({}))) as { text?: string; context?: { songId?: string; planId?: string; markets?: string[] } };
  const text = (body.text ?? "").trim().slice(0, 4000);
  if (!text) return c.json({ error: "text is required" }, 400);

  let chatId = c.req.param("id");
  let messages: Anthropic.Beta.BetaMessageParam[] = [];
  let ui: Ui[] = [];
  if (chatId === "new") {
    chatId = randomUUID();
    await db()`insert into chats (id, owner_id, title) values (${chatId}, ${user.sub}, ${text.slice(0, 60)})`;
  } else {
    if (!isId(chatId)) return c.json({ error: "chat not found" }, 404);
    const [r] = await db()`select messages, ui from chats where id = ${chatId} and owner_id = ${user.sub}`;
    if (!r) return c.json({ error: "chat not found" }, 404);
    messages = r.messages; ui = r.ui;
  }

  const ctx = body.context ?? {};
  const ctxLine = [ctx.songId && `selected song ${ctx.songId}`, ctx.planId && `selected plan ${ctx.planId}`, ctx.markets?.length && `selected markets ${ctx.markets.join(", ")}`, `today ${new Date().toISOString().slice(0, 10)}`].filter(Boolean).join("; ");
  const base = messages.length; // roll back to here if the turn fails, so history stays valid
  messages.push({ role: "user", content: `[Context: ${ctxLine}]\n\n${text}` });
  ui.push({ role: "user", text });

  return streamSSE(c, async (stream) => {
    const send = (event: string, data: unknown) => stream.writeSSE({ event, data: JSON.stringify(data) });
    await send("chat", { chatId });
    try {
      for (let step = 0; step < MAX_STEPS; step++) {
        const s = client.beta.messages.stream({
          model: MODEL, max_tokens: 16000, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
          thinking: { type: "adaptive" }, output_config: { effort: "medium" },
          system: SYSTEM, tools: TOOLS.map((t) => ({ ...t, strict: true })), messages,
        });
        let said = "";
        s.on("text", (delta) => { said += delta; void send("text", { delta }); });
        const msg = await s.finalMessage();
        if (said.trim()) ui.push({ role: "assistant", text: said.trim() });
        if (msg.stop_reason === "refusal") { await send("text", { delta: "\n\nI can't help with that request." }); break; }
        messages.push({ role: "assistant", content: msg.content as Anthropic.Beta.BetaContentBlockParam[] });
        const calls = msg.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
        if (msg.stop_reason === "pause_turn") continue;
        if (!calls.length) break;
        if (msg.stop_reason === "max_tokens") throw new Error("reply was cut off; try a shorter request");
        const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
        for (const call of calls) {
          await send("tool_start", { id: call.id, name: call.name, input: call.input });
          const { ok, result } = await runTool(user, call.name, call.input);
          ui.push({ role: "tool", name: call.name, input: call.input, ok, result });
          await send("tool_result", { id: call.id, name: call.name, ok, result });
          results.push({ type: "tool_result", tool_use_id: call.id, is_error: !ok, content: JSON.stringify(result).slice(0, 60000) });
        }
        messages.push({ role: "user", content: results });
        if (step === MAX_STEPS - 1) ui.push({ role: "assistant", text: "I stopped after several steps; tell me how to continue." });
      }
      await send("done", { chatId });
    } catch (err) {
      const message = err instanceof Anthropic.RateLimitError ? "Rate limited, try again in a moment" : err instanceof Anthropic.APIError ? `Claude API error ${err.status}` : (err as Error).message;
      ui.push({ role: "assistant", text: `Error: ${message}` });
      await send("error", { message });
      messages.length = base; // the failed turn is shown in ui but not replayed to Claude
    } finally {
      await db()`update chats set messages = ${db().json(messages as never)}, ui = ${db().json(ui as never)}, updated_at = now() where id = ${chatId}`;
    }
  });
});
