/**
 * The upload policy: a model-named path reaches the engine only when it is a
 * regular file inside the project root and not hidden. Everything else fails
 * closed, with the code that says whether the path was refused or merely
 * wrong, and every refusal and the final allow is recorded on the step.
 */

import fs, { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { authorizeUploadPaths } from '@e2e-dev/core/lib/agent/upload-paths';
import { projectEntry, realpathOfExisting } from '@e2e-dev/core/lib/internal/paths';

let root: string;
let outside: string;
let symlinks = false;

beforeAll(() => {
  const base = mkdtempSync(path.join(tmpdir(), 'e2e-upload-'));
  root = path.join(base, 'project');
  outside = path.join(base, 'outside.txt');
  mkdirSync(path.join(root, 'fixtures', '.hidden'), { recursive: true });
  writeFileSync(path.join(root, 'fixtures', 'a.txt'), 'a');
  writeFileSync(path.join(root, 'fixtures', '.hidden', 'b.txt'), 'b');
  writeFileSync(path.join(root, '.env'), 'SECRET=1');
  writeFileSync(outside, 'outside');
  try {
    symlinkSync(outside, path.join(root, 'fixtures', 'link.txt'));
    symlinkSync(path.join(root, 'fixtures', 'a.txt'), path.join(root, 'fixtures', 'alias.txt'));
    symlinkSync(path.join(root, '.env'), path.join(root, 'fixtures', 'env-link.txt'));
    symlinkSync(path.join(base, 'missing-outside.txt'), path.join(root, 'fixtures', 'dangling-outside.txt'));
    symlinkSync(path.join(root, '.env-missing'), path.join(root, 'fixtures', 'dangling-hidden.txt'));
    symlinkSync(path.join(root, 'fixtures', 'missing-inside.txt'), path.join(root, 'fixtures', 'dangling-inside.txt'));
    symlinks = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM' || process.platform !== 'win32') throw error;
  }
});

afterAll(() => {
  rmSync(path.dirname(root), { recursive: true, force: true });
});

/** Runs the policy against a recording host; returns the code it threw and what it recorded. */
function authorize(paths: unknown): { code: string | undefined; recorded: string[]; resolved?: readonly string[] } {
  const recorded: string[] = [];
  const host = { recordPolicy: (name: string, decision: string, code?: string) => void recorded.push([name, decision, code].filter(Boolean).join(' ')) };
  try {
    return { code: undefined, recorded, resolved: authorizeUploadPaths(host, paths, root).resolved };
  } catch (error) {
    return { code: (error as { code?: string }).code, recorded };
  }
}

/**
 * Runs `check` while `realpathSync.native` and `statSync` answer as NTFS
 * does for 8.3 short names: `ENV~1` is `.env` and `fixtures/HIDDEN~1` is
 * `fixtures/.hidden`, so the test runs on every OS.
 */
function withShortNames(check: () => void): void {
  const realNative = realpathSync.native.bind(realpathSync);
  const canonicalRoot = realNative(root);
  const aliases = new Map([
    [path.join(root, 'ENV~1'), path.join(canonicalRoot, '.env')],
    [path.join(root, 'fixtures', 'HIDDEN~1'), path.join(canonicalRoot, 'fixtures', '.hidden')],
    [path.join(root, 'fixtures', 'HIDDEN~1', 'b.txt'), path.join(canonicalRoot, 'fixtures', '.hidden', 'b.txt')],
  ]);
  const realStat = fs.statSync;
  const spies = [
    vi.spyOn(realpathSync, 'native').mockImplementation((target) => aliases.get(String(target)) ?? realNative(String(target))),
    vi.spyOn(fs, 'statSync').mockImplementation((target) => realStat(aliases.get(String(target)) ?? target)),
  ];
  // The modules under test import `statSync` by name; this updates that binding.
  syncBuiltinESMExports();
  try {
    check();
  } finally {
    for (const spy of spies) spy.mockRestore();
    syncBuiltinESMExports();
  }
}

describe('authorizeUploadPaths', () => {
  it('resolves project-relative paths to regular files inside the root, keeps them as given, and records the allow', () => {
    const recorded: string[] = [];
    const host = { recordPolicy: (name: string, decision: string) => void recorded.push(`${name} ${decision}`) };
    const authorized = authorizeUploadPaths(host, ['fixtures/a.txt'], root);
    expect(authorized.given).toEqual(['fixtures/a.txt']);
    expect(authorized.resolved).toEqual([path.join(root, 'fixtures', 'a.txt')]);
    expect(recorded).toEqual(['upload.path allowed']);
  });

  it('uploads an in-project symlink to a file by its own path, so the file keeps the name the step gave', (ctx) => {
    if (!symlinks) ctx.skip();
    const recorded: string[] = [];
    const host = { recordPolicy: (name: string, decision: string) => void recorded.push(`${name} ${decision}`) };
    const authorized = authorizeUploadPaths(host, ['fixtures/alias.txt'], root);
    expect(authorized.given).toEqual(['fixtures/alias.txt']);
    expect(authorized.resolved).toEqual([path.join(root, 'fixtures', 'alias.txt')]);
    expect(recorded).toEqual(['upload.path allowed']);
  });

  it('refuses a path that leaves the project, by dots or by a symlink, and records the refusal', () => {
    const cases = ['../outside.txt', outside, ...(symlinks ? ['fixtures/link.txt', 'fixtures/dangling-outside.txt'] : [])];
    for (const given of cases) {
      expect(authorize([given])).toMatchObject({ code: 'POLICY_DENIED', recorded: ['upload.path denied POLICY_DENIED'] });
    }
  });

  it('refuses hidden files and anything under a hidden directory, through symlinks too', () => {
    const cases = ['.env', 'fixtures/.hidden/b.txt', ...(symlinks ? ['fixtures/env-link.txt', 'fixtures/dangling-hidden.txt'] : [])];
    for (const given of cases) {
      expect(authorize([given])).toMatchObject({ code: 'POLICY_DENIED', recorded: ['upload.path denied POLICY_DENIED'] });
    }
  });

  it('checks dot segments on the names the filesystem gives, not the names as typed', () => {
    withShortNames(() => {
      expect(authorize(['ENV~1'])).toMatchObject({ code: 'POLICY_DENIED', recorded: ['upload.path denied POLICY_DENIED'] });
      expect(authorize(['fixtures/HIDDEN~1/b.txt'])).toMatchObject({ code: 'POLICY_DENIED', recorded: ['upload.path denied POLICY_DENIED'] });
      expect(authorize(['fixtures/HIDDEN~1/missing.txt'])).toMatchObject({ code: 'POLICY_DENIED', recorded: ['upload.path denied POLICY_DENIED'] });
    });
  });

  it('reports a missing file or a directory as a wrong argument, not a policy refusal, recording nothing', () => {
    expect(authorize(['fixtures/missing.txt'])).toEqual({ code: 'INVALID_ARGUMENT', recorded: [] });
    if (symlinks) expect(authorize(['fixtures/dangling-inside.txt'])).toEqual({ code: 'INVALID_ARGUMENT', recorded: [] });
    expect(authorize(['fixtures'])).toEqual({ code: 'INVALID_ARGUMENT', recorded: [] });
  });

  it('reports a name the filesystem cannot resolve as a wrong argument, recording no policy refusal', () => {
    expect(authorize(['fixtures/bad\u0000name.txt'])).toEqual({ code: 'INVALID_ARGUMENT', recorded: [] });
    expect(authorize([`fixtures/${'x'.repeat(300)}.txt`])).toEqual({ code: 'INVALID_ARGUMENT', recorded: [] });
  });

  it('requires a non-empty list of non-empty strings, bounded', () => {
    expect(authorize([]).code).toBe('INVALID_ARGUMENT');
    expect(authorize(['fixtures/a.txt', '']).code).toBe('INVALID_ARGUMENT');
    expect(authorize('fixtures/a.txt').code).toBe('INVALID_ARGUMENT');
    expect(authorize(Array.from({ length: 17 }, () => 'fixtures/a.txt')).code).toBe('INVALID_ARGUMENT');
  });

  it('resolves a sample name to e2e\'s own file, outside the project, kept as given', () => {
    const recorded: string[] = [];
    const host = { recordPolicy: (name: string, decision: string) => void recorded.push(`${name} ${decision}`) };
    const authorized = authorizeUploadPaths(host, ['sample:photo.png', 'sample:document.pdf', 'sample:empty.txt'], root);
    expect(authorized.given).toEqual(['sample:photo.png', 'sample:document.pdf', 'sample:empty.txt']);
    const [png, pdf, empty] = authorized.resolved.map((file) => readFileSync(file));
    expect(png!.subarray(1, 4).toString('latin1')).toBe('PNG');
    expect(pdf!.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    expect(pdf!.toString('latin1')).toMatch(/startxref\n\d+\n%%EOF\n$/);
    expect(empty!.byteLength).toBe(0);
    expect(authorized.resolved.every((file) => !file.startsWith(root))).toBe(true);
    expect(recorded).toEqual(['upload.path allowed']);
  });

  it('names the samples for an unknown sample, never for a missing project file a step may have named', () => {
    const host = { recordPolicy: () => undefined };
    expect(() => authorizeUploadPaths(host, ['sample:video.mp4'], root)).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('sample:photo.png, sample:photo.jpg, sample:document.pdf') }),
    );
    expect(() => authorizeUploadPaths(host, ['fixtures/invoice.pdf'], root)).toThrowError(
      expect.objectContaining({ code: 'INVALID_ARGUMENT', message: 'no file at "fixtures/invoice.pdf" under the project root' }),
    );
  });

  it('checks every path before any is accepted', () => {
    expect(authorize(['fixtures/a.txt', '.env'])).toMatchObject({ code: 'POLICY_DENIED', recorded: ['upload.path denied POLICY_DENIED'] });
  });
});

