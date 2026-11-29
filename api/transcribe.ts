import type { ServerResponse } from 'http';
import { type ApiRequest, handleTranscribe } from './_handlers';

export default function handler(req: ApiRequest, res: ServerResponse) {
  return handleTranscribe(req, res);
}
