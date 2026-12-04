import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FormattedText } from './components/FormattedText';
import { Icon } from './components/Icons';
import {
  DAILY_LIMIT,
  DAILY_LIMIT_ENABLED,
  FRIENDLY_ERRORS,
  IMAGE_JPEG_QUALITY,
  LANGS,
  MAX_FILE_BYTES,
  MAX_IMAGES_PER_MSG,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_SIDE,
  MAX_SAVED_CHATS,
  MAX_USER_PROFILE_CHARS,
  MAX_VIDEOS_PER_MSG,
  MAX_VIDEO_BYTES,
  MAX_ZIP_BYTES,
  PAGES,
} from './constants';
import type {
  Attachment,
  ChatMessage,
  HomeChat,
  PendingJob,
  Prefs,
  Project,
  ViewType,
} from './types';
import {
  addPendingJob,
  clearPendingJobs,
  clearSavedChats,
  dirOf,
  getMessagesLeft,
  incrementUsage,
  kv,
  loadLastOpen,
  loadPendingJobs,
  loadSavedChats,
  loadSavedProjects,
  loadUserProfile,
  removePendingJob,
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
  | { kind: 'document'; mimeType: string }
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
  const [projects, setProjects] = useState<Project[]>(initialState.projects);
  const [homeChats, setHomeChats] = useState<HomeChat[]>(initialState.homeChats);
  const [activeHomeId, setActiveHomeId] = useState<string | null>(initialState.activeHomeId);
  const [view, setView] = useState<ViewType>(initialState.view);
  const [arg, setArg] = useState<string | null>(initialState.arg);

  const [inputText, setInputText] = useState('');
  const [pendingAttachments, setPendingAttachments] = useState<Attachment[]>([]);
  const [isPreparingFiles, setIsPreparingFiles] = useState(false);
  const [activeJobs, setActiveJobs] = useState<Array<{ jobId: string; chatKey: string }>>([]);
  const [preparingChatKeys, setPreparingChatKeys] = useState<string[]>([]);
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
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [userProfile, setUserProfile] = useState<string>(() => loadUserProfile());
  const [profileDraft, setProfileDraft] = useState<string>(() => loadUserProfile());
  const { isInstallable, isInstalled, isIOS, installApp } = usePWAInstall();

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const activePollsRef = useRef<Map<string, () => void>>(new Map());
  const uploadAbortsRef = useRef<Set<AbortController>>(new Set());
  const pendingAttachmentsRef = useRef<Attachment[]>([]);
  pendingAttachmentsRef.current = pendingAttachments;
  const currentViewingRef = useRef<{
    view: ViewType;
    activeHomeId: string | null;
    arg: string | null;
  }>({ view, activeHomeId, arg });
  currentViewingRef.current = { view, activeHomeId, arg };

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);

  const ttsAbortRef = useRef<AbortController | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const ttsGenRef = useRef(0);

  const isNarrow = () => window.matchMedia('(max-width:800px)').matches;
  const isDesktopPointer = () => window.matchMedia('(hover:hover) and (pointer:fine)').matches;

  const toast = useCallback((msg: string) => {
    setToastMsg(msg);
    setToastVisible(true);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastVisible(false);
    }, 2200);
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

  const stopAllPollsAndUploads = useCallback(() => {
    for (const cancel of activePollsRef.current.values()) {
      cancel();
    }
    activePollsRef.current.clear();
    for (const ctrl of uploadAbortsRef.current) {
      ctrl.abort();
    }
    uploadAbortsRef.current.clear();
    setActiveJobs([]);
    setPreparingChatKeys([]);
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      stopAllPollsAndUploads();
      stopAudio();
      if (mediaStreamRef.current) {
        mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      }
    };
  }, [stopAllPollsAndUploads, stopAudio]);

  const activeProject = view === 'project' ? projects.find((p) => p.id === arg) || null : null;
  const activeHomeChat = activeHomeId ? homeChats.find((c) => c.id === activeHomeId) || null : null;
  const activeMsgs: ChatMessage[] =
    view === 'project' ? activeProject?.msgs || [] : activeHomeChat?.msgs || [];

  const isChatView = view === 'home' || view === 'project';
  const currentChatKey =
    view === 'project' && activeProject
      ? `project:${activeProject.id}`
      : view === 'home' && activeHomeId
        ? `home:${activeHomeId}`
        : null;
  const isCurrentChatBusy = Boolean(
    currentChatKey &&
      (preparingChatKeys.includes(currentChatKey) ||
        activeJobs.some((j) => j.chatKey === currentChatKey))
  );

  const navigate = useCallback(
    (nextView: ViewType, nextArg: string | null = null) => {
      stopAudio();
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

  const startJobPolling = useCallback(
    (opts: {
      jobId: string;
      targetView: 'home' | 'project';
      targetId: string;
      botId: string;
      chatTitle?: string;
      restoreOnFail?: ChatMessage[];
      allowImmediateDone?: boolean;
    }) => {
      if (activePollsRef.current.has(opts.jobId)) return;

      const chatKey = `${opts.targetView}:${opts.targetId}`;
      setActiveJobs((prev) =>
        prev.some((j) => j.jobId === opts.jobId) ? prev : [...prev, { jobId: opts.jobId, chatKey }]
      );

      let disposed = false;
      let finalized = false;
      let pollInFlight = false;
      let isFirstPoll = Boolean(opts.allowImmediateDone);
      let consecutiveFailures = 0;

      let queuedLength = 0;
      let rawPending = '';
      const wordQueue: string[] = [];
      let shownText = '';
      let jobTerminal: { status: 'done' | 'error'; text: string; error?: string } | null = null;

      let pollTimer: number | null = null;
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
            if (rawPending.length > 60) {
              wordQueue.push(rawPending);
              rawPending = '';
            }
            break;
          }
          wordQueue.push(match[0]);
          rawPending = rawPending.slice(match[0].length);
        }
      };

      const stopNetworkPolling = () => {
        if (pollTimer !== null) {
          window.clearInterval(pollTimer);
          pollTimer = null;
        }
        document.removeEventListener('visibilitychange', onVisibilityOrOnline);
        window.removeEventListener('focus', onVisibilityOrOnline);
        window.removeEventListener('online', onVisibilityOrOnline);
      };

      const cleanup = () => {
        if (disposed) return;
        disposed = true;
        stopNetworkPolling();
        if (wordTimer !== null) {
          window.clearInterval(wordTimer);
          wordTimer = null;
        }
        activePollsRef.current.delete(opts.jobId);
        setActiveJobs((prev) => prev.filter((j) => j.jobId !== opts.jobId));
      };

      const finalizeDone = (finalText: string) => {
        if (finalized) return;
        finalized = true;
        cleanup();
        incrementUsage();
        setMessagesLeft(getMessagesLeft());
        removePendingJob(opts.jobId);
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
        removePendingJob(opts.jobId);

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

      const pollOnce = async () => {
        if (disposed || finalized || pollInFlight || jobTerminal) return;
        pollInFlight = true;
        try {
          const res = await fetch(`/api/jobs/${encodeURIComponent(opts.jobId)}`, {
            method: 'GET',
            cache: 'no-store',
          });
          if (disposed || finalized) return;

          if (res.status === 404) {
            finalizeError('', FRIENDLY_ERRORS.UNKNOWN);
            return;
          }

          const data = await safeReadJson<{
            id?: string;
            status?: 'running' | 'done' | 'error';
            text?: string;
            error?: string;
            errorCode?: string;
            errorType?: string;
          }>(res);

          if (!res.ok) {
            if (res.status >= 400 && res.status < 500) {
              const friendlyErr = resolveClientErrorMessage(res, data, null);
              finalizeError('', friendlyErr);
              return;
            }
            consecutiveFailures += 1;
            if (consecutiveFailures >= 30) {
              finalizeError('', resolveClientErrorMessage(res, data, null));
            }
            return;
          }

          if (!data || !data.status) {
            consecutiveFailures += 1;
            if (consecutiveFailures >= 30) {
              finalizeError('', FRIENDLY_ERRORS.UNKNOWN);
            }
            return;
          }

          consecutiveFailures = 0;
          const serverText = typeof data.text === 'string' ? data.text : '';

          if (isFirstPoll && (data.status === 'done' || data.status === 'error')) {
            isFirstPoll = false;
            const cleanText = serverText.trimStart();
            if (data.status === 'done') {
              if (cleanText) {
                finalizeDone(cleanText);
              } else {
                finalizeError('', FRIENDLY_ERRORS.UNKNOWN);
              }
            } else {
              finalizeError(cleanText, data.error || FRIENDLY_ERRORS.UNKNOWN);
            }
            return;
          }
          isFirstPoll = false;

          if (serverText.length > queuedLength) {
            const delta = serverText.slice(queuedLength);
            queuedLength = serverText.length;
            pushRawText(delta);
          }

          if (data.status === 'done') {
            stopNetworkPolling();
            if (rawPending) {
              wordQueue.push(rawPending);
              rawPending = '';
            }
            jobTerminal = { status: 'done', text: serverText };
          } else if (data.status === 'error') {
            stopNetworkPolling();
            if (rawPending) {
              wordQueue.push(rawPending);
              rawPending = '';
            }
            jobTerminal = {
              status: 'error',
              text: serverText,
              error: data.error || FRIENDLY_ERRORS.UNKNOWN,
            };
          }
        } catch {
          if (disposed || finalized) return;
          consecutiveFailures += 1;
          if (consecutiveFailures >= 60) {
            finalizeError('', FRIENDLY_ERRORS.NETWORK_ERROR);
          }
        } finally {
          pollInFlight = false;
        }
      };

      function onVisibilityOrOnline() {
        if (document.visibilityState === 'visible') {
          void pollOnce();
        }
      }

      wordTimer = window.setInterval(() => {
        if (disposed || finalized) return;
        if (wordQueue.length > 0) {
          const takeCount = wordQueue.length > 40 ? 3 : wordQueue.length > 15 ? 2 : 1;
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
        } else if (jobTerminal) {
          if (rawPending) {
            shownText += rawPending;
            rawPending = '';
          }
          const finalClean = (jobTerminal.text || shownText).trimStart();
          if (jobTerminal.status === 'done') {
            if (finalClean) {
              finalizeDone(finalClean);
            } else {
              finalizeError('', FRIENDLY_ERRORS.UNKNOWN);
            }
          } else {
            finalizeError(finalClean, jobTerminal.error || FRIENDLY_ERRORS.UNKNOWN);
          }
        }
      }, 24);

      activePollsRef.current.set(opts.jobId, cleanup);
      document.addEventListener('visibilitychange', onVisibilityOrOnline);
      window.addEventListener('focus', onVisibilityOrOnline);
      window.addEventListener('online', onVisibilityOrOnline);
      pollTimer = window.setInterval(() => {
        void pollOnce();
      }, 1000);
      void pollOnce();
    },
    [scrollDownIfViewing, updateActiveMessages]
  );

  useEffect(() => {
    const pendingJobs: PendingJob[] = loadPendingJobs();
    if (pendingJobs.length === 0) return;

    const currentProjects = loadSavedProjects();
    const currentChats = loadSavedChats();

    for (const job of pendingJobs) {
      if (job.view === 'project' && !currentProjects.some((p) => p.id === job.chatId)) {
        removePendingJob(job.jobId);
        continue;
      }

      if (job.view === 'home' && !currentChats.some((c) => c.id === job.chatId)) {
        // Still poll the job so its finished reply gets attached cleanly
      }

      updateActiveMessages(
        job.view,
        job.chatId,
        (msgs) => {
          if (msgs.some((m) => m.id === job.botMsgId)) return msgs;
          return [
            ...msgs,
            {
              id: job.botMsgId,
              role: 'bot',
              text: '',
              done: false,
            },
          ];
        },
        false,
        job.chatTitle
      );

      startJobPolling({
        jobId: job.jobId,
        targetView: job.view,
        targetId: job.chatId,
        botId: job.botMsgId,
        chatTitle: job.chatTitle,
        allowImmediateDone: true,
      });
    }

    return () => {
      for (const cancel of activePollsRef.current.values()) {
        cancel();
      }
      activePollsRef.current.clear();
    };
  }, [startJobPolling, updateActiveMessages]);

  const handleSend = async () => {
    if (isCurrentChatBusy || isPreparingFiles) return;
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

    const chatKey = `${targetView}:${targetId}`;
    if (preparingChatKeys.includes(chatKey) || activeJobs.some((j) => j.chatKey === chatKey)) {
      return;
    }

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
    setPreparingChatKeys((prev) => (prev.includes(chatKey) ? prev : [...prev, chatKey]));
    window.requestAnimationFrame(scrollDown);

    const controller = new AbortController();
    uploadAbortsRef.current.add(controller);

    const finishPreparing = () => {
      uploadAbortsRef.current.delete(controller);
      setPreparingChatKeys((prev) => prev.filter((k) => k !== chatKey));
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

      if (extracted.files.length === 0) {
        updateActiveMessages(
          targetView,
          targetId,
          (msgs) =>
            msgs.map((m) =>
              m.id === botId
                ? {
                    ...m,
                    text: 'اس ZIP فائل میں تجزیے کے لیے کوئی قابلِ مطالعہ کوڈ یا ٹیکسٹ فائل نہیں ملی۔',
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

      try {
        const res = await fetch('/api/jobs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            kind: 'zip',
            zipName: extracted.zipName,
            userPrompt: text,
            files: extracted.files,
            envFiles: extracted.envFiles,
            skippedItems: extracted.skippedItems,
            omittedFiles: extracted.omittedFiles,
          }),
        });

        const data = await safeReadJson<{
          id?: string;
          error?: string;
          errorCode?: string;
          errorType?: string;
        }>(res);

        if (!res.ok || !data?.id) {
          const friendlyErr = resolveClientErrorMessage(res, data, null);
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
          return;
        }

        addPendingJob({
          jobId: data.id,
          chatId: targetId,
          view: targetView,
          botMsgId: botId,
          chatTitle,
          createdAt: Date.now(),
        });
        updateActiveMessages(targetView, targetId, (msgs) => msgs, true, chatTitle);
        startJobPolling({
          jobId: data.id,
          targetView,
          targetId,
          botId,
          chatTitle,
        });
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') {
          updateActiveMessages(targetView, targetId, (msgs) => msgs.filter((m) => m.id !== botId));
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
      } finally {
        finishPreparing();
      }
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

    const buildChatRequestBody = (conversationForApi: ChatMessage[]) =>
      JSON.stringify({
        defaultLang: prefs.lang,
        userProfile: userProfile.trim() ? userProfile : undefined,
        messages: conversationForApi.map((m) => {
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

    const conversationForApi = [...existingMsgs, currentUserMsg];

    try {
      const res = await fetch('/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: buildChatRequestBody(conversationForApi),
      });

      const data = await safeReadJson<{
        id?: string;
        error?: string;
        errorCode?: string;
        errorType?: string;
      }>(res);

      if (!res.ok || !data?.id) {
        const friendlyErr = resolveClientErrorMessage(res, data, null);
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
        return;
      }

      addPendingJob({
        jobId: data.id,
        chatId: targetId,
        view: targetView,
        botMsgId: botId,
        chatTitle,
        createdAt: Date.now(),
      });
      updateActiveMessages(targetView, targetId, (msgs) => msgs, true, chatTitle);
      startJobPolling({
        jobId: data.id,
        targetView,
        targetId,
        botId,
        chatTitle,
      });
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        updateActiveMessages(targetView, targetId, (msgs) => msgs.filter((m) => m.id !== botId));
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
    } finally {
      finishPreparing();
    }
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
    const previousTail = activeMsgs.slice(botIdx);
    const newBotId = uid();
    const botPlaceholder: ChatMessage = {
      id: newBotId,
      role: 'bot',
      text: '',
      done: false,
    };
    const chatKey = `${targetView}:${targetId}`;

    updateActiveMessages(
      targetView,
      targetId,
      () => [...conversationForApi, botPlaceholder],
      false,
      chatTitle
    );
    setPreparingChatKeys((prev) => (prev.includes(chatKey) ? prev : [...prev, chatKey]));
    window.requestAnimationFrame(scrollDown);

    const controller = new AbortController();
    uploadAbortsRef.current.add(controller);

    try {
      const res = await fetch('/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          defaultLang: prefs.lang,
          userProfile: userProfile.trim() ? userProfile : undefined,
          messages: conversationForApi.map((m) => {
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
      });

      const data = await safeReadJson<{
        id?: string;
        error?: string;
        errorCode?: string;
        errorType?: string;
      }>(res);

      if (!res.ok || !data?.id) {
        const friendlyErr = resolveClientErrorMessage(res, data, null);
        const errBot: ChatMessage = {
          id: uid(),
          role: 'bot',
          text: friendlyErr,
          done: true,
          isError: true,
        };
        updateActiveMessages(
          targetView,
          targetId,
          (msgs) => {
            const out: ChatMessage[] = [];
            for (const m of msgs) {
              if (m.id === newBotId) {
                out.push(...previousTail, errBot);
              } else {
                out.push(m);
              }
            }
            return out;
          },
          true,
          chatTitle
        );
        return;
      }

      addPendingJob({
        jobId: data.id,
        chatId: targetId,
        view: targetView,
        botMsgId: newBotId,
        chatTitle,
        createdAt: Date.now(),
      });
      updateActiveMessages(targetView, targetId, (msgs) => msgs, true, chatTitle);
      startJobPolling({
        jobId: data.id,
        targetView,
        targetId,
        botId: newBotId,
        chatTitle,
        restoreOnFail: previousTail,
      });
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        updateActiveMessages(targetView, targetId, (msgs) => {
          const out: ChatMessage[] = [];
          for (const m of msgs) {
            if (m.id === newBotId) {
              out.push(...previousTail);
            } else {
              out.push(m);
            }
          }
          return out;
        });
        return;
      }
      const friendlyErr = resolveClientErrorMessage(null, null, err);
      const errBot: ChatMessage = {
        id: uid(),
        role: 'bot',
        text: friendlyErr,
        done: true,
        isError: true,
      };
      updateActiveMessages(
        targetView,
        targetId,
        (msgs) => {
          const out: ChatMessage[] = [];
          for (const m of msgs) {
            if (m.id === newBotId) {
              out.push(...previousTail, errBot);
            } else {
              out.push(m);
            }
          }
          return out;
        },
        true,
        chatTitle
      );
    } finally {
      uploadAbortsRef.current.delete(controller);
      setPreparingChatKeys((prev) => prev.filter((k) => k !== chatKey));
    }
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

  const handleMicClick = async () => {
    if (isTranscribing) return;

    if (isRecording) {
      mediaRecorderRef.current?.stop();
      return;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('Microphone is not supported in this browser.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;

      const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
      const supportedType = candidates.find(
        (t) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(t)
      );

      const recorder = supportedType
        ? new MediaRecorder(stream, { mimeType: supportedType })
        : new MediaRecorder(stream);

      audioChunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          audioChunksRef.current.push(e.data);
        }
      };

      recorder.onstop = async () => {
        setIsRecording(false);
        stream.getTracks().forEach((t) => t.stop());
        mediaStreamRef.current = null;
        mediaRecorderRef.current = null;

        const mimeType = recorder.mimeType || supportedType || 'audio/webm';
        const blob = new Blob(audioChunksRef.current, { type: mimeType });
        audioChunksRef.current = [];

        if (blob.size === 0) {
          toast('No audio recorded');
          return;
        }

        setIsTranscribing(true);
        toast('Transcribing...');

        try {
          const base64 = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => {
              const result = typeof reader.result === 'string' ? reader.result : '';
              const comma = result.indexOf(',');
              resolve(comma >= 0 ? result.slice(comma + 1) : result);
            };
            reader.onerror = () => reject(new Error('Failed to read recorded audio.'));
            reader.readAsDataURL(blob);
          });

          const res = await fetch('/api/transcribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ audioBase64: base64, mimeType }),
          });
          if (!res.ok) {
            const errData = await safeReadJson<ApiErrorPayload>(res);
            const friendlyErr = resolveClientErrorMessage(res, errData, null);
            toast(friendlyErr);
            appendErrorToChat(friendlyErr);
            return;
          }

          const data = await safeReadJson<{
            text?: string;
            error?: string;
            errorCode?: string;
            errorType?: string;
          }>(res);

          if (!data || data.error) {
            const friendlyErr = resolveClientErrorMessage(res, data, null);
            toast(friendlyErr);
            appendErrorToChat(friendlyErr);
            return;
          }

          const transcript = (data.text || '').trim();
          if (!transcript) {
            toast('No speech detected');
            return;
          }

          setInputText((prev) => (prev ? `${prev.trimEnd()} ${transcript}` : transcript));
          window.requestAnimationFrame(() => {
            growTextarea();
            textareaRef.current?.focus();
          });
        } catch (err) {
          const friendlyErr = resolveClientErrorMessage(null, null, err);
          toast(friendlyErr);
          appendErrorToChat(friendlyErr);
        } finally {
          setIsTranscribing(false);
        }
      };

      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsRecording(true);
      toast('Listening... tap mic again to stop');
    } catch (err) {
      const name = (err as { name?: string })?.name || '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
        toast('Microphone permission denied. Please allow access in your browser.');
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        toast('No microphone found on this device.');
      } else {
        toast(FRIENDLY_ERRORS.UNKNOWN);
      }
    }
  };

  const handleAttachFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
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
    let hasMedia = imageCount > 0 || videoCount > 0;
    let addedDoc = false;
    let warningMsg = '';

    setIsPreparingFiles(true);
    try {
      for (const file of selectedFiles) {
        const classified = classifySelectedFile(file);

        if (classified.kind === 'unsupported') {
          warningMsg = classified.reason;
          continue;
        }

        if (classified.kind === 'zip') {
          if (hasMedia || addedDoc || selectedFiles.length > 1) {
            warningMsg = 'ZIP فائل کو دوسری فائلوں کے ساتھ نہیں بھیجا جا سکتا، اسے اکیلے بھیجیں۔';
            continue;
          }
          if (file.size > MAX_ZIP_BYTES) {
            warningMsg = 'ZIP فائل کا سائز 20 MB سے زیادہ نہیں ہونا چاہیے۔';
            continue;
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
          break;
        }

        if (classified.kind === 'document') {
          if (hasMedia || addedDoc || current.length > 0) {
            warningMsg = 'PDF یا ٹیکسٹ فائل ایک وقت میں ایک ہی بھیجی جا سکتی ہے۔';
            continue;
          }
          if (file.size > MAX_FILE_BYTES) {
            warningMsg = 'فائل کا سائز 12 MB سے زیادہ نہیں ہونا چاہیے۔';
            continue;
          }
          try {
            const base64 = await readFileAsBase64(file);
            addedDoc = true;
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
            warningMsg = 'فائل پڑھی نہیں جا سکی۔';
          }
          continue;
        }

        if (classified.kind === 'image') {
          if (addedDoc) {
            warningMsg = 'PDF یا ٹیکسٹ فائل ایک وقت میں ایک ہی بھیجی جا سکتی ہے۔';
            continue;
          }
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
            hasMedia = true;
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
              if (prev.some((a) => a.isZip || a.kind === 'zip' || a.kind === 'document')) return prev;
              return [...prev, imgAtt];
            });
          } catch {
            warningMsg = 'تصویر پڑھی نہیں جا سکی۔';
          }
          continue;
        }

        if (classified.kind === 'video') {
          if (addedDoc) {
            warningMsg = 'PDF یا ٹیکسٹ فائل ایک وقت میں ایک ہی بھیجی جا سکتی ہے۔';
            continue;
          }
          if (file.size > MAX_VIDEO_BYTES) {
            warningMsg = 'ویڈیو کا سائز 100 MB سے زیادہ نہیں ہونا چاہیے۔';
            continue;
          }
          if (videoCount >= MAX_VIDEOS_PER_MSG) {
            warningMsg = 'زیادہ سے زیادہ 10 ویڈیوز منسلک کی جا سکتی ہیں۔';
            continue;
          }
          videoCount++;
          hasMedia = true;
          const vidAtt: Attachment = {
            id: uid(),
            kind: 'video',
            name: file.name,
            mimeType: classified.mimeType,
            data: '',
            size: file.size,
            file,
          };
          setPendingAttachments((prev) => {
            const prevVideos = prev.filter((a) => a.kind === 'video').length;
            if (prevVideos >= MAX_VIDEOS_PER_MSG) return prev;
            if (prev.some((a) => a.isZip || a.kind === 'zip' || a.kind === 'document')) return prev;
            return [...prev, vidAtt];
          });
        }
      }

      if (warningMsg) {
        toast(warningMsg);
      }
    } finally {
      setIsPreparingFiles(false);
    }
  };

  const handleNewChat = () => {
    stopAudio();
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
    stopAllPollsAndUploads();
    clearPendingJobs();
    stopAudio();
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

  return (
    <div className={`app${collapsed ? ' collapsed' : ''}`} id="app">
      <aside className={`side${mobileOpen ? ' open' : ''}`} id="side">
        <div className="side-head">
          <div className="brand">AZIZ AI</div>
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

        <div className="hist-wrap" id="hist">
          {homeChats.length === 0 ? (
            <p className="hist-empty">Your chats will appear here.</p>
          ) : (
            homeChats.map((chat) => (
              <button
                key={chat.id}
                className={`hist${view === 'home' && activeHomeId === chat.id ? ' active' : ''}`}
                title={chat.title}
                onClick={() => {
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
          <button className="ibtn share" id="share" aria-label="Share" onClick={handleShare}>
            <Icon name="share" />
          </button>
        </header>

        <div className="scroll" id="scroll" ref={scrollRef}>
          {isChatView ? (
            <section className="thread" id="thread">
              {activeMsgs.length === 0 && (
                <div className="welcome" id="welcome">
                  <h1>How can I help you today?</h1>
                  <p>Ask a question, explore an idea, or create something new.</p>
                </div>
              )}

              <div className="msgs" id="msgs">
                {activeMsgs.map((m, msgIdx) =>
                  m.role === 'user' ? (
                    <div className="msg user" key={m.id}>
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
                        maxLength={MAX_USER_PROFILE_CHARS}
                        dir={profileDraft ? dirOf(profileDraft) : 'ltr'}
                        value={profileDraft}
                        onChange={(e) =>
                          setProfileDraft(e.target.value.slice(0, MAX_USER_PROFILE_CHARS))
                        }
                      />
                      <div className="profile-foot">
                        <span className="small">
                          {profileDraft.length}/{MAX_USER_PROFILE_CHARS}
                        </span>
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
                {pendingAttachments.map((att, idx) => (
                  <div className="att-chip" key={att.id || `${att.name}-${idx}`}>
                    <span className="att-chip-name" title={att.name}>
                      {att.name}
                    </span>
                    <button
                      className="att-chip-rm"
                      aria-label="Remove attachment"
                      onClick={() =>
                        setPendingAttachments((prev) =>
                          prev.filter((item, itemIdx) =>
                            att.id ? item.id !== att.id : itemIdx !== idx
                          )
                        )
                      }
                    >
                      <Icon name="x" />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="box">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp,video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm,application/pdf,text/*,.txt,.md,.csv,.json,.js,.ts,.tsx,.jsx,.py,.html,.css,.zip,application/zip,application/x-zip-compressed"
                style={{ display: 'none' }}
                onChange={handleAttachFile}
              />
              <button
                className="tbtn"
                id="attach"
                aria-label="Attach file"
                disabled={isCurrentChatBusy || isPreparingFiles}
                onClick={() => fileInputRef.current?.click()}
              >
                <Icon name="plus" />
              </button>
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
                className={`tbtn${isRecording ? ' rec' : ''}`}
                id="mic"
                aria-label="Voice input"
                disabled={isTranscribing}
                onClick={handleMicClick}
              >
                <Icon name="mic" />
              </button>
              <button
                className="send"
                id="send"
                aria-label="Send message"
                disabled={
                  isCurrentChatBusy ||
                  isPreparingFiles ||
                  (DAILY_LIMIT_ENABLED && messagesLeft <= 0)
                }
                onClick={handleSend}
              >
                <Icon name="up" />
              </button>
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

      <div className={`toast${toastVisible ? ' show' : ''}`} id="toast">
        {toastMsg}
      </div>
    </div>
  );
}
