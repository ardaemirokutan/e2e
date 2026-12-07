import { DefaultGeneratedFile } from 'ai';
import { describe, expect, it } from 'vitest';
import { AiTraceRecorder } from '@e2e-dev/core/lib/internal/ai-trace';
import { attributesOf, jsonAttribute } from '../helpers/otlp.ts';

/** Records SDK message parts and a raw tool value without making a model call. */
async function recordMessages(messages: unknown[], rawOutput: unknown = undefined) {
  const recorder = new AiTraceRecorder();
  const telemetry = recorder.telemetry;
  const toolCall = { toolCallId: 'raw', toolName: 'inspect', input: rawOutput };
  await telemetry.onStart?.({ callId: 'media', operationId: 'ai.generateText' } as never);
  await telemetry.onStepStart?.({
    callId: 'media', stepNumber: 0, provider: 'test', modelId: 'media', messages,
  } as never);
  await telemetry.onLanguageModelCallStart?.({ callId: 'media', messages } as never);
  await telemetry.onToolExecutionStart?.({ callId: 'media', toolCall } as never);
  await telemetry.onToolExecutionEnd?.({ callId: 'media', toolCall, toolOutput: { type: 'tool-result', output: rawOutput } } as never);
  await telemetry.onStepEnd?.({
    callId: 'media', stepNumber: 0, finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 },
    content: messages.flatMap((message) => (message as { role: string; content: unknown[] }).role === 'assistant' ? (message as { content: unknown[] }).content : []),
    providerMetadata: { test: rawOutput },
    response: {},
  } as never);
  await telemetry.onEnd?.({ callId: 'media' } as never);
  const { spans } = recorder.drain();
  recorder.dispose();
  const chat = spans.find((span) => span.name === 'chat media')!;
  const tool = spans.find((span) => span.name === 'execute_tool inspect')!;
  return {
    chat,
    tool,
    input: jsonAttribute(chat, 'gen_ai.input.messages'),
    output: jsonAttribute(chat, 'gen_ai.output.messages'),
  };
}

