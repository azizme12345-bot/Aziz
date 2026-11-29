import type { ServerResponse } from 'http';
import { type ApiRequest, handleTts } from './_handlers.js';

export default function handler(req: ApiRequest, res: ServerResponse) {
  return handleTts(req, res);
}
