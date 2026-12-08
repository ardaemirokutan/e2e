/**
 * Paths resolved through the filesystem, for the checks that decide whether
 * a write stays inside the project.
 */

import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/** How many dangling symlinks one resolution follows, the limit Linux puts on one path lookup. */
const MAX_LINK_HOPS = 40;

/**
 * `target` with the symlinks of its deepest existing ancestor resolved and the
 * missing tail appended as written. A log file usually does not exist yet,
 * but the directory a symlink points at does, so this is what the runner
 * would actually open. A symlink whose target does not exist yet is followed
 * too, since a write through it lands where it points.
 */
export function realpathOfExisting(target: string): string {
  return resolveThroughLinks(target, 0, { realpath: realpathSync, strict: false });
}

/**
 * `target` as the filesystem spells it, the way git and `process.cwd()`
 * report a directory: symlinks resolved and, on a case-insensitive
 * filesystem (default macOS, Windows), each name in its on-disk case,
 * which `realpathOfExisting` keeps as typed. A path that does not exist
 * resolves its deepest existing ancestor the same way and appends the
 * missing tail as written.
 */
export function onDiskPath(target: string): string {
  return resolveThroughLinks(target, 0, { realpath: nativeRealpath, strict: false });
}

/** `realpathSync.native`, or `realpathSync` on a volume where the OS call fails for a path that exists. */
function nativeRealpath(existing: string): string {
  try {
    return realpathSync.native(existing);
  } catch {
    return realpathSync(existing);
  }
}

/**
 * `nativeRealpath` of a path the OS can open, throwing where it cannot. macOS
 * resolves a link to `file/` to `file`, though opening it fails with ENOTDIR.
 */
function openableRealpath(existing: string): string {
  statSync(existing);
  return nativeRealpath(existing);
}

/**
 * How a resolution follows a dangling symlink. `realpath` spells what
 * exists. Where the OS would refuse the link (a target ending in a
 * separator, a `..` after something that is no directory), a `strict`
 * resolution stops and leaves the link in its result, for a caller that
 * acts through the path; otherwise it follows the link's text anyway, the
 * conservative reading for a caller that only asks where a path could lead.
 */
interface LinkResolver {
  readonly realpath: (value: string) => string;
  readonly strict: boolean;
}

