import { APICallError } from '@ai-sdk/provider';
import { describe, expect, it } from 'vitest';
import {
  AiTraceCollector,
  AiTraceRecorder,
  registerAiTraceRecorder,
  withAiTraceScope,
  withAiTraceStep,
} from '@e2e-dev/core/lib/internal/ai-trace';
import type { OtlpSpan } from '@e2e-dev/core/lib/internal/ai-trace-otlp';
import { stringify } from '@e2e-dev/core/lib/internal/ai-trace-content';
import { gate } from '../helpers/gate.ts';
import { attributesOf, jsonAttribute, spanMs } from '../helpers/otlp.ts';

const SCOPE = { test: 'todos › adds one', testId: 't1', target: 'web', agent: 'default', attempt: 0 };

/** Drives one single-step generation through the recorder the way the SDK does. */
async function generation(recorder: AiTraceRecorder, callId: string, options: { fail?: Error } = {}) {
  const t = recorder.telemetry;
  const fire = <E>(callback: ((event: E) => unknown) | undefined, event: E) => callback?.(event);
  await fire(t.onStart, { callId, operationId: 'ai.generateText' } as never);
  await fire(t.onStepStart, {
    callId,
    stepNumber: 0,
    provider: 'gateway',
    modelId: 'google/gemini-3-flash',
    instructions: 'You are a testing agent.',
    messages: [{ role: 'user', content: 'Execute this test step: add a todo' }],
  } as never);
  await fire(t.onLanguageModelCallStart, {
    callId,
    instructions: 'You are a testing agent.',
    messages: [{ role: 'user', content: 'Execute this test step: add a todo (compacted)' }],
    tools: [
      {
        type: 'function',
        name: 'tap',
        description: 'Tap or click one node.',
        inputSchema: { type: 'object', properties: { target: { type: 'string' } } },
      },
    ],
    toolChoice: { type: 'required' },
  } as never);
  await fire(t.onLanguageModelCallEnd, { callId, performance: { responseTimeMs: 321 } } as never);
  if (options.fail !== undefined) {
    await fire(t.onError, { callId, error: options.fail });
    return;
  }
  await fire(t.onStepEnd, {
    callId,
    stepNumber: 0,
    content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'tap', input: { target: 'n1' } }],
    finishReason: 'tool-calls',
    usage: { inputTokens: 100, outputTokens: 20, inputTokenDetails: { cacheReadTokens: 40 } },
    providerMetadata: { gateway: { cost: '0.0001' } },
    response: { id: 'r1', modelId: 'google/gemini-3-flash', timestamp: new Date(0) },
  } as never);
  await fire(t.onEnd, { callId } as never);
}

const chats = (spans: OtlpSpan[]) => spans.filter((span) => span.name.startsWith('chat '));
const named = (spans: OtlpSpan[], name: string) => spans.find((span) => span.name === name)!;

