const pino = require('pino');

const isProd = process.env.NODE_ENV === 'production';

// Configure Pino with pretty formatting for local dev and fast JSON for production
const logger = pino({
  level: process.env.LOG_LEVEL || (isProd ? 'info' : 'debug'),
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: {
    level: (label) => ({ level: label.toUpperCase() })
  },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-2fa-token"]',
      'req.headers["x-waf-secret"]',
      'req.headers["x-api-key"]',
      'req.headers["x-webhook-secret"]',
      'res.headers["set-cookie"]',
      'err.config.headers.authorization',
      'password',
      'passwordHash',
      'newPassword',
      'token',
      'secret',
      'cookie',
      'otp',
      'jwt',
      'apiKey',
      'accessToken',
      'refreshToken',
      'totpSecret',
      'privateKey',
      'creditCard',
      'cvv',
      '*.password',
      '*.token',
      '*.secret'
    ],
    censor: '[REDACTED]'
  },
  transport: isProd
    ? undefined
    : {
        target: 'pino-pretty',
        options: {
          colorize: true,
          translateTime: 'SYS:yyyy-mm-dd HH:MM:ss',
          ignore: 'pid,hostname'
        }
      }
});

module.exports = logger;
