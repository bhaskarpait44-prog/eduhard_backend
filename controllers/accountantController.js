'use strict';

const bcrypt = require('bcryptjs');
const PDFDocument = require('pdfkit');
const { 
  Session, 
  School, 
  User, 
  FeeInvoice, 
  FeePayment, 
  FeeStructure, 
  Enrollment, 
  Student, 
  Class, 
  Section,
  Notice,
  sequelize 
} = require('../models');
const feeManager = require('../utils/feeManager');
const feeController = require('./feeController');
const { notifyClass, notifyAllStudents, sendNotification } = require('../utils/notification');
const { invalidateCache } = require('../middlewares/cache');
const { writeAuditLog } = require('../utils/writeAuditLog');

const PAYMENT_MODES = ['cash', 'online', 'cheque', 'dd', 'upi'];
const CONCESSION_REASONS = [
  'Financial hardship',
  'Scholarship',
  'Staff ward concession',
  'Management decision',
  'RTE',
  'Merit based',
  'Sibling discount',
  'Other',
];

const toNumber = (value) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
};

const getLocalDateString = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

async function resolveSessionId(requestedSessionId, schoolId, allowLocked = false) {
  let session = null;
  if (requestedSessionId) {
    session = await Session.findOne({
      where: { id: requestedSessionId, school_id: schoolId },
      attributes: ['id', 'name', 'start_date', 'end_date', 'is_current', 'is_locked']
    });
  }

  if (!session) {
    session = await Session.findOne({
      where: { school_id: schoolId, is_current: true },
      attributes: ['id', 'name', 'start_date', 'end_date', 'is_current', 'is_locked']
    });
  }

  if (session && session.is_locked && !allowLocked) {
    throw new Error('Session is locked. Cannot perform financial writes.');
  }

  return session || null;
}

function buildReceiptNo(paymentId, paymentDate = new Date()) {
  const year = new Date(paymentDate).getFullYear();
  return `RCP-${year}-${String(paymentId).padStart(5, '0')}`;
}

async function writeFinancialAudit(req, tableName, recordId, field, newValue, reason = null, oldValue = null) {
  await sequelize.getQueryInterface().bulkInsert('audit_logs', [{
    table_name: tableName,
    record_id: recordId,
    field_name: field,
    old_value: oldValue == null ? null : String(oldValue),
    new_value: newValue == null ? null : String(newValue),
    changed_by: req.user?.id || null,
    reason,
    ip_address: req.ip || null,
    device_info: (req.headers['user-agent'] || '').slice(0, 299),
    created_at: new Date(),
  }]).catch(() => {});
}

function streamPdf(res, fileName, render) {
  const doc = new PDFDocument({ margin: 40, size: 'A4' });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${fileName}"`);
  doc.pipe(res);
  render(doc);
  doc.end();
}

async function getSchoolProfile(schoolId) {
  const school = await School.findByPk(schoolId, {
    attributes: ['id', 'name', 'address', 'phone', 'email']
  });
  return school || {
    name: 'School',
    address: '',
    phone: '',
    email: '',
  };
}

async function getReceiptPayload(paymentId, schoolId) {
  const [[payment]] = await sequelize.query(`
    SELECT
      fp.id,
      fp.amount,
      fp.payment_date,
      fp.payment_mode,
      fp.transaction_ref,
      fp.upi_id,
      cp.bank_name,
      cp.cheque_number,
      cp.status AS cheque_status,
      fi.id AS invoice_id,
      fi.amount_due,
      fi.amount_paid,
      fi.late_fee_amount,
      fi.concession_amount,
      fi.status,
      fi.due_date,
      fs.name AS fee_name,
      s.id AS student_id,
      s.admission_no,
      e.roll_number AS roll_no,
      s.first_name || ' ' || s.last_name AS student_name,
      c.name AS class_name,
      sec.name AS section_name,
      sess.name AS session_name,
      u.name AS received_by_name
    FROM fee_payments fp
    JOIN fee_invoices fi ON fi.id = fp.invoice_id
    JOIN fee_structures fs ON fs.id = fi.fee_structure_id
    JOIN enrollments e ON e.id = fi.enrollment_id
    JOIN sessions sess ON sess.id = e.session_id
    JOIN students s ON s.id = e.student_id
    LEFT JOIN classes c ON c.id = e.class_id
    LEFT JOIN sections sec ON sec.id = e.section_id
    LEFT JOIN cheque_payments cp ON cp.payment_id = fp.id
    LEFT JOIN users u ON u.id = fp.received_by
    WHERE fp.id = :paymentId
      AND s.school_id = :schoolId
    LIMIT 1;
  `, { replacements: { paymentId, schoolId } });

  return payment || null;
}

async function getStudentFinanceSummary(studentId, sessionId, schoolId) {
  const [[student]] = await sequelize.query(`
    SELECT
      s.id,
      s.admission_no,
      e.roll_number AS roll_no,
      s.first_name,
      s.last_name,
      e.id AS enrollment_id,
      c.name AS class_name,
      sec.name AS section_name,
      sess.name AS session_name
    FROM students s
    JOIN enrollments e ON e.student_id = s.id
    JOIN sessions sess ON sess.id = e.session_id
    LEFT JOIN classes c ON c.id = e.class_id
    LEFT JOIN sections sec ON sec.id = e.section_id
    WHERE s.id = :studentId
      AND s.school_id = :schoolId
      AND e.session_id = :sessionId
    ORDER BY e.id DESC
    LIMIT 1;
  `, { replacements: { studentId, schoolId, sessionId } });

  if (!student) return null;

  const [invoices] = await sequelize.query(`
    SELECT
      fi.id,
      fi.due_date,
      fi.amount_due,
      fi.amount_paid,
      fi.late_fee_amount,
      fi.concession_amount,
      fi.concession_reason,
      fi.concession_type,
      fi.concession_reference,
      fi.status,
      fi.carry_from_invoice_id,
      fs.name AS fee_name,
      COALESCE(fi.amount_due + fi.late_fee_amount - fi.concession_amount - fi.amount_paid, 0) AS balance
    FROM fee_invoices fi
    JOIN fee_structures fs ON fs.id = fi.fee_structure_id
    WHERE fi.enrollment_id = :enrollmentId
    ORDER BY
      CASE
        WHEN fi.status = 'pending' AND fi.due_date < CURRENT_DATE THEN 0
        WHEN fi.status = 'pending' THEN 1
        WHEN fi.status = 'partial' THEN 2
        WHEN fi.status = 'paid' THEN 3
        ELSE 4
      END,
      fi.due_date ASC,
      fi.id DESC;
  `, { replacements: { enrollmentId: student.enrollment_id } });

  const [payments] = await sequelize.query(`
    SELECT
      fp.id,
      fp.amount,
      fp.payment_date,
      fp.payment_mode,
      fp.transaction_ref,
      fp.invoice_id,
      fi.due_date,
      fs.name AS fee_name,
      COALESCE(NULLIF(fp.transaction_ref, ''), CONCAT('RCP-', EXTRACT(YEAR FROM fp.payment_date)::int, '-', LPAD(fp.id::text, 5, '0'))) AS receipt_no
    FROM fee_payments fp
    JOIN fee_invoices fi ON fi.id = fp.invoice_id
    JOIN fee_structures fs ON fs.id = fi.fee_structure_id
    WHERE fi.enrollment_id = :enrollmentId
    ORDER BY fp.payment_date DESC, fp.id DESC;
  `, { replacements: { enrollmentId: student.enrollment_id } });

  const summary = invoices.reduce((acc, invoice) => {
    acc.total_fee += toNumber(invoice.amount_due);
    acc.total_paid += toNumber(invoice.amount_paid);
    acc.balance += toNumber(invoice.balance);
    acc.concession += toNumber(invoice.concession_amount);
    acc.late_fee += toNumber(invoice.late_fee_amount);
    return acc;
  }, {
    total_fee: 0,
    total_paid: 0,
    balance: 0,
    concession: 0,
    late_fee: 0,
  });

  return {
    student: {
      ...student,
      name: `${student.first_name} ${student.last_name}`.trim(),
    },
    summary,
    invoices,
    payments,
  };
}

async function createFeeNotice(req, {
  title,
  content,
  targetScope,
  classId = null,
  sectionId = null,
  targetStudentId = null,
  expiryDate = null,
}) {
  try {
    const [[notice]] = await sequelize.query(`
      INSERT INTO teacher_notices (
        teacher_id, created_by_user_id, created_by_role,
        class_id, section_id, target_student_id,
        title, content, category, target_scope,
        publish_date, expiry_date, is_active, created_at, updated_at
      )
      VALUES (
        NULL, :userId, :role, :classId, :sectionId, :targetStudentId,
        :title, :content, 'fee', :targetScope,
        NOW(), :expiryDate, true, NOW(), NOW()
      )
      RETURNING *;
    `, {
      replacements: {
        userId: req.user.id,
        role: req.user.role,
        classId,
        sectionId,
        targetStudentId,
        title,
        content,
        targetScope,
        expiryDate,
      },
    });

    await writeFinancialAudit(req, 'teacher_notices', notice.id, 'created', title, 'Accountant fee notice created');

    if (targetScope === 'all_students') {
      await notifyAllStudents(req.user.school_id, title, content, 'notice', { notice_id: notice.id, category: 'fee' });
    } else if (targetScope === 'whole_class' || targetScope === 'specific_section') {
      await notifyClass(classId, sectionId, title, content, 'notice', { notice_id: notice.id, category: 'fee' });
    } else if (targetScope === 'specific_student') {
      await sendNotification({ studentId: targetStudentId, title, content, type: 'notice', data: { notice_id: notice.id, category: 'fee' } });
    }

    return notice;
  } catch (error) {
    console.error('[Fee Notice Error]', error);
    throw error;
  }
}

async function ensureClassBelongsToSchool(classId, schoolId) {
  return await Class.findOne({
    where: { id: classId, school_id: schoolId, is_deleted: false },
    attributes: ['id']
  });
}

async function ensureStudentBelongsToSchool(studentId, schoolId) {
  return await Student.findOne({
    where: { id: studentId, school_id: schoolId, is_deleted: false },
    attributes: ['id']
  });
}

exports.getDashboard = feeController.getDashboard;

