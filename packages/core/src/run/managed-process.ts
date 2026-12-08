/** Spawned-process management for the app commands targets declare. */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';
import type { Readiness, SpawnedCommand } from '../config/command.ts';
import { InfrastructureError } from '../internal/errors.ts';
import { SecretLedger, StreamRedactor, type SecretList } from '../internal/redact.ts';
import { sleep } from '../internal/time.ts';
import { processSecrets, processSecretsBeside } from './secrecy.ts';

const INHERITED_ENV = ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'COMSPEC'] as const;

/** How long an app command gets to become ready, and its `env` function gets to return, when `startupTimeout` isn't set. */
export const DEFAULT_STARTUP_TIMEOUT_MS = 60_000;
/** Readiness polling starts fast and backs off; a booting server answers late, not on a schedule. */
const READY_POLL_MIN_MS = 25;
const READY_POLL_MAX_MS = 250;
/** One readiness probe never outlives this, so a half-open server cannot stall the deadline check. */
const READY_PROBE_TIMEOUT_MS = 2_000;
/**
 * A wait past half its budget narrates once, so a stalled service is visible
 * while it stalls and not only 180 s later. Under this floor a short budget
 * stays quiet: half of it is not long enough to call a stall.
 */
const PROGRESS_NOTICE_MIN_MS = 5_000;
/** How much of the process's own output a startup failure quotes, from each end of it. */
const OUTPUT_WINDOW_LINES = 20;
const OUTPUT_WINDOW_BYTES = 4_096;
/** How much of each end of a long log the quote reads; a log within twice this is read whole. */
const OUTPUT_SCAN_BYTES = 1_048_576;
/** What a read that has ended is looked past as: a noncharacter, which no value is spelled with, so no occurrence runs into it. */
const ENDED = '\uffff';
/** Room for a terminal sequence a read starts inside, which stripping no longer recognizes, so it stays as text; an OSC payload runs on to its terminator. */
const CUT_SEQUENCE_SLACK = 1_024;
/** How much of the log one read takes in as the quote streams through it. */
const READ_CHUNK_BYTES = 65_536;
/** Every line break a log may hold, `\r\n` first so it counts once. */
const LINE_BREAK = /\r\n|\n|\r/;
/** Stands between the first and last lines of a log too long to quote whole. */
const OUTPUT_OMITTED = '[startup output omitted]';
/**
 * `command.env` and `inheritEnv` values this long are redacted from the quoted
 * output; shorter ones (a port, a flag) would blank ordinary text without
 * hiding anything. The shared redactor has no floor of its own.
 */
const REDACTED_ENV_MIN_LENGTH = 4;

/**
 * The child's environment: the default names from `process.env`, what
 * `inheritEnv` matches in `source` (only variables that are set), then
 * `command.env`, each layer replacing the one before. Windows reads names
 * case-insensitively (`Path`), so there names match and replace that way
 * too. `inherited` is what `inheritEnv` copied.
 */
function childEnv(
  command: SpawnedCommand,
  source: NodeJS.ProcessEnv,
): { env: Record<string, string>; inherited: [string, string][] } {
  const fold = process.platform === 'win32' ? (name: string) => name.toUpperCase() : (name: string) => name;
  const patterns = (command.inheritEnv ?? []).map(fold);
  const names = new Set(patterns.filter((pattern) => !pattern.endsWith('*')));
  const prefixes = patterns.filter((pattern) => pattern.endsWith('*')).map((pattern) => pattern.slice(0, -1));
  const inherited = Object.entries(source).filter((entry): entry is [string, string] => {
    const name = fold(entry[0]);
    return entry[1] !== undefined && (names.has(name) || prefixes.some((prefix) => name.startsWith(prefix)));
  });
  const defaults = INHERITED_ENV.flatMap((key) => {
    const value = process.env[key];
    return value === undefined ? [] : [[key, value] as const];
  });
  const byName = new Map<string, readonly [string, string]>();
  for (const entry of [...defaults, ...inherited, ...Object.entries(command.env ?? {})]) byName.set(fold(entry[0]), entry);
  return { env: Object.fromEntries(byName.values()), inherited };
}

/** Every spawned process group still running, for the forced exit that cannot wait on `stop`. */
const live = new Set<ChildProcess>();

/**
 * Sends `signal` to the whole process group behind `child` (the child alone
 * on Windows, which has no process groups); a group already gone is fine.
 */
