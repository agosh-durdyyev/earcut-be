---
name: deploy-backend
description: Deploy earcut-be to Railway (api.earcut.com) safely. Use when asked to deploy, ship or release the backend. `railway up` uploads the working folder, not a git ref, so this skill makes sure nothing live gets dropped.
---

# Deploy the backend to Railway

`railway up` uploads **whatever is in the folder**, including uncommitted files. Deploying from the wrong folder can silently remove live features or ship unfinished work.

## Steps

1. **Know what's live.** Compare production with the branch you're about to ship. A quick check: call routes that only exist on one side with a test token (see the `prod-smoke-test` skill). A real route answers 2xx/4xx JSON, and a missing one answers `404 Not Found`. If production has something the branch doesn't, stop and commit it first.
2. **Deploy from a clean checkout of `main`**, never from a folder with local changes:
   ```bash
   git fetch origin
   git worktree add --detach /tmp/earcut-deploy origin/main
   cd /tmp/earcut-deploy
   npm ci && npm run typecheck
   railway link          # project earcut, environment production, service earcut-be
   railway up --service earcut-be --detach
   ```
3. **Wait for `SUCCESS`:** `railway deployment list --service earcut-be`.
4. **Check it:** `curl -s -o /dev/null -w '%{http_code}' https://api.earcut.com/` should be `401` (auth required). Then run `railway logs --service earcut-be` and look for errors. Postgres "already exists, skipping" notices are normal.
5. **Clean up:** `git worktree remove /tmp/earcut-deploy`.

## Notes
- Schema changes run at start-up (`create table if not exists`, `add column if not exists`). Deploy the backend **before** a dashboard that needs new endpoints.
- The server exits cleanly on SIGTERM, so a replaced container isn't reported as a crash.
- Never print or commit keys, `SESSION_SECRET` or test tokens.
