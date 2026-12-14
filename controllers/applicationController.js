'use strict';

const sequelize = require('../config/database');
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');
const { escapeHtml } = require('../utils/helpers');
const profileVersioning = require('../utils/profileVersioning');
const { generateStudentPassword } = require('../utils/studentCredentials');
const { invalidateCache } = require('../middlewares/cache');
const { nextRollNumber } = require('./enrollmentController');
const { writeAuditLog } = require('../utils/writeAuditLog');
const { syncInvoicesForEnrollment } = require('../utils/feeManager');


// ── GET /api/applications ────────────────────────────────────────────────────
exports.list = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const {
      status = 'pending',
      search = '',
      class_id = '',
      page = 1,
      perPage = 20,
    } = req.query;

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.max(parseInt(perPage, 10) || 20, 1);
    const offset = (pageNum - 1) * limitNum;

    const replacements = {
      schoolId,
      status,
      search: `%${search}%`,
      class_id: class_id || null,
      limit: limitNum,
      offset,
    };

    let whereClause = `
      a.school_id = :schoolId
      AND a.status = :status
      AND (
        :search = '%%'
        OR a.reference_no ILIKE :search
        OR (a.student_data->>'first_name') ILIKE :search
        OR (a.student_data->>'last_name') ILIKE :search
        OR (a.student_data->>'email') ILIKE :search
      )
    `;

    if (class_id) {
      whereClause += ` AND a.class_id = :class_id`;
    }

    const [[{ total }]] = await sequelize.query(`
      SELECT COUNT(*)::int AS total
      FROM applications a
      WHERE ${whereClause};
    `, { replacements });

    const [applications] = await sequelize.query(`
      SELECT 
        a.id, a.reference_no, a.status, a.remarks, a.student_data, a.created_at,
        a.class_id, a.session_id,
        c.name AS class_name, sess.name AS session_name
      FROM applications a
      LEFT JOIN classes c ON c.id = a.class_id
      LEFT JOIN sessions sess ON sess.id = a.session_id
      WHERE ${whereClause}
      ORDER BY a.created_at DESC
      LIMIT :limit OFFSET :offset;
    `, { replacements });

    const [statusRows] = await sequelize.query(`
      SELECT status, COUNT(*)::int AS count
      FROM applications
      WHERE school_id = :schoolId
      GROUP BY status;
    `, { replacements: { schoolId } });

    const counts = { pending: 0, approved: 0, admitted: 0, rejected: 0 };
    for (const row of statusRows) {
      counts[row.status] = Number(row.count || 0);
    }

    res.ok({
      applications,
      counts,
      meta: {
        page: pageNum,
        perPage: limitNum,
        total,
        totalPages: Math.max(Math.ceil(total / limitNum), 1),
      }
    });
  } catch (err) { next(err); }
};

// ── GET /api/applications/:id ─────────────────────────────────────────────────
exports.getById = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    const [[application]] = await sequelize.query(`
      SELECT 
        a.*,
        c.name AS class_name,
        sess.name AS session_name
      FROM applications a
      LEFT JOIN classes c ON c.id = a.class_id
      LEFT JOIN sessions sess ON sess.id = a.session_id
      WHERE a.id = :id AND a.school_id = :schoolId;
    `, { replacements: { id, schoolId } });

    if (!application) return res.fail('Application not found.', [], 404);

    res.ok({ application });
  } catch (err) { next(err); }
};

