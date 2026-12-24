# Recorded Vercel responses

Sanitized responses from the MONO-421 host probe, local date 2026-11-15, Vercel
CLI 59.5.0, project `mono-deploy-probe`. `scripts/deploy.test.mjs` and
`scripts/linear-sync.test.mjs` read their `response`; nothing here makes a
network request.

| File | Observed result |
| --- | --- |
| `05-project-before-rollback.json` | Project read before a rollback |
| `06-domain-read-before-rollback.json` | Production alias on a ready deployment |
| `11-new-deploy-ready-staged.json` | A production deployment created during rollback stays `READY`/`STAGED` until an explicit promote |

`provenance.json` lists the replaced account values and the SHA-256 of each file.
The full probe record (rollback, promote, protected URLs, 26 more captures) is in
git history: `git show v0.85.0:scripts/fixtures/vercel/README.md`.
