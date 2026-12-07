import JSZip from 'jszip';
import {
  MAX_ZIP_BATCH_CHARS,
  MAX_ZIP_FILE_CHARS,
  MAX_ZIP_IMAGES,
  ZIP_FILE_HEAD_CHARS,
  ZIP_FILE_TAIL_CHARS,
  ZIP_IMAGE_JPEG_QUALITY,
  ZIP_IMAGE_MAX_SIDE,
} from '../constants';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage']);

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
  'xml',
  'svg',
  'csv',
]);

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
};

const FONT_MIME_BY_EXT: Record<string, string> = {
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
};

const TEXT_TYPE_BY_EXT: Record<string, string> = {
  js: 'JavaScript',
  jsx: 'JSX',
  ts: 'TypeScript',
  tsx: 'TSX',
  html: 'HTML',
  css: 'CSS',
  json: 'JSON',
  md: 'Markdown',
  txt: 'Text',
  yml: 'YAML',
  yaml: 'YAML',
  xml: 'XML',
  svg: 'SVG',
  csv: 'CSV',
};

export interface ZipTextFile {
  path: string;
  content: string;
  sizeBytes: number;
  lines: number;
  chars: number;
  truncatedMiddle?: boolean;
  headChars?: number;
  tailChars?: number;
}

export interface ZipManifestItem {
  path: string;
  type: string;
  category: 'text' | 'image' | 'font' | 'env' | 'binary';
  sizeBytes: number;
  lines?: number;
  chars?: number;
  width?: number;
  height?: number;
  truncatedMiddle?: boolean;
  unreadable?: boolean;
}

export interface ZipEnvReport {
  path: string;
  sizeBytes: number;
  apiKeyStatus: 'key ملی' | 'key نہیں ملی';
}

export interface ZipImagePayload {
  path: string;
  mimeType: string;
  data: string;
  sizeBytes: number;
  width?: number;
  height?: number;
}

export interface ZipImageUsage {
  path: string;
  fileName: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  usedIn: string[];
}

export interface ZipPageAnalysis {
  source: 'code' | 'html';
  pathOrRoute: string;
  wordCount: number;
  thin: boolean;
  similarTo: string[];
}

export interface ZipAdSenseChecks {
  hasAboutPage: boolean;
  hasContactPage: boolean;
  hasPrivacyPage: boolean;
  hasTermsPage: boolean;
  hasSitemap: boolean;
  hasRobotsTxt: boolean;
  hasAdsTxt: boolean;
  htmlPagesChecked: Array<{
    path: string;
    hasTitle: boolean;
    hasDescription: boolean;
    hasH1: boolean;
  }>;
  codeMetaHints: {
    hasTitleTagOrDocTitle: boolean;
    hasMetaDescription: boolean;
    hasHomeH1: boolean;
  };
}

export interface ZipPrecomputedSummary {
  totalFiles: number;
  skippedFoldersPresent: string[];
  sitemapUrls: string[];
  pages: ZipPageAnalysis[];
  imageUsages: ZipImageUsage[];
  adsenseChecks: ZipAdSenseChecks;
  truncatedFiles: Array<{ path: string; totalChars: number; headChars: number; tailChars: number }>;
  unreadableFiles: Array<{ path: string; reason: string }>;
}

export interface ExtractedZipPayload {
  zipName: string;
  batches: ZipTextFile[][];
  totalTextFiles: number;
  totalTextChars: number;
  manifest: ZipManifestItem[];
  envReports: ZipEnvReport[];
  images: ZipImagePayload[];
  precomputed: ZipPrecomputedSummary;
}

function getExt(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot !== -1 ? fileName.slice(dot + 1).toLowerCase() : '';
}

function getPriorityRank(filePath: string): number {
  const lower = filePath.toLowerCase();
  const base = lower.split('/').pop() || lower;

  if (lower === 'package.json' || base === 'package.json') return 1;
  if (lower === 'index.html' || base === 'index.html') return 2;
  if (/^vite\.config\.(ts|js|mts|mjs|cts|cjs)$/.test(base)) return 3;
  if (/(^|\/)src\/app\.(tsx|jsx|ts|js)$/.test(lower)) return 4;
  if (/(^|\/)src\/main\.(tsx|jsx|ts|js)$/.test(lower)) return 5;
  return 100;
}