// ── GET /api/applications/:id/documents/:key ─────────────────────────────────
exports.streamDocument = async (req, res, next) => {
  try {
    const { id, key } = req.params;
    const schoolId = req.user.school_id;

    const [[application]] = await sequelize.query(`
      SELECT student_data FROM applications WHERE id = :id AND school_id = :schoolId;
    `, { replacements: { id, schoolId } });

    if (!application) return res.fail('Application not found.', [], 404);

    const docPath = application.student_data.documents?.[key];
    if (!docPath) return res.fail('Document not found.', [], 404);

    // Resolve safely inside backend/uploads regardless of whether docPath starts with 'uploads/'
    const BACKEND_ROOT = path.resolve(__dirname, '..');
    const UPLOADS_BASE = path.resolve(BACKEND_ROOT, 'uploads');
    const normalizedDoc = String(docPath).replace(/\\/g, '/').replace(/^\/+/, '');
    const fullPath = normalizedDoc.startsWith('uploads/')
      ? path.resolve(BACKEND_ROOT, normalizedDoc)
      : path.resolve(UPLOADS_BASE, normalizedDoc);

    if (!fullPath.startsWith(UPLOADS_BASE + path.sep)) {
      return res.fail('Access denied.', [], 403);
    }

    if (!fs.existsSync(fullPath)) return res.fail('File not found on server.', [], 404);

    res.sendFile(fullPath);
  } catch (err) { next(err); }
};

// ── GET /api/applications/next-admission-no ─────────────────────────────────
exports.getNextAdmissionNumber = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const year = new Date().getFullYear();
    const prefix = `ADM-${year}-`;

    const [[last]] = await sequelize.query(`
      SELECT admission_no 
      FROM students 
      WHERE school_id = :schoolId 
        AND admission_no LIKE :pattern
      ORDER BY id DESC 
      LIMIT 1;
    `, { replacements: { schoolId, pattern: `${prefix}%` } });

    let nextNum = 1001;
    if (last && last.admission_no) {
      const parts = last.admission_no.split('-');
      const lastNum = parseInt(parts[parts.length - 1], 10);
      if (!isNaN(lastNum)) nextNum = lastNum + 1;
    }

    res.ok({ next_admission_no: `${prefix}${nextNum}` });
  } catch (err) { next(err); }
};

// ── POST /api/public/applications ───────────────────────────────────────────
// (defined in publicController.js — this is a placeholder reference comment)

// ── PATCH /api/applications/:id/status ────────────────────────────────────────
exports.updateStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status, remarks } = req.body;
    const schoolId = req.user.school_id;

    if (!['approved', 'rejected'].includes(status)) {
      return res.fail('Invalid status. Use approved or rejected.', [], 400);
    }

    const [[application]] = await sequelize.query(`
      SELECT * FROM applications WHERE id = :id AND school_id = :schoolId;
    `, { replacements: { id, schoolId } });

    if (!application) return res.fail('Application not found.', [], 404);
    if (application.status !== 'pending') {
      return res.fail(`Application is already ${application.status}.`, [], 400);
    }

    if (status === 'approved') {
      await sequelize.query(`
        UPDATE applications 
        SET status = 'approved', 
            reviewed_by = :userId,
            reviewed_at = NOW(),
            remarks = :remarks,
            updated_at = NOW() 
        WHERE id = :id;
      `, { replacements: { id, userId: req.user.id, remarks: remarks || 'Application Approved' } });

      // Notify Applicant
      const email = application.student_data.email || application.student_data.father_email;
      if (email) {
        try {
          const safeFirstName = escapeHtml(application.student_data.first_name);
          const safeLastName = escapeHtml(application.student_data.last_name);
          await require('../utils/mailer').sendEmail({
            to: email,
            subject: 'Admission Application Approved',
            html: `
              <div style="font-family: sans-serif; line-height: 1.6; color: #333;">
                <h2 style="color: #2e7d32;">Application Approved!</h2>
                <p>Congratulations <strong>${safeFirstName} ${safeLastName}</strong>,</p>
                <p>Your admission application (Ref: ${application.reference_no}) has been approved.</p>
                <p>Please visit the school office to complete the admission process.</p>
                <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;">
                <p style="font-size: 12px; color: #999;">This is an automated notification. Please do not reply.</p>
              </div>
            `
          });
        } catch (e) { console.error('Notify fail:', e) }
      }

      invalidateCache(schoolId, '/api/applications*');
      res.ok(null, 'Application approved and applicant notified.');

    } else {
      // Rejection logic with audit trail and notification
      await sequelize.query(`
        UPDATE applications 
        SET status = 'rejected', 
            reviewed_by = :userId,
            reviewed_at = NOW(),
            remarks = :remarks,
            updated_at = NOW() 
        WHERE id = :id;
      `, { replacements: { id, userId: req.user.id, remarks: remarks || 'Criteria not met' } });

      // Notify Applicant
      const parentEmail = (application.student_data.father_email || application.student_data.email);
      if (parentEmail) {
        try {
          const safeFirstName = escapeHtml(application.student_data.first_name);
          const safeLastName = escapeHtml(application.student_data.last_name);
          const safeRemarks = escapeHtml(remarks || 'Criteria not met');
          await require('../utils/mailer').sendEmail({
            to: parentEmail,
            subject: `Admission Application Update - Ref: ${application.reference_no}`,
            html: `
              <div style="font-family: sans-serif; line-height: 1.6; color: #333;">
                <h2 style="color: #d32f2f;">Application Status: Rejected</h2>
                <p>Dear Parent/Guardian,</p>
                <p>We regret to inform you that the admission application for <strong>${safeFirstName} ${safeLastName}</strong> (Ref: ${application.reference_no}) has been rejected.</p>
                <p><strong>Reason:</strong> ${safeRemarks}</p>
                <p>If you have any questions, please contact the school office.</p>
                <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;">
                <p style="font-size: 12px; color: #999;">This is an automated notification. Please do not reply.</p>
              </div>
            `
          });
        } catch (e) { console.error('Notify fail:', e) }
      }

      invalidateCache(schoolId, '/api/applications*');
      return res.ok(null, 'Application rejected and notification sent.');
    }

  } catch (err) {
    next(err);
  }
};

