'use strict';

const express = require('express');
const router = express.Router();
const { authenticate, requireRole } = require('../middlewares/auth');
const validate = require('../middlewares/validate');
const {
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
} = require('../validators/libraryValidators');

const bookController = require('../controllers/libraryBookController');
const issueController = require('../controllers/libraryIssueController');
const fineController = require('../controllers/libraryFineController');
const reservationController = require('../controllers/libraryReservationController');
const dashboardController = require('../controllers/libraryDashboardController');
const settingsController = require('../controllers/librarySettingsController');

// All library routes require authentication
router.use(authenticate);

// Dashboard
router.get('/dashboard', requireRole('admin', 'librarian'), dashboardController.getDashboardStats);

// Settings
router.get('/settings', requireRole('admin', 'librarian'), settingsController.getSettings);
router.put('/settings', requireRole('admin', 'librarian'), updateSettingsRules, validate, settingsController.updateSettings);

// Books & Borrower lookup
router.get('/borrowers', requireRole('admin', 'librarian'), borrowerSearchRules, validate, bookController.searchBorrowers);
router.get('/books', listBooksRules, validate, bookController.getBooks);
router.get('/books/lookup/:isbn', requireRole('admin', 'librarian'), bookController.lookupISBN);
router.get('/books/:id', bookIdParamRule, validate, bookController.getBook);
router.post('/books', requireRole('admin', 'librarian'), bookBodyRules, validate, bookController.createBook);
router.post('/books/import/preview', requireRole('admin', 'librarian'), bookController.previewImportBooks);
router.post('/books/import/confirm', requireRole('admin', 'librarian'), bookController.confirmImportBooks);
router.put('/books/:id', requireRole('admin', 'librarian'), bookIdParamRule, bookBodyRules, validate, bookController.updateBook);
router.delete('/books/:id', requireRole('admin', 'librarian'), bookIdParamRule, validate, bookController.deleteBook);

// Issues
router.get('/issues', requireRole('admin', 'librarian'), issueController.getIssues);
router.get('/issues/my', issueController.getMyIssues);
router.post('/issues', requireRole('admin', 'librarian'), issueController.issueBook);
router.patch('/issues/mark-overdue', requireRole('admin', 'librarian'), issueController.markOverdue);
router.patch('/issues/:id/return', requireRole('admin', 'librarian'), issueController.returnBook);

// Reservations
router.get('/reservations', requireRole('admin', 'librarian'), listReservationsRules, validate, reservationController.getReservations);
router.get('/reservations/my', reservationController.getMyReservations);
router.post('/reservations', createReservationRules, validate, reservationController.createReservation);
router.patch('/reservations/clear-expired', requireRole('admin', 'librarian'), reservationController.clearExpired);
router.patch('/reservations/:id/cancel', reservationIdParamRule, validate, reservationController.cancelReservation);
router.patch('/reservations/:id/ready', requireRole('admin', 'librarian'), reservationIdParamRule, validate, reservationController.markReady);

// Fines
router.get('/fines', requireRole('admin', 'librarian', 'accountant'), listFinesRules, validate, fineController.getFines);
router.get('/fines/summary', requireRole('admin', 'librarian', 'accountant'), fineController.getFineSummary);
router.patch('/fines/:id', requireRole('admin', 'librarian', 'accountant'), fineIdParamRule, updateFineRules, validate, fineController.updateFineStatus);

module.exports = router;
