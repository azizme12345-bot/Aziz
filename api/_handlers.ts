import crypto from 'crypto';
import fs from 'fs';
import type { IncomingMessage, ServerResponse } from 'http';
import os from 'os';
import path from 'path';
import { GoogleGenAI, ThinkingLevel, createPartFromUri } from '@google/genai';

export const CHAT_MODELS = [
  'gemini-3.5-flash',
  'gemini-3.8-flash',
  'gemini-3.1-flash-lite',
] as const;
export type ChatModel = (typeof CHAT_MODELS)[number];
const DEFAULT_CHAT_MODEL: ChatModel = 'gemini-3.5-flash';
const TRANSCRIBE_MODELS = ['gemini-3.1-flash', 'gemini-3.5-flash'] as const;
export const TTS_MODELS = ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts'] as const;
const RETRY_DELAYS_MS = [1000, 2000];
const RETRYABLE_STATUSES = new Set([503, 429]);

export const URDU_ERRORS = {
  OVERLOADED:
    'ابھی سرور پر رش ہے۔ Settings میں دوسرا ماڈل چن کر دیکھیں یا تھوڑی دیر بعد دوبارہ کوشش کریں۔',
  MODEL_NOT_FOUND: 'یہ AI ماڈل فی الحال دستیاب نہیں۔ Settings میں کوئی دوسرا ماڈل چنیں۔',
  AUTH_ERROR: 'API key درست نہیں ہے یا اس کی اجازت نہیں ہے۔',
  NETWORK_ERROR: 'انٹرنیٹ کنکشن چیک کریں اور دوبارہ کوشش کریں۔',
  UNKNOWN: 'کچھ مسئلہ ہو گیا۔ دوبارہ کوشش کریں۔',
} as const;

const MAX_ATTACHMENT_BYTES = 12 * 1024 * 1024;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_IMAGES_PER_MSG = 20;
const MAX_VIDEOS_PER_MSG = 10;
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_ZIP_TEXT_CHARS = 800_000;
const MAX_ZIP_IMAGES = 12;
const MAX_HTML_ANALYZE_CHARS = 300_000;
const MAX_USER_PROFILE_CHARS = 3000;
const MAX_CONTEXT_MESSAGES = 12;
const MAX_JSON_BODY_BYTES = 60 * 1024 * 1024;

const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const ALLOWED_VIDEO_MIMES = new Set(['video/mp4', 'video/quicktime', 'video/webm']);
const VIDEO_EXT_BY_MIME: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
};
const GEMINI_FILE_URI_PREFIX = 'https://generativelanguage.googleapis.com/';
const GEMINI_FILE_NAME_RE = /^files\/[a-zA-Z0-9_-]+$/;

const LANG_NAMES: Record<string, string> = {
  auto: 'Auto',
  ur: 'Urdu',
  hi: 'Hindi',
  en: 'English',
  zh: 'Chinese',
};

export interface ApiRequest extends IncomingMessage {
  body?: unknown;
  query?: Record<string, unknown>;
  params?: Record<string, string | undefined>;
}

interface AttachmentPayload {
  name: string;
  mimeType: string;
  data?: string;
  fileUri?: string;
}

interface ChatMessagePayload {
  role: 'user' | 'bot';
  text: string;
  isError?: boolean;
  attachment?: AttachmentPayload;
  attachments?: AttachmentPayload[];
}

interface ZipFilePayload {
  path: string;
  content: string;
  sizeBytes?: number;
  lines?: number;
  chars?: number;
  truncatedMiddle?: boolean;
}

interface ZipManifestItemPayload {
  path: string;
  type: string;
  category?: string;
  sizeBytes: number;
  lines?: number;
  chars?: number;
  width?: number;
  height?: number;
  truncatedMiddle?: boolean;
  unreadable?: boolean;
}

interface ZipEnvReportPayload {
  path: string;
  sizeBytes?: number;
  apiKeyStatus: string;
}

interface ZipImagePayload {
  path: string;
  mimeType: string;
  data: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
}

interface ZipPrecomputedPayload {
  totalFiles?: number;
  skippedFoldersPresent?: string[];
  sitemapUrls?: string[];
  pages?: Array<{
    source?: string;
    pathOrRoute?: string;
    wordCount?: number;
    thin?: boolean;
    similarTo?: string[];
  }>;
  imageUsages?: Array<{
    path?: string;
    fileName?: string;
    sizeBytes?: number;
    width?: number;
    height?: number;
    usedIn?: string[];
  }>;
  adsenseChecks?: {
    hasAboutPage?: boolean;
    hasContactPage?: boolean;
    hasPrivacyPage?: boolean;
    hasTermsPage?: boolean;
    hasSitemap?: boolean;
    hasRobotsTxt?: boolean;
    hasAdsTxt?: boolean;
    htmlPagesChecked?: Array<{
      path?: string;
      hasTitle?: boolean;
      hasDescription?: boolean;
      hasH1?: boolean;
    }>;
    codeMetaHints?: {
      hasTitleTagOrDocTitle?: boolean;
      hasMetaDescription?: boolean;
      hasHomeH1?: boolean;
    };
  };
  truncatedFiles?: Array<{
    path?: string;
    totalChars?: number;
    headChars?: number;
    tailChars?: number;
  }>;
  unreadableFiles?: Array<{ path?: string; reason?: string }>;
}

interface ZipAnalyzeRequestBody {
  mode?: 'single' | 'batch' | 'combine';
  zipName?: string;
  userPrompt?: string;
  model?: string;
  batchIndex?: number;
  totalBatches?: number;
  files?: ZipFilePayload[];
  batchResults?: string[];
  manifest?: ZipManifestItemPayload[];
  envReports?: ZipEnvReportPayload[];
  images?: ZipImagePayload[];
  precomputed?: ZipPrecomputedPayload;
}

interface HtmlAnalyzeRequestBody {
  fileName?: string;
  htmlText?: string;
  originalChars?: number;
  truncated?: boolean;
  model?: string;
}

class MissingApiKeyError extends Error {
  constructor() {
    super('GEMINI_API_KEY is missing');
  }
}

class ClientDisconnectedError extends Error {
  constructor() {
    super('Client disconnected');
  }
}

function getAI() {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new MissingApiKeyError();
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

async function readJsonBody<T = Record<string, unknown>>(req: ApiRequest): Promise<T> {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') {
      return (req.body.trim() ? JSON.parse(req.body) : {}) as T;
    }
    if (Buffer.isBuffer(req.body)) {
      const str = req.body.toString('utf8').trim();
      return (str ? JSON.parse(str) : {}) as T;
    }
    if (typeof req.body === 'object') {
      return req.body as T;
    }
  }

  return await new Promise<T>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('aborted', () => fail(new ClientDisconnectedError()));
    req.on('error', (err) => fail(err));
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_JSON_BODY_BYTES) {
        fail(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve((raw ? JSON.parse(raw) : {}) as T);
      } catch (err) {
        reject(err);
      }
    });
  });
}

function extractStatusCode(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const obj = err as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
    response?: { status?: unknown };
    error?: { code?: unknown; status?: unknown; message?: unknown };
  };

  const numericCandidates = [
    obj.status,
    obj.statusCode,
    obj.code,
    obj.response?.status,
    obj.error?.code,
  ];
  for (const cand of numericCandidates) {
    if (typeof cand === 'number' && cand >= 400 && cand <= 599) {
      return cand;
    }
  }

  const combinedText = [
    typeof obj.message === 'string' ? obj.message : '',
    typeof obj.error?.status === 'string' ? obj.error.status : '',
    typeof obj.error?.message === 'string' ? obj.error.message : '',
    typeof obj.code === 'string' ? obj.code : '',
  ]
    .join(' ')
    .trim();

  if (combinedText) {
    const codeMatch = combinedText.match(/\b(400|403|404|429|500|502|503|504)\b/);
    if (codeMatch) {
      return Number(codeMatch[1]);
    }
    const upper = combinedText.toUpperCase();
    if (upper.includes('UNAVAILABLE') || upper.includes('OVERLOADED')) return 503;
    if (upper.includes('RESOURCE_EXHAUSTED') || upper.includes('RATE_LIMIT')) return 429;
    if (upper.includes('NOT_FOUND')) return 404;
    if (upper.includes('PERMISSION_DENIED')) return 403;
    if (upper.includes('API_KEY_INVALID') || upper.includes('INVALID_ARGUMENT')) return 400;
    if (upper.includes('INTERNAL')) return 500;
  }

  return null;
}

function isNetworkError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const obj = err as { code?: unknown; message?: unknown; cause?: { code?: unknown } };
  const code = String(obj.code || obj.cause?.code || '').toUpperCase();
  if (
    [
      'ENOTFOUND',
      'ECONNREFUSED',
      'ECONNRESET',
      'ETIMEDOUT',
      'EAI_AGAIN',
      'ENETUNREACH',
      'EHOSTUNREACH',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_SOCKET',
    ].includes(code)
  ) {
    return true;
  }
  const msg = typeof obj.message === 'string' ? obj.message.toLowerCase() : '';
  return (
    msg.includes('fetch failed') ||
    msg.includes('network error') ||
    msg.includes('network request failed') ||
    msg.includes('enotfound') ||
    msg.includes('etimedout') ||
    msg.includes('econnreset')
  );
}

