'use strict';

const { body, param, query } = require('express-validator');

const logVisitorRules = [
  body('visitor_name')
    .trim()
    .notEmpty().withMessage('Visitor name is required')
    .isLength({ max: 100 }).withMessage('Visitor name max 100 chars'),
  body('visitor_phone')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isLength({ max: 20 }).withMessage('Phone number max 20 chars')
    .matches(/^[0-9+\-\s()]{7,20}$/).withMessage('Invalid phone number format'),
  body('purpose')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isLength({ max: 200 }).withMessage('Purpose max 200 chars'),
  body('whom_to_meet')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isLength({ max: 100 }).withMessage('Whom to meet max 100 chars'),
];

const visitorIdParamRule = [
  param('id')
    .isInt({ min: 1 }).withMessage('Valid visitor ID is required'),
];

const listVisitorsRules = [
  query('page')
    .optional({ checkFalsy: true })
    .isInt({ min: 1 }).withMessage('Page must be a positive integer'),
  query('limit')
    .optional({ checkFalsy: true })
    .isInt({ min: 1, max: 100 }).withMessage('Limit must be between 1 and 100'),
  query('start_date')
    .optional({ checkFalsy: true })
    .isISO8601().withMessage('Invalid start_date format (YYYY-MM-DD)'),
  query('end_date')
    .optional({ checkFalsy: true })
    .isISO8601().withMessage('Invalid end_date format (YYYY-MM-DD)'),
  query('status')
    .optional({ checkFalsy: true })
    .isIn(['all', 'inside', 'checked_out']).withMessage('Invalid status filter'),
];

const statsRules = [
  query('date')
    .optional({ checkFalsy: true })
    .isISO8601().withMessage('Invalid date format (YYYY-MM-DD)'),
];

module.exports = {
  logVisitorRules,
  visitorIdParamRule,
  listVisitorsRules,
  statsRules,
};
