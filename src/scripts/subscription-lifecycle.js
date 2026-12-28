import { fileURLToPath } from 'node:url';
import { connectDB, disconnectDB } from '../config/db.js';
import { runSubscriptionLifecycle } from '../services/subscriptionLifecycle.service.js';

export { runSubscriptionLifecycle };
export default runSubscriptionLifecycle;

// Run only when invoked directly; importing this module must never connect or write.
// The same transitions also run on the in-process scheduler (jobs/subscriptionLifecycle.job.js).
const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (invokedDirectly) {
  await connectDB();
  await runSubscriptionLifecycle();
  await disconnectDB();
}
