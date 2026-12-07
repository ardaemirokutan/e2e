/**
 * Snapshot format constants, gzip/base64 helpers with byte caps, and SQLite
 * header validation shared by local iOS and Android session state backends.
 */

import { promisify } from 'node:util';
import { gunzip as gunzipCb, gzip as gzipCb } from 'node:zlib';
import { EngineError } from '@e2e-dev/core/engine';
import { invalidState } from '../support.ts';

const gzipAsync = promisify(gzipCb);
const gunzipAsync = promisify(gunzipCb);

/** EngineState format identifier for `@e2e-dev/mobile` snapshots. */
export const MOBILE_STATE_FORMAT = 'mobile-app-state';
/** Current EngineState format version for `@e2e-dev/mobile` snapshots. */
export const MOBILE_STATE_VERSION = 1;

/** Maximum uncompressed session state size (kept well below the engine protocol's 256 MiB frame limit). */
export const MAX_STATE_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
/** Maximum compressed session state size stored in one EngineState document. */
export const MAX_STATE_COMPRESSED_BYTES = 64 * 1024 * 1024;

/** 16-byte header at offset 0 of every SQLite 3 database file. */
export const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'ascii');
/** Prefix for transient staging files created by `backupSqlite` alongside a database. */
export const SQLITE_BACKUP_PREFIX = '.e2e-sqlite-backup-';

const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_PLIST_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.plist$/;

/** True when `value` is a safe reverse-DNS bundle id or Android package name. */
export function isValidAppId(value: string): boolean {
  return SAFE_IDENTIFIER.test(value) && value.includes('.') && !value.includes('..');
}

/** True when `value` is a safe iOS App Group identifier without path traversal segments. */
export function isValidGroupId(value: string): boolean {
  return SAFE_IDENTIFIER.test(value) && !value.includes('..');
}

/** True when `value` is a safe ASCII `.plist` filename within component limits. */
export function isValidPlistName(value: string): boolean {
  return SAFE_PLIST_NAME.test(value) && !value.includes('..') && value.length <= 255;
}

/** Compresses `data` with gzip off the event loop and encodes it as base64, enforcing byte limits. */
export async function gzipToBase64(
  data: Buffer,
  label: string,
  maxUncompressedBytes = MAX_STATE_UNCOMPRESSED_BYTES,
  maxCompressedBytes = MAX_STATE_COMPRESSED_BYTES,
): Promise<string> {
  if (data.length > maxUncompressedBytes) {
    throw new EngineError('ENGINE_FAILURE', `${label} exceeds the session state limit`, { retryable: false });
  }
  const compressed = await gzipAsync(data);
  if (compressed.length > maxCompressedBytes) {
    throw new EngineError('ENGINE_FAILURE', `${label} exceeds the compressed session state limit`, {
      retryable: false,
    });
  }
  return compressed.toString('base64');
}

/** Decodes a base64 gzipped payload off the event loop using Node's built-in `maxOutputLength` zip-bomb bound. */
export async function gunzipFromBase64(
  encoded: string,
  label: string,
  maxUncompressedBytes = MAX_STATE_UNCOMPRESSED_BYTES,
  maxCompressedBytes = MAX_STATE_COMPRESSED_BYTES,
): Promise<Buffer> {
  if (maxUncompressedBytes < 0) {
    throw invalidState(`${label} exceeds the session state limit`);
  }
  if (encoded.length > Math.ceil(maxCompressedBytes / 3) * 4) {
    throw invalidState(`${label} exceeds the compressed session state limit`);
  }
  const compressed = Buffer.from(encoded, 'base64');
  if (compressed.length > maxCompressedBytes) {
    throw invalidState(`${label} exceeds the compressed session state limit`);
  }
  try {
    const output = await gunzipAsync(compressed, { maxOutputLength: Math.max(1, maxUncompressedBytes) });
    if (output.length > maxUncompressedBytes) {
      throw invalidState(`${label} exceeds the session state limit`);
    }
    return output;
  } catch (cause) {
    if (cause instanceof EngineError) throw cause;
    if (typeof cause === 'object' && cause !== null && (cause as { code?: unknown }).code === 'ERR_BUFFER_TOO_LARGE') {
      throw invalidState(`${label} exceeds the session state limit`);
    }
    throw invalidState(`${label} could not be decompressed`);
  }
}

/** Validates that `data` has a structurally valid SQLite 3 database header and page-aligned length. */
export function isValidSqliteDatabase(data: Buffer): boolean {
  if (data.length < 100 || !data.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) {
    return false;
  }
  const rawPageSize = data.readUInt16BE(16);
  const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
  if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) return false;
  const writeVersion = data[18]!;
  const readVersion = data[19]!;
  if ((writeVersion !== 1 && writeVersion !== 2) || (readVersion !== 1 && readVersion !== 2)) {
    return false;
  }
  return data.length >= pageSize && data.length % pageSize === 0;
}

/** True when `cause` is a Node filesystem `ENOENT` error. */
export function isEnoent(cause: unknown): boolean {
  return typeof cause === 'object' && cause !== null && (cause as { code?: unknown }).code === 'ENOENT';
}
