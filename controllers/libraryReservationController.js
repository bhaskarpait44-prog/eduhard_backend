'use strict';

const { LibraryReservation, LibraryBook, sequelize } = require('../models');
const {
  HOLD_DAYS,
  resolveCallerBorrower,
  releaseHeldCopyOrPromoteNext,
  expireOverdueReservations,
  recordLibraryAudit,
} = require('../utils/libraryReservationHelper');

async function findBorrowerRecord({ borrowerId, borrowerType, schoolId }) {
  if (borrowerType === 'student') {
    const [[row]] = await sequelize.query(`
      SELECT id FROM students
      WHERE id = :borrowerId AND school_id = :schoolId AND is_deleted = false AND is_active = true
      LIMIT 1;
    `, { replacements: { borrowerId, schoolId } });
    return row || null;
  }

  if (borrowerType === 'teacher') {
    const [[row]] = await sequelize.query(`
      SELECT id FROM teachers
      WHERE id = :borrowerId AND school_id = :schoolId AND is_deleted = false AND is_active = true
      LIMIT 1;
    `, { replacements: { borrowerId, schoolId } });
    return row || null;
  }

  const [[row]] = await sequelize.query(`
    SELECT id FROM users
    WHERE id = :borrowerId AND school_id = :schoolId AND is_deleted = false AND is_active = true
    LIMIT 1;
  `, { replacements: { borrowerId, schoolId } });
  return row || null;
}

function formatReservationRow(row) {
  let studentBorrower = null;
  let teacherBorrower = null;
  let staffBorrower = null;
  let borrowerName = '—';
  let borrowerIdentifier = row.borrower_type;

  if (row.borrower_type === 'student' && row.student_first_name) {
    borrowerName = [row.student_first_name, row.student_last_name].filter(Boolean).join(' ').trim();
    borrowerIdentifier = row.student_admission_no || 'Student';
    studentBorrower = {
      first_name: row.student_first_name,
      last_name: row.student_last_name,
      admission_no: row.student_admission_no,
    };
  } else if (row.borrower_type === 'teacher' && row.teacher_first_name) {
    borrowerName = [row.teacher_first_name, row.teacher_last_name].filter(Boolean).join(' ').trim();
    borrowerIdentifier = row.teacher_email || 'Teacher';
    teacherBorrower = {
      first_name: row.teacher_first_name,
      last_name: row.teacher_last_name,
      email: row.teacher_email,
    };
  } else if (row.borrower_type === 'staff' && row.staff_name) {
    borrowerName = row.staff_name;
    borrowerIdentifier = row.staff_email || 'Staff';
    staffBorrower = {
      name: row.staff_name,
      email: row.staff_email,
    };
  }

  return {
    id: row.id,
    school_id: row.school_id,
    book_id: row.book_id,
    borrower_id: row.borrower_id,
    borrower_type: row.borrower_type,
    borrower_name: borrowerName,
    borrower_identifier: borrowerIdentifier,
    reservation_date: row.reservation_date,
    status: row.status,
    expires_at: row.expires_at,
    queue_position: row.queue_position ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    book: {
      id: row.book_id,
      title: row.book_title,
      author: row.book_author,
      available_copies: row.book_available_copies,
    },
    studentBorrower,
    teacherBorrower,
    staffBorrower,
  };
}