function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    if (process.platform !== 'win32') process.kill(-pid, signal);
    else child.kill(signal);
  } catch {
    // process already gone
  }
}

/** A leader exiting does not mean its descendants have left the process group. */
function processGroupRunning(child: ChildProcess): boolean {
  if (process.platform === 'win32') return child.exitCode === null && child.signalCode === null;
  if (child.pid === undefined) return false;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Kills every process group this module spawned and has not yet released,
 * synchronously and without waiting: the last resort before the process
 * exits on the spot, so nothing it started outlives it. A reused process was
 * never spawned here and is left alone.
 */
export function killManagedProcessGroups(): void {
  for (const child of live) signalProcessGroup(child, 'SIGKILL');
}

/** Stops in flight, each settling once its process group is gone, by exit or by the force-kill at `shutdownTimeout`. */
const stopping = new Set<Promise<void>>();

/** Resolves once every stop in flight has ended its process group. */
export async function stopsSettled(): Promise<void> {
  await Promise.allSettled(stopping);
}

interface ExitStatus {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

function describeExit(exit: ExitStatus): string {
  return exit.code === null ? `was terminated by ${exit.signal}` : `exited with code ${exit.code}`;
}

/** One readiness probe: true when `url` answers 200 through 499 within `timeoutMs`. */
async function answers(url: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetch(url, { redirect: 'manual', signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]) });
    return response.status >= 200 && response.status <= 499;
  } catch {
    return false;
  }
}

/**
 * What the runner tells a managed process about the run: whether CI mode is
 * active (where `reuseExisting` is ignored), the environment the run resolves
 * against (what `inheritEnv` copies from; default `process.env`), where to
 * narrate run-level progress such as a reused app, and where to report the
 * process starting and becoming ready.
 */
export interface ManagedProcessHooks {
  readonly ci?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly notice?: (message: string) => void;
  /** `url` is the one the readiness probe polls; undefined for a command that is ready when it exits. */
  readonly starting?: (label: string, url: string | undefined) => void;
  /** `reused` when the process attached to one already serving the URL instead of spawning. */
  readonly ready?: (label: string, url: string | undefined, durationMs: number, reused: boolean) => void;
  /** The owned command exited after URL readiness and before `stop` was requested. */
  readonly unexpectedExit?: (cause: InfrastructureError) => void;
}

/**
 * One command the runner owns: spawned as a process group, waited on until
 * its readiness contract holds, and terminated signal-then-force. `label`
 * names it in every error (`target "web" command`, `service "postgres"`).
 */
export class ManagedProcess {
  private child: ChildProcess | null = null;
  private stopping: Promise<void> | undefined;
  private watching = false;
  private reusedExisting = false;
  private spawnedProcess = false;
  /** The `command.env` and `inheritEnv` values a quote of the log redacts, taken at spawn. */
  private envSecrets: SecretList = [];

  constructor(
    private readonly label: string,
    private readonly command: SpawnedCommand,
    private readonly projectRoot: string,
    private readonly readiness: Readiness,
    private readonly hooks: ManagedProcessHooks = {},
  ) {}

  /**
   * True once `start` spawned a process: not when it attached to one already
   * serving the URL, found one there it may not reuse, or failed to spawn.
   */
  get spawned(): boolean {
    return this.spawnedProcess;
  }

  /**
   * Spawns the process group and waits for readiness. An already aborted
   * `signal` spawns nothing; one that aborts during the wait ends it early and
   * takes the process down with it. The caller reads the signal to learn the
   * run was interrupted.
   *
   * A readiness URL that already answers before the spawn belongs to a
   * process this run did not start, and HTTP readiness cannot tell which
   * process answered later. So the preflight probe decides up front: with
   * `reuseExisting` (outside CI) nothing is spawned and `stop` leaves the
   * process alone; otherwise the launch fails with `APP_ALREADY_RUNNING`
   * rather than letting the old server pass as the new command's readiness.
   * The probe spends from the same `startupTimeout` budget as the wait.
   */
  async start(signal?: AbortSignal): Promise<void> {
    // A function, not a narrowed local: the signal flips while `launch` awaits.
    const aborted = (): boolean => signal?.aborted === true;
    if (aborted()) return;
    const startedAt = Date.now();
    const url = 'readyUrl' in this.readiness ? this.readiness.readyUrl : undefined;
    this.hooks.starting?.(this.label, url);
    await this.launch(signal);
    if (!aborted()) this.hooks.ready?.(this.label, url, Date.now() - startedAt, this.reusedExisting);
  }

