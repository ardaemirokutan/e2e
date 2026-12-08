/**
 * AI trace recording for `e2e run --ai-trace`: every model round trip the
 * run makes, as OpenTelemetry spans in OTLP JSON, named and attributed by
 * the OpenTelemetry GenAI semantic conventions so any OpenTelemetry tool
 * reads them.
 *
 * One trace per test attempt: the attempt is the root span, each agent step
 * an `invoke_agent` span under it, each model round trip a `chat` span, and
 * each tool the SDK ran an `execute_tool` span. A generation made outside a
 * step, or from inside a tool, gets an `invoke_agent` span of its own.
 *
 * This is a debugging aid, not a report: the report stays the canonical
 * record and the trace is written next to it only on request. The recorder
 * is an AI SDK telemetry integration, so it sees the exact prompt, tool
 * definitions, response, and usage of each generation — including calls a
 * custom executor makes through its own `ai` import, because the SDK
 * resolves registered integrations process-wide. What the model saw is
 * size-bounded by the observation pipeline. Serialization applies the live
 * secret ledger too, since SDK telemetry can precede model middleware.
 *
 * Attribution comes from an async-local scope the run layer enters per
 * attempt and per step, so no model call site needs to know it is traced.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { Telemetry } from 'ai';
import {
  errorText,
  genAiFinishReason,
  genAiInstructions,
  genAiMessages,
  genAiOutput,
  genAiTools,
  stringify,
} from './ai-trace-content.ts';
import {
  encodeSpan,
  SPAN_KIND_CLIENT,
  SPAN_KIND_INTERNAL,
  traceDocument,
  type AiTraceDocument,
  type OtlpSpan,
  type RedactedJson,
  type SpanAttribute,
  type SpanFailure,
  type SpanInput,
} from './ai-trace-otlp.ts';
import { providerFailureMessage } from './errors.ts';

/** Longest step label quoted in a span name before truncation. */
const MAX_LABEL_CHARS = 80;

/** Spans finished in one worker since its previous drain. */
export interface AiTraceSnapshot {
  readonly spans: OtlpSpan[];
}

/** What the run layer knows about the code that is calling the model. */
export interface AiTraceScope {
  readonly test: string;
  readonly testId: string;
  readonly target: string;
  /** The configured agent the attempt runs as. */
  readonly agent: string;
  /** Zero-based attempt index. */
  readonly attempt: number;
  readonly api?: string;
  readonly label?: string;
}

/** A scope while its work runs: the span it becomes once a model call is made inside it. */
interface ActiveScope {
  readonly scope: AiTraceScope;
  /** The attempt a step belongs to. */
  readonly parent: ActiveScope | undefined;
  readonly traceId: string;
  readonly spanId: string;
  readonly startMs: number;
  endMs: number | undefined;
  /** What the scope's work threw. */
  failure: SpanFailure | undefined;
  /** A span is written once: work that outlives its scope adds no second one. */
  written: boolean;
}

/** Where a new span attaches. */
interface SpanParent {
  readonly traceId: string;
  readonly spanId: string;
}

const scopeStorage = new AsyncLocalStorage<ActiveScope>();

async function inScope<T>(
  active: ActiveScope,
  work: () => Promise<T>,
  failed?: (result: T) => SpanFailure | undefined,
): Promise<T> {
  try {
    const result = await scopeStorage.run(active, work);
    active.failure = failed?.(result);
    return result;
  } catch (error) {
    // Reading an unusual thrown value can throw; the caller still gets what the work threw.
    try {
      active.failure = failureOf(error);
    } catch {
      active.failure = { type: '_OTHER', message: 'unknown error' };
    }
    throw error;
  } finally {
    active.endMs = Date.now();
  }
}

/**
 * Runs `work` with `scope` as the attribution for every model call inside.
 * Work that reports failure in its result instead of throwing says so through
 * `failed`.
 */
export function withAiTraceScope<T>(
  scope: AiTraceScope,
  work: () => Promise<T>,
  failed?: (result: T) => SpanFailure | undefined,
): Promise<T> {
  return inScope(newScope(scope, undefined, hexId(16)), work, failed);
}

/**
 * Narrows the current attempt scope to one public API step. Outside an
 * attempt scope there is nothing to narrow, and the work runs as is.
 */
