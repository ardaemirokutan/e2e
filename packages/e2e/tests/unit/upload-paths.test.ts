/**
 * The upload policy: a model-named path reaches the engine only when it is a
 * regular file inside the project root and not hidden. Everything else fails
 * closed, with the code that says whether the path was refused or merely
 * wrong, and every refusal and the final allow is recorded on the step.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { authorizeUploadPaths } from '@e2e-dev/core/lib/agent/upload-paths';
import { onDiskPath } from '@e2e-dev/core/lib/internal/paths';

let root: string;
let outside: string;
let symlinks = false;

beforeAll(() => {
  const base = mkdtempSync(path.join(tmpdir(), 'e2e-upload-'));
  root = path.join(base, 'project');
  outside = path.join(base, 'outside.txt');
  mkdirSync(path.join(root, 'fixtures', '.hidden'), { recursive: true });
  writeFileSync(path.join(root, 'fixtures', 'a.txt'), 'a');
  writeFileSync(path.join(root, 'fixtures', 'long-upload-name.txt'), 'long');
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

/** Queries NTFS 8.3 short basenames on Windows in one PowerShell call; fails if PowerShell itself errors. */
function windowsShortNames(envFile: string, hiddenDir: string, longFile: string): { env: string; hidden: string; long: string } {
  const script = [
    '$fso = New-Object -ComObject Scripting.FileSystemObject',
    '@{ env = $fso.GetFile($env:E2E_SHORT_ENV).ShortName; hidden = $fso.GetFolder($env:E2E_SHORT_HIDDEN).ShortName; long = $fso.GetFile($env:E2E_SHORT_LONG).ShortName } | ConvertTo-Json -Compress',
  ].join('; ');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, E2E_SHORT_ENV: envFile, E2E_SHORT_HIDDEN: hiddenDir, E2E_SHORT_LONG: longFile },
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`powershell failed (${String(result.status)}): ${result.stderr.trim()}`);
  }
  return JSON.parse(result.stdout) as { env: string; hidden: string; long: string };
}

describe('authorizeUploadPaths', () => {
  it('resolves project-relative paths to regular files inside the root, keeps them as given, and records the allow', () => {
    const recorded: string[] = [];
    const host = { recordPolicy: (name: string, decision: string) => void recorded.push(`${name} ${decision}`) };
    const authorized = authorizeUploadPaths(host, ['fixtures/a.txt'], root);
    expect(authorized.given).toEqual(['fixtures/a.txt']);
    expect(authorized.resolved).toEqual([onDiskPath(path.join(root, 'fixtures', 'a.txt'))]);
    expect(recorded).toEqual(['upload.path allowed']);
  });

  it('returns the canonical on-disk target for an in-project symlink while keeping the input spelling as given', (ctx) => {
    if (!symlinks) ctx.skip();
    const recorded: string[] = [];
    const host = { recordPolicy: (name: string, decision: string) => void recorded.push(`${name} ${decision}`) };
    const authorized = authorizeUploadPaths(host, ['fixtures/alias.txt'], root);
    expect(authorized.given).toEqual(['fixtures/alias.txt']);
    expect(authorized.resolved).toEqual([onDiskPath(path.join(root, 'fixtures', 'a.txt'))]);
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

  it('checks dot segments on canonical on-disk spellings and fails closed when native resolution errors', () => {
    const realNative = realpathSync.native.bind(realpathSync);
    const canonicalRoot = realNative(root);
    const envAlias = path.join(root, 'ENV~1');
    const hiddenDirAlias = path.join(root, 'fixtures', 'HIDDEN~1');
    const hiddenFileAlias = path.join(hiddenDirAlias, 'b.txt');
    const blockedFile = path.join(root, 'fixtures', 'a.txt');

    const spy = vi.spyOn(realpathSync, 'native').mockImplementation((target, options) => {
      const value = String(target);
      if (value === envAlias) return path.join(canonicalRoot, '.env');
      if (value === hiddenDirAlias) return path.join(canonicalRoot, 'fixtures', '.hidden');
      if (value === hiddenFileAlias) return path.join(canonicalRoot, 'fixtures', '.hidden', 'b.txt');
      if (value === blockedFile) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return realNative(target, options as never);
    });
    try {
      expect(authorize(['ENV~1'])).toMatchObject({ code: 'POLICY_DENIED', recorded: ['upload.path denied POLICY_DENIED'] });
      expect(authorize(['fixtures/HIDDEN~1/b.txt'])).toMatchObject({ code: 'POLICY_DENIED', recorded: ['upload.path denied POLICY_DENIED'] });
      expect(authorize(['fixtures/HIDDEN~1/missing.txt'])).toMatchObject({ code: 'POLICY_DENIED', recorded: ['upload.path denied POLICY_DENIED'] });
      expect(authorize(['fixtures/a.txt'])).toEqual({ code: 'INVALID_ARGUMENT', recorded: [] });
    } finally {
      spy.mockRestore();
    }
  });

  it.runIf(process.platform === 'win32')('refuses Windows 8.3 short-name aliases of hidden entries and canonicalizes non-hidden ones', (ctx) => {
    const longFile = path.join(root, 'fixtures', 'long-upload-name.txt');
    const short = windowsShortNames(path.join(root, '.env'), path.join(root, 'fixtures', '.hidden'), longFile);
    const hasEnvAlias = short.env !== '' && !short.env.startsWith('.');
    const hasHiddenAlias = short.hidden !== '' && !short.hidden.startsWith('.');
    const hasLongAlias = short.long !== '' && short.long !== 'long-upload-name.txt';
    if (!hasEnvAlias && !hasHiddenAlias && !hasLongAlias) ctx.skip();
    if (hasEnvAlias) {
      expect(authorize([short.env])).toMatchObject({ code: 'POLICY_DENIED', recorded: ['upload.path denied POLICY_DENIED'] });
    }
    if (hasHiddenAlias) {
      expect(authorize([`fixtures/${short.hidden}/b.txt`])).toMatchObject({ code: 'POLICY_DENIED', recorded: ['upload.path denied POLICY_DENIED'] });
      expect(authorize([`fixtures/${short.hidden}/missing.txt`])).toMatchObject({ code: 'POLICY_DENIED', recorded: ['upload.path denied POLICY_DENIED'] });
    }
    if (hasLongAlias) {
      expect(authorize([`fixtures/${short.long}`])).toEqual({
        code: undefined,
        recorded: ['upload.path allowed'],
        resolved: [onDiskPath(longFile)],
      });
    }
  });

  it('reports a missing file or a directory as a wrong argument, not a policy refusal, recording nothing', () => {
    expect(authorize(['fixtures/missing.txt'])).toEqual({ code: 'INVALID_ARGUMENT', recorded: [] });
    if (symlinks) expect(authorize(['fixtures/dangling-inside.txt'])).toEqual({ code: 'INVALID_ARGUMENT', recorded: [] });
    expect(authorize(['fixtures'])).toEqual({ code: 'INVALID_ARGUMENT', recorded: [] });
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
