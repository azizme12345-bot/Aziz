import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FormattedText } from './components/FormattedText';
import { Icon } from './components/Icons';
import {
  CHAT_MODELS,
  DAILY_LIMIT,
  DAILY_LIMIT_ENABLED,
  FRIENDLY_ERRORS,
  IMAGE_JPEG_QUALITY,
  LANGS,
  MAX_FILE_BYTES,
  MAX_HTML_ANALYZE_CHARS,
  MAX_HTML_BYTES,
  MAX_IMAGES_PER_MSG,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_SIDE,
  MAX_CONTEXT_MESSAGES,
  MAX_SAVED_CHATS,
  MAX_USER_PROFILE_CHARS,
  MAX_VIDEOS_PER_MSG,
  MAX_VIDEO_BYTES,
  MAX_ZIP_BYTES,
  PAGES,
  type ChatModel,
} from './constants';
import type {
  Attachment,
  ChatMessage,
  HomeChat,
  Prefs,
  Project,
  ViewType,
} from './types';
import {
  clearSavedChats,
  dirOf,
  getMessagesLeft,
  incrementUsage,
  kv,
  loadChatModel,
  loadLastOpen,
  loadSavedChats,
  loadSavedProjects,
  loadUserProfile,
  saveChatModel,
  saveChatsSafe,
  saveLastOpen,
  saveProjectsSafe,
  saveUserProfile,
  uid,
} from './utils/storage';
import { extractZipInBrowser } from './utils/zipAnalyzer';
import { usePWAInstall } from './hooks/usePWAInstall';

const TEXT_EXTENSIONS = new Set([
  'txt',
  'md',
  'markdown',
  'csv',
  'json',
  'js',
  'jsx',
  'ts',
  'tsx',
  'py',
  'html',
  'htm',
  'css',
  'xml',
  'yaml',
  'yml',
  'log',
]);

const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp']);
const IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const VIDEO_EXT_TO_MIME: Record<string, string> = {
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
};
const ALLOWED_VIDEO_MIMES = new Set(['video/mp4', 'video/quicktime', 'video/webm']);

const KNOWN_URDU_ERRORS = new Set<string>(Object.values(FRIENDLY_ERRORS));

interface ApiErrorPayload {
  error?: string;
  errorCode?: string;
  errorType?: string;
}

interface SpeechRecognitionResultItem {
  readonly transcript: string;
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: SpeechRecognitionResultItem;
}

interface SpeechRecognitionEventLike extends Event {
  readonly resultIndex: number;
  readonly results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike extends Event {
  readonly error: string;
}

interface SpeechRecognitionLike extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as Window & {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

function resolveSpeechLang(prefLang: string): string {
  if (prefLang === 'ur') return 'ur-PK';
  if (prefLang === 'hi') return 'hi-IN';
  if (prefLang === 'en') return 'en-US';
  if (prefLang === 'zh') return 'zh-CN';
  const navLang = typeof navigator !== 'undefined' ? (navigator.language || '').toLowerCase() : '';
  if (navLang.startsWith('hi')) return 'hi-IN';
  if (navLang.startsWith('zh')) return 'zh-CN';
  if (navLang.startsWith('ar')) return 'ar-SA';
  return 'ur-PK';
}

function sanitizeExportFileName(title: string): string {
  const cleaned = title
    .replace(/[<>:"/\\|?*\u0000-\u001F]+/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return cleaned || 'aziz-ai-chat';
}

async function safeReadJson<T>(res: Response): Promise<T | null> {
  try {
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const raw = await res.text();
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (!contentType.includes('json') && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      return null;
    }
    return JSON.parse(trimmed) as T;
  } catch {
    return null;
  }
}

function mapErrorTypeToUrdu(codeOrType?: string): string | null {
  if (!codeOrType) return null;
  if (codeOrType === 'RATE_LIMIT' || codeOrType === 'OVERLOADED') {
    return FRIENDLY_ERRORS.OVERLOADED;
  }
  if (codeOrType === 'MODEL_NOT_FOUND') {
    return FRIENDLY_ERRORS.MODEL_NOT_FOUND;
  }
  if (codeOrType === 'AUTH_ERROR') {
    return FRIENDLY_ERRORS.AUTH_ERROR;
  }
  if (codeOrType === 'NETWORK_ERROR') {
    return FRIENDLY_ERRORS.NETWORK_ERROR;
  }
  if (codeOrType === 'INTERNAL_ERROR' || codeOrType === 'UNKNOWN') {
    return FRIENDLY_ERRORS.UNKNOWN;
  }
  return null;
}

function resolveClientErrorMessage(
  res?: Response | null,
  data?: ApiErrorPayload | null,
  err?: unknown
): string {
  if (data?.errorCode === 'UNREADABLE_FILE') {
    return 'یہ فائل نہیں پڑھی جا سکی۔';
  }
  const fromType = mapErrorTypeToUrdu(data?.errorType) || mapErrorTypeToUrdu(data?.errorCode);
  if (fromType) return fromType;

  if (data?.error && KNOWN_URDU_ERRORS.has(data.error)) {
    return data.error;
  }
  if (res) {
    if (res.status === 503 || res.status === 429) return FRIENDLY_ERRORS.OVERLOADED;
    if (res.status === 404) return FRIENDLY_ERRORS.MODEL_NOT_FOUND;
    if (res.status === 400 || res.status === 403) return FRIENDLY_ERRORS.AUTH_ERROR;
    return FRIENDLY_ERRORS.UNKNOWN;
  }
  if (err) {
    return FRIENDLY_ERRORS.NETWORK_ERROR;
  }
  return FRIENDLY_ERRORS.UNKNOWN;
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback to hidden textarea + execCommand
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    const copied = document.execCommand('copy');
    document.body.removeChild(textarea);
    return Boolean(copied);
  } catch {
    return false;
  }
}

function isZipFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  return (
    lower.endsWith('.zip') ||
    file.type === 'application/zip' ||
    file.type === 'application/x-zip-compressed'
  );
}

type ClassifiedFile =
  | { kind: 'zip'; mimeType: string }
  | { kind: 'image'; mimeType: string }
  | { kind: 'video'; mimeType: string }
  | { kind: 'document'; mimeType: string; isHtml?: boolean }
  | { kind: 'unsupported'; reason: string };

function classifySelectedFile(file: File): ClassifiedFile {
  if (isZipFile(file)) {
    return { kind: 'zip', mimeType: file.type || 'application/zip' };
  }

  const ext = file.name.split('.').pop()?.toLowerCase() || '';
  const type = (file.type || '').toLowerCase();

  if (IMAGE_MIMES.has(type) || IMAGE_EXTENSIONS.has(ext)) {
    return {
      kind: 'image',
      mimeType: type && IMAGE_MIMES.has(type) ? type : ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg',
    };
  }

  if (ALLOWED_VIDEO_MIMES.has(type) || ext in VIDEO_EXT_TO_MIME) {
    return {
      kind: 'video',
      mimeType: ALLOWED_VIDEO_MIMES.has(type) ? type : VIDEO_EXT_TO_MIME[ext] || 'video/mp4',
    };
  }

  if (type === 'application/pdf' || ext === 'pdf') {
    return { kind: 'document', mimeType: 'application/pdf' };
  }

  if (ext === 'html' || ext === 'htm' || type === 'text/html') {
    return { kind: 'document', mimeType: 'text/html', isHtml: true };
  }

  if (
    type.startsWith('text/') ||
    type === 'application/json' ||
    type === 'application/javascript' ||
    type === 'application/xml' ||
    TEXT_EXTENSIONS.has(ext)
  ) {
    return {
      kind: 'document',
      mimeType: type && (type.startsWith('text/') || type.startsWith('application/')) ? type : 'text/plain',
    };
  }

  if (type.startsWith('image/')) {
    return { kind: 'unsupported', reason: 'صرف JPG، PNG اور WebP تصاویر قبول کی جاتی ہیں۔' };
  }
  if (type.startsWith('video/')) {
    return { kind: 'unsupported', reason: 'صرف MP4، MOV اور WebM ویڈیوز قبول کی جاتی ہیں۔' };
  }

  return {
    kind: 'unsupported',
    reason: 'صرف تصاویر، ویڈیوز، PDF، ٹیکسٹ اور ZIP فائلیں سپورٹ ہیں۔',
  };
}

async function resizeImageToJpegBase64(file: File): Promise<{ data: string; size: number }> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to load image'));
      el.src = objectUrl;
    });

    let width = img.naturalWidth || img.width;
    let height = img.naturalHeight || img.height;
    if (!width || !height) {
      throw new Error('Invalid image dimensions');
    }

    if (width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE) {
      if (width >= height) {
        height = Math.max(1, Math.round((height * MAX_IMAGE_SIDE) / width));
        width = MAX_IMAGE_SIDE;
      } else {
        width = Math.max(1, Math.round((width * MAX_IMAGE_SIDE) / height));
        height = MAX_IMAGE_SIDE;
      }
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas not available');
    }
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    const dataUrl = canvas.toDataURL('image/jpeg', IMAGE_JPEG_QUALITY);
    const comma = dataUrl.indexOf(',');
    const data = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
    const size = Math.floor((data.length * 3) / 4);
    return { data, size };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== 'string') {
        reject(new Error('Failed to read file as text'));
        return;
      }
      resolve(reader.result);
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsText(file, 'utf-8');
  });
}

