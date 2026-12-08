# Unreleased APIs

**Mark every API you document before it's on npm with the version that
ships it.** The site builds from `main`, so a page shows an API the moment
it merges. A reader on the latest release can't tell it's missing from
their version unless the page says so.

```mdx
#### `targets`

Available from `e2e` 0.27.0.

Names of the config's targets the test runs on.
```

- **It's unreleased while its changeset is pending** in `.changeset/`.
  Each package's `CHANGELOG.md`, which the GitHub releases show, lists what
  has shipped.
- **Name the exact next version.** `pnpm changeset status --verbose` prints
  the version each package moves to. On `0.x` a pending `minor` (a breaking
  change or a release the maintainer calls) makes the next release `0.27.0`,
  not `0.26.2`. Always write `major.minor.patch`.
- **Name the package that ships it**, in backticks. Write `e2e` for anything
  in the runner or `@e2e-dev/core`, since the two share one version, except
  on a page for `@e2e-dev/core` without `e2e` (`docs/core.mdx`), which names
  `@e2e-dev/core`. An engine or integration option names its own package
  (`@e2e-dev/web` 0.17.3). When an API needs both, name both.
- **Put it where the reader meets the API.** A reference entry gets
  "Available from `<package>` <version>." as its own line under the heading.
  A table row, such as an error code or a tool, ends its cell with it. A
  guide or migration page says it in the sentence that introduces the API.
  Leave summary tables alone; the entry carries it.
- **A changed behavior gets the version and what came before**:
  "`REPLAY_MISSING` is available from `e2e` 0.27.0: earlier releases run a
  step with no replayable recording live." A removal needs no marker.
- **Leave the marker after the release.** It stays true, and readers on
  older versions still need it. Don't write "not released yet" or "coming
  soon", which go stale.

`scripts/check-docs-versions.ts` (in `pnpm docs:check`) fails on a version
that neither the package's `CHANGELOG.md` nor its `package.json` lists and
the pending changesets won't release. When a
new changeset moves the next release, say a pending `patch` becomes a
`minor`, update every marker that names the old version.

