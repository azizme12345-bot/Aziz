import type { ServerResponse } from 'http';
import { type ApiRequest, handleChat } from './_handlers.js';

export default function handler(req: ApiRequest, res: ServerResponse) {
  return handleChat(req, res);
}