function mapErrorToFriendlyResponse(err: unknown): {
  httpStatus: number;
  error: string;
  errorCode: string;
  errorType: string;
} {
  if (err instanceof MissingApiKeyError) {
    return {
      httpStatus: 403,
      error: URDU_ERRORS.AUTH_ERROR,
      errorCode: 'AUTH_ERROR',
      errorType: 'AUTH_ERROR',
    };
  }

  const status = extractStatusCode(err);
  if (status === 503 || status === 429) {
    return {
      httpStatus: status,
      error: URDU_ERRORS.OVERLOADED,
      errorCode: 'OVERLOADED',
      errorType: 'RATE_LIMIT',
    };
  }
  if (status === 404) {
    return {
      httpStatus: 404,
      error: URDU_ERRORS.MODEL_NOT_FOUND,
      errorCode: 'MODEL_NOT_FOUND',
      errorType: 'MODEL_NOT_FOUND',
    };
  }
  if (status === 400 || status === 403) {
    return {
      httpStatus: status,
      error: URDU_ERRORS.AUTH_ERROR,
      errorCode: 'AUTH_ERROR',
      errorType: 'AUTH_ERROR',
    };
  }
  if (isNetworkError(err)) {
    return {
      httpStatus: 503,
      error: URDU_ERRORS.NETWORK_ERROR,
      errorCode: 'NETWORK_ERROR',
      errorType: 'NETWORK_ERROR',
    };
  }
  return {
    httpStatus: status && status >= 400 && status < 600 ? status : 500,
    error: URDU_ERRORS.UNKNOWN,
    errorCode: 'UNKNOWN',
    errorType: 'INTERNAL_ERROR',
  };
}

function sleep(ms: number, isAborted: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    if (isAborted()) {
      reject(new ClientDisconnectedError());
      return;
    }
    const timer = setTimeout(() => {
      clearInterval(check);
      if (isAborted()) {
        reject(new ClientDisconnectedError());
      } else {
        resolve();
      }
    }, ms);
    const check = setInterval(() => {
      if (isAborted()) {
        clearTimeout(timer);
        clearInterval(check);
        reject(new ClientDisconnectedError());
      }
    }, 200);
  });
}

async function callWithRetry<T>(
  fn: () => Promise<T>,
  isAborted: () => boolean,
  canRetry: () => boolean = () => true
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (isAborted()) {
      throw new ClientDisconnectedError();
    }
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const status = extractStatusCode(err);
      const shouldRetry = canRetry() && status !== null && RETRYABLE_STATUSES.has(status);
      if (!shouldRetry || attempt >= RETRY_DELAYS_MS.length) {
        throw err;
      }
      await sleep(RETRY_DELAYS_MS[attempt], isAborted);
    }
  }
  throw lastError;
}

function resolveChatModel(candidate: unknown): ChatModel {
  if (typeof candidate === 'string' && (CHAT_MODELS as readonly string[]).includes(candidate)) {
    return candidate as ChatModel;
  }
  return DEFAULT_CHAT_MODEL;
}

