import type { ServerResponse } from 'http';
import { type ApiRequest, handleGetJob } from '../_handlers.js';

export default function handler(req: ApiRequest, res: ServerResponse) {
  return handleGetJob(req, res);
}
