'use strict';

const router   = require('express').Router();
const { body, param } = require('express-validator');
const validate = require('../middlewares/validate');
const { requireAdmin, requireRole } = require('../middlewares/auth');
const requireAdminOrTeacherOrAccountant = requireRole('admin', 'teacher', 'accountant', 'librarian', 'receptionist', 'student', 'parent');
const ctrl     = require('../controllers/sessionController');

router.post('/',                requireAdmin, [
  body('name').trim().notEmpty().withMessage('Session name required').isLength({ max: 100 }).withMessage('Session name cannot exceed 100 characters'),
  body('start_date').isDate().withMessage('Valid start_date required (YYYY-MM-DD)'),
  body('end_date').isDate().withMessage('Valid end_date required (YYYY-MM-DD)'),
  body('working_days').isObject().withMessage('working_days object required'),
], validate, ctrl.create);

router.get('/',                            requireAdminOrTeacherOrAccountant, ctrl.list);
router.get('/current',                     requireAdminOrTeacherOrAccountant, ctrl.getCurrent);
router.get('/:id',               requireAdminOrTeacherOrAccountant, [param('id').isInt()], validate, ctrl.getById);

router.patch('/:id', requireAdmin, [
  param('id').isInt(),
  body('name').trim().notEmpty().withMessage('Session name required').isLength({ max: 100 }).withMessage('Session name cannot exceed 100 characters'),
  body('start_date').isDate().withMessage('Valid start_date required'),
  body('end_date').isDate().withMessage('Valid end_date required'),
], validate, ctrl.update);

router.delete('/:id', requireAdmin, [param('id').isInt()], validate, ctrl.remove);

router.patch('/:id/activate', requireAdmin, [
  param('id').isInt().withMessage('Session id must be integer'),
], validate, ctrl.activate);

router.patch('/:id/lock', requireAdmin, [
  param('id').isInt().withMessage('Session id must be integer'),
], validate, ctrl.lock);

router.patch('/:id/unlock', requireAdmin, [
  param('id').isInt().withMessage('Session id must be integer'),
], validate, ctrl.unlock);

router.patch('/:id/archive', requireAdmin, [
  param('id').isInt().withMessage('Session id must be integer'),
], validate, ctrl.archive);

router.get('/:id/stats', requireRole('admin', 'accountant'), [
  param('id').isInt().withMessage('Session id must be integer'),
], validate, ctrl.getStats);

router.patch('/:id/working-days', requireAdmin, [
  param('id').isInt(),
  body('working_days').isObject().withMessage('working_days object required'),
], validate, ctrl.updateWorkingDays);

router.get('/:id/holidays',      requireAdminOrTeacherOrAccountant, [param('id').isInt()], validate, ctrl.getHolidays);

router.post('/:id/holidays',  requireAdmin, [
  param('id').isInt(),
  body('holiday_date').optional({ values: 'falsy' }).isDate().withMessage('Valid holiday_date required'),
  body('end_date').optional({ values: 'falsy' }).isDate().withMessage('Valid end_date required'),
  body('name').trim().notEmpty().withMessage('Holiday name required').isLength({ max: 150 }).withMessage('Holiday name cannot exceed 150 characters'),
  body('type').isIn(['national', 'regional', 'school']).withMessage('Invalid holiday type'),
  body('skip_existing').optional().isBoolean().withMessage('skip_existing must be a boolean'),
  body('recurrence').optional({ values: 'null' }).isObject().withMessage('recurrence must be an object'),
  body('recurrence.weekday').if(body('recurrence').exists()).isInt({ min: 0, max: 6 }).withMessage('recurrence.weekday must be 0 (Sun) to 6 (Sat)'),
  body('recurrence.occurrences').if(body('recurrence').exists()).isArray({ min: 1, max: 6 }).withMessage('recurrence.occurrences must be a non-empty array'),
  body('recurrence.occurrences.*').if(body('recurrence').exists()).custom((val) => val === 'last' || (Number.isInteger(Number(val)) && Number(val) >= 1 && Number(val) <= 5)).withMessage('Each occurrence must be 1-5 or "last"'),
], validate, ctrl.addHoliday);

router.delete('/:id/holidays/:holidayId', requireAdmin, [
  param('id').isInt(),
  param('holidayId').isInt(),
], validate, ctrl.removeHoliday);

module.exports = router;