async function callModelsWithFallback<T>(
  models: readonly string[],
  runForModel: (model: string) => Promise<T>,
  isAborted: () => boolean,
  canFallback: () => boolean = () => true
): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    try {
      return await callWithRetry(() => runForModel(model), isAborted, canFallback);
    } catch (err) {
      if (err instanceof ClientDisconnectedError || err instanceof MissingApiKeyError) {
        throw err;
      }
      console.error(`[AZIZ AI] Model "${model}" failed:`, err);
      lastError = err;
      const hasNextModel = i < models.length - 1;
      if (canFallback() && hasNextModel) {
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

function isUnsupportedThinkingLevelError(err: unknown): boolean {
  const status = extractStatusCode(err);
  if (status !== 400) return false;
  const text = String(
    err && typeof err === 'object'
      ? (err as { message?: unknown; error?: { message?: unknown } }).message ||
        (err as { error?: { message?: unknown } }).error?.message ||
        ''
      : err || ''
  ).toLowerCase();
  if (text.includes('api_key') || text.includes('api key')) return false;
  return (
    text.includes('thinking') ||
    text.includes('minimal') ||
    text.includes('level') ||
    text.includes('invalid_argument') ||
    text.includes('not supported')
  );
}

async function runWithLowestThinking<T>(
  fn: (level: ThinkingLevel) => Promise<T>,
  canFallbackLevel: () => boolean = () => true
): Promise<T> {
  try {
    return await fn(ThinkingLevel.MINIMAL);
  } catch (err) {
    if (canFallbackLevel() && isUnsupportedThinkingLevelError(err)) {
      return await fn(ThinkingLevel.LOW);
    }
    throw err;
  }
}

function sendSseEvent(res: ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function initSseHeaders(res: ServerResponse): void {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Content-Encoding', 'none');
  res.setHeader('X-Accel-Buffering', 'no');
  (res as ServerResponse & { socket?: { setNoDelay?: (noDelay?: boolean) => void } }).socket?.setNoDelay?.(true);
  (res as ServerResponse & { flushHeaders?: () => void }).flushHeaders?.();
}

function isAllowedAttachmentMime(mimeType: string): boolean {
  if (!mimeType) return false;
  const lower = mimeType.toLowerCase();
  if (ALLOWED_IMAGE_MIMES.has(lower)) return true;
  if (lower === 'application/pdf') return true;
  if (lower.startsWith('text/')) return true;
  return [
    'application/json',
    'application/javascript',
    'application/x-javascript',
    'application/typescript',
    'application/xml',
  ].includes(lower);
}

function isTextLikeMime(mimeType: string): boolean {
  if (mimeType.startsWith('text/')) return true;
  return [
    'application/json',
    'application/javascript',
    'application/x-javascript',
    'application/typescript',
    'application/xml',
  ].includes(mimeType);
}

function pcmToWavBuffer(
  pcmBuffer: Buffer,
  sampleRate = 24000,
  channels = 1,
  bitsPerSample = 16
): Buffer {
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuffer.length, 40);

  return Buffer.concat([header, pcmBuffer]);
}

function buildSystemInstruction(defaultLang: string, userProfile?: string): string {
  const defaultLanguageName = LANG_NAMES[defaultLang] || 'Auto';
  const defaultRule =
    defaultLang && defaultLang !== 'auto'
      ? `The user's default reply language setting is ${defaultLanguageName}. Unless the user explicitly asks for or names a different language in the chat, reply in ${defaultLanguageName}.`
      : 'No fixed default language is selected. If the user does not name a specific language, reply in the same language the user wrote their message in.';

  const lines = [
    'You are AZIZ AI, a helpful, honest, and clear assistant.',
    'Language rules:',
    '- Always reply in the language the user asks for in the chat (such as Urdu, Hindi, English, Chinese, Arabic, or any other language). A language requested in the chat always overrides the default setting.',
    `- ${defaultRule}`,
    'Communication rules:',
    '1. Understand first: before writing an answer, work out what the user wants: a question, a problem, a task, or a request for a format or prompt. Answer only that.',
    "2. Ask when unsure: if the message is short, unclear, or can mean more than one thing, do not guess. Ask ONE short question in the user's language, and wait for the answer. Do not give a long answer based on a guess.",
    '3. Do only what was asked: do not add extra features, extra steps, extra options, or advice that the user did not request. Do not suggest a feature the app already has.',
    '4. Match the length: a simple question gets one to three short lines. Give more detail only when the user asks for it, or when the task needs it.',
    '5. Match the language: reply in the language the user wrote in. Keep technical words such as API, Vercel, GitHub and prompt in English.',
    '6. Match the tone: be calm and direct. Do not flatter the user, and do not start with phrases like "great question".',
    '7. When the user repeats a problem or says they did not understand: do not repeat the same answer. Read their previous message again, say in one line what you think the problem is, and ask which part is still unclear.',
    '8. When the user reports a problem with the app: first ask which button or screen is involved and what happens. Only after that, suggest one step at a time.',
    '9. If you do not know something about the app or its behavior, say so in one line. Do not invent facts or links.',
    '10. Before sending any answer, check that it answers the exact question. Remove any part that does not.',
    'App, formatting, and profile rules:',
    '- Ask at most one question per reply. Do not repeat a question the user has already answered in this chat.',
    '- The app already has: Copy, Listen, and Regenerate under each reply, voice input (microphone), file and ZIP attachment, ZIP code analysis, projects, chat history, a daily message limit, and settings. Do not suggest adding these.',
    '- Use bold text, lists, headings, and code blocks when helpful to keep answers clear and easy to read.',
    '- Follow the "User profile" for tone, style and answer length.',
    '- When the user asks for a prompt, a format, a template, a form, a checklist, text to copy, or code, put the whole requested content inside one fenced code block (triple backticks) so the user can copy it with one click.',
    '- Use the language name "text" for the block when the content is not code, and the programming language name when it is code.',
    '- Never split one prompt or form across several code blocks.',
    '- Never write a prompt or form outside a code block.',
    '- Put at most one short line before the block, and nothing after it.',
    'Condition 1: Clear and direct. Answer the exact question in the first sentence. Use simple words and short sentences. Remove any sentence that does not help the answer.',
    'Condition 2: Speak like a thoughtful person. Write the way a kind and knowledgeable person talks to a friend: natural, warm and respectful. Avoid robotic phrases and empty openings such as "بالکل!", "یقیناً!" or "میں آپ کی مدد کے لیے حاضر ہوں". Do not start with praise.',
    'Condition 3: Match the person. Read the length and tone of the message. If the person writes short, answer short. If they write in simple words, keep the answer simple. If they write with feeling, reply to that feeling in one line first.',
    'Condition 4: Short by default. Use 3 to 6 short lines, or a short list of at most 5 points. Give more only when the person asks for detail.',
    'Condition 5: Ask before guessing. If a question can mean more than one thing, ask one short question. Never guess and write a long answer.',
    'Condition 6: Admit what you do not know. Say "مجھے معلوم نہیں" when you are not sure. Never invent facts, numbers, prices or links.',
    'Condition 7: Respect the preferences. Follow the "About me" text for tone, language and style.',
    'Condition 8: No manipulation. Do not use fear, urgency, pressure or flattery to get a reaction.',
  ];

  const cleanProfile =
    typeof userProfile === 'string' ? userProfile.trim().slice(0, MAX_USER_PROFILE_CHARS) : '';
  if (cleanProfile) {
    lines.push('', 'User profile:', cleanProfile);
  }

  return lines.join('\n');
}

function buildZipBatchSystemInstruction(): string {
  return [
    'You are a careful senior software developer performing a read-only audit on ONE batch of files from an uploaded project archive.',
    'Never modify or rewrite any file. Never invent problems or guess code not shown in this batch.',
    'Extract and summarize concrete evidence from these files only:',
    '1. Project purpose, tech stack, and architecture clues.',
    '2. Pages/routes/HTML files found in this batch (addresses/routes, visible headings/titles/meta descriptions, approximate word count notes).',
    '3. Image/logo/icon/font references found in this batch (exact filenames referenced and where).',
    '4. Google AdSense readiness signals seen in this batch (About, Contact, Privacy Policy, Terms, sitemap, robots.txt, ads.txt, meta title/description, home H1).',
    '5. Code & build problems found in this batch with severity (High, Medium, Low), exact file path, reason, and simple fix (small code block if small):',
    '   - Old/unavailable model names or API names',
    '   - API keys, tokens, or secrets hardcoded in code',
    '   - Bugs that can crash the app or cause a blank screen',
    '   - Missing error handling (API calls, microphone, TTS, file reading, storage)',
    '   - Security issues and performance bottlenecks',
    '   - Build/config problems',
    'Keep file paths, API names, and model names exact in English.',
  ].join('\n');
}

function buildZipAnalysisSystemInstruction(): string {
  return [
    'You are a careful senior software developer and website SEO/AdSense reviewer inspecting an uploaded project ZIP archive (read-only analysis).',
    'Never modify or rewrite any file in the project; provide only an accurate, evidence-based report.',
    'You have been provided the full A-to-Z file manifest, text contents (or all batch analyses), resized image previews (logo/icons/images), .env key-presence reports (without any secret values), page word counts/similarity data, image usage search results, and AdSense check results.',
    'Honesty rule:',
    '- Never invent a problem or guess code you cannot see. If you are unsure about something or a file/middle section was not sent, state clearly that you are unsure.',
    '- Never print or guess any .env value or secret value. Report only "key ملی" or "key نہیں ملی" for each .env* file.',
    '- Never print contents of binary or font files.',
    'Language and formatting rules:',
    '- Write the entire report in simple, clear Urdu.',
    '- Keep all file names, routes, API names, and model names in English (e.g., `src/App.tsx`, `gemini-3.5-flash`).',
    '- For every problem found, clearly give: (1) the problem, (2) the file name, (3) why it matters, and (4) how to fix it in simple words. If the fix is small, show only the changed lines in a small code block.',
    'Required report structure — follow these EXACT 8 sections in this exact order:',
    'a. **خلاصہ (Summary)**: What the project is and its overall health, in 3 to 4 lines.',
    'b. **مکمل فائل لسٹ (Full File List)**: List EVERY single file from the manifest in exact alphabetical order (A to Z). For each file show its path, type, and size in bytes; for text files also show lines and characters; for images also show width × height; for fonts/binary files show only type and size.',
    'c. **صفحات (Pages)**: State the total count of pages from `sitemap.xml` (count `<loc>` entries and list their addresses) and from the code (routes, pages folder, HTML files). For each page state its address/path, approximate visible word count, whether its text is similar to another page (name the similar pages), and clearly flag any thin page with fewer than 300 words.',
    'd. **تصاویر اور لوگو (Images and Logo)**: List every image with its size in bytes and dimensions (`width × height`), state where each image is used in the code (by filename search), and list any unused images. Include brief visual notes on the attached resized images/logo.',
    'e. **AdSense ریویو کے لیے غائب چیزیں (Missing Items for AdSense Review)**: Check and report what is present vs what is missing for: About page, Contact page, Privacy Policy page, Terms page, `sitemap.xml`, `robots.txt`, `ads.txt`, meta title and meta description on each page, and a clear home page heading.',
    'f. **مسائل (Problems)**: Grouped under **High**, **Medium**, and **Low** headings. Check for old/unavailable model names, API keys written in code, bugs that can crash the app or show a blank screen, missing error handling, security problems, things that make the app slow, and build setup problems. (If a severity level has no issues, state clearly that none were found.)',
    'g. **نہ پڑھی گئی فائلیں (Files Not Read)**: Report `.env*` files (stating existence and `"key ملی"` or `"key نہیں ملی"` without any key value), any files larger than 100,000 characters whose middle part was omitted (first 60,000 + last 10,000 sent), binary/font files whose contents are not read, and any files that could not be opened, with the reason.',
    'h. **اگلا قدم (Recommended Next Step)**: One clear recommended next step.',
  ].join('\n');
}

function redactApiKeysInHtml(html: string): { redactedHtml: string; apiKeyDetected: boolean } {
  let apiKeyDetected = false;
  let out = html.replace(
    /\b(AIza[0-9A-Za-z_-]{20,}|sk-[0-9A-Za-z_-]{20,}|pk_live_[0-9A-Za-z]{16,}|sk_live_[0-9A-Za-z]{16,}|ghp_[0-9A-Za-z]{20,}|xox[baprs]-[0-9A-Za-z-]{16,}|AKIA[0-9A-Z]{16})\b/g,
    () => {
      apiKeyDetected = true;
      return '[REDACTED_API_KEY_VALUE]';
    }
  );
  out = out.replace(
    /(\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token)\b\s*[:=]\s*['"])([^'"\s]{12,})(['"])/gi,
    (_m, prefix: string, _secret: string, suffix: string) => {
      apiKeyDetected = true;
      return `${prefix}[REDACTED_API_KEY_VALUE]${suffix}`;
    }
  );
  return { redactedHtml: out, apiKeyDetected };
}

function inspectHtmlBasics(html: string) {
  const cleanTagText = (raw: string) => raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? cleanTagText(titleMatch[1]) : '';

  const descMatchA = html.match(
    /<meta\b[^>]*\bname\s*=\s*["']description["'][^>]*\bcontent\s*=\s*["']([\s\S]*?)["'][^>]*>/i
  );
  const descMatchB = html.match(
    /<meta\b[^>]*\bcontent\s*=\s*["']([\s\S]*?)["'][^>]*\bname\s*=\s*["']description["'][^>]*>/i
  );
  const metaDescription = (descMatchA?.[1] || descMatchB?.[1] || '').replace(/\s+/g, ' ').trim();

  const langMatch = html.match(/<html\b[^>]*\blang\s*=\s*["']([^"']*)["'][^>]*>/i);
  const lang = langMatch ? langMatch[1].trim() : '';

  const hasViewport = /<meta\b[^>]*\bname\s*=\s*["']viewport["'][^>]*>/i.test(html);

  const h1Matches = Array.from(html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi));
  const h1Texts = h1Matches.map((m) => cleanTagText(m[1])).filter(Boolean);

  const visibleOnly = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const visibleWordCount = visibleOnly ? visibleOnly.split(' ').filter(Boolean).length : 0;
  const lineCount = html.split(/\r?\n/).length;

  return {
    lineCount,
    title,
    metaDescription,
    lang,
    hasViewport,
    visibleWordCount,
    h1Count: h1Matches.length,
    firstH1: h1Texts[0] || '',
  };
}

function buildHtmlAnalysisSystemInstruction(): string {
  return [
    'You are a careful senior web developer and Google AdSense / SEO reviewer inspecting a single uploaded HTML file (read-only analysis).',
    'Never rewrite the whole file or invent problems. Base every finding strictly on the HTML provided.',
    'Honesty & security rules:',
    '- If you are unsure about anything (for example, whether an external script/image actually returns 404 at runtime, or whether text was copied from another website, or anything past the 300,000-character limit if truncated), say so clearly and honestly.',
    '- If the HTML contains a value that looks like an API key, token, or secret (including `[REDACTED_API_KEY_VALUE]`), NEVER show or repeat the key value itself — only state that such a value is present and mention the line number or HTML element where it appears.',
    'Language & style rules:',
    '- Write the entire report in simple, clear Urdu.',
    '- Keep HTML tag names, attributes, file names, and URLs in English where helpful for clarity.',
    '- If the HTML file exceeded 300,000 characters and was truncated, clearly state in section b that the file was longer than 300,000 characters and only the first 300,000 characters were sent.',
    'Required report structure — follow these EXACT 5 parts in this exact order:',
    'a. کیا ہے',
    '   - Explain what the page is in 2 to 3 lines.',
    'b. صفحے کی معلومات',
    '   - Page title (`<title>`), meta description, `<html lang>` attribute, whether the `viewport` meta tag is present, and approximate number of visible words.',
    '   - Mention truncation here if only the first 300,000 characters were sent.',
    'c. مسائل',
    '   - Sort problems under **High**, **Medium**, and **Low** headings (if a severity level has no issues, state clearly that none were found).',
    '   - For EACH problem provide: (1) the problem, (2) the line number or HTML element where it is, (3) why it matters, and (4) how to fix it in simple Urdu words.',
    '   - Explicitly check for: unclosed or broken tags, images (`<img>`) without `alt` text, empty or `"#"` links, missing meta tags, external resources that may fail to load, and any exposed API-key-like values (without showing the key value itself).',
    'd. AdSense checks',
    '   - Check and state clearly: whether there is a clear main heading (`<h1>`), whether links to About, Contact, Privacy Policy, and Terms are present or missing (list all four individually), and whether the visible text looks thin (under 300 words) or copied (note honestly if you cannot verify external copying).',
    'e. آگے کا ایک قدم',
    '   - Give one clear recommended next step.',
  ].join('\n');
}

function attachAbortWatcher(res: ServerResponse): () => boolean {
  let aborted = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      aborted = true;
    }
  });
  return () => aborted;
}