exports.getReservations = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    await expireOverdueReservations(schoolId);

    const status = req.query.status || '';
    const borrowerType = req.query.borrower_type || '';
    const cleanSearch = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const pageNum = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(req.query.limit, 10) || 15, 1), 50);
    const offset = (pageNum - 1) * limitNum;

    const conditions = ['lr.school_id = :schoolId'];
    const replacements = { schoolId, limit: limitNum, offset };

    if (status) {
      conditions.push('lr.status = :status');
      replacements.status = status;
    }
    if (borrowerType) {
      conditions.push('lr.borrower_type = :borrowerType');
      replacements.borrowerType = borrowerType;
    }
    if (cleanSearch) {
      conditions.push(`(
        lb.title ILIKE :pattern
        OR lb.author ILIKE :pattern
        OR COALESCE(lb.isbn, '') ILIKE :pattern
        OR (lr.borrower_type = 'student' AND (
          CONCAT(st.first_name, ' ', st.last_name) ILIKE :pattern
          OR COALESCE(st.admission_no, '') ILIKE :pattern
        ))
        OR (lr.borrower_type = 'teacher' AND (
          CONCAT(tc.first_name, ' ', tc.last_name) ILIKE :pattern
          OR COALESCE(tc.email, '') ILIKE :pattern
        ))
        OR (lr.borrower_type = 'staff' AND (
          COALESCE(us.name, '') ILIKE :pattern
          OR COALESCE(us.email, '') ILIKE :pattern
        ))
      )`);
      replacements.pattern = `%${cleanSearch}%`;
    }

    const whereSql = conditions.join(' AND ');
    const joinsSql = `
      JOIN library_books lb ON lb.id = lr.book_id AND lb.school_id = lr.school_id
      LEFT JOIN students st ON st.id = lr.borrower_id AND st.school_id = lr.school_id AND lr.borrower_type = 'student'
      LEFT JOIN teachers tc ON tc.id = lr.borrower_id AND tc.school_id = lr.school_id AND lr.borrower_type = 'teacher'
      LEFT JOIN users us ON us.id = lr.borrower_id AND us.school_id = lr.school_id AND lr.borrower_type = 'staff'
    `;

    const [[countRow]] = await sequelize.query(`
      SELECT COUNT(*)::int AS total
      FROM library_reservations lr
      ${joinsSql}
      WHERE ${whereSql};
    `, { replacements });

    const [rows] = await sequelize.query(`
      SELECT
        lr.id, lr.school_id, lr.book_id, lr.borrower_id, lr.borrower_type,
        lr.reservation_date, lr.status, lr.expires_at, lr.created_at, lr.updated_at,
        lb.title AS book_title, lb.author AS book_author, lb.available_copies AS book_available_copies,
        st.first_name AS student_first_name, st.last_name AS student_last_name, st.admission_no AS student_admission_no,
        tc.first_name AS teacher_first_name, tc.last_name AS teacher_last_name, tc.email AS teacher_email,
        us.name AS staff_name, us.email AS staff_email,
        CASE WHEN lr.status = 'pending' THEN (
          SELECT COUNT(*)::int
          FROM library_reservations p2
          WHERE p2.school_id = lr.school_id
            AND p2.book_id = lr.book_id
            AND p2.status = 'pending'
            AND (
              p2.reservation_date < lr.reservation_date
              OR (p2.reservation_date = lr.reservation_date AND p2.id <= lr.id)
            )
        ) ELSE NULL END AS queue_position
      FROM library_reservations lr
      ${joinsSql}
      WHERE ${whereSql}
      ORDER BY lr.reservation_date ASC, lr.id ASC
      LIMIT :limit OFFSET :offset;
    `, { replacements });

    const [[summary]] = await sequelize.query(`
      SELECT
        COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
        COUNT(*) FILTER (WHERE status = 'ready')::int AS ready,
        COUNT(*) FILTER (WHERE status = 'expired')::int AS expired,
        COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
        COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
        COUNT(*) FILTER (WHERE status = 'ready' AND expires_at IS NOT NULL AND expires_at <= NOW() + INTERVAL '24 hours')::int AS expiring_soon
      FROM library_reservations
      WHERE school_id = :schoolId;
    `, { replacements: { schoolId } });

    const total = countRow?.total || 0;
    const totalPages = Math.max(Math.ceil(total / limitNum), 1);

    res.ok({
      reservations: rows.map(formatReservationRow),
      total,
      page: pageNum,
      totalPages,
      summary: summary || { pending: 0, ready: 0, expired: 0, completed: 0, cancelled: 0, expiring_soon: 0 },
    });
  } catch (err) { next(err); }
};