  /** The preflight probe, the spawn, and the readiness wait behind `start`. */
  private async launch(signal?: AbortSignal): Promise<void> {
    // A function, not a narrowed local: the signal flips while the loop awaits.
    const aborted = (): boolean => signal?.aborted === true;
    if (aborted()) return;
    // Without a URL to probe, the process exiting 0 is the readiness event.
    const readyUrl = 'readyUrl' in this.readiness ? this.readiness.readyUrl : undefined;
    const startupTimeout = this.command.startupTimeout ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const deadline = Date.now() + startupTimeout;
    if (readyUrl !== undefined) {
      const reuse = this.command.reuseExisting === true && this.hooks.ci !== true;
      if (this.command.reuseExisting === true && !reuse) {
        this.hooks.notice?.(`${this.label}: reuseExisting is ignored in CI, starting the command`);
      }
      if (await answers(readyUrl, Math.min(READY_PROBE_TIMEOUT_MS, startupTimeout), signal)) {
        if (reuse) {
          this.reusedExisting = true;
          this.hooks.notice?.(`${this.label}: reusing the process already serving ${readyUrl}`);
          return;
        }
        throw new InfrastructureError(
          'APP_ALREADY_RUNNING',
          `${readyUrl} already answered before ${this.label} started; ${
            this.hooks.ci === true
              ? 'stop that process (reuseExisting is ignored in CI)'
              : 'stop that process or set reuseExisting: true'
          }`,
        );
      }
      if (aborted()) return;
    }
    const { env, inherited } = childEnv(this.command, this.hooks.env ?? process.env);
    this.envSecrets = [...inherited, ...Object.entries(this.command.env ?? {})].filter(([, value]) => value.length >= REDACTED_ENV_MIN_LENGTH);

    const logFd = this.openLog();
    // The log appends across commands and runs; a failure quotes what landed
    // past this offset. An earlier service still running on the same file
    // appends there too, which the quote's header admits.
    const logOffset = logFd === undefined ? undefined : fs.fstatSync(logFd).size;
    let child: ChildProcess;
    try {
      child = spawn(this.command.executable, [...(this.command.args ?? [])], {
        cwd: path.resolve(this.projectRoot, this.command.cwd ?? '.'),
        env,
        detached: process.platform !== 'win32',
        stdio: logFd === undefined ? 'ignore' : ['ignore', logFd, logFd],
      });
    } finally {
      // The child holds its own copy of the descriptor once spawn returns
      // (a spawn failure surfaces as the 'error' event, not here), so the
      // parent's copy would only be a leak for the life of the run.
      if (logFd !== undefined) fs.closeSync(logFd);
    }
    this.child = child;
    this.spawnedProcess = child.pid !== undefined;
    live.add(child);
    let spawnError: Error | undefined;
    child.on('error', (error) => {
      spawnError = error;
    });
    let exit: ExitStatus | undefined;
    const exited = new Promise<void>((resolve) => {
      child.once('exit', (code, exitSignal) => {
        exit = { code, signal: exitSignal };
        resolve();
        const unexpected = this.watching;
        this.watching = false;
        if (unexpected) {
          this.hooks.unexpectedExit?.(this.unreachable(`${this.label} ${describeExit(exit)} after becoming ready`, logOffset));
        }
      });
    });

    const half = startupTimeout / 2;
    let noticed = half < PROGRESS_NOTICE_MIN_MS;
    let pollMs = READY_POLL_MIN_MS;
    for (;;) {
      if (aborted()) {
        await this.stop();
        return;
      }
      if (spawnError !== undefined) {
        throw new InfrastructureError(
          'APP_UNREACHABLE',
          `${this.label} failed to start: ${spawnError.message}`,
          { cause: spawnError },
        );
      }
      if (exit !== undefined) {
        if (readyUrl === undefined && exit.code === 0) return;
        throw this.unreachable(
          `${this.label} ${describeExit(exit)} ${readyUrl === undefined ? 'instead of 0' : 'before becoming ready'}`,
          logOffset,
        );
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        await this.stop();
        throw this.unreachable(
          readyUrl === undefined
            ? `${this.label} did not exit within ${startupTimeout} ms`
            : `${this.label} was not reachable at ${readyUrl} within ${startupTimeout} ms`,
          logOffset,
        );
      }
      if (!noticed && remaining <= half) {
        noticed = true;
        const waitingFor = readyUrl === undefined ? 'waiting for it to exit' : `waiting for ${readyUrl}`;
        const log = this.command.log === undefined ? '' : `; log: ${this.logDisplayPath()}`;
        this.hooks.notice?.(
          `${this.label} still starting after ${Math.round((startupTimeout - remaining) / 1000)}s: ${waitingFor}${log}`,
        );
      }
      // Until the notice is out, neither a probe nor a sleep runs past the
      // half mark, so it lands on time instead of after a 2 s probe.
      const untilHalf = noticed ? Number.POSITIVE_INFINITY : Math.max(READY_POLL_MIN_MS, remaining - half);
      if (
        readyUrl !== undefined &&
        (await answers(readyUrl, Math.min(READY_PROBE_TIMEOUT_MS, remaining, untilHalf), signal))
      ) {
        if (exit !== undefined || aborted()) continue;
        this.watching = true;
        return;
      }
      // The exit event wakes the wait early so an exit is seen at once, not on the next poll.
      await Promise.race([
        sleep(Math.min(pollMs, untilHalf, Math.max(0, deadline - Date.now())), signal).catch(() => undefined),
        exited,
      ]);
      pollMs = Math.min(pollMs * 2, READY_POLL_MAX_MS);
    }
  }

