---
'@e2e-dev/core': minor
'e2e': minor
---

**Breaking:** `--ai-trace` writes OpenTelemetry traces instead of an AI SDK devtools database. `ai-trace.json` is now one line of OTLP JSON attributed by the OpenTelemetry GenAI semantic conventions, so any OpenTelemetry backend reads it: post it to an OTLP/HTTP endpoint (`/v1/traces`) as is. Each test attempt that calls the model is one trace: the attempt, an `invoke_agent` span per agent step, a `chat <model>` span per model call (`gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.tool.definitions`, `gen_ai.usage.*`), and a new `execute_tool <tool>` span per tool the agent ran. A tool that reads the old `{ runs, steps }` shape, such as unbox-ai, no longer opens the file.
