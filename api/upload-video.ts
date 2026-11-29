import type { ServerResponse } from 'http';
import { type ApiRequest, handleUploadVideo } from './_handlers.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

export default function handler(req: ApiRequest, res: ServerResponse) {
  return handleUploadVideo(req, res);
}
