# Review triage

How to decide on a review finding, whoever posted it. Bots come and go and
change behavior; this file names none of them. Learn who is reviewing a PR
from the PR itself (thread and comment authors, `gh pr checks` names), not
from a list.

## Every finding

1. Read the code it points at, and its callers, before deciding.
2. Check the claim against the current head. Findings go stale: a later
   commit may already fix it, or it may cite lines that moved.
3. Judge **materiality**, not bot severity tags (bots routinely mislabel real
   security or correctness bugs as `Minor`/`P3` and style nits as `P2`).
   Reproduce suspected blockers when you can, but reproducing a speculative
   edge case or pre-existing quirk does **not** make it an in-PR fix.
4. Decide: **fix**, **dismiss with a disproof or scope boundary**, or **escalate**.

## Fix

Only defects introduced by code this PR adds or changes that cause **wrong
user-visible behavior, a security invariant break, a contract break, a race,
or data loss**. Fix it in this PR with a test that fails without the fix
(when it clears the regression bar), reply with the commit, and resolve.

Do not fix wording micro-qualifications, speculative edge-case hardening,
external spec-parity deltas, or pre-existing bugs in this PR just because
they are easy to patch.

An **Out of scope** comment on a hunk this PR added: revert the hunk (file
a follow-up issue if it fixed something real), reply with the commit, and
resolve. If the change needs that hunk to work, reply saying why and
resolve.

## Dismiss with a disproof or scope boundary

Reply with the one fact or boundary, then resolve. Common shapes:

- **Direction change or out-of-scope ask from a human / teammate review.**
  Do not silently absorb a redesign, an external spec-parity list, or a
  20-item review dump into an open PR: late drive-by edits break working
  code and restart CI and bots. Separate clear in-scope blockers (fix those)
  from everything else (list as follow-ups, leave direction calls unresolved
  as escalated for the PR owner to decide, and never resolve a human's
  design thread unilaterally).
- **Pre-existing.** `git blame` or `git log -L` shows the flagged lines
  predate the branch. Even if real and reproducible, do not pull it into
  this PR: open a follow-up issue/ticket, cite it, and resolve. A
  pre-existing security break never goes in a public issue: report it
  privately as `SECURITY.md` says, and escalate the thread (see Escalate).
- **Wording or edge-case hardening.** A doc/changeset micro-qualification
  that does not fix a factual error, or defensive hardening for an exotic
  edge case (like `__proto__` CSS tag names or synthetic host overrides).
  Decline as out of scope and resolve.
- **Low-value test request.** A reviewer asks for a test without naming a
  realistic regression that TypeScript, lint, and existing tests miss.
- **Misread library semantics.** Cite the library source or docs (Playwright,
  the AI SDK, agent-device, node).
- **Already guaranteed.** Name the shared helper, type, closed schema, or
  `e2e/engine` contract that makes it impossible.
- **Intentional tradeoff.** Link the PR body line, the commit body, or the
  `AGENTS.md` rule that states it.
- **A tool rule that contradicts a repo rule** in `AGENTS.md`. Cite the repo
  rule.

## Escalate, never dismiss alone

The security invariants in `AGENTS.md` (secrets, fill authorization, tool
call authorization, navigation policy, sessions, report escaping), the public
contract (`dist/*.d.ts`, `tests/types/sdk-types.ts`, `e2e/engine`), wire
schemas, peer ranges and release config, and CI gating (`filters.yml`,
required checks). Fix it if this PR broke it; otherwise reply, leave the
thread unresolved, and ask the PR owner (babysit, "Hand off").

## Patterns reviewers keep catching here

Code patterns, not bot behavior. The `ship-pr` self-review checks these
before any reviewer does.

1. Deadline arithmetic: a short remaining budget skips work that would have
   succeeded, or an expired deadline accepts a transitional or empty screen.
2. One failure masquerading as another error code: a store outage read as a
   stale recording, a swipe timeout read as `LOCATOR_NOT_FOUND`, an operation
   timeout read as `STEP_TIMEOUT`.
3. Secrets reaching an artifact, download, session envelope, report, or
   model input through a path the redaction does not cover.
4. Trace cache keys or entries not changing when an input does (launch
   arguments, permissions, `unique()` values, URL encoding), so replay picks
   the wrong action; recordings evicted by a failure that was not theirs.
5. In-page code trusting the page: app overrides of `JSON.stringify`,
   `Function.prototype.toString`, prototypes, or `instanceof` across frames.
6. Hidden nodes, frames, or options entering an observation, or a
   visibility filter that one query path applies and another skips.
7. String edge cases: substring vs exact match (`Row 12` vs `Row 120`),
   whitespace-only values collapsed away, Unicode slicing, BOMs, filename
   byte limits.
8. Reruns and repeats: `--last-failed`, `--repeat-each`, and retries losing
   evidence, or a folded report and its GitHub comment disagreeing.
9. A value the code accepts that the wire schema rejects, or the reverse.
10. Process lifecycle: a signal, timeout, or cleanup path that leaves a
    process, handler, or terminal state behind.
11. Platform leaks: macOS-only tools in an Android path, POSIX paths or
    symlinks on Windows.
12. A new build input or benchmark dependency missing from
    `.github/filters.yml`, so the benchmark suites skip a change they cover.
13. Core naming an engine noun (`Web`, `browser`, `page`, `route`,
    `playwright`) outside the `init` presets.
14. A scripted rename of our API spelling (a fixture name, a call shape)
    that also rewrote another library's code: a Playwright `page.getByRole`
    in a migration sample, a raw `Page` from `surfaceOf`. Grep the diff for
    the old spelling on receivers that are not ours.
15. Negative-only security tests: dropping a result or reason makes absence
    and size checks pass. Assert the expected redacted value exists before
    checking that the secret is absent or the value is bounded.

## Keeping this file useful

Add a dismissal shape or a code pattern only when it is about the code or
the repo, never about a specific bot. When the same pattern gets caught
twice, it belongs in a lint rule, a type, or a test, not here: propose one,
and delete the line once it lands.
