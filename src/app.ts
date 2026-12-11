import express, { type Request, type Response } from 'express';
import helmet from 'helmet';
import morgan from 'morgan';

export function createApp(): express.Application {
  const app = express();

  app.use(helmet());
  app.use(morgan('combined'));
  app.use(express.json({ limit: '1mb' }));

  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', uptime: process.uptime() });
  });

  app.get('/version', (_req: Request, res: Response) => {
    res.json({ version: process.env['APP_VERSION'] ?? 'dev' });
  });

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found' });
  });

  return app;
}