export function withAiTraceStep<T>(api: string, label: string, work: () => Promise<T>): Promise<T> {
  const parent = scopeStorage.getStore();
  if (parent === undefined) return work();
  return inScope(newScope({ ...parent.scope, api, label }, parent.parent ?? parent, parent.traceId), work);
}

function newScope(scope: AiTraceScope, parent: ActiveScope | undefined, traceId: string): ActiveScope {
  return {
    scope,
    parent,
    traceId,
    spanId: hexId(8),
    startMs: Date.now(),
    endMs: undefined,
    failure: undefined,
    written: false,
  };
}

function hexId(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

// --- telemetry event shapes ---
//
// Structural views of the AI SDK events, naming only what the recorder
// reads. The SDK's own types are generic over tool sets and runtime
// contexts; reading through these keeps the recorder stable across SDK
// patch releases.

interface StartEvent {
  readonly callId: string;
  readonly operationId: string;
  readonly functionId?: string | undefined;
}

interface StepStartEvent {
  readonly callId: string;
  readonly stepNumber: number;
  readonly provider: string;
  readonly modelId: string;
  readonly instructions: unknown;
  readonly messages: unknown[];
  readonly toolChoice?: unknown;
}

interface ModelCallStartEvent {
  readonly callId: string;
  readonly instructions?: unknown;
  readonly messages?: unknown[];
  readonly tools?: ReadonlyArray<Record<string, unknown>> | undefined;
  readonly toolChoice?: unknown;
}

interface ModelCallEndEvent {
  readonly callId: string;
  readonly performance?: { readonly responseTimeMs?: number } | undefined;
}

interface StepEndEvent {
  readonly callId: string;
  readonly stepNumber: number;
  readonly content: unknown;
  readonly finishReason: unknown;
  readonly usage: unknown;
  readonly providerMetadata?: unknown;
  readonly response: {
    readonly id?: string;
    readonly modelId?: string;
  };
}

interface ToolCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input?: unknown;
}

interface ToolStartEvent {
  readonly callId: string;
  readonly toolCall: ToolCall;
}

interface ToolEndEvent {
  readonly callId: string;
  readonly toolCall: ToolCall;
  readonly toolOutput?: { readonly type?: unknown; readonly output?: unknown; readonly error?: unknown };
}

interface EndEvent {
  readonly callId: string;
}

interface ErrorEvent {
  readonly callId?: string;
  readonly error?: unknown;
}

/** The token counts of the SDK's usage record the recorder reads. */
interface Usage {
  readonly inputTokens?: unknown;
  readonly outputTokens?: unknown;
  readonly inputTokenDetails?: { readonly cacheReadTokens?: unknown; readonly cacheWriteTokens?: unknown };
  readonly outputTokenDetails?: { readonly reasoningTokens?: unknown };
}

/** One open model round trip, kept as objects until it closes and gets serialized. */
interface OpenStep {
  readonly spanId: string;
  readonly modelId: string;
  readonly provider: string;
  startMs: number;
  /** When the model answered; a step also runs its tools before it ends. */
  endMs: number | undefined;
  instructions: unknown;
  messages: unknown[];
  tools: ReadonlyArray<Record<string, unknown>> | undefined;
  toolChoice: unknown;
}

interface OpenTool {
  readonly spanId: string;
  readonly startMs: number;
  readonly call: ToolCall;
}

/** A generation that is a span of its own: made outside a step, or from inside a tool. */
interface OwnSpan {
  readonly spanId: string;
  readonly parentSpanId: string | undefined;
  readonly name: string;
  readonly startMs: number;
}

interface CallState {
  readonly scope: ActiveScope | undefined;
  /** The span this generation's model calls and tool runs attach to. */
  readonly parent: SpanParent;
  readonly own: OwnSpan | undefined;
  /** Open steps by the SDK's per-generation step index. */
  readonly openSteps: Map<number, OpenStep>;
  /** Running tools by tool call id. */
  readonly openTools: Map<string, OpenTool>;
}

/**
 * Collects one process's model calls. Registered once with the AI SDK via
 * `registerTelemetry`; `drain()` hands the finished spans to the run layer,
 * which ships them to the runner over the worker channel.
 */
export class AiTraceRecorder {
  /** Uses the process ledger at serialization time, including secrets resolved during a tool call. */
  constructor(private readonly redact: (text: string) => string = text => text) {}