describe('projectEntry', () => {
  it('judges a path the upload and screenshot policies share by its on-disk names', () => {
    withShortNames(() => {
      expect(projectEntry(root, path.join(root, 'ENV~1'))).toBe('hidden');
      expect(projectEntry(root, path.join(root, 'fixtures', 'HIDDEN~1', 'shot.png'))).toBe('hidden');
      expect(projectEntry(root, path.join(root, '..', 'outside.png'))).toBe('outside');
      expect(projectEntry(root, root)).toBe('outside');
      expect(projectEntry(root, path.join(root, 'fixtures', 'shots', 'new.png'))).toEqual({
        onDisk: path.join(realpathSync.native(root), 'fixtures', 'shots', 'new.png'),
        relative: path.join('fixtures', 'shots', 'new.png'),
      });
    });
  });

  it('cannot resolve a path whose symlinks it could not follow, so nothing is written through them', (ctx) => {
    if (!symlinks) ctx.skip();
    const chain = mkdtempSync(path.join(root, 'chain-'));
    symlinkSync(path.join(path.dirname(root), 'escaped.png'), path.join(chain, 'link41'));
    for (let hop = 40; hop >= 0; hop -= 1) symlinkSync(path.join(chain, `link${String(hop + 1)}`), path.join(chain, `link${String(hop)}`));
    symlinkSync(path.join(chain, 'loop.png'), path.join(chain, 'loop.png'));
    expect(projectEntry(root, path.join(chain, 'link0'))).toBe('unresolvable');
    expect(projectEntry(root, path.join(chain, 'loop.png'))).toBe('unresolvable');
    expect(projectEntry(root, path.join(root, 'bad\u0000name.png'))).toBe('unresolvable');
  });

  it('cannot resolve a path below a directory it cannot search, since what is there cannot be checked', (ctx) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) ctx.skip();
    const locked = mkdtempSync(path.join(root, 'locked-'));
    chmodSync(locked, 0o600);
    try {
      expect(projectEntry(root, path.join(locked, 'shot.png'))).toBe('unresolvable');
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it('follows a dangling link\'s `..` from where the directory symlink before it leads, as the OS does', (ctx) => {
    if (!symlinks) ctx.skip();
    const project = mkdtempSync(path.join(root, 'dots-'));
    mkdirSync(path.join(project, 'exports', 'final'), { recursive: true });
    symlinkSync(path.join(project, 'exports', 'final'), path.join(project, 'latest'));
    symlinkSync(['latest', '..', 'new.png'].join(path.sep), path.join(project, 'new-alias.png'));
    expect(projectEntry(root, path.join(project, 'new-alias.png'))).toMatchObject({ onDisk: path.join(realpathSync.native(project), 'exports', 'new.png') });
    symlinkSync(path.dirname(root), path.join(project, 'up'));
    symlinkSync(['up', 'project', '..', '..', 'escaped.png'].join(path.sep), path.join(project, 'escape-alias.png'));
    expect(projectEntry(root, path.join(project, 'escape-alias.png'))).toBe('outside');
    writeFileSync(path.join(project, 'file.txt'), 'x');
    symlinkSync(['file.txt', '..', 'new.png'].join(path.sep), path.join(project, 'through-file.png'));
    expect(projectEntry(root, path.join(project, 'through-file.png'))).toBe('unresolvable');
    symlinkSync(`file.txt${path.sep}`, path.join(project, 'as-directory.png'));
    expect(projectEntry(root, path.join(project, 'as-directory.png'))).toBe('unresolvable');
    // A check that only asks where a path could lead still follows both links' text.
    expect(realpathOfExisting(path.join(project, 'as-directory.png'))).toBe(path.join(realpathSync(project), 'file.txt'));
    expect(realpathOfExisting(path.join(project, 'through-file.png'))).toBe(path.join(realpathSync(project), 'new.png'));
  });
});
