'use strict';

const sequelize = require('../config/database');
const { escapeHtml } = require('../utils/helpers');
const { generatePayslipHtml } = require('../utils/payslipTemplate');
const { renderPdf } = require('../utils/puppeteerPdf');
const { sendEmail } = require('../utils/mailer');
const { writeAuditLog } = require('../utils/writeAuditLog');

const ALLOWED_STAFF_ROLES = ['admin', 'staff', 'librarian', 'receptionist', 'accountant'];

const getLocalDateString = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const toNonNegativeNumber = (value) => {
  const num = Number(value ?? 0);
  return Number.isFinite(num) && num >= 0 ? num : null;
};

// ── Salary Structures ────────────────────────────────────────────────────────

exports.getStructures = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const [staff] = await sequelize.query(`
      WITH staff_list AS (
        SELECT id, name, role::text, employee_id, designation, department, school_id, is_active, is_deleted, 'user' as type
        FROM users
        WHERE role IN ('admin', 'staff', 'librarian', 'receptionist', 'accountant')
        UNION ALL
        SELECT id, CONCAT(first_name, ' ', last_name) AS name, 'teacher' AS role, employee_id, designation, department, school_id, is_active, is_deleted, 'teacher' as type
        FROM teachers
      )
      SELECT 
        sl.id AS staff_id, sl.name, sl.role, sl.employee_id, sl.designation, sl.type,
        ss.id AS structure_id, ss.basic, ss.hra, ss.da, ss.allowances, ss.deductions
      FROM staff_list sl
      LEFT JOIN salary_structures ss ON (
        (sl.type = 'user' AND ss.user_id = sl.id) OR
        (sl.type = 'teacher' AND ss.teacher_id = sl.id)
      ) AND ss.school_id = sl.school_id
      WHERE sl.school_id = :schoolId
        AND sl.is_active = true
        AND sl.is_deleted = false
      ORDER BY sl.name ASC;
    `, { replacements: { schoolId } });

    res.ok(staff);
  } catch (err) { next(err); }
};

