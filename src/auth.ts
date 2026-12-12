import { OAuth2Client } from "google-auth-library";
import { sign, verify } from "hono/jwt";
import type { Context } from "hono";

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

// Demo accounts for the pitch: one click, no Google. Fictional people; sessions last a day.
export const DEMO_USERS: Record<"artist" | "brand", User> = {
  artist: { sub: "demo-artist", email: "artist@demo.earcut.com", name: "Global Records roster (demo)" },
  brand: { sub: "demo-brand", email: "brand@demo.earcut.com", name: "Fizz & Co (demo brand)" },
};
export async function demoSession(role: "artist" | "brand") {
  if (!SECRET) throw new Error("sessions are not configured");
  const user = DEMO_USERS[role];
  const token = await sign({ ...user, exp: Math.floor(Date.now() / 1000) + 86400 }, SECRET, "HS256");
  return { token, user };
}
