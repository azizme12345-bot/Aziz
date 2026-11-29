import type { ServerResponse } from 'http';
import { type ApiRequest, handleAnalyzeZip } from './_handlers';

export default function handler(req: ApiRequest, res: ServerResponse) {
  return handleAnalyzeZip(req, res);
}
