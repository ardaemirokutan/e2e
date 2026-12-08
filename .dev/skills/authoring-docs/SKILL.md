---
name: authoring-docs
description: Use when writing, editing, rewriting, or shortening any page on the docs site (docs/**/*.mdx), including cleanup passes on legacy pages, requests to make a page shorter, a page or entry under docs/reference/ (which has its own Next.js-style shape), the docs page of a new integration, CI service, or migration guide (which needs the vendor's logo), any docs change for an API or behavior that isn't released yet (which needs the version that ships it), and every fix or feature PR that touches a docs page.
metadata:
  internal: true
---

# Authoring docs

Readers skim. They read the headings, the first sentence of each section,
the code blocks, and the tables, then leave. A guide shows the common path
and links the rest. A reference page holds everything else.

Model pages: `docs/explore.mdx` and `docs/quickstart.mdx`. When in doubt,
copy their shape. Not for `skills/e2e/`: agents read it start to finish, and
the interactive components don't render there.

## IMPORTANT: where a fact goes

**Decide this before you write a sentence.** Guides grow back after every
cut because fix and feature PRs add a true but rare fact to them. A guide
only gets what most of its readers act on.

| The fact | Goes to |
| --- | --- |
| What a reader types or sees on the common path: setup, the main options, default behavior | the guide |
| An edge case, limit, ordering rule, platform exception, or interaction between options | the API's entry in `docs/reference/`, or the reference section that already holds its neighbors |
| An error code and when it fires | the entry's `Throws` table or `docs/reference/errors.mdx` |
| How it works inside, why it's built this way, what changed while building it | the PR body or changeset, never the docs |

A diagnostic table readers look up while debugging, such as
`step.cache.write` in `docs/cache.mdx`, stays in its guide.

- **A bug fix edits a guide only when the guide now says something false.**
  Fix that sentence in place, no longer than it was. Don't add a sentence
  that describes the fix. The exact rule the fix introduced goes in the
  reference entry, or nowhere when the old behavior was only a bug. It gets
  a version marker only when a reader on an older release would rely on
  the old behavior ([Unreleased APIs](#unreleased-apis)).
- **`skills/e2e/` follows the same rule.** A fix edits it only where it now
  says something false.
- **A feature adds the least a reader needs to use it**: one or two
  sentences and one example in the guide, linking the reference entry for
  options, limits, and errors.
- **A reviewer asking to "document" a case**, human or bot, gets it in the
  reference entry, not the guide. If the API has no entry yet, add one
  there, or fold the fact into an `Accordion` in the guide.
- **Don't name the mechanism** in a description, lede, or warning: no
  protocol, accessibility tree, library, or internal step unless the reader
  configures it. "Launches your Electron app and drives its windows", not
  "reads each window through Chromium's accessibility tree over the
  DevTools protocol".

Examples of facts that landed in the wrong place and were moved:

- The shared Electron binary download wait (#2470) went into the Electron
  guide's setup. Its only readers set `ELECTRON_OVERRIDE_DIST_PATH`, so
  #2555 moved it to `executablePath` in `docs/reference/electron.mdx`.
- "Learn from the Electron engine", a table of what the contract assumed
  while the engine was built, was history no reader acts on. #2555 cut it.

## Shortening pass

**Run this pass when a guide section grows**: a new section, or an edit
that adds a paragraph or more. A first draft is always too long, and an
added paragraph often repeats a fact the page already has. A fix that only
corrects or deletes text needs no pass.

In a fix or feature PR, the pass covers the sections that grew.
Don't restructure the rest of the page. A whole-page cleanup is its own PR,
one page per PR ([Rewriting a legacy page](#rewriting-a-legacy-page)).

On a reference page the pass is narrower: merge a fact said twice and keep
each summary table to its minimum, but cut no fact. A reference page is a
lookup, so it stays complete
([Reference pages](references/reference-pages.md)).

Work the cuts in this order:

1. **Cut what the reader doesn't act on.**
   - Internals, history, and design reasons
     ([Where a fact goes](#important-where-a-fact-goes)).
   - Edge cases: move each to the reference entry if it isn't there yet,
     then cut it from the guide.
   - A list inside a warning or note. "Its API and behavior can change in
     any release" covers every member it would list.
   - An agent prompt that [Copy agent prompt](references/copy-agent-prompt.md)
     says to skip.
   - Next cards the reader doesn't need next, down to two. Each card says
     what the reader does there, not what the page records.

   Keep a guarantee the reader would otherwise doubt, even when it reads
   like "works as it does locally". Check whether another page says it can
   fail. `reference/web.mdx` says a provider without `downloads` fails, so a
   provider page keeps the line that downloads work.
2. **Merge what's said twice.** Each fact has one place.
   - The description, lede, and first warning say three different things,
     not one thing three times.
   - A lede paragraph that previews a section becomes a link to it.
   - A "Before you start" whose items fit in two short sentences becomes a
     `Note` in the first task.
   - A section that explains one option moves under the config that sets
     it.
   - A list and a table that describe the same fields become one table.
   - A list of limits or caveats copied from another page becomes a link
     to the page that owns it.
3. **Fold what only some readers need.** An optional path with its own
   install and example goes into an `Accordion`. The visible text keeps the
   rule every reader must follow.

Measure before and after, and compare the page with its sidebar neighbors.
The word count is rough (it misses indented fences and counts JSX), so
compare counts only between versions of one page:

````bash
wc -l docs/integrations/*.mdx
awk '/^```/{c=!c;next} !c' docs/electron.mdx | wc -w   # prose, roughly
````

Shortening adds claims. Check each new sentence:

- **A caveat moves with its claim.** Cut "external state stays shared" from
  the lede, and "every retry starts from the same state" becomes a promise
  the code doesn't keep.
- **A sentence that replaces three is a new claim.** Check it against
  `src/`. "`workers` sets how many machines run" was wrong: in `'attempt'`
  scope each worker slot runs a warm machine and a branch.
- **A leftover fact gets a heading, a reference entry, or gets cut.** Don't
  park it under the nearest heading.

When the user asks how to shorten a page, show the plan before you edit:
the cuts grouped by kind with rough line savings, then the target outline.

In the PR body, list in one line each the facts you cut that no other page
holds, with the reason. A fact you moved needs no entry; the diff shows it.
Report the line and word counts before and after.

## Page skeleton

```
---
title: <noun the reader searches for>
description: <one short sentence: what the reader can do with it>
---

<lede: 1-3 sentences. What it is and what the reader gets.>

<optional: Warning, Video, or screenshot>

<optional: Copy agent prompt, when an agent can do the whole task>

## <task heading>            (one per task, in the order the reader does them)

## Next

<CardGroup cols={2}> 2-4 next pages, one line each </CardGroup>
```

- **Lede.** Define the thing in the first sentence. No "In this guide you
  will", no "e2e is a powerful", no mechanism. If the reader stops here,
  they still know what the page is about.
- **Put the fast path first.** Ask what most readers of this page came to
  do: the default setup, the common command. Make that the first task
  section, unless an earlier task is a prerequisite.
- **Headings name a task or a question**: "Install the skill", "Point at
  your app", "What the agent does". The heading list alone is a usable
  table of contents. Don't use "Overview", "Introduction", "Details", or
  "More information".
- **First sentence of each section carries the point.**
- **One idea per section.** One level of `###` is fine for a group of tasks
  under one path, like "Set up manually" in the quickstart. Never deeper.
- **End with a `CardGroup` of 2-4 cards**, one line each on why to go there.
- **Link to depth instead of repeating it**: "See
  [Starting your app](/web#starting-your-app)."

## Showing less at one time

Fold content that most readers don't need. Choose the component by the
question the reader asks:

| The reader... | Use | Example |
| --- | --- | --- |
| picks one of several paths (platform, provider, OS) | `Tabs` | Web / Mobile, Subscription / API key |
| picks a package manager | `CodeGroup` with `npm`, `pnpm`, `bun` | every shell block that runs `npx` or `npm install`/`ci`, checked by `docs:check` |
| follows an ordered setup | `Steps` | Quickstart "Run your first test" |
| may want a full example or edge case | `Accordion` | "Example web config and test" |
| may want a long procedure that isn't the point of the page | `ShowMore` | Bug bash "What the agent does" |
| compares 3+ options with the same fields | table | plan -> login command |
| must not miss a requirement | `Note`, at most one per section | Node.js version |
| can lose data or leak a secret | `Warning` | unmasked video with a typed password |
| wants to see the result | `Video` with a one-line caption | `init` recording |

- The text that stays visible must make sense without the folded part.
- Don't put the only copy of a required step inside an `Accordion` or
  `ShowMore`.
- Don't nest tabs in tabs. An `Accordion` inside a `Tab` is fine.
- Give a `ShowMore` a unique `id`.
- Indent a bullet list inside an indented component at least as far as
  the component's tags, as the `<Tab>` blocks in `docs/mobile.mdx` do. A
  closing tag indented as far as the text after a `- ` marker joins the
  last list item, even across a blank line, so the page doesn't compile as
  MDX. `pnpm docs:check` fails on it.
- About one screen of visible content between two headings. If more,
  fold it, cut it, or split the section.

## Tone: plain developer English

Write the way a senior engineer explains something to a teammate: clear,
direct, natural. `unslop` applies to every sentence.

- **Write naturally.** Use contractions (`don't`, `it's`, `you'll`) and
  natural phrasing (`once`, not `one time`; `doesn't call a model`, not
  `makes no model calls`).
- **Keep `"that"` when dropping it makes a reader backtrack**: "the tests
  that a filter skipped".
- **Vary sentence length.** Procedures stay crisp, one step per sentence;
  explanations don't read like a list of 10-word stubs.
- **Active voice, present tense**: "e2e downloads a browser". Say `e2e`,
  not `the runner`, unless the distinction matters.
- **Condition first**: "In CI, e2e ignores `reuseExisting`. Use port `0`
  instead."
- **Short paragraphs** (1-3 sentences), main point first.
- **One term per thing.** A step is a step, a run is a run.
- **Say what happens, not the code**: "e2e stops with a config error", with
  exact error codes left to the reference.
- **No em dashes, en dashes, or spaced hyphens.** Use periods, commas, or
  colons.
- **Plain words**:

  | Write | Not |
  | --- | --- |
  | use | utilize, leverage |
  | make sure | ensure |
  | start, stop | initiate, terminate |
  | show | display |
  | check | inspect, verify (for a reader's action) |
  | about | approximately |
  | to | in order to |
  | if, when | in the event that |
  | (cut) | simply, just, easily, seamlessly, powerful, load-bearing |

```
Before: A log of up to 40 lines inside 8 KiB is quoted whole; otherwise the
        quote keeps up to 20 lines from each end, with `[startup output
        omitted]` between them, and for a log past 8 KiB those lines come
        from its first and last 4 KiB.
After:  e2e quotes short logs in full and trims longer ones to the start and
        end. See the command reference for the exact limits.
```

## Rewriting a legacy page

A cleanup is a rewrite of the shape, not a copy edit. One page per PR, so
the reviewer compares old and new side by side.

1. **Sort the facts.** List every claim, option, default, and caveat, and
   put each in a column of [Where a fact goes](#important-where-a-fact-goes):
   guide, reference, or cut.
2. **Check them against `src/`.** Status prose drifts. Fix or delete claims
   that no longer hold, including "not implemented yet" callouts.
3. **Find the reader's tasks.** Each becomes a heading, fast path first.
4. **Write the lede and headings first.** Read them alone. If they don't
   explain the page, fix them before the body.
5. **Move reference facts** that aren't in their entry yet, in the same PR.
6. **Write the body, then fold** with the component table.
7. **Run the shortening pass** and the tone rules.
8. **Add a copy agent prompt** if an agent can now do the whole task.
9. **Keep URLs and anchors stable.** For a renamed heading, search
   `/<page>#<anchor>` across `docs/`, `skills/`, `README.md`, and
   `packages/*/src`, and `](#<anchor>)` and `href="#<anchor>"` in the page
   itself. A moved page gets a redirect in `docs/docs.json`.

## Navigation

- **Guides and explainers are one group.** A walkthrough
  (`docs/page-object-model.mdx`) and an explainer (`docs/security.mdx`) both
  go in "Guides" in `docs/docs.json`. Don't add a "Deep dive" group.
- **Keep the sidebar flat.** A page goes into one of its tab's groups, or
  straight into a tab that lists pages without groups (Examples), never into
  a group nested in another group. When a group grows long, merge pages or
  move some to a group they fit better.
- **A page linked from others but not listed** goes into a top-level group
  with `"hidden": true` in the Documentation tab, as the integrations
  overview does.
- The sidebar shows an `icon` on each group, never on a page. Don't set
  `icon:` in a page's frontmatter; `pnpm docs:check` fails on one.

## Unreleased APIs

**Mark every API you document before it's on npm with the version that
ships it**: "Available from `e2e` 0.27.0." The site builds from `main`, so
a page shows an API the moment it merges. Get the version from
`pnpm changeset status --verbose`, and read
[Unreleased APIs](references/unreleased-apis.md) for which package to name,
where the line goes, and changed behavior. `pnpm docs:check` fails on a
version no release will ship.

## Vendor pages, agent prompts, reference pages

Read the matching file before you write one of these:

- A page under `docs/integrations/`, `docs/ci/`, or `docs/migrate/`, other
  than an `index.mdx`, needs the vendor's SVG logo, from its own site or
  press kit, on every card that links to it;
  `pnpm docs:check` names what is missing. A near-black mark needs a
  `filter: invert(1)` rule in the site's styles, like Expo's and TestMu
  AI's: say so in the PR. No logo: ask the user, never a placeholder.
- A page a coding agent can complete end to end gets a copyable prompt:
  [Copy agent prompt](references/copy-agent-prompt.md).
- A page under `docs/reference/` has its own shape and keeps every fact:
  [Reference pages](references/reference-pages.md).

## Translations

English is the source of truth. An English change needs no translated
change, but moving, deleting, or renaming an anchor on an English page does
the same to its translations. Read [Translations](references/translations.md)
before you edit a translated page.

## Before you commit

- [ ] Every new fact is in the right place
      ([Where a fact goes](#important-where-a-fact-goes)): a fix added no
      sentence to a guide, and edge cases went to `docs/reference/`.
- [ ] The shortening pass ran on every guide section that grew, measured
      before and after; on a reference page, duplicates merged and no fact
      cut.
- [ ] Every new or merged sentence was checked against `src/`.
- [ ] Reading only the headings and first sentences explains the page.
- [ ] Every shell block that runs `npx` or `npm install`/`ci` is a
      `CodeGroup` of npm, pnpm, bun.
- [ ] A full example lives in `docs/examples/`, is listed in `EXAMPLES` in
      `scripts/check-docs-examples.ts`, and typechecks with
      `pnpm --filter @e2e-dev/docs typecheck`.
- [ ] An API not on npm yet says "Available from `<package>` <version>".
- [ ] A vendor page has its logo on every card and an overview card.
- [ ] Links and anchors resolve; moved pages have redirects and took their
      translations along.
- [ ] `pnpm docs:check` passes.
