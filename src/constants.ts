export const DAILY_LIMIT_ENABLED = false;
export const DAILY_LIMIT = 20;
export const MAX_SAVED_CHATS = 50;
export const MAX_FILE_BYTES = 12 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
export const MAX_ZIP_BYTES = 60 * 1024 * 1024;
export const MAX_HTML_BYTES = 2 * 1024 * 1024;
export const MAX_BOOK_BYTES = 20 * 1024 * 1024;
export const MAX_HTML_ANALYZE_CHARS = 300_000;
export const MAX_IMAGES_PER_MSG = 20;
export const MAX_VIDEOS_PER_MSG = 10;
export const MAX_IMAGE_SIDE = 1600;
export const IMAGE_JPEG_QUALITY = 0.85;
export const MAX_ZIP_TEXT_CHARS = 800_000;
export const MAX_ZIP_FILE_CHARS = 100_000;
export const ZIP_FILE_HEAD_CHARS = 60_000;
export const ZIP_FILE_TAIL_CHARS = 10_000;
export const MAX_ZIP_BATCH_CHARS = 800_000;
export const MAX_ZIP_IMAGES = 12;
export const ZIP_IMAGE_MAX_SIDE = 768;
export const ZIP_IMAGE_JPEG_QUALITY = 0.8;
export const MAX_USER_PROFILE_CHARS = 3000;
export const MAX_CONTEXT_MESSAGES = 12;
export const TRANSCRIBE_TIMEOUT_MS = 15_000;
export const CHAT_MODELS = [
  'gemini-3.5-flash',
  'gemini-3.8-flash',
  'gemini-3.1-flash-lite',
] as const;
export type ChatModel = (typeof CHAT_MODELS)[number];
export const DEFAULT_CHAT_MODEL: ChatModel = 'gemini-3.5-flash';
export const RTL = /[\u0600-\u06FF]/;

export const FRIENDLY_ERRORS = {
  OVERLOADED:
    'ابھی سرور پر رش ہے۔ Settings میں دوسرا ماڈل چن کر دیکھیں یا تھوڑی دیر بعد دوبارہ کوشش کریں۔',
  MODEL_NOT_FOUND: 'یہ AI ماڈل فی الحال دستیاب نہیں۔ Settings میں کوئی دوسرا ماڈل چنیں۔',
  AUTH_ERROR: 'API key درست نہیں ہے یا اس کی اجازت نہیں ہے۔',
  NETWORK_ERROR: 'انٹرنیٹ کنکشن چیک کریں اور دوبارہ کوشش کریں۔',
  TRANSCRIBE_TIMEOUT: 'آواز لکھنے میں دیر ہو رہی ہے۔ دوبارہ کوشش کریں۔',
  UNKNOWN: 'کچھ مسئلہ ہو گیا۔ دوبارہ کوشش کریں۔',
} as const;

export const LANGS: ReadonlyArray<readonly [string, string]> = [
  ['auto', 'Auto (same as my message)'],
  ['ur', 'Urdu'],
  ['hi', 'Hindi'],
  ['en', 'English'],
  ['zh', 'Chinese'],
];

export const PAGES: Record<string, readonly [string, string]> = {
  images: ['Image analysis', 'Upload an image and ask AZIZ to explain, describe, or analyze it.'],
  video: ['Video analysis', 'Choose a video and ask AZIZ to summarize or analyze its content.'],
  coding: ['AI coding', 'Ask AZIZ to write code, explain code, or help find and fix errors.'],
  explore: ['Explore AI', 'Discover ways to use AZIZ for learning, writing, research, creativity, and coding.'],
  help: ['Help and support', 'Find help and learn how to use AZIZ.'],
};
