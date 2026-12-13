---
name: prod-smoke-test
description: Check the live Earcut API (api.earcut.com) after a deploy, or find out which routes are live, using a short-lived signed test token. Use before and after backend deploys and when debugging production.
---

# Smoke-test the live API

Every route except auth sits behind a session JWT, so an unauthenticated probe only ever returns 401. Sign a short-lived token with the production `SESSION_SECRET` instead.

## Steps
1. Write a small signer **in a temp folder outside the repo**:
   ```ts
   import { createHmac } from "node:crypto";
   const b = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
   const h = b({ alg: "HS256", typ: "JWT" });
   const p = b({ sub: "smoke-test", email: "smoke@example.invalid", exp: Math.floor(Date.now() / 1000) + 300 });
   process.stdout.write(`${h}.${p}.${createHmac("sha256", process.env.SESSION_SECRET!).update(`${h}.${p}`).digest("base64url")}`);
   ```
2. Run it with the production secret, without ever printing it: `T=$(railway run --service earcut-be npx tsx /tmp/tok.ts)`.
3. Probe:
   ```bash
   curl -s -H "Authorization: Bearer $T" https://api.earcut.com/profile   # 200 JSON
   curl -s -H "Authorization: Bearer $T" https://api.earcut.com/threads   # 200 JSON
   ```
   A live route answers JSON. A missing route answers a plain `404 Not Found`.
4. Delete the signer and forget the token. Never commit either.

## Notes
- Some routes create a row for an unknown user. Use one fixed `sub`, such as `smoke-test`, so test data is easy to find and delete.
- Read-only GETs are safe. Ask before POSTing anything to production.