exports.createReservation = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const bookId = parseInt(req.body.book_id, 10);
    const canReserveForOthers = ['admin', 'librarian'].includes(req.user.role) && req.body.borrower_id;

    let actualBorrowerId;
    let borrowerType;

    if (canReserveForOthers) {
      actualBorrowerId = parseInt(req.body.borrower_id, 10);
      const requestedType = req.body.borrower_type;
      borrowerType = ['student', 'teacher', 'staff'].includes(requestedType) ? requestedType : 'student';
      if (!actualBorrowerId) return res.fail('Valid borrower_id is required.', [], 422);

      const borrowerExists = await findBorrowerRecord({
        borrowerId: actualBorrowerId,
        borrowerType,
        schoolId,
      });
      if (!borrowerExists) {
        return res.fail('Selected borrower account was not found or is inactive.', [], 404);
      }
    } else {
      const caller = resolveCallerBorrower(req.user);
      if (caller.error) {
        return res.fail(caller.error, [], 403);
      }
      actualBorrowerId = caller.borrowerId;
      borrowerType = caller.borrowerType;
    }

    const book = await LibraryBook.findOne({
      where: { id: bookId, school_id: schoolId, is_deleted: false },
    });

    if (!book) return res.fail('Book not found.', [], 404);

    const existing = await LibraryReservation.findOne({
      where: {
        school_id: schoolId,
        book_id: bookId,
        borrower_id: actualBorrowerId,
        borrower_type: borrowerType,
        status: ['pending', 'ready'],
      },
    });

    if (existing) {
      return res.fail(
        canReserveForOthers
          ? 'This borrower already has an active reservation for this book.'
          : 'You already have an active reservation for this book.',
        [],
        400
      );
    }

    const [[activeIssue]] = await sequelize.query(`
      SELECT id FROM library_issues
      WHERE school_id = :schoolId AND book_id = :bookId
        AND borrower_id = :borrowerId AND borrower_type = :borrowerType
        AND status != 'returned'
      LIMIT 1;
    `, { replacements: { schoolId, bookId, borrowerId: actualBorrowerId, borrowerType } });

    if (activeIssue) {
      return res.fail(
        canReserveForOthers
          ? 'This borrower already has this book issued.'
          : 'You already have this book issued to you.',
        [],
        400
      );
    }

    const reservation = await LibraryReservation.create({
      school_id: schoolId,
      book_id: bookId,
      borrower_id: actualBorrowerId,
      borrower_type: borrowerType,
      status: 'pending',
    });

    await recordLibraryAudit(req, {
      tableName: 'library_reservations',
      recordId: reservation.id,
      changes: { field: 'status', oldValue: null, newValue: `pending (${borrowerType} #${actualBorrowerId})` },
      reason: `Reserved library book "${book.title}"`,
    });

    res.ok(reservation, 'Book reserved successfully.', 201);
  } catch (err) { next(err); }
};

exports.cancelReservation = async (req, res, next) => {
  const t = await sequelize.transaction();
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    const [[reservation]] = await sequelize.query(`
      SELECT id, school_id, book_id, borrower_id, borrower_type, status
      FROM library_reservations
      WHERE id = :id AND school_id = :schoolId
      FOR UPDATE;
    `, { replacements: { id, schoolId }, transaction: t });

    if (!reservation) {
      await t.rollback();
      return res.fail('Reservation not found.', [], 404);
    }

    if (!['admin', 'librarian'].includes(req.user.role)) {
      const caller = resolveCallerBorrower(req.user);
      if (
        caller.error
        || reservation.borrower_id !== caller.borrowerId
        || reservation.borrower_type !== caller.borrowerType
      ) {
        await t.rollback();
        return res.fail('Unauthorized to cancel this reservation.', [], 403);
      }
    }

    if (['completed', 'cancelled'].includes(reservation.status)) {
      await t.rollback();
      return res.fail(`Reservation is already ${reservation.status}.`, [], 400);
    }

    const previousStatus = reservation.status;

    await sequelize.query(`
      UPDATE library_reservations
      SET status = 'cancelled', updated_at = NOW()
      WHERE id = :id AND school_id = :schoolId;
    `, { replacements: { id, schoolId }, transaction: t });

    let promotedNext = false;
    if (previousStatus === 'ready') {
      const { promoted } = await releaseHeldCopyOrPromoteNext({
        bookId: reservation.book_id,
        schoolId,
        transaction: t,
      });
      promotedNext = Boolean(promoted);
    }

    await recordLibraryAudit(req, {
      tableName: 'library_reservations',
      recordId: reservation.id,
      changes: { field: 'status', oldValue: previousStatus, newValue: 'cancelled' },
      reason: `Cancelled library reservation #${reservation.id}`,
    }, t);

    await t.commit();

    const message = previousStatus === 'ready'
      ? (promotedNext
          ? 'Reservation cancelled and the held copy was assigned to the next borrower in line.'
          : 'Reservation cancelled and the held copy was returned to available stock.')
      : 'Reservation cancelled.';

    res.ok(null, message);
  } catch (err) {
    await t.rollback();
    next(err);
  }
};

