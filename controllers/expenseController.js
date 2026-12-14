'use strict';

const sequelize = require('../config/database');
const { writeAuditLog } = require('../utils/writeAuditLog');

const ALLOWED_TRANSITIONS = {
  submitted: ['approved', 'rejected'],
  approved: ['paid', 'rejected'],
  paid: [],
  rejected: [],
};

function buildDateFilter(month, year, columnPrefix = '') {
  const yearNum = parseInt(year, 10);
  if (!Number.isInteger(yearNum) || yearNum < 2000 || yearNum > 2100) {
    return { clause: '', replacements: {} };
  }
  const col = columnPrefix ? `${columnPrefix}.date` : 'date';
  if (month && String(month) !== 'all') {
    const monthNum = parseInt(month, 10);
    if (Number.isInteger(monthNum) && monthNum >= 1 && monthNum <= 12) {
      const fromDate = `${yearNum}-${String(monthNum).padStart(2, '0')}-01`;
      const lastDay = new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate();
      const toDate = `${yearNum}-${String(monthNum).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
      return {
        clause: `AND ${col} BETWEEN :fromDate AND :toDate`,
        replacements: { fromDate, toDate },
      };
    }
  }
  return {
    clause: `AND ${col} BETWEEN :fromDate AND :toDate`,
    replacements: { fromDate: `${yearNum}-01-01`, toDate: `${yearNum}-12-31` },
  };
}

async function fetchExpenseWithUsers(id, schoolId) {
  const [[row]] = await sequelize.query(`
    SELECT
      e.id, e.category, e.amount, e.date, e.description, e.payment_mode, e.status,
      e.submitted_by, e.approved_by, e.created_at, e.updated_at,
      u1.name AS submitted_by_name,
      u2.name AS approved_by_name
    FROM expenses e
    LEFT JOIN users u1 ON u1.id = e.submitted_by
    LEFT JOIN users u2 ON u2.id = e.approved_by
    WHERE e.id = :id AND e.school_id = :schoolId
    LIMIT 1;
  `, { replacements: { id, schoolId } });
  return row || null;
}

exports.list = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const { month, year, category, status, search = '' } = req.query;

    const { clause: dateClause, replacements: dateReps } = buildDateFilter(month, year, 'e');
    const replacements = {
      schoolId,
      ...dateReps,
      category: category || null,
      status: status || null,
      search: `%${String(search || '').trim()}%`,
    };

    const [expenses] = await sequelize.query(`
      SELECT 
        e.id, e.category, e.amount, e.date, e.description, e.payment_mode, e.status,
        e.submitted_by, e.approved_by, e.created_at, e.updated_at,
        u1.name AS submitted_by_name,
        u2.name AS approved_by_name
      FROM expenses e
      LEFT JOIN users u1 ON u1.id = e.submitted_by
      LEFT JOIN users u2 ON u2.id = e.approved_by
      WHERE e.school_id = :schoolId
        ${dateClause}
        AND (:category IS NULL OR e.category = :category)
        AND (:status IS NULL OR e.status = :status)
        AND (
          :search = '%%'
          OR COALESCE(e.description, '') ILIKE :search
          OR e.category::text ILIKE :search
          OR COALESCE(e.payment_mode, '') ILIKE :search
          OR COALESCE(u1.name, '') ILIKE :search
        )
      ORDER BY e.date DESC, e.id DESC;
    `, { replacements });

    res.ok(expenses);
  } catch (err) { next(err); }
};

exports.summary = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const { month, year } = req.query;

    if (!year) return res.fail('Year is required.', [], 422);

    const { clause: dateClause, replacements: dateReps } = buildDateFilter(month, year);

    const [summary] = await sequelize.query(`
      SELECT
        category,
        COALESCE(SUM(amount) FILTER (WHERE status IN ('approved', 'paid')), 0) AS total,
        COALESCE(SUM(amount) FILTER (WHERE status = 'paid'), 0) AS paid_total,
        COALESCE(SUM(amount) FILTER (WHERE status = 'approved'), 0) AS approved_total,
        COALESCE(SUM(amount) FILTER (WHERE status = 'submitted'), 0) AS pending_total,
        COUNT(*) FILTER (WHERE status = 'submitted')::int AS pending_count,
        COALESCE(SUM(amount) FILTER (WHERE status = 'rejected'), 0) AS rejected_total
      FROM expenses
      WHERE school_id = :schoolId
        ${dateClause}
      GROUP BY category
      ORDER BY total DESC;
    `, { replacements: { schoolId, ...dateReps } });

    res.ok(summary);
  } catch (err) { next(err); }
};

exports.create = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const { category, amount, date, description, payment_mode } = req.body;

    const [[created]] = await sequelize.query(`
      INSERT INTO expenses (school_id, category, amount, date, description, payment_mode, status, submitted_by, created_at, updated_at)
      VALUES (:schoolId, :category, :amount, :date, :description, :payment_mode, 'submitted', :submittedBy, NOW(), NOW())
      RETURNING id;
    `, { 
      replacements: { 
        schoolId, 
        category, 
        amount: parseFloat(amount).toFixed(2), 
        date, 
        description: String(description || '').trim() || null, 
        payment_mode: payment_mode ? String(payment_mode).trim() : null, 
        submittedBy: req.user.id 
      } 
    });

    await writeAuditLog(sequelize, {
      tableName: 'expenses',
      recordId: created.id,
      schoolId,
      changes: [{ field: 'status', oldValue: null, newValue: 'submitted' }],
      changedBy: req.user.id,
      reason: `Recorded ${category} expense (${parseFloat(amount).toFixed(2)})`,
      ipAddress: req.ip,
      deviceInfo: req.headers['user-agent'],
    });

    const expense = await fetchExpenseWithUsers(created.id, schoolId);
    res.ok(expense, 'Expense recorded successfully.', 201);
  } catch (err) { next(err); }
};

exports.update = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;
    const { category, amount, date, description, payment_mode } = req.body;

    const [[existing]] = await sequelize.query(
      `SELECT id, status, amount, category FROM expenses WHERE id = :id AND school_id = :schoolId LIMIT 1;`,
      { replacements: { id, schoolId } }
    );
    if (!existing) return res.fail('Expense not found.', [], 404);
    if (existing.status !== 'submitted') {
      return res.fail(`Only submitted expenses can be edited (current status: ${existing.status}).`, [], 422);
    }

    await sequelize.query(`
      UPDATE expenses
      SET category = :category,
          amount = :amount,
          date = :date,
          description = :description,
          payment_mode = :payment_mode,
          updated_at = NOW()
      WHERE id = :id AND school_id = :schoolId;
    `, {
      replacements: {
        id,
        schoolId,
        category,
        amount: parseFloat(amount).toFixed(2),
        date,
        description: String(description || '').trim() || null,
        payment_mode: payment_mode ? String(payment_mode).trim() : null,
      },
    });

    await writeAuditLog(sequelize, {
      tableName: 'expenses',
      recordId: id,
      schoolId,
      changes: [
        { field: 'category', oldValue: existing.category, newValue: category },
        { field: 'amount', oldValue: existing.amount, newValue: parseFloat(amount).toFixed(2) },
      ],
      changedBy: req.user.id,
      reason: 'Updated submitted expense',
      ipAddress: req.ip,
      deviceInfo: req.headers['user-agent'],
    });

    const updated = await fetchExpenseWithUsers(id, schoolId);
    res.ok(updated, 'Expense updated successfully.');
  } catch (err) { next(err); }
};

exports.updateStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const schoolId = req.user.school_id;

    if (!['approved', 'paid', 'rejected'].includes(status)) {
      return res.fail('Invalid status.', [], 422);
    }

    const [[existing]] = await sequelize.query(
      `SELECT id, status FROM expenses WHERE id = :id AND school_id = :schoolId LIMIT 1;`,
      { replacements: { id, schoolId } }
    );
    if (!existing) return res.fail('Expense not found.', [], 404);

    const allowedNext = ALLOWED_TRANSITIONS[existing.status] || [];
    if (!allowedNext.includes(status)) {
      return res.fail(
        `Cannot change expense status from "${existing.status}" to "${status}".`,
        [],
        422
      );
    }

    let approvedByClause = '';
    const replacements = { status, id, schoolId };

    if (status === 'approved' || status === 'paid') {
      approvedByClause = ', approved_by = :approvedBy';
      replacements.approvedBy = req.user.id;
    }

    await sequelize.query(`
      UPDATE expenses
      SET status = :status, updated_at = NOW() ${approvedByClause}
      WHERE id = :id AND school_id = :schoolId;
    `, { replacements });

    await writeAuditLog(sequelize, {
      tableName: 'expenses',
      recordId: id,
      schoolId,
      changes: [{ field: 'status', oldValue: existing.status, newValue: status }],
      changedBy: req.user.id,
      reason: `Expense marked as ${status}`,
      ipAddress: req.ip,
      deviceInfo: req.headers['user-agent'],
    });

    const updated = await fetchExpenseWithUsers(id, schoolId);
    res.ok(updated, `Expense marked as ${status}.`);
  } catch (err) { next(err); }
};

exports.remove = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    const [[existing]] = await sequelize.query(`
      SELECT id, status, category, amount FROM expenses WHERE id = :id AND school_id = :schoolId LIMIT 1;
    `, { replacements: { id, schoolId } });

    if (!existing) return res.fail('Expense not found', [], 404);
    if (existing.status === 'paid') return res.fail('Cannot delete paid expenses', [], 400);

    await sequelize.query(`DELETE FROM expenses WHERE id = :id AND school_id = :schoolId;`, { replacements: { id, schoolId } });

    await writeAuditLog(sequelize, {
      tableName: 'expenses',
      recordId: id,
      schoolId,
      changes: [{ field: 'status', oldValue: existing.status, newValue: 'deleted' }],
      changedBy: req.user.id,
      reason: `Deleted ${existing.category} expense (${existing.amount})`,
      ipAddress: req.ip,
      deviceInfo: req.headers['user-agent'],
    });

    res.ok(null, 'Expense deleted successfully.');
  } catch (err) { next(err); }
};