  private readonly calls = new Map<string, CallState>();
  /** Scopes a model call was made in, until their span is written. A scope with no model call leaves no span. */
  private readonly scopes = new Set<ActiveScope>();
  private spans: OtlpSpan[] = [];
  /**
   * The span a generation is being made from, carried by async context so
   * tools that execute in parallel each see only their own ancestry.
   */
  private readonly toolAncestry = new AsyncLocalStorage<SpanParent>();
  private disposed = false;

  /** The integration object to hand to `registerTelemetry`. */
  readonly telemetry: Telemetry = {
    onStart: (event) => this.onStart(event),
    onStepStart: (event) => this.onStepStart(event),
    onLanguageModelCallStart: (event) => this.onModelCallStart(event),
    onLanguageModelCallEnd: (event) => this.onModelCallEnd(event),
    onToolExecutionStart: (event) => this.onToolStart(event),
    onToolExecutionEnd: (event) => this.onToolEnd(event),
    onStepEnd: (event) => this.onStepEnd(event),
    onEnd: (event) => this.onEnd(event),
    onError: (event) => this.onError(event as ErrorEvent | undefined),
    executeTool: ({ callId, toolCallId, execute }) => {
      const state = this.calls.get(callId);
      if (state === undefined) return execute();
      const spanId = state.openTools.get(toolCallId)?.spanId ?? state.parent.spanId;
      return this.toolAncestry.run({ traceId: state.parent.traceId, spanId }, () => execute());
    },
  };

  /**
   * Stops recording. The SDK offers no unregister, so a disposed recorder
   * simply ignores every later event; the entry it leaves in the global
   * integration list is removed when that list is where the SDK keeps it.
   */
  dispose(): void {
    this.disposed = true;
    const registry = (globalThis as { AI_SDK_TELEMETRY_INTEGRATIONS?: unknown })
      .AI_SDK_TELEMETRY_INTEGRATIONS;
    if (Array.isArray(registry)) {
      const index = registry.indexOf(this.telemetry);
      if (index >= 0) registry.splice(index, 1);
    }
  }

  /**
   * Returns every span finished since the previous drain. A span is written
   * once, when it has its end: an open model call or a step still running
   * stays for a later drain; `drain({ all: true })` at shutdown ends them as
   * they are.
   */
  drain(options: { all?: boolean } = {}): AiTraceSnapshot {
    if (options.all === true) {
      const failure = { type: 'aborted', message: 'run ended before the model answered' };
      for (const state of this.calls.values()) {
        this.abandonSteps(state, failure);
        this.endOwnSpan(state, failure);
      }
      this.calls.clear();
    }
    for (const active of this.scopes) {
      if (active.endMs === undefined) {
        if (options.all !== true) continue;
        active.failure = { type: 'aborted', message: 'run ended before this did' };
      }
      this.scopes.delete(active);
      active.written = true;
      this.spans.push(this.scopeSpan(active));
    }
    const snapshot: AiTraceSnapshot = { spans: this.spans };
    this.spans = [];
    return snapshot;
  }

  /** True while any model call has started and not yet ended; useful in tests. */
  get pending(): boolean {
    return [...this.calls.values()].some((state) => state.openSteps.size > 0);
  }

  private onStart(event: StartEvent): void {
    if (this.disposed) return;
    if (event.operationId !== 'ai.generateText' && event.operationId !== 'ai.streamText') return;
    const tool = this.toolAncestry.getStore();
    const scope = scopeStorage.getStore();
    for (const active of [scope, scope?.parent]) {
      if (active !== undefined && !active.written) this.scopes.add(active);
    }
    // Every generation of a step is the step's own: a `waitFor` poll or a
    // judgment repair round adds model calls to the step's span. One made
    // inside a tool is a nested agent run under that tool instead.
    if (scope !== undefined && scope.scope.api !== undefined && tool === undefined) {
      this.calls.set(event.callId, { scope, parent: scope, own: undefined, openSteps: new Map(), openTools: new Map() });
      return;
    }
    const parent = tool ?? scope;
    const own: OwnSpan = {
      spanId: hexId(8),
      parentSpanId: parent?.spanId,
      name: event.functionId ?? 'invoke_agent',
      startMs: Date.now(),
    };
    this.calls.set(event.callId, {
      scope,
      parent: { traceId: parent?.traceId ?? hexId(16), spanId: own.spanId },
      own,
      openSteps: new Map(),
      openTools: new Map(),
    });
  }