exports.updateStructure = async (req, res, next) => {
  try {
    const staffId = parseInt(req.params.user_id, 10);
    const { basic, hra, da, allowances, deductions, type } = req.body;
    const schoolId = req.user.school_id;

    if (!staffId || staffId < 1) {
      return res.fail('Invalid staff ID.', [], 422);
    }
    if (!['user', 'teacher'].includes(type)) {
      return res.fail('Staff type must be "user" or "teacher".', [], 422);
    }

    const amounts = {
      basic: toNonNegativeNumber(basic),
      hra: toNonNegativeNumber(hra),
      da: toNonNegativeNumber(da),
      allowances: toNonNegativeNumber(allowances),
      deductions: toNonNegativeNumber(deductions),
    };
    if (Object.values(amounts).some((val) => val === null)) {
      return res.fail('Salary components must be valid non-negative numbers.', [], 422);
    }

    const grossSalary = amounts.basic + amounts.hra + amounts.da + amounts.allowances;
    if (amounts.deductions > grossSalary) {
      return res.fail('Deductions cannot exceed gross salary.', [], 422);
    }

    // Verify target staff belongs to this school and is active
    const staffQuery = type === 'teacher'
      ? `SELECT id, CONCAT(first_name, ' ', last_name) AS name FROM teachers WHERE id = :staffId AND school_id = :schoolId AND is_active = true AND is_deleted = false LIMIT 1`
      : `SELECT id, name FROM users WHERE id = :staffId AND school_id = :schoolId AND role::text IN (:roles) AND is_active = true AND is_deleted = false LIMIT 1`;

    const [[staffMember]] = await sequelize.query(staffQuery, {
      replacements: { staffId, schoolId, roles: ALLOWED_STAFF_ROLES },
    });

    if (!staffMember) {
      return res.fail('Active staff member not found for this school.', [], 404);
    }

    const idColumn = type === 'teacher' ? 'teacher_id' : 'user_id';

    const [[existing]] = await sequelize.query(`
      SELECT id, basic, hra, da, allowances, deductions FROM salary_structures WHERE ${idColumn} = :staffId AND school_id = :schoolId
    `, { replacements: { staffId, schoolId } });

    let structure;
    if (existing) {
      [structure] = await sequelize.query(`
        UPDATE salary_structures SET
          basic = :basic,
          hra = :hra,
          da = :da,
          allowances = :allowances,
          deductions = :deductions,
          updated_at = NOW()
        WHERE ${idColumn} = :staffId AND school_id = :schoolId
        RETURNING *
      `, {
        replacements: {
          staffId,
          schoolId,
          ...amounts,
        },
      });
    } else {
      [structure] = await sequelize.query(`
        INSERT INTO salary_structures (
          school_id, ${idColumn}, basic, hra, da, allowances, deductions, created_at, updated_at
        ) VALUES (
          :schoolId, :staffId, :basic, :hra, :da, :allowances, :deductions, NOW(), NOW()
        ) RETURNING *
      `, {
        replacements: {
          schoolId,
          staffId,
          ...amounts,
        },
      });
    }

    await writeAuditLog(sequelize, {
      tableName: 'salary_structures',
      recordId: structure[0].id,
      schoolId,
      changes: [
        { field: 'basic', oldValue: existing?.basic ?? null, newValue: amounts.basic },
        { field: 'hra', oldValue: existing?.hra ?? null, newValue: amounts.hra },
        { field: 'da', oldValue: existing?.da ?? null, newValue: amounts.da },
        { field: 'allowances', oldValue: existing?.allowances ?? null, newValue: amounts.allowances },
        { field: 'deductions', oldValue: existing?.deductions ?? null, newValue: amounts.deductions },
      ],
      changedBy: req.user.id,
      reason: `${existing ? 'Updated' : 'Created'} salary structure for ${staffMember.name}`,
      ipAddress: req.ip,
      deviceInfo: req.get('user-agent'),
    });

    res.ok(structure[0], 'Salary structure updated successfully.');
  } catch (err) { next(err); }
};

// ── Payrolls ─────────────────────────────────────────────────────────────────

async function getActiveSession(schoolId, transaction = null) {
  const [[session]] = await sequelize.query(`
    SELECT id, name, start_date, end_date, status, is_current, is_locked
    FROM sessions
    WHERE school_id = :schoolId AND (is_current = true OR status = 'active')
    ORDER BY is_current DESC, start_date DESC
    LIMIT 1;
  `, { replacements: { schoolId }, transaction });
  return session || null;
}

function isMonthYearInSession(month, year, session) {
  if (!session?.start_date || !session?.end_date) return true;
  const [startYear, startMonth] = String(session.start_date).slice(0, 7).split('-').map(Number);
  const [endYear, endMonth] = String(session.end_date).slice(0, 7).split('-').map(Number);
  if (!startYear || !startMonth || !endYear || !endMonth) return true;
  const targetYM = year * 12 + month;
  return targetYM >= startYear * 12 + startMonth && targetYM <= endYear * 12 + endMonth;
}