exports.getTodayStats = async (req, res, next) => {
  try {
    const session = await resolveSessionId(req.query.session_id, req.user.school_id, true);
    if (!session) return res.fail('No active session found.', [], 404);

    const [[today]] = await sequelize.query(`
      SELECT
        COALESCE(SUM(fp.amount), 0) AS total_amount,
        COUNT(fp.id)::int AS transaction_count
      FROM fee_payments fp
      JOIN fee_invoices fi ON fi.id = fp.invoice_id
      JOIN enrollments e ON e.id = fi.enrollment_id
      JOIN students s ON s.id = e.student_id
      WHERE e.session_id = :sessionId
        AND s.school_id = :schoolId
        AND fp.payment_date = CURRENT_DATE;
    `, { replacements: { sessionId: session.id, schoolId: req.user.school_id } });

    const [[yesterday]] = await sequelize.query(`
      SELECT COALESCE(SUM(fp.amount), 0) AS total_amount
      FROM fee_payments fp
      JOIN fee_invoices fi ON fi.id = fp.invoice_id
      JOIN enrollments e ON e.id = fi.enrollment_id
      JOIN students s ON s.id = e.student_id
      WHERE e.session_id = :sessionId
        AND s.school_id = :schoolId
        AND fp.payment_date = CURRENT_DATE - INTERVAL '1 day';
    `, { replacements: { sessionId: session.id, schoolId: req.user.school_id } });

    const [modeBreakdown] = await sequelize.query(`
      SELECT fp.payment_mode, COALESCE(SUM(fp.amount), 0) AS amount, COUNT(fp.id)::int AS transaction_count
      FROM fee_payments fp
      JOIN fee_invoices fi ON fi.id = fp.invoice_id
      JOIN enrollments e ON e.id = fi.enrollment_id
      JOIN students s ON s.id = e.student_id
      WHERE e.session_id = :sessionId
        AND s.school_id = :schoolId
        AND fp.payment_date = CURRENT_DATE
      GROUP BY fp.payment_mode
      ORDER BY amount DESC;
    `, { replacements: { sessionId: session.id, schoolId: req.user.school_id } });

    const [[pendingToday]] = await sequelize.query(`
      SELECT
        COUNT(DISTINCT e.student_id)::int AS student_count,
        COUNT(fi.id)::int AS invoice_count,
        COALESCE(SUM(GREATEST(0, fi.amount_due + fi.late_fee_amount - fi.concession_amount - fi.amount_paid)), 0) AS amount
      FROM fee_invoices fi
      JOIN enrollments e ON e.id = fi.enrollment_id AND e.status = 'active'
      JOIN students s ON s.id = e.student_id
      WHERE e.session_id = :sessionId
        AND s.school_id = :schoolId
        AND s.is_deleted = false
        AND s.is_active = true
        AND fi.status IN ('pending', 'partial')
        AND fi.due_date <= CURRENT_DATE;
    `, { replacements: { sessionId: session.id, schoolId: req.user.school_id } });

    const [[monthStats]] = await sequelize.query(`
      SELECT COALESCE(SUM(fp.amount), 0) AS total_amount, COUNT(fp.id)::int AS transaction_count
      FROM fee_payments fp
      JOIN fee_invoices fi ON fi.id = fp.invoice_id
      JOIN enrollments e ON e.id = fi.enrollment_id
      JOIN students s ON s.id = e.student_id
      WHERE e.session_id = :sessionId
        AND s.school_id = :schoolId
        AND s.is_deleted = false
        AND DATE_TRUNC('month', fp.payment_date::date) = DATE_TRUNC('month', CURRENT_DATE);
    `, { replacements: { sessionId: session.id, schoolId: req.user.school_id } });

    const [[target]] = await sequelize.query(`
      SELECT target_amount
      FROM collection_targets
      WHERE school_id = :schoolId
        AND session_id = :sessionId
        AND month = EXTRACT(MONTH FROM CURRENT_DATE)::int
        AND year = EXTRACT(YEAR FROM CURRENT_DATE)::int
      LIMIT 1;
    `, { replacements: { schoolId: req.user.school_id, sessionId: session.id } }).catch(() => [[null]]);

    const [[sessionOverview]] = await sequelize.query(`
      SELECT
        COALESCE(SUM(fi.amount_due + fi.late_fee_amount - fi.concession_amount), 0) AS total_expected,
        COALESCE(SUM(fi.amount_paid), 0) AS total_collected,
        COALESCE(SUM(GREATEST(0, fi.amount_due + fi.late_fee_amount - fi.concession_amount - fi.amount_paid)), 0) AS total_pending
      FROM fee_invoices fi
      JOIN enrollments e ON e.id = fi.enrollment_id
      JOIN students s ON s.id = e.student_id
      WHERE e.session_id = :sessionId
        AND s.school_id = :schoolId
        AND s.is_deleted = false;
    `, { replacements: { sessionId: session.id, schoolId: req.user.school_id } });

    res.ok({
      session,
      today: {
        ...today,
        difference_from_yesterday: toNumber(today.total_amount) - toNumber(yesterday?.total_amount),
        mode_breakdown: modeBreakdown,
      },
      pending_today: pendingToday,
      month: {
        ...monthStats,
        target_amount: toNumber(target?.target_amount),
      },
      session_overview: {
        ...sessionOverview,
        collection_percentage: toNumber(sessionOverview?.total_expected) > 0
          ? Number(((toNumber(sessionOverview.total_collected) / toNumber(sessionOverview.total_expected)) * 100).toFixed(2))
          : 0,
      },
    }, 'Accountant daily statistics loaded.');
  } catch (err) { next(err); }
};

exports.getRecentTransactions = async (req, res, next) => {
  try {
    const session = await resolveSessionId(req.query.session_id, req.user.school_id, true);
    if (!session) return res.fail('No active session found.', [], 404);

    const [transactions] = await sequelize.query(`
      SELECT
        fp.id,
        fp.payment_date,
        fp.amount,
        fp.payment_mode,
        COALESCE(NULLIF(fp.transaction_ref, ''), CONCAT('RCP-', EXTRACT(YEAR FROM fp.payment_date)::int, '-', LPAD(fp.id::text, 5, '0'))) AS receipt_no,
        s.id AS student_id,
        s.admission_no,
        s.first_name || ' ' || s.last_name AS student_name,
        c.name AS class_name,
        sec.name AS section_name
      FROM fee_payments fp
      JOIN fee_invoices fi ON fi.id = fp.invoice_id
      JOIN enrollments e ON e.id = fi.enrollment_id
      JOIN students s ON s.id = e.student_id
      LEFT JOIN classes c ON c.id = e.class_id
      LEFT JOIN sections sec ON sec.id = e.section_id
      WHERE e.session_id = :sessionId
        AND s.school_id = :schoolId
      ORDER BY fp.created_at DESC, fp.id DESC
      LIMIT 10;
    `, { replacements: { sessionId: session.id, schoolId: req.user.school_id } });

    res.ok({ transactions }, 'Recent transactions loaded.');
  } catch (err) { next(err); }
};

exports.getPendingTasks = async (req, res, next) => {
  try {
    const session = await resolveSessionId(req.query.session_id, req.user.school_id, true);
    if (!session) return res.fail('No active session found.', [], 404);

    const [[dueToday]] = await sequelize.query(`
      SELECT
        COUNT(DISTINCT e.student_id)::int AS student_count,
        COALESCE(SUM(GREATEST(0, fi.amount_due + fi.late_fee_amount - fi.concession_amount - fi.amount_paid)), 0) AS amount
      FROM fee_invoices fi
      JOIN enrollments e ON e.id = fi.enrollment_id AND e.status = 'active'
      JOIN students s ON s.id = e.student_id
      WHERE e.session_id = :sessionId
        AND s.school_id = :schoolId
        AND s.is_deleted = false
        AND s.is_active = true
        AND fi.status IN ('pending', 'partial')
        AND fi.due_date = CURRENT_DATE;
    `, { replacements: { sessionId: session.id, schoolId: req.user.school_id } });

    const [[overdue]] = await sequelize.query(`
      SELECT COUNT(DISTINCT e.student_id)::int AS student_count
      FROM fee_invoices fi
      JOIN enrollments e ON e.id = fi.enrollment_id AND e.status = 'active'
      JOIN students s ON s.id = e.student_id
      WHERE e.session_id = :sessionId
        AND s.school_id = :schoolId
        AND s.is_deleted = false
        AND s.is_active = true
        AND fi.status IN ('pending', 'partial')
        AND fi.due_date <= CURRENT_DATE - INTERVAL '30 days';
    `, { replacements: { sessionId: session.id, schoolId: req.user.school_id } });

    const [[pendingCheques]] = await sequelize.query(`
      SELECT COUNT(*)::int AS count
      FROM cheque_payments cp
      JOIN fee_payments fp ON fp.id = cp.payment_id
      JOIN fee_invoices fi ON fi.id = fp.invoice_id
      JOIN enrollments e ON e.id = fi.enrollment_id
      JOIN students s ON s.id = e.student_id
      WHERE cp.status = 'pending'
        AND e.session_id = :sessionId
        AND s.school_id = :schoolId
        AND s.is_deleted = false;
    `, { replacements: { sessionId: session.id, schoolId: req.user.school_id } }).catch(() => [[{ count: 0 }]]);

    const [[carryForwardPending]] = await sequelize.query(`
      SELECT COUNT(*)::int AS count
      FROM fee_invoices fi
      JOIN enrollments e ON e.id = fi.enrollment_id AND e.status = 'active'
      JOIN students s ON s.id = e.student_id
      WHERE e.session_id = :sessionId
        AND s.school_id = :schoolId
        AND s.is_deleted = false
        AND s.is_active = true
        AND fi.status IN ('pending', 'partial')
        AND fi.due_date < CURRENT_DATE - INTERVAL '60 days';
    `, { replacements: { sessionId: session.id, schoolId: req.user.school_id } });

    res.ok({
      tasks: [
        { key: 'due_today', label: 'Students have fees due today', count: dueToday.student_count, amount: Number(dueToday.amount || 0), route: '/accountant/invoices/due-today' },
        { key: 'pending_cheques', label: 'Cheques pending clearance', count: pendingCheques.count, route: '/accountant/cheques' },
        { key: 'overdue_30', label: 'Overdue students (30+ days)', count: overdue.student_count, route: '/accountant/defaulters' },
        { key: 'carry_forward', label: 'Carry forward review pending', count: carryForwardPending.count, route: '/accountant/carry-forward' },
      ],
    }, 'Pending accountant tasks loaded.');
  } catch (err) { next(err); }
};

exports.getWeekTrend = async (req, res, next) => {
  try {
    const session = await resolveSessionId(req.query.session_id, req.user.school_id, true);
    if (!session) return res.fail('No active session found.', [], 404);

    const [rows] = await sequelize.query(`
      WITH scoped_payments AS (
        SELECT fp.payment_date::date AS paid_on, fp.amount
        FROM fee_payments fp
        JOIN fee_invoices fi ON fi.id = fp.invoice_id
        JOIN enrollments e ON e.id = fi.enrollment_id
        JOIN students s ON s.id = e.student_id
        WHERE e.session_id = :sessionId
          AND s.school_id = :schoolId
          AND s.is_deleted = false
          AND fp.payment_date::date BETWEEN CURRENT_DATE - INTERVAL '6 days' AND CURRENT_DATE
      )
      SELECT
        day::date AS collection_date,
        COALESCE(SUM(sp.amount), 0) AS amount
      FROM generate_series(CURRENT_DATE - INTERVAL '6 days', CURRENT_DATE, INTERVAL '1 day') day
      LEFT JOIN scoped_payments sp ON sp.paid_on = day::date
      GROUP BY day
      ORDER BY day ASC;
    `, { replacements: { sessionId: session.id, schoolId: req.user.school_id } });

    res.ok({ trend: rows }, 'Weekly collection trend loaded.');
  } catch (err) { next(err); }
};

exports.searchStudents = async (req, res, next) => {
  try {
    const session = await resolveSessionId(req.query.session_id, req.user.school_id, true);
    if (!session) return res.fail('No active session found.', [], 404);

    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.ok({ students: [] });

    const [students] = await sequelize.query(`
      SELECT
        s.id,
        s.admission_no,
        e.roll_number AS roll_no,
        s.first_name,
        s.last_name,
        e.id AS enrollment_id,
        c.name AS class_name,
        sec.name AS section_name,
        f.primary_contact AS parent_name,
        f.phone AS parent_phone,
        COALESCE(SUM(fi.amount_due + fi.late_fee_amount - fi.concession_amount - fi.amount_paid), 0) AS pending_amount
      FROM students s
      JOIN enrollments e ON e.student_id = s.id AND e.session_id = :sessionId
      LEFT JOIN classes c ON c.id = e.class_id
      LEFT JOIN sections sec ON sec.id = e.section_id
      LEFT JOIN families f ON f.id = s.family_id
      LEFT JOIN fee_invoices fi
        ON fi.enrollment_id = e.id
       AND fi.status IN ('pending', 'partial')
      WHERE s.school_id = :schoolId
        AND s.is_deleted = false
        AND s.is_active = true
        AND e.status = 'active'
        AND (
          s.admission_no ILIKE :query
          OR CONCAT(s.first_name, ' ', s.last_name) ILIKE :query
        )
      GROUP BY s.id, e.id, e.roll_number, c.name, sec.name, f.primary_contact, f.phone
      ORDER BY pending_amount DESC, s.first_name
      LIMIT 10;
    `, {
      replacements: {
        sessionId: session.id,
        schoolId: req.user.school_id,
        query: `%${q}%`,
      },
    });

    res.ok({ students }, 'Students loaded.');
  } catch (err) { next(err); }
};