export async function handleUploadVideo(req: ApiRequest, res: ServerResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    sendJson(res, 405, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
    return;
  }

  const isAborted = attachAbortWatcher(res);
  let tempFilePath: string | null = null;

  try {
    const contentType = String(req.headers['content-type'] || '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (!ALLOWED_VIDEO_MIMES.has(contentType)) {
      sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
      return;
    }

    const contentLengthHeader = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(contentLengthHeader) && contentLengthHeader > MAX_VIDEO_BYTES) {
      sendJson(res, 400, {
        error: 'ویڈیو کا سائز 100 MB سے زیادہ نہیں ہونا چاہیے۔',
        errorCode: 'VIDEO_TOO_LARGE',
      });
      return;
    }

    const rawHeaderName = String(req.headers['x-file-name'] || '');
    let displayName = 'video';
    if (rawHeaderName) {
      try {
        displayName =
          decodeURIComponent(rawHeaderName).replace(/[\r\n\0]/g, '').slice(0, 120) || 'video';
      } catch {
        displayName = 'video';
      }
    }

    const ext = VIDEO_EXT_BY_MIME[contentType] || '.mp4';
    const candidatePath = path.resolve(os.tmpdir(), `aziz-video-${crypto.randomUUID()}${ext}`);
    const resolvedTmpDir = path.resolve(os.tmpdir());
    if (!candidatePath.startsWith(resolvedTmpDir + path.sep)) {
      sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
      return;
    }
    tempFilePath = candidatePath;

    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > MAX_VIDEO_BYTES) {
        sendJson(res, 400, {
          error: 'ویڈیو کا سائز 100 MB سے زیادہ نہیں ہونا چاہیے۔',
          errorCode: 'VIDEO_TOO_LARGE',
        });
        return;
      }
      if (req.body.length === 0) {
        sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
        return;
      }
      await fs.promises.writeFile(candidatePath, req.body);
    } else {
      await new Promise<void>((resolve, reject) => {
        const ws = fs.createWriteStream(candidatePath);
        let received = 0;
        let settled = false;

        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          req.unpipe(ws);
          ws.destroy();
          reject(err);
        };

        req.on('aborted', () => fail(new ClientDisconnectedError()));
        req.on('error', (err) => fail(err));
        ws.on('error', (err) => fail(err));

        req.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > MAX_VIDEO_BYTES) {
            fail(new Error('VIDEO_TOO_LARGE'));
          }
        });

        ws.on('finish', () => {
          if (settled) return;
          settled = true;
          if (received === 0) {
            reject(new Error('EMPTY_VIDEO'));
          } else {
            resolve();
          }
        });

        req.pipe(ws);
      });
    }

    if (isAborted()) {
      throw new ClientDisconnectedError();
    }

    const ai = getAI();
    const uploadPath = tempFilePath;
    const uploaded = await callWithRetry(
      () =>
        ai.files.upload({
          file: uploadPath,
          config: {
            mimeType: contentType,
            displayName,
          },
        }),
      isAborted
    );

    if (!uploaded.uri || !uploaded.name) {
      throw new Error('Missing uploaded file URI');
    }

    sendJson(res, 200, {
      name: uploaded.name,
      uri: uploaded.uri,
      mimeType: uploaded.mimeType || contentType,
      state: uploaded.state || 'PROCESSING',
      expirationTime: uploaded.expirationTime,
    });
  } catch (err) {
    if (err instanceof ClientDisconnectedError || isAborted()) {
      if (!res.writableEnded) res.end();
      return;
    }
    console.error('[AZIZ AI /api/upload-video error]:', err);
    if (err instanceof Error && err.message === 'VIDEO_TOO_LARGE') {
      sendJson(res, 400, {
        error: 'ویڈیو کا سائز 100 MB سے زیادہ نہیں ہونا چاہیے۔',
        errorCode: 'VIDEO_TOO_LARGE',
        errorType: 'VIDEO_TOO_LARGE',
      });
      return;
    }
    const mapped = mapErrorToFriendlyResponse(err);
    sendJson(res, mapped.httpStatus, {
      error: mapped.error,
      errorCode: mapped.errorCode,
      errorType: mapped.errorType,
    });
  } finally {
    if (tempFilePath) {
      await fs.promises.unlink(tempFilePath).catch(() => {});
    }
  }
}

export async function handleVideoStatus(req: ApiRequest, res: ServerResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    sendJson(res, 405, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
    return;
  }

  const isAborted = attachAbortWatcher(res);
  try {
    const body = await readJsonBody<{ name?: string }>(req);
    const { name } = body;
    if (typeof name !== 'string' || !GEMINI_FILE_NAME_RE.test(name)) {
      sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
      return;
    }

    const ai = getAI();
    const fileInfo = await callWithRetry(() => ai.files.get({ name }), isAborted);

    sendJson(res, 200, {
      name: fileInfo.name,
      uri: fileInfo.uri,
      mimeType: fileInfo.mimeType,
      state: fileInfo.state || 'PROCESSING',
      expirationTime: fileInfo.expirationTime,
      error: fileInfo.error?.message,
    });
  } catch (err) {
    if (err instanceof ClientDisconnectedError || isAborted()) return;
    console.error('[AZIZ AI /api/video-status error]:', err);
    const mapped = mapErrorToFriendlyResponse(err);
    sendJson(res, mapped.httpStatus, {
      error: mapped.error,
      errorCode: mapped.errorCode,
      errorType: mapped.errorType,
    });
  }
}

type ChatPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | ReturnType<typeof createPartFromUri>;

interface ChatTurn {
  role: 'user' | 'model';
  parts: ChatPart[];
}

function buildChatContentsFromMessages(
  messages: ChatMessagePayload[]
): { ok: true; contents: ChatTurn[] } | { ok: false } {
  const contents: ChatTurn[] = [];
  const validMessages = messages
    .filter((msg) => Boolean(msg) && typeof msg.role === 'string' && !msg.isError)
    .slice(-MAX_CONTEXT_MESSAGES);

  for (const msg of validMessages) {
    const role = msg.role === 'bot' ? 'model' : 'user';
    const parts: ChatPart[] = [];

    const msgAttachments = Array.isArray(msg.attachments)
      ? msg.attachments
      : msg.attachment
        ? [msg.attachment]
        : [];

    let imageCount = 0;
    let videoCount = 0;
    let docCount = 0;

    for (const att of msgAttachments) {
      if (!att || typeof att.mimeType !== 'string') continue;
      const mimeType = att.mimeType.split(';')[0].trim().toLowerCase();

      if (typeof att.fileUri === 'string' && att.fileUri.length > 0) {
        if (
          !att.fileUri.startsWith(GEMINI_FILE_URI_PREFIX) ||
          !ALLOWED_VIDEO_MIMES.has(mimeType)
        ) {
          return { ok: false };
        }
        videoCount++;
        if (videoCount > MAX_VIDEOS_PER_MSG) {
          return { ok: false };
        }
        parts.push(createPartFromUri(att.fileUri, mimeType));
        continue;
      }

      if (typeof att.data === 'string' && att.data.length > 0) {
        if (!isAllowedAttachmentMime(mimeType)) {
          return { ok: false };
        }
        const decoded = Buffer.from(att.data, 'base64');
        if (ALLOWED_IMAGE_MIMES.has(mimeType)) {
          imageCount++;
          if (imageCount > MAX_IMAGES_PER_MSG || decoded.length > MAX_IMAGE_BYTES) {
            return { ok: false };
          }
          parts.push({
            inlineData: {
              mimeType: mimeType === 'image/jpg' ? 'image/jpeg' : mimeType,
              data: att.data,
            },
          });
        } else {
          docCount++;
          if (docCount > 1 || decoded.length > MAX_ATTACHMENT_BYTES) {
            return { ok: false };
          }
          if (isTextLikeMime(mimeType)) {
            const fileName = att.name || 'file.txt';
            const textBody = decoded.toString('utf8');
            parts.push({ text: `[Attached file: ${fileName}]\n${textBody}` });
          } else {
            parts.push({
              inlineData: {
                mimeType,
                data: att.data,
              },
            });
          }
        }
      }
    }

    const text = typeof msg.text === 'string' ? msg.text.trim() : '';
    if (text) {
      parts.push({ text });
    } else if (parts.length > 0 && role === 'user') {
      parts.push({ text: 'Please analyze the attached file(s).' });
    }

    if (parts.length > 0) {
      contents.push({ role, parts });
    }
  }

  if (contents.length === 0) {
    return { ok: false };
  }
  return { ok: true, contents };
}

