import crypto from 'crypto';
import path from 'path';
import fs from 'fs';

export class SandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxError';
  }
}

export interface DirectoryEntry {
  name: string;
  isDirectory: boolean;
  size: number;
  isSymlink: boolean;
}

export interface FilesystemSandboxOptions {
  maxReadBytes?: number;
  /**
   * Forces post-open symlink/containment/inode verification even on POSIX hosts
   * that support O_NOFOLLOW (primarily for deterministic testing of the Windows fallback path).
   */
  forcePostOpenLinkValidation?: boolean;
}

const DEFAULT_MAX_READ_BYTES = 5 * 1024 * 1024; // 5 MiB
const WINDOWS_RESERVED_DEVICE_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/**
 * Returns true if a path segment matches a Windows reserved DOS device name
 * (CON, PRN, AUX, NUL, COM1-COM9, LPT1-LPT9, optionally with extensions or trailing dots/spaces).
 * On Windows, opening these paths bypasses regular file semantics and can block without O_NONBLOCK.
 */
export function isWindowsReservedDeviceName(segment: string): boolean {
  const trimmed = segment.replace(/[.\s]+$/g, '');
  if (!trimmed) return false;
  return WINDOWS_RESERVED_DEVICE_RE.test(trimmed);
}

export class FilesystemSandbox {
  private rootPath: string;
  private realRootPath: string;
  private maxReadBytes: number;
  private forcePostOpenLinkValidation: boolean;

  constructor(rootPath: string, options: FilesystemSandboxOptions = {}) {
    if (!rootPath || typeof rootPath !== 'string' || rootPath.includes('\0')) {
      throw new SandboxError('Invalid workspace root path.');
    }

    this.rootPath = path.resolve(rootPath);
    if (!fs.existsSync(this.rootPath)) {
      throw new SandboxError(`Workspace root does not exist: ${this.rootPath}`);
    }

    const rootLstat = fs.lstatSync(this.rootPath);
    if (!rootLstat.isDirectory()) {
      throw new SandboxError(`Workspace root must be a directory: ${this.rootPath}`);
    }

    this.realRootPath = fs.realpathSync(this.rootPath);
    this.maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
    this.forcePostOpenLinkValidation = options.forcePostOpenLinkValidation ?? false;
  }

  public getRootPath(): string {
    return this.realRootPath;
  }

  /**
   * Path-aware containment check using path.relative().
   * Rejects sibling directories sharing a name prefix (e.g., /ws vs /ws-evil).
   */
  public static isContainedPath(baseDir: string, targetPath: string): boolean {
    const normalizedBase = path.resolve(baseDir);
    const normalizedTarget = path.resolve(targetPath);
    const rel = path.relative(normalizedBase, normalizedTarget);
    return (
      rel === '' ||
      (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
    );
  }

  /**
   * Validates target path against path traversal, sibling-prefix bypasses,
   * symlink escapes, and dangling symlinks across all path segments.
   * Returns a safe path anchored within realRootPath.
   */
  public sanitizePath(userPath: string): string {
    if (typeof userPath !== 'string' || userPath.length === 0) {
      throw new SandboxError('Path must be a non-empty string.');
    }
    if (userPath.includes('\0')) {
      throw new SandboxError('Null byte detected in path.');
    }

    const absolutePath = path.resolve(this.rootPath, userPath);
    if (!FilesystemSandbox.isContainedPath(this.rootPath, absolutePath)) {
      throw new SandboxError(`Path traversal blocked: ${userPath} is outside workspace root.`);
    }

    const rel = path.relative(this.rootPath, absolutePath);
    if (rel === '') {
      const currentRealRoot = fs.realpathSync(this.rootPath);
      if (currentRealRoot !== this.realRootPath) {
        throw new SandboxError('Workspace root changed unexpectedly.');
      }
      return this.realRootPath;
    }

    const segments = rel.split(path.sep).filter(Boolean);
    let currentLogical = this.rootPath;
    let currentReal = this.realRootPath;

    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      if (process.platform === 'win32') {
        if (segment.includes(':')) {
          throw new SandboxError(`NTFS alternate data streams or colon characters are blocked: ${userPath}`);
        }
        if (isWindowsReservedDeviceName(segment)) {
          throw new SandboxError(`Windows reserved device name blocked: ${userPath}`);
        }
      }
      currentLogical = path.join(currentLogical, segment);

      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(currentLogical);
      } catch (err: any) {
        if (err && err.code === 'ENOENT') {
          if (!FilesystemSandbox.isContainedPath(this.realRootPath, currentReal)) {
            throw new SandboxError(`Path containment violation: ${userPath}`);
          }
          const safeCandidate = path.resolve(currentReal, ...segments.slice(i));
          if (!FilesystemSandbox.isContainedPath(this.realRootPath, safeCandidate)) {
            throw new SandboxError(`Path containment violation: ${userPath}`);
          }
          return safeCandidate;
        }
        throw new SandboxError(`Unable to inspect path segment '${segment}': ${err?.message || 'unknown error'}`);
      }

      if (lstat.isSymbolicLink()) {
        let resolvedLink: string;
        try {
          resolvedLink = fs.realpathSync(currentLogical);
        } catch {
          throw new SandboxError(`Symlink escape or dangling symlink blocked: ${userPath}`);
        }
        if (!FilesystemSandbox.isContainedPath(this.realRootPath, resolvedLink)) {
          throw new SandboxError(`Symlink escape blocked: ${userPath} resolves outside workspace.`);
        }
        currentReal = resolvedLink;
      } else {
        const resolved = fs.realpathSync(currentLogical);
        if (!FilesystemSandbox.isContainedPath(this.realRootPath, resolved)) {
          throw new SandboxError(`Path containment violation: ${userPath}`);
        }
        currentReal = resolved;
      }
    }