// ── POST /api/applications/:id/admit ──────────────────────────────────────────
exports.admitStudent = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { admission_no, section_id, roll_number } = req.body;
    const schoolId = req.user.school_id;

    const [[application]] = await sequelize.query(`
      SELECT * FROM applications WHERE id = :id AND school_id = :schoolId;
    `, { replacements: { id, schoolId } });

    if (!application) return res.fail('Application not found.', [], 404);
    if (application.status !== 'approved') {
      return res.fail('Only approved applications can be admitted.', [], 400);
    }

    // Logic to convert to student
    const data = application.student_data;
    const { 
      first_name, last_name, email, date_of_birth, gender, aadhar_no,
      stream, joining_type, 
      previous_academic_records = [],
      ...profile 
    } = data;

    if (!admission_no) return res.fail('Admission number is required.', [], 422);
    if (!section_id) return res.fail('Section assignment is required.', [], 422);

    const studentEmail = (email || '').trim().toLowerCase();
    const parentEmail = (profile.parent_email || profile.father_email || profile.guardian_email || profile.mother_email || '').trim().toLowerCase();
    if (!parentEmail) {
      return res.fail('Parent email is required for account creation.', [], 422);
    }
    if (studentEmail && studentEmail === parentEmail) {
      return res.fail('Student email and parent email cannot be the same address.', [], 422);
    }

    const parentName = profile.father_name || profile.guardian_name || profile.mother_name || `${last_name} Family`;
    const parentPhone = profile.father_phone || profile.guardian_phone || profile.mother_phone || profile.phone;

    const generatedPassword = generateStudentPassword();
    const studentHash = await bcrypt.hash(generatedPassword, 12);
    
    const generatedParentPassword = generateStudentPassword();
    const parentHash = await bcrypt.hash(generatedParentPassword, 12);

    const result = await sequelize.transaction(async (t) => {
      // 0. Check target session status
      const [[sessionMeta]] = await sequelize.query(`
        SELECT id, status, is_locked FROM sessions WHERE id = :sessionId AND school_id = :schoolId LIMIT 1;
      `, { replacements: { sessionId: application.session_id, schoolId }, transaction: t });

      if (!sessionMeta) throw Object.assign(new Error('Application session not found.'), { status: 404 });
      if (['closed', 'archived', 'locked'].includes(sessionMeta.status) || sessionMeta.is_locked) {
        throw Object.assign(new Error(`Cannot admit student: session is ${sessionMeta.status}.`), { status: 400 });
      }

      // 1. Check uniqueness (admission_no, aadhar_no, student email/phone)
      const [[existing]] = await sequelize.query(`
        SELECT id FROM students WHERE school_id = :schoolId AND admission_no = :admission_no LIMIT 1;
      `, { replacements: { schoolId, admission_no }, transaction: t });

      if (existing) throw Object.assign(new Error('Admission number already exists.'), { status: 409 });

      if (aadhar_no) {
        const [[existingAadhar]] = await sequelize.query(`
          SELECT id FROM students WHERE school_id = :schoolId AND is_deleted = false AND aadhar_no = :aadhar_no LIMIT 1;
        `, { replacements: { schoolId, aadhar_no }, transaction: t });
        if (existingAadhar) throw Object.assign(new Error('Aadhaar number already exists for another student.'), { status: 409 });
      }

      if (studentEmail) {
        const [[existingEmail]] = await sequelize.query(`
          SELECT sp.id FROM student_profiles sp
          JOIN students s ON s.id = sp.student_id
          WHERE s.school_id = :schoolId AND s.is_deleted = false AND sp.is_current = true AND LOWER(sp.email) = :studentEmail
          LIMIT 1;
        `, { replacements: { schoolId, studentEmail }, transaction: t });
        if (existingEmail) throw Object.assign(new Error('Student email already exists for another student.'), { status: 409 });
      }

      // 2. Parent / Family
      let parentUserId;
      let parentAccountCreated = false;
      const [[existingParentUser]] = await sequelize.query(`
        SELECT id, role FROM users WHERE LOWER(email) = LOWER(:email) AND school_id = :schoolId LIMIT 1;
      `, { replacements: { email: parentEmail, schoolId }, transaction: t });

      if (existingParentUser) {
        if (existingParentUser.role !== 'parent') {
          throw Object.assign(new Error('Parent email is already used by a staff account and cannot be used as a parent login.'), { status: 422 });
        }
        parentUserId = existingParentUser.id;
      } else {
        const [[newParent]] = await sequelize.query(`
          INSERT INTO users (school_id, name, email, password_hash, role, is_active, created_at, updated_at)
          VALUES (:schoolId, :name, :email, :hash, 'parent', true, NOW(), NOW())
          RETURNING id;
        `, {
          replacements: { schoolId, name: parentName, email: parentEmail, hash: parentHash },
          transaction: t
        });
        parentUserId = newParent.id;
        parentAccountCreated = true;
      }

      let familyId;
      const [[existingFamily]] = await sequelize.query(`
        SELECT id FROM families WHERE user_id = :parentUserId AND school_id = :schoolId LIMIT 1;
      `, { replacements: { parentUserId, schoolId }, transaction: t });

      if (existingFamily) {
        familyId = existingFamily.id;
      } else {
        const [[newFamily]] = await sequelize.query(`
          INSERT INTO families (school_id, user_id, family_name, primary_contact, phone, email, created_at, updated_at)
          VALUES (:schoolId, :parentUserId, :familyName, :primaryContact, :phone, :email, NOW(), NOW())
          RETURNING id;
        `, {
          replacements: { 
            schoolId, parentUserId, familyName: parentName, 
            primaryContact: parentName, phone: parentPhone, email: parentEmail 
          },
          transaction: t
        });
        familyId = newFamily.id;
      }

      // 3. Create Student
      const [[student]] = await sequelize.query(`
        INSERT INTO students (
          school_id, family_id, admission_no, first_name, last_name, 
          date_of_birth, gender, aadhar_no, password_hash, is_active, 
          last_password_change, is_deleted, created_at, updated_at
        )
        VALUES (
          :schoolId, :familyId, :admission_no, :first_name, :last_name, 
          :date_of_birth, :gender, :aadhar_no, :studentHash, true, 
          NOW(), false, NOW(), NOW()
        )
        RETURNING id;
      `, {
        replacements: {
          schoolId, familyId, admission_no, first_name, last_name, 
          date_of_birth, gender, aadhar_no: aadhar_no || null, studentHash,
        },
        transaction: t,
      });

      // 4a. Section capacity check (soft — frontend may have set override flag)
      const [[capacityCheck]] = await sequelize.query(`
        SELECT sec.capacity, COUNT(e.id)::int AS current_count
        FROM sections sec
        LEFT JOIN enrollments e ON e.section_id = sec.id
          AND e.session_id = :sessionId AND e.status = 'active'
        WHERE sec.id = :sectionId
        GROUP BY sec.capacity;
      `, { replacements: { sectionId: section_id, sessionId: application.session_id }, transaction: t });

      if (capacityCheck && capacityCheck.current_count >= capacityCheck.capacity && !req.body.override_capacity) {
        throw Object.assign(
          new Error(`Section is at full capacity (${capacityCheck.capacity} students). Send override_capacity=true to admit anyway.`),
          { status: 409, capacityWarning: true }
        );
      }

      // 4b. Enrollment insert
      let rollNo = roll_number?.trim();
      if (!rollNo) {
        rollNo = await nextRollNumber(section_id, application.session_id, t);
      }

      const joiningTypeMap = {
        'New Admission': 'fresh',
        'Transfer':      'transfer_in',
        'Re-admission':  'rejoined',
        'Lateral Entry': 'fresh',
      };
      const VALID_JOINING_TYPES = ['fresh', 'promoted', 'failed', 'transfer_in', 'rejoined'];
      const mappedJoiningType = joiningTypeMap[joining_type] || 'fresh';
      if (!VALID_JOINING_TYPES.includes(mappedJoiningType)) {
        throw Object.assign(new Error(`Invalid joining type: "${joining_type}". Must be one of: New Admission, Transfer, Re-admission, Lateral Entry.`), { status: 422 });
      }
      const mappedStream = (stream || 'regular').toLowerCase();

      const [[newEnrollment]] = await sequelize.query(`
        INSERT INTO enrollments
          (student_id, session_id, class_id, section_id, stream, roll_number, joined_date,
           joining_type, status, created_at, updated_at)
        VALUES
          (:studentId, :sessionId, :classId, :section_id, :stream, :rollNumber, CURRENT_DATE,
           :joiningType, 'active', NOW(), NOW())
        RETURNING id;
      `, {
        replacements: {
          studentId: student.id,
          sessionId: application.session_id,
          classId: application.class_id,
          section_id,
          stream: mappedStream,
          rollNumber: rollNo,
          joiningType: mappedJoiningType,
        },
        transaction: t,
      });

      await syncInvoicesForEnrollment(newEnrollment.id, { transaction: t });

      // 4c. Auto-assign core subjects for the target class
      const [coreSubjects] = await sequelize.query(`
        SELECT id, is_core FROM subjects
        WHERE class_id = :classId AND is_core = true AND is_deleted = false;
      `, { replacements: { classId: application.class_id }, transaction: t });

      if (coreSubjects.length > 0) {
        const now = new Date();
        await sequelize.getQueryInterface().bulkInsert(
          'student_subjects',
          coreSubjects.map((s) => ({
            student_id: student.id,
            session_id: application.session_id,
            subject_id: s.id,
            is_core: true,
            created_by: req.user.id,
            updated_by: req.user.id,
            created_at: now,
            updated_at: now,
          })),
          { ignoreDuplicates: true, transaction: t }
        );
      }

      // 5. Link uploaded application documents into student_documents
      const appDocs = data.documents || {};
      let uploadedPhotoPath = null;
      const BACKEND_ROOT = path.resolve(__dirname, '..');
      const docEntries = Object.entries(appDocs).filter(([, filePath]) => filePath);
      if (docEntries.length > 0) {
        const docRows = docEntries.map(([key, filePath]) => {
          const normalizedPath = String(filePath).replace(/\\/g, '/');
          if (key === 'photo') uploadedPhotoPath = normalizedPath;

          let fileSize = null;
          try {
            const abs = normalizedPath.startsWith('uploads/')
              ? path.resolve(BACKEND_ROOT, normalizedPath)
              : path.resolve(BACKEND_ROOT, 'uploads', normalizedPath);
            if (fs.existsSync(abs)) fileSize = fs.statSync(abs).size;
          } catch { /* ignore stat error */ }

          return {
            student_id   : student.id,
            name         : key.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
            document_type: key,
            file_path    : normalizedPath,
            file_size    : fileSize,
            uploaded_by  : req.user.id,
            created_at   : new Date(),
            updated_at   : new Date(),
          };
        });
        await sequelize.getQueryInterface().bulkInsert('student_documents', docRows, { transaction: t });
      }

      // 6. Profile versioning (normalize blood_group, is_hostel & copy photo_path)
      const normalizedBloodGroup = profile.blood_group === 'Unknown' ? 'unknown' : (profile.blood_group || null);
      const normalizedIsHostel = profile.is_hostel === true || profile.is_hostel === 'yes' || profile.is_hostel === 'true';
      const { documents: _docs, terms_accepted: _terms, ...cleanProfile } = profile;

      await profileVersioning.create({
        studentId   : student.id,
        data        : {
          ...cleanProfile,
          blood_group : normalizedBloodGroup,
          is_hostel   : normalizedIsHostel,
          email       : studentEmail || null,
          parent_email: parentEmail,
          photo_path  : uploadedPhotoPath,
        },
        changedBy   : req.user.id,
        changeReason: 'Initial profile created on admission from online application',
        transaction : t,
      });

      // 7. Previous Academic Records
      if (Array.isArray(previous_academic_records) && previous_academic_records.length > 0) {
        const records = previous_academic_records.map(r => ({
          student_id: student.id,
          school_name: r.school_name,
          location: r.location,
          class_name: r.class_name,
          year_of_study: r.year_of_study,
          percentage_grade: r.percentage_grade,
          created_at: new Date(),
          updated_at: new Date()
        }));
        await sequelize.getQueryInterface().bulkInsert('student_previous_academic_records', records, { transaction: t });
      }

      // 8. Update Application status to 'admitted'
      await sequelize.query(`
        UPDATE applications 
        SET status = 'admitted', 
            admitted_by = :userId,
            admitted_at = NOW(),
            updated_at = NOW() 
        WHERE id = :id;
      `, { replacements: { id, userId: req.user.id }, transaction: t });

      // 9. Audit logs for student & enrollment
      await writeAuditLog(sequelize, {
        tableName: 'students',
        recordId: student.id,
        schoolId,
        changes: [
          { field: 'admission_no', oldValue: null, newValue: admission_no },
          { field: 'status', oldValue: null, newValue: 'active' },
        ],
        changedBy: req.user.id,
        reason: `Admitted from online application ${application.reference_no}`,
        ipAddress: req.ip,
        deviceInfo: req.headers['user-agent'],
      }, t);

      await writeAuditLog(sequelize, {
        tableName: 'enrollments',
        recordId: newEnrollment.id,
        schoolId,
        changes: { field: 'status', oldValue: null, newValue: 'active' },
        changedBy: req.user.id,
        reason: `Initial enrollment from online application ${application.reference_no}`,
        ipAddress: req.ip,
        deviceInfo: req.headers['user-agent'],
      }, t);

      return { 
        studentId: student.id, 
        admission_no, 
        first_name, 
        last_name, 
        email: studentEmail, 
        password: generatedPassword,
        parentEmail,
        parentPassword: parentAccountCreated ? generatedParentPassword : null,
        parentAccountCreated,
      };
    });

    // Notify Applicant (Parent and/or Student)
    const emailTo = result.email || result.parentEmail;
    if (emailTo) {
      try {
        const safeFirstName = escapeHtml(result.first_name);
        const safeLastName = escapeHtml(result.last_name);
        let htmlContent = `
          <div style="font-family: sans-serif; line-height: 1.6; color: #333;">
            <h2 style="color: #2e7d32;">Welcome to the School!</h2>
            <p>Congratulations <strong>${safeFirstName} ${safeLastName}</strong>,</p>
            <p>Your admission process is complete. The account details are as follows:</p>
            
            <div style="background: #f5f5f5; padding: 15px; border-radius: 5px; margin: 20px 0;">
              <h4 style="margin: 0 0 10px 0; color: #1e3a8a;">Student Portal Credentials:</h4>
              <p style="margin: 5px 0;"><strong>Admission No:</strong> ${result.admission_no}</p>
              <p style="margin: 5px 0;"><strong>Password:</strong> ${result.password}</p>
            </div>`;

        if (result.parentPassword) {
          htmlContent += `
            <div style="background: #f5f5f5; padding: 15px; border-radius: 5px; margin: 20px 0;">
              <h4 style="margin: 0 0 10px 0; color: #1e3a8a;">Parent Portal Credentials:</h4>
              <p style="margin: 5px 0;"><strong>Login Email:</strong> ${result.parentEmail}</p>
              <p style="margin: 5px 0;"><strong>Password:</strong> ${result.parentPassword}</p>
            </div>`;
        } else if (result.parentEmail) {
          htmlContent += `
            <div style="background: #f5f5f5; padding: 15px; border-radius: 5px; margin: 20px 0;">
              <h4 style="margin: 0 0 10px 0; color: #1e3a8a;">Parent Portal Access:</h4>
              <p style="margin: 5px 0;">This student has been linked to your existing parent account (<strong>${result.parentEmail}</strong>). Please continue using your existing password.</p>
            </div>`;
        }

        htmlContent += `
            <p>Please log in to the portal to access your dashboard.</p>
            <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;">
            <p style="font-size: 12px; color: #999;">This is an automated notification. Please change your passwords after logging in.</p>
          </div>
        `;

        await require('../utils/mailer').sendEmail({
          to: emailTo,
          subject: 'Admission Process Complete',
          html: htmlContent
        });
      } catch (e) { console.error('Notify fail:', e) }
    }

    invalidateCache(schoolId, '/api/applications*');
    invalidateCache(schoolId, '/api/students*');
    invalidateCache(schoolId, '/api/enrollments*');
    invalidateCache(schoolId, '/api/fees*');
    invalidateCache(schoolId, '/api/accountant*');
    invalidateCache(schoolId, '/api/dashboard*');
    res.ok(result, 'Student admitted successfully.');

  } catch (err) {
    if (err.capacityWarning) {
      return res.fail(err.message, [{ capacityWarning: true }], 409);
    }
    next(err);
  }
};