  private onStepStart(event: StepStartEvent): void {
    const state = this.calls.get(event.callId);
    if (state === undefined) return;
    state.openSteps.set(event.stepNumber, {
      spanId: hexId(8),
      modelId: event.modelId,
      provider: event.provider,
      startMs: Date.now(),
      endMs: undefined,
      instructions: event.instructions,
      messages: event.messages,
      tools: undefined,
      toolChoice: event.toolChoice,
    });
  }

  /**
   * The request as actually sent: after `prepareStep`, with the prepared tool
   * definitions carrying their JSON schemas. This supersedes the step-start
   * view, which predates per-step message compaction and tool filtering.
   */
  private onModelCallStart(event: ModelCallStartEvent): void {
    const open = this.newestOpen(event.callId);
    if (open === undefined) return;
    open.startMs = Date.now();
    if (Array.isArray(event.messages)) {
      open.instructions = event.instructions;
      open.messages = event.messages;
    }
    if (event.tools !== undefined) open.tools = event.tools;
    if (event.toolChoice !== undefined) open.toolChoice = event.toolChoice;
  }

  private onModelCallEnd(event: ModelCallEndEvent): void {
    const open = this.newestOpen(event.callId);
    if (open === undefined) return;
    const responseTimeMs = event.performance?.responseTimeMs;
    // Model-side latency when the SDK reported one; wall time otherwise.
    open.endMs = typeof responseTimeMs === 'number' ? open.startMs + Math.round(responseTimeMs) : Date.now();
  }

  private onToolStart(event: ToolStartEvent): void {
    const state = this.calls.get(event.callId);
    if (state === undefined) return;
    state.openTools.set(event.toolCall.toolCallId, { spanId: hexId(8), startMs: Date.now(), call: event.toolCall });
  }

  private onToolEnd(event: ToolEndEvent): void {
    const state = this.calls.get(event.callId);
    const open = state?.openTools.get(event.toolCall.toolCallId);
    if (state === undefined || open === undefined) return;
    state.openTools.delete(event.toolCall.toolCallId);
    const output = event.toolOutput;
    const failed = output?.type === 'tool-error';
    this.spans.push(this.toolSpan(
      state,
      open,
      failed ? errorText(output.error) : output?.output,
      failed ? failureOf(output.error) : undefined,
    ));
  }

  private onStepEnd(event: StepEndEvent): void {
    const state = this.calls.get(event.callId);
    const open = state?.openSteps.get(event.stepNumber);
    if (state === undefined || open === undefined) return;
    state.openSteps.delete(event.stepNumber);
    const usage = (event.usage ?? {}) as Usage;
    const failure = event.finishReason === 'error'
      ? { type: '_OTHER', message: 'the model finished with an error' }
      : undefined;
    this.spans.push(this.chatSpan(state, open, [
      ['gen_ai.response.model', event.response.modelId],
      ['gen_ai.response.id', event.response.id],
      ['gen_ai.response.finish_reasons', typeof event.finishReason === 'string' ? [genAiFinishReason(event.finishReason)] : undefined],
      ['gen_ai.usage.input_tokens', count(usage.inputTokens)],
      ['gen_ai.usage.output_tokens', count(usage.outputTokens)],
      // The convention records these three only when non-zero.
      ['gen_ai.usage.cache_read.input_tokens', count(usage.inputTokenDetails?.cacheReadTokens) || undefined],
      ['gen_ai.usage.cache_write.input_tokens', count(usage.inputTokenDetails?.cacheWriteTokens) || undefined],
      ['gen_ai.usage.reasoning.output_tokens', count(usage.outputTokenDetails?.reasoningTokens) || undefined],
      ['gen_ai.output.messages', this.json(genAiOutput(event.content))],
      ['e2e.response.provider_metadata', this.json(event.providerMetadata)],
    ], failure));
  }

