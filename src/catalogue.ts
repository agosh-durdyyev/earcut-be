import { Hono } from "hono";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { db, sql } from "./db.js";
import type { User } from "./auth.js";

export async function migrateCatalogue() {
  if (!sql) return;
  await sql`create table if not exists catalogue_tracks (
    id uuid primary key, owner_id text not null references users(id), reference text not null,
    artist text not null, title text not null, tags text not null, bpm integer, terms text not null,
    listed boolean not null default true, unique(owner_id, reference))`;
  await sql`create table if not exists catalogue_requests (
    id uuid primary key, track_id uuid not null references catalogue_tracks(id),
    offer_id uuid not null references offers(id), requester text not null references users(id),
    usage text not null, terms text not null, state text not null default 'pending',
    created_at timestamptz default now(), decided_at timestamptz, unique(track_id,offer_id,usage))`;
}

const partners = new Set((process.env.EARCUT_LABEL_IDS ?? "").split(",").map(s=>s.trim()).filter(Boolean));
const rf = process.env.RF_TOKEN;
const listeners = new Set((process.env.EARCUT_RF_USERS ?? "").split(",").map(s=>s.trim()).filter(Boolean));
const canSearchProvider = (owner:string) => Boolean(rf && listeners.has(owner));
const catalogue = new Hono<{ Variables: { user: User } }>();
export default catalogue;
const lastSearch = new Map<string,number>();
let nextMB = 0;
const mbCache = new Map<string, {until:number; data:unknown[]}>();
const mbResponse = z.object({ recordings:z.array(z.object({
  id:z.string().uuid(), title:z.string(), "artist-credit":z.array(z.object({name:z.string(), joinphrase:z.string().optional()})).optional()
})) });
const rfResponse = z.object({data:z.array(z.object({
  id:z.number(), artist:z.string(), title:z.string(), bpm:z.number().nullable().optional(),
  asset_url:z.string().startsWith("https://assets.therightsfoundry.com/").nullish()
}))});

catalogue.get("/", async c=>{
  const owner = c.get("user").sub;
  const partner = partners.has(owner);
  const tracks = await db()`select id,artist,title,bpm,tags,terms,listed,owner_id=${owner} as mine from catalogue_tracks
    where (listed and owner_id=any(${[...partners]}::text[])) or owner_id=${owner} order by artist,title limit 500`;
  const requests = await db()`select r.id,r.usage,r.state,r.terms,t.artist,t.title,o.deal->>'brand' as brand,
    o.deal->>'product' as product, t.owner_id=${owner} and ${partner} as incoming
    from catalogue_requests r join catalogue_tracks t on t.id=r.track_id join offers o on o.id=r.offer_id
    where r.requester=${owner} or (t.owner_id=${owner} and ${partner}) order by r.created_at desc`;
  const offers = await db()`select id,deal->>'brand' as brand,deal->>'product' as product from offers
    where owner_id=${owner} and status in ('open','accepted') order by created_at desc`;
  return c.json({partner,provider:canSearchProvider(owner),tracks,requests,offers});
});

