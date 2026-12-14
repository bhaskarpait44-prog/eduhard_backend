'use strict';

const sequelize = require('../config/database');
const { recordLibraryAudit } = require('../utils/libraryReservationHelper');

const DEFAULT_SETTINGS = {
  fine_per_day: 2,
  max_books_per_borrower: 3,
  max_issue_days: 14,
};

exports.getSettings = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const [[settings]] = await sequelize.query(`
      SELECT
        id,
        school_id,
        fine_per_day::float AS fine_per_day,
        max_books_per_borrower,
        max_issue_days,
        created_at,
        updated_at
      FROM library_settings
      WHERE school_id = :schoolId
      LIMIT 1;
    `, { replacements: { schoolId } });

    if (!settings) {
      return res.ok({ ...DEFAULT_SETTINGS, is_default: true });
    }
    res.ok({ ...settings, is_default: false });
  } catch (err) { next(err); }
};

exports.updateSettings = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const rawFine = req.body.fine_per_day;
    const rawMaxBooks = req.body.max_books_per_borrower;
    const rawMaxDays = req.body.max_issue_days;

    const finePerDay = Number(rawFine);
    const maxBooks = Number(rawMaxBooks);
    const maxDays = Number(rawMaxDays);

    if (
      rawFine === undefined || rawFine === null || rawFine === ''
      || Number.isNaN(finePerDay) || finePerDay < 0 || finePerDay > 10000
    ) {
      return res.fail('Fine per day must be a number between 0 and 10000.', [], 422);
    }
    if (!Number.isInteger(maxBooks) || maxBooks < 1 || maxBooks > 100) {
      return res.fail('Max books per borrower must be a whole number between 1 and 100.', [], 422);
    }
    if (!Number.isInteger(maxDays) || maxDays < 1 || maxDays > 365) {
      return res.fail('Max issue duration must be a whole number between 1 and 365.', [], 422);
    }

    const roundedFine = Math.round(finePerDay * 100) / 100;

    const [[saved]] = await sequelize.query(`
      INSERT INTO library_settings (
        school_id, fine_per_day, max_books_per_borrower, max_issue_days, created_at, updated_at
      ) VALUES (
        :schoolId, :finePerDay, :maxBooks, :maxDays, NOW(), NOW()
      )
      ON CONFLICT (school_id) DO UPDATE SET
        fine_per_day = EXCLUDED.fine_per_day,
        max_books_per_borrower = EXCLUDED.max_books_per_borrower,
        max_issue_days = EXCLUDED.max_issue_days,
        updated_at = NOW()
      RETURNING
        id,
        school_id,
        fine_per_day::float AS fine_per_day,
        max_books_per_borrower,
        max_issue_days,
        created_at,
        updated_at;
    `, {
      replacements: {
        schoolId,
        finePerDay: roundedFine,
        maxBooks,
        maxDays,
      },
    });

    await recordLibraryAudit(req, {
      tableName: 'library_settings',
      recordId: saved.id,
      changes: [
        { field: 'fine_per_day', oldValue: null, newValue: saved.fine_per_day },
        { field: 'max_books_per_borrower', oldValue: null, newValue: saved.max_books_per_borrower },
        { field: 'max_issue_days', oldValue: null, newValue: saved.max_issue_days },
      ],
      reason: 'Updated school library policy settings',
    });

    res.ok({ ...saved, is_default: false }, 'Library settings updated.');
  } catch (err) { next(err); }
};
