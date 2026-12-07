/**
 * What an AI trace says about a model call's content: SDK messages and tool
 * values turned into the OpenTelemetry GenAI message shapes
 * (`gen_ai.input.messages`, `gen_ai.output.messages`), with inline media
 * omitted and text redacted on the way to JSON.
 */

/**
 * A tool result's output with encoded media omitted from its content parts.
 * The output keeps the SDK's shape: the convention leaves a tool response
 * free-form, and user JSON in it is not inspected.
 */
function toolOutput(output: unknown): unknown {
  const record = traceObject(output);
  if (record?.['type'] !== 'content' || !Array.isArray(record['value'])) return output;
  return { ...record, value: record['value'].map(toolOutputPart) };
}

/** Tools return media in the message part shapes as well as the tool output ones. */
function toolOutputPart(part: unknown): unknown {
  const record = traceObject(part);
  switch (record?.['type']) {
    case 'image':
      return { ...record, image: omitInlineData(record['image']) };
    case 'file':
    case 'reasoning-file': {
      const data = traceObject(record['data']);
      if (data?.['type'] === 'data') return { ...record, data: { ...data, data: omitInlineData(data['data']) } };
      if (data?.['type'] === 'url') return { ...record, data: { ...data, url: omitDataUrl(data['url']) } };
      return { ...record, data: omitInlineData(record['data']) };
    }
    case 'image-data':
    case 'file-data':
      return { ...record, data: omitInlineData(record['data']) };
    case 'image-url':
    case 'file-url':
      return { ...record, url: omitDataUrl(record['url']) };
    default:
      return part;
  }
}

/** The object fields needed to read an SDK content part. */
function traceObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Keeps remote URLs and references while omitting inline binary data without decoding it. */
function omitInlineData(value: unknown): unknown {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return binaryNote(value.byteLength);
  if (value instanceof URL) return omitDataUrl(value);
  if (typeof value !== 'string') return value;
  const prefix = /^data:[^,]*;base64,/i.exec(value);
  if (prefix === null && /^[a-z][a-z\d+.-]*:/i.test(value)) return value;
  const encoded = (prefix === null ? value : value.slice(prefix[0].length)).replaceAll(/\s/g, '');
  return binaryNote(Buffer.byteLength(encoded, 'base64'));
}

/** A base64 data URL contains inline bytes; other URL forms remain useful diagnostics. */
function omitDataUrl(value: unknown): unknown {
  const url = value instanceof URL ? value.href : value;
  return typeof url === 'string' && /^data:[^,]*;base64,/i.test(url) ? omitInlineData(url) : value;
}

/** The marker that stands for omitted media. */
function binaryNote(bytes: number): string {
  return `[binary ${bytes} bytes omitted]`;
}

/**
 * Whether a value is what `Buffer.prototype.toJSON` produces. The AI SDK keeps
 * JSON-normalized copies of tool results (the step's response messages and the
 * next request's prompt), where a Buffer is already this plain object.
 */
function serializedBufferBytes(value: unknown): number | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== 2 || !keys.includes('type') || !keys.includes('data')) return undefined;
  // Read descriptors, not properties, so no accessor runs here. A hole or an accessor element has no value.
  const own = (holder: object, key: PropertyKey): unknown => Object.getOwnPropertyDescriptor(holder, key)?.value;
  const data = own(value, 'data');
  if (own(value, 'type') !== 'Buffer' || !Array.isArray(data)) return undefined;
  for (let index = 0; index < data.length; index += 1) {
    const byte = own(data, index);
    if (typeof byte !== 'number' || !Number.isInteger(byte) || byte < 0 || byte > 255) return undefined;
  }
  return data.length;
}

/**
 * JSON with binary views omitted and text redacted after toJSON has exposed
 * its serialized value. Binary is checked on that value: a typed array or
 * `ArrayBuffer` (including one another object's toJSON returns), and the
 * plain `{ type: 'Buffer', data: [...] }` that a Node `Buffer`'s toJSON
 * produces and the AI SDK keeps in its JSON copies. The property is not read
 * again, so an accessor runs once, as without a replacer.
 */
export function stringify(value: unknown, redact: (text: string) => string = text => text): string {
  return JSON.stringify(value, (_key: string, current: unknown) => {
    if (current instanceof ArrayBuffer || ArrayBuffer.isView(current)) return binaryNote(current.byteLength);
    const serialized = serializedBufferBytes(current);
    if (serialized !== undefined) return binaryNote(serialized);
    if (typeof current === 'string') return redact(current);
    // A numeric secret (a PIN, a one-time code) can come back as a JSON number.
    if (typeof current === 'number') {
      const text = String(current);
      const redacted = redact(text);
      return redacted === text ? current : redacted;
    }
    if (typeof current === 'bigint') return redact(current.toString());
    if (current !== null && typeof current === 'object' && !Array.isArray(current)) {
      return Object.fromEntries(Object.entries(current).map(([key, entry]) => [redact(key), entry]));
    }
    return current;
  });
}

