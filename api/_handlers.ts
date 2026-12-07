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
const MAX_ZIP_TEXT_CHARS = 300_000;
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
}

interface SkippedItemPayload {
  path: string;
  reason: string;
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
  ];

  const cleanProfile =
    typeof userProfile === 'string' ? userProfile.trim().slice(0, MAX_USER_PROFILE_CHARS) : '';
  if (cleanProfile) {
    lines.push('', 'User profile:', cleanProfile);
  }

  return lines.join('\n');
}

function buildZipAnalysisSystemInstruction(): string {
  return [
    'You are a careful senior software developer reviewing an uploaded project archive (read-only analysis).',
    'Never modify or rewrite the project directly; provide only an accurate, evidence-based review.',
    'Check the provided files carefully for:',
    '- Secrets, especially API keys or credentials written directly in the code',
    '- Old, deprecated, or unavailable model names or API names',
    '- Bugs that can crash the app or cause a blank screen',
    '- Missing error handling for API calls, microphone, speech/TTS, file reading, and localStorage/storage',
    '- Security problems and bad practices',
    '- Things that make chat slow',
    "- Problems that break this app's features (chat, microphone, Listen, attachments, projects, daily limit, settings)",
    'Honesty rule:',
    '- Never invent a problem or guess code you cannot see. If you are unsure about something or a file was skipped/left out, state clearly that you are unsure.',
    'Language and formatting rules:',
    '- Write the entire report in simple, clear Urdu.',
    '- Keep all file names, API names, and model names in English (e.g., `src/App.tsx`, `gemini-4-hydrogen`).',
    '- For every problem found, clearly give: (1) the problem, (2) the file name, (3) why it matters, and (4) how to fix it in simple words. If the fix is small, show only the changed lines in a small code block.',
    'Required report structure (follow these exact 4 sections in order):',
    '1. **خلاصہ (Summary)**: A short summary of what the project does and its overall health (3 to 4 lines).',
    '2. **مسائل (Problems)**: Grouped under **High**, **Medium**, and **Low** headings. (If a severity level has no issues found, state clearly that none were found.)',
    '3. **چھوڑی گئی فائلیں (Files Skipped)**: State the total number of characters sent (from "Total characters sent"), list the skipped folders/files, mention any `.env` files that exist (confirming their contents were never read), list any files left out due to the 300,000-character limit, and explain why.',
    '4. **اگلا قدم (Recommended Next Step)**: One clear recommended next step.',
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

function buildZipPromptBody(payload: {
  zipName?: string;
  userPrompt?: string;
  files?: ZipFilePayload[];
  envFiles?: string[];
  skippedItems?: SkippedItemPayload[];
  omittedFiles?: string[];
}): string | null {
  const { zipName, userPrompt, files, envFiles, skippedItems, omittedFiles } = payload;
  if (!Array.isArray(files) || files.length === 0) {
    return null;
  }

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
    if (totalChars + f.content.length > MAX_ZIP_TEXT_CHARS + 2000) break;
    totalChars += f.content.length;
    safeFiles.push({ path: normalizedPath, content: f.content });
  }

  if (safeFiles.length === 0) {
    return null;
  }

  const safeEnvFiles = Array.isArray(envFiles)
    ? Array.from(new Set(envFiles.filter((x): x is string => typeof x === 'string')))
    : [];
  const safeSkipped = Array.isArray(skippedItems)
    ? skippedItems
        .filter(
          (x): x is SkippedItemPayload =>
            Boolean(x) && typeof x.path === 'string' && typeof x.reason === 'string'
        )
        .slice(0, 200)
    : [];
  const safeOmitted = Array.isArray(omittedFiles)
    ? Array.from(new Set(omittedFiles.filter((x): x is string => typeof x === 'string'))).slice(
        0,
        200
      )
    : [];

  const promptSections: string[] = [
    `Archive name: ${typeof zipName === 'string' && zipName ? zipName : 'project.zip'}`,
    `Total characters sent: ${totalChars.toLocaleString('en-US')} (limit: 300,000)`,
  ];
  if (typeof userPrompt === 'string' && userPrompt.trim()) {
    promptSections.push(`User request: ${userPrompt.trim()}`);
  }
  if (safeEnvFiles.length > 0) {
    promptSections.push(`.env files present (contents NOT read): ${safeEnvFiles.join(', ')}`);
  }
  if (safeOmitted.length > 0) {
    promptSections.push(
      `Files left out due to 300,000 character limit (${safeOmitted.length}): ${safeOmitted.join(', ')}`
    );
  }
  if (safeSkipped.length > 0) {
    promptSections.push(
      `Skipped folders/files:\n${safeSkipped.map((s) => `- ${s.path} (${s.reason})`).join('\n')}`
    );
  }

  promptSections.push(
    'Project files:\n' +
      safeFiles
        .map((f) => `--- FILE: ${f.path} ---\n${f.content}\n--- END FILE: ${f.path} ---`)
        .join('\n\n')
  );

  return promptSections.join('\n\n');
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
    const body = await readJsonBody<{
      zipName?: string;
      userPrompt?: string;
      files?: ZipFilePayload[];
      envFiles?: string[];
      skippedItems?: SkippedItemPayload[];
      omittedFiles?: string[];
      model?: string;
    }>(req);

    chosenModel = resolveChatModel(body.model);
    const promptBody = buildZipPromptBody(body);
    if (!promptBody) {
      sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
      return;
    }

    const ai = getAI();

    initSseHeaders(res);
    sseStarted = true;

    const systemInstruction = buildZipAnalysisSystemInstruction();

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