  private onEnd(event: EndEvent): void {
    const state = this.calls.get(event.callId);
    if (state === undefined) return;
    // A model call that never reported an end (aborted mid-flight) closes
    // here so nothing dangles once the generation itself is over.
    const failure = { type: 'aborted', message: 'the generation ended before this step did' };
    const incomplete = state.openSteps.size > 0 || state.openTools.size > 0;
    this.abandonSteps(state, failure);
    this.endOwnSpan(state, incomplete ? failure : undefined);
    this.calls.delete(event.callId);
  }

  private onError(event: ErrorEvent | undefined): void {
    const callId = event?.callId;
    if (callId === undefined) return;
    const state = this.calls.get(callId);
    if (state === undefined) return;
    const failure = failureOf(event?.error);
    this.abandonSteps(state, failure);
    this.endOwnSpan(state, failure);
    this.calls.delete(callId);
  }

  private newestOpen(callId: string): OpenStep | undefined {
    const state = this.calls.get(callId);
    if (state === undefined) return undefined;
    return [...state.openSteps.values()].at(-1);
  }

  /** Ends the model calls and tool runs a generation still has open with `failure`. */
  private abandonSteps(state: CallState, failure: SpanFailure): void {
    for (const open of state.openSteps.values()) this.spans.push(this.chatSpan(state, open, [], failure));
    for (const open of state.openTools.values()) this.spans.push(this.toolSpan(state, open, undefined, failure));
    state.openSteps.clear();
    state.openTools.clear();
  }

  private toolSpan(state: CallState, open: OpenTool, result: unknown, failure: SpanFailure | undefined): OtlpSpan {
    return this.span(state.scope, {
      traceId: state.parent.traceId,
      spanId: open.spanId,
      parentSpanId: state.parent.spanId,
      name: `execute_tool ${open.call.toolName}`,
      kind: SPAN_KIND_INTERNAL,
      startMs: open.startMs,
      endMs: Date.now(),
      attributes: [
        ['gen_ai.operation.name', 'execute_tool'],
        ['gen_ai.tool.name', open.call.toolName],
        ['gen_ai.tool.call.id', open.call.toolCallId],
        ['gen_ai.tool.type', 'function'],
        ['gen_ai.tool.call.arguments', this.json(open.call.input)],
        ['gen_ai.tool.call.result', this.json(result)],
      ],
      failure,
    });
  }

  /** Writes the span of a generation that has one of its own. */
  private endOwnSpan(state: CallState, failure: SpanFailure | undefined): void {
    const own = state.own;
    if (own === undefined) return;
    this.spans.push(this.span(state.scope, {
      traceId: state.parent.traceId,
      spanId: own.spanId,
      parentSpanId: own.parentSpanId,
      name: own.name,
      kind: SPAN_KIND_INTERNAL,
      startMs: own.startMs,
      endMs: Date.now(),
      attributes: [['gen_ai.operation.name', 'invoke_agent']],
      failure,
    }));
  }

  private chatSpan(
    state: CallState,
    open: OpenStep,
    response: readonly SpanAttribute[],
    failure?: SpanFailure,
  ): OtlpSpan {
    const instructions = genAiInstructions(open.instructions);
    return this.span(state.scope, {
      traceId: state.parent.traceId,
      spanId: open.spanId,
      parentSpanId: state.parent.spanId,
      name: `chat ${open.modelId}`,
      kind: SPAN_KIND_CLIENT,
      startMs: open.startMs,
      endMs: open.endMs ?? Date.now(),
      attributes: [
        ['gen_ai.operation.name', 'chat'],
        ['gen_ai.provider.name', open.provider],
        ['gen_ai.request.model', open.modelId],
        ['gen_ai.system_instructions', instructions === undefined ? undefined : this.json(instructions)],
        ['gen_ai.input.messages', this.json(genAiMessages(open.messages))],
        ['gen_ai.tool.definitions', open.tools === undefined ? undefined : this.json(genAiTools(open.tools))],
        ['e2e.request.tool_choice', this.json(open.toolChoice)],
        ...response,
      ],
      failure,
    });
  }

