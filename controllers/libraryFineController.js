'use strict';

const sequelize = require('../config/database');
const { recordLibraryAudit } = require('../utils/libraryReservationHelper');

exports.getFines = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const fineStatus = req.query.fine_status !== undefined ? req.query.fine_status : 'pending';
    const borrowerType = req.query.borrower_type || '';
    const cleanSearch = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const pageNum = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
    const offset = (pageNum - 1) * limitNum;

    const conditions = ['li.school_id = :schoolId', 'li.fine_amount > 0'];
    const replacements = {
      schoolId,
      limit: limitNum,
      offset,
    };

    if (fineStatus) {
      conditions.push('li.fine_status = :fineStatus');
      replacements.fineStatus = fineStatus;
    }

    if (borrowerType) {
      conditions.push('li.borrower_type = :borrowerType');
      replacements.borrowerType = borrowerType;
    }

    if (cleanSearch) {
      conditions.push(`(
        lb.title ILIKE :pattern
        OR lb.author ILIKE :pattern
        OR (li.borrower_type = 'student' AND (
          CONCAT(s.first_name, ' ', s.last_name) ILIKE :pattern
          OR COALESCE(s.admission_no, '') ILIKE :pattern
        ))
        OR (li.borrower_type = 'teacher' AND (
          CONCAT(t.first_name, ' ', t.last_name) ILIKE :pattern
          OR COALESCE(t.email, '') ILIKE :pattern
        ))
        OR (li.borrower_type = 'staff' AND (
          COALESCE(u.name, '') ILIKE :pattern
          OR COALESCE(u.email, '') ILIKE :pattern
        ))
      )`);
      replacements.pattern = `%${cleanSearch}%`;
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;
    const joinsSql = `
      JOIN library_books lb ON lb.id = li.book_id AND lb.school_id = li.school_id
      LEFT JOIN students s ON s.id = li.borrower_id AND s.school_id = li.school_id AND li.borrower_type = 'student'
      LEFT JOIN teachers t ON t.id = li.borrower_id AND t.school_id = li.school_id AND li.borrower_type = 'teacher'
      LEFT JOIN users u ON u.id = li.borrower_id AND u.school_id = li.school_id AND li.borrower_type = 'staff'
    `;

    const [fines] = await sequelize.query(`
      SELECT
        li.id,
        li.school_id,
        li.book_id,
        li.borrower_type,
        li.borrower_id,
        li.issue_date,
        li.due_date,
        li.return_date,
        li.status,
        li.fine_amount::float AS fine_amount,
        li.fine_status,
        li.fine_remarks,
        li.created_at,
        li.updated_at,
        GREATEST(0, (COALESCE(li.return_date, CURRENT_DATE) - li.due_date))::int AS late_days,
        lb.title AS book_title,
        lb.author AS book_author,
        CASE
          WHEN li.borrower_type = 'student' THEN NULLIF(TRIM(CONCAT(s.first_name, ' ', s.last_name)), '')
          WHEN li.borrower_type = 'teacher' THEN NULLIF(TRIM(CONCAT(t.first_name, ' ', t.last_name)), '')
          ELSE NULLIF(TRIM(u.name), '')
        END AS borrower_name,
        CASE
          WHEN li.borrower_type = 'student' THEN COALESCE(s.admission_no, 'Student')
          WHEN li.borrower_type = 'teacher' THEN COALESCE(t.email, 'Teacher')
          ELSE COALESCE(u.email, 'Staff')
        END AS borrower_identifier
      FROM library_issues li
      ${joinsSql}
      ${whereClause}
      ORDER BY li.return_date DESC NULLS LAST, li.updated_at DESC, li.id DESC
      LIMIT :limit OFFSET :offset;
    `, { replacements });

    const [[countRow]] = await sequelize.query(`
      SELECT COUNT(*)::int AS count
      FROM library_issues li
      ${joinsSql}
      ${whereClause};
    `, { replacements });

    const total = countRow?.count || 0;
    const totalPages = Math.max(Math.ceil(total / limitNum), 1);

    res.ok({
      fines,
      total,
      page: pageNum,
      totalPages,
    });
  } catch (err) { next(err); }
};

exports.updateFineStatus = async (req, res, next) => {
  const t = await sequelize.transaction();
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;
    const { fine_status, fine_remarks } = req.body;

    const [[existing]] = await sequelize.query(`
      SELECT id, fine_amount, fine_status, fine_remarks
      FROM library_issues
      WHERE id = :id AND school_id = :schoolId AND fine_amount > 0
      FOR UPDATE;
    `, { replacements: { id, schoolId }, transaction: t });

    if (!existing) {
      await t.rollback();
      return res.fail('Fine record not found.', [], 404);
    }

    if (existing.fine_status !== 'pending') {
      await t.rollback();
      return res.fail(`This fine has already been marked as ${existing.fine_status}.`, [], 400);
    }

    const cleanRemarks = typeof fine_remarks === 'string' && fine_remarks.trim()
      ? fine_remarks.trim()
      : (existing.fine_remarks || null);

    const [[updated]] = await sequelize.query(`
      UPDATE library_issues
      SET
        fine_status = :fine_status,
        fine_remarks = :fine_remarks,
        updated_at = NOW()
      WHERE id = :id AND school_id = :schoolId
      RETURNING *;
    `, {
      replacements: { id, schoolId, fine_status, fine_remarks: cleanRemarks },
      transaction: t,
    });

    await recordLibraryAudit(req, {
      tableName: 'library_issues',
      recordId: existing.id,
      changes: { field: 'fine_status', oldValue: existing.fine_status, newValue: fine_status },
      reason: cleanRemarks || `Marked library fine ₹${existing.fine_amount} as ${fine_status}`,
    }, t);

    await t.commit();
    res.ok(updated, `Fine marked as ${fine_status}.`);
  } catch (err) {
    await t.rollback();
    next(err);
  }
};

exports.getFineSummary = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;

    const [[summary]] = await sequelize.query(`
      SELECT
        COALESCE(SUM(CASE WHEN fine_status = 'paid' THEN fine_amount ELSE 0 END), 0)::float AS total_collected,
        COALESCE(SUM(CASE WHEN fine_status = 'waived' THEN fine_amount ELSE 0 END), 0)::float AS total_waived,
        COALESCE(SUM(CASE WHEN fine_status = 'pending' THEN fine_amount ELSE 0 END), 0)::float AS total_pending,
        COUNT(*) FILTER (WHERE fine_status = 'paid')::int AS paid_count,
        COUNT(*) FILTER (WHERE fine_status = 'waived')::int AS waived_count,
        COUNT(*) FILTER (WHERE fine_status = 'pending')::int AS pending_count
      FROM library_issues
      WHERE school_id = :schoolId AND fine_amount > 0;
    `, { replacements: { schoolId } });

    res.ok(summary || {
      total_collected: 0,
      total_waived: 0,
      total_pending: 0,
      paid_count: 0,
      waived_count: 0,
      pending_count: 0,
    });
  } catch (err) { next(err); }
};
