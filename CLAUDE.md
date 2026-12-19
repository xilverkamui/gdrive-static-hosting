# Working rules for AI agents

- Never commit or push directly to `main`. Use a feature branch and open a Pull Request; wait for the owner's review, and merge only when told to.
- Run `npm test` before every PR. Add or update tests for behavior changes.
- Never put credentials in the repo (OAuth client secret, refresh token, passwords, session secrets). Use Worker variables/secrets. Folder IDs and example values must be placeholders.
- Keep `worker.js` a single dependency-free file so it can be pasted into the Cloudflare dashboard.
- Security behavior is covered by tests (uniform 404, video/size blocking, session checks, hotlink rules). Do not weaken a guard without changing its test on purpose and saying so in the PR.
- UI authentication always fails closed. There must be no mode that disables it; unknown `AUTH_MODE` values are a config error. In access mode the Worker must verify the Cloudflare Access JWT (RS256 signature, issuer, audience, expiry), not just trust that Access is in front. Do not weaken these checks without changing their tests on purpose and saying so in the PR.
- Public files must never expose directory listings; public 404 responses must stay identical for "missing", "folder", and "blocked".
- README, code comments and commit messages are in English. The UI is bilingual (Indonesian and English): every UI string lives in the `I18N` table in `worker.js`, and a new string must be added to BOTH languages (a test fails on any missing key).
- `worker.js` exports only `default`. Do not add named exports (test hooks, helpers); tests re-import the module for fresh state.
- Be explicit about what is tested with mocks versus verified on real Google/Cloudflare accounts. Nothing here has been verified against real accounts unless the PR says so.
