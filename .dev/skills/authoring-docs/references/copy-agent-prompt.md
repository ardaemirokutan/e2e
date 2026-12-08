# Copy agent prompt

Put a copyable prompt near the top when a coding agent can do the whole
task from the page: setup, migration, a bug bash, wiring CI. Skip it when
the page explains a concept, or the task is one command or one install and
a config change.

The import path is relative to the page. Use `./snippets/` for a top-level
page and `../snippets/` for a page one directory down, like `docs/ci/`,
`docs/frameworks/`, `docs/integrations/`, or `docs/migrate/`.

```mdx
import { SetupPrompt } from './snippets/setup-prompt-card.jsx';

export const setupPrompt = `<task>. Docs: \`https://e2e.com/docs/<page>.md\`

1. <one step, imperative>
2. ...`;

<SetupPrompt>

<Prompt description={setupPrompt} children={setupPrompt} actions={["copy", "cursor"]} />

</SetupPrompt>
```

- Link the page's `.md` URL so the agent can read the rest.
- Numbered steps, one action each. Tell the agent when to stop and ask the
  user, for example to choose a model or to sign in.
- End on a check the agent can run: "run the test and fix errors until it
  passes".
- After the prompt, put the manual path under its own heading, such as
  "Set up manually".

