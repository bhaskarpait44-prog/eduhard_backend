'use strict';

const sequelize = require('../config/database');
const { writeAuditLog } = require('./writeAuditLog');

const HOLD_DAYS = 2;

/**
 * Best-effort audit log writer for library mutations.
 * Only attributes changed_by when the caller is a `users` account (not student/teacher/parent).
 */
async function recordLibraryAudit(req, { tableName, recordId, changes, reason }, transaction = null) {
  try {
    const schoolId = req?.user?.school_id || null;
    const role = req?.user?.role;
    const changedBy = role && !['student', 'teacher', 'parent'].includes(role)
      ? req.user.id
      : null;

    await writeAuditLog(
      sequelize,
      {
        tableName,
        recordId,
        schoolId,
        changes,
        changedBy,
        reason,
        ipAddress: req?.ip || null,
        deviceInfo: typeof req?.get === 'function' ? req.get('user-agent') : null,
      },
      transaction
    );
  } catch (err) {
    console.warn('[LibraryAudit] Failed to write audit log:', err.message);
  }
}

/**
 * Resolve the library borrower identity ({ borrowerId, borrowerType }) from req.user.
 * Students store their student PK in req.user.student_id / req.user.id.
 * Teachers store their teacher PK in req.user.id.
 * Parents cannot directly hold library reservations.
 */
function resolveCallerBorrower(user) {
  if (!user) {
    return { error: 'Authentication required.' };
  }
  if (user.role === 'parent') {
    return { error: 'Parent accounts cannot hold library reservations directly.' };
  }
  if (user.role === 'student') {
    return {
      borrowerId: parseInt(user.student_id || user.id, 10),
      borrowerType: 'student',
    };
  }
  if (user.role === 'teacher') {
    return {
      borrowerId: parseInt(user.id, 10),
      borrowerType: 'teacher',
    };
  }
  return {
    borrowerId: parseInt(user.id, 10),
    borrowerType: 'staff',
  };
}

/**
 * When a held or returned copy of a book becomes free, either promote the oldest
 * pending reservation to 'ready' (holding the copy for HOLD_DAYS) or increment
 * available_copies back onto the shelf if no one is waiting.
 */
async function releaseHeldCopyOrPromoteNext({ bookId, schoolId, transaction }) {
  const [[nextReservation]] = await sequelize.query(`
    SELECT id, borrower_id, borrower_type
    FROM library_reservations
    WHERE book_id = :bookId AND school_id = :schoolId AND status = 'pending'
    ORDER BY reservation_date ASC, id ASC
    LIMIT 1
    FOR UPDATE;
  `, { replacements: { bookId, schoolId }, transaction });

  if (nextReservation) {
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + HOLD_DAYS);

    await sequelize.query(`
      UPDATE library_reservations
      SET status = 'ready', expires_at = :expiresAt, updated_at = NOW()
      WHERE id = :reservationId;
    `, {
      replacements: {
        reservationId: nextReservation.id,
        expiresAt,
      },
      transaction,
    });

    return { promoted: nextReservation };
  }

  await sequelize.query(`
    UPDATE library_books
    SET available_copies = available_copies + 1, updated_at = NOW()
    WHERE id = :bookId AND school_id = :schoolId;
  `, { replacements: { bookId, schoolId }, transaction });

  return { promoted: null };
}

/**
 * Transition overdue 'ready' reservations (expires_at < NOW()) to 'expired'
 * and reassign their held copy to the next pending borrower or return it to stock.
 */
async function expireOverdueReservations(schoolId, externalTransaction = null) {
  const runInTx = async (transaction) => {
    const [overdueRows] = await sequelize.query(`
      SELECT id, book_id
      FROM library_reservations
      WHERE school_id = :schoolId
        AND status = 'ready'
        AND expires_at IS NOT NULL
        AND expires_at < NOW()
      ORDER BY expires_at ASC, id ASC
      FOR UPDATE;
    `, { replacements: { schoolId }, transaction });

    if (overdueRows.length === 0) {
      return { expiredCount: 0, promotedCount: 0 };
    }

    const ids = overdueRows.map((row) => row.id);
    await sequelize.query(`
      UPDATE library_reservations
      SET status = 'expired', updated_at = NOW()
      WHERE id IN (:ids) AND school_id = :schoolId;
    `, { replacements: { ids, schoolId }, transaction });

    let promotedCount = 0;
    for (const row of overdueRows) {
      const { promoted } = await releaseHeldCopyOrPromoteNext({
        bookId: row.book_id,
        schoolId,
        transaction,
      });
      if (promoted) promotedCount += 1;
    }

    return { expiredCount: overdueRows.length, promotedCount };
  };

  if (externalTransaction) {
    return runInTx(externalTransaction);
  }

  const t = await sequelize.transaction();
  try {
    const result = await runInTx(t);
    await t.commit();
    return result;
  } catch (err) {
    await t.rollback();
    throw err;
  }
}

module.exports = {
  HOLD_DAYS,
  resolveCallerBorrower,
  releaseHeldCopyOrPromoteNext,
  expireOverdueReservations,
  recordLibraryAudit,
};
