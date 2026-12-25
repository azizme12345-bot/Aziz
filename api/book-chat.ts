import type { ServerResponse } from 'http';
import { type ApiRequest, handleBookChat } from './_handlers.js';

export default function handler(req: ApiRequest, res: ServerResponse) {
  return handleBookChat(req, res);
}
