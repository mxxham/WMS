# Release to production

Production is the Vercel project `ckb-wms-v2` (`prj_Xf6gfh9yyULNseB2hI0JitmO00RX`,
team `ilham36677-9757s-projects`). Aliases: `ckb-wms-v2.vercel.app`, `k-one.fun`,
`www.k-one.fun`.

The project is linked to GitHub `mxxham/WMS`. **Vercel's production branch is currently
`main`**; a push to `integrate-bin-system` builds a preview deployment (branch alias
`ckb-wms-v2-git-integrate-bin-system-…vercel.app`), not production.

## One-time change to make `git push` go live

In the Vercel dashboard open Project `ckb-wms-v2` -> Settings -> Git -> Production
Branch, set it to `integrate-bin-system`, and save. After that every push to
`integrate-bin-system` builds straight to production. (The API MCP tools do not expose
the project-link update, so this one click has to be done in the dashboard.)

Until that is changed, either:

- merge `integrate-bin-system` into `main` and push `main`
  (`git push origin integrate-bin-system:main`), which triggers the production build, or
- promote the new branch preview deployment to production (Vercel dashboard or
  `tools.vercel.request_promote` from an OpenCode session with the Vercel MCP).

## 1. Make the change locally

Edit the code in `C:\Users\muh.roykhan\WMS` on `integrate-bin-system`. Do not commit
`.env*`, `.vercel*`, `data/`, `out*/`, or local audit Markdown files.

Check it before committing:

```powershell
npm run typecheck
npm run lint
npm test
npm run build
```

The tools live in `C:\Users\muh.roykhan\tools\git\cmd` (git) and
`C:\Users\muh.roykhan\tools\node` (node/npm). Both were added to the user PATH, so a
new terminal or OpenCode session picks them up.

## 2. Commit and push

```powershell
git status
git add <changed files>
git commit -m "feat(scope): short description"
git push origin integrate-bin-system
```

Git identity for this checkout is `mxxham <m.ilhammaulana@student.president.ac.id>`.
Git Credential Manager stores the `mxxham` GitHub account; if the push asks, finish the
browser sign-in.

## 3. Make it live

After the one-time production-branch change, `git push` is enough. Verify the new
production deployment is READY with the pushed `githubCommitSha` and `target:
production` (Vercel dashboard or `tools.vercel.list_deployments` in OpenCode).

Until the branch setting is changed, make it live with one of:

- `git push origin integrate-bin-system:main` (fast-forwards `main` and triggers the
  production build), or
- once the branch preview build is READY, promote it: Vercel dashboard "Promote to
  Production", or `tools.vercel.request_promote` with that deployment id from OpenCode.

Health check after it is live:

```powershell
(Invoke-WebRequest https://ckb-wms-v2.vercel.app/login -UseBasicParsing).StatusCode   # 200
```

## 4. Database migrations (when a release adds one)

Production Supabase project `ckb-wms-v2` is `kqhdygybawsljpyunjat`. Applied migrations
are tracked remotely and match the 168 files in `supabase/migrations/` through
`0168_wms_day_bin_last_out.sql`. Production records `0168` under history version
`20261211085615`; reconcile the label before the next `supabase db push`
(`npm run db:status`, `npm run db:push:dry`) so the migration is not applied twice.
Apply schema changes **before** deploying code that depends on them.

## 5. Roll back

In Vercel, promote the previous READY production deployment (instant rollback), or from
an OpenCode session call `tools.vercel.request_rollback` with the previous deployment id.
The known-good baseline before this release is `dpl_6ZcWXyfJjsVHRZEJVjKpGf8fnGAq`
(commit `47c9767`). No existing database migration is reverted; ship a new forward
migration if the schema must change back.
