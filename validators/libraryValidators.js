'use strict';

const { body, param, query } = require('express-validator');

const BOOK_CATEGORIES = [
  'fiction',
  'non_fiction',
  'science',
  'mathematics',
  'history',
  'geography',
  'literature',
  'reference',
  'magazine',
  'other',
];

const bookIdParamRule = [
  param('id').isInt({ min: 1 }).withMessage('Valid book ID is required'),
];

const listBooksRules = [
  query('page')
    .optional({ checkFalsy: true })
    .isInt({ min: 1 }).withMessage('Page must be a positive integer'),
  query('limit')
    .optional({ checkFalsy: true })
    .isInt({ min: 1, max: 100 }).withMessage('Limit must be between 1 and 100'),
  query('category')
    .optional({ checkFalsy: true })
    .isIn(BOOK_CATEGORIES).withMessage('Invalid book category'),
  query('availability')
    .optional({ checkFalsy: true })
    .isIn(['available', 'out_of_stock']).withMessage('Invalid availability filter'),
];

const bookBodyRules = [
  body('title')
    .trim()
    .notEmpty().withMessage('Book title is required')
    .isLength({ max: 255 }).withMessage('Book title max 255 chars'),
  body('author')
    .trim()
    .notEmpty().withMessage('Author is required')
    .isLength({ max: 255 }).withMessage('Author max 255 chars'),
  body('publisher')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isLength({ max: 255 }).withMessage('Publisher max 255 chars'),
  body('isbn')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isLength({ max: 32 }).withMessage('ISBN max 32 chars'),
  body('category')
    .optional({ nullable: true, checkFalsy: true })
    .isIn(BOOK_CATEGORIES).withMessage('Invalid book category'),
  body('total_copies')
    .notEmpty().withMessage('Total copies is required')
    .isInt({ min: 0, max: 10000 }).withMessage('Total copies must be between 0 and 10000'),
  body('shelf_location')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isLength({ max: 100 }).withMessage('Shelf location max 100 chars'),
  body('publication_year')
    .optional({ nullable: true, checkFalsy: true })
    .isInt({ min: 1000, max: new Date().getFullYear() + 1 })
    .withMessage('Invalid publication year'),
  body('description')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isLength({ max: 5000 }).withMessage('Description max 5000 chars'),
  body('cover_image_url')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isURL({ protocols: ['http', 'https'], require_protocol: true })
    .withMessage('Cover image URL must be a valid http/https URL'),
  body('digital_url')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isURL({ protocols: ['http', 'https'], require_protocol: true })
    .withMessage('Digital copy URL must be a valid http/https URL'),
];

const borrowerSearchRules = [
  query('type')
    .optional({ checkFalsy: true })
    .isIn(['student', 'staff']).withMessage('Borrower type must be student or staff'),
  query('limit')
    .optional({ checkFalsy: true })
    .isInt({ min: 1, max: 50 }).withMessage('Limit must be between 1 and 50'),
];

const RESERVATION_STATUSES = ['pending', 'ready', 'completed', 'cancelled', 'expired'];
const BORROWER_TYPES = ['student', 'teacher', 'staff'];

const reservationIdParamRule = [
  param('id').isInt({ min: 1 }).withMessage('Valid reservation ID is required'),
];

const listReservationsRules = [
  query('page')
    .optional({ checkFalsy: true })
    .isInt({ min: 1 }).withMessage('Page must be a positive integer'),
  query('limit')
    .optional({ checkFalsy: true })
    .isInt({ min: 1, max: 50 }).withMessage('Limit must be between 1 and 50'),
  query('status')
    .optional({ checkFalsy: true })
    .isIn(RESERVATION_STATUSES).withMessage('Invalid reservation status filter'),
  query('borrower_type')
    .optional({ checkFalsy: true })
    .isIn(BORROWER_TYPES).withMessage('Invalid borrower type filter'),
  query('search')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ max: 100 }).withMessage('Search query max 100 chars'),
];

const createReservationRules = [
  body('book_id')
    .notEmpty().withMessage('Book ID is required')
    .isInt({ min: 1 }).withMessage('Valid book ID is required'),
  body('borrower_id')
    .optional({ nullable: true, checkFalsy: true })
    .isInt({ min: 1 }).withMessage('Valid borrower ID is required'),
  body('borrower_type')
    .optional({ nullable: true, checkFalsy: true })
    .isIn(BORROWER_TYPES).withMessage('Borrower type must be student, teacher, or staff'),
];

const FINE_STATUSES = ['pending', 'paid', 'waived'];

const fineIdParamRule = [
  param('id').isInt({ min: 1 }).withMessage('Valid fine record ID is required'),
];

const listFinesRules = [
  query('page')
    .optional({ checkFalsy: true })
    .isInt({ min: 1 }).withMessage('Page must be a positive integer'),
  query('limit')
    .optional({ checkFalsy: true })
    .isInt({ min: 1, max: 50 }).withMessage('Limit must be between 1 and 50'),
  query('fine_status')
    .optional({ checkFalsy: true })
    .isIn(FINE_STATUSES).withMessage('Invalid fine status filter'),
  query('borrower_type')
    .optional({ checkFalsy: true })
    .isIn(BORROWER_TYPES).withMessage('Invalid borrower type filter'),
  query('search')
    .optional({ checkFalsy: true })
    .trim()
    .isLength({ max: 100 }).withMessage('Search query max 100 chars'),
];

const updateFineRules = [
  body('fine_status')
    .trim()
    .notEmpty().withMessage('Fine action status is required')
    .isIn(['paid', 'waived']).withMessage('Fine status must be paid or waived'),
  body('fine_remarks')
    .optional({ nullable: true, checkFalsy: true })
    .trim()
    .isLength({ max: 500 }).withMessage('Remarks max 500 chars'),
];

const updateSettingsRules = [
  body('fine_per_day')
    .not().isEmpty().withMessage('Fine per day is required')
    .isFloat({ min: 0, max: 10000 }).withMessage('Fine per day must be between 0 and 10000'),
  body('max_books_per_borrower')
    .not().isEmpty().withMessage('Max books per borrower is required')
    .isInt({ min: 1, max: 100 }).withMessage('Max books per borrower must be an integer between 1 and 100'),
  body('max_issue_days')
    .not().isEmpty().withMessage('Max issue duration is required')
    .isInt({ min: 1, max: 365 }).withMessage('Max issue duration must be an integer between 1 and 365'),
];

module.exports = {
  BOOK_CATEGORIES,
  bookIdParamRule,
  listBooksRules,
  bookBodyRules,
  borrowerSearchRules,
  reservationIdParamRule,
  listReservationsRules,
  createReservationRules,
  fineIdParamRule,
  listFinesRules,
  updateFineRules,
  updateSettingsRules,
};
