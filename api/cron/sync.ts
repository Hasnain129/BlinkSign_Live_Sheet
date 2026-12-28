import express from 'express';
import { handleCronSyncRequest } from '../../server/cronHandler.ts';

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '64kb' }));

app.get('/api/cron/sync', handleCronSyncRequest);
app.post('/api/cron/sync', handleCronSyncRequest);
app.get(/.*/, handleCronSyncRequest);
app.post(/.*/, handleCronSyncRequest);

export default app;