  /**
   * The startup failure with the log's first and last lines under it, so the
   * report alone says what the process was doing when it stalled or died. The
   * message lands in the report, so `command.env` and `inheritEnv` values are
   * redacted from the quote with the same redactor and markers as the traces,
   * the way the log itself never is. Without a log there is nothing to quote,
   * and the message says how to get one.
   */
  private unreachable(message: string, logOffset: number | undefined): InfrastructureError {
    if (logOffset === undefined) {
      return new InfrastructureError('APP_UNREACHABLE', `${message}\nset log on this command to keep its output`);
    }
    const lines = this.outputSince(logOffset);
    const detail =
      lines.length === 0
        ? `no output in ${this.logDisplayPath()}`
        : `output in ${this.logDisplayPath()} since ${this.label} started:\n${lines.map((line) => `  ${line}`).join('\n')}`;
    return new InfrastructureError('APP_UNREACHABLE', `${message}\n${detail}`);
  }

  /**
   * The lines appended to the log past `offset`, redacted, terminal controls
   * stripped, bounded so a chatty process cannot turn the message into the
   * whole log (`OutputQuote`). What is read passes through the redactor
   * before any line is dropped or cut (`readQuoted`), so a value that spans
   * lines, or one a bound falls inside, is a marker in every line it
   * reached. A log past twice `OUTPUT_SCAN_BYTES` is read at its two ends
   * only, so a failure never reads more than that however long the process
   * logged; the gap is one line the quote never shows.
   */
  private outputSince(offset: number): string[] {
    let fd: number | undefined;
    try {
      fd = fs.openSync(this.logPath(), 'r');
      const end = fs.fstatSync(fd).size;
      const ledgers = this.quoteLedgers();
      const quote = new OutputQuote();
      if (end - offset <= OUTPUT_SCAN_BYTES * 2) {
        readQuoted(fd, offset, end, ledgers, quote, 'whole');
      } else {
        readQuoted(fd, offset, offset + OUTPUT_SCAN_BYTES, ledgers, quote, 'head');
        quote.skip();
        readQuoted(fd, end - OUTPUT_SCAN_BYTES, end, ledgers, quote, 'tail');
      }
      return quote.finish();
    } catch {
      return [];
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  /**
   * What the quote redacts with, in order. One ledger holds every value the
   * quote masks: the command's own values, and every secret the process
   * knows, since the quote's indentation keeps a later pass from matching
   * one that spans lines. Holding them together, where two overlap the
   * longer one wins, as it does anywhere else. A ledger leaves the markers
   * of the names it knows as they are, so a command value that holds marker
   * text is matched first, on its own, and stays whole.
   */
  private quoteLedgers(): readonly SecretLedger[] {
    const all = new SecretLedger([...this.envSecrets, ...processSecrets.entries()], processSecretsBeside);
    const marked = this.envSecrets.filter(([, value]) => value.includes('<secret:'));
    return marked.length === 0 ? [all] : [new SecretLedger(marked), all];
  }

  private logPath(): string {
    return path.resolve(this.projectRoot, this.command.log ?? '');
  }

  /** The log as the config names it, relative to the project root, for messages. */
  private logDisplayPath(): string {
    return path.relative(this.projectRoot, this.logPath());
  }

  /**
   * Opens `command.log` for appending, creating its directory, and returns
   * the descriptor the child writes stdout and stderr to. No `log` means the
   * output is discarded as before. The same file across services and runs
   * accumulates, which is what a developer reading a failed boot wants.
   */
  private openLog(): number | undefined {
    if (this.command.log === undefined) return undefined;
    const logPath = this.logPath();
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      return fs.openSync(logPath, 'a');
    } catch (cause) {
      throw new InfrastructureError(
        'APP_UNREACHABLE',
        `${this.label} could not open its log file ${logPath}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
  }

  /** Gracefully terminates the whole process group, then force-kills. A reused process was never ours to stop. */
  async stop(): Promise<void> {
    if (this.reusedExisting) return;
    if (this.stopping !== undefined) return this.stopping;
    this.watching = false;
    const child = this.child;
    this.child = null;
    if (child === null) return;
    const stopped = this.terminate(child);
    this.stopping = stopped;
    stopping.add(stopped);
    try {
      await stopped;
    } finally {
      stopping.delete(stopped);
      if (this.stopping === stopped) this.stopping = undefined;
    }
  }

  /** Sends SIGTERM to the process group behind `child`, then SIGKILL once `shutdownTimeout` passes. */
  private async terminate(child: ChildProcess): Promise<void> {
    const shutdownTimeout = this.command.shutdownTimeout ?? 10_000;
    signalProcessGroup(child, 'SIGTERM');
    const exited = child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => child.once('exit', () => resolve()));
    // The timer is cancelled once the process is gone: left pending, it kept
    // the event loop alive for the whole timeout after the run had ended.
    const timer = new AbortController();
    const timedOut = sleep(shutdownTimeout, timer.signal).then(
      () => 'timeout' as const,
      () => 'exited' as const,
    );
    const groupExited = (async () => {
      while (processGroupRunning(child)) {
        const poll = sleep(25, timer.signal);
        // Leader exit wakes each wait; surviving descendants keep the polling cadence.
        await (child.exitCode === null && child.signalCode === null ? Promise.race([exited, poll]) : poll);
      }
    })().catch(() => undefined);
    const winner = await Promise.race([groupExited.then(() => 'exited' as const), timedOut]);
    timer.abort();
    if (winner === 'timeout') {
      signalProcessGroup(child, 'SIGKILL');
      await exited.catch(() => undefined);
    }
    live.delete(child);
  }
}

/**
 * Reads `[from, to)` of the log into `quote`: decoded, each line stripped of
 * terminal controls, then redacted as one stream, so a control sequence
 * inside a value cannot hide it and a value split across reads or lines is
 * still matched whole. A `head` read stops where the log runs on past it:
 * what is held there goes out redacted as text cut short (`flushCut`). A
 * `tail` read starts partway into the log, where an occurrence that began
 * before it may still run, so redaction starts past its reach
 * (`alignedStart`).
 */
function readQuoted(fd: number, from: number, to: number, ledgers: readonly SecretLedger[], quote: OutputQuote, part: 'whole' | 'head' | 'tail'): void {
  const decoder = new StringDecoder('utf8');
  const lines = new StrippedLines();
  // Each ledger's redactor takes what the one before it released.
  const redactors = ledgers.map((ledger) => new StreamRedactor(ledger));
  const redact = (text: string): string => redactors.reduce((piece, redactor) => redactor.push(piece), text);
  const flush = (): string => redactors.reduce((piece, redactor) => redactor.push(piece) + redactor.flush(), '');
  const flushCut = (text: string): string => redactors.reduce((piece, redactor) => redactor.push(piece) + redactor.flushCut(), text);
  // The tail's text until it is aligned; undefined once redaction has started.
  let unaligned: string | undefined = part === 'tail' ? '' : undefined;
  const take = (text: string, ended = false): void => {
    if (unaligned === undefined) {
      quote.push(redact(text));
      return;
    }
    unaligned += text;
    const start = alignedStart(ledgers, unaligned, ended);
    if (start === undefined) return;
    // Starting on a line of its own, the text has already ended the line the gap fell in.
    if (unaligned[start - 1] === '\n') quote.push('\n');
    const aligned = unaligned.slice(start);
    unaligned = undefined;
    quote.push(redact(aligned));
  };
  const buffer = Buffer.alloc(Math.max(Math.min(READ_CHUNK_BYTES, to - from), 0));
  for (let at = from; at < to; ) {
    const read = fs.readSync(fd, buffer, 0, Math.min(buffer.length, to - at), at);
    if (read === 0) break;
    at += read;
    take(lines.push(decoder.write(buffer.subarray(0, read))));
  }
  // The head stops partway into a line: what the redactors hold goes out as text cut short there, the line the stop fell in
  // with it, which the quote drops (`OutputQuote.skip`). Held back for good, the lines before it would never be quoted.
  if (part === 'head') {
    quote.push(flushCut(lines.cut()));
    return;
  }
  take(lines.end(decoder.end()), true);
  if (unaligned === undefined) quote.push(flush());
}

/**
 * Where text read from partway into the log can start to be redacted: the
 * earliest cut every ledger can start at (`alignedFor`), found by moving it
 * on until none moves it further. Undefined until there is enough text to
 * tell.
 */
function alignedStart(ledgers: readonly SecretLedger[], text: string, ended: boolean): number | undefined {
  let cut = 0;
  for (;;) {
    let next: number | undefined = cut;
    for (const ledger of ledgers) {
      next = alignedFor(ledger, text, next, ended);
      if (next === undefined) return undefined;
    }
    if (next === cut) return cut;
    cut = next;
  }
}

/**
 * The earliest cut at or past `from` where `ledger` can start redacting text
 * read from partway into the log. The line the read began inside is never
 * quoted, so with no value that spans lines the cut is a line start past it.
 * Otherwise an occurrence that started before the read runs on at most
 * `maxFormLength` characters, past any deeper indentation of a continued
 * string (`reachFrom`), plus whatever the read cut into that stripping no
 * longer recognizes (part of a terminal sequence, through its terminator
 * however long, or half a character): the cut is the earliest past that
 * which no occurrence runs across (`holdFrom` of a prefix holds whatever
 * follows it), wherever lines break. Once the read has `ended`, nothing
 * follows the text, so it is looked past as `ENDED`.
 */
function alignedFor(ledger: SecretLedger, text: string, from: number, ended: boolean): number | undefined {
  const firstLine = text.indexOf('\n');
  if (firstLine === -1) return ended ? text.length : undefined;
  if (!ledger.spansLines) {
    if (from <= firstLine + 1 || text[from - 1] === '\n') return Math.max(from, firstLine + 1);
    const lineEnd = text.indexOf('\n', from);
    if (lineEnd !== -1) return lineEnd + 1;
    return ended ? text.length : undefined;
  }
  // A sequence the read began inside lost its introducer, so its rest stayed as text, up to its terminator (BEL, ST, or ESC \\):
  // a payload holds no line break.
  const lineZero = text.slice(0, firstLine);
  const cutSequence = Math.max(
    CUT_SEQUENCE_SLACK,
    lineZero.indexOf('\u0007') + 1,
    lineZero.indexOf('\u009c') + 1,
    lineZero.indexOf('\u001b\\') + 2,
  );
  const reach = ledger.maxFormLength;
  const least = Math.max(from, ledger.reachFrom(text, reach + cutSequence));
  if (ended && least >= text.length) return text.length;
  const seen = ended ? text + ENDED.repeat(reach) : text;
  for (let span = Math.max(reach - 1, 1); ; span *= 2) {
    const end = least + span;
    const cut = ledger.holdFrom(seen.slice(0, end));
    if (cut >= least) return Math.min(cut, text.length);
    if (end >= seen.length) return undefined;
  }
}

/** Text arriving in pieces, as whole lines with terminal controls stripped, each ended by `\n`; an unfinished line waits for its end. */
class StrippedLines {
  private partial = '';

  push(text: string): string {
    const joined = this.partial + text;
    // A `\r` that ends the piece may be the first half of a `\r\n`, which is one break.
    const whole = joined.endsWith('\r') ? joined.length - 1 : joined.length;
    const lines = joined.slice(0, whole).split(LINE_BREAK);
    this.partial = (lines.pop() ?? '') + joined.slice(whole);
    return lines.map((line) => `${stripVTControlCharacters(line)}\n`).join('');
  }

  /** The unfinished line as it stands, where the read stops partway into the log: no more of it will be read. */
  cut(): string {
    const rest = stripVTControlCharacters(this.partial);
    this.partial = '';
    return rest;
  }

  /** What is left once nothing more follows, the unfinished line included. */
  end(text: string): string {
    const rest = (this.partial + text).split(LINE_BREAK).map((line) => stripVTControlCharacters(line)).join('\n');
    this.partial = '';
    return rest;
  }
}

/**
 * The lines a startup failure quotes, taken from redacted text that arrives
 * in pieces: every non-empty line, trailing whitespace gone. A log of up to
 * `2 * OUTPUT_WINDOW_LINES` lines inside two byte windows is quoted whole,
 * and a longer one as its first and last `OUTPUT_WINDOW_LINES`. Past two
 * windows the quote is the complete lines that fit the first window and the
 * last, with `OUTPUT_OMITTED` between them even when one huge line leaves
 * nothing to quote at an end: a service that fails early and then keeps
 * logging, a watcher for instance, would otherwise bury the error that
 * matters under its own tail. Bytes are counted on the quoted lines, with
 * the line break that ended each, and a line longer than both windows is
 * never kept, so what is held stays bounded however long the log runs.
 */
class OutputQuote {
  private line = '';
  private lineTooLong = false;
  /** Every line so far, while they fit both windows. */
  private all: string[] | undefined = [];
  private allBytes = 0;
  private readonly head: string[] = [];
  private headBytes = 0;
  private headOpen = true;
  private tail: string[] = [];
  private tailBytes = 0;

  /** Takes the next piece of redacted text. */
  push(text: string): void {
    text.split(LINE_BREAK).forEach((part, index) => {
      if (index > 0) this.endLine();
      if (this.lineTooLong) return;
      this.line += part;
      if (this.line.length > OUTPUT_WINDOW_BYTES * 2) {
        this.line = '';
        this.lineTooLong = true;
      }
    });
  }

  /** The gap between the two ends of a log read only at its ends: the line it falls in is cut on both sides, and never quoted. */
  skip(): void {
    this.line = '';
    this.lineTooLong = true;
  }

  /** The quote, the unfinished last line included; nothing more will follow. */
  finish(): string[] {
    this.endLine(false);
    if (this.all === undefined) return [...this.head, OUTPUT_OMITTED, ...this.tail];
    return this.all.length <= OUTPUT_WINDOW_LINES * 2
      ? this.all
      : [...this.all.slice(0, OUTPUT_WINDOW_LINES), OUTPUT_OMITTED, ...this.all.slice(-OUTPUT_WINDOW_LINES)];
  }

  /** Ends the line being read; `broken` says whether a line break ended it, which it is charged for. */
  private endLine(broken = true): void {
    const line = this.lineTooLong ? undefined : this.line.trimEnd();
    this.line = '';
    this.lineTooLong = false;
    if (line === '') return;
    // A line too long to quote costs more than any window holds.
    const bytes = line === undefined ? Number.POSITIVE_INFINITY : quotedBytes(line) - (broken ? 0 : 1);
    this.allBytes += bytes;
    if (this.all !== undefined) {
      if (line !== undefined && this.allBytes <= OUTPUT_WINDOW_BYTES * 2) this.all.push(line);
      else this.all = undefined;
    }
    if (this.headOpen && line !== undefined && this.head.length < OUTPUT_WINDOW_LINES && this.headBytes + bytes <= OUTPUT_WINDOW_BYTES) {
      this.head.push(line);
      this.headBytes += bytes;
      return;
    }
    this.headOpen = false;
    if (line === undefined) {
      this.tail = [];
      this.tailBytes = 0;
      return;
    }
    this.tail.push(line);
    this.tailBytes += bytes;
    while (this.tail.length > OUTPUT_WINDOW_LINES || this.tailBytes > OUTPUT_WINDOW_BYTES) {
      this.tailBytes -= quotedBytes(this.tail.shift() ?? '');
    }
  }
}

/** What one quoted line takes of a window: its bytes and its line break. */
function quotedBytes(line: string): number {
  return Buffer.byteLength(line) + 1;
}

/** What one started process, or everything a run or a session started, is released by. */
export interface AppProcesses {
  /**
   * Stops what was started, in reverse. Every failure is reported through
   * `onFailure` and never skips the rest, so one failing stop cannot leave
   * the others running.
   */
  stop(onFailure: (cause: unknown) => void): Promise<void>;
}
