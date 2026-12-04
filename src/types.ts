export type AttachmentKind = 'image' | 'video' | 'document' | 'zip';

export interface Attachment {
  id?: string;
  kind?: AttachmentKind;
  name: string;
  mimeType: string;
  data: string;
  size: number;
  isZip?: boolean;
  file?: File;
  fileUri?: string;
  geminiFileName?: string;
  expiresAt?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'bot';
  text: string;
  done?: boolean;
  isError?: boolean;
  statusNote?: string;
  attachment?: Attachment;
  attachments?: Attachment[];
}

export interface HomeChat {
  id: string;
  title: string;
  msgs: ChatMessage[];
  time: number;
}

export interface LastOpenState {
  view: 'home' | 'project';
  id: string | null;
}

export interface Project {
  id: string;
  name: string;
  msgs: ChatMessage[];
}

export interface Prefs {
  lang: string;
  theme: 'light' | 'dark';
}

export interface Usage {
  day: string;
  n: number;
}

export interface PendingJob {
  jobId: string;
  chatId: string;
  view: 'home' | 'project';
  botMsgId: string;
  chatTitle?: string;
  createdAt: number;
}

export type ViewType = 'home' | 'projects' | 'project' | 'settings' | 'page';