catalogue.get("/search",async c=>{
  const q=(c.req.query("q")??"").trim();
  if(q.length<2 || q.length>100) return c.json({error:"Use 2–100 characters."},400);
  const owner=c.get("user").sub;
  const now=Date.now();
  try {
    if(c.req.query("source")==="licensed"){
      if(!canSearchProvider(owner)) return c.json({error:"Provider account required."},503);
      if((lastSearch.get(owner)??0)>now) return c.json({error:"Wait a few seconds between searches."},429);
      lastSearch.set(owner,now+5000);
      const response=await fetch("https://api.therightsfoundry.com/v1/tracks?"+new URLSearchParams({search:q,limit:"10"}),
        {headers:{Authorization:"Bearer "+rf},signal:AbortSignal.timeout(10000)});
      if(!response.ok) throw Error();
      c.header("Cache-Control","private, no-store");
      return c.json({tracks:rfResponse.parse(await response.json()).data.map(t=>({
        id:String(t.id),artist:t.artist,title:t.title,bpm:t.bpm,audio:t.asset_url
      }))});
    }
    const query=c.req.query("source")==="artist" ? 'artist:"'+q.replace(/["\\]/g," ")+'"' : q;
    const cached=mbCache.get(query);
    if(cached && cached.until>now) return c.json({tracks:cached.data});
    if(now<nextMB) return c.json({error:"MusicBrainz is busy. Try again shortly."},429);
    nextMB=now+1100;
    const response=await fetch("https://musicbrainz.org/ws/2/recording?"+new URLSearchParams({query,fmt:"json",limit:"25"}),
      {headers:{"User-Agent":"Earcut/1.0 (https://earcut.com)"},signal:AbortSignal.timeout(12000)});
    if(!response.ok) throw Error();
    const tracks=mbResponse.parse(await response.json()).recordings.map(t=>({id:t.id,title:t.title,
      artist:t["artist-credit"]?.map(a=>a.name+(a.joinphrase??"")).join("")||"Unknown artist"}));
    if(mbCache.size>=200) mbCache.delete(mbCache.keys().next().value!);
    mbCache.set(query,{until:now+900000,data:tracks});
    return c.json({tracks});
  } catch {return c.json({error:"Catalogue search temporarily unavailable. Try again."},503)}
});

const field=z.string().trim().min(1).max(180);
const listing=z.object({reference:field,artist:field,title:field,tags:field,bpm:z.number().int().min(1).max(400).nullable(),terms:z.string().trim().min(5).max(1000)});
catalogue.post("/tracks",async c=>{
  const owner=c.get("user").sub;
  if(!partners.has(owner)) return c.json({error:"Partner account required."},403);
  const body=z.object({confirmed:z.literal(true),tracks:z.array(listing).min(1).max(100)}).safeParse(await c.req.json().catch(()=>null));
  if(!body.success) return c.json({error:"Check track details, terms and authority."},400);
  const rows=body.data.tracks.map(t=>({...t,id:randomUUID(),owner_id:owner}));
  const conn=db();
  const added=await conn`insert into catalogue_tracks ${conn(rows)} on conflict(owner_id,reference) do nothing returning id`;
  return c.json({added:added.length});
});
catalogue.patch("/tracks/:id",async c=>{
  const owner=c.get("user").sub;
  const id=z.string().uuid().safeParse(c.req.param("id"));
  const body=z.object({listed:z.boolean()}).safeParse(await c.req.json().catch(()=>null));
  if(!partners.has(owner)||!body.success||!id.success) return c.json({error:"Invalid listing."},403);
  const updated=await db()`update catalogue_tracks set listed=${body.data.listed} where owner_id=${owner} and id=${id.data} returning id`;
  return updated.length?c.json({ok:true}):c.json({error:"Listing not found."},404);
});

catalogue.post("/requests",async c=>{
  const owner=c.get("user").sub;
  const body=z.object({track:z.string().uuid(),offer:z.string().uuid(),usage:z.enum(["Private concept","Organic post","Paid ad"])}).safeParse(await c.req.json().catch(()=>null));
  if(!body.success) return c.json({error:"Select a track, campaign and usage."},400);
  const {track,offer,usage}=body.data;
  const added=await db()`insert into catalogue_requests(id,track_id,offer_id,requester,usage,terms)
    select ${randomUUID()},t.id,o.id,${owner},${usage},t.terms from catalogue_tracks t cross join offers o
    where o.id=${offer} and o.owner_id=${owner} and o.status in ('open','accepted')
      and t.id=${track} and t.listed and t.owner_id=any(${[...partners]}::text[]) and t.owner_id<>${owner} on conflict do nothing returning id`;
  return added.length?c.json({ok:true}):c.json({error:"Request already exists or campaign unavailable."},409);
});
catalogue.patch("/requests/:id",async c=>{
  const owner=c.get("user").sub;
  if(!partners.has(owner)) return c.json({error:"Partner account required."},403);
  const id=z.string().uuid().safeParse(c.req.param("id"));
  const body=z.object({state:z.enum(["approved","declined"])}).safeParse(await c.req.json().catch(()=>null));
  if(!body.success||!id.success) return c.json({error:"Invalid decision."},400);
  const updated=await db()`update catalogue_requests r set state=${body.data.state},decided_at=now()
    from catalogue_tracks t where r.track_id=t.id and t.owner_id=${owner} and r.id=${id.data}
    and r.state='pending' and (t.listed or ${body.data.state}='declined') returning r.id`;
  return updated.length?c.json({ok:true}):c.json({error:"Request unavailable or already decided."},409);
});