  /** The span of an attempt or of a step, which ends when its work does. */
  private scopeSpan(active: ActiveScope): OtlpSpan {
    const scope = redactScope(active.scope, this.redact);
    return this.span(active, {
      traceId: active.traceId,
      spanId: active.spanId,
      parentSpanId: active.parent?.spanId,
      name: scope.api === undefined ? attemptName(scope) : stepName(scope.api, scope.label),
      kind: SPAN_KIND_INTERNAL,
      startMs: active.startMs,
      endMs: active.endMs ?? Date.now(),
      attributes: scope.api === undefined ? [] : [['gen_ai.operation.name', 'invoke_agent']],
      // Redacted whole, so a secret that spans lines is not cut before it matches. A failed
      // assertion's message carries a multi-line diff; the report has it.
      failure: active.failure === undefined
        ? undefined
        : { type: active.failure.type, message: this.redact(active.failure.message).split('\n', 1)[0] ?? '' },
    });
  }

  /** Encodes a span, adding what the run layer knows about the code that made the call. */
  private span(active: ActiveScope | undefined, input: SpanInput): OtlpSpan {
    const scope = active?.scope;
    const attribution: readonly SpanAttribute[] = scope === undefined
      ? []
      : [
          ['gen_ai.agent.name', scope.agent],
          ['e2e.test.title', scope.test],
          ['e2e.test.id', scope.testId],
          ['e2e.test.attempt', scope.attempt],
          ['e2e.target', scope.target],
          ['e2e.step.api', scope.api],
          ['e2e.step.label', scope.label],
        ];
    return encodeSpan({ ...input, attributes: [...input.attributes, ...attribution] }, this.redact);
  }

  /** Content as a JSON string attribute, the form every GenAI trace reader accepts. */
  private json(value: unknown): RedactedJson | undefined {
    if (value === undefined) return undefined;
    try {
      return { json: stringify(value, this.redact) };
    } catch {
      // A circular tool result has no JSON; the span is still worth writing.
      return { json: '"[not serializable]"' };
    }
  }
}

/**
 * Registers a recorder with the AI SDK. The SDK is an optional peer: when it
 * is absent no model call can go through it, so there is nothing to record
 * and the absence is not an error here.
 */
export async function registerAiTraceRecorder(
  recorder: AiTraceRecorder,
  load: () => Promise<{ registerTelemetry: (...integrations: Telemetry[]) => void }>,
): Promise<void> {
  let sdk: { registerTelemetry: (...integrations: Telemetry[]) => void };
  try {
    sdk = await load();
  } catch {
    return;
  }
  sdk.registerTelemetry(recorder.telemetry);
}

/** Merges drained snapshots into one document; call order is arrival order. */
export class AiTraceCollector {
  private readonly spans: OtlpSpan[] = [];

  merge(snapshot: AiTraceSnapshot): void {
    this.spans.push(...snapshot.spans);
  }

  document(): AiTraceDocument {
    return traceDocument(this.spans);
  }
}

/** Redacts attribution before a span name truncates its label. */
function redactScope(scope: AiTraceScope, redact: (text: string) => string): AiTraceScope {
  return {
    ...scope,
    test: redact(scope.test),
    testId: redact(scope.testId),
    target: redact(scope.target),
    agent: redact(scope.agent),
    ...(scope.api === undefined ? {} : { api: redact(scope.api) }),
    ...(scope.label === undefined ? {} : { label: redact(scope.label) }),
  };
}

function attemptName(scope: AiTraceScope): string {
  const parts = [scope.test];
  // A test run as several agents is several traces; the name tells them apart.
  if (scope.agent !== 'default') parts.push(`as ${scope.agent}`);
  if (scope.attempt > 0) parts.push(`attempt ${scope.attempt + 1}`);
  return parts.join(' · ');
}

function stepName(api: string, label: string | undefined): string {
  return label === undefined || label === '' ? api : `${api} ${JSON.stringify(truncate(label))}`;
}

function truncate(text: string): string {
  return text.length <= MAX_LABEL_CHARS ? text : `${text.slice(0, MAX_LABEL_CHARS)}…`;
}

/** A token count worth an attribute: the SDK leaves an unreported one undefined. */
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : undefined;
}

/** `error.type` is a low-cardinality class: the HTTP status of a provider error, else the error's name. */
function failureOf(cause: unknown): SpanFailure {
  if (cause === undefined || cause === null) return { type: '_OTHER', message: 'unknown error' };
  const { statusCode, name } = cause as { statusCode?: unknown; name?: unknown };
  const type = typeof statusCode === 'number' ? String(statusCode) : typeof name === 'string' && name !== '' ? name : '_OTHER';
  return { type, message: providerFailureMessage(cause) };
}
