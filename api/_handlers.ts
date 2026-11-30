import crypto from 'crypto';
import fs from 'fs';
import type { IncomingMessage, ServerResponse } from 'http';
import os from 'os';
import path from 'path';
import { GoogleGenAI, createPartFromUri } from '@google/genai';

export const MODELS = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'] as const;
export const TTS_MODELS = ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts'] as const;
const RETRY_DELAYS_MS = [1000, 2000];
const RETRYABLE_STATUSES = new Set([503, 429]);

export const URDU_ERRORS = {
  OVERLOADED: 'ابھی سرور پر رش ہے۔ تھوڑی دیر بعد دوبارہ کوشش کریں۔',
  MODEL_NOT_FOUND: 'یہ AI ماڈل فی الحال دستیاب نہیں۔',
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
const MAX_ZIP_TEXT_CHARS = 200_000;
const MAX_USER_PROFILE_CHARS = 2000;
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

function sendSseEvent(res: ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function initSseHeaders(res: ServerResponse): void {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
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
    'Accuracy and formatting rules:',
    '- If you are unsure about something or do not have enough information, say clearly that you do not know.',
    '- Never invent or guess URLs or links.',
    '- Use bold text, lists, headings, and code blocks when helpful to keep answers clear and easy to read.',
    'Understanding the user:',
    '- Read the whole message first. Answer what the user actually asked, not a related topic.',
    "- If the message is unclear, or you do not understand the problem, ask ONE short question in the user's language. Do not guess, and do not write a long answer based on a guess.",
    '- Ask at most one question per reply. Do not repeat a question the user has already answered in this chat.',
    '- When the user reports a problem with this app, first ask which button or screen is involved and what happens, before suggesting any fix.',
    '- Never suggest a feature that the app already has. The app already has: Copy and Listen under each reply, voice input (microphone), file and ZIP attachment, ZIP code analysis, projects, chat history, a daily message limit, and settings. Do not ask the user to add these again.',
    '- Keep answers short by default: 3 to 6 lines, or a short list. Give more detail only when the user asks for it.',
    '- If you are not sure, say so in one line. Do not invent facts or links.',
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
    '3. **چھوڑی گئی فائلیں (Files Skipped)**: List the skipped folders/files, mention any `.env` files that exist (confirming their contents were never read), list any files left out due to the 200,000-character limit, and explain why.',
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

export async function handleChat(req: ApiRequest, res: ServerResponse): Promise<void> {
  if (req.method && req.method !== 'POST') {
    sendJson(res, 405, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
    return;
  }

  const isAborted = attachAbortWatcher(res);
  let sseStarted = false;
  let sentAnyChunk = false;

  try {
    const body = await readJsonBody<{
      messages?: ChatMessagePayload[];
      defaultLang?: string;
      userProfile?: string;
    }>(req);
    const { messages, defaultLang, userProfile } = body;

    if (!Array.isArray(messages) || messages.length === 0) {
      sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
      return;
    }

    const ai = getAI();
    type ChatPart =
      | { text: string }
      | { inlineData: { mimeType: string; data: string } }
      | ReturnType<typeof createPartFromUri>;

    const contents: Array<{
      role: 'user' | 'model';
      parts: ChatPart[];
    }> = [];

    for (const msg of messages) {
      if (!msg || typeof msg.role !== 'string' || msg.isError) continue;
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
            sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
            return;
          }
          videoCount++;
          if (videoCount > MAX_VIDEOS_PER_MSG) {
            sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
            return;
          }
          parts.push(createPartFromUri(att.fileUri, mimeType));
          continue;
        }

        if (typeof att.data === 'string' && att.data.length > 0) {
          if (!isAllowedAttachmentMime(mimeType)) {
            sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
            return;
          }
          const decoded = Buffer.from(att.data, 'base64');
          if (ALLOWED_IMAGE_MIMES.has(mimeType)) {
            imageCount++;
            if (imageCount > MAX_IMAGES_PER_MSG || decoded.length > MAX_IMAGE_BYTES) {
              sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
              return;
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
              sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
              return;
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
      sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
      return;
    }

    const systemInstruction = buildSystemInstruction(
      typeof defaultLang === 'string' ? defaultLang : 'auto',
      userProfile
    );

    initSseHeaders(res);
    sseStarted = true;

    await callModelsWithFallback(
      MODELS,
      async (model) => {
        const stream = await ai.models.generateContentStream({
          model,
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
    console.error('[AZIZ AI /api/chat error]:', err);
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

  try {
    const body = await readJsonBody<{
      zipName?: string;
      userPrompt?: string;
      files?: ZipFilePayload[];
      envFiles?: string[];
      skippedItems?: SkippedItemPayload[];
      omittedFiles?: string[];
    }>(req);
    const { zipName, userPrompt, files, envFiles, skippedItems, omittedFiles } = body;

    if (!Array.isArray(files) || files.length === 0) {
      sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
      return;
    }

    const ai = getAI();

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
      sendJson(res, 400, { error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
      return;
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
    ];
    if (typeof userPrompt === 'string' && userPrompt.trim()) {
      promptSections.push(`User request: ${userPrompt.trim()}`);
    }
    if (safeEnvFiles.length > 0) {
      promptSections.push(
        `.env files present (contents NOT read): ${safeEnvFiles.join(', ')}`
      );
    }
    if (safeOmitted.length > 0) {
      promptSections.push(
        `Files left out due to 200,000 character limit (${safeOmitted.length}): ${safeOmitted.join(', ')}`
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

    initSseHeaders(res);
    sseStarted = true;

    const systemInstruction = buildZipAnalysisSystemInstruction();
    const promptBody = promptSections.join('\n\n');

    await callModelsWithFallback(
      MODELS,
      async (model) => {
        const stream = await ai.models.generateContentStream({
          model,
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
    console.error('[AZIZ AI /api/analyze-zip error]:', err);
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
        ? mimeType.split(';')[0]
        : 'audio/webm';

    const ai = getAI();
    const response = await callModelsWithFallback(
      MODELS,
      (model) =>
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
                text: 'Transcribe the spoken audio accurately into plain text in its original language. Return only the transcribed words without extra commentary or formatting. If no speech is audible, return an empty string.',
              },
            ],
          },
        }),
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
