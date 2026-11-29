import type { ServerResponse } from 'http';
import { type ApiRequest, handleChat } from './_handlers';

export default function handler(req: ApiRequest, res: ServerResponse) {
  return handleChat(req, res);
}