exports.getStudentPendingInvoices = async (req, res, next) => {
  try {
    const session = await resolveSessionId(req.query.session_id, req.user.school_id, true);
    if (!session) return res.fail('No active session found.', [], 404);

    const payload = await getStudentFinanceSummary(req.params.id, session.id, req.user.school_id);
    if (!payload) return res.fail('Student not found in current session.', [], 404);

    const pending = payload.invoices.filter((invoice) => ['pending', 'partial'].includes(invoice.status));
    const carried = pending.filter((invoice) => invoice.carry_from_invoice_id);
    const current = pending.filter((invoice) => !invoice.carry_from_invoice_id);

    res.ok({
      session_name: session.name,
      student: payload.student,
      summary: payload.summary,
      pending_invoices: current,
      carried_forward_invoices: carried,
    }, 'Pending student invoices loaded.');
  } catch (err) { next(err); }
};

exports.collectFees = async (req, res, next) => {
  try {
    const {
      student_id,
      invoice_ids = [],
      amount,
      payment_mode,
      payment_date,
      reference,
      remarks,
      bank_name,
      cheque_number,
      cheque_date,
      branch_name,
      upi_id,
    } = req.body;

    const paymentAmount = toNumber(amount);
    if (!student_id || !Array.isArray(invoice_ids) || invoice_ids.length === 0 || paymentAmount <= 0) {
      return res.fail('student_id, invoice_ids, and amount are required.', [], 422);
    }
    if (!PAYMENT_MODES.includes(payment_mode)) {
      return res.fail('Unsupported payment mode.', [], 422);
    }

    const session = await resolveSessionId(req.body.session_id, req.user.school_id);
    if (!session) return res.fail('No active session found.', [], 404);

    const [invoices] = await sequelize.query(`
      SELECT
        fi.id,
        fi.enrollment_id,
        fs.name AS fee_name,
        fi.amount_due,
        fi.amount_paid,
        fi.late_fee_amount,
        fi.concession_amount,
        fi.status,
        fi.due_date
      FROM fee_invoices fi
      JOIN fee_structures fs ON fs.id = fi.fee_structure_id
      JOIN enrollments e ON e.id = fi.enrollment_id
      JOIN students s ON s.id = e.student_id
      WHERE fi.id IN (:invoiceIds)
        AND s.id = :studentId
        AND s.school_id = :schoolId
        AND e.session_id = :sessionId
        AND fi.status IN ('pending', 'partial')
      ORDER BY fi.due_date ASC, fi.id ASC;
    `, {
      replacements: {
        invoiceIds: invoice_ids,
        studentId: student_id,
        schoolId: req.user.school_id,
        sessionId: session.id,
      },
    });

    if (invoices.length === 0) {
      return res.fail('No eligible invoices found for this payment.', [], 404);
    }

    let remaining = paymentAmount;
    const applied = [];

    const effectiveRef = reference || (payment_mode === 'cheque' ? cheque_number : null) || null;

    await sequelize.transaction(async (t) => {
      for (const invoice of invoices) {
        if (remaining <= 0) break;
        const balance = toNumber(invoice.amount_due) + toNumber(invoice.late_fee_amount) - toNumber(invoice.concession_amount) - toNumber(invoice.amount_paid);
        if (balance <= 0) continue;

        const allocation = Math.min(remaining, balance);
        const result = await feeManager.applyPayment(invoice.id, {
          amount: allocation,
          paymentDate: payment_date,
          paymentMode: payment_mode,
          transactionRef: effectiveRef,
          receivedBy: req.user.id,
          upiId: upi_id || null,
        }, { transaction: t });

        if (payment_mode === 'cheque') {
          await sequelize.query(`
            INSERT INTO cheque_payments
              (payment_id, cheque_number, bank_name, branch_name, cheque_date, received_date, status, created_at, updated_at)
            VALUES
              (:paymentId, :chequeNumber, :bankName, :branchName, :chequeDate, :receivedDate, 'pending', NOW(), NOW());
          `, {
            replacements: {
              paymentId: result.paymentId,
              chequeNumber: cheque_number || reference || `CHQ-${result.paymentId}`,
              bankName: bank_name || 'Bank not provided',
              branchName: branch_name || null,
              chequeDate: cheque_date || payment_date,
              receivedDate: payment_date,
            },
            transaction: t,
          });
        }

        await writeFinancialAudit(
          req,
          'fee_payments',
          result.paymentId,
          'collection',
          `${allocation} via ${payment_mode}`,
          remarks || `Collected for invoice ${invoice.id}`
        );

        applied.push({
          payment_id: result.paymentId,
          invoice_id: invoice.id,
          fee_name: invoice.fee_name,
          due_date: invoice.due_date,
          amount_applied: allocation,
          new_status: result.newStatus,
          receipt_no: buildReceiptNo(result.paymentId, payment_date),
        });
        remaining = Number((remaining - allocation).toFixed(2));
      }
    });

    res.ok({
      student_id,
      session_name: session.name,
      total_requested: paymentAmount,
      total_applied: Number((paymentAmount - remaining).toFixed(2)),
      unapplied_amount: remaining,
      receipt_no: applied[0]?.receipt_no || null,
      payments: applied,
      meta: {
        payment_mode,
        payment_date,
        reference: effectiveRef,
        bank_name: bank_name || null,
        cheque_number: cheque_number || null,
        cheque_date: payment_mode === 'cheque' ? (cheque_date || payment_date) : null,
        upi_id: upi_id || null,
        remarks: remarks || null,
      },
    }, 'Fee collection completed.', 201);

    invalidateCache(req.user.school_id, '/api/fees*');
    invalidateCache(req.user.school_id, '/api/dashboard*');
    invalidateCache(req.user.school_id, '/api/accountant*');
    invalidateCache(req.user.school_id, '/api/student*');
  } catch (err) { next(err); }
};

exports.getReceipt = async (req, res, next) => {
  try {
    const receipt = await getReceiptPayload(req.params.id, req.user.school_id);
    if (!receipt) return res.fail('Receipt not found.', [], 404);
    const school = await getSchoolProfile(req.user.school_id);

    res.ok({
      school,
      receipt: {
        ...receipt,
        receipt_no: buildReceiptNo(receipt.id, receipt.payment_date),
        balance_after: Math.max(0, toNumber(receipt.amount_due) + toNumber(receipt.late_fee_amount) - toNumber(receipt.concession_amount) - toNumber(receipt.amount_paid)),
      }
    }, 'Receipt loaded.');
  } catch (err) { next(err); }
};

exports.getReceiptPdf = async (req, res, next) => {
  try {
    const receipt = await getReceiptPayload(req.params.id, req.user.school_id);
    if (!receipt) return res.fail('Receipt not found.', [], 404);
    const school = await getSchoolProfile(req.user.school_id);

    streamPdf(res, `${buildReceiptNo(receipt.id, receipt.payment_date)}.pdf`, (doc) => {
      doc.fontSize(18).text(school.name, { align: 'center' });
      doc.fontSize(10).text(school.address || '', { align: 'center' });
      doc.text(school.phone || '', { align: 'center' });
      doc.moveDown();
      doc.fontSize(16).text('FEE RECEIPT', { align: 'center' });
      doc.moveDown();
      doc.fontSize(11);
      doc.text(`Receipt No: ${buildReceiptNo(receipt.id, receipt.payment_date)}`);
      doc.text(`Date: ${receipt.payment_date}`);
      doc.text(`Student: ${receipt.student_name}`);
      doc.text(`Admission No: ${receipt.admission_no}`);
      doc.text(`Class: ${receipt.class_name || '-'}  Section: ${receipt.section_name || '-'}`);
      doc.moveDown();
      doc.text(`Fee: ${receipt.fee_name}`);
      doc.text(`Amount Paid: INR ${toNumber(receipt.amount).toFixed(2)}`);
      doc.text(`Mode: ${String(receipt.payment_mode || '').toUpperCase()}`);
      doc.text(`Received by: ${receipt.received_by_name || 'System'}`);
      doc.moveDown();
      doc.text('Thank you for the payment.', { align: 'center' });
    });
  } catch (err) { next(err); }
};

exports.getStudents = async (req, res, next) => {
  try {
    const session = await resolveSessionId(req.query.session_id, req.user.school_id, true);
    if (!session) return res.fail('No active session found.', [], 404);

    const {
      search = '',
      class_id,
      status = '',
      sort = 'name',
      page = 1,
      limit = 10,
    } = req.query;

    const offset = (Number(page) - 1) * Number(limit);

    const sortSql = {
      name: 'student_name ASC',
      due: 'balance DESC',
      class: 'class_name ASC, student_name ASC',
      payment: 'last_payment_date DESC NULLS LAST',
    }[sort] || 'student_name ASC';

    const replacements = {
      sessionId: session.id,
      schoolId: req.user.school_id,
      classId: class_id || null,
      search: `%${search}%`,
      status,
      limit: Number(limit),
      offset: Number(offset),
    };

    const [students] = await sequelize.query(`
      SELECT
        s.id,
        s.admission_no,
        e.roll_number AS roll_no,
        s.first_name || ' ' || s.last_name AS student_name,
        c.name AS class_name,
        sec.name AS section_name,
        COALESCE(SUM(fi.amount_due + fi.late_fee_amount - fi.concession_amount), 0) AS total_due,
        COALESCE(SUM(fi.amount_paid), 0) AS total_paid,
        COALESCE(SUM(fi.amount_due + fi.late_fee_amount - fi.concession_amount - fi.amount_paid), 0) AS balance,
        MAX(fp.payment_date) AS last_payment_date,
        CASE
          WHEN COALESCE(SUM(fi.amount_due + fi.late_fee_amount - fi.concession_amount - fi.amount_paid), 0) <= 0 THEN 'fully_paid'
          WHEN COUNT(*) FILTER (WHERE fi.status = 'waived') > 0 THEN 'waived'
          WHEN COUNT(*) FILTER (WHERE fi.status = 'partial') > 0 THEN 'partial'
          WHEN COUNT(*) FILTER (WHERE fi.status IN ('pending', 'partial') AND fi.due_date < CURRENT_DATE) > 0 THEN 'overdue'
          ELSE 'pending'
        END AS fee_status
      FROM students s
      JOIN enrollments e ON e.student_id = s.id AND e.session_id = :sessionId
      LEFT JOIN classes c ON c.id = e.class_id
      LEFT JOIN sections sec ON sec.id = e.section_id
      LEFT JOIN fee_invoices fi ON fi.enrollment_id = e.id
      LEFT JOIN fee_payments fp ON fp.invoice_id = fi.id
      WHERE s.school_id = :schoolId
        AND (:classId IS NULL OR e.class_id = CAST(:classId AS INTEGER))
        AND (
          :search = '%%'
          OR s.admission_no ILIKE :search
          OR CONCAT(s.first_name, ' ', s.last_name) ILIKE :search
        )
      GROUP BY s.id, e.roll_number, c.name, sec.name
      HAVING (
        :status = ''
        OR (
          :status = 'fully_paid' AND COALESCE(SUM(fi.amount_due + fi.late_fee_amount - fi.concession_amount - fi.amount_paid), 0) <= 0
        ) OR (
          :status = 'waived' AND COUNT(*) FILTER (WHERE fi.status = 'waived') > 0
        ) OR (
          :status = 'partial' AND COUNT(*) FILTER (WHERE fi.status = 'partial') > 0
        ) OR (
          :status = 'overdue' AND COUNT(*) FILTER (WHERE fi.status IN ('pending', 'partial') AND fi.due_date < CURRENT_DATE) > 0
        ) OR (
          :status = 'pending' AND COUNT(*) FILTER (WHERE fi.status IN ('pending', 'partial')) > 0
        )
      )
      ORDER BY ${sortSql}
      LIMIT :limit OFFSET :offset;
    `, { replacements });

    const [[{ total }]] = await sequelize.query(`
      SELECT COUNT(DISTINCT s.id)::int AS total
      FROM students s
      JOIN enrollments e ON e.student_id = s.id AND e.session_id = :sessionId
      LEFT JOIN fee_invoices fi ON fi.enrollment_id = e.id
      WHERE s.school_id = :schoolId
        AND (:classId IS NULL OR e.class_id = CAST(:classId AS INTEGER))
        AND (
          :search = '%%'
          OR s.admission_no ILIKE :search
          OR CONCAT(s.first_name, ' ', s.last_name) ILIKE :search
        )
      ${status ? `
      AND s.id IN (
        SELECT s2.id
        FROM students s2
        JOIN enrollments e2 ON e2.student_id = s2.id AND e2.session_id = :sessionId
        LEFT JOIN fee_invoices fi2 ON fi2.enrollment_id = e2.id
        GROUP BY s2.id
        HAVING (
          (:status = 'fully_paid' AND COALESCE(SUM(fi2.amount_due + fi2.late_fee_amount - fi2.concession_amount - fi2.amount_paid), 0) <= 0)
          OR (:status = 'waived' AND COUNT(*) FILTER (WHERE fi2.status = 'waived') > 0)
          OR (:status = 'partial' AND COUNT(*) FILTER (WHERE fi2.status = 'partial') > 0)
          OR (:status = 'overdue' AND COUNT(*) FILTER (WHERE fi2.status IN ('pending', 'partial') AND fi2.due_date < CURRENT_DATE) > 0)
          OR (:status = 'pending' AND COUNT(*) FILTER (WHERE fi2.status IN ('pending', 'partial')) > 0)
        )
      )` : ''};
    `, { replacements });

    res.ok({ 
      students, 
      session,
      pagination: {
        total,
        page: Number(page),
        limit: Number(limit),
        pages: Math.ceil(total / Number(limit))
      }
    }, 'Student fee list loaded.');
  } catch (err) { next(err); }
};