// ── POST /api/applications/:id/email ─────────────────────────────────────────
exports.sendEmail = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { subject, message } = req.body;
    const schoolId = req.user.school_id;

    if (!subject || !message) {
      return res.fail('Subject and message are required.', [], 422);
    }

    const [[application]] = await sequelize.query(`
      SELECT reference_no, student_data FROM applications WHERE id = :id AND school_id = :schoolId;
    `, { replacements: { id, schoolId } });

    if (!application) return res.fail('Application not found.', [], 404);

    const email = application.student_data.email || application.student_data.father_email || application.student_data.mother_email;
    if (!email) {
      return res.fail('No email address is available on this application.', [], 422);
    }
    const name = `${application.student_data.first_name} ${application.student_data.last_name}`;

    const mailer = require('../utils/mailer');
    const safeName = escapeHtml(name);
    const safeMessage = escapeHtml(message);
    const safeSchoolName = escapeHtml(req.user.school_name || 'The School');

    await mailer.sendEmail({
      to: email,
      subject: `[${application.reference_no}] ${subject}`,
      text: `Dear ${name},\n\n${message}\n\nRegards,\nAdmissions Team\n${req.user.school_name || 'The School'}`,
      html: `
        <div style="font-family: sans-serif; padding: 20px; color: #333;">
          <h2 style="color: #4f46e5;">Admission Update</h2>
          <p>Dear <strong>${safeName}</strong>,</p>
          <p style="white-space: pre-wrap; line-height: 1.6;">${safeMessage}</p>
          <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;" />
          <p style="font-size: 12px; color: #666;">
            Reference: ${application.reference_no}<br>
            Please do not reply to this automated email.
          </p>
        </div>
      `
    });

    res.ok(null, 'Email sent successfully.');
  } catch (err) { next(err); }
};