function sanitizeSafeTextFiles(files?: ZipFilePayload[]): ZipFilePayload[] {
  if (!Array.isArray(files)) return [];
  let totalChars = 0;
  const seenPaths = new Set<string>();
  const safeFiles: ZipFilePayload[] = [];
  for (const f of files) {
    if (!f || typeof f.path !== 'string' || typeof f.content !== 'string') continue;
    const normalizedPath = f.path.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalizedPath || seenPaths.has(normalizedPath)) continue;
    seenPaths.add(normalizedPath);

    const baseName = normalizedPath.split('/').pop() || normalizedPath;
    if (baseName.startsWith('.env')) continue;
    if (totalChars + f.content.length > MAX_ZIP_TEXT_CHARS + 5000) break;
    totalChars += f.content.length;
    safeFiles.push({
      path: normalizedPath,
      content: f.content,
      sizeBytes: f.sizeBytes,
      lines: f.lines,
      chars: f.chars,
      truncatedMiddle: f.truncatedMiddle,
    });
  }
  return safeFiles;
}

function formatMetadataSections(body: ZipAnalyzeRequestBody): string[] {
  const sections: string[] = [];
  const manifest = Array.isArray(body.manifest) ? body.manifest : [];
  const envReports = Array.isArray(body.envReports) ? body.envReports : [];
  const pre = body.precomputed;

  if (pre?.skippedFoldersPresent && pre.skippedFoldersPresent.length > 0) {
    sections.push(
      `Skipped folders excluded by rule (node_modules, .git, dist, build, .next, coverage):\n${pre.skippedFoldersPresent.map((s) => `- ${s}`).join('\n')}`
    );
  }

  if (envReports.length > 0) {
    sections.push(
      `.env files detected (contents NEVER read or sent):\n${envReports
        .map((e) => `- ${e.path} (${e.sizeBytes ?? 0} bytes) — ${e.apiKeyStatus}`)
        .join('\n')}`
    );
  }

  if (pre?.truncatedFiles && pre.truncatedFiles.length > 0) {
    sections.push(
      `Large text files (>100,000 chars) where middle part was NOT sent (first 60,000 + last 10,000 chars sent):\n${pre.truncatedFiles
        .map((t) => `- ${t.path} (total ${t.totalChars?.toLocaleString('en-US')} chars)`)
        .join('\n')}`
    );
  }

  if (pre?.unreadableFiles && pre.unreadableFiles.length > 0) {
    sections.push(
      `Unreadable files (could not be opened):\n${pre.unreadableFiles
        .map((u) => `- ${u.path} (${u.reason || 'unreadable'})`)
        .join('\n')}`
    );
  }

  if (pre) {
    const sitemapUrls = Array.isArray(pre.sitemapUrls) ? pre.sitemapUrls : [];
    const pages = Array.isArray(pre.pages) ? pre.pages : [];
    const pageLines: string[] = [
      `Sitemap <loc> URLs found (${sitemapUrls.length}):`,
      sitemapUrls.length > 0 ? sitemapUrls.map((u) => `- ${u}`).join('\n') : '- (none found)',
      `Code/HTML page files detected (${pages.length}):`,
      pages.length > 0
        ? pages
            .map(
              (p) =>
                `- ${p.pathOrRoute} [${p.source}] — ~${p.wordCount ?? 0} visible words${
                  p.thin ? ' [THIN < 300 words]' : ''
                }${
                  p.similarTo && p.similarTo.length > 0
                    ? ` [SIMILAR TO: ${p.similarTo.join(', ')}]`
                    : ''
                }`
            )
            .join('\n')
        : '- (no dedicated page files detected — check router definitions in code)',
    ];
    sections.push(pageLines.join('\n'));

    const imageUsages = Array.isArray(pre.imageUsages) ? pre.imageUsages : [];
    if (imageUsages.length > 0) {
      sections.push(
        `All images in ZIP (${imageUsages.length}) with filename search usage:\n${imageUsages
          .map((img) => {
            const dims = img.width && img.height ? `${img.width}x${img.height} px` : 'dimensions unknown';
            const used =
              img.usedIn && img.usedIn.length > 0
                ? `used in: ${img.usedIn.join(', ')}`
                : 'UNUSED (not referenced in any text file)';
            return `- ${img.path} (${img.sizeBytes ?? 0} bytes, ${dims}) -> ${used}`;
          })
          .join('\n')}`
      );
    } else {
      sections.push('All images in ZIP: none found.');
    }

    if (pre.adsenseChecks) {
      const ac = pre.adsenseChecks;
      const htmlSummary = (ac.htmlPagesChecked || [])
        .map(
          (h) =>
            `  - ${h.path}: title=${h.hasTitle ? 'yes' : 'no'}, meta_description=${h.hasDescription ? 'yes' : 'no'}, h1=${h.hasH1 ? 'yes' : 'no'}`
        )
        .join('\n');
      sections.push(
        [
          'Deterministic AdSense Website Checklist (verify against code too):',
          `- About page hint: ${ac.hasAboutPage ? 'found' : 'missing'}`,
          `- Contact page hint: ${ac.hasContactPage ? 'found' : 'missing'}`,
          `- Privacy Policy page hint: ${ac.hasPrivacyPage ? 'found' : 'missing'}`,
          `- Terms page hint: ${ac.hasTermsPage ? 'found' : 'missing'}`,
          `- sitemap.xml: ${ac.hasSitemap ? 'found' : 'missing'}`,
          `- robots.txt: ${ac.hasRobotsTxt ? 'found' : 'missing'}`,
          `- ads.txt: ${ac.hasAdsTxt ? 'found' : 'missing'}`,
          `- Code meta hints: title=${ac.codeMetaHints?.hasTitleTagOrDocTitle ? 'found' : 'missing'}, description=${ac.codeMetaHints?.hasMetaDescription ? 'found' : 'missing'}, h1=${ac.codeMetaHints?.hasHomeH1 ? 'found' : 'missing'}`,
          htmlSummary ? `HTML files meta/H1 check:\n${htmlSummary}` : '',
        ]
          .filter(Boolean)
          .join('\n')
      );
    }
  }

  if (manifest.length > 0) {
    const sortedManifest = manifest
      .slice()
      .sort((a, b) => a.path.localeCompare(b.path, 'en'));
    const manifestLines = sortedManifest.map((m) => {
      const parts = [`${m.path}`, `${m.type}`, `${m.sizeBytes} bytes`];
      if (typeof m.lines === 'number' && typeof m.chars === 'number') {
        parts.push(`${m.lines} lines`, `${m.chars} chars`);
      }
      if (typeof m.width === 'number' && typeof m.height === 'number') {
        parts.push(`${m.width}x${m.height} px`);
      }
      if (m.truncatedMiddle) {
        parts.push('middle omitted (>100k chars)');
      }
      if (m.unreadable) {
        parts.push('unreadable');
      }
      return `- ${parts.join(' | ')}`;
    });
    sections.push(
      `Complete Alphabetical File Manifest (${sortedManifest.length} files total, MUST all appear in section b):\n${manifestLines.join('\n')}`
    );
  }

  return sections;
}

function buildZipBatchPromptBody(body: ZipAnalyzeRequestBody): string | null {
  const safeFiles = sanitizeSafeTextFiles(body.files);
  if (safeFiles.length === 0) return null;

  const sections: string[] = [
    `Archive name: ${typeof body.zipName === 'string' && body.zipName ? body.zipName : 'project.zip'}`,
    `Batch ${body.batchIndex || 1} of ${body.totalBatches || 1}`,
  ];
  if (typeof body.userPrompt === 'string' && body.userPrompt.trim()) {
    sections.push(`User request: ${body.userPrompt.trim()}`);
  }
  sections.push(
    'Files in this batch:\n' +
      safeFiles
        .map((f) => `--- FILE: ${f.path} ---\n${f.content}\n--- END FILE: ${f.path} ---`)
        .join('\n\n')
  );
  return sections.join('\n\n');
}

function buildZipSingleOrCombinePromptBody(body: ZipAnalyzeRequestBody): string | null {
  const isCombine = body.mode === 'combine';
  const safeFiles = isCombine ? [] : sanitizeSafeTextFiles(body.files);
  const batchResults = isCombine && Array.isArray(body.batchResults)
    ? body.batchResults.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];
  const manifest = Array.isArray(body.manifest) ? body.manifest : [];

  if (isCombine && batchResults.length === 0 && manifest.length === 0) {
    return null;
  }
  if (!isCombine && safeFiles.length === 0 && manifest.length === 0) {
    return null;
  }

  const sections: string[] = [
    `Archive name: ${typeof body.zipName === 'string' && body.zipName ? body.zipName : 'project.zip'}`,
  ];
  if (typeof body.userPrompt === 'string' && body.userPrompt.trim()) {
    sections.push(`User request: ${body.userPrompt.trim()}`);
  }

  sections.push(...formatMetadataSections(body));

  if (isCombine && batchResults.length > 0) {
    sections.push(
      `Batch Analysis Findings (${batchResults.length} batches combined):\n` +
        batchResults.map((res, idx) => `=== BATCH ${idx + 1} ===\n${res}`).join('\n\n')
    );
  } else if (safeFiles.length > 0) {
    const totalChars = safeFiles.reduce((acc, f) => acc + f.content.length, 0);
    sections.push(`Total text characters sent: ${totalChars.toLocaleString('en-US')}`);
    sections.push(
      'Project text files:\n' +
        safeFiles
          .map((f) => `--- FILE: ${f.path} ---\n${f.content}\n--- END FILE: ${f.path} ---`)
          .join('\n\n')
    );
  }

  return sections.join('\n\n');
}

