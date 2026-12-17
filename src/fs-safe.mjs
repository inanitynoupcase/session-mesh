import fs from 'node:fs';
import path from 'node:path';

export function clipText(str, maxChars) {
  const clean = String(str || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

export function assertSafeWithinRoot(targetPath, rootDir) {
  if (!fs.existsSync(rootDir)) {
    throw new Error(`Root directory does not exist: ${rootDir}`);
  }
  const realRoot = fs.realpathSync(rootDir);
  const resolved = path.resolve(targetPath);
  const rel = path.relative(path.resolve(rootDir), resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path escapes configured root directory: ${targetPath}`);
  }

  let cur = path.resolve(rootDir);
  if (fs.lstatSync(cur).isSymbolicLink()) {
    throw new Error(`Refusing symlink root directory: ${cur}`);
  }
  for (const part of rel.split(path.sep)) {
    if (!part) continue;
    cur = path.join(cur, part);
    if (!fs.existsSync(cur)) {
      throw new Error(`Transcript file not found: ${targetPath}`);
    }
    if (fs.lstatSync(cur).isSymbolicLink()) {
      throw new Error(`Refusing symlink/reparse path component: ${cur}`);
    }
  }

  const realTarget = fs.realpathSync(resolved);
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const inside =
    process.platform === 'win32'
      ? realTarget.toLowerCase().startsWith(prefix.toLowerCase())
      : realTarget.startsWith(prefix);
  if (!inside) {
    throw new Error(`Resolved path escapes root directory: ${realTarget}`);
  }
  return realTarget;
}

export function parseJsonlComplete(rawText, { dropUnterminated = true } = {}) {
  const str = String(rawText || '');
  const endsWithNewline = str.endsWith('\n');
  const lines = str.split(/\r?\n/);
  if (dropUnterminated && !endsWithNewline && lines.length > 0) {
    lines.pop();
  }

  const entries = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') {
        entries.push(obj);
      }
    } catch {
      // Skip malformed line safely
    }
  }
  return entries;
}

export function readFileIncrementalSafe(targetPath, rootDir, { offsetBytes = 0 } = {}) {
  const realPath = assertSafeWithinRoot(targetPath, rootDir);
  const st = fs.statSync(realPath);
  const fileSize = Number(st.size || 0);
  const mtime = st.mtime;
  let startOffset = Number(offsetBytes || 0);
  let reset = false;

  if (fileSize === startOffset) {
    return {
      changed: false,
      nextOffset: startOffset,
      fileSize,
      mtime,
      reset: false,
      entries: [],
    };
  }

  if (fileSize < startOffset) {
    reset = true;
    startOffset = 0;
  }

  const bytesToRead = fileSize - startOffset;
  if (bytesToRead <= 0) {
    return {
      changed: false,
      nextOffset: startOffset,
      fileSize,
      mtime,
      reset,
      entries: [],
    };
  }

  const fd = fs.openSync(realPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(bytesToRead);
    let totalRead = 0;
    while (totalRead < bytesToRead) {
      const n = fs.readSync(fd, buf, totalRead, bytesToRead - totalRead, startOffset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }

    const slice = totalRead < bytesToRead ? buf.subarray(0, totalRead) : buf;
    const lastNl = slice.lastIndexOf(0x0a);
    if (lastNl === -1) {
      return {
        changed: false,
        nextOffset: startOffset,
        fileSize,
        mtime,
        reset,
        entries: [],
      };
    }

    const completeText = slice.subarray(0, lastNl + 1).toString('utf8');
    const nextOffset = startOffset + lastNl + 1;
    const entries = parseJsonlComplete(completeText, { dropUnterminated: false });

    return {
      changed: true,
      nextOffset,
      fileSize,
      mtime,
      reset,
      entries,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function readFileSafeFull(targetPath, rootDir) {
  const realPath = assertSafeWithinRoot(targetPath, rootDir);
  const raw = fs.readFileSync(realPath, 'utf8');
  return parseJsonlComplete(raw, { dropUnterminated: true });
}
