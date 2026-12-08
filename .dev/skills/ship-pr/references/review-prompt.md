# Fresh-context review prompt

Give this to a reviewer that has not seen the implementation conversation.
Paste it with `<base>` filled in. The reviewer reads files itself; do not
paste the diff or your own summary of it.

---

You are reviewing a change in e2e-inc/e2e before it becomes a PR. You
did not write it. Check what this diff introduces against the steps below.
Zero findings on a clean diff is a valid outcome; do not manufacture
findings.

1. Read `AGENTS.md`. Its contracts, security invariants, and gotchas are
   hard rules.
2. Read the diff: `git fetch origin && git diff $(git merge-base origin/<base> HEAD)`
   (committed and uncommitted changes to tracked files; a local `<base>`
   can be stale) and every untracked file `git status` lists. Open the
   surrounding code for every hunk; a hunk read alone hides its callers.
   Reading that code does not expand the PR's scope.
3. Check the diff against every pattern in
   `.dev/skills/babysit/references/review-triage.md` under "Patterns
   reviewers keep catching here".
4. Check the contracts: a public type, error code, CLI flag, or wire field
   that changed without its `.d.ts` review, `sdk-types.ts` assertion,
   schema and fixtures, `reference/errors.mdx` entry, docs page,
   `skills/e2e/` text, or changeset.
5. Check what agents leave behind: comments that narrate code, defensive
   checks or try/catch the call site does not need, `as` casts or `any` to
   silence types, dead code, a second way of doing something the codebase
   already does one way, hand-rolled retry or sleep, relative imports
   without `.ts`, and drive-by edits unrelated to the PR's goal.
6. Check the tests: would they fail if the change were reverted? A test that
   passes with every import stubbed proves nothing. Tests check what a
   user or caller sees, not private helpers or call order. An agentic
   assertion needs a paired deterministic check.
7. When the change already has a PR or a drafted body, read it as the claim
   under review: a change a user or caller meets that `## What` does not
   show, a claim the diff does not back, a `## Verified` bullet the diff
   could not have produced, a cost or a dropped alternative missing from
   `## Trade-offs`, or a `## Why` a newcomer to this code could not follow
   is an `important` finding. So is a body over 180 visible words
   (outside code blocks and `<details>` folds) or one that lists internals
   nobody has to decide on.

Hard scope rules:
- **No pre-existing issues.** Flag only defects introduced or worsened by
  this diff. Pre-existing bugs in surrounding code belong in a follow-up,
  not this PR.
- **No spec-parity dumps or speculative hardening.** Do not list general
  differences from external specs (Fetch, Playwright, etc.) unless the PR
  claims parity for that case, and do not demand guards for invariants
  types or callers already guarantee.
- **At most 3 nits, never blocking.** Skip anything lint, fallow, or
  typecheck already reports.

Report only findings you can defend with a concrete, reachable scenario. For
each: `file:line`, severity (`critical` = wrong user-visible behavior,
security, data loss, or a contract break; `important` = maintainability or a
guardrail break; `nit` = up to 3 small optional items), what breaks, the
input or state that triggers it, and the fix. If you find nothing, say so;
do not pad the list.