exports.getMyReservations = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const caller = resolveCallerBorrower(req.user);
    if (caller.error) {
      return res.fail(caller.error, [], 403);
    }

    await expireOverdueReservations(schoolId);

    const [rows] = await sequelize.query(`
      SELECT
        lr.id, lr.book_id, lr.borrower_id, lr.borrower_type,
        lr.reservation_date, lr.status, lr.expires_at,
        lb.title AS book_title, lb.author AS book_author, lb.available_copies AS book_available_copies,
        CASE WHEN lr.status = 'pending' THEN (
          SELECT COUNT(*)::int
          FROM library_reservations p2
          WHERE p2.school_id = lr.school_id
            AND p2.book_id = lr.book_id
            AND p2.status = 'pending'
            AND (
              p2.reservation_date < lr.reservation_date
              OR (p2.reservation_date = lr.reservation_date AND p2.id <= lr.id)
            )
        ) ELSE NULL END AS queue_position
      FROM library_reservations lr
      JOIN library_books lb ON lb.id = lr.book_id AND lb.school_id = lr.school_id
      WHERE lr.school_id = :schoolId
        AND lr.borrower_id = :borrowerId
        AND lr.borrower_type = :borrowerType
      ORDER BY lr.reservation_date DESC, lr.id DESC;
    `, { replacements: { schoolId, borrowerId: caller.borrowerId, borrowerType: caller.borrowerType } });

    const reservations = rows.map((row) => ({
      id: row.id,
      book_id: row.book_id,
      borrower_id: row.borrower_id,
      borrower_type: row.borrower_type,
      reservation_date: row.reservation_date,
      status: row.status,
      expires_at: row.expires_at,
      queue_position: row.queue_position,
      book: {
        title: row.book_title,
        author: row.book_author,
        available_copies: row.book_available_copies,
      },
    }));

    res.ok(reservations);
  } catch (err) { next(err); }
};

exports.markReady = async (req, res, next) => {
  const t = await sequelize.transaction();
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    await expireOverdueReservations(schoolId, t);

    const [[reservation]] = await sequelize.query(`
      SELECT id, school_id, book_id, borrower_id, borrower_type, status
      FROM library_reservations
      WHERE id = :id AND school_id = :schoolId
      FOR UPDATE;
    `, { replacements: { id, schoolId }, transaction: t });

    if (!reservation) {
      await t.rollback();
      return res.fail('Reservation not found.', [], 404);
    }

    if (reservation.status !== 'pending') {
      await t.rollback();
      return res.fail(`Only pending reservations can be marked ready (current status: ${reservation.status}).`, [], 400);
    }

    const [[book]] = await sequelize.query(`
      SELECT id, title, available_copies
      FROM library_books
      WHERE id = :bookId AND school_id = :schoolId AND is_deleted = false
      FOR UPDATE;
    `, { replacements: { bookId: reservation.book_id, schoolId }, transaction: t });

    if (!book) {
      await t.rollback();
      return res.fail('Book not found in catalog.', [], 404);
    }

    if (book.available_copies <= 0) {
      await t.rollback();
      return res.fail(
        `No available copies of "${book.title}" are currently on shelf. Wait for a return or an expired hold to clear.`,
        [],
        400
      );
    }

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + HOLD_DAYS);

    const [[updated]] = await sequelize.query(`
      UPDATE library_reservations
      SET status = 'ready', expires_at = :expiresAt, updated_at = NOW()
      WHERE id = :id AND school_id = :schoolId
      RETURNING *;
    `, { replacements: { id, schoolId, expiresAt }, transaction: t });

    await sequelize.query(`
      UPDATE library_books
      SET available_copies = available_copies - 1, updated_at = NOW()
      WHERE id = :bookId AND school_id = :schoolId;
    `, { replacements: { bookId: reservation.book_id, schoolId }, transaction: t });

    await recordLibraryAudit(req, {
      tableName: 'library_reservations',
      recordId: updated.id,
      changes: { field: 'status', oldValue: 'pending', newValue: 'ready' },
      reason: `Marked reservation #${updated.id} ready for pickup`,
    }, t);

    await t.commit();
    res.ok(updated, 'Reservation marked as ready for pickup.');
  } catch (err) {
    await t.rollback();
    next(err);
  }
};

exports.clearExpired = async (req, res, next) => {
  const t = await sequelize.transaction();
  try {
    const schoolId = req.user.school_id;
    const { expiredCount } = await expireOverdueReservations(schoolId, t);

    const [clearedRows] = await sequelize.query(`
      UPDATE library_reservations
      SET status = 'cancelled', updated_at = NOW()
      WHERE school_id = :schoolId AND status = 'expired'
      RETURNING id;
    `, { replacements: { schoolId }, transaction: t });

    if (clearedRows.length > 0) {
      await recordLibraryAudit(req, {
        tableName: 'library_reservations',
        recordId: clearedRows[0].id,
        changes: { field: 'bulk_clear_expired', oldValue: `${clearedRows.length} expired`, newValue: 'cancelled' },
        reason: `Cleared ${clearedRows.length} expired library reservation(s)`,
      }, t);
    }

    await t.commit();

    const clearedCount = clearedRows.length;
    res.ok(
      { expiredNowCount: expiredCount, clearedCount },
      clearedCount > 0
        ? `Cleared ${clearedCount} expired reservation(s).`
        : 'No expired reservations to clear.'
    );
  } catch (err) {
    await t.rollback();
    next(err);
  }
};
