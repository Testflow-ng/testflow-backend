import { config } from '../config/env.js';
import { AppError } from '../utils/AppError.js';
import { isAllowedOrigin } from '../utils/origins.js';
import { missingPageHtml } from '../utils/shareHtml.js';
import { captureError } from '../services/errorTracking.service.js';

export const notFound = (req, res, next) => {
  if (req.accepts('html') && !req.originalUrl.startsWith('/api')) {
    return res
      .status(404)
      .type('html')
      .set('Cache-Control', 'no-store')
      .send(
        missingPageHtml({
          title: 'Page not found',
          message: 'The page you are looking for does not exist or has been moved.',
          clientUrl: config.CLIENT_URL,
        }),
      );
  }
  next(new AppError(404, 'NOT_FOUND', `Route not found: ${req.method} ${req.originalUrl}`));
};

// Express identifies error handlers by their 4-arg signature; `next` must stay.
// eslint-disable-next-line no-unused-vars
export const errorHandler = (err, req, res, _next) => {
  // Force CORS headers onto error responses so the frontend can actually read the error message
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }

  let statusCode = err.statusCode ?? 500;
  // Only surface an error's own code when it's an operational AppError, so
  // internal codes (e.g. driver 'ECONNREFUSED') never leak to clients.
  let code = err.isOperational && typeof err.code === 'string' ? err.code : 'INTERNAL_ERROR';
  let message = err.isOperational ? err.message : 'Something went wrong. Please try again.';

  if (err.name === 'ValidationError') {
    statusCode = 422;
    code = 'VALIDATION_ERROR';
    // Mongoose validation errors often have nested details in err.errors
    message = err.message || 'Invalid input.';
    err.details = err.errors;
  } else if (err.name === 'CastError') {
    statusCode = 400;
    code = 'INVALID_ID';
    message = 'Invalid identifier.';
  } else if (err.code === 11000) {
    statusCode = 409;
    code = 'DUPLICATE';
    message = 'That resource already exists.';
  } else if (err.name === 'JsonWebTokenError' || err.name === 'TokenExpiredError') {
    statusCode = 401;
    code = 'UNAUTHENTICATED';
    message = 'Invalid or expired token.';
  }

  if (statusCode >= 500) {
    captureError({ error: err, route: req.path, method: req.method, statusCode, code });
  }

  const body = { error: { code, message, requestId: req.id } };
  if (!config.isProduction && err.details) body.error.details = err.details;
  if (err.isOperational && err.fields) body.error.fields = err.fields;
  if (!config.isProduction && statusCode >= 500) {
    body.error.stack = err.stack;
  }
  res.status(statusCode).json(body);
};
