import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, createPartFromUri } from '@google/genai';

const MODELS = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'];
const TTS_MODELS = ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts'];
const RETRY_DELAYS_MS = [1000, 2000];
const RETRYABLE_STATUSES = new Set([503, 429, 500]);

const URDU_ERRORS = {
  OVERLOADED: 'ابھی سرور پر رش ہے۔ تھوڑی دیر بعد دوبارہ کوشش کریں۔',
  MODEL_NOT_FOUND: 'یہ AI ماڈل فی الحال دستیاب نہیں۔ براہ کرم ایپ کی سیٹنگ چیک کریں۔',
  AUTH_ERROR: 'API key درست نہیں ہے یا اس کی اجازت نہیں ہے۔',
  NETWORK_ERROR: 'انٹرنیٹ کنکشن چیک کریں اور دوبارہ کوشش کریں۔',
  UNKNOWN: 'کچھ مسئلہ ہو گیا۔ دوبارہ کوشش کریں۔',
} as const;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const MAX_ATTACHMENT_BYTES = 12 * 1024 * 1024;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_IMAGES_PER_MSG = 20;
const MAX_VIDEOS_PER_MSG = 10;
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_ZIP_TEXT_CHARS = 200_000;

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
} {
  if (err instanceof MissingApiKeyError) {
    return { httpStatus: 403, error: URDU_ERRORS.AUTH_ERROR, errorCode: 'AUTH_ERROR' };
  }

  const status = extractStatusCode(err);
  if (status === 503 || status === 429) {
    return { httpStatus: status, error: URDU_ERRORS.OVERLOADED, errorCode: 'OVERLOADED' };
  }
  if (status === 404) {
    return { httpStatus: 404, error: URDU_ERRORS.MODEL_NOT_FOUND, errorCode: 'MODEL_NOT_FOUND' };
  }
  if (status === 400 || status === 403) {
    return { httpStatus: status, error: URDU_ERRORS.AUTH_ERROR, errorCode: 'AUTH_ERROR' };
  }
  if (isNetworkError(err)) {
    return { httpStatus: 503, error: URDU_ERRORS.NETWORK_ERROR, errorCode: 'NETWORK_ERROR' };
  }
  return {
    httpStatus: status && status >= 400 && status < 600 ? status : 500,
    error: URDU_ERRORS.UNKNOWN,
    errorCode: 'UNKNOWN',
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
      if (err instanceof ClientDisconnectedError) {
        throw err;
      }
      lastError = err;
      const status = extractStatusCode(err);
      const hasNextModel = i < models.length - 1;
      const shouldFallback =
        status === 404 || (status !== null && RETRYABLE_STATUSES.has(status));
      if (canFallback() && shouldFallback && hasNextModel) {
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

function sendSseEvent(res: Response, event: string, data: unknown): void {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function initSseHeaders(res: Response): void {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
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

function pcmToWavBuffer(pcmBuffer: Buffer, sampleRate = 24000, channels = 1, bitsPerSample = 16): Buffer {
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

function buildSystemInstruction(defaultLang: string): string {
  const defaultLanguageName = LANG_NAMES[defaultLang] || 'Auto';
  const defaultRule =
    defaultLang && defaultLang !== 'auto'
      ? `The user's default reply language setting is ${defaultLanguageName}. Unless the user explicitly asks for or names a different language in the chat, reply in ${defaultLanguageName}.`
      : 'No fixed default language is selected. If the user does not name a specific language, reply in the same language the user wrote their message in.';

  return [
    'You are AZIZ AI, a helpful, honest, and clear assistant.',
    'Language rules:',
    '- Always reply in the language the user asks for in the chat (such as Urdu, Hindi, English, Chinese, Arabic, or any other language). A language requested in the chat always overrides the default setting.',
    `- ${defaultRule}`,
    'Accuracy and formatting rules:',
    '- If you are unsure about something or do not have enough information, say clearly that you do not know.',
    '- Never invent or guess URLs or links.',
    '- Use bold text, lists, headings, and code blocks when helpful to keep answers clear and easy to read.',
  ].join('\n');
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

function attachAbortWatcher(res: Response): () => boolean {
  let aborted = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      aborted = true;
    }
  });
  return () => aborted;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '60mb' }));

  app.post('/api/upload-video', async (req: Request, res: Response) => {
    const isAborted = attachAbortWatcher(res);
    let tempFilePath: string | null = null;

    try {
      const contentType = String(req.headers['content-type'] || '')
        .split(';')[0]
        .trim()
        .toLowerCase();
      if (!ALLOWED_VIDEO_MIMES.has(contentType)) {
        res.status(400).json({ error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
        return;
      }

      const contentLengthHeader = Number(req.headers['content-length'] || 0);
      if (Number.isFinite(contentLengthHeader) && contentLengthHeader > MAX_VIDEO_BYTES) {
        res.status(400).json({
          error: 'ویڈیو کا سائز 100 MB سے زیادہ نہیں ہونا چاہیے۔',
          errorCode: 'VIDEO_TOO_LARGE',
        });
        return;
      }

      const rawHeaderName = String(req.headers['x-file-name'] || '');
      let displayName = 'video';
      if (rawHeaderName) {
        try {
          displayName = decodeURIComponent(rawHeaderName).replace(/[\r\n\0]/g, '').slice(0, 120) || 'video';
        } catch {
          displayName = 'video';
        }
      }

      const ext = VIDEO_EXT_BY_MIME[contentType] || '.mp4';
      const candidatePath = path.resolve(os.tmpdir(), `aziz-video-${crypto.randomUUID()}${ext}`);
      const resolvedTmpDir = path.resolve(os.tmpdir());
      if (!candidatePath.startsWith(resolvedTmpDir + path.sep)) {
        res.status(400).json({ error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
        return;
      }
      tempFilePath = candidatePath;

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

      res.json({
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
      if (err instanceof Error && err.message === 'VIDEO_TOO_LARGE') {
        res.status(400).json({
          error: 'ویڈیو کا سائز 100 MB سے زیادہ نہیں ہونا چاہیے۔',
          errorCode: 'VIDEO_TOO_LARGE',
        });
        return;
      }
      const mapped = mapErrorToFriendlyResponse(err);
      res.status(mapped.httpStatus).json({ error: mapped.error, errorCode: mapped.errorCode });
    } finally {
      if (tempFilePath) {
        await fs.promises.unlink(tempFilePath).catch(() => {});
      }
    }
  });

  app.post('/api/video-status', async (req: Request, res: Response) => {
    const isAborted = attachAbortWatcher(res);
    try {
      const { name } = req.body as { name?: string };
      if (typeof name !== 'string' || !GEMINI_FILE_NAME_RE.test(name)) {
        res.status(400).json({ error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
        return;
      }

      const ai = getAI();
      const fileInfo = await callWithRetry(() => ai.files.get({ name }), isAborted);

      res.json({
        name: fileInfo.name,
        uri: fileInfo.uri,
        mimeType: fileInfo.mimeType,
        state: fileInfo.state || 'PROCESSING',
        expirationTime: fileInfo.expirationTime,
        error: fileInfo.error?.message,
      });
    } catch (err) {
      if (err instanceof ClientDisconnectedError || isAborted()) return;
      const mapped = mapErrorToFriendlyResponse(err);
      res.status(mapped.httpStatus).json({ error: mapped.error, errorCode: mapped.errorCode });
    }
  });

  app.post('/api/chat', async (req: Request, res: Response) => {
    const isAborted = attachAbortWatcher(res);
    let sseStarted = false;
    let sentAnyChunk = false;

    try {
      const { messages, defaultLang } = req.body as {
        messages?: ChatMessagePayload[];
        defaultLang?: string;
      };

      if (!Array.isArray(messages) || messages.length === 0) {
        res.status(400).json({ error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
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
              res.status(400).json({ error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
              return;
            }
            videoCount++;
            if (videoCount > MAX_VIDEOS_PER_MSG) {
              res.status(400).json({ error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
              return;
            }
            parts.push(createPartFromUri(att.fileUri, mimeType));
            continue;
          }

          if (typeof att.data === 'string' && att.data.length > 0) {
            if (!isAllowedAttachmentMime(mimeType)) {
              res.status(400).json({ error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
              return;
            }
            const decoded = Buffer.from(att.data, 'base64');
            if (ALLOWED_IMAGE_MIMES.has(mimeType)) {
              imageCount++;
              if (imageCount > MAX_IMAGES_PER_MSG || decoded.length > MAX_IMAGE_BYTES) {
                res.status(400).json({ error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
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
                res.status(400).json({ error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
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
        res.status(400).json({ error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
        return;
      }

      const systemInstruction = buildSystemInstruction(
        typeof defaultLang === 'string' ? defaultLang : 'auto'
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
      const mapped = mapErrorToFriendlyResponse(err);
      if (sseStarted) {
        sendSseEvent(res, 'error', { error: mapped.error, errorCode: mapped.errorCode });
        res.end();
      } else {
        res.status(mapped.httpStatus).json({ error: mapped.error, errorCode: mapped.errorCode });
      }
    }
  });

  app.post('/api/analyze-zip', async (req: Request, res: Response) => {
    const isAborted = attachAbortWatcher(res);
    let sseStarted = false;
    let sentAnyChunk = false;

    try {
      const { zipName, userPrompt, files, envFiles, skippedItems, omittedFiles } = req.body as {
        zipName?: string;
        userPrompt?: string;
        files?: ZipFilePayload[];
        envFiles?: string[];
        skippedItems?: SkippedItemPayload[];
        omittedFiles?: string[];
      };

      if (!Array.isArray(files) || files.length === 0) {
        res.status(400).json({ error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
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
        res.status(400).json({ error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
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
      const mapped = mapErrorToFriendlyResponse(err);
      if (sseStarted) {
        sendSseEvent(res, 'error', { error: mapped.error, errorCode: mapped.errorCode });
        res.end();
      } else {
        res.status(mapped.httpStatus).json({ error: mapped.error, errorCode: mapped.errorCode });
      }
    }
  });

  app.post('/api/transcribe', async (req: Request, res: Response) => {
    const isAborted = attachAbortWatcher(res);
    try {
      const { audioBase64, mimeType } = req.body as {
        audioBase64?: string;
        mimeType?: string;
      };

      if (!audioBase64 || typeof audioBase64 !== 'string') {
        res.status(400).json({ error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
        return;
      }

      const audioBuffer = Buffer.from(audioBase64, 'base64');
      if (audioBuffer.length === 0 || audioBuffer.length > MAX_AUDIO_BYTES) {
        res.status(400).json({ error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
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

      res.json({ text: (response.text || '').trim() });
    } catch (err) {
      if (err instanceof ClientDisconnectedError || isAborted()) return;
      const mapped = mapErrorToFriendlyResponse(err);
      res.status(mapped.httpStatus).json({ error: mapped.error, errorCode: mapped.errorCode });
    }
  });

  app.post('/api/tts', async (req: Request, res: Response) => {
    const isAborted = attachAbortWatcher(res);
    try {
      const { text } = req.body as { text?: string };
      const cleanText = typeof text === 'string' ? text.trim() : '';

      if (!cleanText) {
        res.status(400).json({ error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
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
        res.status(502).json({ error: URDU_ERRORS.UNKNOWN, errorCode: 'UNKNOWN' });
        return;
      }

      const rawBuf = Buffer.from(base64Audio, 'base64');
      const isRiffWav =
        rawBuf.length >= 12 &&
        rawBuf.subarray(0, 4).toString('ascii') === 'RIFF' &&
        rawBuf.subarray(8, 12).toString('ascii') === 'WAVE';

      if (isRiffWav) {
        res.json({ audioBase64: base64Audio, mimeType: 'audio/wav' });
        return;
      }

      if (
        rawMime.includes('mp3') ||
        rawMime.includes('mpeg') ||
        rawMime.includes('ogg') ||
        rawMime.includes('webm')
      ) {
        res.json({ audioBase64: base64Audio, mimeType: rawMime.split(';')[0] });
        return;
      }

      const rateMatch = rawMime.match(/rate=(\d+)/i);
      const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
      const wavBuf = pcmToWavBuffer(rawBuf, sampleRate, 1, 16);

      res.json({
        audioBase64: wavBuf.toString('base64'),
        mimeType: 'audio/wav',
      });
    } catch (err) {
      if (err instanceof ClientDisconnectedError || isAborted()) return;
      const mapped = mapErrorToFriendlyResponse(err);
      res.status(mapped.httpStatus).json({ error: mapped.error, errorCode: mapped.errorCode });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`AZIZ AI server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
