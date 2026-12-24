# webevm

How to work on this repository is in its own documents: `CONTEXT.md` (the words), `docs/adr/` (the decisions), `work/` (tasks, specs and notes, under the dorfl work contract in `work/protocol/`), and `packages/webevm/README.md` (the package's contract).

## Shipping

"Ship it" for a change here means, in order:

1. **Review.** A read-only reviewer subagent reviews the diff against `main`, with the tests in view: every behaviour the change adds or could break has a test that would fail without it, on both engines (default and revm) where the engine matters. Fix and review again until it approves.
2. **Test locally.** `pnpm build`, then the full suites: `pnpm -C packages/webevm test`, `pnpm -C packages/devnode test`, `pnpm -C packages/node test`, `pnpm -C packages/benchmarks test`, and the revm specs again on evm2, `pnpm -C packages/webevm test:evm2` and `pnpm -C packages/devnode test:evm2` (Chromium and WebKit; the benchmarks hold the cross-backend gas gate and the bundle-size pins, re-pinned in the same change if the bundle moved). Stop every browser and server you start.
3. **A changeset.** Every user-visible change carries `.changeset/<name>.md` naming the bump. The packages are 0.x, so a breaking change is a `minor`; list behaviour changes plainly in the changeset.
4. **Push to `main`** as a fast-forward (never `--force`). `ci.yml` then runs the full matrix on the push; wait for it to pass.
5. **Release.** `release.yml` opens or updates the "Version Packages" pull request. It also carries every changeset already on `main` and not yet released, so check what it bumps, and ask the human before merging if it releases more than the change being shipped. Its CI run is parked as `action_required`: approve it (`gh api -X POST repos/wighawag/webevm/actions/runs/<id>/approve`) and wait for it to pass, then merge the pull request. The merge's `release.yml` run publishes to npm through trusted publishing (no token) and pushes the tags. Confirm on the registry (`curl -s https://registry.npmjs.org/webevm`, the `npm view` cache lags by minutes).
6. **Downstream.** The template tree consumes webevm (jolly-roger's embedded chain, then template-commit-reveal and the games built on it). A release they should have is cascaded by the tree's maintainer policy (jolly-roger `origin/work:docs/plans/README.md`), never pushed into a node from here. Ask the human before starting a cascade.
