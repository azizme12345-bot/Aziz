import type { ServerResponse } from 'http';
import { type ApiRequest, handleCreateJob } from './_handlers.js';

export const config = {
  maxDuration: 300,
};

export const maxDuration = 300;

export default function handler(req: ApiRequest, res: ServerResponse) {
  return handleCreateJob(req, res);
}