/** The system prompt as `gen_ai.system_instructions` parts. */
export function genAiInstructions(instructions: unknown): unknown[] | undefined {
  if (instructions === undefined || instructions === null) return undefined;
  const list: unknown[] = Array.isArray(instructions) ? instructions : [instructions];
  return list.map((entry: unknown) => {
    const text = typeof entry === 'string' ? entry : traceObject(entry)?.['content'];
    return typeof text === 'string' ? { type: 'text', content: text } : entry;
  });
}

/** SDK prompt messages as `gen_ai.input.messages`. */
export function genAiMessages(messages: readonly unknown[]): unknown[] {
  return messages.map((message) => {
    const record = traceObject(message);
    return record === undefined ? message : { role: record['role'], parts: genAiParts(record['content']) };
  });
}

/**
 * A step's content as the one assistant message of `gen_ai.output.messages`.
 * The result of a tool the SDK ran is no model output: it is on the tool's
 * own span, and in the next call's input.
 */
export function genAiOutput(content: unknown): unknown[] {
  const produced = Array.isArray(content)
    ? content.filter((part: unknown) => {
      const record = traceObject(part);
      const type = record?.['type'];
      return (type !== 'tool-result' && type !== 'tool-error') || record?.['providerExecuted'] === true;
    })
    : content;
  return [{ role: 'assistant', parts: genAiParts(produced) }];
}

/** Prepared tool definitions as `gen_ai.tool.definitions`. */
export function genAiTools(tools: ReadonlyArray<Record<string, unknown>>): unknown[] {
  return tools.map((tool) => ({
    type: tool['type'] ?? 'function',
    name: tool['name'],
    ...(tool['description'] === undefined ? {} : { description: tool['description'] }),
    ...(tool['inputSchema'] === undefined ? {} : { parameters: tool['inputSchema'] }),
  }));
}

/** The finish reason in the convention's spelling. */
export function genAiFinishReason(reason: string): string {
  if (reason === 'tool-calls') return 'tool_call';
  return reason === 'content-filter' ? 'content_filter' : reason;
}

function genAiParts(content: unknown): unknown[] {
  if (typeof content === 'string') return [{ type: 'text', content }];
  return Array.isArray(content) ? content.map(genAiPart) : [];
}

/** One SDK content part, inline media omitted. A part the convention has no name for stays as it is. */
function genAiPart(part: unknown): unknown {
  const record = traceObject(part);
  if (record === undefined) return part;
  switch (record['type']) {
    case 'text':
      return { type: 'text', content: record['text'] };
    case 'reasoning':
      return { type: 'reasoning', content: record['text'] };
    case 'tool-call':
      return { type: 'tool_call', id: record['toolCallId'], name: record['toolName'], arguments: record['input'] };
    case 'tool-result':
      return { type: 'tool_call_response', id: record['toolCallId'], response: toolOutput(record['output']) };
    case 'tool-error':
      return { type: 'tool_call_response', id: record['toolCallId'], response: errorText(record['error']) };
    case 'image':
      return genAiMedia(part, record['image'], record['mediaType'], 'image');
    case 'file':
    case 'reasoning-file': {
      // A file the model generated is the SDK's file object, not prompt-shaped data.
      const generated = traceObject(record['file']);
      return generated === undefined
        ? genAiMedia(part, record['data'], record['mediaType'])
        : genAiMedia({ type: record['type'] }, generated['base64'], generated['mediaType']);
    }
    default:
      return part;
  }
}

function genAiMedia(part: unknown, source: unknown, mediaType: unknown, kind?: string): unknown {
  const tagged = traceObject(source);
  if (tagged?.['type'] === 'text') return { type: 'text', content: tagged['text'] };
  const url = tagged?.['type'] === 'url';
  const value = tagged?.['type'] === 'data' ? tagged['data'] : url ? tagged['url'] : source;
  const described = typeof mediaType === 'string'
    ? { mime_type: mediaType, modality: kind ?? modality(mediaType) }
    : kind === undefined ? {} : { modality: kind };
  const kept = url ? omitDataUrl(value) : omitInlineData(value);
  if (kept !== value) return { type: 'blob', ...described, content: kept };
  if (value instanceof URL) return { type: 'uri', ...described, uri: value.href };
  return typeof value === 'string' ? { type: 'uri', ...described, uri: value } : part;
}

/** An `Error` serializes to `{}`; its message is what a reader needs. */
export function errorText(error: unknown): unknown {
  return error instanceof Error ? error.message : error;
}

function modality(mediaType: string): string {
  const kind = mediaType.slice(0, mediaType.indexOf('/'));
  return kind === 'image' || kind === 'video' || kind === 'audio' ? kind : 'document';
}
