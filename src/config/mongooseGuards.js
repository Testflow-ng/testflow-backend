import mongoose from 'mongoose';

/**
 * Global query guard: every find/count/aggregate gets a maxTimeMS ceiling so
 * one runaway query cannot pin a pool connection forever. Explicit per-query
 * maxTimeMS (streaming exports, admin aggregations) always wins.
 * Imported first in app.js so the plugin registers before models are defined.
 */
const DEFAULT_MAX_TIME_MS = Math.max(1000, Number(process.env.MONGO_QUERY_TIMEOUT_MS) || 15000);

let registered = false;

export const registerMongooseGuards = () => {
  if (registered) return;
  registered = true;
  mongoose.plugin((schema) => {
    const guardQuery = function guardQuery() {
      if (this.options && this.options.maxTimeMS == null) this.options.maxTimeMS = DEFAULT_MAX_TIME_MS;
    };
    for (const hook of ['find', 'findOne', 'findOneAndUpdate', 'findOneAndDelete', 'countDocuments', 'distinct']) {
      schema.pre(hook, guardQuery);
    }
    schema.pre('aggregate', function guardAggregate() {
      if (this.options && this.options.maxTimeMS == null) this.options.maxTimeMS = DEFAULT_MAX_TIME_MS;
    });
  });
};

registerMongooseGuards();
