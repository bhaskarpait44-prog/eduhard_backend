'use strict';

const express = require('express');
const router = express.Router();
const visitorController = require('../controllers/visitorController');
const { authenticate, requireRole } = require('../middlewares/auth');
const validate = require('../middlewares/validate');
const {
  logVisitorRules,
  visitorIdParamRule,
  listVisitorsRules,
  statsRules,
} = require('../validators/visitorValidators');

router.use(authenticate);

// All visitor routes require receptionist or admin role
router.get('/', requireRole('receptionist', 'admin'), listVisitorsRules, validate, visitorController.listVisitors);
router.get('/stats', requireRole('receptionist', 'admin'), statsRules, validate, visitorController.getTodayStats);
router.post('/', requireRole('receptionist', 'admin'), logVisitorRules, validate, visitorController.logVisitor);
router.patch('/:id/checkout', requireRole('receptionist', 'admin'), visitorIdParamRule, validate, visitorController.checkoutVisitor);
router.delete('/:id', requireRole('receptionist', 'admin'), visitorIdParamRule, validate, visitorController.deleteVisitor);

module.exports = router;