function decodeBase64Utf8(b64: string): string | null {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2).replace(/\.?0+$/, '')} MB`;
}

async function runZipBatchSse(body: string, signal: AbortSignal): Promise<string> {
  const res = await fetch('/api/analyze-zip', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body,
  });

  if (!res.ok) {
    const errData = await safeReadJson<ApiErrorPayload>(res);
    throw new Error(resolveClientErrorMessage(res, errData, null));
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!res.body || contentType.includes('application/json')) {
    const jsonFallback = await safeReadJson<ApiErrorPayload>(res);
    throw new Error(resolveClientErrorMessage(res, jsonFallback, null));
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  let text = '';
  let terminalError: string | null = null;

  const processBlock = (block: string) => {
    const lines = block.split('\n');
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const rawLine of lines) {
      const line = rawLine.trimEnd();
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    let parsed: (ApiErrorPayload & { text?: string }) | null = null;
    try {
      parsed = JSON.parse(dataLines.join('\n')) as ApiErrorPayload & { text?: string };
    } catch {
      return;
    }
    if (eventName === 'chunk' && typeof parsed?.text === 'string') {
      text += parsed.text;
    } else if (eventName === 'error') {
      terminalError = resolveClientErrorMessage(res, parsed, null);
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (done) break;
    sseBuffer += decoder.decode(value, { stream: true });
    let sepIdx = sseBuffer.indexOf('\n\n');
    while (sepIdx !== -1) {
      const block = sseBuffer.slice(0, sepIdx);
      sseBuffer = sseBuffer.slice(sepIdx + 2);
      processBlock(block);
      sepIdx = sseBuffer.indexOf('\n\n');
    }
  }

  sseBuffer += decoder.decode();
  if (sseBuffer.trim()) {
    processBlock(sseBuffer);
  }

  if (terminalError) {
    throw new Error(terminalError);
  }
  if (!text.trim()) {
    throw new Error(FRIENDLY_ERRORS.UNKNOWN);
  }
  return text.trim();
}

function getInitialSessionState() {
  const projects = loadSavedProjects();
  const homeChats = loadSavedChats();
  const lastOpen = loadLastOpen();

  if (
    lastOpen?.view === 'project' &&
    lastOpen.id &&
    projects.some((p) => p.id === lastOpen.id)
  ) {
    return {
      projects,
      homeChats,
      activeHomeId: null as string | null,
      view: 'project' as ViewType,
      arg: lastOpen.id as string | null,
    };
  }

  if (
    lastOpen?.view === 'home' &&
    lastOpen.id &&
    homeChats.some((c) => c.id === lastOpen.id)
  ) {
    return {
      projects,
      homeChats,
      activeHomeId: lastOpen.id as string | null,
      view: 'home' as ViewType,
      arg: null as string | null,
    };
  }

  return {
    projects,
    homeChats,
    activeHomeId: null as string | null,
    view: 'home' as ViewType,
    arg: null as string | null,
  };
}

export default function App() {
  const [initialState] = useState(getInitialSessionState);
  const [prefs, setPrefs] = useState<Prefs>(() =>
    kv.get<Prefs>('aziz-prefs', { lang: 'auto', theme: 'light' })
  );
  const [chatModel, setChatModel] = useState<ChatModel>(() => loadChatModel());
  const [projects, setProjects] = useState<Project[]>(initialState.projects);
  const [homeChats, setHomeChats] = useState<HomeChat[]>(initialState.homeChats);
  const [activeHomeId, setActiveHomeId] = useState<string | null>(initialState.activeHomeId);
  const [view, setView] = useState<ViewType>(initialState.view);
  const [arg, setArg] = useState<string | null>(initialState.arg);

  const [inputText, setInputText] = useState('');
  const [pendingAttachments, setPendingAttachments] = useState<Attachment[]>([]);
  const [isPreparingFiles, setIsPreparingFiles] = useState(false);
  const [attMenuOpen, setAttMenuOpen] = useState(false);
  const [previewAtt, setPreviewAtt] = useState<Attachment | null>(null);
  const [viewingHtmlAtt, setViewingHtmlAtt] = useState<Attachment | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [activeBookId, setActiveBookId] = useState<string | null>(null);
  const [activeBookTitle, setActiveBookTitle] = useState<string | null>(null);
  const [savedBooks, setSavedBooks] = useState<Array<{ id: string; title: string; date: number }>>(() => {
    try {
      const raw = localStorage.getItem('aziz_books');
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  });
  const [isReadingBook, setIsReadingBook] = useState(false);
  const [messagesLeft, setMessagesLeft] = useState<number>(() => getMessagesLeft());

  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);

  const [toastMsg, setToastMsg] = useState('');
  const [toastVisible, setToastVisible] = useState(false);

  const [projectNameInput, setProjectNameInput] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [reactions, setReactions] = useState<Record<string, 'like' | 'dislike'>>({});
  const [speakingMsgId, setSpeakingMsgId] = useState<string | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [chatSearch, setChatSearch] = useState('');
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [userProfile, setUserProfile] = useState<string>(() => loadUserProfile());
  const [profileDraft, setProfileDraft] = useState<string>(() => loadUserProfile());
  const { isInstallable, isInstalled, isIOS, installApp } = usePWAInstall();

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const editTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const filesInputRef = useRef<HTMLInputElement | null>(null);
  const attMenuRef = useRef<HTMLDivElement | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const previewUrlsRef = useRef<Set<string>>(new Set());
  const toastTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const activeAbortRef = useRef<AbortController | null>(null);
  const activeStreamCleanupRef = useRef<(() => void) | null>(null);
  const activeStreamStopKeepRef = useRef<(() => void) | null>(null);
  const pendingAttachmentsRef = useRef<Attachment[]>([]);
  pendingAttachmentsRef.current = pendingAttachments;
  const currentViewingRef = useRef<{
    view: ViewType;
    activeHomeId: string | null;
    arg: string | null;
  }>({ view, activeHomeId, arg });
  currentViewingRef.current = { view, activeHomeId, arg };

  const speechRecRef = useRef<SpeechRecognitionLike | null>(null);
  const speechBaseTextRef = useRef('');
  const inputTextRef = useRef(inputText);
  inputTextRef.current = inputText;

  const ttsAbortRef = useRef<AbortController | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const ttsGenRef = useRef(0);

  const isNarrow = () => window.matchMedia('(max-width:800px)').matches;
  const isDesktopPointer = () => window.matchMedia('(hover:hover) and (pointer:fine)').matches;

  const hideToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToastVisible(false);
  }, []);

  const toast = useCallback((msg: string, persistent = false, durationMs = 2200) => {
    setToastMsg(msg);
    setToastVisible(true);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    if (!persistent) {
      toastTimerRef.current = window.setTimeout(() => {
        setToastVisible(false);
        toastTimerRef.current = null;
      }, durationMs);
    }
  }, []);

  const scrollDown = useCallback(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const growTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = prefs.theme;
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', prefs.theme === 'dark' ? '#1f1f23' : '#ffffff');
    }
  }, [prefs.theme]);

  useEffect(() => {
    growTextarea();
  }, [inputText, growTextarea]);

  useEffect(() => {
    window.requestAnimationFrame(scrollDown);
  }, [scrollDown]);

  useEffect(() => {
    if (view === 'home') {
      saveLastOpen({ view: 'home', id: activeHomeId });
    } else if (view === 'project' && arg) {
      saveLastOpen({ view: 'project', id: arg });
    }
  }, [view, arg, activeHomeId]);

  const stopAudio = useCallback(() => {
    ttsGenRef.current += 1;
    if (ttsAbortRef.current) {
      ttsAbortRef.current.abort();
      ttsAbortRef.current = null;
    }
    if (audioElRef.current) {
      audioElRef.current.pause();
      audioElRef.current.src = '';
      audioElRef.current = null;
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
    try {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    } catch {
      // Ignore speechSynthesis cancel errors
    }
    setSpeakingMsgId(null);
  }, []);

  const stopSpeechRecognition = useCallback((abort = false) => {
    const rec = speechRecRef.current;
    speechRecRef.current = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        if (abort) {
          rec.abort();
        } else {
          rec.stop();
        }
      } catch {
        // Ignore speech recognition stop errors
      }
    }
    setIsRecording(false);
  }, []);

  const stopActiveStreams = useCallback(() => {
    activeStreamStopKeepRef.current = null;
    if (activeAbortRef.current) {
      activeAbortRef.current.abort();
      activeAbortRef.current = null;
    }
    if (activeStreamCleanupRef.current) {
      activeStreamCleanupRef.current();
      activeStreamCleanupRef.current = null;
    }
    setIsBusy(false);
  }, []);

  const handleStopGenerating = useCallback(() => {
    if (activeStreamStopKeepRef.current) {
      activeStreamStopKeepRef.current();
      return;
    }
    stopActiveStreams();
  }, [stopActiveStreams]);

  const revokePreviewUrl = useCallback((url?: string) => {
    if (!url) return;
    if (previewUrlsRef.current.has(url)) {
      previewUrlsRef.current.delete(url);
    }
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore URL revocation errors
    }
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      stopActiveStreams();
      stopAudio();
      stopSpeechRecognition(true);
      previewUrlsRef.current.forEach((url) => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore URL revocation errors
        }
      });
      previewUrlsRef.current.clear();
    };
  }, [stopActiveStreams, stopAudio, stopSpeechRecognition]);

  const activeProject = view === 'project' ? projects.find((p) => p.id === arg) || null : null;
  const activeHomeChat = activeHomeId ? homeChats.find((c) => c.id === activeHomeId) || null : null;
  const activeMsgs: ChatMessage[] =
    view === 'project' ? activeProject?.msgs || [] : activeHomeChat?.msgs || [];

  const isChatView = view === 'home' || view === 'project';
  const isCurrentChatBusy = isBusy;

  useEffect(() => {
    if (!attMenuOpen) return;
    const handleOutside = (event: PointerEvent) => {
      if (attMenuRef.current && !attMenuRef.current.contains(event.target as Node)) {
        setAttMenuOpen(false);
      }
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setAttMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('pointerdown', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [attMenuOpen]);

  useEffect(() => {
    if (isCurrentChatBusy || isPreparingFiles || !isChatView) {
      setAttMenuOpen(false);
    }
  }, [isCurrentChatBusy, isPreparingFiles, isChatView]);

  useEffect(() => {
    if (!previewAtt) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPreviewAtt(null);
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [previewAtt]);

  useEffect(() => {
    if (!exportMenuOpen) return;
    const handleOutside = (event: PointerEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(event.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setExportMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('pointerdown', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [exportMenuOpen]);

  useEffect(() => {
    if (!viewingHtmlAtt) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setViewingHtmlAtt(null);
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [viewingHtmlAtt]);

  const navigate = useCallback(
    (nextView: ViewType, nextArg: string | null = null) => {
      stopAudio();
      setExportMenuOpen(false);
      setEditingMsgId(null);
      setEditingText('');
      if (nextView === 'project' && nextArg && !projects.some((p) => p.id === nextArg)) {
        setView('projects');
        setArg(null);
      } else {
        setView(nextView);
        setArg(nextArg);
      }
      setMobileOpen(false);
      window.requestAnimationFrame(() => {
        if (nextView === 'home' || nextView === 'project') {
          scrollDown();
        } else if (scrollRef.current) {
          scrollRef.current.scrollTop = 0;
        }
      });
    },
    [projects, scrollDown, stopAudio]
  );

  const scrollDownIfViewing = useCallback(
    (targetView: 'home' | 'project', targetId: string) => {
      const cur = currentViewingRef.current;
      if (
        (targetView === 'home' && cur.view === 'home' && cur.activeHomeId === targetId) ||
        (targetView === 'project' && cur.view === 'project' && cur.arg === targetId)
      ) {
        scrollDown();
      }
    },
    [scrollDown]
  );

  const updateActiveMessages = useCallback(
    (
      targetView: 'home' | 'project',
      targetId: string,
      updater: (msgs: ChatMessage[]) => ChatMessage[],
      persist = false,
      fallbackTitle?: string
    ) => {
      if (targetView === 'project') {
        setProjects((prev) => {
          const next = prev.map((p) => (p.id === targetId ? { ...p, msgs: updater(p.msgs) } : p));
          if (persist) {
            saveProjectsSafe(next);
          }
          return next;
        });
      } else {
        setHomeChats((prev) => {
          const exists = prev.some((c) => c.id === targetId);
          let next = exists
            ? prev.map((c) =>
                c.id === targetId
                  ? {
                      ...c,
                      msgs: updater(c.msgs),
                      time: persist ? Date.now() : c.time,
                    }
                  : c
              )
            : [
                {
                  id: targetId,
                  title: fallbackTitle || 'New chat',
                  msgs: updater([]),
                  time: Date.now(),
                },
                ...prev,
              ];
          if (persist) {
            next = [...next].sort((a, b) => b.time - a.time).slice(0, MAX_SAVED_CHATS);
            saveChatsSafe(next);
          }
          return next;
        });
      }
    },
    []
  );

  const appendErrorToChat = useCallback(
    (errorText: string) => {
      const botErr: ChatMessage = {
        id: uid(),
        role: 'bot',
        text: errorText,
        done: true,
        isError: true,
      };
      if (view === 'project' && arg) {
        updateActiveMessages('project', arg, (msgs) => [...msgs, botErr], true);
      } else if (view === 'home') {
        if (activeHomeId) {
          updateActiveMessages('home', activeHomeId, (msgs) => [...msgs, botErr], true);
        } else {
          const newId = uid();
          setActiveHomeId(newId);
          setHomeChats((prev) => {
            const next = [
              { id: newId, title: errorText.slice(0, 40), msgs: [botErr], time: Date.now() },
              ...prev,
            ].slice(0, MAX_SAVED_CHATS);
            saveChatsSafe(next);
            return next;
          });
        }
      } else {
        toast(errorText);
      }
      window.requestAnimationFrame(scrollDown);
    },
    [activeHomeId, arg, scrollDown, toast, updateActiveMessages, view]
  );

  const streamSseRequest = useCallback(
    async (opts: {
      url: string;
      body: string;
      targetView: 'home' | 'project';
      targetId: string;
      botId: string;
      chatTitle?: string;
      restoreOnFail?: ChatMessage[];
      controller: AbortController;
    }) => {
      let disposed = false;
      let finalized = false;
      let rawPending = '';
      const wordQueue: string[] = [];
      let shownText = '';
      let streamTerminal: { status: 'done' | 'error'; error?: string } | null = null;
      let wordTimer: number | null = null;

      const upsertBotMessage = (msgs: ChatMessage[], botMsg: ChatMessage): ChatMessage[] => {
        const exists = msgs.some((m) => m.id === opts.botId);
        if (exists) {
          return msgs.map((m) => (m.id === opts.botId ? botMsg : m));
        }
        return [...msgs, botMsg];
      };

      const pushRawText = (deltaText: string) => {
        rawPending += deltaText;
        while (true) {
          const match = rawPending.match(/^(\S+\s+|\s+)/);
          if (!match) {
            if (!shownText && wordQueue.length === 0 && rawPending.trim().length > 0) {
              wordQueue.push(rawPending);
              rawPending = '';
            } else if (rawPending.length > 60) {
              wordQueue.push(rawPending);
              rawPending = '';
            }
            break;
          }
          wordQueue.push(match[0]);
          rawPending = rawPending.slice(match[0].length);
        }
      };

      const stopRevealTimer = () => {
        if (wordTimer !== null) {
          window.clearInterval(wordTimer);
          wordTimer = null;
        }
      };

      const cleanup = () => {
        if (disposed) return;
        disposed = true;
        stopRevealTimer();
        if (activeStreamStopKeepRef.current === stopKeepPartial) {
          activeStreamStopKeepRef.current = null;
        }
        if (activeStreamCleanupRef.current === cleanup) {
          activeStreamCleanupRef.current = null;
        }
        if (activeAbortRef.current === opts.controller) {
          activeAbortRef.current = null;
        }
        setIsBusy(false);
      };

      const stopKeepPartial = () => {
        if (finalized) return;
        finalized = true;
        const partialClean = shownText.trimStart();
        cleanup();
        opts.controller.abort();
        if (partialClean) {
          updateActiveMessages(
            opts.targetView,
            opts.targetId,
            (msgs) =>
              upsertBotMessage(msgs, {
                id: opts.botId,
                role: 'bot',
                text: partialClean,
                done: true,
                isError: false,
                statusNote: undefined,
              }),
            true,
            opts.chatTitle
          );
        } else if (opts.restoreOnFail && opts.restoreOnFail.length > 0) {
          updateActiveMessages(opts.targetView, opts.targetId, (msgs) => {
            const out: ChatMessage[] = [];
            for (const m of msgs) {
              if (m.id === opts.botId) {
                out.push(...opts.restoreOnFail!);
              } else {
                out.push(m);
              }
            }
            return out;
          });
        } else {
          updateActiveMessages(opts.targetView, opts.targetId, (msgs) =>
            msgs.filter((m) => m.id !== opts.botId)
          );
        }
      };

      activeStreamStopKeepRef.current = stopKeepPartial;
      activeStreamCleanupRef.current = cleanup;

      const finalizeDone = (finalText: string) => {
        if (finalized) return;
        finalized = true;
        cleanup();
        incrementUsage();
        setMessagesLeft(getMessagesLeft());
        updateActiveMessages(
          opts.targetView,
          opts.targetId,
          (msgs) =>
            upsertBotMessage(msgs, {
              id: opts.botId,
              role: 'bot',
              text: finalText,
              done: true,
              isError: false,
              statusNote: undefined,
            }),
          true,
          opts.chatTitle
        );
        window.requestAnimationFrame(() => scrollDownIfViewing(opts.targetView, opts.targetId));
      };

      const finalizeError = (partialText: string, friendlyErr: string) => {
        if (finalized) return;
        finalized = true;
        cleanup();

        if (opts.restoreOnFail && opts.restoreOnFail.length > 0 && !partialText) {
          const errBot: ChatMessage = {
            id: uid(),
            role: 'bot',
            text: friendlyErr,
            done: true,
            isError: true,
          };
          updateActiveMessages(
            opts.targetView,
            opts.targetId,
            (msgs) => {
              const out: ChatMessage[] = [];
              let replaced = false;
              for (const m of msgs) {
                if (m.id === opts.botId) {
                  out.push(...opts.restoreOnFail!, errBot);
                  replaced = true;
                } else {
                  out.push(m);
                }
              }
              return replaced ? out : [...msgs, ...opts.restoreOnFail!, errBot];
            },
            true,
            opts.chatTitle
          );
        } else if (partialText) {
          const errBot: ChatMessage = {
            id: uid(),
            role: 'bot',
            text: friendlyErr,
            done: true,
            isError: true,
          };
          updateActiveMessages(
            opts.targetView,
            opts.targetId,
            (msgs) => [
              ...upsertBotMessage(msgs, {
                id: opts.botId,
                role: 'bot',
                text: partialText,
                done: true,
                statusNote: undefined,
              }),
              errBot,
            ],
            true,
            opts.chatTitle
          );
        } else {
          updateActiveMessages(
            opts.targetView,
            opts.targetId,
            (msgs) =>
              upsertBotMessage(msgs, {
                id: opts.botId,
                role: 'bot',
                text: friendlyErr,
                done: true,
                isError: true,
                statusNote: undefined,
              }),
            true,
            opts.chatTitle
          );
        }
        window.requestAnimationFrame(() => scrollDownIfViewing(opts.targetView, opts.targetId));
      };

      const startRevealLoop = () => {
        if (wordTimer !== null) return;
        wordTimer = window.setInterval(() => {
          if (disposed || finalized) return;
          if (wordQueue.length > 0) {
            const takeCount = wordQueue.length > 40 ? 4 : wordQueue.length > 15 ? 2 : 1;
            for (let i = 0; i < takeCount && wordQueue.length > 0; i++) {
              shownText += wordQueue.shift() || '';
            }
            const displayText = shownText.trimStart();
            if (displayText) {
              updateActiveMessages(
                opts.targetView,
                opts.targetId,
                (msgs) =>
                  upsertBotMessage(msgs, {
                    id: opts.botId,
                    role: 'bot',
                    text: displayText,
                    done: false,
                    statusNote: undefined,
                  }),
                false,
                opts.chatTitle
              );
              scrollDownIfViewing(opts.targetView, opts.targetId);
            }
          } else if (streamTerminal) {
            if (rawPending) {
              shownText += rawPending;
              rawPending = '';
            }
            const finalClean = shownText.trimStart();
            if (streamTerminal.status === 'done') {
              if (finalClean) {
                finalizeDone(finalClean);
              } else {
                finalizeError('', FRIENDLY_ERRORS.UNKNOWN);
              }
            } else {
              finalizeError(finalClean, streamTerminal.error || FRIENDLY_ERRORS.UNKNOWN);
            }
          }
        }, 20);
      };

      try {
        const res = await fetch(opts.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: opts.controller.signal,
          body: opts.body,
        });

        if (opts.controller.signal.aborted || disposed) return;

        if (!res.ok) {
          const errData = await safeReadJson<ApiErrorPayload>(res);
          const friendlyErr = resolveClientErrorMessage(res, errData, null);
          finalizeError('', friendlyErr);
          return;
        }

        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        if (!res.body || contentType.includes('application/json')) {
          const jsonFallback = await safeReadJson<ApiErrorPayload>(res);
          finalizeError('', resolveClientErrorMessage(res, jsonFallback, null));
          return;
        }

        startRevealLoop();

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let sseBuffer = '';

        const handleSseBlock = (block: string) => {
          const lines = block.split('\n');
          let eventName = 'message';
          const dataLines: string[] = [];

          for (const rawLine of lines) {
            const line = rawLine.trimEnd();
            if (!line || line.startsWith(':')) continue;
            if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart());
            }
          }

          if (dataLines.length === 0) return;
          const rawData = dataLines.join('\n');
          let parsed: (ApiErrorPayload & { text?: string; ok?: boolean }) | null = null;
          try {
            parsed = JSON.parse(rawData) as ApiErrorPayload & { text?: string; ok?: boolean };
          } catch {
            return;
          }

          if (eventName === 'chunk') {
            if (typeof parsed?.text === 'string' && parsed.text.length > 0) {
              pushRawText(parsed.text);
            }
          } else if (eventName === 'done') {
            if (rawPending) {
              wordQueue.push(rawPending);
              rawPending = '';
            }
            streamTerminal = { status: 'done' };
          } else if (eventName === 'error') {
            if (rawPending) {
              wordQueue.push(rawPending);
              rawPending = '';
            }
            streamTerminal = {
              status: 'error',
              error: resolveClientErrorMessage(res, parsed, null),
            };
          }
        };

        while (true) {
          const { value, done } = await reader.read();
          if (opts.controller.signal.aborted || disposed) {
            await reader.cancel().catch(() => {});
            return;
          }
          if (value) {
            sseBuffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
            let sepIdx = sseBuffer.indexOf('\n\n');
            while (sepIdx >= 0) {
              const block = sseBuffer.slice(0, sepIdx);
              sseBuffer = sseBuffer.slice(sepIdx + 2);
              handleSseBlock(block);
              sepIdx = sseBuffer.indexOf('\n\n');
            }
          }
          if (done) {
            sseBuffer += decoder.decode().replace(/\r\n/g, '\n');
            if (sseBuffer.trim()) {
              handleSseBlock(sseBuffer);
              sseBuffer = '';
            }
            break;
          }
        }

        if (!streamTerminal && !finalized && !disposed) {
          if (rawPending) {
            wordQueue.push(rawPending);
            rawPending = '';
          }
          if (shownText.trim() || wordQueue.length > 0) {
            streamTerminal = { status: 'done' };
          } else {
            streamTerminal = { status: 'error', error: FRIENDLY_ERRORS.UNKNOWN };
          }
        }
      } catch (err) {
        if (finalized) return;
        if ((err as Error)?.name === 'AbortError' || opts.controller.signal.aborted) {
          cleanup();
          if (opts.restoreOnFail && opts.restoreOnFail.length > 0) {
            updateActiveMessages(opts.targetView, opts.targetId, (msgs) => {
              const out: ChatMessage[] = [];
              for (const m of msgs) {
                if (m.id === opts.botId) {
                  out.push(...opts.restoreOnFail!);
                } else {
                  out.push(m);
                }
              }
              return out;
            });
          } else {
            updateActiveMessages(opts.targetView, opts.targetId, (msgs) =>
              msgs.filter((m) => m.id !== opts.botId)
            );
          }
          return;
        }
        const partial = (shownText + wordQueue.join('') + rawPending).trimStart();
        finalizeError(partial, resolveClientErrorMessage(null, null, err));
      }
    },
    [scrollDownIfViewing, updateActiveMessages]
  );

  const handleSend = async () => {
    if (isCurrentChatBusy || isPreparingFiles) return;
    if (isRecording) {
      stopSpeechRecognition(false);
    }
    const text = inputText.trim();
    const attachmentsToSend = pendingAttachments;

    if (!text && attachmentsToSend.length === 0) {
      toast('Write a message first');
      return;
    }

    if (DAILY_LIMIT_ENABLED && getMessagesLeft() <= 0) {
      setMessagesLeft(0);
      return;
    }

    const targetView: 'home' | 'project' = view === 'project' && activeProject ? 'project' : 'home';
    let targetId = targetView === 'project' && activeProject ? activeProject.id : activeHomeId;
    let chatTitle =
      targetView === 'project'
        ? activeProject?.name || 'Projects'
        : activeHomeChat?.title || (text || attachmentsToSend[0]?.name || 'New chat').slice(0, 40);
    let existingMsgs: ChatMessage[] = activeMsgs;

    if (targetView !== 'project' && view !== 'home') {
      navigate('home');
    }

    if (targetView === 'home' && !targetId) {
      const newChatId = uid();
      targetId = newChatId;
      chatTitle = (text || attachmentsToSend[0]?.name || 'New chat').slice(0, 40);
      setActiveHomeId(newChatId);
      setHomeChats((prev) => [{ id: newChatId, title: chatTitle, msgs: [], time: Date.now() }, ...prev]);
      existingMsgs = [];
    }

    if (!targetId) return;

    const zipAttachment =
      attachmentsToSend.length === 1 && attachmentsToSend[0].isZip && attachmentsToSend[0].file
        ? attachmentsToSend[0]
        : null;
    const isZip = Boolean(zipAttachment);
    const videoAttachments = attachmentsToSend.filter((a) => a.kind === 'video' && a.file);
    const hasVideos = videoAttachments.length > 0;

    const userMsgAttachments: Attachment[] = attachmentsToSend.map((a) => ({
      id: a.id || uid(),
      kind: a.kind,
      name: a.name,
      mimeType: a.mimeType,
      data: a.kind === 'video' ? '' : a.data,
      size: a.size,
      isZip: a.isZip,
    }));

    const userMsgId = uid();
    const userMsg: ChatMessage = {
      id: userMsgId,
      role: 'user',
      text,
      attachments: userMsgAttachments.length > 0 ? userMsgAttachments : undefined,
    };
    const botId = uid();
    const botPlaceholder: ChatMessage = {
      id: botId,
      role: 'bot',
      text: '',
      done: false,
      statusNote: isZip
        ? 'ZIP analyze ho rahi hai...'
        : hasVideos
          ? 'ویڈیوز اپ لوڈ ہو رہی ہیں...'
          : undefined,
    };

    let currentUserMsg = userMsg;
    updateActiveMessages(
      targetView,
      targetId,
      (msgs) => [...msgs, userMsg, botPlaceholder],
      false,
      chatTitle
    );

    setInputText('');
    setPendingAttachments([]);
    setAttMenuOpen(false);
    setPreviewAtt(null);
    attachmentsToSend.forEach((a) => revokePreviewUrl(a.previewUrl));
    setIsBusy(true);
    window.requestAnimationFrame(scrollDown);

    const controller = new AbortController();
    activeAbortRef.current = controller;

    const finishPreparing = () => {
      if (activeAbortRef.current === controller) {
        activeAbortRef.current = null;
      }
      setIsBusy(false);
    };

    if (isZip && zipAttachment?.file) {
      let extracted;
      try {
        extracted = await extractZipInBrowser(zipAttachment.file);
      } catch {
        updateActiveMessages(
          targetView,
          targetId,
          (msgs) =>
            msgs.map((m) =>
              m.id === botId
                ? {
                    ...m,
                    text: 'ZIP فائل کھل نہیں سکی۔ براہ کرم چیک کریں کہ فائل درست اور غیر خراب ہے۔',
                    done: true,
                    isError: true,
                    statusNote: undefined,
                  }
                : m
            ),
          true,
          chatTitle
        );
        finishPreparing();
        return;
      }

      if (controller.signal.aborted) {
        updateActiveMessages(targetView, targetId, (msgs) => msgs.filter((m) => m.id !== botId));
        finishPreparing();
        return;
      }

      if (extracted.manifest.length === 0) {
        updateActiveMessages(
          targetView,
          targetId,
          (msgs) =>
            msgs.map((m) =>
              m.id === botId
                ? {
                    ...m,
                    text: 'اس ZIP فائل میں تجزیے کے لیے کوئی قابلِ مطالعہ فائل نہیں ملی۔',
                    done: true,
                    isError: true,
                    statusNote: undefined,
                  }
                : m
            ),
          true,
          chatTitle
        );
        finishPreparing();
        return;
      }

      const totalFileCount = extracted.manifest.length;
      let batches = extracted.batches;

      const buildSinglePayloadString = () =>
        JSON.stringify({
          mode: 'single',
          zipName: extracted.zipName,
          userPrompt: text,
          model: chatModel,
          files: batches[0] || [],
          manifest: extracted.manifest,
          envReports: extracted.envReports,
          images: extracted.images,
          precomputed: extracted.precomputed,
        });

      // Keep single HTTP body comfortably under serverless limits by splitting if > 3.6 MB
      if (batches.length === 1 && batches[0].length > 1 && buildSinglePayloadString().length > 3_600_000) {
        const mid = Math.ceil(batches[0].length / 2);
        batches = [batches[0].slice(0, mid), batches[0].slice(mid)];
      }

      const batchCount = Math.max(1, batches.length);

      if (batches.length <= 1) {
        updateActiveMessages(targetView, targetId, (msgs) =>
          msgs.map((m) =>
            m.id === botId
              ? {
                  ...m,
                  statusNote: `ZIP analyze ho rahi hai... (${totalFileCount} فائلیں، ${batchCount} بیچ)`,
                }
              : m
          )
        );

        await streamSseRequest({
          url: '/api/analyze-zip',
          body: buildSinglePayloadString(),
          targetView,
          targetId,
          botId,
          chatTitle,
          controller,
        });
        return;
      }

      const batchResults: string[] = [];
      try {
        for (let i = 0; i < batches.length; i++) {
          if (controller.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          updateActiveMessages(targetView, targetId, (msgs) =>
            msgs.map((m) =>
              m.id === botId
                ? {
                    ...m,
                    statusNote: `ZIP analyze ho rahi hai... (${totalFileCount} فائلیں، ${batchCount} بیچز — بیچ ${i + 1}/${batchCount})`,
                  }
                : m
            )
          );

          const batchText = await runZipBatchSse(
            JSON.stringify({
              mode: 'batch',
              zipName: extracted.zipName,
              userPrompt: text,
              model: chatModel,
              batchIndex: i + 1,
              totalBatches: batchCount,
              files: batches[i],
            }),
            controller.signal
          );
          batchResults.push(batchText);
        }
      } catch (err) {
        if ((err as Error)?.name === 'AbortError' || controller.signal.aborted) {
          updateActiveMessages(targetView, targetId, (msgs) => msgs.filter((m) => m.id !== botId));
          finishPreparing();
          return;
        }
        const errMsg =
          err instanceof Error && KNOWN_URDU_ERRORS.has(err.message)
            ? err.message
            : resolveClientErrorMessage(null, null, err);
        updateActiveMessages(
          targetView,
          targetId,
          (msgs) =>
            msgs.map((m) =>
              m.id === botId
                ? { ...m, text: errMsg, done: true, isError: true, statusNote: undefined }
                : m
            ),
          true,
          chatTitle
        );
        finishPreparing();
        return;
      }

      if (controller.signal.aborted) {
        updateActiveMessages(targetView, targetId, (msgs) => msgs.filter((m) => m.id !== botId));
        finishPreparing();
        return;
      }

      updateActiveMessages(targetView, targetId, (msgs) =>
        msgs.map((m) =>
          m.id === botId
            ? {
                ...m,
                statusNote: `ZIP analyze ho rahi hai... (${totalFileCount} فائلیں، ${batchCount} بیچز — حتمی رپورٹ تیار ہو رہی ہے)`,
              }
            : m
        )
      );

      await streamSseRequest({
        url: '/api/analyze-zip',
        body: JSON.stringify({
          mode: 'combine',
          zipName: extracted.zipName,
          userPrompt: text,
          model: chatModel,
          batchResults,
          manifest: extracted.manifest,
          envReports: extracted.envReports,
          images: extracted.images,
          precomputed: extracted.precomputed,
        }),
        targetView,
        targetId,
        botId,
        chatTitle,
        controller,
      });
      return;
    }

    if (hasVideos) {
      const uploadedByLocalId = new Map<
        string,
        {
          geminiFileName: string;
          fileUri: string;
          mimeType: string;
          state: string;
          expiresAt?: string;
        }
      >();

      try {
        for (const vid of videoAttachments) {
          if (controller.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          if (!vid.file) continue;

          const uploadRes = await fetch('/api/upload-video', {
            method: 'POST',
            headers: {
              'Content-Type': vid.mimeType,
              'X-File-Name': encodeURIComponent(vid.name),
            },
            body: vid.file,
            signal: controller.signal,
          });

          if (!uploadRes.ok) {
            const uploadErrData = await safeReadJson<ApiErrorPayload>(uploadRes);
            const friendlyErr =
              uploadErrData?.errorCode === 'VIDEO_TOO_LARGE' && uploadErrData.error
                ? uploadErrData.error
                : resolveClientErrorMessage(uploadRes, uploadErrData, null);
            updateActiveMessages(
              targetView,
              targetId,
              (msgs) =>
                msgs.map((m) =>
                  m.id === botId
                    ? { ...m, text: friendlyErr, done: true, isError: true, statusNote: undefined }
                    : m
                ),
              true,
              chatTitle
            );
            finishPreparing();
            return;
          }

          const uploadData = await safeReadJson<{
            name?: string;
            uri?: string;
            mimeType?: string;
            state?: string;
            expirationTime?: string;
            error?: string;
            errorCode?: string;
            errorType?: string;
          }>(uploadRes);

          if (!uploadData || !uploadData.name || !uploadData.uri) {
            const friendlyErr = resolveClientErrorMessage(uploadRes, uploadData, null);
            updateActiveMessages(
              targetView,
              targetId,
              (msgs) =>
                msgs.map((m) =>
                  m.id === botId
                    ? { ...m, text: friendlyErr, done: true, isError: true, statusNote: undefined }
                    : m
                ),
              true,
              chatTitle
            );
            finishPreparing();
            return;
          }

          uploadedByLocalId.set(vid.id || vid.name, {
            geminiFileName: uploadData.name,
            fileUri: uploadData.uri,
            mimeType: uploadData.mimeType || vid.mimeType,
            state: uploadData.state || 'PROCESSING',
            expiresAt: uploadData.expirationTime,
          });
        }

        const pendingProcessing = Array.from(uploadedByLocalId.values()).filter(
          (v) => v.state !== 'ACTIVE'
        );

        if (pendingProcessing.length > 0) {
          updateActiveMessages(targetView, targetId, (msgs) =>
            msgs.map((m) =>
              m.id === botId ? { ...m, statusNote: 'ویڈیو پراسیس ہو رہی ہے...' } : m
            )
          );

          const maxPollAttempts = 150;
          for (let attempt = 0; attempt < maxPollAttempts; attempt++) {
            const remaining = Array.from(uploadedByLocalId.values()).filter(
              (v) => v.state !== 'ACTIVE'
            );
            if (remaining.length === 0) break;

            await sleepAbortable(2000, controller.signal);

            for (const item of remaining) {
              if (controller.signal.aborted) {
                throw new DOMException('Aborted', 'AbortError');
              }
              const statusRes = await fetch('/api/video-status', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: controller.signal,
                body: JSON.stringify({ name: item.geminiFileName }),
              });

              if (!statusRes.ok) {
                const statusErrData = await safeReadJson<ApiErrorPayload>(statusRes);
                const friendlyErr = resolveClientErrorMessage(statusRes, statusErrData, null);
                updateActiveMessages(
                  targetView,
                  targetId,
                  (msgs) =>
                    msgs.map((m) =>
                      m.id === botId
                        ? {
                            ...m,
                            text: friendlyErr,
                            done: true,
                            isError: true,
                            statusNote: undefined,
                          }
                        : m
                    ),
                  true,
                  chatTitle
                );
                finishPreparing();
                return;
              }

              const statusData = await safeReadJson<{
                uri?: string;
                mimeType?: string;
                state?: string;
                expirationTime?: string;
                error?: string;
                errorCode?: string;
                errorType?: string;
              }>(statusRes);

              if (!statusData) {
                const friendlyErr = resolveClientErrorMessage(statusRes, null, null);
                updateActiveMessages(
                  targetView,
                  targetId,
                  (msgs) =>
                    msgs.map((m) =>
                      m.id === botId
                        ? {
                            ...m,
                            text: friendlyErr,
                            done: true,
                            isError: true,
                            statusNote: undefined,
                          }
                        : m
                    ),
                  true,
                  chatTitle
                );
                finishPreparing();
                return;
              }

              if (statusData.state === 'FAILED') {
                updateActiveMessages(
                  targetView,
                  targetId,
                  (msgs) =>
                    msgs.map((m) =>
                      m.id === botId
                        ? {
                            ...m,
                            text: FRIENDLY_ERRORS.UNKNOWN,
                            done: true,
                            isError: true,
                            statusNote: undefined,
                          }
                        : m
                    ),
                  true,
                  chatTitle
                );
                finishPreparing();
                return;
              }

              item.state = statusData.state || 'PROCESSING';
              if (statusData.uri) item.fileUri = statusData.uri;
              if (statusData.mimeType) item.mimeType = statusData.mimeType;
              if (statusData.expirationTime) item.expiresAt = statusData.expirationTime;
            }
          }

          const stillNotActive = Array.from(uploadedByLocalId.values()).some(
            (v) => v.state !== 'ACTIVE'
          );
          if (stillNotActive) {
            updateActiveMessages(
              targetView,
              targetId,
              (msgs) =>
                msgs.map((m) =>
                  m.id === botId
                    ? {
                        ...m,
                        text: FRIENDLY_ERRORS.UNKNOWN,
                        done: true,
                        isError: true,
                        statusNote: undefined,
                      }
                    : m
                ),
              true,
              chatTitle
            );
            finishPreparing();
            return;
          }
        }

        const updatedAttachments = userMsgAttachments.map((att) => {
          if (att.kind !== 'video') return att;
          const uploaded = uploadedByLocalId.get(att.id || att.name);
          if (!uploaded) return att;
          return {
            ...att,
            fileUri: uploaded.fileUri,
            geminiFileName: uploaded.geminiFileName,
            mimeType: uploaded.mimeType,
            expiresAt: uploaded.expiresAt,
          };
        });

        currentUserMsg = {
          ...userMsg,
          attachments: updatedAttachments,
        };

        updateActiveMessages(targetView, targetId, (msgs) =>
          msgs.map((m) => {
            if (m.id === userMsgId) return currentUserMsg;
            if (m.id === botId) return { ...m, statusNote: undefined };
            return m;
          })
        );
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') {
          updateActiveMessages(targetView, targetId, (msgs) => msgs.filter((m) => m.id !== botId));
          finishPreparing();
          return;
        }
        const friendlyErr = resolveClientErrorMessage(null, null, err);
        updateActiveMessages(
          targetView,
          targetId,
          (msgs) =>
            msgs.map((m) =>
              m.id === botId
                ? { ...m, text: friendlyErr, done: true, isError: true, statusNote: undefined }
                : m
            ),
          true,
          chatTitle
        );
        finishPreparing();
        return;
      }
    }

    const buildChatRequestBody = (conversationForApi: ChatMessage[]) => {
      const profileToSend = userProfile.trim().slice(0, MAX_USER_PROFILE_CHARS);
      const recentMessages = conversationForApi
        .filter((m) => !m.isError)
        .slice(-MAX_CONTEXT_MESSAGES);

      return JSON.stringify({
        model: chatModel,
        defaultLang: prefs.lang,
        userProfile: profileToSend || undefined,
        messages: recentMessages.map((m) => {
          const rawAtts =
            m.attachments && m.attachments.length > 0
              ? m.attachments
              : m.attachment
                ? [m.attachment]
                : [];

          const apiAtts = rawAtts
            .filter((a) => {
              if (a.isZip) return false;
              if (a.fileUri) {
                if (a.expiresAt) {
                  const expMs = Date.parse(a.expiresAt);
                  if (Number.isFinite(expMs) && Date.now() >= expMs - 60_000) {
                    return false;
                  }
                }
                return true;
              }
              return Boolean(a.data);
            })
            .map((a) => ({
              name: a.name,
              mimeType: a.mimeType,
              data: a.fileUri ? undefined : a.data,
              fileUri: a.fileUri,
            }));

          return {
            role: m.role,
            text: m.text,
            isError: m.isError,
            attachments: apiAtts.length > 0 ? apiAtts : undefined,
          };
        }),
      });
    };

    const conversationForApi = [...existingMsgs, currentUserMsg];
    const urlToUse = activeBookId ? '/api/book-chat' : '/api/chat';
    const bodyToUse = activeBookId
      ? JSON.stringify({
          bookId: activeBookId,
          userPrompt: currentUserMsg.text,
          model: chatModel,
          history: existingMsgs.filter((m) => !m.isError).slice(-10).map((m) => ({ role: m.role, text: m.text })),
        })
      : buildChatRequestBody(conversationForApi);

    await streamSseRequest({
      url: urlToUse,
      body: bodyToUse,
      targetView,
      targetId,
      botId,
      chatTitle,
      controller,
    });
  };

  const handleAnalyzeHtml = async (att: Attachment) => {
    if (isCurrentChatBusy || isPreparingFiles) return;

    if (DAILY_LIMIT_ENABLED && getMessagesLeft() <= 0) {
      setMessagesLeft(0);
      return;
    }

    const rawHtml =
      typeof att.textContent === 'string'
        ? att.textContent
        : att.data
          ? decodeBase64Utf8(att.data)
          : null;

    if (rawHtml === null || !rawHtml.trim() || rawHtml.includes('\u0000')) {
      toast('یہ فائل نہیں پڑھی جا سکی۔');
      return;
    }

    const originalChars = rawHtml.length;
    const truncated = originalChars > MAX_HTML_ANALYZE_CHARS;
    const htmlToSend = truncated ? rawHtml.slice(0, MAX_HTML_ANALYZE_CHARS) : rawHtml;

    const targetView: 'home' | 'project' = view === 'project' && activeProject ? 'project' : 'home';
    let targetId = targetView === 'project' && activeProject ? activeProject.id : activeHomeId;
    let chatTitle =
      targetView === 'project'
        ? activeProject?.name || 'Projects'
        : activeHomeChat?.title || att.name.slice(0, 40) || 'New chat';

    if (targetView !== 'project' && view !== 'home') {
      navigate('home');
    }

    if (targetView === 'home' && !targetId) {
      const newChatId = uid();
      targetId = newChatId;
      chatTitle = att.name.slice(0, 40) || 'New chat';
      setActiveHomeId(newChatId);
      setHomeChats((prev) => [{ id: newChatId, title: chatTitle, msgs: [], time: Date.now() }, ...prev]);
    }

    if (!targetId) return;

    const userMsgAttachment: Attachment = {
      id: att.id || uid(),
      kind: 'document',
      name: att.name,
      mimeType: att.mimeType || 'text/html',
      data: att.data,
      size: att.size,
      isHtml: true,
    };

    const userMsg: ChatMessage = {
      id: uid(),
      role: 'user',
      text: `HTML تجزیہ: ${att.name}`,
      attachments: [userMsgAttachment],
    };
    const botId = uid();
    const botPlaceholder: ChatMessage = {
      id: botId,
      role: 'bot',
      text: '',
      done: false,
      statusNote: 'HTML فائل کا تجزیہ ہو رہا ہے...',
    };

    updateActiveMessages(
      targetView,
      targetId,
      (msgs) => [...msgs, userMsg, botPlaceholder],
      false,
      chatTitle
    );

    setPendingAttachments((prev) =>
      prev.filter((item) => (att.id ? item.id !== att.id : item !== att))
    );
    setAttMenuOpen(false);
    setPreviewAtt(null);
    setViewingHtmlAtt(null);
    setIsBusy(true);
    window.requestAnimationFrame(scrollDown);

    const controller = new AbortController();
    activeAbortRef.current = controller;

    await streamSseRequest({
      url: '/api/analyze-html',
      body: JSON.stringify({
        fileName: att.name,
        htmlText: htmlToSend,
        originalChars,
        truncated,
        model: chatModel,
      }),
      targetView,
      targetId,
      botId,
      chatTitle,
      controller,
    });
  };

  const handleRegenerate = async (targetBot: ChatMessage) => {
    if (isCurrentChatBusy || isPreparingFiles) return;
    if (DAILY_LIMIT_ENABLED && getMessagesLeft() <= 0) {
      setMessagesLeft(0);
      return;
    }

    const targetView: 'home' | 'project' = view === 'project' && activeProject ? 'project' : 'home';
    const targetId = targetView === 'project' && activeProject ? activeProject.id : activeHomeId;
    if (!targetId) return;

    const chatTitle =
      targetView === 'project' ? activeProject?.name || 'Projects' : activeHomeChat?.title || 'AZIZ AI';

    const botIdx = activeMsgs.findIndex((msg) => msg.id === targetBot.id);
    if (botIdx <= 0) return;

    let userIdx = -1;
    for (let i = botIdx - 1; i >= 0; i--) {
      if (activeMsgs[i]?.role === 'user') {
        userIdx = i;
        break;
      }
    }
    if (userIdx < 0) return;

    stopAudio();

    const conversationForApi = activeMsgs.slice(0, userIdx + 1);
    const recentMessages = conversationForApi
      .filter((m) => !m.isError)
      .slice(-MAX_CONTEXT_MESSAGES);
    const profileToSend = userProfile.trim().slice(0, MAX_USER_PROFILE_CHARS);
    const previousTail = activeMsgs.slice(botIdx);
    const newBotId = uid();
    const botPlaceholder: ChatMessage = {
      id: newBotId,
      role: 'bot',
      text: '',
      done: false,
    };

    updateActiveMessages(
      targetView,
      targetId,
      () => [...conversationForApi, botPlaceholder],
      false,
      chatTitle
    );
    setIsBusy(true);
    window.requestAnimationFrame(scrollDown);

    const controller = new AbortController();
    activeAbortRef.current = controller;

    await streamSseRequest({
      url: '/api/chat',
      body: JSON.stringify({
        model: chatModel,
        defaultLang: prefs.lang,
        userProfile: profileToSend || undefined,
        messages: recentMessages.map((m) => {
          const rawAtts =
            m.attachments && m.attachments.length > 0
              ? m.attachments
              : m.attachment
                ? [m.attachment]
                : [];

          const apiAtts = rawAtts
            .filter((a) => {
              if (a.isZip) return false;
              if (a.fileUri) {
                if (a.expiresAt) {
                  const expMs = Date.parse(a.expiresAt);
                  if (Number.isFinite(expMs) && Date.now() >= expMs - 60_000) {
                    return false;
                  }
                }
                return true;
              }
              return Boolean(a.data);
            })
            .map((a) => ({
              name: a.name,
              mimeType: a.mimeType,
              data: a.fileUri ? undefined : a.data,
              fileUri: a.fileUri,
            }));

          return {
            role: m.role,
            text: m.text,
            isError: m.isError,
            attachments: apiAtts.length > 0 ? apiAtts : undefined,
          };
        }),
      }),
      targetView,
      targetId,
      botId: newBotId,
      chatTitle,
      restoreOnFail: previousTail,
      controller,
    });
  };

  const handleStartEdit = (msg: ChatMessage) => {
    if (isCurrentChatBusy || isPreparingFiles) return;
    setEditingMsgId(msg.id);
    setEditingText(msg.text);
    window.requestAnimationFrame(() => {
      editTextareaRef.current?.focus();
    });
  };

  const handleCancelEdit = () => {
    setEditingMsgId(null);
    setEditingText('');
  };

  const handleSubmitEdit = async (targetMsg: ChatMessage) => {
    if (isCurrentChatBusy || isPreparingFiles) return;
    const nextText = editingText.trim();
    const existingAtts =
      targetMsg.attachments && targetMsg.attachments.length > 0
        ? targetMsg.attachments
        : targetMsg.attachment
          ? [targetMsg.attachment]
          : [];
    if (!nextText && existingAtts.length === 0) {
      toast('Write a message first');
      return;
    }
    if (DAILY_LIMIT_ENABLED && getMessagesLeft() <= 0) {
      setMessagesLeft(0);
      return;
    }

    const targetView: 'home' | 'project' = view === 'project' && activeProject ? 'project' : 'home';
    const targetId = targetView === 'project' && activeProject ? activeProject.id : activeHomeId;
    if (!targetId) return;

    const msgIdx = activeMsgs.findIndex((m) => m.id === targetMsg.id);
    if (msgIdx < 0) return;

    stopAudio();
    const chatTitle =
      targetView === 'project' ? activeProject?.name || 'Projects' : activeHomeChat?.title || 'AZIZ AI';

    const updatedUserMsg: ChatMessage = {
      ...targetMsg,
      text: nextText,
    };
    const conversationForApi = [...activeMsgs.slice(0, msgIdx), updatedUserMsg];
    const recentMessages = conversationForApi
      .filter((m) => !m.isError)
      .slice(-MAX_CONTEXT_MESSAGES);
    const profileToSend = userProfile.trim().slice(0, MAX_USER_PROFILE_CHARS);
    const previousTail = activeMsgs.slice(msgIdx + 1);
    const newBotId = uid();
    const botPlaceholder: ChatMessage = {
      id: newBotId,
      role: 'bot',
      text: '',
      done: false,
    };

    setEditingMsgId(null);
    setEditingText('');
    updateActiveMessages(
      targetView,
      targetId,
      () => [...conversationForApi, botPlaceholder],
      false,
      chatTitle
    );
    setIsBusy(true);
    window.requestAnimationFrame(scrollDown);

    const controller = new AbortController();
    activeAbortRef.current = controller;

    await streamSseRequest({
      url: '/api/chat',
      body: JSON.stringify({
        model: chatModel,
        defaultLang: prefs.lang,
        userProfile: profileToSend || undefined,
        messages: recentMessages.map((m) => {
          const rawAtts =
            m.attachments && m.attachments.length > 0
              ? m.attachments
              : m.attachment
                ? [m.attachment]
                : [];

          const apiAtts = rawAtts
            .filter((a) => {
              if (a.isZip) return false;
              if (a.fileUri) {
                if (a.expiresAt) {
                  const expMs = Date.parse(a.expiresAt);
                  if (Number.isFinite(expMs) && Date.now() >= expMs - 60_000) {
                    return false;
                  }
                }
                return true;
              }
              return Boolean(a.data);
            })
            .map((a) => ({
              name: a.name,
              mimeType: a.mimeType,
              data: a.fileUri ? undefined : a.data,
              fileUri: a.fileUri,
            }));

          return {
            role: m.role,
            text: m.text,
            isError: m.isError,
            attachments: apiAtts.length > 0 ? apiAtts : undefined,
          };
        }),
      }),
      targetView,
      targetId,
      botId: newBotId,
      chatTitle,
      restoreOnFail: previousTail,
      controller,
    });
  };

  const handleCopy = async (m: ChatMessage) => {
    const ok = await copyTextWithFallback(m.text);
    if (!ok) {
      toast('Copy is not available');
      return;
    }
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    setCopiedId(m.id);
    toast('Copied');
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedId((cur) => (cur === m.id ? null : cur));
      copyTimerRef.current = null;
    }, 2000);
  };

  const handleShareReply = async (m: ChatMessage) => {
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({ text: m.text });
        return;
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') return;
      }
    }
    const ok = await copyTextWithFallback(m.text);
    if (ok) {
      toast('Copied');
    } else {
      toast('Copy is not available');
    }
  };

  const handleToggleReaction = (msgId: string, kind: 'like' | 'dislike') => {
    setReactions((prev) => {
      if (prev[msgId] === kind) {
        const next = { ...prev };
        delete next[msgId];
        return next;
      }
      return { ...prev, [msgId]: kind };
    });
  };

  const speakWithBrowserFallback = useCallback(
    (rawText: string, myGen: number): boolean => {
      try {
        if (
          typeof window === 'undefined' ||
          !('speechSynthesis' in window) ||
          typeof SpeechSynthesisUtterance === 'undefined'
        ) {
          return false;
        }
        const cleanText = rawText
          .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[^\n]*\n?|```/g, ' '))
          .replace(/[*_`#>-]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (!cleanText) return false;

        window.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance(cleanText);
        utter.lang = dirOf(cleanText) === 'rtl' ? 'ur-PK' : 'en-US';
        utter.onend = () => {
          if (ttsGenRef.current === myGen) {
            setSpeakingMsgId(null);
          }
        };
        utter.onerror = () => {
          if (ttsGenRef.current === myGen) {
            setSpeakingMsgId(null);
          }
        };
        window.speechSynthesis.speak(utter);
        return true;
      } catch {
        return false;
      }
    },
    []
  );

  const handleListen = async (m: ChatMessage) => {
    if (speakingMsgId === m.id) {
      stopAudio();
      return;
    }

    stopAudio();
    const myGen = ttsGenRef.current;
    setSpeakingMsgId(m.id);

    const controller = new AbortController();
    ttsAbortRef.current = controller;

    const failOrFallback = (res?: Response | null, data?: ApiErrorPayload | null, err?: unknown) => {
      if (ttsGenRef.current !== myGen) return;
      if (speakWithBrowserFallback(m.text, myGen)) {
        return;
      }
      stopAudio();
      const friendlyErr = resolveClientErrorMessage(res, data, err);
      toast(friendlyErr);
      appendErrorToChat(friendlyErr);
    };

    try {
      const res = await fetch('/api/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({ text: m.text }),
      });

      if (ttsGenRef.current !== myGen) return;

      if (!res.ok) {
        const errData = await safeReadJson<ApiErrorPayload>(res);
        failOrFallback(res, errData, null);
        return;
      }

      const data = await safeReadJson<{
        audioBase64?: string;
        mimeType?: string;
        error?: string;
        errorCode?: string;
        errorType?: string;
      }>(res);

      if (ttsGenRef.current !== myGen) return;

      if (!data || data.error || !data.audioBase64) {
        failOrFallback(res, data, null);
        return;
      }

      const byteChars = atob(data.audioBase64);
      const byteNums = new Uint8Array(byteChars.length);
      for (let i = 0; i < byteChars.length; i++) {
        byteNums[i] = byteChars.charCodeAt(i);
      }
      const blob = new Blob([byteNums], { type: data.mimeType || 'audio/wav' });
      const url = URL.createObjectURL(blob);
      audioUrlRef.current = url;

      const audio = new Audio(url);
      audioElRef.current = audio;
      audio.onended = () => {
        if (ttsGenRef.current === myGen) stopAudio();
      };
      audio.onerror = () => {
        if (ttsGenRef.current === myGen) {
          if (audioUrlRef.current) {
            URL.revokeObjectURL(audioUrlRef.current);
            audioUrlRef.current = null;
          }
          audioElRef.current = null;
          failOrFallback(null, null, null);
        }
      };

      await audio.play();
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') return;
      failOrFallback(null, null, err);
    }
  };

  const handleMicClick = () => {
    if (isRecording) {
      stopSpeechRecognition(false);
      hideToast();
      window.requestAnimationFrame(() => {
        growTextarea();
        textareaRef.current?.focus();
      });
      return;
    }

    const SpeechRecCtor = getSpeechRecognitionCtor();
    if (!SpeechRecCtor) {
      toast('آپ کا براؤزر وائس ٹائپنگ سپورٹ نہیں کرتا۔ Chrome یا Edge استعمال کریں۔', false, 3800);
      return;
    }

    try {
      const recognition = new SpeechRecCtor();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang = resolveSpeechLang(prefs.lang);

      speechBaseTextRef.current = inputTextRef.current.trimEnd();

      recognition.onresult = (event) => {
        let finalChunk = '';
        let interimChunk = '';

        for (let i = 0; i < event.results.length; i++) {
          const result = event.results[i];
          const text = result?.[0]?.transcript || '';
          if (!text) continue;
          if (result.isFinal) {
            finalChunk = finalChunk ? `${finalChunk.trimEnd()} ${text.trim()}` : text.trim();
          } else {
            interimChunk += text;
          }
        }

        const spoken = [finalChunk, interimChunk.trim()].filter(Boolean).join(' ').trim();
        const combined = [speechBaseTextRef.current, spoken].filter(Boolean).join(' ');
        setInputText(combined);
      };

      recognition.onerror = (event) => {
        const code = event?.error || '';
        if (code === 'aborted') return;
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          toast('Microphone permission denied. Please allow access in your browser.', false, 3500);
        } else if (code === 'audio-capture') {
          toast('No microphone found on this device.', false, 3500);
        } else if (code === 'network') {
          toast(FRIENDLY_ERRORS.NETWORK_ERROR, false, 3500);
        } else if (code === 'no-speech') {
          toast('کوئی آواز سنائی نہیں دی۔', false, 2500);
        } else {
          toast(FRIENDLY_ERRORS.UNKNOWN, false, 3000);
        }
        stopSpeechRecognition(false);
      };

      recognition.onend = () => {
        if (speechRecRef.current === recognition) {
          speechRecRef.current = null;
          setIsRecording(false);
          hideToast();
          window.requestAnimationFrame(() => {
            growTextarea();
            textareaRef.current?.focus();
          });
        }
      };

      speechRecRef.current = recognition;
      recognition.start();
      setIsRecording(true);
      toast('سن رہا ہوں...', true);
    } catch {
      stopSpeechRecognition(true);
      toast('آپ کا براؤزر وائس ٹائپنگ سپورٹ نہیں کرتا۔ Chrome یا Edge استعمال کریں۔', false, 3800);
    }
  };

  const handleGalleryAttach = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFiles = Array.from(e.target.files || []);
    e.target.value = '';
    if (selectedFiles.length === 0) return;

    const current = pendingAttachmentsRef.current;
    if (current.some((a) => a.isZip || a.kind === 'zip')) {
      toast('ZIP فائل اکیلی بھیجی جا سکتی ہے۔ پہلے موجودہ فائل ہٹائیں۔');
      return;
    }
    if (current.some((a) => a.kind === 'document')) {
      toast('PDF یا ٹیکسٹ فائل ایک وقت میں ایک ہی بھیجی جا سکتی ہے۔');
      return;
    }

    let imageCount = current.filter(
      (a) => a.kind === 'image' || (!a.kind && a.mimeType.startsWith('image/'))
    ).length;
    let videoCount = current.filter(
      (a) => a.kind === 'video' || (!a.kind && a.mimeType.startsWith('video/'))
    ).length;

    let activeMediaKind: 'image' | 'video' | null =
      imageCount > 0 ? 'image' : videoCount > 0 ? 'video' : null;
    let mixedMedia = false;
    let warningMsg = '';

    setIsPreparingFiles(true);
    try {
      for (const file of selectedFiles) {
        const classified = classifySelectedFile(file);
        const fileType = (file.type || '').toLowerCase();
        const inferredMediaKind: 'image' | 'video' | null =
          classified.kind === 'image' || fileType.startsWith('image/')
            ? 'image'
            : classified.kind === 'video' || fileType.startsWith('video/')
              ? 'video'
              : null;

        if (!inferredMediaKind) {
          warningMsg =
            classified.kind === 'unsupported'
              ? classified.reason
              : 'گیلری سے صرف تصاویر یا ویڈیوز منتخب کریں۔';
          continue;
        }

        if (!activeMediaKind) {
          activeMediaKind = inferredMediaKind;
        } else if (activeMediaKind !== inferredMediaKind) {
          mixedMedia = true;
          continue;
        }

        if (classified.kind === 'unsupported') {
          warningMsg = classified.reason;
          continue;
        }

        if (classified.kind === 'image') {
          if (file.size > MAX_IMAGE_BYTES) {
            warningMsg = 'تصویر کا سائز 15 MB سے زیادہ نہیں ہونا چاہیے۔';
            continue;
          }
          if (imageCount >= MAX_IMAGES_PER_MSG) {
            warningMsg = 'زیادہ سے زیادہ 20 تصاویر منسلک کی جا سکتی ہیں۔';
            continue;
          }
          try {
            const resized = await resizeImageToJpegBase64(file);
            imageCount++;
            const imgAtt: Attachment = {
              id: uid(),
              kind: 'image',
              name: file.name,
              mimeType: 'image/jpeg',
              data: resized.data,
              size: resized.size,
            };
            setPendingAttachments((prev) => {
              const prevImages = prev.filter((a) => a.kind === 'image').length;
              if (prevImages >= MAX_IMAGES_PER_MSG) return prev;
              if (
                prev.some(
                  (a) =>
                    a.isZip ||
                    a.kind === 'zip' ||
                    a.kind === 'document' ||
                    a.kind === 'video' ||
                    (!a.kind && a.mimeType.startsWith('video/'))
                )
              ) {
                return prev;
              }
              return [...prev, imgAtt];
            });
          } catch {
            warningMsg = 'تصویر پڑھی نہیں جا سکی۔';
          }
          continue;
        }

        if (classified.kind === 'video') {
          if (file.size > MAX_VIDEO_BYTES) {
            warningMsg = 'ویڈیو کا سائز 100 MB سے زیادہ نہیں ہونا چاہیے۔';
            continue;
          }
          if (videoCount >= MAX_VIDEOS_PER_MSG) {
            warningMsg = 'زیادہ سے زیادہ 10 ویڈیوز منسلک کی جا سکتی ہیں۔';
            continue;
          }
          videoCount++;
          const previewUrl = URL.createObjectURL(file);
          previewUrlsRef.current.add(previewUrl);
          const vidAtt: Attachment = {
            id: uid(),
            kind: 'video',
            name: file.name,
            mimeType: classified.mimeType,
            data: '',
            size: file.size,
            file,
            previewUrl,
          };
          setPendingAttachments((prev) => {
            const prevVideos = prev.filter((a) => a.kind === 'video').length;
            if (prevVideos >= MAX_VIDEOS_PER_MSG) {
              revokePreviewUrl(previewUrl);
              return prev;
            }
            if (
              prev.some(
                (a) =>
                  a.isZip ||
                  a.kind === 'zip' ||
                  a.kind === 'document' ||
                  a.kind === 'image' ||
                  (!a.kind && a.mimeType.startsWith('image/'))
              )
            ) {
              revokePreviewUrl(previewUrl);
              return prev;
            }
            return [...prev, vidAtt];
          });
        }
      }

      if (mixedMedia) {
        toast('ایک پیغام میں یا تصویریں یا ویڈیوز بھیجیں۔');
      } else if (warningMsg) {
        toast(warningMsg);
      }
    } finally {
      setIsPreparingFiles(false);
    }
  };

  const handleFilesAttach = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFiles = Array.from(e.target.files || []);
    e.target.value = '';
    if (selectedFiles.length === 0) return;

    const current = pendingAttachmentsRef.current;
    if (current.some((a) => a.isZip || a.kind === 'zip')) {
      toast('ZIP فائل اکیلی بھیجی جا سکتی ہے۔ پہلے موجودہ فائل ہٹائیں۔');
      return;
    }
    if (current.some((a) => a.kind === 'document')) {
      toast('PDF یا ٹیکسٹ فائل ایک وقت میں ایک ہی بھیجی جا سکتی ہے۔');
      return;
    }

    const file = selectedFiles[0];
    const classified = classifySelectedFile(file);

    if (classified.kind !== 'zip' && classified.kind !== 'document') {
      toast(
        classified.kind === 'unsupported'
          ? classified.reason
          : 'براہ کرم PDF، ٹیکسٹ یا ZIP فائل منتخب کریں۔'
      );
      return;
    }

    if (classified.kind === 'zip') {
      if (current.length > 0 || selectedFiles.length > 1) {
        toast('ZIP فائل کو دوسری فائلوں کے ساتھ نہیں بھیجا جا سکتا، اسے اکیلے بھیجیں۔');
        return;
      }
      if (file.size > MAX_ZIP_BYTES) {
        toast('ZIP فائل کا سائز 60 MB سے زیادہ نہیں ہونا چاہیے۔');
        return;
      }
      const zipAtt: Attachment = {
        id: uid(),
        kind: 'zip',
        name: file.name,
        mimeType: classified.mimeType,
        data: '',
        size: file.size,
        isZip: true,
        file,
      };
      setPendingAttachments((prev) => (prev.length === 0 ? [zipAtt] : prev));
      return;
    }

    if (current.length > 0) {
      toast('PDF یا ٹیکسٹ فائل ایک وقت میں ایک ہی بھیجی جا سکتی ہے۔');
      return;
    }

    const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    if (isPdf) {
      if (file.size > 20 * 1024 * 1024) {
        toast('کتاب کا سائز 20 MB سے زیادہ نہیں ہونا چاہیے۔');
        return;
      }
      setIsPreparingFiles(true);
      try {
        const base64 = await readFileAsBase64(file);
        const bookAtt: Attachment = {
          id: uid(),
          kind: 'document',
          name: file.name,
          mimeType: 'application/pdf',
          data: base64,
          size: file.size,
          isBook: true,
        };
        setPendingAttachments((prev) => (prev.length === 0 ? [bookAtt] : prev));
      } catch {
        toast('یہ فائل نہیں پڑھی جا سکی۔');
      } finally {
        setIsPreparingFiles(false);
      }
      return;
    }

    if (classified.isHtml) {
      if (file.size > MAX_HTML_BYTES) {
        toast('HTML فائل کا سائز 2 MB سے زیادہ نہیں ہونا چاہیے۔');
        return;
      }

      setIsPreparingFiles(true);
      try {
        const [htmlText, base64] = await Promise.all([readFileAsText(file), readFileAsBase64(file)]);
        if (!htmlText.trim() || htmlText.includes('\u0000')) {
          toast('یہ فائل نہیں پڑھی جا سکی۔');
          return;
        }
        const htmlAtt: Attachment = {
          id: uid(),
          kind: 'document',
          name: file.name,
          mimeType: 'text/html',
          data: base64,
          size: file.size,
          isHtml: true,
          textContent: htmlText,
        };
        setPendingAttachments((prev) => (prev.length === 0 ? [htmlAtt] : prev));
      } catch {
        toast('یہ فائل نہیں پڑھی جا سکی۔');
      } finally {
        setIsPreparingFiles(false);
      }
      return;
    }

    if (file.size > MAX_FILE_BYTES) {
      toast('فائل کا سائز 12 MB سے زیادہ نہیں ہونا چاہیے۔');
      return;
    }

    setIsPreparingFiles(true);
    try {
      const base64 = await readFileAsBase64(file);
      const docAtt: Attachment = {
        id: uid(),
        kind: 'document',
        name: file.name,
        mimeType: classified.mimeType,
        data: base64,
        size: file.size,
      };
      setPendingAttachments((prev) => (prev.length === 0 ? [docAtt] : prev));
    } catch {
      toast('یہ فائل نہیں پڑھی جا سکی۔');
    } finally {
      setIsPreparingFiles(false);
    }
  };

  const handleCameraAttach = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const current = pendingAttachmentsRef.current;
    if (current.some((a) => a.isZip || a.kind === 'zip')) {
      toast('ZIP فائل اکیلی بھیجی جا سکتی ہے۔ پہلے موجودہ فائل ہٹائیں۔');
      return;
    }
    if (current.some((a) => a.kind === 'document')) {
      toast('PDF یا ٹیکسٹ فائل ایک وقت میں ایک ہی بھیجی جا سکتی ہے۔');
      return;
    }
    if (current.some((a) => a.kind === 'video' || (!a.kind && a.mimeType.startsWith('video/')))) {
      toast('ایک پیغام میں یا تصویریں یا ویڈیوز بھیجیں۔');
      return;
    }

    const imageCount = current.filter(
      (a) => a.kind === 'image' || (!a.kind && a.mimeType.startsWith('image/'))
    ).length;
    if (imageCount >= MAX_IMAGES_PER_MSG) {
      toast('زیادہ سے زیادہ 20 تصاویر منسلک کی جا سکتی ہیں۔');
      return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      toast('تصویر کا سائز 15 MB سے زیادہ نہیں ہونا چاہیے۔');
      return;
    }

    const classified = classifySelectedFile(file);
    const fileType = (file.type || '').toLowerCase();
    if (classified.kind !== 'image' && !fileType.startsWith('image/')) {
      toast('تصویر پڑھی نہیں جا سکی۔');
      return;
    }

    setIsPreparingFiles(true);
    try {
      const resized = await resizeImageToJpegBase64(file);
      const imgAtt: Attachment = {
        id: uid(),
        kind: 'image',
        name: file.name || 'camera-photo.jpg',
        mimeType: 'image/jpeg',
        data: resized.data,
        size: resized.size,
      };
      setPendingAttachments((prev) => {
        const prevImages = prev.filter((a) => a.kind === 'image').length;
        if (prevImages >= MAX_IMAGES_PER_MSG) return prev;
        if (
          prev.some(
            (a) =>
              a.isZip ||
              a.kind === 'zip' ||
              a.kind === 'document' ||
              a.kind === 'video' ||
              (!a.kind && a.mimeType.startsWith('video/'))
          )
        ) {
          return prev;
        }
        return [...prev, imgAtt];
      });
    } catch {
      toast('تصویر پڑھی نہیں جا سکی۔');
    } finally {
      setIsPreparingFiles(false);
    }
  };

  const handleNewChat = () => {
    stopActiveStreams();
    stopAudio();
    setViewingHtmlAtt(null);
    setActiveHomeId(null);
    navigate('home');
  };

  const handleCreateProject = () => {
    const name = projectNameInput.trim();
    if (!name) {
      toast('Write a project name');
      return;
    }
    const proj: Project = { id: uid(), name, msgs: [] };
    const next = [proj, ...projects];
    setProjects(next);
    saveProjectsSafe(next);
    setProjectNameInput('');
    navigate('project', proj.id);
  };

  const handleDeleteProject = (id: string) => {
    const next = projects.filter((p) => p.id !== id);
    setProjects(next);
    saveProjectsSafe(next);
    toast('Project deleted');
  };

  const handleClearAllChats = () => {
    stopActiveStreams();
    stopAudio();
    setViewingHtmlAtt(null);
    setHomeChats([]);
    setActiveHomeId(null);
    clearSavedChats();
    saveLastOpen({ view: 'home', id: null });
    const clearedProjects = projects.map((p) => ({ ...p, msgs: [] }));
    setProjects(clearedProjects);
    saveProjectsSafe(clearedProjects);
    toast('All chats cleared');
  };

  const handleShare = () => {
    if (navigator.share) {
      navigator.share({ title: 'AZIZ AI', text: 'Chat with AZIZ AI' }).catch(() => {});
    } else {
      toast('Sharing is not available here');
    }
  };

  const handleExportChat = (format: 'txt' | 'md') => {
    setExportMenuOpen(false);
    if (!isChatView || activeMsgs.length === 0) return;

    const title = topTitle || 'AZIZ AI Chat';
    const exportedAt = new Date().toLocaleString();
    const lines: string[] = [];

    if (format === 'md') {
      lines.push(`# ${title}`, '', `*Exported: ${exportedAt}*`, '');
      for (const m of activeMsgs) {
        if (!m.text && (!m.attachments || m.attachments.length === 0)) continue;
        lines.push(m.role === 'user' ? '### User' : '### AZIZ AI', '');
        const atts =
          m.attachments && m.attachments.length > 0
            ? m.attachments
            : m.attachment
              ? [m.attachment]
              : [];
        if (atts.length > 0) {
          lines.push(`_Attachments: ${atts.map((a) => a.name).join(', ')}_`, '');
        }
        if (m.text) lines.push(m.text, '');
        lines.push('---', '');
      }
    } else {
      lines.push(title, `Exported: ${exportedAt}`, '='.repeat(40), '');
      for (const m of activeMsgs) {
        if (!m.text && (!m.attachments || m.attachments.length === 0)) continue;
        lines.push(m.role === 'user' ? 'User:' : 'AZIZ AI:');
        const atts =
          m.attachments && m.attachments.length > 0
            ? m.attachments
            : m.attachment
              ? [m.attachment]
              : [];
        if (atts.length > 0) {
          lines.push(`[Attachments: ${atts.map((a) => a.name).join(', ')}]`);
        }
        if (m.text) lines.push(m.text);
        lines.push('', '-'.repeat(30), '');
      }
    }

    try {
      const mime = format === 'md' ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8';
      const blob = new Blob([lines.join('\n')], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${sanitizeExportFileName(title)}.${format}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast('چیٹ ڈاؤن لوڈ ہو گئی۔');
    } catch {
      toast(FRIENDLY_ERRORS.UNKNOWN);
    }
  };

  const toggleSide = () => {
    if (isNarrow()) {
      setMobileOpen((prev) => !prev);
    } else {
      setCollapsed((prev) => !prev);
    }
  };

  const closeSide = () => {
    if (isNarrow()) {
      setMobileOpen(false);
    } else {
      setCollapsed(true);
    }
  };

  const topTitle =
    view === 'home'
      ? activeHomeChat?.title || 'New chat'
      : view === 'project'
        ? activeProject?.name || 'Projects'
        : view === 'projects'
          ? 'Projects'
          : view === 'settings'
            ? 'Settings'
            : PAGES[arg || 'help']?.[0] || 'AZIZ AI';

  const activeNavKey = view === 'project' ? 'projects' : view === 'page' ? arg : view;
  const trimmedSearch = chatSearch.trim().toLowerCase();
  const filteredHomeChats = trimmedSearch
    ? homeChats.filter(
        (chat) =>
          chat.title.toLowerCase().includes(trimmedSearch) ||
          chat.msgs.some((msg) => msg.text.toLowerCase().includes(trimmedSearch))
      )
    : homeChats;

  return (
    <div className={`app${collapsed ? ' collapsed' : ''}`} id="app">
      <aside className={`side${mobileOpen ? ' open' : ''}`} id="side">
        <div className="side-head">
          <div className="brand">
            <img className="brand-logo" src="/logo.png" alt="AZIZ AI" />
            <span className="brand-type">
              <span>AZIZ</span>
              <span className="brand-ai">AI</span>
            </span>
          </div>
          <button className="ibtn" id="closeSide" aria-label="Close sidebar" onClick={closeSide}>
            <Icon name="x" />
          </button>
        </div>

        <button className="newchat" id="newChat" onClick={handleNewChat}>
          <span>
            <Icon name="plus" />
          </span>
          New chat
        </button>

        <nav className="nav">
          <button
            className={`navbtn${activeNavKey === 'home' ? ' active' : ''}`}
            onClick={() => navigate('home')}
          >
            Home
          </button>
          <button
            className={`navbtn${activeNavKey === 'projects' ? ' active' : ''}`}
            onClick={() => navigate('projects')}
          >
            Projects
          </button>
          <button
            className={`navbtn${activeNavKey === 'images' ? ' active' : ''}`}
            onClick={() => navigate('page', 'images')}
          >
            Image analysis
          </button>
          <button
            className={`navbtn${activeNavKey === 'video' ? ' active' : ''}`}
            onClick={() => navigate('page', 'video')}
          >
            Video analysis
          </button>
          <button
            className={`navbtn${activeNavKey === 'coding' ? ' active' : ''}`}
            onClick={() => navigate('page', 'coding')}
          >
            AI coding
          </button>
          <button
            className={`navbtn${activeNavKey === 'explore' ? ' active' : ''}`}
            onClick={() => navigate('page', 'explore')}
          >
            Explore AI
          </button>
        </nav>

        {savedBooks.length > 0 && (
          <div style={{ padding: '8px 12px', borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
            <div style={{ fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary, #999)', marginBottom: '4px', textAlign: 'right' }}>
              پڑھی گئی کتابیں (Books)
            </div>
            {activeBookId && (
              <button
                type="button"
                className="hist"
                style={{ fontSize: '12px', opacity: 0.8, marginBottom: '4px', textAlign: 'right', background: 'rgba(255,255,255,0.05)' }}
                onClick={() => {
                  setActiveBookId(null);
                  setActiveBookTitle(null);
                  toast('عام چیٹ پر واپس آ گئے۔');
                }}
              >
                ✕ عام چیٹ پر واپس جائیں
              </button>
            )}
            {savedBooks.map((b) => (
              <button
                key={b.id}
                className={`hist${activeBookId === b.id ? ' active' : ''}`}
                style={{ fontSize: '12px', textAlign: 'right' }}
                title={b.title}
                onClick={() => {
                  setActiveBookId(b.id);
                  setActiveBookTitle(b.title);
                  toast(`کتاب منتخب: ${b.title}`);
                }}
              >
                📖 {b.title}
              </button>
            ))}
          </div>
        )}

        {homeChats.length > 0 && (
          <div className="hist-search">
            <Icon name="search" />
            <input
              type="text"
              value={chatSearch}
              dir={chatSearch ? dirOf(chatSearch) : 'ltr'}
              placeholder="Search chats..."
              aria-label="Search chats"
              onChange={(e) => setChatSearch(e.target.value)}
            />
            {chatSearch && (
              <button
                type="button"
                className="hist-search-clear"
                aria-label="Clear search"
                onClick={() => setChatSearch('')}
              >
                <Icon name="x" />
              </button>
            )}
          </div>
        )}

        <div className="hist-wrap" id="hist">
          {homeChats.length === 0 ? (
            <p className="hist-empty">Your chats will appear here.</p>
          ) : filteredHomeChats.length === 0 ? (
            <p className="hist-empty" dir="rtl">
              کوئی چیٹ نہیں ملی۔
            </p>
          ) : (
            filteredHomeChats.map((chat) => (
              <button
                key={chat.id}
                className={`hist${view === 'home' && activeHomeId === chat.id ? ' active' : ''}`}
                title={chat.title}
                onClick={() => {
                  stopActiveStreams();
                  setActiveHomeId(chat.id);
                  navigate('home');
                }}
              >
                {chat.title}
              </button>
            ))
          )}
        </div>

        <div className="side-foot">
          <nav className="nav" style={{ marginTop: 0 }}>
            <button
              className={`navbtn${activeNavKey === 'settings' ? ' active' : ''}`}
              onClick={() => navigate('settings')}
            >
              Settings
            </button>
            <button
              className={`navbtn${activeNavKey === 'help' ? ' active' : ''}`}
              onClick={() => navigate('page', 'help')}
            >
              Help and support
            </button>
          </nav>
          <div className="me">
            <div className="avatar">A</div>
            <div>
              <strong>AZIZ User</strong>
              <small>Personal account</small>
            </div>
          </div>
        </div>
      </aside>

      <div
        className={`scrim${mobileOpen ? ' show' : ''}`}
        id="scrim"
        onClick={() => setMobileOpen(false)}
      />

      <main className="main">
        <header className="top">
          <button className="ibtn" id="menu" aria-label="Toggle sidebar" onClick={toggleSide}>
            <Icon name="menu" />
          </button>
          <div className="top-title" id="title">
            {topTitle}
          </div>
          <div className="top-actions">
            {isChatView && activeMsgs.length > 0 && (
              <div className="export-wrap" ref={exportMenuRef}>
                <button
                  type="button"
                  className="ibtn"
                  id="exportChat"
                  aria-label="Export chat"
                  title="Export chat"
                  aria-expanded={exportMenuOpen}
                  aria-haspopup="menu"
                  onClick={() => setExportMenuOpen((prev) => !prev)}
                >
                  <Icon name="download" />
                </button>
                {exportMenuOpen && (
                  <div className="export-menu" role="menu" aria-label="Export format">
                    <button
                      type="button"
                      className="export-item"
                      role="menuitem"
                      onClick={() => handleExportChat('txt')}
                    >
                      <Icon name="file" />
                      <span>Download TXT</span>
                    </button>
                    <button
                      type="button"
                      className="export-item"
                      role="menuitem"
                      onClick={() => handleExportChat('md')}
                    >
                      <Icon name="file" />
                      <span>Download Markdown</span>
                    </button>
                  </div>
                )}
              </div>
            )}
            <button className="ibtn share" id="share" aria-label="Share" onClick={handleShare}>
              <Icon name="share" />
            </button>
          </div>
        </header>

        <div className="scroll" id="scroll" ref={scrollRef}>
          {isChatView ? (
            <section className="thread" id="thread">
              {activeMsgs.length === 0 && (
                <div className="welcome" id="welcome">
                  <div className="welcome-brand">
                    <img className="welcome-logo" src="/logo.png" alt="AZIZ AI" />
                    <span className="brand-type welcome-logotype">
                      <span>AZIZ</span>
                      <span className="brand-ai">AI</span>
                    </span>
                  </div>
                  <h1>How can I help you today?</h1>
                  <p>Ask a question, explore an idea, or create something new.</p>
                </div>
              )}

              <div className="msgs" id="msgs">
                {activeMsgs.map((m, msgIdx) =>
                  m.role === 'user' ? (
                    <div className="msg user" key={m.id}>
                      {editingMsgId === m.id ? (
                        <div className="edit-box">
                          <textarea
                            ref={editTextareaRef}
                            rows={3}
                            dir={editingText ? dirOf(editingText) : 'ltr'}
                            value={editingText}
                            aria-label="Edit message"
                            onChange={(e) => setEditingText(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') {
                                handleCancelEdit();
                              } else if (
                                e.key === 'Enter' &&
                                !e.shiftKey &&
                                !e.nativeEvent.isComposing &&
                                isDesktopPointer()
                              ) {
                                e.preventDefault();
                                handleSubmitEdit(m);
                              }
                            }}
                          />
                          <div className="edit-actions">
                            <button
                              type="button"
                              className="edit-btn cancel"
                              onClick={handleCancelEdit}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              className="edit-btn save"
                              disabled={isCurrentChatBusy || isPreparingFiles}
                              onClick={() => handleSubmitEdit(m)}
                            >
                              Send
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="user-col">
                          <div className="bubble" dir={dirOf(m.text)}>
                            {(() => {
                              const msgAttachments =
                                m.attachments && m.attachments.length > 0
                                  ? m.attachments
                                  : m.attachment
                                    ? [m.attachment]
                                    : [];
                              if (msgAttachments.length === 0) return null;
                              return (
                                <div className="bubble-atts" dir="ltr">
                                  {msgAttachments.map((att, idx) => (
                                    <div
                                      className="bubble-att"
                                      key={att.id || `${att.name}-${idx}`}
                                      title={att.name}
                                    >
                                      <span>{att.name}</span>
                                    </div>
                                  ))}
                                </div>
                              );
                            })()}
                            {m.text ? <div>{m.text}</div> : null}
                          </div>
                          <div className="user-acts" dir="ltr">
                            <button
                              type="button"
                              className="act"
                              aria-label="Edit message"
                              title="Edit"
                              disabled={isCurrentChatBusy || isPreparingFiles}
                              onClick={() => handleStartEdit(m)}
                            >
                              <Icon name="edit" />
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="msg bot" key={m.id}>
                      <div className="body">
                        {!m.done && !m.text && (
                          <div className="dots">
                            <i />
                            <i />
                            <i />
                          </div>
                        )}
                        {!m.done && !m.text && m.statusNote && (
                          <div className="text" dir={dirOf(m.statusNote)}>
                            {m.statusNote}
                          </div>
                        )}
                        {(m.text || m.done) && (
                          <div className="text" dir={dirOf(m.text)}>
                            <FormattedText text={m.text} showCaret={!m.done} />
                          </div>
                        )}
                        <div className={`acts${m.done ? ' show' : ''}`} dir="ltr">
                          {m.done && (
                            <>
                              <button
                                className="act"
                                aria-label="Copy"
                                title="Copy"
                                onClick={() => handleCopy(m)}
                              >
                                <Icon name={copiedId === m.id ? 'check' : 'copy'} />
                              </button>
                              <button
                                className="act"
                                aria-label="Share"
                                title="Share"
                                onClick={() => handleShareReply(m)}
                              >
                                <Icon name="share-box" />
                              </button>
                              <button
                                className={`act${speakingMsgId === m.id ? ' on' : ''}`}
                                aria-label={speakingMsgId === m.id ? 'Stop' : 'Listen'}
                                title={speakingMsgId === m.id ? 'Stop' : 'Listen'}
                                onClick={() => handleListen(m)}
                              >
                                <Icon name={speakingMsgId === m.id ? 'stop' : 'play'} />
                              </button>
                              <button
                                className="act"
                                aria-label="Like"
                                title="Like"
                                aria-pressed={reactions[m.id] === 'like'}
                                onClick={() => handleToggleReaction(m.id, 'like')}
                              >
                                <Icon name="thumbs-up" filled={reactions[m.id] === 'like'} />
                              </button>
                              <button
                                className="act"
                                aria-label="Dislike"
                                title="Dislike"
                                aria-pressed={reactions[m.id] === 'dislike'}
                                onClick={() => handleToggleReaction(m.id, 'dislike')}
                              >
                                <Icon name="thumbs-down" filled={reactions[m.id] === 'dislike'} />
                              </button>
                              <button
                                className="act"
                                aria-label="Regenerate"
                                title="Regenerate"
                                disabled={
                                  isCurrentChatBusy ||
                                  isPreparingFiles ||
                                  !activeMsgs.slice(0, msgIdx).some((prev) => prev.role === 'user')
                                }
                                onClick={() => handleRegenerate(m)}
                              >
                                <Icon name="refresh" />
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  )
                )}
              </div>
            </section>
          ) : (
            <section className="page show" id="page">
              {view === 'projects' && (
                <>
                  <h1>Projects</h1>
                  <p>Group your chats into projects.</p>
                  <div className="panel">
                    <div className="pform">
                      <input
                        id="pname"
                        placeholder="Project name"
                        maxLength={40}
                        aria-label="Project name"
                        value={projectNameInput}
                        onChange={(e) => setProjectNameInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleCreateProject();
                        }}
                      />
                      <button className="btn" id="pcreate" onClick={handleCreateProject}>
                        Create
                      </button>
                    </div>
                    <div className="plist">
                      {projects.length === 0 ? (
                        <p className="small">No projects yet.</p>
                      ) : (
                        projects.map((p) => (
                          <div className="prow" key={p.id}>
                            <button
                              className="pname"
                              onClick={() => navigate('project', p.id)}
                            >
                              {p.name}
                            </button>
                            <button
                              className="ibtn"
                              aria-label="Delete project"
                              onClick={() => handleDeleteProject(p.id)}
                            >
                              <Icon name="x" />
                            </button>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </>
              )}

              {view === 'settings' && (
                <>
                  <h1>Settings</h1>
                  <p>Basic preferences.</p>
                  <div className="panel">
                    <div className="row">
                      <span>Default reply language</span>
                      <select
                        className="sel"
                        id="lang"
                        value={prefs.lang}
                        onChange={(e) => {
                          const next = { ...prefs, lang: e.target.value };
                          setPrefs(next);
                          kv.set('aziz-prefs', next);
                          toast('Saved');
                        }}
                      >
                        {LANGS.map(([k, l]) => (
                          <option key={k} value={k}>
                            {l}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="row">
                      <span>Theme</span>
                      <select
                        className="sel"
                        id="theme"
                        value={prefs.theme}
                        onChange={(e) => {
                          const theme = e.target.value === 'dark' ? 'dark' : 'light';
                          const next: Prefs = { ...prefs, theme };
                          setPrefs(next);
                          kv.set('aziz-prefs', next);
                        }}
                      >
                        <option value="light">Light</option>
                        <option value="dark">Dark</option>
                      </select>
                    </div>
                    <div className="row">
                      <span dir="rtl">AI ماڈل</span>
                      <select
                        className="sel"
                        id="chatModel"
                        aria-label="AI ماڈل"
                        value={chatModel}
                        onChange={(e) => {
                          const saved = saveChatModel(e.target.value);
                          setChatModel(saved);
                          toast('Saved');
                        }}
                      >
                        {CHAT_MODELS.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    </div>
                    {DAILY_LIMIT_ENABLED && (
                      <div className="row">
                        <span>Messages left today</span>
                        <span className="small">
                          {messagesLeft} of {DAILY_LIMIT}
                        </span>
                      </div>
                    )}
                    <div className="row">
                      <span>Clear all chats</span>
                      <button className="btn ghost" id="clear" onClick={handleClearAllChats}>
                        Clear
                      </button>
                    </div>
                    <div className="row-col">
                      <label htmlFor="userProfile">About me and how to answer</label>
                      <p className="small profile-hint" dir="rtl">
                        یہاں اپنے بارے میں لکھیں: آپ کیا کرتے ہیں، کیا چاہتے ہیں، اور کس طرح جواب چاہتے ہیں۔
                      </p>
                      <textarea
                        id="userProfile"
                        className="profile-area"
                        rows={6}
                        dir={profileDraft ? dirOf(profileDraft) : 'ltr'}
                        value={profileDraft}
                        onChange={(e) => setProfileDraft(e.target.value)}
                      />
                      <div className="profile-foot">
                        <span className="small">{profileDraft.length}</span>
                        <button
                          type="button"
                          className="btn"
                          id="saveProfile"
                          onClick={() => {
                            const saved = saveUserProfile(profileDraft);
                            setUserProfile(saved);
                            setProfileDraft(saved);
                            toast('Saved');
                          }}
                        >
                          Save
                        </button>
                      </div>
                    </div>
                    {!isInstalled && isInstallable && (
                      <div className="row">
                        <span>Install app</span>
                        <button className="btn" id="installApp" onClick={installApp}>
                          Install app
                        </button>
                      </div>
                    )}
                    {!isInstalled && !isInstallable && isIOS && (
                      <div className="row">
                        <span>Install app</span>
                        <span className="small" dir="rtl">
                          iPhone پر Share بٹن دبائیں، پھر Add to Home Screen منتخب کریں۔
                        </span>
                      </div>
                    )}
                  </div>
                </>
              )}

              {view === 'page' && (
                <>
                  <h1>{PAGES[arg || 'help']?.[0]}</h1>
                  <p>{PAGES[arg || 'help']?.[1]}</p>
                  <div className="panel">
                    <p>This part comes in the next step.</p>
                    <button
                      className="btn ghost"
                      id="back"
                      style={{ marginTop: 14 }}
                      onClick={() => navigate('home')}
                    >
                      Back to chat
                    </button>
                  </div>
                </>
              )}
            </section>
          )}
        </div>

        {isChatView && (
          <div className="dock" id="dock">
            {pendingAttachments.length > 0 && (
              <div className="att-bar">
                {pendingAttachments.map((att, idx) => {
                  const attKind =
                    att.kind ||
                    (att.mimeType.startsWith('image/')
                      ? 'image'
                      : att.mimeType.startsWith('video/')
                        ? 'video'
                        : att.isZip
                          ? 'zip'
                          : 'document');
                  return (
                    <div className="att-chip" key={att.id || `${att.name}-${idx}`}>
                      <button
                        type="button"
                        className="att-chip-btn"
                        title={att.name}
                        onClick={() => setPreviewAtt(att)}
                      >
                        {attKind === 'image' && att.data ? (
                          <img
                            className="att-chip-thumb"
                            src={`data:${att.mimeType};base64,${att.data}`}
                            alt=""
                          />
                        ) : attKind === 'video' && att.previewUrl ? (
                          <video
                            className="att-chip-thumb"
                            src={`${att.previewUrl}#t=0.1`}
                            muted
                            playsInline
                            preload="metadata"
                          />
                        ) : (
                          <span className="att-chip-icon">
                            <Icon name="file" />
                          </span>
                        )}
                        <span className="att-chip-name">{att.name}</span>
                      </button>
                      {(att.isHtml ||
                        att.mimeType === 'text/html' ||
                        att.name.toLowerCase().endsWith('.html') ||
                        att.name.toLowerCase().endsWith('.htm')) && (
                        <div className="att-chip-actions">
                          <button
                            type="button"
                            className="att-chip-act"
                            dir="rtl"
                            disabled={isPreparingFiles}
                            onClick={(e) => {
                              e.stopPropagation();
                              const htmlText =
                                typeof att.textContent === 'string'
                                  ? att.textContent
                                  : att.data
                                    ? decodeBase64Utf8(att.data)
                                    : null;
                              if (htmlText === null || htmlText.includes('\u0000')) {
                                toast('یہ فائل نہیں پڑھی جا سکی۔');
                                return;
                              }
                              setPreviewAtt(null);
                              setViewingHtmlAtt({ ...att, textContent: htmlText });
                            }}
                          >
                            دیکھیں
                          </button>
                          <button
                            type="button"
                            className="att-chip-act"
                            dir="rtl"
                            disabled={
                              isCurrentChatBusy ||
                              isPreparingFiles ||
                              (DAILY_LIMIT_ENABLED && messagesLeft <= 0)
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              handleAnalyzeHtml(att);
                            }}
                          >
                            تجزیہ
                          </button>
                        </div>
                      )}
                      {(att.isBook || att.mimeType === 'application/pdf' || att.name.toLowerCase().endsWith('.pdf')) && (
                        <div className="att-chip-actions">
                          <button
                            type="button"
                            className="att-chip-act"
                            dir="rtl"
                            disabled={isReadingBook || isPreparingFiles}
                            onClick={async (e) => {
                              e.stopPropagation();
                              setIsReadingBook(true);
                              try {
                                const res = await fetch('/api/read-book', {
                                  method: 'POST',
                                  headers: { 'Content-Type': 'application/json' },
                                  body: JSON.stringify({
                                    pdfBase64: att.data,
                                    fileName: att.name,
                                    model: chatModel,
                                  }),
                                });
                                const data = await safeReadJson<{
                                  bookId?: string;
                                  title?: string;
                                  summary?: { id: string; title: string; date: number };
                                  message?: string;
                                  error?: string;
                                }>(res);
                                if (!res.ok || !data?.bookId) {
                                  toast('یہ کتاب نہیں پڑھی جا سکی۔ دوسری فائل آزمائیں۔');
                                  return;
                                }
                                const newSummary = data.summary || {
                                  id: data.bookId,
                                  title: data.title || att.name,
                                  date: Date.now(),
                                };
                                setSavedBooks((prev) => {
                                  const updated = [newSummary, ...prev.filter((b) => b.id !== newSummary.id)];
                                  try {
                                    localStorage.setItem('aziz_books', JSON.stringify(updated));
                                  } catch {}
                                  return updated;
                                });
                                setActiveBookId(data.bookId);
                                setActiveBookTitle(newSummary.title);
                                toast(data.message || 'کتاب پڑھ لی گئی ہے۔ اب آپ اس کے بارے میں پوچھ سکتے ہیں۔');

                                const botMsg: ChatMessage = {
                                  id: uid(),
                                  role: 'bot',
                                  text: data.message || 'کتاب پڑھ لی گئی ہے۔ اب آپ اس کے بارے میں پوچھ سکتے ہیں۔',
                                  done: true,
                                };
                                const targetView: 'home' | 'project' = view === 'project' && activeProject ? 'project' : 'home';
                                let targetId = targetView === 'project' && activeProject ? activeProject.id : activeHomeId;
                                if (targetView === 'home' && !targetId) {
                                  const newChatId = uid();
                                  targetId = newChatId;
                                  setActiveHomeId(newChatId);
                                  setHomeChats((prev) => [{ id: newChatId, title: newSummary.title, msgs: [botMsg], time: Date.now() }, ...prev]);
                                } else if (targetId) {
                                  updateActiveMessages(targetView, targetId, (msgs) => [...msgs, botMsg], true, newSummary.title);
                                }
                                incrementUsage();
                                setPendingAttachments([]);
                              } catch {
                                toast('یہ کتاب نہیں پڑھی جا سکی۔ دوسری فائل آزمائیں۔');
                              } finally {
                                setIsReadingBook(false);
                              }
                            }}
                          >
                            پڑھیں
                          </button>
                        </div>
                      )}
                      <button
                        type="button"
                        className="att-chip-rm"
                        aria-label="Remove attachment"
                        onClick={(e) => {
                          e.stopPropagation();
                          revokePreviewUrl(att.previewUrl);
                          setPreviewAtt((cur) =>
                            cur && (att.id ? cur.id === att.id : cur === att) ? null : cur
                          );
                          setViewingHtmlAtt((cur) =>
                            cur && (att.id ? cur.id === att.id : cur === att) ? null : cur
                          );
                          setPendingAttachments((prev) =>
                            prev.filter((item, itemIdx) =>
                              att.id ? item.id !== att.id : itemIdx !== idx
                            )
                          );
                        }}
                      >
                        <Icon name="x" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            <div className="box">
              <div className="att-wrap" ref={attMenuRef}>
                <input
                  ref={cameraInputRef}
                  type="file"
                  accept="image/*"
                  capture="environment"
                  style={{ display: 'none' }}
                  onChange={handleCameraAttach}
                />
                <input
                  ref={galleryInputRef}
                  type="file"
                  accept="image/*,video/*"
                  multiple
                  style={{ display: 'none' }}
                  onChange={handleGalleryAttach}
                />
                <input
                  ref={filesInputRef}
                  type="file"
                  accept=".pdf,.txt,.zip,.html,.htm,text/html,application/pdf,text/plain,application/zip"
                  style={{ display: 'none' }}
                  onChange={handleFilesAttach}
                />
                {attMenuOpen && (
                  <div className="att-menu" role="menu" aria-label="Attachment options">
                    <button
                      type="button"
                      className="att-menu-item"
                      role="menuitem"
                      onClick={() => {
                        setAttMenuOpen(false);
                        cameraInputRef.current?.click();
                      }}
                    >
                      <span className="att-menu-icon">
                        <Icon name="camera" />
                      </span>
                      <span dir="rtl">کیمرہ</span>
                    </button>
                    <button
                      type="button"
                      className="att-menu-item"
                      role="menuitem"
                      onClick={() => {
                        setAttMenuOpen(false);
                        galleryInputRef.current?.click();
                      }}
                    >
                      <span className="att-menu-icon">
                        <Icon name="gallery" />
                      </span>
                      <span dir="rtl">تصاویر</span>
                    </button>
                    <button
                      type="button"
                      className="att-menu-item"
                      role="menuitem"
                      onClick={() => {
                        setAttMenuOpen(false);
                        filesInputRef.current?.click();
                      }}
                    >
                      <span className="att-menu-icon">
                        <Icon name="paperclip" />
                      </span>
                      <span dir="rtl">فائلیں</span>
                    </button>
                  </div>
                )}
                <button
                  type="button"
                  className="tbtn"
                  id="attach"
                  aria-label="Attach file"
                  aria-expanded={attMenuOpen}
                  aria-haspopup="menu"
                  disabled={isCurrentChatBusy || isPreparingFiles}
                  onClick={() => setAttMenuOpen((prev) => !prev)}
                >
                  <Icon name="plus" />
                </button>
              </div>
              <textarea
                ref={textareaRef}
                id="input"
                rows={1}
                placeholder="Message AZIZ AI"
                aria-label="Message"
                dir={inputText ? dirOf(inputText) : 'ltr'}
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === 'Enter' &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing &&
                    isDesktopPointer()
                  ) {
                    e.preventDefault();
                    handleSend();
                  }
                }}
              />
              <button
                type="button"
                className={`tbtn${isRecording ? ' rec' : ''}`}
                id="mic"
                aria-label={isRecording ? 'Stop voice input' : 'Voice input'}
                title={isRecording ? 'Stop voice input' : 'Voice input'}
                onClick={handleMicClick}
              >
                <Icon name="mic" />
              </button>
              {isCurrentChatBusy ? (
                <button
                  type="button"
                  className="send"
                  id="stopGen"
                  aria-label="Stop generating"
                  title="Stop"
                  onClick={handleStopGenerating}
                >
                  <Icon name="stop" />
                </button>
              ) : (
                <button
                  type="button"
                  className="send"
                  id="send"
                  aria-label="Send message"
                  disabled={isPreparingFiles || (DAILY_LIMIT_ENABLED && messagesLeft <= 0)}
                  onClick={handleSend}
                >
                  <Icon name="up" />
                </button>
              )}
            </div>
            {DAILY_LIMIT_ENABLED && (
              <p className="note" id="note">
                {messagesLeft > 0
                  ? `Messages left today: ${messagesLeft} · Enter to send · Shift + Enter for a new line`
                  : 'Daily limit reached'}
              </p>
            )}
          </div>
        )}
      </main>

      {previewAtt &&
        (() => {
          const previewKind =
            previewAtt.kind ||
            (previewAtt.mimeType.startsWith('image/')
              ? 'image'
              : previewAtt.mimeType.startsWith('video/')
                ? 'video'
                : previewAtt.isZip
                  ? 'zip'
                  : 'document');

          if (previewKind === 'image') {
            return (
              <div
                className="preview-backdrop preview-backdrop-image"
                role="dialog"
                aria-modal="true"
                aria-label={previewAtt.name}
                onClick={() => setPreviewAtt(null)}
              >
                <img
                  className="preview-img-full"
                  src={`data:${previewAtt.mimeType};base64,${previewAtt.data}`}
                  alt={previewAtt.name}
                />
              </div>
            );
          }

          if (previewKind === 'video') {
            return (
              <div
                className="preview-backdrop"
                role="dialog"
                aria-modal="true"
                aria-label={previewAtt.name}
                onClick={() => setPreviewAtt(null)}
              >
                <div className="preview-card" onClick={(e) => e.stopPropagation()}>
                  <div className="preview-head">
                    <span className="preview-title" title={previewAtt.name}>
                      {previewAtt.name}
                    </span>
                    <button
                      type="button"
                      className="preview-close"
                      aria-label="Close preview"
                      onClick={() => setPreviewAtt(null)}
                    >
                      <Icon name="x" />
                    </button>
                  </div>
                  {previewAtt.previewUrl && (
                    <video
                      className="preview-video"
                      src={previewAtt.previewUrl}
                      controls
                      autoPlay
                      playsInline
                    />
                  )}
                </div>
              </div>
            );
          }

          return (
            <div
              className="preview-backdrop"
              role="dialog"
              aria-modal="true"
              aria-label={previewAtt.name}
              onClick={() => setPreviewAtt(null)}
            >
              <div className="preview-card" onClick={(e) => e.stopPropagation()}>
                <div className="preview-head">
                  <span className="preview-title">File preview</span>
                  <button
                    type="button"
                    className="preview-close"
                    aria-label="Close preview"
                    onClick={() => setPreviewAtt(null)}
                  >
                    <Icon name="x" />
                  </button>
                </div>
                <div className="preview-file-info">
                  <div className="preview-file-icon">
                    <Icon name="file" />
                  </div>
                  <div className="preview-file-meta">
                    <div className="preview-file-name">{previewAtt.name}</div>
                    <div className="preview-file-size">{formatFileSize(previewAtt.size)}</div>
                  </div>
                </div>
              </div>
            </div>
          );
        })()}

      {viewingHtmlAtt && (
        <div
          className="html-viewer"
          role="dialog"
          aria-modal="true"
          aria-label={viewingHtmlAtt.name}
        >
          <div className="html-viewer-head" dir="ltr">
            <span className="html-viewer-title" title={viewingHtmlAtt.name}>
              {viewingHtmlAtt.name}
            </span>
            <button
              type="button"
              className="preview-close"
              aria-label="Close HTML preview"
              onClick={() => setViewingHtmlAtt(null)}
            >
              <Icon name="x" />
            </button>
          </div>
          <iframe
            className="html-viewer-frame"
            title={viewingHtmlAtt.name}
            srcDoc={viewingHtmlAtt.textContent || ''}
            sandbox="allow-scripts allow-forms"
          />
        </div>
      )}

      <div className={`toast${toastVisible ? ' show' : ''}`} id="toast">
        {toastMsg}
      </div>
    </div>
  );
}