exports.getStudentFees = async (req, res, next) => {
  try {
    const session = await resolveSessionId(req.query.session_id, req.user.school_id, true);
    if (!session) return res.fail('No active session found.', [], 404);
    const payload = await getStudentFinanceSummary(req.params.id, session.id, req.user.school_id);
    if (!payload) return res.fail('Student fee record not found.', [], 404);
    res.ok(payload, 'Student fee details loaded.');
  } catch (err) { next(err); }
};

exports.getStudentInvoices = async (req, res, next) => exports.getStudentFees(req, res, next);

exports.getStudentPayments = async (req, res, next) => {
  try {
    const session = await resolveSessionId(req.query.session_id, req.user.school_id, true);
    if (!session) return res.fail('No active session found.', [], 404);
    const payload = await getStudentFinanceSummary(req.params.id, session.id, req.user.school_id);
    if (!payload) return res.fail('Student fee record not found.', [], 404);
    res.ok({ payments: payload.payments, student: payload.student }, 'Student payment history loaded.');
  } catch (err) { next(err); }
};

exports.getStudentStatementPdf = async (req, res, next) => {
  try {
    const session = await resolveSessionId(req.query.session_id, req.user.school_id, true);
    if (!session) return res.fail('No active session found.', [], 404);
    const payload = await getStudentFinanceSummary(req.params.id, session.id, req.user.school_id);
    if (!payload) return res.fail('Student fee record not found.', [], 404);
    const school = await getSchoolProfile(req.user.school_id);

    streamPdf(res, `${payload.student.admission_no}-fee-statement.pdf`, (doc) => {
      // ── Header ─────────────────────────────────────────────────────────────
      doc.fontSize(18).font('Helvetica-Bold').text(school.name, { align: 'center' });
      doc.fontSize(10).font('Helvetica').text(school.address || '', { align: 'center' });
      doc.moveDown();
      doc.fontSize(14).font('Helvetica-Bold').text('FEE STATEMENT', { align: 'center', underline: true });
      doc.moveDown();

      // ── Student Details ───────────────────────────────────────────────────
      doc.fontSize(11).font('Helvetica-Bold').text('Student Information');
      doc.font('Helvetica').fontSize(10);
      doc.text(`Name: ${payload.student.name}`);
      doc.text(`Admission No: ${payload.student.admission_no}`);
      doc.text(`Class: ${payload.student.class_name || '-'} ${payload.student.section_name ? `Section ${payload.student.section_name}` : ''}`);
      doc.text(`Session: ${payload.student.session_name}`);
      doc.moveDown();

      // ── Summary Table ─────────────────────────────────────────────────────
      doc.fontSize(11).font('Helvetica-Bold').text('Financial Summary');
      doc.moveDown(0.5);
      const startX = 50;
      let currentY = doc.y;
      
      const drawSummaryRow = (label, value) => {
        doc.font('Helvetica').text(label, startX, currentY);
        doc.font('Helvetica-Bold').text(`INR ${toNumber(value).toFixed(2)}`, startX + 150, currentY, { align: 'right', width: 100 });
        currentY += 15;
      };

      drawSummaryRow('Total Fee (Net):', payload.summary.total_fee + payload.summary.late_fee - payload.summary.concession);
      drawSummaryRow('Total Paid:', payload.summary.total_paid);
      drawSummaryRow('Balance Due:', payload.summary.balance);
      doc.y = currentY + 10;
      doc.moveDown();

      // ── Invoices Table ─────────────────────────────────────────────────────
      doc.fontSize(11).font('Helvetica-Bold').text('Invoice Details');
      doc.moveDown(0.5);

      const tableTop = doc.y;
      const colX = [50, 200, 280, 360, 440];

      // Header row
      doc.fontSize(9).font('Helvetica-Bold');
      doc.text('Fee Name', colX[0], tableTop);
      doc.text('Due Date', colX[1], tableTop);
      doc.text('Amount', colX[2], tableTop, { align: 'right', width: 70 });
      doc.text('Paid', colX[3], tableTop, { align: 'right', width: 70 });
      doc.text('Balance', colX[4], tableTop, { align: 'right', width: 70 });
      
      doc.moveTo(50, tableTop + 12).lineTo(540, tableTop + 12).stroke();
      
      let rowY = tableTop + 20;
      doc.font('Helvetica').fontSize(9);

      payload.invoices.forEach((invoice) => {
        if (rowY > 750) {
          doc.addPage();
          rowY = 50;
        }

        doc.text(invoice.fee_name, colX[0], rowY, { width: 140 });
        doc.text(String(invoice.due_date), colX[1], rowY);
        doc.text(toNumber(invoice.amount_due).toFixed(2), colX[2], rowY, { align: 'right', width: 70 });
        doc.text(toNumber(invoice.amount_paid).toFixed(2), colX[3], rowY, { align: 'right', width: 70 });
        doc.text(toNumber(invoice.balance).toFixed(2), colX[4], rowY, { align: 'right', width: 70 });
        
        rowY += 20;
      });

      doc.fontSize(8).font('Helvetica-Oblique').text(`Generated on ${new Date().toLocaleString()}`, 50, rowY + 20);
    });
  } catch (err) { next(err); }
};

exports.getFeeStructure = feeController.getStructures;
exports.downloadFeeStructure = feeController.downloadStructurePdf;
exports.createFeeStructure = feeController.createStructure;
exports.deleteFeeStructure = feeController.deleteStructure;
exports.generateFeeInvoices = feeController.generate;

exports.updateFeeStructure = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const { id } = req.params;

    const [[existing]] = await sequelize.query(`
      SELECT fs.id, fs.class_id, c.name AS class_name, c.stream AS class_stream, s.is_locked
      FROM fee_structures fs
      JOIN classes c ON c.id = fs.class_id
      JOIN sessions s ON s.id = fs.session_id
      WHERE fs.id = :id
        AND c.school_id = :schoolId
        AND s.school_id = :schoolId
      LIMIT 1;
    `, { replacements: { id, schoolId } });

    if (!existing) return res.fail('Fee structure not found.', [], 404);
    if (existing.is_locked) return res.fail('Session is locked. Cannot modify fee structure.', [], 400);

    const updates = [];
    const replacements = { id };

    if (req.body.name !== undefined) {
      const cleanName = String(req.body.name || '').trim();
      if (cleanName.length < 3 || cleanName.length > 150) {
        return res.fail('Fee name must be between 3 and 150 characters.', [], 422);
      }
      updates.push('name = :name');
      replacements.name = cleanName;
    }

    if (req.body.amount !== undefined) {
      const amt = parseFloat(req.body.amount);
      if (Number.isNaN(amt) || amt <= 0 || amt > 100000) {
        return res.fail('Amount must be greater than 0 and up to 1,00,000.', [], 422);
      }
      updates.push('amount = :amount');
      replacements.amount = amt.toFixed(2);
    }

    if (req.body.frequency !== undefined) {
      if (!['monthly', 'quarterly', 'annual', 'one_time'].includes(req.body.frequency)) {
        return res.fail('Invalid frequency.', [], 422);
      }
      updates.push('frequency = :frequency');
      replacements.frequency = req.body.frequency;
    }

    if (req.body.due_day !== undefined) {
      const day = parseInt(req.body.due_day, 10);
      if (Number.isNaN(day) || day < 1 || day > 28) {
        return res.fail('Due day must be between 1 and 28.', [], 422);
      }
      updates.push('due_day = :due_day');
      replacements.due_day = day;
    }

    if (req.body.is_optional !== undefined) {
      updates.push('is_optional = :is_optional');
      replacements.is_optional = Boolean(req.body.is_optional);
    }

    if (req.body.remarks !== undefined) {
      const cleanRemarks = req.body.remarks === null ? null : String(req.body.remarks).trim().slice(0, 255) || null;
      updates.push('remarks = :remarks');
      replacements.remarks = cleanRemarks;
    }

    if (req.body.is_active !== undefined) {
      updates.push('is_active = :is_active');
      replacements.is_active = Boolean(req.body.is_active);
    }

    if (updates.length === 0) return res.fail('No fee structure fields provided.', [], 422);

    const [[updated]] = await sequelize.query(`
      UPDATE fee_structures
      SET ${updates.join(', ')}, updated_at = NOW()
      WHERE id = :id
      RETURNING *;
    `, { replacements });

    await writeFinancialAudit(req, 'fee_structures', updated.id, 'updated', JSON.stringify(req.body), 'Fee structure updated');
    invalidateCache(schoolId, '/api/fees*');
    invalidateCache(schoolId, '/api/dashboard*');
    res.ok({ ...updated, class_name: existing.class_name, class_stream: existing.class_stream }, 'Fee structure updated.');
  } catch (err) { next(err); }
};

exports.copyFeeStructureFromSession = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const { from_session_id, to_session_id, class_id } = req.body;

    if (!from_session_id || !to_session_id) {
      return res.fail('Source and target sessions are required.', [], 422);
    }
    if (String(from_session_id) === String(to_session_id)) {
      return res.fail('Source and target sessions must be different.', [], 422);
    }

    const [[fromSess]] = await sequelize.query(
      `SELECT id FROM sessions WHERE id = :id AND school_id = :schoolId LIMIT 1;`,
      { replacements: { id: from_session_id, schoolId } }
    );
    if (!fromSess) return res.fail('Source session not found.', [], 404);

    const [[toSess]] = await sequelize.query(
      `SELECT id, is_locked FROM sessions WHERE id = :id AND school_id = :schoolId LIMIT 1;`,
      { replacements: { id: to_session_id, schoolId } }
    );
    if (!toSess) return res.fail('Target session not found.', [], 404);
    if (toSess.is_locked) return res.fail('Target session is locked. Cannot copy fee structure into it.', [], 400);

    if (class_id) {
      const [[cls]] = await sequelize.query(
        `SELECT id FROM classes WHERE id = :classId AND school_id = :schoolId AND is_deleted = false LIMIT 1;`,
        { replacements: { classId: class_id, schoolId } }
      );
      if (!cls) return res.fail('Target class not found.', [], 404);
    }

    const inserted = await sequelize.transaction(async (t) => {
      const classFilter = class_id ? 'AND src.class_id = :classId' : '';
      const [rows] = await sequelize.query(`
        INSERT INTO fee_structures (session_id, class_id, name, amount, frequency, due_day, is_optional, remarks, is_active, created_at, updated_at)
        SELECT :toSessionId, src.class_id, src.name, src.amount, src.frequency, src.due_day, src.is_optional, src.remarks, true, NOW(), NOW()
        FROM fee_structures src
        JOIN classes c ON c.id = src.class_id
        WHERE src.session_id = :fromSessionId
          AND src.is_active = true
          AND c.school_id = :schoolId
          AND c.is_deleted = false
          ${classFilter}
          AND NOT EXISTS (
            SELECT 1 FROM fee_structures existing
            WHERE existing.session_id = :toSessionId
              AND existing.class_id = src.class_id
              AND LOWER(existing.name) = LOWER(src.name)
              AND existing.is_active = true
          )
        RETURNING id;
      `, {
        replacements: {
          fromSessionId: from_session_id,
          toSessionId: to_session_id,
          schoolId,
          ...(class_id ? { classId: class_id } : {}),
        },
        transaction: t,
      });
      return rows;
    });

    await writeFinancialAudit(
      req,
      'fee_structures',
      to_session_id,
      'copied',
      `${inserted.length} component(s) copied from session ${from_session_id}`,
      'Copied fee structure from previous session'
    );
    invalidateCache(schoolId, '/api/fees*');
    invalidateCache(schoolId, '/api/dashboard*');
    res.ok(
      { copied_count: inserted.length },
      inserted.length > 0
        ? `Copied ${inserted.length} fee component(s) to target session.`
        : 'No new fee components to copy (matching components already exist).'
    );
  } catch (err) { next(err); }
};