/** `realpathOfExisting` or `onDiskPath`, having followed `hops` dangling symlinks so far. */
function resolveThroughLinks(target: string, hops: number, resolver: LinkResolver): string {
  const tail: string[] = [];
  let current = target;
  for (;;) {
    try {
      return path.join(resolver.realpath(current), ...tail);
    } catch {
      const pointsAt = hops < MAX_LINK_HOPS ? danglingLinkTarget(current, resolver) : undefined;
      if (pointsAt !== undefined) return resolveThroughLinks(path.join(pointsAt, ...tail), hops + 1, resolver);
      const parent = path.dirname(current);
      if (parent === current) return target;
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Where `entry` points when it is a symlink, followed from its real parent
 * directory the way the OS follows it; undefined for anything else, and for
 * a link a `strict` resolver finds the OS would refuse.
 */
function danglingLinkTarget(entry: string, { realpath, strict }: LinkResolver): string | undefined {
  try {
    if (!lstatSync(entry).isSymbolicLink()) return undefined;
    const text = readlinkSync(entry);
    // A trailing separator asks for a directory, which a dangling link's target is not.
    if (strict && (text.endsWith('/') || (path.sep === '\\' && text.endsWith('\\')))) return undefined;
    const root = path.parse(text).root;
    let current = root === '' ? realpath(path.dirname(entry)) : path.resolve(root);
    for (const segment of text.slice(root.length).split(path.sep === '\\' ? /[\\/]+/ : '/')) {
      if (segment === '' || segment === '.') continue;
      if (segment !== '..') {
        current = path.join(current, segment);
        continue;
      }
      // `..` leaves the directory the path so far really names, after its
      // symlinks, not the one its text names: `latest/..` with `latest`
      // pointing at `exports/final` is `exports`. The OS fails it on anything
      // but a directory; a lenient resolver then steps back by the text.
      let real = current;
      try {
        real = realDirectory(current, realpath);
      } catch (cause) {
        if (strict) throw cause;
      }
      current = path.dirname(real);
    }
    return current;
  } catch {
    return undefined;
  }
}

/** `target` resolved by `realpath`, when it is a directory; throws otherwise, as the OS fails `file/..`. */
function realDirectory(target: string, realpath: (value: string) => string): string {
  const real = realpath(target);
  if (!statSync(real).isDirectory()) throw new Error(`${real} is not a directory`);
  return real;
}

/**
 * `target` relative to the project root once both are resolved through the
 * filesystem, or undefined when it is not strictly below the root: an
 * in-project symlink pointing outside is refused, a symlinked project root
 * still counts as the root, and a name that merely starts with `..`
 * (`..logs/out.log`) is an ordinary entry.
 */
export function relativeToProjectRoot(projectRoot: string, target: string): string | undefined {
  return strictlyRelative(path.relative(realpathOfExisting(projectRoot), realpathOfExisting(target)));
}

/**
 * `relative` joined onto `directory` when it names a path strictly below it,
 * judged as `relativeToProjectRoot` judges (symlinks of existing ancestors
 * resolved); undefined for a path with a root or drive, one with a `..` that
 * climbs above `directory` even if it comes back down, one that leads out, or
 * one with a NUL byte, which no file can be named.
 * For a path someone else reported, such as an engine's artifact path.
 */
export function joinInside(directory: string, relative: string): string | undefined {
  if (relative.includes('\0') || path.parse(relative).root !== '' || strictlyRelative(path.normalize(relative)) === undefined) return undefined;
  const joined = path.join(directory, relative);
  return relativeToProjectRoot(directory, path.resolve(joined)) === undefined ? undefined : joined;
}

/**
 * Where `target`, a path a model named, lands below the project root, both
 * read as the filesystem spells them (`onDiskPath`), so the names judged are
 * the names on disk: `outside` when it leaves the root, `hidden` when a
 * segment below the root starts with a dot, `unresolvable` when the
 * filesystem cannot say where it leads (a symlink loop, a chain past
 * MAX_LINK_HOPS, a link the OS would refuse to follow, a directory the
 * process cannot search, a malformed name).
 * The upload and MCP screenshot policies share it.
 */
export function projectEntry(projectRoot: string, target: string): { readonly onDisk: string; readonly relative: string } | 'outside' | 'hidden' | 'unresolvable' {
  const root = onDiskPath(projectRoot);
  const onDisk = resolveThroughLinks(target, 0, { realpath: openableRealpath, strict: true });
  const relative = strictlyRelative(path.relative(root, onDisk));
  if (relative === undefined) return 'outside';
  // A link left in the result means resolution gave up, so where a write
  // through it lands was never checked.
  if (keepsLink(root, relative)) return 'unresolvable';
  return relative.split(path.sep).some((segment) => segment.startsWith('.')) ? 'hidden' : { onDisk, relative };
}

/**
 * Whether an existing entry along `relative`, below `root`, is still a
 * symlink, or cannot be inspected: only a missing entry ends the walk.
 */
function keepsLink(root: string, relative: string): boolean {
  let current = root;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      return code !== 'ENOENT' && code !== 'ENOTDIR';
    }
  }
  return false;
}

/** Lexical containment for paths whose existing parents the caller has resolved. */
export function isStrictlyInside(directory: string, target: string): boolean {
  return strictlyRelative(path.relative(directory, target)) !== undefined;
}

function strictlyRelative(relative: string): string | undefined {
  const inside = relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  return inside ? relative : undefined;
}

/**
 * `target` as a message shows it, with `/` separators: relative to the
 * project root when strictly below it (see `relativeToProjectRoot`), else
 * absolute.
 */
export function displayPath(projectRoot: string, target: string): string {
  return (relativeToProjectRoot(projectRoot, target) ?? target).split(path.sep).join('/');
}

/** Whether `target` is a path strictly below the project root; see `relativeToProjectRoot`. */
export function insideProjectRoot(projectRoot: string, target: string): boolean {
  return relativeToProjectRoot(projectRoot, target) !== undefined;
}