    return currentReal;
  }

  public listDirectory(dirPath: string = '.'): DirectoryEntry[] {
    const safePath = this.sanitizePath(dirPath);
    const lstat = fs.lstatSync(safePath);
    if (lstat.isSymbolicLink()) {
      throw new SandboxError(`Refusing to list symlink directly: ${dirPath}`);
    }
    if (!lstat.isDirectory()) {
      throw new SandboxError(`Path is not a directory: ${dirPath}`);
    }

    const entries = fs.readdirSync(safePath, { withFileTypes: true });
    return entries.map((entry) => {
      const entryPath = path.join(safePath, entry.name);
      const isSymlink = entry.isSymbolicLink();
      let isDirectory = entry.isDirectory();
      let size = 0;

      if (isSymlink) {
        try {
          const resolved = fs.realpathSync(entryPath);
          if (FilesystemSandbox.isContainedPath(this.realRootPath, resolved)) {
            const targetStat = fs.statSync(resolved);
            isDirectory = targetStat.isDirectory();
            size = targetStat.isFile() ? targetStat.size : 0;
          } else {
            isDirectory = false;
            size = 0;
          }
        } catch {
          isDirectory = false;
          size = 0;
        }
      } else if (entry.isFile()) {
        try {
          size = fs.lstatSync(entryPath).size;
        } catch {
          size = 0;
        }
      }

      return {
        name: entry.name,
        isDirectory,
        size,
        isSymlink,
      };
    });
  }

  public inspectFile(filePath: string): {
    exists: boolean;
    isFile: boolean;
    isDirectory: boolean;
    size: number;
  } {
    const safePath = this.sanitizePath(filePath);
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(safePath);
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        return { exists: false, isFile: false, isDirectory: false, size: 0 };
      }
      throw new SandboxError(`Unable to inspect '${filePath}': ${err?.message || 'unknown error'}`);
    }

    if (lstat.isSymbolicLink()) {
      throw new SandboxError(`Symbolic links cannot be accessed directly: ${filePath}`);
    }

    return {
      exists: true,
      isFile: lstat.isFile(),
      isDirectory: lstat.isDirectory(),
      size: lstat.size,
    };
  }

  /**
   * Reads a regular file safely:
   * - Pre-checks lstatSync to reject FIFOs, sockets, devices, symlinks, and oversized files.
   * - Opens with O_NOFOLLOW (protects final path segment) and O_NONBLOCK (prevents FIFO hang).
   * - Re-verifies fstatSync().isFile() and enforces maxReadBytes cap while reading.
   */
  public readFile(filePath: string): string {
    const safePath = this.sanitizePath(filePath);

    let preStat: fs.Stats;
    try {
      preStat = fs.lstatSync(safePath);
    } catch (err: any) {
      throw new SandboxError(`Failed to inspect file '${filePath}': ${err?.message || 'unknown error'}`);
    }

    if (preStat.isSymbolicLink()) {
      throw new SandboxError(`Refusing to read symbolic link: ${filePath}`);
    }
    if (!preStat.isFile()) {
      throw new SandboxError(`Path is not a regular file (blocked special file/FIFO/dir): ${filePath}`);
    }
    if (preStat.size > this.maxReadBytes) {
      throw new SandboxError(
        `File '${filePath}' (${preStat.size} bytes) exceeds maximum allowed read size (${this.maxReadBytes} bytes).`
      );
    }

    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    const nonBlock = fs.constants.O_NONBLOCK ?? 0;
    let fd: number | null = null;
    try {
      fd = fs.openSync(safePath, fs.constants.O_RDONLY | noFollow | nonBlock);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        throw new SandboxError(`Path is not a regular file: ${filePath}`);
      }
      if (noFollow === 0 || this.forcePostOpenLinkValidation) {
        this.verifyPostOpenTarget(safePath, filePath, stat, preStat, false);
      }
      if (stat.size > this.maxReadBytes) {
        throw new SandboxError(
          `File '${filePath}' (${stat.size} bytes) exceeds maximum allowed read size (${this.maxReadBytes} bytes).`
        );
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      const chunkSize = Math.min(64 * 1024, this.maxReadBytes + 1);
      const buf = Buffer.allocUnsafe(chunkSize);

      while (true) {
        const bytesRead = fs.readSync(fd, buf, 0, chunkSize, null);
        if (bytesRead === 0) break;
        totalBytes += bytesRead;
        if (totalBytes > this.maxReadBytes) {
          throw new SandboxError(
            `File '${filePath}' exceeded maximum allowed read size (${this.maxReadBytes} bytes) during read.`
          );
        }
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      }

      return Buffer.concat(chunks, totalBytes).toString('utf8');
    } catch (err: any) {
      if (err instanceof SandboxError) throw err;
      if (err?.code === 'ELOOP') {
        throw new SandboxError(`Symlink race or escape blocked during read: ${filePath}`);
      }
      throw new SandboxError(`Failed to read file '${filePath}': ${err?.message || 'unknown error'}`);
    } finally {
      if (fd !== null) {
        fs.closeSync(fd);
      }
    }
  }

  /**
   * Writes a regular file safely:
   * - Validates/creates parent directories segment-by-segment.
   * - Rejects symlinks, non-regular files (FIFOs, devices, sockets), and hard links (nlink > 1)
   *   both before opening and on the opened descriptor BEFORE truncating.
   * - Opens with O_NOFOLLOW | O_NONBLOCK without O_TRUNC, truncating only after fstatSync verification.
   */
  public writeFile(filePath: string, content: string): void {
    const safePath = this.sanitizePath(filePath);
    const parentDir = path.dirname(safePath);

    this.ensureSafeDirectory(parentDir);

    const realParent = fs.realpathSync(parentDir);
    if (!FilesystemSandbox.isContainedPath(this.realRootPath, realParent)) {
      throw new SandboxError(`Parent directory escaped workspace: ${filePath}`);
    }

    const finalTarget = path.join(realParent, path.basename(safePath));
    if (!FilesystemSandbox.isContainedPath(this.realRootPath, finalTarget)) {
      throw new SandboxError(`Target path escaped workspace: ${filePath}`);
    }

    // Pre-check existing leaf before opening
    let existed = false;
    let preLstat: fs.Stats | null = null;
    try {
      const targetLstat = fs.lstatSync(finalTarget);
      if (targetLstat.isSymbolicLink()) {
        throw new SandboxError(`Refusing to write through symbolic link: ${filePath}`);
      }
      if (!targetLstat.isFile()) {
        throw new SandboxError(`Refusing to write to non-regular file (FIFO/device/dir): ${filePath}`);
      }
      if (targetLstat.nlink > 1) {
        throw new SandboxError(
          `Refusing to overwrite file with multiple hard links (link count: ${targetLstat.nlink}): ${filePath}`
        );
      }
      existed = true;
      preLstat = targetLstat;
    } catch (err: any) {
      if (err instanceof SandboxError) throw err;
      if (err?.code !== 'ENOENT') {
        throw new SandboxError(`Cannot inspect target file '${filePath}': ${err?.message}`);
      }
    }

    const noFollow = fs.constants.O_NOFOLLOW ?? 0;
    const nonBlock = fs.constants.O_NONBLOCK ?? 0;
    const exclFlag = !existed && typeof fs.constants.O_EXCL === 'number' ? fs.constants.O_EXCL : 0;
    let fd: number | null = null;
    try {
      // Never pass O_TRUNC before verifying fstatSync().isFile() and nlink <= 1.
      // When creating a new file, use O_EXCL so a symlink/junction planted after lstatSync fails atomically even without O_NOFOLLOW.
      fd = fs.openSync(
        finalTarget,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | exclFlag | noFollow | nonBlock,
        0o644
      );
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        throw new SandboxError(`Target is not a regular file: ${filePath}`);
      }
      if (stat.nlink > 1) {
        throw new SandboxError(
          `Refusing to truncate/overwrite file with multiple hard links (link count: ${stat.nlink}): ${filePath}`
        );
      }
      if (noFollow === 0 || this.forcePostOpenLinkValidation) {
        const postParent = fs.realpathSync(parentDir);
        if (!FilesystemSandbox.isContainedPath(this.realRootPath, postParent)) {
          throw new SandboxError(`Parent directory escaped workspace during write: ${filePath}`);
        }
        this.verifyPostOpenTarget(finalTarget, filePath, stat, preLstat, true);
      }

      fs.ftruncateSync(fd, 0);
      const payload = Buffer.from(content, 'utf8');
      let offset = 0;
      while (offset < payload.length) {
        offset += fs.writeSync(fd, payload, offset, payload.length - offset, null);
      }
    } catch (err: any) {
      if (err instanceof SandboxError) throw err;
      if (err?.code === 'ELOOP') {
        throw new SandboxError(`Symlink race or escape blocked during write: ${filePath}`);
      }
      if (err?.code === 'EEXIST') {
        throw new SandboxError(`Concurrent file or link creation blocked during write: ${filePath}`);
      }
      if (err?.code === 'ENXIO') {
        throw new SandboxError(`Refusing to write to FIFO/special file: ${filePath}`);
      }
      throw new SandboxError(`Failed to write file '${filePath}': ${err?.message || 'unknown error'}`);
    } finally {
      if (fd !== null) {
        fs.closeSync(fd);
      }
    }
  }

  /**
   * Safely removes a newly created regular file strictly during rollback.
   * Refuses symlinks, non-regular files, hard-linked files (nlink > 1), escapes,
   * and (when expectedSha256 is provided) any file whose content no longer matches.
   */
  public unlinkCreatedFile(filePath: string, expectedSha256?: string): boolean {
    const safePath = this.sanitizePath(filePath);
    let preLstat: fs.Stats;
    try {
      preLstat = fs.lstatSync(safePath);
    } catch (err: any) {
      if (err?.code === 'ENOENT') return false;
      throw new SandboxError(`Unable to inspect file for rollback removal '${filePath}': ${err?.message || 'unknown'}`);
    }

    if (preLstat.isSymbolicLink()) {
      throw new SandboxError(`Refusing to unlink symbolic link during rollback: ${filePath}`);
    }
    if (!preLstat.isFile()) {
      throw new SandboxError(`Refusing to unlink non-regular file during rollback: ${filePath}`);
    }
    if (preLstat.nlink > 1) {
      throw new SandboxError(`Refusing to unlink file with multiple hard links during rollback: ${filePath}`);
    }

    if (expectedSha256) {
      const currentContent = this.readFile(filePath);
      const currentHash = crypto.createHash('sha256').update(currentContent, 'utf8').digest('hex');
      if (currentHash !== expectedSha256) {
        throw new SandboxError(
          `Refusing rollback unlink for '${filePath}': file hash changed after creation (expected ${expectedSha256.slice(0, 12)}, got ${currentHash.slice(0, 12)}).`
        );
      }
    }

    const postReal = fs.realpathSync(safePath);
    if (!FilesystemSandbox.isContainedPath(this.realRootPath, postReal)) {
      throw new SandboxError(`Rollback unlink target escaped workspace: ${filePath}`);
    }
    const postLstat = fs.lstatSync(postReal);
    if (postLstat.isSymbolicLink() || !postLstat.isFile() || postLstat.nlink > 1) {
      throw new SandboxError(`Rollback target failed final regular-file safety check: ${filePath}`);
    }
    fs.unlinkSync(postReal);
    return true;
  }

  /**
   * Post-open defense for platforms without O_NOFOLLOW (e.g., Windows):
   * Verifies before reading or truncating that the path is still a non-symlink regular file
   * contained within realRootPath and matches the expected inode/device identity.
   */
  private verifyPostOpenTarget(
    resolvedTargetPath: string,
    userPath: string,
    fdStat: fs.Stats,
    preStat: fs.Stats | null,
    rejectMultipleHardLinks: boolean
  ): void {
    let postLstat: fs.Stats;
    try {
      postLstat = fs.lstatSync(resolvedTargetPath);
    } catch (err: any) {
      throw new SandboxError(`Target disappeared or became inaccessible during open: ${userPath} (${err?.message || 'unknown'})`);
    }

    if (postLstat.isSymbolicLink()) {
      throw new SandboxError(`Symlink race or escape blocked after open: ${userPath}`);
    }
    if (!postLstat.isFile()) {
      throw new SandboxError(`Target ceased to be a regular file during open: ${userPath}`);
    }
    if (rejectMultipleHardLinks && postLstat.nlink > 1) {
      throw new SandboxError(
        `Refusing to overwrite file with multiple hard links (link count: ${postLstat.nlink}): ${userPath}`
      );
    }

    let postReal: string;
    try {
      postReal = fs.realpathSync(resolvedTargetPath);
    } catch {
      throw new SandboxError(`Target path could not be resolved safely after open: ${userPath}`);
    }
    if (!FilesystemSandbox.isContainedPath(this.realRootPath, postReal)) {
      throw new SandboxError(`Path containment violation detected after open: ${userPath}`);
    }

    if (fdStat.ino !== 0 && postLstat.ino !== 0 && (fdStat.ino !== postLstat.ino || fdStat.dev !== postLstat.dev)) {
      throw new SandboxError(`File identity mismatch detected after open (possible link race): ${userPath}`);
    }
    if (preStat && preStat.ino !== 0 && fdStat.ino !== 0 && (fdStat.ino !== preStat.ino || fdStat.dev !== preStat.dev)) {
      throw new SandboxError(`File changed before open (possible link race): ${userPath}`);
    }
  }

  private ensureSafeDirectory(targetDir: string): void {
    if (!FilesystemSandbox.isContainedPath(this.realRootPath, targetDir)) {
      throw new SandboxError(`Cannot create directory outside workspace: ${targetDir}`);
    }
    const rel = path.relative(this.realRootPath, targetDir);
    if (!rel) return;

    const segments = rel.split(path.sep).filter(Boolean);
    let current = this.realRootPath;

    for (const seg of segments) {
      current = path.join(current, seg);
      try {
        const lstat = fs.lstatSync(current);
        if (lstat.isSymbolicLink()) {
          const resolved = fs.realpathSync(current);
          if (!FilesystemSandbox.isContainedPath(this.realRootPath, resolved)) {
            throw new SandboxError(`Symlink escape blocked while creating directory: ${seg}`);
          }
        } else if (!lstat.isDirectory()) {
          throw new SandboxError(`Expected directory but found non-directory: ${seg}`);
        }
      } catch (err: any) {
        if (err instanceof SandboxError) throw err;
        if (err?.code === 'ENOENT') {
          fs.mkdirSync(current);
        } else {
          throw err;
        }
      }
    }
  }
}
