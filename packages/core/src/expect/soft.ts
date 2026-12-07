/** expect.soft: matcher failures kept for the end of the body instead of thrown. */

import { classifyError, E2EError, TestError } from '../internal/errors.ts';
import { currentAttempt } from './attempt.ts';

/**
 * The soft failures of one attempt. The runner opens one per attempt and
 * closes it when the body settles; a failure kept while it is open fails the
 * attempt then, all of them in one error. Closed, it keeps nothing, and the
 * matcher throws as a hard `expect` would.
 */
export class SoftFailures {
  private readonly failures: E2EError[] = [];
  private open = true;

  /** Keeps `error` for the verdict; false once the body has settled, when the caller must throw it instead. */
  keep(error: E2EError): boolean {
    if (!this.open) return false;
    this.failures.push(error);
    return true;
  }

  /**
   * Ends collection and returns the one error for everything kept, or nothing
   * when every soft matcher passed. The error unwinds through the first
   * failure's frames, so the report points at the first `expect.soft` line;
   * its message, every line of it, is not carried over. Each message passes
   * `redact` before its lines are indented under its number: a value that
   * spans lines no longer matches once they are.
   * Hands out each failure once: a second close, after a body that timed out
   * or was interrupted, returns nothing.
   */
  close(redact: (text: string) => string): TestError | undefined {
    this.open = false;
    const failures = this.failures.splice(0);
    const [first] = failures;
    if (first === undefined) return undefined;
    const count = failures.length;
    const lines = [
      `${count} soft assertion${count === 1 ? '' : 's'} failed`,
      ...failures.map((failure, i) => `${i + 1}. ${redact(failure.message).split('\n').join('\n   ')}`),
    ];
    const error = new TestError('ASSERTION_FAILED', lines.join('\n'));
    const origin = first.cause instanceof Error && first.cause.stack !== undefined ? first.cause : first;
    if (origin.stack !== undefined) error.stack = [`${error.name}: ${error.message}`, ...framesOf(origin, redact)].join('\n');
    return error;
  }
}

/**
 * Keeps an assertion failure on the running attempt, or rethrows it when
 * nothing is collecting. An engine fixture's matcher throws from its own copy
 * of the error module, so the failure is classified rather than checked with
 * `instanceof`.
 */
function keepOrThrow(error: unknown, soft: SoftFailures | undefined): void {
  const classified = classifyError(error);
  if (classified.code !== 'ASSERTION_FAILED' || soft?.keep(classified) !== true) throw error;
}

/** The properties of an expectation that lead to another one. */
const CHAINS: ReadonlySet<string | symbol> = new Set(['not', 'resolves', 'rejects']);

/**
 * Every matcher of `expectation` with its `ASSERTION_FAILED` swallowed into
 * the running attempt's soft failures. `.not`, `.resolves`, and `.rejects`
 * soften the same way. Methods run against the real expectation, so nothing
 * about how it is built matters here: the value matchers, the locator matchers, and an engine fixture's
 * attached matchers all go through the one wrapper.
 */
export function soften<E extends object>(expectation: E): E {
  return new Proxy(expectation, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (CHAINS.has(key) && typeof value === 'object' && value !== null) return soften(value);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => {
        // An asynchronous matcher belongs to the attempt that called it, not a later session.
        const soft = currentAttempt()?.soft;
        let result: unknown;
        try {
          result = (value as (...args: unknown[]) => unknown).apply(target, args);
        } catch (error) {
          keepOrThrow(error, soft);
          return undefined;
        }
        if (result instanceof Promise) return result.catch((error: unknown) => keepOrThrow(error, soft));
        return result;
      };
    },
  });
}

/**
 * The frame lines of `error`'s stack, without the message it starts with:
 * the header is cut off whole when the stack starts with it, as V8 and Bun
 * write it, so no line of the message passes for a frame. A stack that
 * starts some other way is redacted before its frame lines are picked, so a
 * line of a value that spans lines is never kept apart from the rest.
 */
function framesOf(error: Error, redact: (text: string) => string): string[] {
  const stack = error.stack ?? '';
  const header = error.message === '' ? error.name : `${error.name}: ${error.message}`;
  if (stack.startsWith(`${header}\n`)) return stack.slice(header.length + 1).split('\n');
  return redact(stack).split('\n').filter((line) => /^\s+at\s/.test(line));
}
