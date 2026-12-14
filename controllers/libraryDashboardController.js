'use strict';

const sequelize = require('../config/database');
const { expireOverdueReservations } = require('../utils/libraryReservationHelper');

exports.getDashboardStats = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    await expireOverdueReservations(schoolId);

    const startOfMonth = new Date();
    startOfMonth.setDate(1);
    startOfMonth.setHours(0, 0, 0, 0);

    const [[stats]] = await sequelize.query(`
      SELECT
        (SELECT COUNT(*)::int FROM library_books WHERE school_id = :schoolId AND is_deleted = false) AS total_books,
        (SELECT COALESCE(SUM(available_copies), 0)::int FROM library_books WHERE school_id = :schoolId AND is_deleted = false) AS total_available_copies,
        (SELECT COUNT(*)::int FROM library_issues WHERE school_id = :schoolId AND status != 'returned') AS total_currently_issued,
        (SELECT COUNT(*)::int FROM library_issues WHERE school_id = :schoolId AND status != 'returned' AND (status = 'overdue' OR due_date < CURRENT_DATE)) AS total_overdue,
        (SELECT COALESCE(SUM(fine_amount), 0)::float FROM library_issues WHERE school_id = :schoolId AND fine_status = 'paid' AND updated_at >= :startOfMonth) AS total_fine_this_month,
        (SELECT COALESCE(SUM(fine_amount), 0)::float FROM library_issues WHERE school_id = :schoolId AND fine_status = 'pending' AND fine_amount > 0) AS total_pending_fines,
        (SELECT COUNT(*)::int FROM library_reservations WHERE school_id = :schoolId AND status = 'pending') AS pending_reservations,
        (SELECT COUNT(*)::int FROM library_reservations WHERE school_id = :schoolId AND status = 'ready') AS ready_reservations
    `, { replacements: { schoolId, startOfMonth } });

    const [recentIssues] = await sequelize.query(`
      SELECT
        li.id,
        li.book_id,
        li.borrower_type,
        li.borrower_id,
        li.issue_date,
        li.due_date,
        li.return_date,
        CASE
          WHEN li.status = 'issued' AND li.due_date < CURRENT_DATE THEN 'overdue'
          ELSE li.status::text
        END AS status,
        li.fine_amount::float AS fine_amount,
        li.fine_status,
        lb.title AS book_title,
        CASE
          WHEN li.borrower_type = 'student' THEN NULLIF(TRIM(CONCAT(s.first_name, ' ', s.last_name)), '')
          WHEN li.borrower_type = 'teacher' THEN NULLIF(TRIM(CONCAT(t.first_name, ' ', t.last_name)), '')
          ELSE NULLIF(TRIM(u.name), '')
        END AS borrower_name
      FROM library_issues li
      JOIN library_books lb ON lb.id = li.book_id AND lb.school_id = li.school_id
      LEFT JOIN students s ON s.id = li.borrower_id AND s.school_id = li.school_id AND li.borrower_type = 'student'
      LEFT JOIN teachers t ON t.id = li.borrower_id AND t.school_id = li.school_id AND li.borrower_type = 'teacher'
      LEFT JOIN users u ON u.id = li.borrower_id AND u.school_id = li.school_id AND li.borrower_type = 'staff'
      WHERE li.school_id = :schoolId AND li.status != 'returned'
      ORDER BY li.issue_date DESC, li.id DESC
      LIMIT 5
    `, { replacements: { schoolId } });

    const [topBooks] = await sequelize.query(`
      SELECT lb.id, lb.title, lb.author, lb.cover_image_url, COUNT(li.id)::int AS borrow_count
      FROM library_issues li
      JOIN library_books lb ON lb.id = li.book_id AND lb.school_id = li.school_id AND lb.is_deleted = false
      WHERE li.school_id = :schoolId
      GROUP BY lb.id, lb.title, lb.author, lb.cover_image_url
      ORDER BY borrow_count DESC, lb.title ASC
      LIMIT 5
    `, { replacements: { schoolId } });

    const [categoryStats] = await sequelize.query(`
      SELECT category, COUNT(*)::int AS count
      FROM library_books
      WHERE school_id = :schoolId AND is_deleted = false
      GROUP BY category
      ORDER BY count DESC
    `, { replacements: { schoolId } });

    const [monthlyTrends] = await sequelize.query(`
      SELECT TO_CHAR(issue_date, 'Mon') AS month, COUNT(*)::int AS count
      FROM library_issues
      WHERE school_id = :schoolId AND issue_date >= NOW() - INTERVAL '6 months'
      GROUP BY TO_CHAR(issue_date, 'Mon'), DATE_TRUNC('month', issue_date)
      ORDER BY DATE_TRUNC('month', issue_date) ASC
    `, { replacements: { schoolId } });

    res.ok({
      stats,
      recentIssues,
      topBooks,
      categoryStats,
      monthlyTrends,
    });
  } catch (err) { next(err); }
};
