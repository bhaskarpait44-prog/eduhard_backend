'use strict';

const router = require('express').Router();
const multer = require('multer');
const { requirePermission } = require('../middlewares/checkPermission');
const ctrl = require('../controllers/scannerController');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    files: 20,
    fileSize: 8 * 1024 * 1024,
  },
  fileFilter: (req, file, cb) => {
    if (['image/jpeg', 'image/png'].includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only JPEG and PNG page images can be combined into PDF.'), false);
    }
  },
});

router.get('/devices', requirePermission('students.create'), ctrl.getDevices);
router.post('/scan', requirePermission('students.create'), ctrl.scanDocument);
router.post('/to-pdf', requirePermission('students.create'), upload.array('pages', 20), ctrl.imagesToPdf);

module.exports = router;