exports.getInvoices = feeController.getInvoices;

exports.getOverdueInvoices = (req, res, next) => feeController.queryInvoices(req, res, next, 'overdue');

exports.getDueTodayInvoices = (req, res, next) => feeController.queryInvoices(req, res, next, 'due_today');

exports.getReceipts = feeController.getReceipts;
exports.getReceiptById = exports.getReceipt;
exports.getReceiptPdfById = exports.getReceiptPdf;

exports.duplicateReceipt = async (req, res, next) => {
  try {
    const receipt = await getReceiptPayload(req.params.id, req.user.school_id);
    if (!receipt) return res.fail('Receipt not found.', [], 404);
    await writeFinancialAudit(req, 'fee_payments', receipt.id, 'duplicate_receipt', buildReceiptNo(receipt.id, receipt.payment_date), 'Duplicate receipt generated');
    res.ok({
      ...receipt,
      receipt_no: buildReceiptNo(receipt.id, receipt.payment_date),
      duplicate_generated_at: new Date(),
      duplicate_generated_by: req.user.name,
    }, 'Duplicate receipt generated.');
  } catch (err) { next(err); }
};

exports.emailReceipt = async (req, res, next) => {
  try {
    await writeFinancialAudit(req, 'fee_payments', req.params.id, 'email_receipt', 'sent', 'Receipt email triggered');
    res.ok({ id: req.params.id, channel: 'email' }, 'Receipt email queued.');
  } catch (err) { next(err); }
};

exports.whatsappReceipt = async (req, res, next) => {
  try {
    await writeFinancialAudit(req, 'fee_payments', req.params.id, 'whatsapp_receipt', 'sent', 'Receipt WhatsApp triggered');
    res.ok({ id: req.params.id, channel: 'whatsapp' }, 'Receipt WhatsApp queued.');
  } catch (err) { next(err); }
};

exports.getDefaulters = feeController.getDefaulters;
exports.downloadDefaultersPdf = feeController.downloadDefaultersPdf;

exports.sendDefaulterReminder = async (req, res, next) => {
  try {
    const { student_ids = [], type = 'sms', message = '' } = req.body;
    const uniqueIds = [...new Set(student_ids.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))];
    if (uniqueIds.length === 0) {
      return res.fail('student_ids is required.', [], 422);
    }

    const validStudentIds = [];
    for (const studentId of uniqueIds) {
      const student = await ensureStudentBelongsToSchool(studentId, req.user.school_id);
      if (student) validStudentIds.push(studentId);
    }

    if (validStudentIds.length === 0) {
      return res.fail('No eligible students found in your school.', [], 404);
    }

    const noticeMessage = String(message || '').trim() || 'Fee reminder: your fee payment is pending. Please clear the outstanding dues as soon as possible.';

    const rows = validStudentIds.map((studentId) => ({
      school_id: req.user.school_id,
      student_id: studentId,
      invoice_id: null,
      reminder_type: type,
      contact_channel: type,
      message: noticeMessage,
      sent_by: req.user.id,
      sent_at: new Date(),
      status: 'sent',
      created_at: new Date(),
      updated_at: new Date(),
    }));

    await sequelize.getQueryInterface().bulkInsert('fee_reminders', rows).catch(() => {});

    const notices = [];
    for (const studentId of validStudentIds) {
      notices.push(await createFeeNotice(req, {
        title: 'Fee Payment Reminder',
        content: noticeMessage,
        targetScope: 'specific_student',
        targetStudentId: studentId,
      }));
    }

    invalidateCache(req.user.school_id, '/api/accountant*');
    res.ok(
      { sent: validStudentIds.length, notices_created: notices.length, type },
      `Reminders sent to ${validStudentIds.length} student(s).`
    );
  } catch (err) { next(err); }
};

exports.sendBulkDefaulterReminder = exports.sendDefaulterReminder;

exports.getReminderHistory = async (req, res, next) => {
  try {
    const { channel = '', search = '', limit = 50 } = req.query;
    const maxRows = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
    const trimmedSearch = String(search || '').trim();

    const [reminders] = await sequelize.query(`
      SELECT
        fr.id,
        fr.student_id,
        fr.reminder_type,
        fr.contact_channel,
        fr.message,
        fr.sent_at,
        fr.status,
        s.admission_no,
        s.first_name || ' ' || s.last_name AS student_name,
        u.name AS sent_by_name
      FROM fee_reminders fr
      JOIN students s ON s.id = fr.student_id
      LEFT JOIN users u ON u.id = fr.sent_by
      WHERE fr.school_id = :schoolId
        AND s.is_deleted = false
        AND (:channel = '' OR fr.contact_channel = :channel)
        AND (
          :search = '%%'
          OR s.admission_no ILIKE :search
          OR CONCAT(s.first_name, ' ', s.last_name) ILIKE :search
          OR COALESCE(fr.message, '') ILIKE :search
        )
      ORDER BY fr.sent_at DESC, fr.id DESC
      LIMIT :limit;
    `, {
      replacements: {
        schoolId: req.user.school_id,
        channel: String(channel || '').trim().toLowerCase(),
        search: `%${trimmedSearch}%`,
        limit: maxRows,
      },
    }).catch(() => [[]]);

    res.ok({ reminders }, 'Reminder history loaded.');
  } catch (err) { next(err); }
};

exports.getNotices = async (req, res, next) => {
  try {
    const [rows] = await sequelize.query(`
      SELECT
        n.*,
        u.name AS teacher_name,
        n.created_by_role AS teacher_role,
        c.name AS class_name,
        s.first_name || ' ' || s.last_name AS target_student_name,
        COUNT(snr.id)::int AS student_read_count
      FROM teacher_notices n
      JOIN users u ON u.id = n.created_by_user_id
      LEFT JOIN classes c ON c.id = n.class_id
      LEFT JOIN students s ON s.id = n.target_student_id
      LEFT JOIN student_notice_reads snr ON snr.notice_id = n.id
      WHERE n.created_by_user_id = :userId
        AND n.category = 'fee'
      GROUP BY n.id, u.id, c.id, s.id
      ORDER BY n.publish_date DESC;
    `, { replacements: { userId: req.user.id } });
    res.ok({ notices: rows }, `${rows.length} notice(s) found.`);
  } catch (err) { next(err); }
};

exports.createNotice = async (req, res, next) => {
  try {
    const {
      title,
      content,
      audience,
      class_id = null,
      student_id = null,
      expiry_date = null,
    } = req.body || {};

    if (!title || !content || !audience) return res.fail('title, content and audience are required.', [], 422);

    let targetScope = 'all_students';
    let classId = null;
    let targetStudentId = null;

    if (audience === 'all_classes') {
      targetScope = 'all_students';
    } else if (audience === 'class') {
      if (!class_id) return res.fail('class_id is required for class wise notice.', [], 422);
      const klass = await ensureClassBelongsToSchool(Number(class_id), req.user.school_id);
      if (!klass) return res.fail('Class not found.', [], 404);
      targetScope = 'specific_section';
      classId = Number(class_id);
    } else if (audience === 'student') {
      if (!student_id) return res.fail('student_id is required for student notice.', [], 422);
      const student = await ensureStudentBelongsToSchool(Number(student_id), req.user.school_id);
      if (!student) return res.fail('Student not found.', [], 404);
      targetScope = 'specific_student';
      targetStudentId = Number(student_id);
    } else {
      return res.fail('audience must be all_classes, class, or student.', [], 422);
    }

    let finalExpiryDate = expiry_date || null;
    if (finalExpiryDate && /^\d{4}-\d{2}-\d{2}$/.test(finalExpiryDate)) {
      finalExpiryDate = `${finalExpiryDate}T23:59:59`;
    }

    const notice = await createFeeNotice(req, {
      title,
      content,
      targetScope,
      classId,
      targetStudentId,
      expiryDate: finalExpiryDate,
    });

    res.ok({ notice }, 'Fee notice created.', 201);
  } catch (err) { next(err); }
};

exports.getConcessions = async (req, res, next) => {
  try {
    const session = await resolveSessionId(req.query.session_id, req.user.school_id, true);
    if (!session) return res.fail('No active session found.', [], 404);

    const classId = req.query.class_id ? parseInt(req.query.class_id, 10) : null;
    const search = `%${String(req.query.search || '').trim()}%`;

    const [rows] = await sequelize.query(`
      SELECT
        fi.id AS invoice_id,
        s.first_name || ' ' || s.last_name AS student_name,
        s.admission_no,
        c.name AS class_name,
        fs.name AS fee_name,
        fi.amount_due AS original_amount,
        fi.concession_amount,
        fi.concession_reason,
        fi.concession_type,
        fi.concession_reference,
        fi.updated_at
      FROM fee_invoices fi
      JOIN enrollments e ON e.id = fi.enrollment_id
      JOIN students s ON s.id = e.student_id
      LEFT JOIN classes c ON c.id = e.class_id
      JOIN fee_structures fs ON fs.id = fi.fee_structure_id
      WHERE e.session_id = :sessionId
        AND s.school_id = :schoolId
        AND s.is_deleted = false
        AND fi.concession_amount > 0
        AND (:classId IS NULL OR e.class_id = :classId)
        AND (
          :search = '%%'
          OR s.admission_no ILIKE :search
          OR CONCAT(s.first_name, ' ', s.last_name) ILIKE :search
          OR fs.name ILIKE :search
        )
      ORDER BY fi.updated_at DESC;
    `, { replacements: { sessionId: session.id, schoolId: req.user.school_id, classId, search } });

    const totalOriginal = rows.reduce((sum, r) => sum + toNumber(r.original_amount), 0);
    const totalConcession = rows.reduce((sum, r) => sum + toNumber(r.concession_amount), 0);

    res.ok({
      summary: {
        total_concessions: rows.length,
        total_original_amount: Number(totalOriginal.toFixed(2)),
        total_concession_amount: Number(totalConcession.toFixed(2)),
      },
      concessions: rows,
      reasons: CONCESSION_REASONS,
    }, 'Concessions loaded.');
  } catch (err) { next(err); }
};