describe('AiTraceRecorder', () => {
  it('records one trace per attempt: the attempt, the agent step under it, and the model call under that', async () => {
    const recorder = new AiTraceRecorder();
    await withAiTraceScope(SCOPE, () =>
      withAiTraceStep('agent.act', 'add a todo', () => generation(recorder, 'call-1')),
    );
    const { spans } = recorder.drain();
    expect(spans).toHaveLength(3);
    const attempt = named(spans, 'todos › adds one');
    const step = named(spans, 'agent.act "add a todo"');
    const chat = named(spans, 'chat google/gemini-3-flash');
    expect(attempt.parentSpanId).toBeUndefined();
    expect(step.parentSpanId).toBe(attempt.spanId);
    expect(chat.parentSpanId).toBe(step.spanId);
    expect(new Set(spans.map((span) => span.traceId)).size).toBe(1);
    expect(attempt.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(chat.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(attributesOf(step)).toEqual({
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.name': 'default',
      'e2e.test.title': 'todos › adds one',
      'e2e.test.id': 't1',
      'e2e.test.attempt': 0,
      'e2e.target': 'web',
      'e2e.step.api': 'agent.act',
      'e2e.step.label': 'add a todo',
    });
    expect(attributesOf(chat)).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'gateway',
      'gen_ai.request.model': 'google/gemini-3-flash',
      'e2e.test.id': 't1',
      'e2e.step.api': 'agent.act',
    });
    expect(chat.kind).toBe(3);
    expect(spanMs(chat)).toBe(321);
    expect(chat.status).toEqual({ code: 0 });
  });

  it('writes the prompt as sent: system instructions, messages, and tool schemas', async () => {
    const recorder = new AiTraceRecorder();
    await generation(recorder, 'call-1');
    const chat = chats(recorder.drain().spans)[0]!;
    expect(jsonAttribute(chat, 'gen_ai.system_instructions')).toEqual([{ type: 'text', content: 'You are a testing agent.' }]);
    // The model-call view (after prepareStep) supersedes the step-start one.
    expect(jsonAttribute(chat, 'gen_ai.input.messages')).toEqual([
      { role: 'user', parts: [{ type: 'text', content: 'Execute this test step: add a todo (compacted)' }] },
    ]);
    expect(jsonAttribute(chat, 'gen_ai.tool.definitions')).toEqual([
      {
        type: 'function',
        name: 'tap',
        description: 'Tap or click one node.',
        parameters: { type: 'object', properties: { target: { type: 'string' } } },
      },
    ]);
    expect(jsonAttribute(chat, 'e2e.request.tool_choice')).toEqual({ type: 'required' });
  });

  it('writes the response: the assistant message, finish reason, usage, and provider metadata', async () => {
    const recorder = new AiTraceRecorder();
    await generation(recorder, 'call-1');
    const chat = chats(recorder.drain().spans)[0]!;
    expect(attributesOf(chat)).toMatchObject({
      'gen_ai.response.model': 'google/gemini-3-flash',
      'gen_ai.response.id': 'r1',
      'gen_ai.response.finish_reasons': ['tool_call'],
      'gen_ai.usage.input_tokens': 100,
      'gen_ai.usage.output_tokens': 20,
      'gen_ai.usage.cache_read.input_tokens': 40,
    });
    expect(attributesOf(chat)).not.toHaveProperty('gen_ai.usage.reasoning.output_tokens');
    expect(jsonAttribute(chat, 'gen_ai.output.messages')).toEqual([
      { role: 'assistant', parts: [{ type: 'tool_call', id: 'c1', name: 'tap', arguments: { target: 'n1' } }] },
    ]);
    expect(jsonAttribute(chat, 'e2e.response.provider_metadata')).toEqual({ gateway: { cost: '0.0001' } });
  });

  it('ends an open model call with the error when the generation fails', async () => {
    const recorder = new AiTraceRecorder();
    await generation(recorder, 'call-1', { fail: new Error('provider exploded') });
    const { spans } = recorder.drain();
    const chat = chats(spans)[0]!;
    expect(chat.status).toEqual({ code: 2, message: 'provider exploded' });
    expect(attributesOf(chat)['error.type']).toBe('Error');
    expect(attributesOf(chat)).not.toHaveProperty('gen_ai.output.messages');
    expect(named(spans, 'invoke_agent').status.code).toBe(2);
    expect(recorder.pending).toBe(false);
  });

  it('records the status and the body of a provider error the SDK could not parse', async () => {
    const recorder = new AiTraceRecorder();
    const body = '{"detail":"Unsupported service_tier: fast"}';
    const fail = new APICallError({ message: '', url: 'https://provider.test', requestBodyValues: {}, statusCode: 400, responseBody: body });
    await generation(recorder, 'call-1', { fail });
    const chat = chats(recorder.drain().spans)[0]!;
    expect(chat.status.message).toBe(`HTTP 400: ${body}`);
    expect(attributesOf(chat)['error.type']).toBe('400');
  });

  it('names a step after its API and label; outside a scope a generation is its own trace under the SDK function id', async () => {
    const recorder = new AiTraceRecorder();
    await recorder.telemetry.onStart?.({ callId: 'x', operationId: 'ai.generateText', functionId: 'my-agent' } as never);
    await recorder.telemetry.onEnd?.({ callId: 'x' } as never);
    await withAiTraceScope({ ...SCOPE, agent: 'admin', attempt: 1 }, () =>
      withAiTraceStep('agent.assert', 'a'.repeat(200), () => generation(recorder, 'y')),
    );
    const { spans } = recorder.drain();
    const loose = named(spans, 'my-agent');
    expect(loose.parentSpanId).toBeUndefined();
    expect(attributesOf(loose)).toEqual({ 'gen_ai.operation.name': 'invoke_agent' });
    expect(spans.some((span) => /^agent\.assert "a{80}…"$/.test(span.name))).toBe(true);
    const attempt = named(spans, 'todos › adds one · as admin · attempt 2');
    expect(attempt.traceId).not.toBe(loose.traceId);
    expect(attributesOf(attempt)).not.toHaveProperty('gen_ai.operation.name');
  });

  it('puts every generation of a step under the step span, and gives a generation outside a step its own span', async () => {
    const recorder = new AiTraceRecorder();
    await withAiTraceScope(SCOPE, async () => {
      // A polling judgment: two generations in one step.
      await withAiTraceStep('agent.waitFor', 'users appear', async () => {
        await generation(recorder, 'poll-1');
        await generation(recorder, 'poll-2');
      });
      await withAiTraceStep('agent.assert', 'saved', () => generation(recorder, 'judge'));
      await generation(recorder, 'in-attempt');
    });
    await generation(recorder, 'loose');
    const { spans } = recorder.drain();
    const attempt = named(spans, 'todos › adds one');
    const poll = named(spans, 'agent.waitFor "users appear"');
    const judge = named(spans, 'agent.assert "saved"');
    const children = (parent: OtlpSpan) => chats(spans).filter((span) => span.parentSpanId === parent.spanId);
    expect(children(poll)).toHaveLength(2);
    expect(children(judge)).toHaveLength(1);
    const own = spans.filter((span) => span.name === 'invoke_agent');
    expect(own).toHaveLength(2);
    const [inAttempt, loose] = own;
    expect(inAttempt!.parentSpanId).toBe(attempt.spanId);
    expect(loose!.parentSpanId).toBeUndefined();
    expect(loose!.traceId).not.toBe(attempt.traceId);
    expect(children(inAttempt!)).toHaveLength(1);
    expect(chats(spans)).toHaveLength(5);
  });

  it('keeps concurrent generations of one step apart though their step numbers interleave', async () => {
    const recorder = new AiTraceRecorder();
    const t = recorder.telemetry;
    const stepStart = (callId: string, stepNumber: number) =>
      t.onStepStart?.({ callId, stepNumber, provider: 'gateway', modelId: callId, messages: [] } as never);
    const stepEnd = (callId: string, stepNumber: number) =>
      t.onStepEnd?.({ callId, stepNumber, content: [], finishReason: 'stop', usage: {}, response: { id: `${callId}-${stepNumber}` } } as never);
    await withAiTraceScope(SCOPE, () =>
      withAiTraceStep('agent.act', 'parallel', async () => {
        await t.onStart?.({ callId: 'a', operationId: 'ai.generateText' } as never);
        await t.onStart?.({ callId: 'b', operationId: 'ai.generateText' } as never);
        await stepStart('a', 0);
        await stepStart('b', 0);
        await stepEnd('a', 0);
        await stepStart('a', 1);
        await stepEnd('b', 0);
        await stepStart('b', 1);
        await stepEnd('b', 1);
        await stepEnd('a', 1);
        await t.onEnd?.({ callId: 'a' } as never);
        await t.onEnd?.({ callId: 'b' } as never);
      }),
    );
    const { spans } = recorder.drain();
    const step = named(spans, 'agent.act "parallel"');
    const recorded = chats(spans);
    expect(recorded.every((span) => span.parentSpanId === step.spanId && span.status.code === 0)).toBe(true);
    expect(recorded.map((span) => attributesOf(span)['gen_ai.response.id']).toSorted()).toEqual(['a-0', 'a-1', 'b-0', 'b-1']);
    expect(new Set(recorded.map((span) => span.spanId)).size).toBe(4);
  });

  it('marks what a final drain cuts short as aborted, the step and the attempt included', async () => {
    const recorder = new AiTraceRecorder();
    const release = gate();
    const running = withAiTraceScope(SCOPE, () =>
      withAiTraceStep('agent.act', 'cut', async () => {
        await recorder.telemetry.onStart?.({ callId: 'c', operationId: 'ai.generateText' } as never);
        await release.promise;
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    const { spans } = recorder.drain({ all: true });
    expect(spans.map((span) => [span.name, attributesOf(span)['error.type']])).toEqual([
      ['agent.act "cut"', 'aborted'],
      ['todos › adds one', 'aborted'],
    ]);
    release.open();
    await running;
  });

  it('writes a step span once the step is over, however many drains it spans', async () => {
    const recorder = new AiTraceRecorder();
    const release = gate();
    const running = withAiTraceScope(SCOPE, () =>
      withAiTraceStep('agent.act', 'slow', async () => {
        await generation(recorder, 'first');
        await release.promise;
      }),
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(recorder.drain().spans.map((span) => span.name)).toEqual(['chat google/gemini-3-flash']);
    release.open();
    await running;
    expect(recorder.drain().spans.map((span) => span.name)).toEqual(['agent.act "slow"', 'todos › adds one']);
    expect(recorder.drain().spans).toEqual([]);
  });

  it('writes a scope span once, though work that outlives the scope makes a model call later', async () => {
    const recorder = new AiTraceRecorder();
    const release = gate();
    let late: Promise<void> | undefined;
    await withAiTraceScope(SCOPE, () =>
      withAiTraceStep('agent.act', 'abandoned', async () => {
        await generation(recorder, 'first');
        late = release.promise.then(() => generation(recorder, 'late'));
      }),
    );
    const first = recorder.drain().spans;
    release.open();
    await late;
    const second = recorder.drain().spans;
    expect(second.map((span) => span.name)).toEqual(['chat google/gemini-3-flash']);
    expect(second[0]!.parentSpanId).toBe(named(first, 'agent.act "abandoned"').spanId);
  });

  it('marks an attempt failed when its work resolves with a failed verdict', async () => {
    const recorder = new AiTraceRecorder();
    const verdict = (failed: boolean) => failed ? { type: 'ASSERTION_FAILED', message: 'expected 1\n+ diff' } : undefined;
    await withAiTraceScope(SCOPE, async () => { await generation(recorder, 'a'); return true; }, verdict);
    await withAiTraceScope(SCOPE, async () => { await generation(recorder, 'b'); return false; }, verdict);
    const roots = recorder.drain().spans.filter((span) => span.parentSpanId === undefined);
    expect(roots.map((span) => span.status)).toEqual([{ code: 2, message: 'expected 1' }, { code: 0 }]);
    expect(roots[0]!.attributes).toContainEqual({ key: 'error.type', value: { stringValue: 'ASSERTION_FAILED' } });
  });

  it('redacts a secret that spans lines before it keeps the first line of a failure', async () => {
    const recorder = new AiTraceRecorder((text) => text.replaceAll('line one\nline two', '[secret]'));
    await expect(withAiTraceScope(SCOPE, async () => {
      await generation(recorder, 'a');
      throw new Error('bad key line one\nline two');
    })).rejects.toThrow('bad key');
    expect(recorder.drain().spans.find((span) => span.parentSpanId === undefined)!.status.message).toBe('bad key [secret]');
  });

  it('marks the step and the attempt failed with the first line of what they threw', async () => {
    const recorder = new AiTraceRecorder();
    await expect(withAiTraceScope(SCOPE, () =>
      withAiTraceStep('agent.act', 'fails', async () => {
        await generation(recorder, 'c');
        throw new RangeError('no such node\n- expected\n+ received');
      }),
    )).rejects.toThrow('no such node');
    const { spans } = recorder.drain();
    for (const name of ['agent.act "fails"', 'todos › adds one']) {
      expect(named(spans, name).status).toEqual({ code: 2, message: 'no such node' });
      expect(attributesOf(named(spans, name))['error.type']).toBe('RangeError');
    }
  });

  it('ends a tool still running when its generation fails, so a generation nested in it keeps its parent', async () => {
    const recorder = new AiTraceRecorder();
    const t = recorder.telemetry;
    await t.onStart?.({ callId: 'outer', operationId: 'ai.generateText' } as never);
    const toolCall = { toolCallId: 'c1', toolName: 'delegate', input: { goal: 'x' } };
    await t.onToolExecutionStart?.({ callId: 'outer', toolCall } as never);
    await t.executeTool?.({
      callId: 'outer',
      toolCallId: 'c1',
      execute: async () => {
        await t.onStart?.({ callId: 'inner', operationId: 'ai.generateText', functionId: 'inner' } as never);
        await t.onError?.({ callId: 'outer', error: new Error('aborted') });
        await t.onEnd?.({ callId: 'inner' } as never);
      },
    } as never);
    const { spans } = recorder.drain();
    const tool = named(spans, 'execute_tool delegate');
    expect(tool.status).toEqual({ code: 2, message: 'aborted' });
    expect(attributesOf(tool)['gen_ai.tool.call.arguments']).toBe('{"goal":"x"}');
    expect(named(spans, 'inner').parentSpanId).toBe(tool.spanId);
  });

  it('keeps the span of a tool whose result has no JSON, and fails a chat the model finished with an error', async () => {
    const recorder = new AiTraceRecorder();
    const t = recorder.telemetry;
    await t.onStart?.({ callId: 'c', operationId: 'ai.generateText' } as never);
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const toolCall = { toolCallId: 'c1', toolName: 'tap', input: {} };
    await t.onToolExecutionStart?.({ callId: 'c', toolCall } as never);
    await t.onToolExecutionEnd?.({ callId: 'c', toolCall, toolOutput: { type: 'tool-result', output: circular } } as never);
    await t.onStepStart?.({ callId: 'c', stepNumber: 0, provider: 'fake', modelId: 'fake', messages: [] } as never);
    await t.onStepEnd?.({ callId: 'c', stepNumber: 0, content: [], finishReason: 'error', usage: { inputTokens: 2 ** 63 }, response: {} } as never);
    await t.onEnd?.({ callId: 'c' } as never);
    const { spans } = recorder.drain();
    expect(attributesOf(named(spans, 'execute_tool tap'))['gen_ai.tool.call.result']).toBe('"[not serializable]"');
    const chat = named(spans, 'chat fake');
    expect(chat.status).toEqual({ code: 2, message: 'the model finished with an error' });
    expect(chat.attributes).toContainEqual({ key: 'gen_ai.usage.input_tokens', value: { doubleValue: 2 ** 63 } });
  });

  it('records a tool the SDK ran as an execute_tool span with its arguments and result', async () => {
    const recorder = new AiTraceRecorder();
    const t = recorder.telemetry;
    await t.onStart?.({ callId: 'c', operationId: 'ai.generateText' } as never);
    const toolCall = { toolCallId: 'c1', toolName: 'tap', input: { target: 'n1' } };
    await t.onToolExecutionStart?.({ callId: 'c', toolCall } as never);
    await t.onToolExecutionEnd?.({ callId: 'c', toolCall, toolOutput: { type: 'tool-result', output: 'Tapped #n1.' } } as never);
    const failing = { toolCallId: 'c2', toolName: 'fill', input: {} };
    await t.onToolExecutionStart?.({ callId: 'c', toolCall: failing } as never);
    await t.onToolExecutionEnd?.({ callId: 'c', toolCall: failing, toolOutput: { type: 'tool-error', error: new TypeError('no such node') } } as never);
    await t.onEnd?.({ callId: 'c' } as never);
    const { spans } = recorder.drain();
    const run = named(spans, 'invoke_agent');
    const tap = named(spans, 'execute_tool tap');
    expect(tap.parentSpanId).toBe(run.spanId);
    expect(tap.kind).toBe(1);
    expect(attributesOf(tap)).toEqual({
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'tap',
      'gen_ai.tool.call.id': 'c1',
      'gen_ai.tool.type': 'function',
      'gen_ai.tool.call.arguments': '{"target":"n1"}',
      'gen_ai.tool.call.result': '"Tapped #n1."',
    });
    const fill = named(spans, 'execute_tool fill');
    expect(fill.status).toEqual({ code: 2, message: 'no such node' });
    expect(attributesOf(fill)['error.type']).toBe('TypeError');
    expect(attributesOf(fill)['gen_ai.tool.call.result']).toBe('"no such node"');
  });

  it('attributes a nested generation to the tool that made it, even when tools overlap', async () => {
    const recorder = new AiTraceRecorder();
    const t = recorder.telemetry;
    const innerBDone = gate();
    for (const callId of ['A', 'B']) {
      await t.onStart?.({ callId, operationId: 'ai.generateText', functionId: `outer${callId}` } as never);
      await t.onStepStart?.({
        callId,
        stepNumber: 0,
        provider: 'p',
        modelId: 'm',
        instructions: undefined,
        messages: [],
      } as never);
      await t.onToolExecutionStart?.({ callId, toolCall: { toolCallId: `t${callId}`, toolName: `tool${callId}` } } as never);
    }
    const nested = (callId: string) => async () => {
      await t.onStart?.({ callId, operationId: 'ai.generateText', functionId: callId } as never);
      await t.onEnd?.({ callId } as never);
    };
    // Tool A starts first but its nested generation lands after tool B's.
    await Promise.all([
      t.executeTool!({
        callId: 'A',
        toolCallId: 'tA',
        execute: async () => {
          await innerBDone.promise;
          await nested('innerA')();
        },
      } as never),
      t.executeTool!({
        callId: 'B',
        toolCallId: 'tB',
        execute: async () => {
          await nested('innerB')();
          innerBDone.open();
        },
      } as never),
    ]);
    for (const callId of ['A', 'B']) {
      await t.onToolExecutionEnd?.({ callId, toolCall: { toolCallId: `t${callId}`, toolName: `tool${callId}` }, toolOutput: { type: 'tool-result', output: 1 } } as never);
    }
    const { spans } = recorder.drain({ all: true });
    for (const id of ['A', 'B']) {
      const inner = named(spans, `inner${id}`);
      const tool = named(spans, `execute_tool tool${id}`);
      expect(inner.parentSpanId).toBe(tool.spanId);
      expect(tool.parentSpanId).toBe(named(spans, `outer${id}`).spanId);
      expect(inner.traceId).toBe(tool.traceId);
    }
    expect(named(spans, 'innerA').traceId).not.toBe(named(spans, 'innerB').traceId);
  });

  it('ignores operations that are not text generations', async () => {
    const recorder = new AiTraceRecorder();
    await recorder.telemetry.onStart?.({ callId: 'e', operationId: 'ai.embed' } as never);
    await recorder.telemetry.onEnd?.({ callId: 'e' } as never);
    expect(recorder.drain({ all: true }).spans).toHaveLength(0);
  });

  it('keeps an open model call until it ends, and takes it at a final drain', async () => {
    const recorder = new AiTraceRecorder();
    const t = recorder.telemetry;
    await t.onStart?.({ callId: 'c', operationId: 'ai.generateText' } as never);
    await t.onStepStart?.({
      callId: 'c',
      stepNumber: 0,
      provider: 'p',
      modelId: 'm',
      instructions: 'sys',
      messages: [],
    } as never);
    expect(recorder.drain().spans).toHaveLength(0);
    expect(recorder.pending).toBe(true);
    const final = recorder.drain({ all: true });
    expect(final.spans.map((span) => span.name)).toEqual(['chat m', 'invoke_agent']);
    expect(final.spans[0]!.status.message).toMatch(/run ended/);
    expect(recorder.pending).toBe(false);
  });

  it('records nothing once disposed', async () => {
    const recorder = new AiTraceRecorder();
    recorder.dispose();
    await generation(recorder, 'late');
    expect(recorder.drain({ all: true })).toEqual({ spans: [] });
  });

  it('registers through the SDK loader and tolerates a missing SDK', async () => {
    const recorder = new AiTraceRecorder();
    const registered: unknown[] = [];
    await registerAiTraceRecorder(recorder, async () => ({
      registerTelemetry: (...integrations: unknown[]) => registered.push(...integrations),
    }));
    expect(registered).toEqual([recorder.telemetry]);
    await expect(
      registerAiTraceRecorder(recorder, () => Promise.reject(new Error('no ai'))),
    ).resolves.toBeUndefined();
  });
});

describe('AiTraceCollector', () => {
  it('merges snapshots into one OTLP document with spans in start order', () => {
    const collector = new AiTraceCollector();
    const span = (spanId: string, startTimeUnixNano: string): OtlpSpan => ({
      traceId: 'a'.repeat(32),
      spanId,
      name: spanId,
      kind: 1,
      startTimeUnixNano,
      endTimeUnixNano: startTimeUnixNano,
      attributes: [],
      status: { code: 0 },
    });
    collector.merge({ spans: [span('late', '1767225602000000000')] });
    collector.merge({ spans: [span('early', '999000000')] });
    const document = collector.document();
    expect(document.resourceSpans).toHaveLength(1);
    const [resource] = document.resourceSpans;
    expect(resource.resource.attributes).toEqual([{ key: 'service.name', value: { stringValue: 'e2e' } }]);
    expect(resource.scopeSpans[0].scope.name).toBe('@e2e-dev/core');
    expect(resource.scopeSpans[0].spans.map((entry) => entry.spanId)).toEqual(['early', 'late']);
  });
});

describe('stringify', () => {
  it('replaces binary payloads with a size note', () => {
    const text = stringify({ data: new Uint8Array(3), nested: [new ArrayBuffer(8)], n: 1n });
    expect(JSON.parse(text)).toEqual({
      data: '[binary 3 bytes omitted]',
      nested: ['[binary 8 bytes omitted]'],
      n: '1',
    });
  });

  it('replaces a Node Buffer with the same note, though its toJSON runs before the replacer', () => {
    const text = stringify({ data: Buffer.from('abc'), nested: [Buffer.alloc(5)], view: new DataView(new ArrayBuffer(4)) });
    expect(JSON.parse(text)).toEqual({
      data: '[binary 3 bytes omitted]',
      nested: ['[binary 5 bytes omitted]'],
      view: '[binary 4 bytes omitted]',
    });
    expect(stringify(Buffer.from('abc'))).toBe('"[binary 3 bytes omitted]"');
  });

  it('replaces binary that another object\'s toJSON returns', () => {
    const text = stringify({
      view: { toJSON: () => new Uint8Array([65, 66]) },
      buffer: { toJSON: () => Buffer.from('sk-1') },
    });
    expect(JSON.parse(text)).toEqual({ view: '[binary 2 bytes omitted]', buffer: '[binary 4 bytes omitted]' });
  });
});

it('redacts serialized tool values in a model call\'s input and output with the live ledger', async () => {
  const token = 'synthetic-trace-secret-271828';
  let known = false;
  const redact = (text: string): string => known ? text.replaceAll(token, '<secret:key>') : text;
  const recorder = new AiTraceRecorder(redact);
  const t = recorder.telemetry;
  await t.onStart?.({ callId: 'redact', operationId: 'ai.generateText' } as never);
  await t.onStepStart?.({ callId: 'redact', stepNumber: 0, provider: 'fake', modelId: 'fake', messages: [] } as never);
  await t.onLanguageModelCallStart?.({ callId: 'redact', messages: [
    { role: 'tool', content: [
      { type: 'tool-result', output: { type: 'json', value: Object.assign(Object.create(null) as Record<string, string>, { [token]: token }) } },
      { type: 'tool-result', output: { type: 'json', value: new URL(`https://example.test/?key=${token}`) } },
      { type: 'tool-result', output: { type: 'text', value: `custom ${token}` } },
    ] },
  ] } as never);
  const toolCall = { toolCallId: 'c1', toolName: 'read', input: { key: token } };
  await t.onToolExecutionStart?.({ callId: 'redact', toolCall } as never);
  known = true;
  await t.onToolExecutionEnd?.({ callId: 'redact', toolCall, toolOutput: { type: 'tool-result', output: token } } as never);
  await t.onStepEnd?.({ callId: 'redact', stepNumber: 0, content: [{ type: 'text', text: token }], finishReason: 'stop', usage: {}, response: {} } as never);
  await t.onEnd?.({ callId: 'redact' } as never);
  const { spans } = recorder.drain();
  const chat = attributesOf(named(spans, 'chat fake'));
  const tool = attributesOf(named(spans, 'execute_tool read'));
  for (const text of [chat['gen_ai.input.messages'], chat['gen_ai.output.messages'], tool['gen_ai.tool.call.arguments'], tool['gen_ai.tool.call.result']]) {
    expect(text).toContain('<secret:key>');
  }
  expect(JSON.stringify(spans)).not.toContain(token);
});

it('redacts a numeric secret inside content and keeps the content valid JSON', async () => {
  const recorder = new AiTraceRecorder((text) => text.replaceAll('424242', '<secret:PIN>'));
  const t = recorder.telemetry;
  await t.onStart?.({ callId: 'c', operationId: 'ai.generateText' } as never);
  const toolCall = { toolCallId: 'c1', toolName: 'fill', input: { pin: 424242, note: 'pin 424242' } };
  await t.onToolExecutionStart?.({ callId: 'c', toolCall } as never);
  await t.onToolExecutionEnd?.({ callId: 'c', toolCall, toolOutput: { type: 'tool-result', output: { total: 1424242 } } } as never);
  await t.onEnd?.({ callId: 'c' } as never);
  const tool = named(recorder.drain().spans, 'execute_tool fill');
  expect(jsonAttribute(tool, 'gen_ai.tool.call.arguments')).toEqual({ pin: '<secret:PIN>', note: 'pin <secret:PIN>' });
  expect(jsonAttribute(tool, 'gen_ai.tool.call.result')).toEqual({ total: '1<secret:PIN>' });
});

it('redacts span names and scope attributes before label truncation', async () => {
  const token = 'synthetic-metadata-secret-314159';
  const redact = (text: string): string => text.replaceAll(token, '<secret:key>');
  const recorder = new AiTraceRecorder(redact);
  const scope = { ...SCOPE, test: `test ${token}`, testId: `id-${token}`, target: token, agent: token };
  await withAiTraceScope(scope, () =>
    withAiTraceStep(token, 'x'.repeat(75) + token, async () => {
      await recorder.telemetry.onStart?.({ callId: 'scope', operationId: 'ai.generateText' } as never);
      await recorder.telemetry.onEnd?.({ callId: 'scope' } as never);
    }),
  );
  await recorder.telemetry.onStart?.({ callId: 'function', operationId: 'ai.generateText', functionId: `function ${token}` } as never);
  await recorder.telemetry.onEnd?.({ callId: 'function' } as never);
  const { spans } = recorder.drain();
  const step = spans.find((span) => span.name.startsWith('<secret:key> "'))!;
  expect(attributesOf(step)).toMatchObject({
    'gen_ai.agent.name': '<secret:key>',
    'e2e.test.title': 'test <secret:key>',
    'e2e.test.id': 'id-<secret:key>',
    'e2e.target': '<secret:key>',
    'e2e.step.api': '<secret:key>',
    'e2e.step.label': 'x'.repeat(75) + '<secret:key>',
  });
  expect(spans.map((span) => span.name)).toContain('function <secret:key>');
  expect(spans.map((span) => span.name)).toContain('test <secret:key> · as <secret:key>');
  expect(JSON.stringify(spans)).not.toContain(token.slice(0, 5));
});

it('omits a Buffer in a tool result instead of writing its bytes past redaction', async () => {
  const token = 'synthetic-buffer-secret-161803';
  const redact = (text: string): string => text.replaceAll(token, '<secret:key>');
  const recorder = new AiTraceRecorder(redact);
  const t = recorder.telemetry;
  const bytes = Buffer.from(`key=${token}`);
  const note = `[binary ${bytes.byteLength} bytes omitted]`;
  const toolCall = { toolCallId: 'c1', toolName: 'download', input: {} };
  await t.onStart?.({ callId: 'buffer', operationId: 'ai.generateText' } as never);
  await t.onStepStart?.({ callId: 'buffer', stepNumber: 0, provider: 'fake', modelId: 'fake', messages: [] } as never);
  await t.onToolExecutionStart?.({ callId: 'buffer', toolCall } as never);
  await t.onToolExecutionEnd?.({ callId: 'buffer', toolCall, toolOutput: { type: 'tool-result', output: bytes } } as never);
  await t.onStepEnd?.({ callId: 'buffer', stepNumber: 0, content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'download', output: bytes, providerExecuted: true }], finishReason: 'stop', usage: {}, providerMetadata: { fake: { raw: bytes } }, response: {} } as never);
  await t.onEnd?.({ callId: 'buffer' } as never);
  const { spans } = recorder.drain();
  const trace = JSON.stringify(spans);
  expect(trace).not.toContain('\\"Buffer\\"');
  expect(trace).not.toContain(JSON.stringify([...bytes]).slice(1, -1));
  const chat = named(spans, 'chat fake');
  expect(jsonAttribute(named(spans, 'execute_tool download'), 'gen_ai.tool.call.result')).toBe(note);
  expect(jsonAttribute(chat, 'gen_ai.output.messages')).toEqual([{ role: 'assistant', parts: [{ type: 'tool_call_response', id: 'c1', response: note }] }]);
  expect(jsonAttribute(chat, 'e2e.response.provider_metadata')).toEqual({ fake: { raw: note } });
});

it('omits the JSON copy of a Buffer tool result in the next prompt', async () => {
  const token = 'synthetic-buffer-secret-271828';
  const redact = (text: string): string => text.replaceAll(token, '<secret:key>');
  const recorder = new AiTraceRecorder(redact);
  const t = recorder.telemetry;
  const bytes = Buffer.from(`key=${token}`);
  // What the AI SDK keeps once it has normalized the tool result to JSON.
  const copy = JSON.parse(JSON.stringify(bytes)) as unknown;
  const toolMessage = { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'download', output: { type: 'json', value: copy } }] };
  await t.onStart?.({ callId: 'copy', operationId: 'ai.generateText' } as never);
  await t.onStepStart?.({ callId: 'copy', stepNumber: 0, provider: 'fake', modelId: 'fake', messages: [toolMessage] } as never);
  await t.onLanguageModelCallStart?.({ callId: 'copy', messages: [toolMessage] } as never);
  await t.onStepEnd?.({ callId: 'copy', stepNumber: 0, content: [], finishReason: 'stop', usage: {}, response: {} } as never);
  await t.onEnd?.({ callId: 'copy' } as never);
  const trace = JSON.stringify(recorder.drain());
  expect(trace).not.toContain('\\"Buffer\\"');
  expect(trace).not.toContain(JSON.stringify([...bytes]).slice(1, -1));
  expect(trace).toContain(`[binary ${bytes.byteLength} bytes omitted]`);
});