function detectEnvApiKey(rawText: string): 'key ملی' | 'key نہیں ملی' {
  const lines = rawText.split(/\r\n|\r|\n/);
  const keyNamePattern =
    /(api[_-]?key|secret|token|password|passwd|private[_-]?key|access[_-]?key|auth[_-]?key|gemini|openai|anthropic|groq|stripe|firebase|supabase|client_secret|signing)/i;
  const knownSecretValuePattern =
    /^(AIza[0-9A-Za-z_-]{16,}|sk-[0-9A-Za-z_-]{12,}|gsk_[0-9A-Za-z_-]{12,}|ghp_[0-9A-Za-z]{16,}|xox[baprs]-[0-9A-Za-z-]{12,})/;
  const placeholderSet = new Set([
    '',
    'your_api_key',
    'your-api-key',
    'your_key_here',
    'your-key-here',
    'api_key_here',
    'replace_me',
    'changeme',
    'example',
    'test',
    'xxx',
    'none',
    'null',
    'undefined',
  ]);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;

    const varName = trimmed.slice(0, eqIdx).replace(/^export\s+/i, '').trim();
    const rawVal = trimmed.slice(eqIdx + 1).trim();
    const unquoted = rawVal.replace(/^(['"])(.*)\1$/, '$2').trim();

    if (knownSecretValuePattern.test(unquoted)) {
      return 'key ملی';
    }

    if (
      keyNamePattern.test(varName) &&
      unquoted.length > 0 &&
      !placeholderSet.has(unquoted.toLowerCase()) &&
      !/^<.*>$/.test(unquoted) &&
      !/^\$\{.*\}$/.test(unquoted)
    ) {
      return 'key ملی';
    }
  }
  return 'key نہیں ملی';
}

async function readImageDimensionsAndOptionallyResize(
  bytes: Uint8Array,
  mimeType: string,
  shouldResize: boolean
): Promise<{
  width?: number;
  height?: number;
  resizedData?: string;
  resizedSizeBytes?: number;
}> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      const timer = window.setTimeout(() => {
        el.onload = null;
        el.onerror = null;
        reject(new Error('Image load timeout'));
      }, 6000);
      el.onload = () => {
        window.clearTimeout(timer);
        resolve(el);
      };
      el.onerror = () => {
        window.clearTimeout(timer);
        reject(new Error('Image load failed'));
      };
      el.src = objectUrl;
    });

    const naturalW = img.naturalWidth || img.width || undefined;
    const naturalH = img.naturalHeight || img.height || undefined;

    if (!shouldResize || !naturalW || !naturalH) {
      return { width: naturalW, height: naturalH };
    }

    let targetW = naturalW;
    let targetH = naturalH;
    if (targetW > ZIP_IMAGE_MAX_SIDE || targetH > ZIP_IMAGE_MAX_SIDE) {
      if (targetW >= targetH) {
        targetH = Math.max(1, Math.round((targetH * ZIP_IMAGE_MAX_SIDE) / targetW));
        targetW = ZIP_IMAGE_MAX_SIDE;
      } else {
        targetW = Math.max(1, Math.round((targetW * ZIP_IMAGE_MAX_SIDE) / targetH));
        targetH = ZIP_IMAGE_MAX_SIDE;
      }
    }

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return { width: naturalW, height: naturalH };
    }

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const dataUrl = canvas.toDataURL('image/jpeg', ZIP_IMAGE_JPEG_QUALITY);
    const comma = dataUrl.indexOf(',');
    const data = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
    const sizeBytes = Math.floor((data.length * 3) / 4);
    return { width: naturalW, height: naturalH, resizedData: data, resizedSizeBytes: sizeBytes };
  } catch {
    return {};
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function extractVisibleWordsForPage(content: string, isHtml: boolean): string[] {
  let cleaned = content;
  if (isHtml) {
    cleaned = cleaned
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' ');
  } else {
    cleaned = cleaned
      .replace(/^import\s+[\s\S]*?;$/gm, ' ')
      .replace(/^export\s+(type|interface)\s+[\s\S]*?$/gm, ' ')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/\/\/.*$/gm, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[{}()[\];=<>+*/\\|:`"']/g, ' ');
  }
  return cleaned
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter((w) => w.length >= 2);
}

function jaccardShingles(wordsA: string[], wordsB: string[]): number {
  if (wordsA.length < 15 || wordsB.length < 15) return 0;
  const makeShingles = (words: string[]) => {
    const set = new Set<string>();
    for (let i = 0; i <= words.length - 3; i++) {
      set.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
    }
    return set;
  };
  const a = makeShingles(wordsA);
  const b = makeShingles(wordsB);
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const s of a) {
    if (b.has(s)) inter++;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

function isPageCodeFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  if (/\.(html)$/i.test(lower)) return true;
  if (
    /(^|\/)(pages|routes|views)\/[^/]+\.(tsx|jsx|ts|js|md)$/i.test(lower) ||
    /(^|\/)(app|src\/app)\/.*\/page\.(tsx|jsx|ts|js)$/i.test(lower) ||
    /(^|\/)src\/pages\/.*\.(tsx|jsx|ts|js)$/i.test(lower) ||
    /(^|\/)pages\/.*\.(tsx|jsx|ts|js|html)$/i.test(lower)
  ) {
    return !/(^|\/)_?(app|document|layout|error|loading|not-found)\.(tsx|jsx|ts|js)$/i.test(lower);
  }
  return false;
}

export async function extractZipInBrowser(file: File): Promise<ExtractedZipPayload> {
  const buffer = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(buffer);

  const skippedFoldersSet = new Set<string>();
  const seenPaths = new Set<string>();

  const manifest: ZipManifestItem[] = [];
  const envReports: ZipEnvReport[] = [];
  const fullTextEntries: Array<{ path: string; rawContent: string; sizeBytes: number; lines: number; chars: number }> = [];
  const rawImageCandidates: Array<{
    path: string;
    fileName: string;
    mimeType: string;
    bytes: Uint8Array;
    sizeBytes: number;
    width?: number;
    height?: number;
    isBrandAsset: boolean;
  }> = [];
  const unreadableFiles: Array<{ path: string; reason: string }> = [];
  const truncatedFiles: Array<{
    path: string;
    totalChars: number;
    headChars: number;
    tailChars: number;
  }> = [];

  const decoder = new TextDecoder('utf-8', { fatal: false });
  const entries = Object.values(zip.files);

  for (const entry of entries) {
    if (entry.dir) continue;

    const normalizedPath = entry.name.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalizedPath || seenPaths.has(normalizedPath)) continue;
    seenPaths.add(normalizedPath);

    const parts = normalizedPath.split('/');
    const fileName = parts[parts.length - 1] || '';

    const skipDirIdx = parts.slice(0, -1).findIndex((seg) => SKIP_DIRS.has(seg));
    if (skipDirIdx !== -1) {
      skippedFoldersSet.add(parts.slice(0, skipDirIdx + 1).join('/') + '/');
      continue;
    }

    let bytes: Uint8Array;
    try {
      bytes = await entry.async('uint8array');
    } catch {
      unreadableFiles.push({ path: normalizedPath, reason: 'فائل کھولی یا پڑھی نہیں جا سکی' });
      manifest.push({
        path: normalizedPath,
        type: 'Unreadable file',
        category: 'binary',
        sizeBytes: 0,
        unreadable: true,
      });
      continue;
    }

    const sizeBytes = bytes.byteLength;
    const ext = getExt(fileName);

    // .env* files (including .env.example): check locally only for key presence, NEVER store or send contents
    if (fileName.startsWith('.env')) {
      const localEnvText = decoder.decode(bytes);
      const apiKeyStatus = detectEnvApiKey(localEnvText);
      envReports.push({ path: normalizedPath, sizeBytes, apiKeyStatus });
      manifest.push({
        path: normalizedPath,
        type: 'Environment file (.env)',
        category: 'env',
        sizeBytes,
      });
      continue;
    }

    // Images (png, jpg, jpeg, webp, gif, svg, ico)
    if (ext in IMAGE_MIME_BY_EXT) {
      const mimeType = IMAGE_MIME_BY_EXT[ext];
      const dims = await readImageDimensionsAndOptionallyResize(bytes, mimeType, false);

      // SVG is both an image (dimensions read via Image) and XML text content
      if (ext === 'svg') {
        const rawSvg = decoder.decode(bytes);
        const lineCount = rawSvg.length > 0 ? rawSvg.split(/\r\n|\r|\n/).length : 0;
        manifest.push({
          path: normalizedPath,
          type: 'SVG image/text',
          category: 'image',
          sizeBytes,
          lines: lineCount,
          chars: rawSvg.length,
          width: dims.width,
          height: dims.height,
          truncatedMiddle: rawSvg.length > MAX_ZIP_FILE_CHARS || undefined,
        });
        fullTextEntries.push({
          path: normalizedPath,
          rawContent: rawSvg,
          sizeBytes,
          lines: lineCount,
          chars: rawSvg.length,
        });
      } else {
        manifest.push({
          path: normalizedPath,
          type: `Image (${ext.toUpperCase()})`,
          category: 'image',
          sizeBytes,
          width: dims.width,
          height: dims.height,
        });
      }

      rawImageCandidates.push({
        path: normalizedPath,
        fileName,
        mimeType,
        bytes,
        sizeBytes,
        width: dims.width,
        height: dims.height,
        isBrandAsset: /(logo|icon|favicon)/i.test(normalizedPath),
      });
      continue;
    }

    // Fonts
    if (ext in FONT_MIME_BY_EXT) {
      manifest.push({
        path: normalizedPath,
        type: `Font (${ext.toUpperCase()})`,
        category: 'font',
        sizeBytes,
      });
      continue;
    }

    // Allowed text / code files
    if (ALLOWED_TEXT_EXTS.has(ext)) {
      const rawContent = decoder.decode(bytes);
      const lineCount = rawContent.length > 0 ? rawContent.split(/\r\n|\r|\n/).length : 0;
      const truncated = rawContent.length > MAX_ZIP_FILE_CHARS;
      manifest.push({
        path: normalizedPath,
        type: TEXT_TYPE_BY_EXT[ext] || ext.toUpperCase(),
        category: 'text',
        sizeBytes,
        lines: lineCount,
        chars: rawContent.length,
        truncatedMiddle: truncated || undefined,
      });
      fullTextEntries.push({
        path: normalizedPath,
        rawContent,
        sizeBytes,
        lines: lineCount,
        chars: rawContent.length,
      });
      continue;
    }

    // Any other binary / miscellaneous file: record type and size only, never read/print contents
    manifest.push({
      path: normalizedPath,
      type: ext ? `Binary (.${ext})` : 'Binary file',
      category: 'binary',
      sizeBytes,
    });
  }

  // Sort manifest strictly A to Z
  manifest.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  envReports.sort((a, b) => a.path.localeCompare(b.path, 'en'));
  unreadableFiles.sort((a, b) => a.path.localeCompare(b.path, 'en'));

  // Select up to 12 images: logo/icon/favicon first, then largest other images, and resize to <=768px JPEG 80%
  rawImageCandidates.sort((a, b) => {
    if (a.isBrandAsset !== b.isBrandAsset) return a.isBrandAsset ? -1 : 1;
    if (b.sizeBytes !== a.sizeBytes) return b.sizeBytes - a.sizeBytes;
    return a.path.localeCompare(b.path, 'en');
  });

  const selectedRawImages = rawImageCandidates.slice(0, MAX_ZIP_IMAGES);
  const images: ZipImagePayload[] = [];
  for (const imgCand of selectedRawImages) {
    const processed = await readImageDimensionsAndOptionallyResize(
      imgCand.bytes,
      imgCand.mimeType,
      true
    );
    if (processed.resizedData) {
      images.push({
        path: imgCand.path,
        mimeType: 'image/jpeg',
        data: processed.resizedData,
        sizeBytes: processed.resizedSizeBytes || imgCand.sizeBytes,
        width: processed.width ?? imgCand.width,
        height: processed.height ?? imgCand.height,
      });
    }
  }

  // Precompute deterministic facts across ALL full text entries before truncation/batching
  const sitemapUrls: string[] = [];
  const sitemapSet = new Set<string>();
  const pageCandidates: Array<{
    source: 'code' | 'html';
    path: string;
    words: string[];
  }> = [];

  for (const entry of fullTextEntries) {
    const lower = entry.path.toLowerCase();
    const base = lower.split('/').pop() || lower;

    if (base === 'sitemap.xml' || /sitemap.*\.xml$/i.test(base)) {
      const locMatches = entry.rawContent.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi);
      for (const match of locMatches) {
        const loc = match[1]?.trim();
        if (loc && !sitemapSet.has(loc)) {
          sitemapSet.add(loc);
          sitemapUrls.push(loc);
        }
      }
    }

    if (isPageCodeFile(entry.path)) {
      const isHtml = lower.endsWith('.html');
      const words = extractVisibleWordsForPage(entry.rawContent, isHtml);
      pageCandidates.push({
        source: isHtml ? 'html' : 'code',
        path: entry.path,
        words,
      });
    }
  }

  const pages: ZipPageAnalysis[] = pageCandidates.map((p, idx) => {
    const similarTo: string[] = [];
    for (let j = 0; j < pageCandidates.length; j++) {
      if (idx === j) continue;
      const sim = jaccardShingles(p.words, pageCandidates[j].words);
      if (sim >= 0.45) {
        similarTo.push(pageCandidates[j].path);
      }
    }
    return {
      source: p.source,
      pathOrRoute: p.path,
      wordCount: p.words.length,
      thin: p.words.length < 300,
      similarTo,
    };
  });

  // Search for every image's filename across ALL text files
  const lowerContentByPath = fullTextEntries.map((e) => ({
    path: e.path,
    lowerContent: e.rawContent.toLowerCase(),
  }));

  const imageUsages: ZipImageUsage[] = rawImageCandidates
    .slice()
    .sort((a, b) => a.path.localeCompare(b.path, 'en'))
    .map((img) => {
      const targetName = img.fileName.toLowerCase();
      const usedIn: string[] = [];
      for (const item of lowerContentByPath) {
        if (item.path === img.path) continue;
        if (item.lowerContent.includes(targetName)) {
          usedIn.push(item.path);
        }
      }
      return {
        path: img.path,
        fileName: img.fileName,
        sizeBytes: img.sizeBytes,
        width: img.width,
        height: img.height,
        usedIn,
      };
    });

  // Deterministic AdSense checks across all files
  const allPathsLower = manifest.map((m) => m.path.toLowerCase());
  const allCombinedCodeLower = lowerContentByPath.map((x) => x.lowerContent).join('\n');

  const hasMatchingPathOrRoute = (rx: RegExp) =>
    allPathsLower.some((p) => rx.test(p)) ||
    sitemapUrls.some((u) => rx.test(u.toLowerCase())) ||
    rx.test(allCombinedCodeLower);

  const htmlPagesChecked = fullTextEntries
    .filter((e) => e.path.toLowerCase().endsWith('.html'))
    .map((e) => ({
      path: e.path,
      hasTitle: /<title>[\s\S]*?\S[\s\S]*?<\/title>/i.test(e.rawContent),
      hasDescription: /<meta[^>]+name=["']description["'][^>]*content=["'][^"']+["']/i.test(
        e.rawContent
      ),
      hasH1: /<h1[\s>]/i.test(e.rawContent),
    }));

  const adsenseChecks: ZipAdSenseChecks = {
    hasAboutPage: hasMatchingPathOrRoute(/(^|\/|["'`])about(-us)?(\.html|\b|\/)/i),
    hasContactPage: hasMatchingPathOrRoute(/(^|\/|["'`])contact(-us)?(\.html|\b|\/)/i),
    hasPrivacyPage: hasMatchingPathOrRoute(/(^|\/|["'`])privacy(-policy)?(\.html|\b|\/)/i),
    hasTermsPage: hasMatchingPathOrRoute(/(^|\/|["'`])terms(-of-service|-and-conditions)?(\.html|\b|\/)/i),
    hasSitemap: allPathsLower.some((p) => /(^|\/)sitemap.*\.xml$/i.test(p)),
    hasRobotsTxt: allPathsLower.some((p) => /(^|\/)robots\.txt$/i.test(p)),
    hasAdsTxt: allPathsLower.some((p) => /(^|\/)ads\.txt$/i.test(p)),
    htmlPagesChecked,
    codeMetaHints: {
      hasTitleTagOrDocTitle:
        /<title>[\s\S]*?\S[\s\S]*?<\/title>|document\.title\s*=/i.test(allCombinedCodeLower),
      hasMetaDescription:
        /name=["']description["']|meta\[name=["']description["']\]/i.test(allCombinedCodeLower),
      hasHomeH1: /<h1[\s>]/i.test(allCombinedCodeLower),
    },
  };

  // Prepare text files with >100,000 char head/tail truncation
  const preparedTextFiles: ZipTextFile[] = fullTextEntries.map((e) => {
    if (e.rawContent.length > MAX_ZIP_FILE_CHARS) {
      const head = e.rawContent.slice(0, ZIP_FILE_HEAD_CHARS);
      const tail = e.rawContent.slice(-ZIP_FILE_TAIL_CHARS);
      const omittedCount = e.rawContent.length - ZIP_FILE_HEAD_CHARS - ZIP_FILE_TAIL_CHARS;
      const content = `${head}\n\n/* ... [MIDDLE PART NOT SENT: ${omittedCount.toLocaleString('en-US')} characters omitted] ... */\n\n${tail}`;
      truncatedFiles.push({
        path: e.path,
        totalChars: e.chars,
        headChars: ZIP_FILE_HEAD_CHARS,
        tailChars: ZIP_FILE_TAIL_CHARS,
      });
      return {
        path: e.path,
        content,
        sizeBytes: e.sizeBytes,
        lines: e.lines,
        chars: e.chars,
        truncatedMiddle: true,
        headChars: ZIP_FILE_HEAD_CHARS,
        tailChars: ZIP_FILE_TAIL_CHARS,
      };
    }
    return {
      path: e.path,
      content: e.rawContent,
      sizeBytes: e.sizeBytes,
      lines: e.lines,
      chars: e.chars,
    };
  });

  // Sort text files by priority (package.json, index.html, vite.config, src/App, src/main), then size ascending
  preparedTextFiles.sort((a, b) => {
    const rankA = getPriorityRank(a.path);
    const rankB = getPriorityRank(b.path);
    if (rankA !== rankB) return rankA - rankB;
    if (a.content.length !== b.content.length) return a.content.length - b.content.length;
    return a.path.localeCompare(b.path, 'en');
  });

  // Split into batches of at most 800,000 characters each
  const batches: ZipTextFile[][] = [];
  let currentBatch: ZipTextFile[] = [];
  let currentBatchChars = 0;
  let totalTextChars = 0;

  for (const tf of preparedTextFiles) {
    const fileWithHeaderLen = tf.content.length + tf.path.length + 40;
    totalTextChars += tf.content.length;

    if (currentBatch.length > 0 && currentBatchChars + fileWithHeaderLen > MAX_ZIP_BATCH_CHARS) {
      batches.push(currentBatch);
      currentBatch = [];
      currentBatchChars = 0;
    }
    currentBatch.push(tf);
    currentBatchChars += fileWithHeaderLen;
  }
  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }

  return {
    zipName: file.name,
    batches,
    totalTextFiles: preparedTextFiles.length,
    totalTextChars,
    manifest,
    envReports,
    images,
    precomputed: {
      totalFiles: manifest.length,
      skippedFoldersPresent: Array.from(skippedFoldersSet).sort((a, b) => a.localeCompare(b, 'en')),
      sitemapUrls,
      pages,
      imageUsages,
      adsenseChecks,
      truncatedFiles,
      unreadableFiles,
    },
  };
}