describe('AI trace inline media', () => {
  it('omits a file the model generated, which the SDK hands over as its own file object', async () => {
    const encoded = Buffer.alloc(3_000, 165).toString('base64');
    const recorder = new AiTraceRecorder();
    const telemetry = recorder.telemetry;
    await telemetry.onStart?.({ callId: 'file', operationId: 'ai.generateText' } as never);
    await telemetry.onStepStart?.({ callId: 'file', stepNumber: 0, provider: 'test', modelId: 'media', messages: [] } as never);
    await telemetry.onStepEnd?.({
      callId: 'file',
      stepNumber: 0,
      content: [{ type: 'file', file: new DefaultGeneratedFile({ data: encoded, mediaType: 'image/png' }) }],
      finishReason: 'stop',
      usage: {},
      response: {},
    } as never);
    await telemetry.onEnd?.({ callId: 'file' } as never);
    const chat = recorder.drain().spans.find((span) => span.name === 'chat media')!;
    expect(jsonAttribute(chat, 'gen_ai.output.messages')).toEqual([
      { role: 'assistant', parts: [{ type: 'blob', mime_type: 'image/png', modality: 'image', content: '[binary 3000 bytes omitted]' }] },
    ]);
  });

  it.each([0, 1, 102_400])('records the decoded byte count for %i bytes in SDK content parts', async (size) => {
    const encoded = Buffer.alloc(size, 165).toString('base64');
    const note = `[binary ${size} bytes omitted]`;
    const media = [
      { type: 'file', mediaType: 'image/png', filename: 'capture.png', data: { type: 'data', data: encoded } },
      { type: 'file', mediaType: 'application/pdf', data: encoded },
      { type: 'image', image: encoded },
      { type: 'reasoning-file', mediaType: 'image/png', data: { type: 'data', data: encoded } },
      { type: 'image-data', mediaType: 'image/png', data: encoded },
      { type: 'file-data', mediaType: 'application/pdf', data: encoded },
    ];
    const png = { type: 'blob', mime_type: 'image/png', modality: 'image', content: note };
    const parts = [png, { type: 'blob', mime_type: 'application/pdf', modality: 'document', content: note }, { type: 'blob', modality: 'image', content: note }];
    // A tool result's value stays in the SDK's shape, its bytes omitted.
    const toolValue = [
      { type: 'file', mediaType: 'image/png', filename: 'capture.png', data: { type: 'data', data: note } },
      { type: 'file', mediaType: 'application/pdf', data: note },
      { type: 'image', image: note },
      { type: 'reasoning-file', mediaType: 'image/png', data: { type: 'data', data: note } },
      { type: 'image-data', mediaType: 'image/png', data: note },
      { type: 'file-data', mediaType: 'application/pdf', data: note },
    ];
    const messages = [
      { role: 'user', content: media.slice(0, 3) },
      { role: 'assistant', content: [media[3]] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'capture', toolName: 'inspect', output: { type: 'content', value: media } }] },
    ];
    const before = JSON.stringify(messages);
    const recorded = await recordMessages(messages);
    expect(recorded.input).toEqual([
      { role: 'user', parts },
      { role: 'assistant', parts: [png] },
      { role: 'tool', parts: [{ type: 'tool_call_response', id: 'capture', response: { type: 'content', value: toolValue } }] },
    ]);
    expect(recorded.output).toEqual([{ role: 'assistant', parts: [png] }]);
    expect(JSON.stringify(messages)).toBe(before);
    expect(Buffer.byteLength(JSON.stringify(recorded.chat))).toBeLessThan(4_000);
    expect(attributesOf(recorded.chat)).toMatchObject({ 'gen_ai.usage.input_tokens': 1, 'gen_ai.usage.output_tokens': 1 });
    if (size > 3) expect(JSON.stringify(recorded.chat)).not.toContain(encoded);
  });

  it('counts unpadded and whitespace-separated base64, binary views, and base64 data URLs', async () => {
    const dataUrl = 'data:image/png;base64,Zg==';
    const note = '[binary 1 bytes omitted]';
    const files = ['Zg', ' Z g==\n', Buffer.from([102]), new Uint8Array([102]), new ArrayBuffer(1), dataUrl];
    const content = [
      ...files.map((data) => ({ type: 'file', mediaType: 'image/png', data: { type: 'data', data } })),
      { type: 'image', image: new URL(dataUrl) },
      { type: 'file', mediaType: 'image/png', data: { type: 'url', url: new URL(dataUrl) } },
    ];
    const toolContent = [{ type: 'image-url', url: dataUrl }, { type: 'file-url', url: dataUrl, mediaType: 'image/png' }];
    const recorded = await recordMessages([
      { role: 'user', content },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 't', toolName: 'inspect', output: { type: 'content', value: toolContent } }] },
    ]);
    const png = { type: 'blob', mime_type: 'image/png', modality: 'image', content: note };
    expect(recorded.input).toEqual([
      { role: 'user', parts: [...files.map(() => png), { type: 'blob', modality: 'image', content: note }, png] },
      { role: 'tool', parts: [{ type: 'tool_call_response', id: 't', response: { type: 'content', value: [
        { type: 'image-url', url: note },
        { type: 'file-url', url: note, mediaType: 'image/png' },
      ] } }] },
    ]);
  });

  it('preserves text, URLs, references, raw tool JSON, and lookalike objects in tool arguments', async () => {
    const encoded = 'ZmlsZSBjb250ZW50';
    const lookalike = { type: 'file', mediaType: 'image/png', data: { type: 'data', data: encoded } };
    const rawOutput = { png: encoded, nested: lookalike, messages: [{ role: 'user', content: [lookalike] }] };
    const url = new URL('https://example.com/image.png');
    const reference = { provider: 'uploaded-file-id' };
    const messages = [
      { role: 'user', content: [
        { type: 'text', text: encoded },
        { type: 'file', mediaType: 'text/plain', data: { type: 'text', text: encoded } },
        { type: 'image', image: url },
        { type: 'image', image: reference },
        { type: 'file', mediaType: 'image/png', data: url },
        { type: 'file', mediaType: 'image/png', data: url.href },
        { type: 'file', mediaType: 'image/png', data: { type: 'url', url } },
        { type: 'file', mediaType: 'image/png', data: { type: 'reference', reference } },
        { type: 'file', mediaType: 'text/plain', data: 'data:text/plain,hello' },
      ] },
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'inspect', input: rawOutput }] },
      { role: 'tool', content: [
        { type: 'tool-result', toolCallId: 'c1', toolName: 'inspect', output: { type: 'json', value: rawOutput } },
        { type: 'tool-result', toolCallId: 'c1', toolName: 'inspect', output: { type: 'error-json', value: rawOutput } },
        { type: 'tool-result', toolCallId: 'c1', toolName: 'inspect', output: { type: 'text', value: encoded } },
      ] },
    ];
    const recorded = await recordMessages(messages, rawOutput);
    const png = { mime_type: 'image/png', modality: 'image' };
    const call = { type: 'tool_call', id: 'c1', name: 'inspect', arguments: rawOutput };
    expect(recorded.input).toEqual([
      { role: 'user', parts: [
        { type: 'text', content: encoded },
        { type: 'text', content: encoded },
        { type: 'uri', modality: 'image', uri: url.href },
        { type: 'image', image: reference },
        { type: 'uri', ...png, uri: url.href },
        { type: 'uri', ...png, uri: url.href },
        { type: 'uri', ...png, uri: url.href },
        { type: 'file', mediaType: 'image/png', data: { type: 'reference', reference } },
        { type: 'uri', mime_type: 'text/plain', modality: 'document', uri: 'data:text/plain,hello' },
      ] },
      { role: 'assistant', parts: [call] },
      { role: 'tool', parts: [
        { type: 'tool_call_response', id: 'c1', response: { type: 'json', value: rawOutput } },
        { type: 'tool_call_response', id: 'c1', response: { type: 'error-json', value: rawOutput } },
        { type: 'tool_call_response', id: 'c1', response: { type: 'text', value: encoded } },
      ] },
    ]);
    expect(recorded.output).toEqual([{ role: 'assistant', parts: [call] }]);
    expect(jsonAttribute(recorded.tool, 'gen_ai.tool.call.arguments')).toEqual(rawOutput);
    expect(jsonAttribute(recorded.tool, 'gen_ai.tool.call.result')).toEqual(rawOutput);
    expect(jsonAttribute(recorded.chat, 'e2e.response.provider_metadata')).toEqual({ test: rawOutput });
  });
});
