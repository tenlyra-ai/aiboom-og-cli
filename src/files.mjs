// Safe output path validation, binary magic-byte inspection, and atomic image writing.
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

export const ALLOWED_IMAGE_EXTENSIONS = Object.freeze(new Set(['.png', '.jpg', '.jpeg', '.webp']));

const EXTENSION_TO_FORMAT = Object.freeze({
  '.png': 'png',
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.webp': 'webp',
});

export class FileSecurityError extends Error {
  constructor(message, code = 'file_error') {
    super(message);
    this.name = 'FileSecurityError';
    this.code = code;
  }
}

/**
 * Inspects actual binary magic bytes (never trusts Content-Type or URL suffix).
 * Supports PNG, JPEG, and WebP. Returns 'png' | 'jpeg' | 'webp' | null.
 */
export function detectImageFormat(input) {
  if (!input || !(input instanceof Uint8Array)) return null;
  const buf = input;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }

  // JPEG: FF D8 FF
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'jpeg';
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'webp';
  }

  return null;
}

export function assertValidImageBytes(buffer) {
  if (!(buffer instanceof Uint8Array) || buffer.length === 0) {
    throw new FileSecurityError('Downloaded image payload is empty.', 'invalid_image_bytes');
  }
  const format = detectImageFormat(buffer);
  if (!format) {
    throw new FileSecurityError(
      'Downloaded payload failed magic-byte verification (expected PNG, JPEG, or WebP). Refusing to write file.',
      'invalid_image_bytes',
    );
  }
  return format;
}

function isWithinDir(parentDir, candidatePath) {
  const rel = path.relative(parentDir, candidatePath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function safeLstat(target) {
  try {
    return await lstat(target);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

async function assertNoSymlinkSegments(baseDir, targetPath, allowOutsideCwd) {
  // Check existing target itself first
  const targetStat = await safeLstat(targetPath);
  if (targetStat) {
    if (targetStat.isSymbolicLink()) {
      throw new FileSecurityError(`Refusing to overwrite symlink at '${targetPath}'.`, 'unsafe_output_path');
    }
    if (targetStat.isDirectory() || !targetStat.isFile()) {
      throw new FileSecurityError(`Output path '${targetPath}' exists and is not a regular file.`, 'unsafe_output_path');
    }
  }

  // Walk existing path segments inside baseDir to catch symlinked parent directories
  if (!allowOutsideCwd) {
    const rel = path.relative(baseDir, targetPath);
    const segments = rel.split(path.sep).filter(Boolean);
    let cursor = baseDir;
    for (let i = 0; i < segments.length - 1; i += 1) {
      cursor = path.join(cursor, segments[i]);
      const st = await safeLstat(cursor);
      if (!st) break;
      if (st.isSymbolicLink()) {
        throw new FileSecurityError(
          `Refusing to traverse symlinked directory '${cursor}'.`,
          'unsafe_output_path',
        );
      }
      if (!st.isDirectory()) {
        throw new FileSecurityError(
          `Parent path component '${cursor}' is not a directory.`,
          'unsafe_output_path',
        );
      }
    }

    // Find deepest existing ancestor and confirm its realpath stays inside realpath(baseDir)
    const realBase = await realpath(baseDir);
    let ancestor = path.dirname(targetPath);
    while (ancestor && ancestor !== path.dirname(ancestor)) {
      const st = await safeLstat(ancestor);
      if (st) {
        const realAncestor = await realpath(ancestor);
        if (realAncestor !== realBase && !isWithinDir(realBase, realAncestor)) {
          throw new FileSecurityError(
            `Output directory '${ancestor}' resolves outside working directory.`,
            'unsafe_output_path',
          );
        }
        break;
      }
      ancestor = path.dirname(ancestor);
    }
  }
}

/**
 * Validates that an output image path is safe, has an allowed image extension,
 * does not escape cwd (unless allowOutsideCwd is explicitly enabled), and does not target a symlink.
 */
export async function validateOutputPath(
  rawPath,
  { cwd = process.cwd(), allowOutsideCwd = false } = {},
) {
  if (typeof rawPath !== 'string') {
    throw new FileSecurityError('Output path must be a non-empty string.', 'unsafe_output_path');
  }
  const trimmed = rawPath.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new FileSecurityError(
      'Invalid output path: contains empty value, null byte, or control characters.',
      'unsafe_output_path',
    );
  }
  if (trimmed.endsWith('/') || trimmed.endsWith('\\')) {
    throw new FileSecurityError('Output path must be a file path, not a directory.', 'unsafe_output_path');
  }

  const baseDir = path.resolve(cwd);
  const resolved = path.resolve(baseDir, trimmed);

  if (!allowOutsideCwd && !isWithinDir(baseDir, resolved)) {
    throw new FileSecurityError(
      `Refusing to write outside current directory ('${rawPath}'). Pass --allow-outside-cwd to override.`,
      'unsafe_output_path',
    );
  }

  const ext = path.extname(resolved).toLowerCase();
  if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
    throw new FileSecurityError(
      `Output path must end with an image extension (${[...ALLOWED_IMAGE_EXTENSIONS].join(', ')}), got '${ext || '(none)'}'.`,
      'unsafe_output_path',
    );
  }

  await assertNoSymlinkSegments(baseDir, resolved, allowOutsideCwd);
  return resolved;
}

/**
 * Validates image magic bytes, validates output path safety, and atomically writes
 * via O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW temp file + fsync + POSIX rename.
 */
export async function writeImageAtomically(
  rawPath,
  buffer,
  { cwd = process.cwd(), allowOutsideCwd = false, strictExtension = false } = {},
) {
  const format = assertValidImageBytes(buffer);
  const targetPath = await validateOutputPath(rawPath, { cwd, allowOutsideCwd });
  const ext = path.extname(targetPath).toLowerCase();
  const expectedFormat = EXTENSION_TO_FORMAT[ext] ?? null;
  const extensionMismatch = Boolean(expectedFormat && expectedFormat !== format);
  if (strictExtension && extensionMismatch) {
    throw new FileSecurityError(
      `Image bytes are '${format}', which does not match output extension '${ext}'.`,
      'extension_mismatch',
    );
  }

  const baseDir = path.resolve(cwd);
  const dir = path.dirname(targetPath);

  await mkdir(dir, { recursive: true });
  await assertNoSymlinkSegments(baseDir, targetPath, allowOutsideCwd);

  if (!allowOutsideCwd) {
    const [realBase, realDir] = await Promise.all([realpath(baseDir), realpath(dir)]);
    if (realDir !== realBase && !isWithinDir(realBase, realDir)) {
      throw new FileSecurityError(
        `Output directory '${dir}' resolved outside working directory after creation.`,
        'unsafe_output_path',
      );
    }
  }

  const tmpName = `.aiboom-og-${randomBytes(8).toString('hex')}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const openFlags =
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_WRONLY |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);

  let fh = null;
  try {
    fh = await open(tmpPath, openFlags, 0o644);
    await fh.writeFile(buffer);
    await fh.sync();
    await fh.close();
    fh = null;

    // Re-check destination and parent segments immediately before atomic rename
    await assertNoSymlinkSegments(baseDir, targetPath, allowOutsideCwd);

    await rename(tmpPath, targetPath);
    return {
      outPath: targetPath,
      bytes: buffer.length,
      format,
      extensionMismatch,
    };
  } catch (err) {
    if (fh) {
      try {
        await fh.close();
      } catch {
        // ignore close cleanup error
      }
    }
    try {
      await unlink(tmpPath);
    } catch {
      // ignore temp file cleanup error
    }
    throw err;
  }
}
