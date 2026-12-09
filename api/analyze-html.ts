import type { ServerResponse } from 'http';
import { type ApiRequest, handleAnalyzeHtml } from './_handlers.js';

export default function handler(req: ApiRequest, res: ServerResponse) {
  return handleAnalyzeHtml(req, res);
}
