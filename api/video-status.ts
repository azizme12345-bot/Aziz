import type { ServerResponse } from 'http';
import { type ApiRequest, handleVideoStatus } from './_handlers';

export default function handler(req: ApiRequest, res: ServerResponse) {
  return handleVideoStatus(req, res);
}