exports.applyConcession = async (req, res, next) => {
  try {
    const {
      invoice_id,
      concession_type,
      concession_value,
      reason,
      approval_reference,
      remarks,
    } = req.body;

    const [[invoice]] = await sequelize.query(`
      SELECT fi.id, fi.amount_due, fi.concession_amount, fi.status, s.school_id
      FROM fee_invoices fi
      JOIN enrollments e ON e.id = fi.enrollment_id
      JOIN students s ON s.id = e.student_id
      WHERE fi.id = :invoiceId
      LIMIT 1;
    `, { replacements: { invoiceId: invoice_id } });

    if (!invoice) return res.fail('Invoice not found.', [], 404);
    if (invoice.school_id !== req.user.school_id) return res.fail('Unauthorized access to invoice.', [], 403);
    if (['paid', 'waived'].includes(invoice.status)) {
      return res.fail(`Cannot apply concession to an invoice that is already ${invoice.status}.`, [], 422);
    }

    const originalAmount = toNumber(invoice.amount_due);
    let concessionAmount = 0;

    if (concession_type === 'percentage') concessionAmount = Number(((originalAmount * toNumber(concession_value)) / 100).toFixed(2));
    else if (concession_type === 'fixed') concessionAmount = toNumber(concession_value);
    else concessionAmount = originalAmount;

    concessionAmount = Math.min(concessionAmount, originalAmount);

    const [[updated]] = await sequelize.query(`
      UPDATE fee_invoices
      SET
        concession_amount = :concessionAmount,
        concession_reason = :reason,
        concession_type = :concessionType,
        concession_reference = :approvalReference,
        updated_at = NOW()
      WHERE id = :invoiceId
      RETURNING *;
    `, {
      replacements: {
        invoiceId: invoice_id,
        concessionAmount,
        reason: remarks ? `${reason}${reason ? ' | ' : ''}${remarks}` : reason,
        concessionType: concession_type,
        approvalReference: approval_reference || null,
      },
    });

    await writeFinancialAudit(req, 'fee_invoices', updated.id, 'concession', concessionAmount, reason, invoice.concession_amount);
    res.ok({
      invoice: updated,
      preview: {
        original_amount: originalAmount,
        concession_amount: concessionAmount,
        final_amount: Number((originalAmount - concessionAmount).toFixed(2)),
      },
    }, 'Concession applied successfully.');

    invalidateCache(req.user.school_id, '/api/fees*');
    invalidateCache(req.user.school_id, '/api/dashboard*');
    invalidateCache(req.user.school_id, '/api/accountant*');
    invalidateCache(req.user.school_id, '/api/student*');
  } catch (err) { next(err); }
};

exports.getConcessionReport = exports.getConcessions;

exports.getDailyReport = async (req, res, next) => {
  try {
    const date = req.query.date || getLocalDateString();
    const session = await resolveSessionId(req.query.session_id, req.user.school_id, true);
    if (!session) return res.fail('No active session found.', [], 404);

    const [transactions] = await sequelize.query(`
      SELECT
        fp.id,
        fp.payment_date,
        fp.amount,
        fp.payment_mode,
        fs.name AS fee_name,
        s.first_name || ' ' || s.last_name AS student_name,
        s.admission_no,
        c.name AS class_name
      FROM fee_payments fp
      JOIN fee_invoices fi ON fi.id = fp.invoice_id
      JOIN fee_structures fs ON fs.id = fi.fee_structure_id
      JOIN enrollments e ON e.id = fi.enrollment_id
      JOIN students s ON s.id = e.student_id
      LEFT JOIN classes c ON c.id = e.class_id
      WHERE s.school_id = :schoolId
        AND e.session_id = :sessionId
        AND fp.payment_date = :date
      ORDER BY fp.id DESC;
    `, { replacements: { schoolId: req.user.school_id, sessionId: session.id, date } });

    const aggregate = transactions.reduce((acc, row) => {
      acc.total_collection += toNumber(row.amount);
      acc.total_transactions += 1;
      acc.by_mode[row.payment_mode] = acc.by_mode[row.payment_mode] || { amount: 0, count: 0 };
      acc.by_mode[row.payment_mode].amount += toNumber(row.amount);
      acc.by_mode[row.payment_mode].count += 1;
      return acc;
    }, { total_collection: 0, total_transactions: 0, by_mode: {} });

    const mode_breakdown = Object.entries(aggregate.by_mode).map(([payment_mode, value]) => ({
      payment_mode,
      amount: value.amount,
      count: value.count,
    }));

    res.ok({
      date,
      session,
      summary: {
        total_collection: Number(aggregate.total_collection.toFixed(2)),
        total_transactions: aggregate.total_transactions,
      },
      mode_breakdown,
      transactions,
    }, 'Daily report loaded.');
  } catch (err) { next(err); }
};

exports.getMonthlyReport = async (req, res, next) => {
  try {
    const month = parseInt(req.query.month || new Date().getMonth() + 1, 10);
    const year = parseInt(req.query.year || new Date().getFullYear(), 10);

    if (!month || month < 1 || month > 12 || !year || year < 2000 || year > 2100) {
      return res.fail('Valid month (1-12) and year are required.', [], 422);
    }

    const session = await resolveSessionId(req.query.session_id, req.user.school_id, true);
    if (!session) return res.fail('No active session found.', [], 404);

    const [days] = await sequelize.query(`
      SELECT
        fp.payment_date AS date,
        COALESCE(SUM(fp.amount), 0) AS collection,
        COUNT(fp.id)::int AS transactions
      FROM fee_payments fp
      JOIN fee_invoices fi ON fi.id = fp.invoice_id
      JOIN enrollments e ON e.id = fi.enrollment_id
      JOIN students s ON s.id = e.student_id
      WHERE s.school_id = :schoolId
        AND e.session_id = :sessionId
        AND EXTRACT(MONTH FROM fp.payment_date::date) = :month
        AND EXTRACT(YEAR FROM fp.payment_date::date) = :year
      GROUP BY fp.payment_date
      ORDER BY fp.payment_date;
    `, { replacements: { schoolId: req.user.school_id, sessionId: session.id, month, year } });

    const totalCollection = days.reduce((sum, d) => sum + toNumber(d.collection), 0);
    const totalTransactions = days.reduce((sum, d) => sum + Number(d.transactions || 0), 0);

    res.ok({
      month,
      year,
      session,
      summary: {
        total_collection: Number(totalCollection.toFixed(2)),
        total_transactions: totalTransactions,
        collection_days: days.length,
      },
      days,
    }, 'Monthly report loaded.');
  } catch (err) { next(err); }
};

exports.getClasswiseReport = feeController.getReport;
exports.getSessionReport = feeController.getDashboard;
exports.getDefaulterReport = feeController.getDefaulters;
exports.getConcessionsReport = exports.getConcessionReport;

exports.buildCustomReport = async (req, res, next) => {
  try {
    const { filters = {}, include = {} } = req.body || {};
    const session = await resolveSessionId(filters.session_id, req.user.school_id, true);
    if (!session) return res.fail('No active session found.', [], 404);

    const classId = filters.class_id ? parseInt(filters.class_id, 10) : null;
    const status = filters.status && ['pending', 'partial', 'paid'].includes(filters.status) ? filters.status : null;
    const dueOnly = Boolean(filters.due_only);
    const dateFrom = filters.date_from ? String(filters.date_from).trim() : null;
    const dateTo = filters.date_to ? String(filters.date_to).trim() : null;
    const search = `%${String(filters.search || '').trim()}%`;

    const [rows] = await sequelize.query(`
      SELECT
        s.id,
        s.admission_no,
        s.first_name || ' ' || s.last_name AS student_name,
        c.name AS class_name,
        sec.name AS section_name,
        COALESCE(SUM(fi.amount_due + fi.late_fee_amount - fi.concession_amount), 0) AS total_due,
        COALESCE(SUM(fi.amount_paid), 0) AS total_paid,
        COALESCE(SUM(GREATEST(0, fi.amount_due + fi.late_fee_amount - fi.concession_amount - fi.amount_paid)), 0) AS balance
      FROM students s
      JOIN enrollments e ON e.student_id = s.id AND e.session_id = :sessionId AND e.status = 'active'
      LEFT JOIN classes c ON c.id = e.class_id
      LEFT JOIN sections sec ON sec.id = e.section_id
      LEFT JOIN fee_invoices fi ON fi.enrollment_id = e.id
        AND (:status IS NULL OR fi.status::text = :status)
        AND (:dateFrom IS NULL OR fi.due_date >= CAST(:dateFrom AS DATE))
        AND (:dateTo IS NULL OR fi.due_date <= CAST(:dateTo AS DATE))
      WHERE s.school_id = :schoolId
        AND s.is_deleted = false
        AND s.is_active = true
        AND (:classId IS NULL OR e.class_id = :classId)
        AND (
          :search = '%%'
          OR s.admission_no ILIKE :search
          OR CONCAT(s.first_name, ' ', s.last_name) ILIKE :search
        )
      GROUP BY s.id, s.admission_no, s.first_name, s.last_name, c.name, sec.name
      ${dueOnly ? 'HAVING COALESCE(SUM(GREATEST(0, fi.amount_due + fi.late_fee_amount - fi.concession_amount - fi.amount_paid)), 0) > 0' : ''}
      ORDER BY student_name;
    `, {
      replacements: {
        sessionId: session.id,
        schoolId: req.user.school_id,
        classId,
        status,
        dateFrom,
        dateTo,
        search,
      },
    });

    const totalDue = rows.reduce((sum, r) => sum + toNumber(r.total_due), 0);
    const totalPaid = rows.reduce((sum, r) => sum + toNumber(r.total_paid), 0);
    const totalBalance = rows.reduce((sum, r) => sum + toNumber(r.balance), 0);

    res.ok({
      include,
      filters,
      summary: {
        total_students: rows.length,
        total_due_amount: Number(totalDue.toFixed(2)),
        total_collected: Number(totalPaid.toFixed(2)),
        total_pending_balance: Number(totalBalance.toFixed(2)),
      },
      rows,
    }, 'Custom report built.');
  } catch (err) { next(err); }
};

async function recordCarryForwardLogs({ studentId, fromSessionId, toSessionId, carriedBy, carryResult, notePrefix, transaction }) {
  for (const row of carryResult.details || []) {
    await sequelize.query(`
      INSERT INTO fee_carry_forwards
        (old_session_id, new_session_id, student_id, old_invoice_id, amount, carried_by, carried_at, notes, created_at, updated_at)
      VALUES
        (:oldSessionId, :newSessionId, :studentId, :oldInvoiceId, :amount, :carriedBy, NOW(), :notes, NOW(), NOW());
    `, {
      replacements: {
        oldSessionId: fromSessionId,
        newSessionId: toSessionId,
        studentId,
        oldInvoiceId: row.originalInvoiceId,
        amount: row.balanceCarried,
        carriedBy,
        notes: `${notePrefix} ${carryResult.toSession}`,
      },
      transaction,
    });
  }
}

exports.getCarryForwardEligible = async (req, res, next) => {
  try {
    const session = await resolveSessionId(req.query.session_id, req.user.school_id, true);
    if (!session) return res.fail('No active session found.', [], 404);
    const toSessionId = req.query.to_session_id ? Number(req.query.to_session_id) : null;

    const [students] = await sequelize.query(`
      SELECT
        s.id AS student_id,
        s.admission_no,
        s.first_name || ' ' || s.last_name AS student_name,
        c.name AS class_name,
        sec.name AS section_name,
        COUNT(fi.id)::int AS invoices_count,
        COALESCE(SUM(fi.amount_due + fi.late_fee_amount - fi.concession_amount - fi.amount_paid), 0) AS total_pending,
        BOOL_OR(e2.id IS NOT NULL) AS has_target_enrollment,
        MAX(c2.name) AS target_class_name
      FROM fee_invoices fi
      JOIN enrollments e ON e.id = fi.enrollment_id
      JOIN students s ON s.id = e.student_id
      LEFT JOIN classes c ON c.id = e.class_id
      LEFT JOIN sections sec ON sec.id = e.section_id
      LEFT JOIN enrollments e2
        ON :toSessionId IS NOT NULL
       AND e2.student_id = s.id
       AND e2.session_id = :toSessionId
       AND e2.status = 'active'
      LEFT JOIN classes c2 ON c2.id = e2.class_id
      WHERE e.session_id = :sessionId
        AND s.school_id = :schoolId
        AND s.is_deleted = false
        AND fi.status IN ('pending', 'partial')
      GROUP BY s.id, c.name, sec.name
      HAVING COALESCE(SUM(fi.amount_due + fi.late_fee_amount - fi.concession_amount - fi.amount_paid), 0) > 0
      ORDER BY BOOL_OR(e2.id IS NOT NULL) DESC, total_pending DESC;
    `, {
      replacements: {
        sessionId: session.id,
        schoolId: req.user.school_id,
        toSessionId,
      },
    });
    res.ok({ students }, 'Carry-forward eligible students loaded.');
  } catch (err) { next(err); }
};