it('keeps an object that only looks like a serialized Buffer', () => {
  expect(JSON.parse(stringify({ v: { type: 'Buffer', data: ['a'] } }))).toEqual({ v: { type: 'Buffer', data: ['a'] } });
  expect(JSON.parse(stringify({ v: { type: 'Buffer', data: [1], extra: true } }))).toEqual({ v: { type: 'Buffer', data: [1], extra: true } });
  expect(JSON.parse(stringify({ v: { type: 'Buffer', data: Object.assign([65], { length: 3 }) } }))).toEqual({ v: { type: 'Buffer', data: [65, null, null] } });
  class Upload {
    constructor(readonly filename: string, readonly data: number[]) {}
    get type(): string { return 'Buffer'; }
  }
  expect(JSON.parse(stringify({ v: new Upload('report.csv', [97, 98, 99]) }))).toEqual({ v: { filename: 'report.csv', data: [97, 98, 99] } });
  class Shaped {
    readonly type = 'Buffer';
    readonly data = [1, 2];
  }
  expect(JSON.parse(stringify({ v: new Shaped() }))).toEqual({ v: { type: 'Buffer', data: [1, 2] } });
  const hidden = Object.defineProperty({ note: 'keep me', data: [1, 2] }, 'type', { value: 'Buffer', enumerable: false });
  expect(JSON.parse(stringify({ v: hidden }))).toEqual({ v: { note: 'keep me', data: [1, 2] } });
});

it('reads each value once, as JSON.stringify does without a replacer', () => {
  let reads = 0;
  const list: number[] = [];
  Object.defineProperty(list, 0, { enumerable: true, get: () => { reads += 1; if (reads > 1) throw new Error('read twice'); return 1; } });
  list.length = 1;
  expect(stringify(list)).toBe('[1]');
  let dataReads = 0;
  const record = { type: 'text', get data() { dataReads += 1; if (dataReads > 1) throw new Error('read twice'); return 'x'; } };
  expect(JSON.parse(stringify({ record }))).toEqual({ record: { type: 'text', data: 'x' } });
  let byteReads = 0;
  const bytes: number[] = [];
  Object.defineProperty(bytes, 0, { enumerable: true, get: () => { byteReads += 1; if (byteReads > 1) throw new Error('read twice'); return 65; } });
  expect(JSON.parse(stringify({ type: 'Buffer', data: bytes }))).toEqual({ type: 'Buffer', data: [65] });
});
