import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import Anthropic from "@anthropic-ai/sdk";
import { writeHooks, type HookRequest } from "./claude.js";

const app = new Hono();
app.use("*", cors({ origin: (o) => o ?? "*" }));

app.get("/health", (c) => c.json({ ok: true, service: "earcut-be" }));

// POST /hooks  { artist, title, genre?, lyrics?, template, count? } -> { hooks: Hook[] }
app.post("/hooks", async (c) => {
  const body = (await c.req.json()) as Partial<HookRequest>;
  if (!body.artist || !body.title || !body.template) {
    return c.json({ error: "artist, title and template are required" }, 400);
  }
  try {
    const hooks = await writeHooks(body as HookRequest);
    return c.json({ hooks });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) return c.json({ error: "Anthropic credentials missing or invalid" }, 500);
    if (err instanceof Anthropic.RateLimitError) return c.json({ error: "Rate limited, try again" }, 429);
    if (err instanceof Anthropic.APIError) return c.json({ error: `Claude API error ${err.status}` }, 502);
    return c.json({ error: (err as Error).message }, 500);
  }
});

// Stubs — implemented next (see API.md)
app.post("/analyze", (c) => c.json({ error: "not implemented yet" }, 501));
app.post("/pack", (c) => c.json({ error: "not implemented yet" }, 501));
app.post("/render", (c) => c.json({ error: "not implemented yet" }, 501));

const port = Number(process.env.PORT ?? 8787);
serve({ fetch: app.fetch, port }, () => console.log(`earcut-be on http://localhost:${port}`));
