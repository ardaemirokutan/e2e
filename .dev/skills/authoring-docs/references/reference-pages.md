# Reference pages

Pages under `docs/reference/` follow the Next.js API reference shape
(`nextjs.org/docs/app/api-reference`). A reader looks a member up in a table
at the top and finds its details one click down. Model pages:
`docs/reference/app.mdx` (one group) and `docs/reference/screen.mdx`
(several groups).

````
---
<frontmatter>
---

<lede: 1-3 sentences that define the thing>

```ts title="tests/<name>.e2e.ts"
<one minimal, realistic example>
```

## Reference

### <Group>             (only when the page has more than one group)

| Method | Returns |      (summary table, one row per entry, linked)

#### <entry>            (### on a one-group page)

## <Behavior, Budgets, Setup, ...>   (explanatory sections, after Reference)

## Types
## Examples
## Related
````

## Headings

- The first `##` after the lede is always `## Reference`, on every page.
  Never Members, Methods, Entry points, or Overview there. Groups under it
  name what they hold: Queries, Options, Hooks, Commands.
- The site gives `##` to `####` an anchor and a line in "On this page".
  `#####` gets neither. So entries are `###` on a one-group page and `####`
  on a page with several groups.
- An entry's sub-part that lands at `#####` and is linked from anywhere gets
  `<a id="<slug>" />` on the line before it. `node scripts/check-docs-anchors.ts`
  counts that id.
- Explanatory sections (rules, behavior, budgets, setup, installing) come
  after `## Reference` as `##`, then `## Types`, `## Examples`, `## Related`.
- Heading text that anything links to keeps its exact words. Slugs drop
  backticks and turn dots into hyphens (`agent.act` is `#agent-act`); a
  backticked camelCase name stays one word (`renderMarkdownReport` is
  `#rendermarkdownreport`).

## Summary tables

Each group opens with one table, one row per entry. Keep it to the minimum:

| Kind | Columns |
| --- | --- |
| methods, members, functions, fixtures | `Name \| Returns` |
| options and fields | `Option \| Type \| Default` |
| commands, tools, hooks, matchers, reporters | `Name \| Description` |

- The first column is the name, linked to its entry.
- No Example column. The lede and every entry show one.
- A default is a bare value, `-`, or at most four words (`0`, `1` in CI).
  A description is at most six words.
- No cell over about 40 characters, no sentences, no explanations in
  parentheses. Detail goes in the entry.
- A data table that is the only home of its facts (environment variables,
  error codes, a capability matrix) is not a summary table. It keeps its
  columns.

## Entries

- First sentence, after the version line if it has one: what it is or what
  it does.
- A short example. Show a default as a code comment: `// default: 5000`.
- Accepted values as a list or a table. Errors as a `| Throws | When |` table.
- At most one `<Note>`. `<Warning>` only for data loss or a leaked secret.
- TypeScript declarations show signatures and types only, with no JSDoc,
  in the entry or under `## Types`. A default, limit, unit, or error goes in
  the entry's prose or tables, stated once.
- No Version History section; the changelog keeps the history. An entry
  for an API that isn't on npm yet opens with its version line
  ([Unreleased APIs](../SKILL.md#unreleased-apis)), which stays after the release.

- Write from the user's side: what they call, pass, and see. No internal
  modules, call paths, or how it is built.

## Keep every fact

- A rewrite or a trim keeps every option, default, error code, limit, and
  caveat. When you shorten a table cell, the fact must already be in the
  entry, or you add it there.
- Add no claim the old page or the source (`packages/*/src`) does not make.
  Check a default or a "Throws" condition in the source before you write it.

