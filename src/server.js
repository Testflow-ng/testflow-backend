import { createServer } from 'node:http';
import app from './app.js';
import { config } from './config/env.js';
import { connectDB, disconnectDB } from './config/db.js';
import { attachLiveCbtSocket } from './sockets/liveCbt.socket.js';
import { startAdsScheduler, startSubscriptionScheduler, startDataRetentionScheduler, stopAdsScheduler } from './jobs/scheduler.js';
import { seedPlans } from './scripts/seed-plans.js';
import { Settings } from './models/Settings.js';
import { Question } from './models/Question.js';
import { syncStudentPlansCache } from './config/plans.js';
import { logger } from './utils/logger.js';
import { captureError } from './services/errorTracking.service.js';

const start = async () => {
  await connectDB();
  try {
    await seedPlans();
    await Question.updateMany(
      { isActive: true, isShareable: false },
      { $set: { isShareable: true } }
    );
    const settings = await Settings.getInstance();
    if (settings?.studentPlans) {
      syncStudentPlansCache(settings.studentPlans);
    }
  } catch (err) {
    logger.warn('Failed to seed plans/settings on startup', err);
  }

  // Plain HTTP server (instead of app.listen) so the Live CBT WebSocket
  // gateway can share the same port via upgrade handling.
  const server = createServer(app);
  attachLiveCbtSocket(server);

  startAdsScheduler();
  startSubscriptionScheduler();
  startDataRetentionScheduler();

  server.listen(config.PORT, () => {
    logger.info(`TestFlow API listening on port ${config.PORT} [${config.NODE_ENV}]`);
  });

  const shutdown = (signal) => {
    logger.warn(`${signal} received, shutting down gracefully`);
    stopAdsScheduler();
    server.close(async () => {
      await disconnectDB();
      process.exit(0);
    });
    // Force-exit if graceful shutdown stalls.
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  ['SIGTERM', 'SIGINT'].forEach((signal) => process.on(signal, () => shutdown(signal)));

  // Log unhandled rejections but keep serving — one stray rejection must not
  // take the whole API down.
  process.on('unhandledRejection', (reason) => {
    captureError({ error: reason instanceof Error ? reason : new Error(String(reason)), route: 'process:unhandledRejection', statusCode: 500 });
  });

  // An uncaught synchronous exception leaves the process in an undefined state:
  // log and shut down in a controlled way.
  process.on('uncaughtException', (error) => {
    captureError({ error, route: 'process:uncaughtException', statusCode: 500 });
    shutdown('uncaughtException');
  });
};

start().catch((error) => {
  logger.error('Failed to start server', error);
  process.exit(1);
});
