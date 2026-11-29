import JSZip from 'jszip';
import { MAX_ZIP_TEXT_CHARS } from '../constants';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage']);

const LOCK_FILES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml']);

const ALLOWED_TEXT_EXTS = new Set([
  'js',
  'jsx',
  'ts',
  'tsx',
  'html',
  'css',
  'json',
  'md',
  'txt',
  'yml',
  'yaml',
]);

const BINARY_EXT_GROUPS: ReadonlyArray<[RegExp, string]> = [
  [/\.(png|jpe?g|gif|webp|svg|ico|bmp|tiff?|avif)$/i, 'image file'],
  [/\.(woff2?|ttf|otf|eot)$/i, 'font file'],
  [/\.(mp4|mov|avi|mkv|webm|flv|wmv)$/i, 'video file'],
  [/\.(mp3|wav|ogg|m4a|flac|aac)$/i, 'audio file'],
  [/\.(zip|tar|gz|tgz|rar|7z|bz2)$/i, 'archive file'],
  [/\.pdf$/i, 'PDF file'],
];

export interface ZipTextFile {
  path: string;
  content: string;
}

export interface SkippedItem {
  path: string;
  reason: string;
}

export interface ExtractedZipPayload {
  zipName: string;
  files: ZipTextFile[];
  envFiles: string[];
  skippedItems: SkippedItem[];
  omittedFiles: string[];
}

function getPriorityRank(filePath: string): number {
  const clean = filePath.replace(/\\/g, '/');
  const lower = clean.toLowerCase();
  const base = lower.split('/').pop() || lower;

  if (lower === 'package.json' || base === 'package.json') return 1;
  if (lower === 'index.html' || base === 'index.html') return 2;
  if (/^vite\.config\.(ts|js|mts|mjs|cts|cjs)$/.test(base)) return 3;
  if (/(^|\/)src\/app\.(tsx|jsx|ts|js)$/.test(lower)) return 4;
  if (/(^|\/)src\/main\.(tsx|jsx|ts|js)$/.test(lower)) return 5;
  return 100;
}

export async function extractZipInBrowser(file: File): Promise<ExtractedZipPayload> {
  const buffer = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(buffer);

  const candidateEntries: Array<{ path: string; entry: JSZip.JSZipObject }> = [];
  const envFiles: string[] = [];
  const skippedItems: SkippedItem[] = [];
  const recordedSkipDirs = new Set<string>();
  const seenPaths = new Set<string>();

  const entries = Object.values(zip.files);

  for (const entry of entries) {
    if (entry.dir) continue;

    const normalizedPath = entry.name.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalizedPath || seenPaths.has(normalizedPath)) continue;
    seenPaths.add(normalizedPath);

    const parts = normalizedPath.split('/');
    const fileName = parts[parts.length - 1] || '';

    // Check skipped folders anywhere in path
    const skipDirIdx = parts.slice(0, -1).findIndex((seg) => SKIP_DIRS.has(seg));
    if (skipDirIdx !== -1) {
      const skippedFolderPath = parts.slice(0, skipDirIdx + 1).join('/') + '/';
      if (!recordedSkipDirs.has(skippedFolderPath)) {
        recordedSkipDirs.add(skippedFolderPath);
        skippedItems.push({ path: skippedFolderPath, reason: 'skipped folder' });
      }
      continue;
    }

    // Never read or send contents of any file starting with .env
    if (fileName.startsWith('.env')) {
      envFiles.push(normalizedPath);
      skippedItems.push({ path: normalizedPath, reason: 'environment file (contents not read)' });
      continue;
    }

    // Skip lock files
    if (LOCK_FILES.has(fileName.toLowerCase())) {
      skippedItems.push({ path: normalizedPath, reason: 'lock file' });
      continue;
    }

    // Skip known binary files
    const binaryMatch = BINARY_EXT_GROUPS.find(([rx]) => rx.test(fileName));
    if (binaryMatch) {
      skippedItems.push({ path: normalizedPath, reason: binaryMatch[1] });
      continue;
    }

    // Only allow specified text extensions
    const dotIdx = fileName.lastIndexOf('.');
    const ext = dotIdx !== -1 ? fileName.slice(dotIdx + 1).toLowerCase() : '';
    if (!ALLOWED_TEXT_EXTS.has(ext)) {
      skippedItems.push({ path: normalizedPath, reason: 'unsupported or binary file type' });
      continue;
    }

    candidateEntries.push({ path: normalizedPath, entry });
  }

  // Read contents of allowed text files in browser
  const loadedFiles: ZipTextFile[] = [];
  for (const item of candidateEntries) {
    try {
      const content = await item.entry.async('string');
      loadedFiles.push({ path: item.path, content });
    } catch {
      skippedItems.push({ path: item.path, reason: 'unreadable text content' });
    }
  }

  // Sort by priority (package.json, index.html, vite.config, src/App, src/main), then by size ascending
  loadedFiles.sort((a, b) => {
    const rankA = getPriorityRank(a.path);
    const rankB = getPriorityRank(b.path);
    if (rankA !== rankB) return rankA - rankB;
    if (a.content.length !== b.content.length) return a.content.length - b.content.length;
    return a.path.localeCompare(b.path);
  });

  const includedFiles: ZipTextFile[] = [];
  const omittedFiles: string[] = [];
  let totalChars = 0;

  for (const f of loadedFiles) {
    const overhead = f.path.length + 20;
    if (totalChars + f.content.length + overhead <= MAX_ZIP_TEXT_CHARS) {
      includedFiles.push(f);
      totalChars += f.content.length + overhead;
    } else {
      omittedFiles.push(f.path);
      skippedItems.push({ path: f.path, reason: 'left out due to 200,000 character limit' });
    }
  }

  return {
    zipName: file.name,
    files: includedFiles,
    envFiles,
    skippedItems,
    omittedFiles,
  };
}