exports.getPayrolls = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const month = parseInt(req.query.month, 10);
    const year = parseInt(req.query.year, 10);
    const status = req.query.status ? String(req.query.status).trim() : null;

    if (!month || month < 1 || month > 12 || !year || year < 2000 || year > 2100) {
      return res.fail('Valid month (1-12) and year are required.', [], 422);
    }
    if (status && !['generated', 'paid'].includes(status)) {
      return res.fail('Invalid payroll status filter.', [], 422);
    }

    const activeSession = await getActiveSession(schoolId);
    if (!activeSession) {
      return res.fail('No active academic session found. Please activate a session first.', [], 404);
    }
    if (!isMonthYearInSession(month, year, activeSession)) {
      return res.fail(`Only months within the active session (${activeSession.name}) are available.`, [], 422);
    }

    const statusClause = status ? 'AND p.status = :status' : '';

    const [payrolls] = await sequelize.query(`
      SELECT 
        p.id, p.month, p.year, p.basic, p.hra, p.da, p.allowances, p.deductions, p.net_salary,
        p.status, p.payment_date, p.payment_mode, p.remarks,
        COALESCE(u.id, t.id) AS staff_id,
        COALESCE(u.name, CONCAT(t.first_name, ' ', t.last_name)) AS name,
        COALESCE(u.employee_id, t.employee_id) AS employee_id,
        COALESCE(u.role::text, 'teacher') AS role,
        COALESCE(u.designation, t.designation) AS designation,
        CASE WHEN p.teacher_id IS NOT NULL THEN 'teacher' ELSE 'user' END as type
      FROM payrolls p
      LEFT JOIN users u ON u.id = p.user_id
      LEFT JOIN teachers t ON t.id = p.teacher_id
      WHERE p.school_id = :schoolId AND p.month = :month AND p.year = :year
      ${statusClause}
      ORDER BY name ASC;
    `, { replacements: { schoolId, month, year, ...(status ? { status } : {}) } });

    res.ok(payrolls);
  } catch (err) { next(err); }
};

exports.generatePayroll = async (req, res, next) => {
  const month = parseInt(req.body.month, 10);
  const year = parseInt(req.body.year, 10);

  if (!month || month < 1 || month > 12 || !year || year < 2000 || year > 2100) {
    return res.fail('Valid month (1-12) and year are required.', [], 422);
  }

  const transaction = await sequelize.transaction();
  try {
    const schoolId = req.user.school_id;

    const activeSession = await getActiveSession(schoolId, transaction);
    if (!activeSession) {
      await transaction.rollback();
      return res.fail('No active academic session found. Please activate a session first.', [], 404);
    }
    if (!isMonthYearInSession(month, year, activeSession)) {
      await transaction.rollback();
      return res.fail(`Payroll can only be generated for months within the active session (${activeSession.name}).`, [], 422);
    }

    const [structures] = await sequelize.query(`
      SELECT 
        ss.user_id, ss.teacher_id, ss.basic, ss.hra, ss.da, ss.allowances, ss.deductions,
        COALESCE(u.name, CONCAT(t.first_name, ' ', t.last_name)) AS staff_name
      FROM salary_structures ss
      LEFT JOIN users u ON u.id = ss.user_id
      LEFT JOIN teachers t ON t.id = ss.teacher_id
      WHERE ss.school_id = :schoolId
        AND (
          (ss.user_id IS NOT NULL AND u.is_active = true AND u.is_deleted = false)
          OR
          (ss.teacher_id IS NOT NULL AND t.is_active = true AND t.is_deleted = false)
        );
    `, { replacements: { schoolId }, transaction });

    if (structures.length === 0) {
      await transaction.rollback();
      return res.fail('No salary structures defined. Please define them first.', [], 400);
    }

    let generated = 0;

    for (const struct of structures) {
      const net_salary = Number(struct.basic) + Number(struct.hra) + Number(struct.da) + Number(struct.allowances) - Number(struct.deductions);
      if (!Number.isFinite(net_salary) || net_salary < 0) {
        await transaction.rollback();
        return res.fail(`Deductions exceed gross salary for ${struct.staff_name || 'a staff member'}. Please update their salary template first.`, [], 422);
      }

      const idColumn = struct.teacher_id ? 'teacher_id' : 'user_id';
      const idValue = struct.teacher_id || struct.user_id;

      const [rows] = await sequelize.query(`
        INSERT INTO payrolls (school_id, ${idColumn}, month, year, basic, hra, da, allowances, deductions, net_salary, status, created_at, updated_at)
        VALUES (:schoolId, :idValue, :month, :year, :basic, :hra, :da, :allowances, :deductions, :net_salary, 'generated', NOW(), NOW())
        ON CONFLICT (${idColumn}, month, year) DO UPDATE SET
          basic = EXCLUDED.basic,
          hra = EXCLUDED.hra,
          da = EXCLUDED.da,
          allowances = EXCLUDED.allowances,
          deductions = EXCLUDED.deductions,
          net_salary = EXCLUDED.net_salary,
          updated_at = NOW()
        WHERE payrolls.status = 'generated'
        RETURNING id;
      `, { 
        replacements: { 
          schoolId, 
          idValue, 
          month, 
          year,
          basic: struct.basic,
          hra: struct.hra,
          da: struct.da,
          allowances: struct.allowances,
          deductions: struct.deductions,
          net_salary
        }, 
        transaction 
      });
      if (rows.length > 0) generated++;
    }

    await transaction.commit();
    res.ok({ generated, totalTemplates: structures.length }, `Payroll processed: ${generated} record(s) generated/updated.`, 201);
  } catch (err) {
    await transaction.rollback();
    next(err);
  }
};

