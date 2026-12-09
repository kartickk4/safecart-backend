const express = require('express');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const { protect } = require('../middleware/auth');
const { handleFileUpload, handleFileServe } = require('../controllers/uploadController');
const { multerFileFilter, MAX_FILE_SIZE } = require('../middleware/fileSecurity');

const router = express.Router();

const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many upload requests. Please try again shortly.' }
});

const fileServeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many file requests. Please try again shortly.' }
});

// Configure Multer for memory buffer storage with early rejection filter
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_FILE_SIZE // 15 MB
  },
  fileFilter: multerFileFilter
});

// Middleware to catch multer-specific validation errors cleanly as 400 Bad Request
const handleMulterErrors = (err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'File size exceeds maximum allowed limit of 15MB.' });
    }
    return res.status(400).json({ error: `File upload error: ${err.message}` });
  } else if (err) {
    return res.status(400).json({ error: err.message || 'File upload rejected by security policy.' });
  }
  next();
};

// POST /api/v1/upload (protected upload)
router.post('/', uploadLimiter, protect, (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) return handleMulterErrors(err, req, res, next);
    next();
  });
}, handleFileUpload);

// GET /api/v1/upload/file/* (authenticated streaming of R2 assets)
router.get('/file/*', fileServeLimiter, protect, handleFileServe);

module.exports = router;
