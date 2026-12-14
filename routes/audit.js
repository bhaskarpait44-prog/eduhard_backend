'use strict';

const router = require('express').Router();
const { param, query } = require('express-validator');
const { requireAdmin } = require('../middlewares/auth');
const validate = require('../middlewares/validate');
const ctrl = require('../controllers/auditController');

const logFilterRules = [
  query('page').optional({ checkFalsy: true }).isInt({ min: 1 }).withMessage('Page must be a positive integer'),
  query('limit')
    .optional({ checkFalsy: true })
    .custom((val, { req }) => {
      const n = Number(val);
      const max = req.query.export === 'true' ? 5000 : 100;
      if (!Number.isInteger(n) || n < 1 || n > max) {
        throw new Error(`Limit must be between 1 and ${max}`);
      }
      return true;
    }),
  query('from').optional({ checkFalsy: true }).isISO8601().withMessage('Invalid from date'),
  query('to').optional({ checkFalsy: true }).isISO8601().withMessage('Invalid to date'),
  query('admin_id').optional({ checkFalsy: true }).isInt({ min: 1 }).withMessage('Invalid admin ID'),
  query('table_name').optional({ checkFalsy: true }).trim().isLength({ max: 100 }),
  query('record_id').optional({ checkFalsy: true }).isInt({ min: 1, max: 2147483647 }).withMessage('Record ID must be a valid integer'),
  query('search').optional({ checkFalsy: true }).trim().isLength({ max: 120 }),
];

router.get('/logs', requireAdmin, logFilterRules, validate, ctrl.getLogs);
router.get('/log/:id(\\d+)', requireAdmin, [param('id').isInt({ min: 1 })], validate, ctrl.getDetail);
router.get('/admins', requireAdmin, ctrl.getAdmins);
router.get('/tables', requireAdmin, ctrl.getTables);
router.get('/admin/:admin_id(\\d+)', requireAdmin, [
  param('admin_id').isInt({ min: 1 }),
  query('page').optional({ checkFalsy: true }).isInt({ min: 1 }),
  query('limit').optional({ checkFalsy: true }).isInt({ min: 1, max: 100 }),
  query('from').optional({ checkFalsy: true }).isISO8601(),
  query('to').optional({ checkFalsy: true }).isISO8601(),
], validate, ctrl.getByAdmin);
router.get('/:table/:record_id(\\d+)', requireAdmin, [
  param('table').trim().notEmpty(),
  param('record_id').isInt({ min: 1, max: 2147483647 }),
], validate, ctrl.getHistory);

module.exports = router;
