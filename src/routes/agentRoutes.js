const express = require('express');
const multer  = require('multer');
const path    = require('path');
const fs      = require('fs');

// Dynamic module loader (matches existing pattern in codebase)
function loadMod(type, name) {
  const candidates = [
    path.resolve(__dirname, '..', type, name),
    path.resolve(process.cwd(), 'src', type, name),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c + '.js')) return require(c + '.js');
    if (fs.existsSync(c)) return require(c);
  }
  return require(`../${type}/${name}`);
}

const {
  handleChat,
  handleBulkUpload,
  confirmBulkBooking,
  getBulkStatus,
  downloadBulkReport,
  getCarrierRatesHandler,
  getSession,
  deleteSession,
  getAiStatus
} = loadMod('controllers', 'agentController');

const rateLimit = require('express-rate-limit');
const { getClientIp } = loadMod('middleware', 'ipRateLimiter');
const { protect } = loadMod('middleware', 'auth');

const bulkUploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => (req.user?._id ? req.user._id.toString() : getClientIp(req)),
  validate: { keyGeneratorIpFallback: false },
  message: { error: 'Too many bulk upload requests. Please try again in 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false
});

const carrierRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  keyGenerator: (req) => getClientIp(req),
  validate: { keyGeneratorIpFallback: false },
  message: { error: 'Too many rate calculation requests. Please wait a minute.' },
  standardHeaders: true,
  legacyHeaders: false
});

// Multer — memory storage for Excel files (no disk writes)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB max
  fileFilter: (req, file, cb) => {
    const allowed = ['.xlsx', '.xls', '.csv'];
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (allowed.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Only Excel (.xlsx, .xls) and CSV files are allowed.'));
    }
  }
});

const handleSafeUpload = (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'File too large. Maximum size allowed is 10 MB.' });
      }
      return res.status(400).json({ error: `Upload error: ${err.message}` });
    } else if (err) {
      return res.status(400).json({ error: err.message });
    }
    next();
  });
};

const router = express.Router();

// Chat — single shipment AI agent conversation turn
router.post('/chat', protect, handleChat);

// Bulk upload — parse & validate Excel file
router.post('/bulk-upload', protect, bulkUploadLimiter, handleSafeUpload, handleBulkUpload);

// Confirm bulk booking — start processing all valid rows
router.post('/bulk-confirm', protect, confirmBulkBooking);

// Poll bulk job status
router.get('/bulk-status/:jobId', protect, getBulkStatus);

// Download completed bulk booking report (.xlsx)
router.get('/bulk-report/:jobId', protect, downloadBulkReport);

// Carrier rate comparison (Public endpoint for rate calculator widget & carrier card)
router.post('/carrier-rates', carrierRateLimiter, getCarrierRatesHandler);

// Restore session state for floating widget
router.get('/session/:sessionId', protect, getSession);

// Delete / reset session
router.delete('/session/:sessionId', protect, deleteSession);

// AI Provider status (check active providers: Groq, Gemini, Cloudflare AI)
router.get('/ai-status', getAiStatus);

module.exports = router;
