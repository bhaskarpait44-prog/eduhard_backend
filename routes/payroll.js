'use strict';

const express = require('express');
const { body, param, query } = require('express-validator');
const router = express.Router();
const ctrl = require('../controllers/payrollController');
const validate = require('../middlewares/validate');
const { authenticate, requireRole } = require('../middlewares/auth');

const PAYMENT_MODES = ['Bank Transfer', 'Cheque', 'Cash', 'UPI'];
const AMOUNT_FIELDS = ['basic', 'hra', 'da', 'allowances', 'deductions'];

router.use(authenticate);
router.use(requireRole('admin', 'accountant'));

router.get('/structures', ctrl.getStructures);
router.patch(
  '/structures/:user_id',
  [
    param('user_id').isInt({ min: 1 }).withMessage('Invalid staff ID'),
    body('type').isIn(['user', 'teacher']).withMessage('Staff type must be user or teacher'),
    ...AMOUNT_FIELDS.map((field) =>
      body(field)
        .optional({ nullable: true })
        .isFloat({ min: 0 })
        .withMessage(`${field} must be a non-negative number`)
    ),
  ],
  validate,
  ctrl.updateStructure
);

router.get(
  '/',
  [
    query('month').isInt({ min: 1, max: 12 }).withMessage('Month must be between 1 and 12'),
    query('year').isInt({ min: 2000, max: 2100 }).withMessage('Invalid year'),
    query('status').optional({ nullable: true, checkFalsy: true }).isIn(['generated', 'paid']).withMessage('Invalid status filter'),
  ],
  validate,
  ctrl.getPayrolls
);

router.post(
  '/generate',
  [
    body('month').isInt({ min: 1, max: 12 }).withMessage('Month must be between 1 and 12'),
    body('year').isInt({ min: 2000, max: 2100 }).withMessage('Invalid year'),
  ],
  validate,
  ctrl.generatePayroll
);

router.patch(
  '/:id/pay',
  [
    param('id').isInt({ min: 1 }).withMessage('Invalid payroll ID'),
    body('payment_mode').isIn(PAYMENT_MODES).withMessage('Invalid payment mode'),
    body('payment_date').isDate().withMessage('Valid payment date is required'),
    body('remarks').optional({ nullable: true, checkFalsy: true }).trim().isLength({ max: 500 }).withMessage('Remarks cannot exceed 500 characters'),
  ],
  validate,
  ctrl.markPaid
);

router.get(
  '/:id/payslip',
  [param('id').isInt({ min: 1 }).withMessage('Invalid payroll ID')],
  validate,
  ctrl.getPayslip
);

module.exports = router;