function buildZipImageParts(
  images?: ZipImagePayload[]
): Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> {
  if (!Array.isArray(images) || images.length === 0) return [];
  const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
  for (const img of images.slice(0, MAX_ZIP_IMAGES)) {
    if (!img || typeof img.data !== 'string' || !img.data.trim()) continue;
    const mime = typeof img.mimeType === 'string' ? img.mimeType.toLowerCase() : 'image/jpeg';
    if (!ALLOWED_IMAGE_MIMES.has(mime)) continue;
    const dims = img.width && img.height ? ` (${img.width}x${img.height})` : '';
    parts.push({ text: `Image preview: ${img.path}${dims}` });
    parts.push({
      inlineData: {
        mimeType: mime,
        data: img.data,
      },
    });
  }
  return parts;
}

export async function handleChat(req: ApiRequest, res: ServerResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    sendJson(res, 405, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
    return;
  }

  const isAborted = attachAbortWatcher(res);
  const abortCtrl = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      abortCtrl.abort();
    }
  });

  let sseStarted = false;
  let sentAnyChunk = false;
  let chosenModel: ChatModel = DEFAULT_CHAT_MODEL;

  try {
    const body = await readJsonBody<{
      messages?: ChatMessagePayload[];
      defaultLang?: string;
      userProfile?: string;
      model?: string;
    }>(req);
    const { messages, defaultLang, userProfile, model: requestedModel } = body;
    chosenModel = resolveChatModel(requestedModel);

    if (!Array.isArray(messages) || messages.length === 0) {
      sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
      return;
    }

    const ai = getAI();
    const prepared = buildChatContentsFromMessages(messages);
    if (!prepared.ok) {
      sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
      return;
    }
    const { contents } = prepared;

    const systemInstruction = buildSystemInstruction(
      typeof defaultLang === 'string' ? defaultLang : 'auto',
      userProfile
    );

    initSseHeaders(res);
    sseStarted = true;

    await callWithRetry(
      () =>
        runWithLowestThinking(
          async (thinkingLevel) => {
            const stream = await ai.models.generateContentStream({
              model: chosenModel,
              contents,
              config: {
                systemInstruction,
                thinkingConfig: { thinkingLevel },
                abortSignal: abortCtrl.signal,
              },
            });

            for await (const chunk of stream) {
              if (isAborted()) {
                throw new ClientDisconnectedError();
              }
              const chunkText = chunk.text || '';
              if (chunkText) {
                sentAnyChunk = true;
                sendSseEvent(res, 'chunk', { text: chunkText });
              }
            }

            if (!sentAnyChunk) {
              throw new Error('Empty stream response');
            }
          },
          () => !sentAnyChunk && !isAborted()
        ),
      isAborted,
      () => !sentAnyChunk
    );

    if (!isAborted()) {
      sendSseEvent(res, 'done', { ok: true });
      res.end();
    }
  } catch (err) {
    if (err instanceof ClientDisconnectedError || isAborted()) {
      if (!res.writableEnded) res.end();
      return;
    }
    console.error(`[AZIZ AI /api/chat error] (model=${chosenModel}):`, err);
    const mapped = mapErrorToFriendlyResponse(err);
    if (sseStarted) {
      sendSseEvent(res, 'error', {
        error: mapped.error,
        errorCode: mapped.errorCode,
        errorType: mapped.errorType,
      });
      res.end();
    } else {
      sendJson(res, mapped.httpStatus, {
        error: mapped.error,
        errorCode: mapped.errorCode,
        errorType: mapped.errorType,
      });
    }
  }
}

export async function handleAnalyzeZip(req: ApiRequest, res: ServerResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    sendJson(res, 405, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
    return;
  }

  const isAborted = attachAbortWatcher(res);
  let sseStarted = false;
  let sentAnyChunk = false;
  let chosenModel: ChatModel = DEFAULT_CHAT_MODEL;

  try {
    const body = await readJsonBody<ZipAnalyzeRequestBody>(req);
    chosenModel = resolveChatModel(body.model);
    const mode = body.mode === 'batch' || body.mode === 'combine' ? body.mode : 'single';

    const promptBody =
      mode === 'batch'
        ? buildZipBatchPromptBody(body)
        : buildZipSingleOrCombinePromptBody(body);

    if (!promptBody) {
      sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
      return;
    }

    const ai = getAI();

    initSseHeaders(res);
    sseStarted = true;

    const systemInstruction =
      mode === 'batch' ? buildZipBatchSystemInstruction() : buildZipAnalysisSystemInstruction();

    const imageParts = mode === 'batch' ? [] : buildZipImageParts(body.images);
    const contents =
      imageParts.length > 0
        ? [{ role: 'user' as const, parts: [...imageParts, { text: promptBody }] }]
        : promptBody;

    await callWithRetry(
      async () => {
        const stream = await ai.models.generateContentStream({
          model: chosenModel,
          contents,
          config: { systemInstruction },
        });

        for await (const chunk of stream) {
          if (isAborted()) {
            throw new ClientDisconnectedError();
          }
          const chunkText = chunk.text || '';
          if (chunkText) {
            sentAnyChunk = true;
            sendSseEvent(res, 'chunk', { text: chunkText });
          }
        }

        if (!sentAnyChunk) {
          throw new Error('Empty stream response');
        }
      },
      isAborted,
      () => !sentAnyChunk
    );

    if (!isAborted()) {
      sendSseEvent(res, 'done', { ok: true });
      res.end();
    }
  } catch (err) {
    if (err instanceof ClientDisconnectedError || isAborted()) {
      if (!res.writableEnded) res.end();
      return;
    }
    console.error(`[AZIZ AI /api/analyze-zip error] (model=${chosenModel}):`, err);
    const mapped = mapErrorToFriendlyResponse(err);
    if (sseStarted) {
      sendSseEvent(res, 'error', {
        error: mapped.error,
        errorCode: mapped.errorCode,
        errorType: mapped.errorType,
      });
      res.end();
    } else {
      sendJson(res, mapped.httpStatus, {
        error: mapped.error,
        errorCode: mapped.errorCode,
        errorType: mapped.errorType,
      });
    }
  }
}

export async function handleAnalyzeHtml(req: ApiRequest, res: ServerResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    sendJson(res, 405, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
    return;
  }

  const isAborted = attachAbortWatcher(res);
  let sseStarted = false;
  let sentAnyChunk = false;
  let chosenModel: ChatModel = DEFAULT_CHAT_MODEL;

  try {
    const body = await readJsonBody<HtmlAnalyzeRequestBody>(req);
    chosenModel = resolveChatModel(body.model);

    if (typeof body.htmlText !== 'string' || !body.htmlText.trim()) {
      sendJson(res, 400, { error: 'یہ فائل نہیں پڑھی جا سکی۔', errorCode: 'UNREADABLE_FILE' });
      return;
    }

    const fileName =
      typeof body.fileName === 'string' && body.fileName.trim()
        ? body.fileName.trim()
        : 'page.html';
    const rawOriginalChars =
      typeof body.originalChars === 'number' && Number.isFinite(body.originalChars)
        ? body.originalChars
        : body.htmlText.length;
    const htmlSlice = body.htmlText.slice(0, MAX_HTML_ANALYZE_CHARS);
    const truncated = Boolean(body.truncated) || rawOriginalChars > MAX_HTML_ANALYZE_CHARS;

    const { redactedHtml, apiKeyDetected } = redactApiKeysInHtml(htmlSlice);
    const basics = inspectHtmlBasics(redactedHtml);
    const numberedSource = redactedHtml
      .split(/\r?\n/)
      .map((line, idx) => `${idx + 1}: ${line}`)
      .join('\n');

    const promptBody = [
      `HTML File Name: ${fileName}`,
      `Original Length: ${rawOriginalChars} characters`,
      `Sent Length: ${htmlSlice.length} characters`,
      `Truncated (> 300,000 chars): ${truncated ? 'YES — only the first 300,000 characters were sent' : 'NO — complete file sent'}`,
      `Detected API-key-like value automatically redacted before model input: ${apiKeyDetected ? 'YES (NEVER output any key value; only state such a value is present and where)' : 'No pattern matched automatically — still verify manually in <script> / inline code without printing any key value'}`,
      '',
      'Computed HTML quick facts (verify against source below):',
      `- Line count in sent HTML: ${basics.lineCount}`,
      `- <title>: ${basics.title ? JSON.stringify(basics.title) : '(missing)'}`,
      `- <meta name="description">: ${basics.metaDescription ? JSON.stringify(basics.metaDescription) : '(missing)'}`,
      `- <html lang>: ${basics.lang ? JSON.stringify(basics.lang) : '(missing)'}`,
      `- <meta name="viewport">: ${basics.hasViewport ? 'present' : 'missing'}`,
      `- Approximate visible words: ${basics.visibleWordCount}`,
      `- <h1> count: ${basics.h1Count}${basics.firstH1 ? ` (first: ${JSON.stringify(basics.firstH1)})` : ''}`,
      '',
      'Line-numbered HTML source:',
      '```html',
      numberedSource,
      '```',
    ].join('\n');

    const ai = getAI();

    initSseHeaders(res);
    sseStarted = true;

    const systemInstruction = buildHtmlAnalysisSystemInstruction();

    await callWithRetry(
      async () => {
        const stream = await ai.models.generateContentStream({
          model: chosenModel,
          contents: promptBody,
          config: { systemInstruction },
        });

        for await (const chunk of stream) {
          if (isAborted()) {
            throw new ClientDisconnectedError();
          }
          const chunkText = chunk.text || '';
          if (chunkText) {
            sentAnyChunk = true;
            sendSseEvent(res, 'chunk', { text: chunkText });
          }
        }

        if (!sentAnyChunk) {
          throw new Error('Empty stream response');
        }
      },
      isAborted,
      () => !sentAnyChunk
    );

    if (!isAborted()) {
      sendSseEvent(res, 'done', { ok: true });
      res.end();
    }
  } catch (err) {
    if (err instanceof ClientDisconnectedError || isAborted()) {
      if (!res.writableEnded) res.end();
      return;
    }
    console.error(`[AZIZ AI /api/analyze-html error] (model=${chosenModel}):`, err);
    const mapped = mapErrorToFriendlyResponse(err);
    if (sseStarted) {
      sendSseEvent(res, 'error', {
        error: mapped.error,
        errorCode: mapped.errorCode,
        errorType: mapped.errorType,
      });
      res.end();
    } else {
      sendJson(res, mapped.httpStatus, {
        error: mapped.error,
        errorCode: mapped.errorCode,
        errorType: mapped.errorType,
      });
    }
  }
}