exports.carryForwardSingle = async (req, res, next) => {
  try {
    const { student_id, from_session_id, to_session_id } = req.body;
    const schoolId = req.user.school_id;

    const result = await sequelize.transaction(async (t) => {
      const carryResult = await feeManager.carryForwardFees(student_id, from_session_id, to_session_id, {
        transaction: t,
        schoolId,
      });

      await recordCarryForwardLogs({
        studentId: student_id,
        fromSessionId: from_session_id,
        toSessionId: to_session_id,
        carriedBy: req.user.id,
        carryResult,
        notePrefix: 'Auto carry forward to',
        transaction: t,
      });

      return carryResult;
    });

    invalidateCache(schoolId, '/api/fees*');
    invalidateCache(schoolId, '/api/accountant*');
    invalidateCache(schoolId, '/api/dashboard*');
    invalidateCache(schoolId, '/api/student*');

    res.ok(result, `${result.invoicesCarried} invoice(s) carried forward.`);
  } catch (err) {
    if (err.status) return res.fail(err.message, [], err.status);
    next(err);
  }
};

exports.carryForwardBulk = async (req, res, next) => {
  try {
    const { student_ids = [], from_session_id, to_session_id } = req.body;
    const schoolId = req.user.school_id;
    const uniqueStudentIds = [...new Set(student_ids.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))];
    const results = [];

    for (const studentId of uniqueStudentIds) {
      try {
        const studentResult = await sequelize.transaction(async (t) => {
          const carryResult = await feeManager.carryForwardFees(studentId, from_session_id, to_session_id, {
            transaction: t,
            schoolId,
          });

          await recordCarryForwardLogs({
            studentId,
            fromSessionId: from_session_id,
            toSessionId: to_session_id,
            carriedBy: req.user.id,
            carryResult,
            notePrefix: 'Bulk carry forward to',
            transaction: t,
          });

          return carryResult;
        });
        results.push({ student_id: studentId, status: 'success', data: studentResult });
      } catch (err) {
        results.push({ student_id: studentId, status: 'error', message: err.message });
      }
    }

    const successCount = results.filter((r) => r.status === 'success' && (r.data?.invoicesCarried || 0) > 0).length;
    const errorCount = results.filter((r) => r.status === 'error').length;

    invalidateCache(schoolId, '/api/fees*');
    invalidateCache(schoolId, '/api/accountant*');
    invalidateCache(schoolId, '/api/dashboard*');
    invalidateCache(schoolId, '/api/student*');

    res.ok(
      { results, processed: results.length, success_count: successCount, error_count: errorCount },
      `Carry forward processed: ${successCount} succeeded${errorCount > 0 ? `, ${errorCount} skipped` : ''}.`
    );
  } catch (err) { next(err); }
};

exports.getRefunds = async (req, res, next) => {
  try {
    const [refunds] = await sequelize.query(`
      SELECT
        fr.id,
        fr.amount,
        fr.reason,
        fr.refund_method,
        fr.reference_number,
        fr.status,
        fr.processed_at,
        s.first_name || ' ' || s.last_name AS student_name,
        s.admission_no,
        u.name AS processed_by_name
      FROM fee_refunds fr
      JOIN students s ON s.id = fr.student_id
      LEFT JOIN users u ON u.id = fr.processed_by
      WHERE s.school_id = :schoolId
      ORDER BY fr.created_at DESC;
    `, { replacements: { schoolId: req.user.school_id } }).catch(() => [[]]);
    res.ok({ refunds }, 'Refund list loaded.');
  } catch (err) { next(err); }
};

exports.processRefund = async (req, res, next) => {
  try {
    const {
      student_id,
      payment_id,
      invoice_id,
      amount,
      reason,
      refund_method,
      reference_number,
    } = req.body;

    const [[refund]] = await sequelize.query(`
      INSERT INTO fee_refunds
        (student_id, payment_id, invoice_id, amount, reason, refund_method, reference_number, status, processed_by, processed_at, created_at)
      VALUES
        (:studentId, :paymentId, :invoiceId, :amount, :reason, :refundMethod, :referenceNumber, 'processed', :processedBy, NOW(), NOW())
      RETURNING *;
    `, {
      replacements: {
        studentId: student_id,
        paymentId: payment_id,
        invoiceId: invoice_id || null,
        amount,
        reason,
        refundMethod: refund_method,
        referenceNumber: reference_number || null,
        processedBy: req.user.id,
      },
    });

    await writeFinancialAudit(req, 'fee_refunds', refund.id, 'refund', amount, reason);
    res.ok(refund, 'Refund processed successfully.', 201);

    invalidateCache(req.user.school_id, '/api/fees*');
    invalidateCache(req.user.school_id, '/api/dashboard*');
    invalidateCache(req.user.school_id, '/api/accountant*');
    invalidateCache(req.user.school_id, '/api/student*');
  } catch (err) { next(err); }
};

exports.getRefundReport = exports.getRefunds;

exports.getCheques = async (req, res, next) => {
  try {
    const statusFilter = ['pending', 'cleared', 'bounced'].includes(String(req.query.status || '').toLowerCase())
      ? String(req.query.status).toLowerCase()
      : null;
    const search = `%${String(req.query.search || '').trim()}%`;

    const [cheques] = await sequelize.query(`
      SELECT
        cp.*,
        fp.amount,
        fp.payment_date,
        fp.invoice_id,
        CONCAT('RCP-', EXTRACT(YEAR FROM fp.payment_date)::int, '-', LPAD(fp.id::text, 5, '0')) AS receipt_no,
        fs.name AS fee_name,
        fi.due_date,
        s.id AS student_id,
        s.first_name || ' ' || s.last_name AS student_name,
        s.admission_no,
        c.name AS class_name,
        sec.name AS section_name,
        cu.name AS cleared_by_name
      FROM cheque_payments cp
      JOIN fee_payments fp ON fp.id = cp.payment_id
      JOIN fee_invoices fi ON fi.id = fp.invoice_id
      JOIN fee_structures fs ON fs.id = fi.fee_structure_id
      JOIN enrollments e ON e.id = fi.enrollment_id
      JOIN students s ON s.id = e.student_id
      LEFT JOIN classes c ON c.id = e.class_id
      LEFT JOIN sections sec ON sec.id = e.section_id
      LEFT JOIN users cu ON cu.id = cp.cleared_by
      WHERE s.school_id = :schoolId
        AND s.is_deleted = false
        AND (:statusFilter IS NULL OR cp.status = :statusFilter)
        AND (
          :search = '%%'
          OR cp.cheque_number ILIKE :search
          OR cp.bank_name ILIKE :search
          OR s.admission_no ILIKE :search
          OR CONCAT(s.first_name, ' ', s.last_name) ILIKE :search
        )
      ORDER BY
        CASE WHEN cp.status = 'pending' THEN 0 ELSE 1 END,
        cp.created_at DESC;
    `, {
      replacements: {
        schoolId: req.user.school_id,
        statusFilter,
        search,
      },
    }).catch(() => [[]]);
    res.ok({ cheques }, 'Cheque register loaded.');
  } catch (err) { next(err); }
};

exports.getPendingCheques = async (req, res, next) => {
  req.query.status = 'pending';
  return exports.getCheques(req, res, next);
};

async function findScopedChequeForUpdate(chequeId, schoolId, transaction) {
  const [[row]] = await sequelize.query(`
    SELECT
      cp.id AS cheque_id,
      cp.status AS cheque_status,
      cp.payment_id,
      fp.amount AS payment_amount,
      fi.id AS invoice_id,
      fi.amount_due AS invoice_amount_due,
      fi.amount_paid AS invoice_amount_paid,
      fi.late_fee_amount AS invoice_late_fee,
      fi.concession_amount AS invoice_concession,
      fi.status AS invoice_status,
      fi.carry_from_invoice_id
    FROM cheque_payments cp
    JOIN fee_payments fp ON fp.id = cp.payment_id
    JOIN fee_invoices fi ON fi.id = fp.invoice_id
    JOIN enrollments e ON e.id = fi.enrollment_id
    JOIN students s ON s.id = e.student_id
    WHERE cp.id = :chequeId
      AND s.school_id = :schoolId
    LIMIT 1
    FOR UPDATE OF cp;
  `, {
    replacements: { chequeId, schoolId },
    transaction,
  });
  return row || null;
}

exports.clearCheque = async (req, res, next) => {
  try {
    const clearanceDate = req.body.clearance_date || new Date().toISOString().slice(0, 10);
    const schoolId = req.user.school_id;

    const cheque = await sequelize.transaction(async (t) => {
      const existing = await findScopedChequeForUpdate(req.params.id, schoolId, t);
      if (!existing) {
        throw Object.assign(new Error('Cheque not found.'), { status: 404 });
      }
      if (existing.cheque_status !== 'pending') {
        throw Object.assign(
          new Error(`Only pending cheques can be cleared (current status: ${existing.cheque_status}).`),
          { status: 422 }
        );
      }

      const [[updated]] = await sequelize.query(`
        UPDATE cheque_payments
        SET status = 'cleared',
            clearance_date = :clearanceDate,
            cleared_by = :clearedBy,
            updated_at = NOW()
        WHERE id = :id
        RETURNING *;
      `, {
        replacements: {
          id: existing.cheque_id,
          clearanceDate,
          clearedBy: req.user.id,
        },
        transaction: t,
      });

      return updated;
    });

    await writeFinancialAudit(req, 'cheque_payments', cheque.id, 'status', 'cleared', 'Cheque cleared');
    invalidateCache(schoolId, '/api/fees*');
    invalidateCache(schoolId, '/api/dashboard*');
    invalidateCache(schoolId, '/api/accountant*');
    invalidateCache(schoolId, '/api/student*');

    res.ok(cheque, 'Cheque marked as cleared.');
  } catch (err) {
    if (err.status) return res.fail(err.message, [], err.status);
    next(err);
  }
};

exports.bounceCheque = async (req, res, next) => {
  try {
    const bounceReason = String(req.body.bounce_reason || '').trim() || 'Cheque bounced';
    const bounceDate = req.body.bounce_date || new Date().toISOString().slice(0, 10);
    const bounceCharge = Math.max(0, toNumber(req.body.bounce_charge));
    const schoolId = req.user.school_id;

    const result = await sequelize.transaction(async (t) => {
      const existing = await findScopedChequeForUpdate(req.params.id, schoolId, t);
      if (!existing) {
        throw Object.assign(new Error('Cheque not found.'), { status: 404 });
      }
      if (existing.cheque_status !== 'pending') {
        throw Object.assign(
          new Error(`Only pending cheques can be marked as bounced (current status: ${existing.cheque_status}).`),
          { status: 422 }
        );
      }

      const [[updatedCheque]] = await sequelize.query(`
        UPDATE cheque_payments
        SET status = 'bounced',
            bounce_reason = :reason,
            bounce_date = :bounceDate,
            bounce_charge = :bounceCharge,
            updated_at = NOW()
        WHERE id = :id
        RETURNING *;
      `, {
        replacements: {
          id: existing.cheque_id,
          reason: bounceReason,
          bounceDate,
          bounceCharge: bounceCharge.toFixed(2),
        },
        transaction: t,
      });

      // Reverse the cheque payment on the linked invoice and add optional bounce charge
      const revertedPaid = Math.max(
        0,
        Number((toNumber(existing.invoice_amount_paid) - toNumber(existing.payment_amount)).toFixed(2))
      );
      const updatedLateFee = Number((toNumber(existing.invoice_late_fee) + bounceCharge).toFixed(2));
      const netPayable = Number(
        (toNumber(existing.invoice_amount_due) + updatedLateFee - toNumber(existing.invoice_concession)).toFixed(2)
      );
      const newBalance = Number((netPayable - revertedPaid).toFixed(2));
      const newInvoiceStatus = newBalance <= 0 ? 'paid' : revertedPaid > 0 ? 'partial' : 'pending';

      await sequelize.query(`
        UPDATE fee_invoices
        SET amount_paid = :revertedPaid,
            late_fee_amount = :updatedLateFee,
            status = :newInvoiceStatus,
            paid_date = CASE WHEN :newInvoiceStatus = 'paid' THEN paid_date ELSE NULL END,
            updated_at = NOW()
        WHERE id = :invoiceId;
      `, {
        replacements: {
          invoiceId: existing.invoice_id,
          revertedPaid: revertedPaid.toFixed(2),
          updatedLateFee: updatedLateFee.toFixed(2),
          newInvoiceStatus,
        },
        transaction: t,
      });

      if (newInvoiceStatus !== 'paid' && existing.carry_from_invoice_id) {
        await sequelize.query(`
          UPDATE fee_invoices
          SET status = 'carried_forward',
              paid_date = NULL,
              updated_at = NOW()
          WHERE id = :originalId
            AND status = 'paid';
        `, {
          replacements: { originalId: existing.carry_from_invoice_id },
          transaction: t,
        });
      }

      return { cheque: updatedCheque, revertedPaid, newInvoiceStatus };
    });

    await writeFinancialAudit(req, 'cheque_payments', result.cheque.id, 'status', 'bounced', bounceReason);
    invalidateCache(schoolId, '/api/fees*');
    invalidateCache(schoolId, '/api/dashboard*');
    invalidateCache(schoolId, '/api/accountant*');
    invalidateCache(schoolId, '/api/student*');

    res.ok(result.cheque, 'Cheque marked as bounced and invoice dues restored.');
  } catch (err) {
    if (err.status) return res.fail(err.message, [], err.status);
    next(err);
  }
};

