---
name: ship-pr
description: Take finished work in e2e-inc/e2e to a PR a human can review without fighting CI or bots - checks, verification against the built packages, a fresh-context self-review, the PR itself, then babysitting to the Ready for Human Review label. Use whenever you are asked to open, create, ship, or submit a PR, or when implementation is done and the next step is review.
metadata:
  internal: true
---

# Ship a PR

Opening a PR is not the finish line. The finish line is a PR labeled
`Ready for Human Review`: verified against the built packages, reviewed by a
fresh pair of eyes, green, and every bot thread handled. A human should only
ever spend time on judgment.

Run every step. If one cannot run, say which and why in the handoff instead
of skipping it quietly.

## 1. Checks

**Important:** first put each new docs fact where
[authoring-docs](../authoring-docs/SKILL.md#important-where-a-fact-goes)
says (edge cases and fix details go to `docs/reference/`, not a guide), then
run its shortening pass on every guide section that grew (`docs/**/*.mdx`
outside `docs/reference/`). A reference page the
change touches follows
[authoring-docs, Reference pages](../authoring-docs/references/reference-pages.md)
instead: `## Reference` first, minimal summary tables, every fact kept. The
checks below then catch an anchor either pass broke.

Run what covers what you touched, building **once**, and fix everything:

```bash
pnpm check                                     # builds dist once + lint, dead code, typecheck, error codes, peer ranges, docs
pnpm --filter <touched-pkg> run test:unit      # no test:unit: `test` if it only runs vitest, else vitest run <file>; *.e2e.ts via the e2e CLI (verify)
```

A change under `packages/core` also runs `packages/e2e`'s tests, which cover
core's behavior.

Do **not** run full-repo `pnpm test`, `pnpm test:testbed`, `pnpm test:web-benchmark`,
or `pnpm bench:ab` locally by default: each root test script triggers another
full `pnpm run build`, and CI's parallel shards own the full matrix. Run a
specific testbed or benchmark file directly against the already-built `dist`
(see step 2), and run `pnpm bench:ab` only when the PR claims a speedup or
changes the runner, the agent loop, or an engine.

Then the repo rules `pnpm check` cannot see (`AGENTS.md`, "Contracts"):

- A user-visible change to a published package adds a `.changeset/` entry,
  bumped `patch` on `0.x` even for a feature. `minor` only when the change is
  breaking (summary opens `**Breaking:**`) or the maintainer calls a big
  release (`**Release:**`).
- Behavior changes update the docs in the same change, "not implemented
  yet" callouts included, and `skills/e2e/` when it describes the changed
  surface. A fix edits a guide only where the guide is now wrong; the exact
  rule goes in the `docs/reference/` entry.
- A public API change reviews the emitted `.d.ts` and updates
  `packages/e2e/tests/types/sdk-types.ts`; a wire change edits the schema,
  both fixtures, and the producer together.
- A new build input or benchmark dependency goes into `.github/filters.yml`.
- A new integration, CI service, or migration guide gets the vendor's logo
  on every card that links to it, never a Font Awesome placeholder, and a
  card on its section's overview (`pnpm docs:check` checks both).
  A package PR needs this as much as a docs PR.

## 2. Verify

Prove the change with the [verify](../verify/SKILL.md) skill on the surface
it touches: the built CLI on the testbed or a benchmark, the MCP server, a
scratch project for `init`, or the docs site. Bug fixes capture main against
the branch. Keep the output and any video for the PR.

Capture the evidence `## Verified` will need while the builds are warm
([writing-pr](../writing-pr/SKILL.md) has the table): `pnpm bench:ab` when
the PR claims a speedup or changes the runner, the agent loop, or an engine, and a
`pnpm record:terminal` recording, main beside the branch, when the terminal
output or UI changes. Keep each command you ran and its output: they go into
the `Commands and output` fold.

## 3. Self-review in a fresh context

The agent that wrote the change does not get to judge it. Run **one** fresh
review pass: spawn a reviewer with no memory of this conversation (a
subagent, or a new session) and give it
[references/review-prompt.md](references/review-prompt.md) with the base
branch filled in. Verify each finding against the code before editing: fix
real defects inside the PR's scope, reject pre-existing or out-of-scope asks
(list them under the PR's `Not in this PR` fold or handoff), then re-run
only the targeted build/test for what the fixes touched (skip re-running
tests after docs-only or comment-only edits). A fix that changes behavior
step 2 captured gets step 2 again, so the evidence matches.

No way to spawn a reviewer: re-read the whole diff cold against the same
prompt yourself, and say so in the handoff.

## 4. Commit and open

- Branch off an up-to-date `origin/main`. Commits follow Conventional
  Commits.
- Title and body with the [writing-pr](../writing-pr/SKILL.md) skill. The
  body is the context a reviewer cannot get from the diff: why the change
  exists, what it does to the public API and to existing users, and the
  trade-offs you took. The flow, the file paths, and the commands from
  step 2 go in folds. You hold that context now and the reviewer never
  will, so write `## Why` from what you learned while building, and
  `## Trade-offs` when you weighed a real alternative or took on a cost. Before opening:
  - every change a user or caller meets is under `## What`, visible or in
    its fold, and the body claims nothing the diff does not do
  - at most 180 visible words, three bullets per section
  - the [unslop](../../../.claude/skills/unslop/SKILL.md) pass on the title
    and body
- For an e2e team member, the title ends with the Linear ticket id so the
  merge closes the ticket: search Linear yourself when you have a Linear
  tool, otherwise ask the user for it
  ([writing-pr, Title](../writing-pr/SKILL.md#title)).
- Open it ready, not draft:
  `gh pr create --base main --title ... --body-file <file> --attach <each screenshot and video>`
  (`gh` 2.99+).
- Multi-PR change: open every layer, each based on the one below, before
  babysitting.

## 5. Babysit

Hand the PR to the [babysit](../babysit/SKILL.md) skill and run it to the
end: green, threads handled, `Ready for Human Review` label. For a stack,
babysit bottom-up; a layer is labeled only when it is ready on its own.
On a PR from a fork the label comes from a `/ready` comment; babysit's
"From a fork" section has the gates.

## After it is open

Any later push to the PR, from you or a later session, goes through
[writing-pr, After every push to an open PR](../writing-pr/SKILL.md#after-every-push-to-an-open-pr):
edit the description in place to match the change, never by appending,
then babysit again, because the push removed the label.

## Handoff

Reply to the human with:

- the PR URL and its label state
- what you fixed from review, what you dismissed and why
- anything left for them: escalated threads, parts you could not verify,
  scope you declined, and any question you still have about the approach.
  Open questions go here, not into the PR body

The PR body already explains the change and how it was verified. Do not
repeat either here.
