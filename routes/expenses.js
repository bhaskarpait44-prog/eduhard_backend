'use strict';

const express = require('express');
const { body, param, query } = require('express-validator');
const validate = require('../middlewares/validate');
const router = express.Router();
const ctrl = require('../controllers/expenseController');
const { authenticate, requireRole } = require('../middlewares/auth');

const CATEGORIES = ['salary', 'maintenance', 'utilities', 'supplies', 'events', 'misc'];

const periodQueryRules = [
  query('month').optional({ nullable: true, checkFalsy: true }).custom((v) => v === 'all' || (Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 12)).withMessage('Invalid month'),
  query('year').optional({ nullable: true, checkFalsy: true }).isInt({ min: 2000, max: 2100 }).withMessage('Invalid year'),
];

const expenseBodyRules = [
  body('category').isIn(CATEGORIES).withMessage('Invalid expense category'),
  body('amount').isDecimal({ gt: 0 }).withMessage('Amount must be greater than 0'),
  body('date').isDate().withMessage('Valid expense date is required'),
  body('description').trim().notEmpty().withMessage('Description is required').isLength({ max: 500 }),
  body('payment_mode').optional({ nullable: true, checkFalsy: true }).trim().isLength({ max: 50 }),
];

router.use(authenticate);
router.use(requireRole('admin', 'accountant'));

router.get('/', periodQueryRules, validate, ctrl.list);
router.get('/summary', periodQueryRules, validate, ctrl.summary);
router.post('/', expenseBodyRules, validate, ctrl.create);
router.put('/:id', [param('id').isInt({ min: 1 }).withMessage('Invalid expense ID'), ...expenseBodyRules], validate, ctrl.update);
router.patch('/:id/status', [
  param('id').isInt({ min: 1 }).withMessage('Invalid expense ID'),
  body('status').isIn(['approved', 'paid', 'rejected']).withMessage('Invalid status'),
], validate, ctrl.updateStatus);
router.delete('/:id', [param('id').isInt({ min: 1 }).withMessage('Invalid expense ID')], validate, ctrl.remove);

module.exports = router;