exports.getUpiRequests = async (req, res, next) => {
  try {
    const { status = 'pending', page = 1, limit = 20 } = req.query;
    const schoolId = req.user.school_id;

    let pageNum = parseInt(page, 10);
    let limitNum = parseInt(limit, 10);
    if (isNaN(pageNum) || pageNum <= 0) pageNum = 1;
    if (isNaN(limitNum) || limitNum <= 0) limitNum = 20;

    const offset = (pageNum - 1) * limitNum;

    const [requests] = await sequelize.query(`
      SELECT
        upr.*,
        s.first_name || ' ' || s.last_name AS student_name,
        s.admission_no,
        c.name AS class_name,
        sec.name AS section_name,
        fs.name AS fee_name,
        fi.due_date,
        u.name AS confirmed_by_name
      FROM upi_payment_requests upr
      JOIN enrollments e ON e.id = upr.enrollment_id
      JOIN students s ON s.id = e.student_id
      JOIN classes c ON c.id = e.class_id
      LEFT JOIN sections sec ON sec.id = e.section_id
      JOIN fee_invoices fi ON fi.id = upr.invoice_id
      JOIN fee_structures fs ON fs.id = fi.fee_structure_id
      LEFT JOIN users u ON u.id = upr.confirmed_by
      WHERE s.school_id = :schoolId
        ${status !== 'all' ? 'AND upr.status = :status' : ''}
      ORDER BY upr.created_at DESC
      LIMIT :limit OFFSET :offset;
    `, { replacements: { schoolId, status, limit: limitNum, offset } });

    const [[{ total }]] = await sequelize.query(`
      SELECT COUNT(*) AS total
      FROM upi_payment_requests upr
      JOIN enrollments e ON e.id = upr.enrollment_id
      JOIN students s ON s.id = e.student_id
      WHERE s.school_id = :schoolId
        ${status !== 'all' ? 'AND upr.status = :status' : ''};
    `, { replacements: { schoolId, status } });

    res.ok({ 
      requests, 
      pagination: {
        total: Number(total),
        page: pageNum,
        limit: limitNum,
        pages: Math.ceil(Number(total) / limitNum)
      }
    });
  } catch (err) { next(err); }
};
exports.confirmUpiRequest = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { transaction_ref } = req.body;
    const adminId = req.user.id;

    let request;
    await sequelize.transaction(async (t) => {
      const [[reqData]] = await sequelize.query(`
        SELECT * FROM upi_payment_requests WHERE id = :id FOR UPDATE;
      `, { replacements: { id }, transaction: t });

      if (!reqData) throw new Error('Request not found.');
      if (reqData.status !== 'pending') throw new Error(`Request is already ${reqData.status}.`);
      request = reqData;

      const feeManager = require('../utils/feeManager');
      const paymentDate = new Date().toISOString().slice(0, 10);

      // Call existing payment logic
      await feeManager.applyPayment(request.invoice_id, {
        amount: request.amount,
        paymentDate,
        paymentMode: 'upi',
        transactionRef: transaction_ref || request.upi_transaction_id,
        receivedBy: adminId,
      }, { transaction: t });

      // Update request status
      await sequelize.query(`
        UPDATE upi_payment_requests
        SET status = 'confirmed', confirmed_by = :adminId, confirmed_at = NOW(), updated_at = NOW()
        WHERE id = :id;
      `, { replacements: { id, adminId }, transaction: t });
    });

    res.ok({}, 'UPI payment confirmed successfully.');

    invalidateCache(req.user.school_id, '/api/fees*');
    invalidateCache(req.user.school_id, '/api/dashboard*');
    invalidateCache(req.user.school_id, '/api/accountant*');
    invalidateCache(req.user.school_id, '/api/student*');

    // Notify student
    try {
      const [[studentInfo]] = await sequelize.query(`
        SELECT e.student_id, fs.name AS fee_name
        FROM upi_payment_requests upr
        JOIN enrollments e ON e.id = upr.enrollment_id
        JOIN fee_invoices fi ON fi.id = upr.invoice_id
        JOIN fee_structures fs ON fs.id = fi.fee_structure_id
        WHERE upr.id = :id
        LIMIT 1;
      `, { replacements: { id } });

      if (studentInfo) {
        await sendNotification({
          studentId: studentInfo.student_id,
          title: 'Payment Confirmed',
          content: `Your UPI payment for ${studentInfo.fee_name} has been confirmed. Thank you!`,
          type: 'fee_payment',
          data: { requestId: id }
        });

        await Notice.create({
          school_id: req.user.school_id,
          title: 'Payment Confirmed',
          body: `Your UPI payment of Rs.${request.amount} for ${studentInfo.fee_name} has been confirmed. Thank you!`,
          posted_by_user_id: adminId,
          posted_by_role: req.user.role === 'admin' ? 'admin' : 'accountant',
          audience: 'student',
          target_student_id: studentInfo.student_id,
          priority: 'normal',
          is_school_wide: false
        });
      }
    } catch (notifyErr) {
      console.error('[UPI-Notify-Student-Error]', notifyErr);
    }
  } catch (err) { next(err); }
};

exports.rejectUpiRequest = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    if (!reason) return res.fail('Rejection reason is required.', [], 422);

    const [[updated]] = await sequelize.query(`
      UPDATE upi_payment_requests
      SET status = 'rejected', rejected_reason = :reason, updated_at = NOW()
      WHERE id = :id AND status = 'pending'
      RETURNING id;
    `, { replacements: { id, reason } });

    if (!updated) return res.fail('Request not found or already processed.', [], 404);

    res.ok({}, 'UPI payment request rejected.');

    // Notify student
    try {
      const [[studentInfo]] = await sequelize.query(`
        SELECT e.student_id, fs.name AS fee_name, upr.amount
        FROM upi_payment_requests upr
        JOIN enrollments e ON e.id = upr.enrollment_id
        JOIN fee_invoices fi ON fi.id = upr.invoice_id
        JOIN fee_structures fs ON fs.id = fi.fee_structure_id
        WHERE upr.id = :id
        LIMIT 1;
      `, { replacements: { id } });

      if (studentInfo) {
        await sendNotification({
          studentId: studentInfo.student_id,
          title: 'Payment Request Rejected',
          content: `Your UPI payment for ${studentInfo.fee_name} was rejected. Reason: ${reason}`,
          type: 'fee_payment',
          data: { requestId: id }
        });

        await Notice.create({
          school_id: req.user.school_id,
          title: 'Payment Request Rejected',
          body: `Your UPI payment of Rs.${studentInfo.amount} for ${studentInfo.fee_name} was rejected. Reason: ${reason}`,
          posted_by_user_id: req.user.id,
          posted_by_role: req.user.role === 'admin' ? 'admin' : 'accountant',
          audience: 'student',
          target_student_id: studentInfo.student_id,
          priority: 'normal',
          is_school_wide: false
        });
      }
    } catch (notifyErr) {
      console.error('[UPI-Reject-Notify-Student-Error]', notifyErr);
    }

    invalidateCache(req.user.school_id, '/api/accountant*');
    invalidateCache(req.user.school_id, '/api/student*');
  } catch (err) { next(err); }
};

exports.getProfile = async (req, res, next) => {
  try {
    const [[profile]] = await sequelize.query(`
      SELECT id, name, email, phone, profile_photo, role::text AS role,
             employee_id, department, designation, joining_date,
             last_login_at, last_password_change
      FROM users
      WHERE id = :id AND school_id = :schoolId AND is_deleted = false
      LIMIT 1;
    `, { replacements: { id: req.user.id, schoolId: req.user.school_id } });

    if (!profile) {
      return res.fail('Accountant profile not found.', [], 404);
    }

    res.ok({
      ...profile,
      permissions: req.userPermissions ? Array.from(req.userPermissions).filter((item) => item !== '*') : req.user.permissions || [],
    }, 'Accountant profile loaded.');
  } catch (err) { next(err); }
};

exports.getProfileActivity = async (req, res, next) => {
  try {
    const [[today]] = await sequelize.query(`
      SELECT COUNT(*)::int AS transactions, COALESCE(SUM(amount), 0) AS amount
      FROM fee_payments
      WHERE received_by = :userId
        AND payment_date = CURRENT_DATE;
    `, { replacements: { userId: req.user.id } });

    const [[month]] = await sequelize.query(`
      SELECT COUNT(*)::int AS transactions, COALESCE(SUM(amount), 0) AS amount
      FROM fee_payments
      WHERE received_by = :userId
        AND DATE_TRUNC('month', payment_date::date) = DATE_TRUNC('month', CURRENT_DATE);
    `, { replacements: { userId: req.user.id } });

    res.ok({ today, month }, 'Accountant activity loaded.');
  } catch (err) { next(err); }
};

exports.changePassword = async (req, res, next) => {
  try {
    const { current_password, new_password } = req.body;
    if (!current_password || !new_password || String(new_password).length < 8) {
      return res.fail('Current password and a new password (min 8 characters) are required.', [], 422);
    }

    const [[user]] = await sequelize.query(`
      SELECT id, school_id, password_hash
      FROM users
      WHERE id = :id AND school_id = :schoolId AND is_deleted = false
      LIMIT 1;
    `, { replacements: { id: req.user.id, schoolId: req.user.school_id } });

    if (!user || !user.password_hash) return res.fail('User account not found.', [], 404);

    const matches = await bcrypt.compare(current_password, user.password_hash);
    if (!matches) return res.fail('Current password is incorrect.', [], 422);

    if (current_password === new_password) {
      return res.fail('New password must be different from your current password.', [], 422);
    }

    const hash = await bcrypt.hash(new_password, 12);
    await sequelize.query(`
      UPDATE users
      SET password_hash = :hash,
          force_password_change = false,
          last_password_change = NOW(),
          updated_at = NOW()
      WHERE id = :id;
    `, { replacements: { hash, id: req.user.id } });

    await writeAuditLog(sequelize, {
      tableName: 'users',
      recordId: req.user.id,
      schoolId: user.school_id,
      changes: [{ field: 'password_hash', oldValue: null, newValue: 'changed' }],
      changedBy: req.user.id,
      reason: 'Accountant changed password via profile settings',
      ipAddress: req.ip,
      deviceInfo: req.get('user-agent'),
    });

    res.ok({}, 'Password changed successfully.');
  } catch (err) { next(err); }
};
