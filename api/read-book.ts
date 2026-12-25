import type { ServerResponse } from 'http';
import { type ApiRequest, handleReadBook } from './_handlers.js';

export default function handler(req: ApiRequest, res: ServerResponse) {
  return handleReadBook(req, res);
}