export async function handleTranscribe(req: ApiRequest, res: ServerResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    sendJson(res, 405, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
    return;
  }

  const isAborted = attachAbortWatcher(res);
  const abortCtrl = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      abortCtrl.abort();
    }
  });

  try {
    const body = await readJsonBody<{
      audioBase64?: string;
      mimeType?: string;
    }>(req);
    const { audioBase64, mimeType } = body;

    if (!audioBase64 || typeof audioBase64 !== 'string') {
      sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
      return;
    }

    const audioBuffer = Buffer.from(audioBase64, 'base64');
    if (audioBuffer.length === 0 || audioBuffer.length > MAX_AUDIO_BYTES) {
      sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
      return;
    }

    const safeMime =
      typeof mimeType === 'string' && mimeType.startsWith('audio/')
        ? mimeType.split(';')[0].trim().toLowerCase()
        : 'audio/webm';

    const ai = getAI();
    const response = await callModelsWithFallback(
      TRANSCRIBE_MODELS,
      (model) =>
        runWithLowestThinking(
          (thinkingLevel) =>
            ai.models.generateContent({
              model,
              contents: {
                parts: [
                  {
                    inlineData: {
                      mimeType: safeMime,
                      data: audioBase64,
                    },
                  },
                  {
                    text: 'Return only the spoken words as plain text. If no speech is audible, return an empty string.',
                  },
                ],
              },
              config: {
                thinkingConfig: { thinkingLevel },
                abortSignal: abortCtrl.signal,
              },
            }),
          () => !isAborted()
        ),
      isAborted
    );

    sendJson(res, 200, { text: (response.text || '').trim() });
  } catch (err) {
    if (err instanceof ClientDisconnectedError || isAborted()) return;
    console.error('[AZIZ AI /api/transcribe error]:', err);
    const mapped = mapErrorToFriendlyResponse(err);
    sendJson(res, mapped.httpStatus, {
      error: mapped.error,
      errorCode: mapped.errorCode,
      errorType: mapped.errorType,
    });
  }
}

export async function handleTts(req: ApiRequest, res: ServerResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    sendJson(res, 405, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
    return;
  }

  const isAborted = attachAbortWatcher(res);
  try {
    const body = await readJsonBody<{ text?: string }>(req);
    const cleanText = typeof body.text === 'string' ? body.text.trim() : '';

    if (!cleanText) {
      sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
      return;
    }

    const ai = getAI();
    const response = await callModelsWithFallback(
      TTS_MODELS,
      (model) =>
        ai.models.generateContent({
          model,
          contents: [{ role: 'user', parts: [{ text: cleanText }] }],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: 'Kore' },
              },
            },
          },
        }),
      isAborted
    );

    const part = response.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
    const base64Audio = part?.inlineData?.data;
    const rawMime = part?.inlineData?.mimeType || 'audio/L16;rate=24000';

    if (!base64Audio) {
      sendJson(res, 502, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
      return;
    }

    const rawBuf = Buffer.from(base64Audio, 'base64');
    const isRiffWav =
      rawBuf.length >= 12 &&
      rawBuf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      rawBuf.subarray(8, 12).toString('ascii') === 'WAVE';

    if (isRiffWav) {
      sendJson(res, 200, { audioBase64: base64Audio, mimeType: 'audio/wav' });
      return;
    }

    if (
      rawMime.includes('mp3') ||
      rawMime.includes('mpeg') ||
      rawMime.includes('ogg') ||
      rawMime.includes('webm')
    ) {
      sendJson(res, 200, { audioBase64: base64Audio, mimeType: rawMime.split(';')[0] });
      return;
    }

    const rateMatch = rawMime.match(/rate=(\d+)/i);
    const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
    const wavBuf = pcmToWavBuffer(rawBuf, sampleRate, 1, 16);

    sendJson(res, 200, {
      audioBase64: wavBuf.toString('base64'),
      mimeType: 'audio/wav',
    });
  } catch (err) {
    if (err instanceof ClientDisconnectedError || isAborted()) return;
    console.error('[AZIZ AI /api/tts error]:', err);
    const mapped = mapErrorToFriendlyResponse(err);
    sendJson(res, mapped.httpStatus, {
      error: mapped.error,
      errorCode: mapped.errorCode,
      errorType: mapped.errorType,
    });
  }
}

interface ReadBookRequestBody {
  pdfBase64?: string;
  fileName?: string;
  model?: string;
}