exports.markPaid = async (req, res, next) => {
  const transaction = await sequelize.transaction();
  try {
    const { id } = req.params;
    const { payment_mode, payment_date, remarks } = req.body;
    const schoolId = req.user.school_id;

    // 1. Update payroll status
    const [[result]] = await sequelize.query(`
      UPDATE payrolls
      SET status = 'paid', payment_mode = :payment_mode, payment_date = :payment_date, remarks = :remarks, updated_at = NOW()
      WHERE id = :id AND school_id = :schoolId AND status = 'generated'
      RETURNING *;
    `, { 
      replacements: { 
        id, 
        schoolId, 
        payment_mode: payment_mode || 'Cash', 
        payment_date: payment_date || getLocalDateString(),
        remarks: remarks ? String(remarks).trim() : null
      },
      transaction
    });

    if (!result) {
      await transaction.rollback();
      return res.fail('Payroll record not found or already paid.', [], 404);
    }

    // 2. Fetch staff details (including email)
    const [[staff]] = await sequelize.query(`
      SELECT 
        p.*, 
        COALESCE(u.name, CONCAT(t.first_name, ' ', t.last_name)) AS name,
        COALESCE(u.email, t.email) AS email,
        COALESCE(u.employee_id, t.employee_id) AS employee_id,
        COALESCE(u.designation, t.designation) AS designation,
        COALESCE(u.department, t.department) AS department,
        sch.name AS school_name, sch.address AS school_address, sch.logo_url
      FROM payrolls p
      LEFT JOIN users u ON u.id = p.user_id
      LEFT JOIN teachers t ON t.id = p.teacher_id
      JOIN schools sch ON sch.id = p.school_id
      WHERE p.id = :id
      LIMIT 1;
    `, { replacements: { id }, transaction });

    // 3. Create expense record
    const monthName = new Date(0, result.month - 1).toLocaleString('default', { month: 'long' });
    const description = `Salary for ${staff.name} (${monthName} ${result.year})`;

    await sequelize.query(`
      INSERT INTO expenses (school_id, category, amount, date, description, payment_mode, status, submitted_by, approved_by, created_at, updated_at)
      VALUES (:schoolId, 'salary', :amount, :date, :description, :payment_mode, 'paid', :userId, :userId, NOW(), NOW())
    `, { 
      replacements: { 
        schoolId, 
        amount: result.net_salary, 
        date: result.payment_date, 
        description, 
        payment_mode: result.payment_mode,
        userId: req.user.id
      },
      transaction
    });

    await writeAuditLog(sequelize, {
      tableName: 'payrolls',
      recordId: result.id,
      schoolId,
      changes: [
        { field: 'status', oldValue: 'generated', newValue: 'paid' },
        { field: 'payment_mode', oldValue: null, newValue: result.payment_mode },
        { field: 'payment_date', oldValue: null, newValue: result.payment_date },
        { field: 'net_salary', oldValue: null, newValue: result.net_salary },
      ],
      changedBy: req.user.id,
      reason: `Disbursed salary for ${staff.name} (${monthName} ${result.year})`,
      ipAddress: req.ip,
      deviceInfo: req.get('user-agent'),
    }, transaction);

    await transaction.commit();

    // 4. Async background task: Generate PDF and Send Email
    const staffEmail = staff.email ? String(staff.email).trim() : '';
    if (staffEmail) {
      (async () => {
        try {
          console.log(`[Payroll] Background task started for ${staff.name} (${staffEmail})`);
          let pdfBuffer = null;
          try {
            console.log(`[Payroll] Generating payslip PDF...`);
            const html = generatePayslipHtml(staff);
            pdfBuffer = await renderPdf(html);
            console.log(`[Payroll] PDF generated successfully. Size: ${pdfBuffer.length} bytes`);
          } catch (pdfErr) {
            console.error('[Payroll PDF Generation Warning] Sending email without attachment:', pdfErr.message);
          }

          console.log(`[Payroll] Sending email to ${staffEmail}...`);
          const safeStaffName = escapeHtml(staff.name);
          const safeSchoolName = escapeHtml(staff.school_name);
          const attachments = pdfBuffer
            ? [
                {
                  filename: `Salary_Slip_${staff.name.replace(/[^a-z0-9]/gi, '_')}_${monthName}_${staff.year}.pdf`,
                  content: pdfBuffer,
                },
              ]
            : [];

          await sendEmail({
            to: staffEmail,
            subject: `Salary Slip - ${monthName} ${staff.year} | ${staff.school_name}`,
            text: `Dear ${staff.name},\n\nYour salary of Rs.${result.net_salary} for ${monthName} ${staff.year} has been processed (${result.payment_mode}).\n\n${pdfBuffer ? 'Please find your salary slip attached.' : 'You can also download your payslip from the portal.'}\n\nBest Regards,\nAccounts Department\n${staff.school_name}`,
            html: `<p>Dear <b>${safeStaffName}</b>,</p><p>Your salary of <b>Rs.${escapeHtml(String(result.net_salary))}</b> for <b>${monthName} ${staff.year}</b> has been processed (${escapeHtml(String(result.payment_mode || ''))}).</p><p>${pdfBuffer ? 'Please find your salary slip attached.' : 'Your salary slip is available in the portal.'}</p><br/><p>Best Regards,<br/>Accounts Department<br/>${safeSchoolName}</p>`,
            attachments,
          });
          console.log(`[Payroll] Payslip email sent successfully to ${staffEmail}`);
        } catch (err) {
          console.error('[Payroll Email Error]', err);
        }
      })();
    } else {
      console.log(`[Payroll] Skipping email for ${staff.name} - No email found in record.`);
    }

    const message = staffEmail
      ? 'Salary marked as paid, recorded in expenses, and email slip queued.'
      : 'Salary marked as paid and recorded in expenses (no email address on staff record).';
    res.ok(result, message);
  } catch (err) {
    await transaction.rollback();
    next(err);
  }
};

exports.getPayslip = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    const [[payslip]] = await sequelize.query(`
      SELECT 
        p.*, 
        COALESCE(u.name, CONCAT(t.first_name, ' ', t.last_name)) AS name,
        COALESCE(u.employee_id, t.employee_id) AS employee_id,
        COALESCE(u.designation, t.designation) AS designation,
        COALESCE(u.department, t.department) AS department,
        sch.name AS school_name, sch.address AS school_address, sch.logo_url
      FROM payrolls p
      LEFT JOIN users u ON u.id = p.user_id
      LEFT JOIN teachers t ON t.id = p.teacher_id
      JOIN schools sch ON sch.id = p.school_id
      WHERE p.id = :id AND p.school_id = :schoolId
      LIMIT 1;
    `, { replacements: { id, schoolId } });

    if (!payslip) return res.fail('Payslip not found', [], 404);

    res.ok(payslip);
  } catch (err) { next(err); }
};
