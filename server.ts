import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  handleAnalyzeHtml,
  handleAnalyzeZip,
  handleBookChat,
  handleChat,
  handleReadBook,
  handleTranscribe,
  handleTts,
  handleUploadVideo,
  handleVideoStatus,
} from './api/_handlers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

async function startServer() {
  const app = express();
  const httpServer = http.createServer(app);

  app.post('/api/upload-video', (req: Request, res: Response) => handleUploadVideo(req, res));

  app.use(express.json({ limit: '60mb' }));

  app.post('/api/video-status', (req: Request, res: Response) => handleVideoStatus(req, res));
  app.post('/api/chat', (req: Request, res: Response) => handleChat(req, res));
  app.post('/api/book-chat', (req: Request, res: Response) => handleBookChat(req, res));
  app.post('/api/read-book', (req: Request, res: Response) => handleReadBook(req, res));
  app.post('/api/analyze-zip', (req: Request, res: Response) => handleAnalyzeZip(req, res));
  app.post('/api/analyze-html', (req: Request, res: Response) => handleAnalyzeHtml(req, res));
  app.post('/api/transcribe', (req: Request, res: Response) => handleTranscribe(req, res));
  app.post('/api/tts', (req: Request, res: Response) => handleTts(req, res));

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`AZIZ AI server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