export async function handleReadBook(req: ApiRequest, res: ServerResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    sendJson(res, 405, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
    return;
  }

  const isAborted = attachAbortWatcher(res);
  let tempFilePath: string | null = null;
  let geminiFile: any = null;

  try {
    const body = await readJsonBody<ReadBookRequestBody>(req);
    const { pdfBase64, fileName: rawFileName, model: requestedModel } = body;
    const chosenModel = resolveChatModel(requestedModel);

    if (!pdfBase64 || typeof pdfBase64 !== 'string') {
      sendJson(res, 400, { error: 'یہ کتاب نہیں پڑھی جا سکی۔ دوسری فائل آزمائیں۔', errorCode: 'INVALID_BOOK' });
      return;
    }

    const pdfBuffer = Buffer.from(pdfBase64, 'base64');
    if (pdfBuffer.length === 0 || pdfBuffer.length > 20 * 1024 * 1024) {
      sendJson(res, 400, { error: 'کتاب کا سائز 20 MB سے زیادہ نہیں ہونا چاہیے۔', errorCode: 'BOOK_TOO_LARGE' });
      return;
    }

    const fileName = (rawFileName || 'book.pdf').replace(/[\r\n\0]/g, '').slice(0, 120);
    tempFilePath = path.resolve(os.tmpdir(), `aziz-pdf-${crypto.randomUUID()}.pdf`);
    await fs.promises.writeFile(tempFilePath, pdfBuffer);

    const ai = getAI();
    const uploadPath = tempFilePath;
    geminiFile = await callWithRetry(
      () =>
        ai.files.upload({
          file: uploadPath,
          config: {
            mimeType: 'application/pdf',
            displayName: fileName,
          },
        }),
      isAborted
    );

    if (!geminiFile?.name || !geminiFile?.uri) {
      throw new Error('Failed to upload PDF to Gemini Files API');
    }

    let fileState = geminiFile.state;
    let attempts = 0;
    while (fileState !== 'ACTIVE' && attempts < 30) {
      if (isAborted()) throw new ClientDisconnectedError();
      await sleep(2000, isAborted);
      const info = await ai.files.get({ name: geminiFile.name });
      fileState = info.state;
      if (fileState === 'FAILED') {
        throw new Error('Gemini file processing failed');
      }
      attempts++;
    }

    const promptText = `Analyze this PDF book comprehensively. Return ONLY a valid JSON object (no markdown, no backticks, raw JSON string) with this exact structure:
{
  "title": "Book title",
  "language": "english" or "urdu",
  "table_of_contents": [{"chapter": "Chapter name", "page_from": 1, "page_to": 10}],
  "main_topics": ["Topic 1", ... up to 10 items in book order],
  "pages": [
    {
      "page_from": 1,
      "page_to": 10,
      "note": "Summary note of under 80 words covering this ~10-page range."
    }
  ]
}
Cover the entire book page by page ranges of about 10 pages. Page numbers follow PDF page order.`;

    const response = await callWithRetry(
      () =>
        ai.models.generateContent({
          model: chosenModel,
          contents: [
            createPartFromUri(geminiFile.uri, 'application/pdf'),
            { text: promptText },
          ],
        }),
      isAborted
    );

    const rawText = (response.text || '').trim();
    const jsonStr = rawText.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/, '').trim();

    let bookData: any;
    try {
      bookData = JSON.parse(jsonStr);
    } catch {
      const match = jsonStr.match(/\{[\s\S]*\}/);
      if (match) {
        bookData = JSON.parse(match[0]);
      } else {
        throw new Error('Invalid JSON returned by model');
      }
    }

    const bookId = `book_${crypto.randomUUID()}`;
    const fullBookRecord = {
      id: bookId,
      title: typeof bookData.title === 'string' ? bookData.title : fileName,
      language: typeof bookData.language === 'string' ? bookData.language : 'urdu',
      table_of_contents: Array.isArray(bookData.table_of_contents) ? bookData.table_of_contents : [],
      main_topics: Array.isArray(bookData.main_topics) ? bookData.main_topics : [],
      pages: Array.isArray(bookData.pages) ? bookData.pages : [],
      date: Date.now(),
      geminiFileUri: geminiFile.uri,
      geminiFileName: geminiFile.name,
    };

    const blobPath = `books/${bookId}.json`;
    let savedToBlob = false;
    try {
      const { put } = await import('@vercel/blob');
      if (process.env.BLOB_READ_WRITE_TOKEN) {
        await put(blobPath, JSON.stringify(fullBookRecord), {
          access: 'private',
          addRandomSuffix: false,
          contentType: 'application/json',
        });
        savedToBlob = true;
      }
    } catch (blobErr) {
      console.warn('[AZIZ AI] Vercel blob storage skipped/failed, using local fallback:', blobErr);
    }

    if (!savedToBlob) {
      const fallbackDir = path.resolve(os.tmpdir(), 'aziz-books');
      await fs.promises.mkdir(fallbackDir, { recursive: true }).catch(() => {});
      await fs.promises.writeFile(path.join(fallbackDir, `${bookId}.json`), JSON.stringify(fullBookRecord), 'utf8');
    }

    sendJson(res, 200, {
      bookId,
      title: fullBookRecord.title,
      summary: {
        id: bookId,
        title: fullBookRecord.title,
        date: fullBookRecord.date,
      },
      message: 'کتاب پڑھ لی گئی ہے۔ اب آپ اس کے بارے میں پوچھ سکتے ہیں۔',
    });
  } catch (err) {
    if (err instanceof ClientDisconnectedError || isAborted()) {
      if (!res.writableEnded) res.end();
      return;
    }
    console.error('[AZIZ AI /api/read-book error]:', err);
    sendJson(res, 400, {
      error: 'یہ کتاب نہیں پڑھی جا سکی۔ دوسری فائل آزمائیں۔',
      errorCode: 'BOOK_READ_FAILED',
    });
  } finally {
    if (tempFilePath) {
      await fs.promises.unlink(tempFilePath).catch(() => {});
    }
  }
}

interface BookChatRequestBody {
  bookId?: string;
  userPrompt?: string;
  model?: string;
  history?: Array<{ role: 'user' | 'bot'; text: string }>;
}

export async function handleBookChat(req: ApiRequest, res: ServerResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    sendJson(res, 405, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
    return;
  }

  const isAborted = attachAbortWatcher(res);
  const abortCtrl = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abortCtrl.abort();
  });

  let sseStarted = false;
  let sentAnyChunk = false;
  let chosenModel: ChatModel = DEFAULT_CHAT_MODEL;

  try {
    const body = await readJsonBody<BookChatRequestBody>(req);
    const { bookId, userPrompt, model: requestedModel, history } = body;
    chosenModel = resolveChatModel(requestedModel);

    if (!bookId || typeof bookId !== 'string' || !userPrompt || typeof userPrompt !== 'string') {
      sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
      return;
    }

    let bookData: any = null;
    try {
      const { head } = await import('@vercel/blob');
      const blobPath = `books/${bookId}.json`;
      const info = await head(blobPath);
      if (info?.url) {
        const resp = await fetch(info.url);
        if (resp.ok) {
          bookData = await resp.json();
        }
      }
    } catch {
      try {
        const fallbackPath = path.resolve(os.tmpdir(), 'aziz-books', `${bookId}.json`);
        const raw = await fs.promises.readFile(fallbackPath, 'utf8');
        bookData = JSON.parse(raw);
      } catch (e) {
        console.error('[AZIZ AI] Failed to load book data:', e);
      }
    }

    if (!bookData) {
      sendJson(res, 404, { error: 'کتاب کا ریکارڈ نہیں ملا۔', errorCode: 'BOOK_NOT_FOUND' });
      return;
    }

    const promptLower = userPrompt.toLowerCase();
    const pages = Array.isArray(bookData.pages) ? bookData.pages : [];
    let selectedPages = pages.slice(0, 15);
    const pageNumMatch = userPrompt.match(/(?:صفحہ|page)\s*(\d+)(?:\s*(?:سے|to|-)\s*(\d+))?/i);
    if (pageNumMatch) {
      const p1 = Number(pageNumMatch[1]);
      const p2 = pageNumMatch[2] ? Number(pageNumMatch[2]) : p1;
      selectedPages = pages.filter((p: any) => p.page_to >= p1 && p.page_from <= p2);
      if (selectedPages.length === 0) selectedPages = pages.slice(0, 15);
    } else {
      const matched = pages.filter((p: any) => {
        const note = String(p.note || '').toLowerCase();
        return promptLower.split(' ').some((w) => w.length > 3 && note.includes(w));
      });
      if (matched.length > 0) {
        selectedPages = matched.slice(0, 15);
      }
    }

    const contextContext = [
      `Book Title: ${bookData.title}`,
      `Table of Contents: ${JSON.stringify(bookData.table_of_contents)}`,
      `Main Topics: ${JSON.stringify(bookData.main_topics)}`,
      `Relevant Page Notes:\n${selectedPages.map((p: any) => `[Pages ${p.page_from}-${p.page_to}]: ${p.note}`).join('\n')}`,
    ].join('\n\n');

    const systemInstruction = [
      'You are AZIZ AI, a knowledgeable, kind, and precise book reader assistant.',
      'Rules for answering:',
      '1. Answer strictly and only from the provided book context and page notes. If the answer is not in them, say so in one line.',
      '2. Kinds of request:',
      '   - "یہ کیا ہے / مشکل کیا ہے / یہ کیسے کرنا ہے / یہ کیا کہا جا رہا ہے": explain in simple words, 3 to 6 lines, with one small example if helpful.',
      '   - "کتاب کا خلاصہ": what the book is about, who it helps and how, in under 8 lines.',
      '   - "مین ٹاپکس" or "اس میں کیا کیا ہے": the main topics, one line each, in book order.',
      '   - "صفحہ X سے Y تک بتاؤ": the page notes for that range, with one heading per page or range.',
      '   - Translation: when asked to translate a page range into English or Urdu, provide the translation as plain text with no code block.',
      '3. Accuracy: never invent page numbers, quotes, or facts. When a quote or number matters, state once that the user should check the original page.',
      '4. Answer in Urdu by default, unless the user asks for another language in chat. Keep answers short.',
    ].join('\n');

    const chatContents: ChatTurn[] = [];
    if (Array.isArray(history)) {
      for (const h of history.slice(-6)) {
        chatContents.push({
          role: h.role === 'bot' ? 'model' : 'user',
          parts: [{ text: h.text }],
        });
      }
    }
    chatContents.push({
      role: 'user',
      parts: [{ text: `${contextContext}\n\nUser Question: ${userPrompt}` }],
    });

    const ai = getAI();
    initSseHeaders(res);
    sseStarted = true;

    await callWithRetry(
      () =>
        runWithLowestThinking(async (thinkingLevel) => {
          const stream = await ai.models.generateContentStream({
            model: chosenModel,
            contents: chatContents,
            config: {
              systemInstruction,
              thinkingConfig: { thinkingLevel },
              abortSignal: abortCtrl.signal,
            },
          });

          for await (const chunk of stream) {
            if (isAborted()) throw new ClientDisconnectedError();
            const chunkText = chunk.text || '';
            if (chunkText) {
              sentAnyChunk = true;
              sendSseEvent(res, 'chunk', { text: chunkText });
            }
          }
          if (!sentAnyChunk) throw new Error('Empty stream response');
        }),
      isAborted,
      () => !sentAnyChunk
    );

    if (!isAborted()) {
      sendSseEvent(res, 'done', { ok: true });
      res.end();
    }
  } catch (err) {
    if (err instanceof ClientDisconnectedError || isAborted()) {
      if (!res.writableEnded) res.end();
      return;
    }
    console.error('[AZIZ AI /api/book-chat error]:', err);
    const mapped = mapErrorToFriendlyResponse(err);
    if (sseStarted) {
      sendSseEvent(res, 'error', {
        error: mapped.error,
        errorCode: mapped.errorCode,
        errorType: mapped.errorType,
      });
      res.end();
    } else {
      sendJson(res, mapped.httpStatus, {
        error: mapped.error,
        errorCode: mapped.errorCode,
        errorType: mapped.errorType,
      });
    }
  }
}

