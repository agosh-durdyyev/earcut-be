import { OAuth2Client } from "google-auth-library";
import { sign, verify } from "hono/jwt";
import type { Context, Next } from "hono";

// Google Sign-In: the browser gets an ID token from Google Identity Services,
// we verify it here (signature, audience = our client ID, expiry) and issue our own session JWT.

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID ?? "";
const SECRET = process.env.SESSION_SECRET ?? "";
const google = new OAuth2Client(CLIENT_ID);
const SESSION_DAYS = 7;

export type User = { sub: string; email: string; name?: string; picture?: string };

export function authConfigured() {
  return Boolean(CLIENT_ID && SECRET.length >= 32);
}

export async function signInWithGoogle(credential: string): Promise<{ token: string; user: User }> {
  if (!authConfigured()) throw new Error("Google sign-in is not configured on the server");
  const ticket = await google.verifyIdToken({ idToken: credential, audience: CLIENT_ID });
  const p = ticket.getPayload();
  if (!p?.sub || !p.email || !p.email_verified) throw new Error("Google account email is not verified");
  const user: User = { sub: p.sub, email: p.email, name: p.name, picture: p.picture };
  const token = await sign({ ...user, exp: Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400 }, SECRET, "HS256");
  return { token, user };
}

export async function currentUser(c: Context): Promise<User | null> {
  const h = c.req.header("authorization") ?? "";
  if (!h.startsWith("Bearer ") || !SECRET) return null;
  try {
    const p = (await verify(h.slice(7), SECRET, "HS256")) as unknown as User;
    return { sub: p.sub, email: p.email, name: p.name, picture: p.picture };
  } catch {
    return null;
  }
}

// Not applied to existing routes yet, so the demo keeps working while sign-in is set up.
export async function requireUser(c: Context, next: Next) {
  const user = await currentUser(c);
  if (!user) return c.json({ error: "sign in required" }, 401);
  c.set("user" as never, user as never);
  await next();
}
