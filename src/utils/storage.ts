import {
  CHAT_MODELS,
  DAILY_LIMIT,
  DEFAULT_CHAT_MODEL,
  MAX_SAVED_CHATS,
  RTL,
  type ChatModel,
} from '../constants';
import type {
  ChatMessage,
  HomeChat,
  LastOpenState,
  Project,
  Usage,
} from '../types';

const CHATS_KEY = 'aziz-chats';
const PROJECTS_KEY = 'aziz-projects';
const LAST_OPEN_KEY = 'aziz-last-open';
const USER_PROFILE_KEY = 'aziz-user-profile';
const CHAT_MODEL_KEY = 'aziz-chat-model';

export const kv = {
  get<T>(k: string, d: T): T {
    try {
      const v = localStorage.getItem(k);
      return v === null ? d : (JSON.parse(v) as T);
    } catch {
      return d;
    }
  },
  set(k: string, v: unknown): void {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {
      // Ignore storage quota errors cleanly
    }
  },
  remove(k: string): void {
    try {
      localStorage.removeItem(k);
    } catch {
      // Ignore storage errors cleanly
    }
  },
};

export const uid = (): string => Math.random().toString(36).slice(2, 10);

export const dirOf = (text: string): 'rtl' | 'ltr' => (RTL.test(text) ? 'rtl' : 'ltr');

export function getUsage(): Usage {
  const u = kv.get<Partial<Usage>>('aziz-usage', {});
  const today = new Date().toDateString();
  return u.day === today && typeof u.n === 'number' ? { day: today, n: u.n } : { day: today, n: 0 };
}

export function getMessagesLeft(): number {
  return Math.max(0, DAILY_LIMIT - getUsage().n);
}

export function incrementUsage(): Usage {
  const u = getUsage();
  const next = { day: u.day, n: u.n + 1 };
  kv.set('aziz-usage', next);
  return next;
}

function sanitizeAttachmentForSave(att: ChatMessage['attachment'], stripAttachmentData: boolean) {
  if (!att) return undefined;
  return {
    id: att.id,
    kind: att.kind,
    name: att.name,
    mimeType: att.mimeType,
    size: att.size,
    isZip: att.isZip,
    fileUri: att.fileUri,
    geminiFileName: att.geminiFileName,
    expiresAt: att.expiresAt,
    data: stripAttachmentData ? '' : att.data,
  };
}

function sanitizeMessagesForSave(msgs: ChatMessage[], stripAttachmentData: boolean): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of msgs) {
    if (!m || (m.role !== 'user' && m.role !== 'bot')) continue;
    if (m.role === 'bot' && !m.done) continue;
    const rawAttachments = Array.isArray(m.attachments)
      ? m.attachments
      : m.attachment
        ? [m.attachment]
        : [];
    const attachments = rawAttachments
      .map((a) => sanitizeAttachmentForSave(a, stripAttachmentData))
      .filter((a): a is NonNullable<typeof a> => Boolean(a));

    out.push({
      id: m.id,
      role: m.role,
      text: m.text,
      done: m.role === 'bot' ? true : undefined,
      isError: m.isError || undefined,
      attachments: attachments.length > 0 ? attachments : undefined,
    });
  }
  return out;
}

export function loadSavedChats(): HomeChat[] {
  try {
    const raw = localStorage.getItem(CHATS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const valid: HomeChat[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Partial<HomeChat>;
      if (typeof obj.id !== 'string' || typeof obj.title !== 'string' || !Array.isArray(obj.msgs)) {
        continue;
      }
      const msgs = sanitizeMessagesForSave(obj.msgs, false);
      if (msgs.length === 0) continue;
      valid.push({
        id: obj.id,
        title: obj.title,
        msgs,
        time: typeof obj.time === 'number' ? obj.time : 0,
      });
    }
    valid.sort((a, b) => b.time - a.time);
    return valid.slice(0, MAX_SAVED_CHATS);
  } catch {
    return [];
  }
}

export function saveChatsSafe(chats: HomeChat[]): void {
  const buildClean = (stripData: boolean): HomeChat[] =>
    chats
      .map((c) => ({
        id: c.id,
        title: c.title,
        msgs: sanitizeMessagesForSave(c.msgs, stripData),
        time: c.time,
      }))
      .filter((c) => c.msgs.length > 0 && c.msgs.some((m) => m.role === 'bot' && m.done))
      .sort((a, b) => b.time - a.time)
      .slice(0, MAX_SAVED_CHATS);

  try {
    localStorage.setItem(CHATS_KEY, JSON.stringify(buildClean(false)));
  } catch {
    try {
      localStorage.setItem(CHATS_KEY, JSON.stringify(buildClean(true)));
    } catch {
      // Ignore storage quota errors cleanly
    }
  }
}

export function clearSavedChats(): void {
  kv.remove(CHATS_KEY);
}

export function loadSavedProjects(): Project[] {
  try {
    const raw = localStorage.getItem(PROJECTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (p): p is Project =>
          Boolean(p) &&
          typeof (p as Project).id === 'string' &&
          typeof (p as Project).name === 'string' &&
          Array.isArray((p as Project).msgs)
      )
      .map((p) => ({
        id: p.id,
        name: p.name,
        msgs: sanitizeMessagesForSave(p.msgs, false),
      }));
  } catch {
    return [];
  }
}

export function saveProjectsSafe(projectsList: Project[]): void {
  const buildClean = (stripData: boolean): Project[] =>
    projectsList.map((p) => ({
      id: p.id,
      name: p.name,
      msgs: sanitizeMessagesForSave(p.msgs, stripData),
    }));

  try {
    localStorage.setItem(PROJECTS_KEY, JSON.stringify(buildClean(false)));
  } catch {
    try {
      localStorage.setItem(PROJECTS_KEY, JSON.stringify(buildClean(true)));
    } catch {
      // Ignore storage quota errors cleanly
    }
  }
}

export function loadLastOpen(): LastOpenState | null {
  try {
    const raw = localStorage.getItem(LAST_OPEN_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LastOpenState>;
    if (parsed && (parsed.view === 'home' || parsed.view === 'project')) {
      return {
        view: parsed.view,
        id: typeof parsed.id === 'string' ? parsed.id : null,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function saveLastOpen(state: LastOpenState): void {
  kv.set(LAST_OPEN_KEY, state);
}

export function loadUserProfile(): string {
  try {
    const raw = localStorage.getItem(USER_PROFILE_KEY);
    return typeof raw === 'string' ? raw : '';
  } catch {
    return '';
  }
}

export function saveUserProfile(text: string): string {
  const clean = typeof text === 'string' ? text : '';
  try {
    if (clean.trim()) {
      localStorage.setItem(USER_PROFILE_KEY, clean);
    } else {
      localStorage.removeItem(USER_PROFILE_KEY);
      return '';
    }
  } catch {
    // Ignore storage quota errors cleanly
  }
  return clean;
}

export function loadChatModel(): ChatModel {
  try {
    const raw = localStorage.getItem(CHAT_MODEL_KEY);
    if (raw && (CHAT_MODELS as readonly string[]).includes(raw)) {
      return raw as ChatModel;
    }
  } catch {
    // Ignore storage read errors cleanly
  }
  return DEFAULT_CHAT_MODEL;
}

export function saveChatModel(model: string): ChatModel {
  const valid: ChatModel = (CHAT_MODELS as readonly string[]).includes(model)
    ? (model as ChatModel)
    : DEFAULT_CHAT_MODEL;
  try {
    localStorage.setItem(CHAT_MODEL_KEY, valid);
  } catch {
    // Ignore storage write errors cleanly
  }
  return valid;
}
