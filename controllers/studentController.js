'use strict';

const sequelize        = require('../config/database');
const redis            = require('../config/redis');
const bcrypt           = require('bcryptjs');
const auditLogger      = require('../utils/auditLogger');
const profileVersioning = require('../utils/profileVersioning');
const { generateStudentPassword } = require('../utils/studentCredentials');
const { invalidateCache } = require('../middlewares/cache');
const { getAttendancePercent } = require('../utils/attendanceCalculator');
const { writeAuditLog } = require('../utils/writeAuditLog');
const { syncInvoicesForEnrollment } = require('../utils/feeManager');
const fs = require('fs');

function cleanupUploadedFiles(req) {
  if (req.file && req.file.path) {
    fs.unlink(req.file.path, (e) => {
      if (e) console.error('[Cleanup] Failed to delete orphaned file:', req.file.path, e.message);
    });
  }
  if (req.files) {
    if (Array.isArray(req.files)) {
      for (const file of req.files) {
        if (file.path) {
          fs.unlink(file.path, (e) => {
            if (e) console.error('[Cleanup] Failed to delete orphaned file:', file.path, e.message);
          });
        }
      }
    } else {
      for (const fileArr of Object.values(req.files)) {
        if (Array.isArray(fileArr)) {
          for (const file of fileArr) {
            if (file.path) {
              fs.unlink(file.path, (e) => {
                if (e) console.error('[Cleanup] Failed to delete orphaned file:', file.path, e.message);
              });
            }
          }
        }
      }
    }
  }
}


// ── GET /api/students ────────────────────────────────────────────────────────
exports.list = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const {
      search = '',
      class_id = '',
      section_id = '',
      session_id = '',
      status = '',
      gender = '',
      page = 1,
      perPage = 20,
    } = req.query;

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.max(parseInt(perPage, 10) || 20, 1);
    const offset = (pageNum - 1) * limitNum;

    const [classColumns] = await sequelize.query(`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_name = 'classes';
    `);
    const hasDisplayName = classColumns.some(col => col.column_name === 'display_name');
    const classLabelSelect = hasDisplayName
      ? `COALESCE(NULLIF(c.display_name, ''), c.name)`
      : 'c.name';

    let statusFilter = '';
    if (status === 'active') {
      statusFilter = "AND s.status = 'active' AND s.is_active = true";
    } else if (status === 'suspended') {
      statusFilter = "AND s.status = 'active' AND s.is_active = false";
    } else if (status === 'left') {
      statusFilter = "AND s.status = 'left'";
    } else if (status === 'graduated') {
      statusFilter = "AND s.status = 'graduated'";
    }

    const cleanSearch = typeof search === 'string' ? search.trim() : '';

    const replacements = {
      schoolId,
      search: `%${cleanSearch}%`,
      class_id: class_id || null,
      section_id: section_id || null,
      session_id: session_id || null,
      gender: gender || null,
      limit: limitNum,
      offset,
    };

    const whereClause = `
      s.school_id = :schoolId
      AND s.is_deleted = false
      AND (
        :search = '%%'
        OR s.first_name ILIKE :search
        OR s.last_name ILIKE :search
        OR s.admission_no ILIKE :search
        OR CONCAT(s.first_name, ' ', s.last_name) ILIKE :search
        OR p.phone ILIKE :search
        OR p.father_phone ILIKE :search
        OR p.mother_phone ILIKE :search
        OR p.guardian_phone ILIKE :search
        OR p.emergency_contact ILIKE :search
      )
      AND (
        (:class_id IS NULL AND :section_id IS NULL AND :session_id IS NULL)
        OR e.id IS NOT NULL
      )
      ${statusFilter}
      AND (:gender IS NULL OR s.gender = :gender)
    `;

    const [[{ total }]] = await sequelize.query(`
      SELECT COUNT(DISTINCT s.id)::int AS total
      FROM students s
      LEFT JOIN student_profiles p ON p.student_id = s.id AND p.is_current = true
      LEFT JOIN LATERAL (
        SELECT
          en.id,
          en.class_id,
          en.section_id,
          en.session_id
        FROM enrollments en
        WHERE en.student_id = s.id
          AND (:class_id IS NULL OR en.class_id = CAST(:class_id AS INTEGER))
          AND (:section_id IS NULL OR en.section_id = CAST(:section_id AS INTEGER))
          AND (:session_id IS NULL OR en.session_id = CAST(:session_id AS INTEGER))
        ORDER BY CASE WHEN en.status = 'active' THEN 0 ELSE 1 END, en.joined_date DESC, en.id DESC
        LIMIT 1
      ) e ON true
      WHERE ${whereClause};
    `, { replacements });

    const [students] = await sequelize.query(`
      SELECT
        s.id,
        s.admission_no,
        s.first_name,
        s.last_name,
        s.date_of_birth,
        s.gender,
        s.status,
        s.is_active,
        s.is_deleted,
        p.photo_path,
        p.phone,
        p.father_name,
        p.father_phone,
        p.mother_name,
        p.mother_phone,
        p.guardian_name,
        p.guardian_phone,
        p.emergency_contact,
        e.id AS enrollment_id,
        e.class_id,
        e.section_id,
        e.session_id,
        e.stream,
        e.roll_number,
        e.joined_date,
        e.enrollment_status,
        e.class_name AS class,
        e.section_name AS section,
        e.session_name AS session
      FROM students s
      LEFT JOIN student_profiles p ON p.student_id = s.id AND p.is_current = true
      LEFT JOIN LATERAL (
        SELECT
          en.id,
          en.class_id,
          en.section_id,
          en.session_id,
          en.stream,
          en.roll_number,
          en.joined_date,
          en.status AS enrollment_status,
          ${classLabelSelect} AS class_name,
          sec.name AS section_name,
          sess.name AS session_name
        FROM enrollments en
        LEFT JOIN classes c ON c.id = en.class_id
        LEFT JOIN sections sec ON sec.id = en.section_id
        LEFT JOIN sessions sess ON sess.id = en.session_id
        WHERE en.student_id = s.id
          AND (:class_id IS NULL OR en.class_id = CAST(:class_id AS INTEGER))
          AND (:section_id IS NULL OR en.section_id = CAST(:section_id AS INTEGER))
          AND (:session_id IS NULL OR en.session_id = CAST(:session_id AS INTEGER))
        ORDER BY CASE WHEN en.status = 'active' THEN 0 ELSE 1 END, en.joined_date DESC, en.id DESC
        LIMIT 1
      ) e ON true
      WHERE ${whereClause}
      ORDER BY s.created_at DESC
      LIMIT :limit OFFSET :offset;
    `, { replacements });

    const formatted = await Promise.all(students.map(async (student) => {
      let is_online = false;
      if (redis.status === 'ready') {
        const key = `online:${schoolId}:student:${student.id}`;
        const val = await redis.get(key);
        is_online = val === '1';
      }

      return {
        id: student.id,
        admission_no: student.admission_no,
        first_name: student.first_name,
        last_name: student.last_name,
        date_of_birth: student.date_of_birth,
        gender: student.gender,
        status: student.status,
        is_active: student.is_active,
        is_deleted: student.is_deleted,
        photo_path: student.photo_path,
        phone: student.phone || null,
        father_name: student.father_name || null,
        father_phone: student.father_phone || null,
        mother_name: student.mother_name || null,
        mother_phone: student.mother_phone || null,
        guardian_name: student.guardian_name || null,
        guardian_phone: student.guardian_phone || null,
        emergency_contact: student.emergency_contact || null,
        is_online,
        enrollment_id: student.enrollment_id || null,
        roll_number: student.roll_number || null,
        current_enrollment: student.enrollment_id
          ? {
              id: student.enrollment_id,
              class_id: student.class_id,
              section_id: student.section_id,
              session_id: student.session_id,
              class: student.class,
              section: student.section,
              session: student.session,
              stream: student.stream,
              roll_number: student.roll_number,
              joined_date: student.joined_date,
              status: student.enrollment_status,
            }
          : null,
      };
    }));

    res.ok({
      students: formatted,
      meta: {
        page: pageNum,
        perPage: limitNum,
        total,
        totalPages: Math.max(Math.ceil(total / limitNum), 1),
      },
    }, `${formatted.length} student(s) found.`);
  } catch (err) { next(err); }
};

// ── POST /api/students ────────────────────────────────────────────────────────
exports.admit = async (req, res, next) => {
  try {
    let {
      admission_no, first_name, last_name, date_of_birth, gender, aadhar_no,
      profile, password, parent_password
    } = req.body;
    
    // If multipart/form-data used, profile might be a JSON string
    if (typeof profile === 'string') {
      try { profile = JSON.parse(profile); } catch (e) { /* ignore */ }
    }

    // Required documents are now optional as requested
    const photoFile = req.files?.photo?.[0];
    const birthCertFile = req.files?.birth_certificate?.[0];

    // Server-side validation (mirrors frontend Zod rules)
    if (!first_name?.trim() || first_name.trim().length < 2) {
      cleanupUploadedFiles(req);
      return res.fail('First name must be at least 2 characters.', [], 422);
    }
    if (!last_name?.trim()) {
      cleanupUploadedFiles(req);
      return res.fail('Last name is required.', [], 422);
    }
    if (!date_of_birth || new Date(date_of_birth) >= new Date()) {
      cleanupUploadedFiles(req);
      return res.fail('Date of birth must be in the past.', [], 422);
    }
    if (!['male', 'female', 'other'].includes(gender)) {
      cleanupUploadedFiles(req);
      return res.fail('Gender must be male, female, or other.', [], 422);
    }
    if (!admission_no?.trim()) {
      cleanupUploadedFiles(req);
      return res.fail('Admission number is required.', [], 422);
    }
    if (!/^[a-zA-Z0-9\-_]+$/.test(admission_no.trim())) {
      cleanupUploadedFiles(req);
      return res.fail('Admission number contains invalid characters.', [], 422);
    }
    if (aadhar_no && !/^\d{12}$/.test(aadhar_no)) {
      cleanupUploadedFiles(req);
      return res.fail('Aadhaar number must be exactly 12 digits.', [], 422);
    }

    // Validate emergency contact, father's phone, and other phone numbers
    const emergencyContact = profile?.emergency_contact;
    if (!emergencyContact?.trim()) {
      cleanupUploadedFiles(req);
      return res.fail('Emergency contact is required.', [], 422);
    }
    if (!/^[6-9]\d{9}$/.test(emergencyContact.trim())) {
      cleanupUploadedFiles(req);
      return res.fail('Emergency contact is invalid — enter a valid 10-digit mobile number starting with 6, 7, 8, or 9.', [], 422);
    }

    const fatherName = profile?.father_name?.trim();
    const fatherPhone = profile?.father_phone?.trim();
    const guardianName = profile?.guardian_name?.trim();
    const guardianRelation = profile?.guardian_relation?.trim();
    const guardianPhone = profile?.guardian_phone?.trim();
    const guardianEmail = profile?.guardian_email?.trim();

    const hasFather = fatherName && fatherPhone && /^[6-9]\d{9}$/.test(fatherPhone);
    const hasGuardian = guardianName && guardianRelation && guardianPhone && /^[6-9]\d{9}$/.test(guardianPhone) && guardianEmail;

    if (!hasFather && !hasGuardian) {
      cleanupUploadedFiles(req);
      return res.fail("Either Father's details (Name, Phone) or Guardian's details (Name, Relation, Phone, Email) must be fully provided and valid.", [], 422);
    }

    if (fatherPhone && !/^[6-9]\d{9}$/.test(fatherPhone)) {
      cleanupUploadedFiles(req);
      return res.fail("Father's phone must be a valid 10-digit mobile number starting with 6, 7, 8, or 9.", [], 422);
    }
    if (guardianPhone && !/^[6-9]\d{9}$/.test(guardianPhone)) {
      cleanupUploadedFiles(req);
      return res.fail("Guardian's phone must be a valid 10-digit mobile number starting with 6, 7, 8, or 9.", [], 422);
    }

    const motherPhone = profile?.mother_phone?.trim();
    if (motherPhone && !/^[6-9]\d{9}$/.test(motherPhone)) {
      cleanupUploadedFiles(req);
      return res.fail("Mother's phone is invalid — enter a valid 10-digit mobile number starting with 6, 7, 8, or 9.", [], 422);
    }

    const phoneFields = ['phone'];
    for (const field of phoneFields) {
      const val = profile?.[field];
      if (val && val.trim() !== '' && !/^[6-9]\d{9}$/.test(val.trim())) {
        cleanupUploadedFiles(req);
        return res.fail(`${field.replace('_', ' ')} is invalid — enter a valid 10-digit mobile number starting with 6, 7, 8, or 9.`, [], 422);
      }
    }

    // Prevent student email and parent email being identical
    const studentEmail = profile?.email?.trim().toLowerCase();
    const parentEmailCheck = (profile?.parent_email || profile?.guardian_email || profile?.father_email || profile?.mother_email)?.trim().toLowerCase();
    if (studentEmail && parentEmailCheck && studentEmail === parentEmailCheck) {
      cleanupUploadedFiles(req);
      return res.fail('Student email and parent email cannot be the same address.', [], 422);
    }

    const schoolId = req.user.school_id;
    const parentEmail = parentEmailCheck;
    const parentName = profile?.father_name || profile?.guardian_name || profile?.mother_name || `${last_name} Family`;
    const parentPhone = profile?.father_phone || profile?.guardian_phone || profile?.mother_phone || profile?.phone;

    if (!parentEmail) {
      cleanupUploadedFiles(req);
      return res.fail('Parent email is required for account creation.', [], 422);
    }

    if (password && password.length < 8) {
      cleanupUploadedFiles(req);
      return res.fail('Student password must be at least 8 characters long.', [], 422);
    }
    if (parent_password && parent_password.length < 8) {
      cleanupUploadedFiles(req);
      return res.fail('Parent password must be at least 8 characters long.', [], 422);
    }

    const generatedPassword = password || generateStudentPassword();
    const studentHash = await bcrypt.hash(generatedPassword, 12);
    
    const generatedParentPassword = parent_password || generateStudentPassword();
    const parentHash = await bcrypt.hash(generatedParentPassword, 12);

    const result = await sequelize.transaction(async (t) => {
      // 1. Check Student Unique Constraints
      const [[existing]] = await sequelize.query(`
        SELECT id FROM students WHERE school_id = :schoolId AND admission_no = :admission_no LIMIT 1;
      `, { replacements: { schoolId, admission_no }, transaction: t });

      if (existing) throw Object.assign(new Error('Admission number already exists.'), { status: 409 });

      // Uniqueness checks for multiple fields
      const uniqueFieldsToCheck = [
        { field: 'aadhar_no', label: 'Aadhar Card No.', table: 'students', isProfile: false },
        { field: 'phone', label: 'Student Phone Number', table: 'student_profiles', isProfile: true },
        { field: 'email', label: 'Student email', table: 'student_profiles', isProfile: true },
      ];

      for (const item of uniqueFieldsToCheck) {
        let val;
        if (item.isProfile) {
          val = profile?.[item.field];
        } else {
          if (item.field === 'aadhar_no') val = aadhar_no;
        }

        if (val && String(val).trim() !== '') {
          const cleanVal = String(val).trim();
          let conflictFound = false;

          if (item.isProfile) {
            const query = `
              SELECT sp.id 
              FROM student_profiles sp
              JOIN students s ON s.id = sp.student_id
              WHERE s.school_id = :schoolId
                AND s.is_deleted = false
                AND sp.is_current = true
                AND ${item.field === 'email' || item.field === 'parent_email' || item.field === 'mother_email' ? `LOWER(sp.${item.field}) = LOWER(:val)` : `sp.${item.field} = :val`}
              LIMIT 1;
            `;
            const [[conflict]] = await sequelize.query(query, { replacements: { schoolId, val: cleanVal }, transaction: t });
            if (conflict) conflictFound = true;
          } else {
            const query = `
              SELECT id 
              FROM students 
              WHERE school_id = :schoolId 
                AND is_deleted = false 
                AND ${item.field} = :val
              LIMIT 1;
            `;
            const [[conflict]] = await sequelize.query(query, { replacements: { schoolId, val: cleanVal }, transaction: t });
            if (conflict) conflictFound = true;
          }

          if (conflictFound) {
            throw Object.assign(new Error(`${item.label} already exists.`), { status: 409 });
          }
        }
      }

      // 2. Handle Parent User Account
      let parentUserId;
      let parentAccountCreated = false;
      const [[existingParentUser]] = await sequelize.query(`
        SELECT id, role FROM users WHERE email = :email AND school_id = :schoolId LIMIT 1;
      `, { replacements: { email: parentEmail, schoolId }, transaction: t });

      if (existingParentUser) {
        if (existingParentUser.role !== 'parent') {
          throw Object.assign(new Error('This email is already used by a staff account and cannot be used as a parent login.'), { status: 422 });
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

      // 3. Handle Family Record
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

      // 4. Create Student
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
        RETURNING id, admission_no, first_name, last_name, date_of_birth, gender, aadhar_no, status;
      `, {
        replacements: {
          schoolId, familyId, admission_no, first_name, last_name, 
          date_of_birth, gender, aadhar_no, studentHash,
        },
        transaction: t,
      });

      // 5. Save Documents if any
      let uploadedPhotoPath = null;
      if (req.files && Object.keys(req.files).length > 0) {
        for (const [fieldname, fileArr] of Object.entries(req.files)) {
          const file = fileArr[0];
          const filePath = file.path.replace(/\\/g, '/');
          
          if (fieldname === 'photo') {
            uploadedPhotoPath = filePath;
          }

          await sequelize.query(`
            INSERT INTO student_documents (
              student_id, name, document_type, file_path, file_type, file_size, uploaded_by, created_at, updated_at
            )
            VALUES (
              :student_id, :name, :document_type, :file_path, :file_type, :file_size, :uploaded_by, NOW(), NOW()
            )
          `, {
            replacements: {
              student_id: student.id,
              name: file.originalname,
              document_type: fieldname,
              file_path: filePath,
              file_type: file.mimetype,
              file_size: file.size,
              uploaded_by: req.user.id
            },
            transaction: t
          });
        }
      }

      // 6. Create initial profile version
      if (profile) {
        await profileVersioning.create({
          studentId    : student.id,
          data         : { 
            ...profile, 
            email: studentEmail,
            parent_email: parentEmail,
            photo_path: uploadedPhotoPath 
          },
          changedBy    : req.user.id,
          changeReason : 'Initial profile created on admission',
          transaction  : t
        });
      }

      // 7. Record admission in audit logs
      await writeAuditLog(sequelize, {
        tableName  : 'students',
        recordId   : student.id,
        schoolId,
        changes    : [
          { field: 'admission_no', oldValue: null, newValue: student.admission_no },
          { field: 'status', oldValue: null, newValue: student.status || 'active' },
        ],
        changedBy  : req.user.id,
        reason     : `Student admitted: ${student.first_name} ${student.last_name} (${student.admission_no})`,
        ipAddress  : req.ip,
        deviceInfo : req.headers['user-agent'],
      }, t);

      return { student, parentAccountCreated, generatedParentPassword, parentEmail };
    });

    // Invalidate student list cache (before response)
    invalidateCache(schoolId, '/api/students*');
    invalidateCache(schoolId, '/api/dashboard*');

    res.ok({
      ...result.student,
      login_credentials: {
        student: {
          email: studentEmail,
          admission_no,
          password: generatedPassword,
        },
        parent: {
          email: result.parentEmail,
          password: result.parentAccountCreated ? result.generatedParentPassword : null,
          is_new_account: result.parentAccountCreated
        }
      },
    }, 'Student admitted and parent account linked/created successfully.', 201);
  } catch (err) {
    cleanupUploadedFiles(req);
    next(err);
  }
};

// ── GET /api/students/:id ─────────────────────────────────────────────────────
exports.getBulkIdCardsData = async (req, res, next) => {
  try {
    const { class_id, section_id, session_id } = req.query;
    const schoolId = req.user.school_id;

    if (!class_id || !session_id) {
      return res.fail('class_id and session_id are required.');
    }

    const [students] = await sequelize.query(`
      SELECT 
        s.id, s.admission_no, s.first_name, s.last_name, s.date_of_birth, s.gender,
        sp.photo_path AS photo_url,
        sp.blood_group,
        sp.father_name,
        sp.guardian_name,
        COALESCE(NULLIF(sp.emergency_contact, ''), NULLIF(sp.father_phone, ''), NULLIF(sp.phone, '')) AS emergency_contact,
        e.roll_number,
        c.name AS class_name,
        c.stream AS class_stream,
        sec.name AS section_name,
        sess.name AS session_name,
        sch.name AS school_name, sch.branch_name, sch.logo_url, sch.address AS school_address,
        sch.phone AS school_phone, sch.principal_name
      FROM students s
      LEFT JOIN student_profiles sp ON sp.student_id = s.id AND sp.is_current = true
      JOIN enrollments e ON e.student_id = s.id
      JOIN classes c ON c.id = e.class_id
      LEFT JOIN sections sec ON sec.id = e.section_id
      JOIN sessions sess ON sess.id = e.session_id
      JOIN schools sch ON sch.id = s.school_id
      WHERE s.school_id = :schoolId 
        AND s.is_deleted = false 
        AND s.is_active = true
        AND e.class_id = :class_id
        AND (:section_id IS NULL OR e.section_id = :section_id)
        AND e.session_id = :session_id
        AND e.status = 'active'
      ORDER BY
        sec.name ASC,
        COALESCE(NULLIF(REGEXP_REPLACE(e.roll_number, '\\D', '', 'g'), ''), '999999')::integer ASC,
        e.roll_number ASC,
        s.first_name ASC;
    `, { 
      replacements: { 
        schoolId, 
        class_id: parseInt(class_id), 
        section_id: section_id ? parseInt(section_id) : null,
        session_id: parseInt(session_id)
      } 
    });

    res.ok(students);
  } catch (err) { next(err); }
};

exports.getTcData = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    const [[data]] = await sequelize.query(`
      SELECT
        s.id, s.admission_no, s.first_name, s.last_name, s.date_of_birth, s.gender, s.status AS student_status,
        s.left_date, s.leaving_reason, s.leaving_remarks,
        sp.father_name, sp.mother_name,
        e.roll_number, e.joined_date, e.left_date AS enrollment_left_date, e.joining_type, e.leaving_type, e.status AS enrollment_status,
        c.name AS class_name,
        sec.name AS section_name,
        sess.name AS session_name,
        sch.name AS school_name, sch.logo_url, sch.address AS school_address, sch.phone AS school_phone, sch.email AS school_email, sch.principal_name
      FROM students s
      LEFT JOIN student_profiles sp ON sp.student_id = s.id AND sp.is_current = true
      JOIN enrollments e ON e.student_id = s.id
      JOIN classes c ON c.id = e.class_id
      LEFT JOIN sections sec ON sec.id = e.section_id
      JOIN sessions sess ON sess.id = e.session_id
      JOIN schools sch ON sch.id = s.school_id
      WHERE s.id = :id AND s.school_id = :schoolId AND s.is_deleted = false
      ORDER BY e.joined_date DESC
      LIMIT 1;
    `, { replacements: { id, schoolId } });

    if (!data) return res.fail('Student or Enrollment record not found.', [], 404);

    if (!['left', 'graduated'].includes(data.student_status)) {
      return res.fail('Transfer Certificate is only available for students who have left or graduated.', [], 400);
    }

    // Format for PDF compatibility
    const formattedData = {
      certificate_no: `TC-${data.admission_no}`,
      issued_date: new Date().toISOString(),
      status: 'active',
      school: {
        name: data.school_name,
        logo_url: data.logo_url,
        address: data.school_address,
        phone: data.school_phone,
        email: data.school_email,
        principal_name: data.principal_name
      },
      recipient: {
        name: `${data.first_name} ${data.last_name}`,
        father_name: data.father_name || 'N/A',
        admission_no: data.admission_no,
        class_name: data.class_name
      },
      extra_data: {
        leaving_date: data.left_date || data.enrollment_left_date || new Date().toISOString(),
        reason: data.leaving_reason || data.leaving_type || 'Completion of Studies',
        last_class: data.class_name,
        conduct: 'Good'
      }
    };

    res.ok(formattedData);
  } catch (err) { next(err); }
};

exports.getIdCardData = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    const [[data]] = await sequelize.query(`
      SELECT
        s.id, s.admission_no, s.first_name, s.last_name, s.date_of_birth, s.gender,
        sp.photo_path AS photo_url,
        sp.blood_group,
        sp.father_name,
        sp.guardian_name,
        COALESCE(NULLIF(sp.emergency_contact, ''), NULLIF(sp.father_phone, ''), NULLIF(sp.phone, '')) AS emergency_contact,
        e.roll_number,
        c.name AS class_name,
        c.stream AS class_stream,
        sec.name AS section_name,
        sess.name AS session_name,
        sch.name AS school_name, sch.branch_name, sch.logo_url, sch.address AS school_address,
        sch.phone AS school_phone, sch.principal_name
      FROM students s
      LEFT JOIN student_profiles sp ON sp.student_id = s.id AND sp.is_current = true
      LEFT JOIN enrollments e ON e.student_id = s.id AND e.status = 'active'
      LEFT JOIN classes c ON c.id = e.class_id
      LEFT JOIN sections sec ON sec.id = e.section_id
      LEFT JOIN sessions sess ON sess.id = e.session_id
      JOIN schools sch ON sch.id = s.school_id
      WHERE s.id = :id AND s.school_id = :schoolId AND s.is_deleted = false
      LIMIT 1;
    `, { replacements: { id, schoolId } });
    if (!data) return res.fail('Student not found.', [], 404);

    res.ok(data);
  } catch (err) { next(err); }
};

// ── Bulk Import Endpoints ──────────────────────────────────────────────────

// ── Bulk Import Helpers ───────────────────────────────────────────────────
const BULK_CASTE_VALUES = ['Gen', 'OBC', 'SC', 'ST'];
const BULK_BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-', 'unknown'];
const BULK_MEDIA = ['English', 'Assamese'];

function normalizeCasteValue(val) {
  if (!val) return null;
  const trimmed = String(val).trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase() === 'general') return 'Gen';
  const match = BULK_CASTE_VALUES.find((c) => c.toLowerCase() === trimmed.toLowerCase());
  return match || null;
}

async function buildClassSectionLookup(schoolId, sessionId = null) {
  const [classes] = await sequelize.query(
    `SELECT id, name, display_name, stream FROM classes WHERE school_id = :schoolId AND is_deleted = false ORDER BY order_number ASC`,
    { replacements: { schoolId } }
  );

  const [sections] = await sequelize.query(`
    SELECT
      s.id,
      s.name,
      s.class_id,
      s.capacity,
      COUNT(e.id) FILTER (WHERE e.status = 'active' ${sessionId ? 'AND e.session_id = :sessionId' : ''})::int AS enrolled_count
    FROM sections s
    JOIN classes c ON c.id = s.class_id
    LEFT JOIN enrollments e ON e.section_id = s.id
    WHERE c.school_id = :schoolId AND s.is_deleted = false
    GROUP BY s.id;
  `, { replacements: { schoolId, sessionId } });

  const sectionsByClassId = new Map();
  sections.forEach((sec) => {
    if (!sectionsByClassId.has(sec.class_id)) sectionsByClassId.set(sec.class_id, []);
    sectionsByClassId.get(sec.class_id).push(sec);
  });

  return { classes, sectionsByClassId };
}

function resolveClassAndSection(lookup, rawClass, rawStream, rawSection) {
  const clsInput = (rawClass || '').trim().toLowerCase();
  const streamInput = (rawStream || '').trim().toLowerCase();
  const secInput = (rawSection || '').trim().toLowerCase();

  if (!clsInput) return { error: 'Admission class is required' };

  // 1. Exact display_name match (e.g. "Class 11 (Science)")
  let matched = lookup.classes.filter(
    (c) => c.display_name && c.display_name.trim().toLowerCase() === clsInput
  );

  // 2. Name match (optionally narrowed by stream)
  if (matched.length === 0) {
    const byName = lookup.classes.filter((c) => c.name.trim().toLowerCase() === clsInput);
    if (streamInput) {
      matched = byName.filter((c) => (c.stream || 'regular').toLowerCase() === streamInput);
      if (matched.length === 0 && byName.length > 0) {
        const available = byName.map((c) => c.stream || 'regular').join(', ');
        return { error: `Stream "${rawStream}" not found for "${rawClass}" (available: ${available})` };
      }
    } else {
      matched = byName;
    }
  } else if (streamInput) {
    matched = matched.filter((c) => (c.stream || 'regular').toLowerCase() === streamInput);
  }

  if (matched.length === 0) {
    return { error: `Class "${rawClass}" not found` };
  }
  if (matched.length > 1) {
    const streams = matched.map((c) => c.stream || 'regular').join(', ');
    return { error: `Multiple streams exist for "${rawClass}" (${streams}) — specify the stream column or use e.g. "${matched[0].display_name || `${matched[0].name} (${matched[0].stream})`}"` };
  }

  const cls = matched[0];
  if (!secInput) return { cls, error: 'Section is required' };

  const classSections = lookup.sectionsByClassId.get(cls.id) || [];
  const section = classSections.find((s) => s.name.trim().toLowerCase() === secInput);
  if (!section) {
    return { cls, error: `Section "${rawSection}" not found in class "${cls.display_name || cls.name}"` };
  }

  return { cls, section };
}

// ── GET /api/students/import/template ─────────────────────────────────────
exports.downloadAdmissionTemplate = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const [streams] = await sequelize.query(
      `SELECT name FROM streams WHERE school_id = :schoolId ORDER BY id ASC`,
      { replacements: { schoolId } }
    );
    const streamNames = streams.length > 0
      ? streams.map((s) => s.name)
      : ['regular', 'arts', 'commerce', 'science'];

    return res.ok({
      columns: [
        { key: 'first_name',      label: 'First Name *',      example: 'Rahul' },
        { key: 'last_name',       label: 'Last Name *',       example: 'Sharma' },
        { key: 'date_of_birth',   label: 'DOB (YYYY-MM-DD) *', example: '2015-05-15' },
        { key: 'gender',          label: 'Gender *',          example: 'male' },
        { key: 'aadhar_no',       label: 'Aadhar No',         example: '123456789012' },
        { key: 'admission_class', label: 'Admission Class *', example: 'Class 1' },
        { key: 'stream',          label: 'Stream',            example: 'regular' },
        { key: 'section',         label: 'Section *',         example: 'A' },
        { key: 'admission_date',  label: 'Admission Date *',  example: '2026-04-01' },
        { key: 'admission_no',    label: 'Admission No',      example: 'ADM-2026-0001' },
        { key: 'father_name',     label: 'Father Name *',     example: 'Vijay Sharma' },
        { key: 'father_phone',    label: 'Father Phone *',    example: '9876543210' },
        { key: 'parent_email',    label: 'Father Email (Parent Login) *', example: 'vijay@email.com' },
        { key: 'mother_name',     label: 'Mother Name',       example: 'Anjali Sharma' },
        { key: 'mother_email',    label: 'Mother Email',      example: 'anjali@email.com' },
        { key: 'guardian_phone',  label: 'Guardian Phone',    example: '9876543211' },
        { key: 'guardian_email',  label: 'Guardian Email',    example: 'guardian@email.com' },
        { key: 'phone',           label: 'Student Phone',     example: '9876543212' },
        { key: 'email',           label: 'Student Email',     example: 'rahul@email.com' },
        { key: 'address',         label: 'Address',           example: '123 Main St, Jorhat' },
        { key: 'blood_group',     label: 'Blood Group',       example: 'O+' },
        { key: 'religion',        label: 'Religion',          example: 'Hinduism' },
        { key: 'caste',           label: 'Caste',             example: 'Gen' },
        { key: 'medium',          label: 'Medium',            example: 'English' },
        { key: 'is_hostel',       label: 'Hostel Required (Yes/No)', example: 'No' },
        { key: 'distance_km',     label: 'Distance from School (km)', example: '2.5' },
        { key: 'prev_attendance_days', label: 'Prev. Year Attendance (Days)', example: '180' },
      ],
      valid_values: {
        gender: ['male', 'female', 'other'],
        stream: streamNames,
        blood_group: BULK_BLOOD_GROUPS,
        caste: BULK_CASTE_VALUES,
        medium: BULK_MEDIA,
      },
      notes: [
        'Fields marked * are required.',
        'Admission No will be auto-generated if left blank (ADM-YEAR-XXXX).',
        'For classes with streams (e.g. Class 11, Class 12), set stream (arts/science/commerce) or use the display name like "Class 11 (Science)".',
        'Admission Date (YYYY-MM-DD) will be used as the student\'s joined date.',
        'Father Email (Parent Login) will be used to create or link the parent login account.',
      ],
    });
  } catch (err) { next(err); }
};

// ── POST /api/students/import/preview ─────────────────────────────────────
exports.previewAdmission = async (req, res, next) => {
  try {
    const { rows = [] } = req.body;
    const schoolId = req.user.school_id;

    const results = [];
    const admissionNumbers = new Set();
    const aadharsInFile = new Set();
    const phonesInFile = new Set();
    const emailsInFile = new Set();
    const pendingPerSection = new Map();

    const [[session]] = await sequelize.query(
      `SELECT id FROM sessions WHERE school_id = :schoolId AND is_current = true LIMIT 1`,
      { replacements: { schoolId } }
    );
    const lookup = await buildClassSectionLookup(schoolId, session?.id || null);

    // Preload existing unique values in one batch per table
    const [existingStudents] = await sequelize.query(
      `SELECT admission_no, aadhar_no FROM students WHERE school_id = :schoolId AND is_deleted = false`,
      { replacements: { schoolId } }
    );
    const dbAdmSet = new Set(existingStudents.map((s) => s.admission_no).filter(Boolean));
    const dbAadharSet = new Set(existingStudents.map((s) => s.aadhar_no).filter(Boolean));

    const [existingProfiles] = await sequelize.query(`
      SELECT sp.phone, LOWER(sp.email) AS email
      FROM student_profiles sp
      JOIN students s ON s.id = sp.student_id
      WHERE s.school_id = :schoolId AND s.is_deleted = false AND sp.is_current = true
    `, { replacements: { schoolId } });
    const dbPhoneSet = new Set(existingProfiles.map((p) => p.phone).filter(Boolean));
    const dbEmailSet = new Set(existingProfiles.map((p) => p.email).filter(Boolean));

    const [existingUsers] = await sequelize.query(
      `SELECT LOWER(email) AS email, role FROM users WHERE school_id = :schoolId`,
      { replacements: { schoolId } }
    );
    const userRoleByEmail = new Map(existingUsers.map((u) => [u.email, u.role]));

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] || {};
      const rowNum = i + 1;
      const errors = [];

      if (!row.first_name?.trim()) errors.push('First name is required');
      if (!row.last_name?.trim()) errors.push('Last name is required');
      if (!row.date_of_birth) errors.push('Date of birth is required');
      else if (isNaN(Date.parse(row.date_of_birth))) errors.push('Invalid date of birth format (YYYY-MM-DD)');

      if (!row.gender?.trim()) errors.push('Gender is required');
      else if (!['male', 'female', 'other'].includes(row.gender.trim().toLowerCase())) {
        errors.push('Invalid gender. Use male, female, or other');
      }

      const resolved = resolveClassAndSection(lookup, row.admission_class, row.stream, row.section);
      if (resolved.error) {
        errors.push(resolved.error);
      } else if (resolved.section) {
        const secId = resolved.section.id;
        const used = (resolved.section.enrolled_count || 0) + (pendingPerSection.get(secId) || 0);
        if (resolved.section.capacity && used >= resolved.section.capacity) {
          errors.push(`Section "${resolved.section.name}" in "${resolved.cls.display_name || resolved.cls.name}" is at full capacity (${resolved.section.capacity})`);
        }
      }

      if (!row.admission_date) errors.push('Admission date is required');
      else if (isNaN(Date.parse(row.admission_date))) errors.push('Invalid admission date format (YYYY-MM-DD)');

      if (!row.father_name?.trim()) errors.push('Father name is required');
      if (!row.father_phone?.trim()) errors.push('Father phone is required');

      const parentEmail = row.parent_email?.trim().toLowerCase() || '';
      if (!parentEmail) errors.push('Father email (Parent Login) is required');
      else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parentEmail)) {
        errors.push('Invalid father email format');
      } else {
        const existingRole = userRoleByEmail.get(parentEmail);
        if (existingRole && existingRole !== 'parent') {
          errors.push(`Parent email belongs to an existing ${existingRole} account`);
        }
      }

      const studentEmail = row.email?.trim().toLowerCase() || '';
      if (studentEmail) {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(studentEmail)) {
          errors.push('Invalid student email format');
        } else if (parentEmail && studentEmail === parentEmail) {
          errors.push('Student email and parent email cannot be identical');
        } else if (emailsInFile.has(studentEmail) || dbEmailSet.has(studentEmail)) {
          errors.push('Student email already exists');
        } else {
          emailsInFile.add(studentEmail);
        }
      }

      const studentPhone = row.phone?.trim() || '';
      if (studentPhone) {
        if (phonesInFile.has(studentPhone) || dbPhoneSet.has(studentPhone)) {
          errors.push('Student phone already exists');
        } else {
          phonesInFile.add(studentPhone);
        }
      }

      const aadhar = row.aadhar_no?.trim() || '';
      if (aadhar) {
        if (aadharsInFile.has(aadhar) || dbAadharSet.has(aadhar)) {
          errors.push('Aadhaar number already exists');
        } else {
          aadharsInFile.add(aadhar);
        }
      }

      if (row.blood_group?.trim() && !BULK_BLOOD_GROUPS.includes(row.blood_group.trim())) {
        errors.push('Invalid blood group');
      }

      if (row.caste?.trim() && !normalizeCasteValue(row.caste)) {
        errors.push('Invalid caste. Use Gen, OBC, SC, or ST');
      }

      if (row.medium?.trim() && !BULK_MEDIA.includes(row.medium.trim())) {
        errors.push('Invalid medium. Use English or Assamese');
      }

      if (row.admission_no?.trim()) {
        const admNo = row.admission_no.trim();
        if (admissionNumbers.has(admNo)) {
          errors.push('Duplicate admission number in file');
        } else {
          admissionNumbers.add(admNo);
          if (dbAdmSet.has(admNo)) {
            errors.push('Admission number already exists in database');
          }
        }
      }

      if (errors.length === 0 && resolved.section) {
        const secId = resolved.section.id;
        pendingPerSection.set(secId, (pendingPerSection.get(secId) || 0) + 1);
      }

      results.push({
        row_number: rowNum,
        data: resolved.cls ? { ...row, stream: resolved.cls.stream || 'regular' } : row,
        errors,
        is_valid: errors.length === 0,
      });
    }

    const summary = {
      total: rows.length,
      valid: results.filter(r => r.is_valid).length,
      invalid: results.filter(r => !r.is_valid).length,
    };

    return res.ok({ results, summary });
  } catch (err) { next(err); }
};

// ── POST /api/students/import/confirm ─────────────────────────────────────
exports.confirmAdmission = async (req, res, next) => {
  try {
    const { rows = [] } = req.body; // Valid rows from review
    const schoolId = req.user.school_id;
    const importedBy = req.user.id;

    // Create job record
    const [[log]] = await sequelize.query(`
      INSERT INTO bulk_import_logs
        (school_id, import_type, total_rows, success_count, failed_count, status, imported_by, created_at, updated_at)
      VALUES (:schoolId, 'students', :total, 0, 0, 'processing', :userId, NOW(), NOW())
      RETURNING id;
    `, { replacements: { schoolId, total: rows.length, userId: importedBy } });

    const jobId = log.id;

    // Process async
    setImmediate(async () => {
      let successCount = 0;
      const errorDetails = [];

      try {
        const [[session]] = await sequelize.query(
          `SELECT id FROM sessions WHERE school_id = :schoolId AND is_current = true LIMIT 1`,
          { replacements: { schoolId } }
        );

        if (!session) {
          errorDetails.push({ row: 'GLOBAL', error: 'No active session found. Students admitted but NOT enrolled.' });
        }

        const lookup = await buildClassSectionLookup(schoolId, session?.id || null);

        for (let idx = 0; idx < rows.length; idx++) {
          const row = rows[idx] || {};
          const rowLabel = row.admission_no?.trim() || `${row.first_name || ''} ${row.last_name || ''}`.trim() || `Row ${idx + 1}`;
          const t = await sequelize.transaction();
          try {
            const resolved = resolveClassAndSection(lookup, row.admission_class, row.stream, row.section);
            if (resolved.error) {
              throw new Error(resolved.error);
            }

            // 1. Resolve Admission No
            let admNo = row.admission_no?.trim();
            if (!admNo) {
              await sequelize.query(`SELECT id FROM schools WHERE id = :schoolId FOR UPDATE`, {
                replacements: { schoolId }, transaction: t,
              });

              const parsedYear = new Date(row.admission_date).getFullYear();
              const year = Number.isFinite(parsedYear) ? parsedYear : new Date().getFullYear();
              const prefix = `ADM-${year}-`;
              const [[maxRow]] = await sequelize.query(`
                SELECT COALESCE(
                  MAX(NULLIF(REGEXP_REPLACE(SUBSTRING(admission_no FROM LENGTH(:prefix) + 1), '\\D', '', 'g'), '')::integer),
                  0
                ) AS max_seq
                FROM students
                WHERE school_id = :schoolId AND admission_no LIKE :pattern;
              `, {
                replacements: { schoolId, prefix, pattern: `${prefix}%` },
                transaction: t,
              });
              admNo = `${prefix}${String((maxRow?.max_seq || 0) + 1).padStart(4, '0')}`;
            }

            // 2. Passwords (cost 10 keeps batch imports fast without hitting polling timeouts)
            const rawPassword = generateStudentPassword();
            const hash = await bcrypt.hash(rawPassword, 10);

            // 3. Create Student
            const [[student]] = await sequelize.query(`
              INSERT INTO students (
                school_id, admission_no, first_name, last_name,
                date_of_birth, gender, aadhar_no, password_hash, is_active,
                last_password_change, is_deleted, created_at, updated_at
              )
              VALUES (
                :schoolId, :admNo, :firstName, :lastName,
                :dob, :gender, :aadhar_no, :hash, true,
                NOW(), false, NOW(), NOW()
              )
              RETURNING id;
            `, {
              replacements: {
                schoolId,
                admNo,
                firstName: row.first_name.trim(),
                lastName: row.last_name.trim(),
                dob: row.date_of_birth,
                gender: row.gender.trim().toLowerCase(),
                aadhar_no: row.aadhar_no?.trim() || null,
                hash,
              },
              transaction: t,
            });

            // 4. Create Profile (v1) — pass transaction INSIDE options object
            const parentEmail = row.parent_email?.trim().toLowerCase() || null;
            const profileData = {
              father_name: row.father_name?.trim() || null,
              father_phone: row.father_phone?.trim() || null,
              mother_name: row.mother_name?.trim() || null,
              mother_email: row.mother_email?.trim().toLowerCase() || null,
              phone: row.phone?.trim() || null,
              email: row.email?.trim().toLowerCase() || null,
              address: row.address?.trim() || null,
              blood_group: row.blood_group?.trim() || null,
              religion: row.religion?.trim() || null,
              caste: normalizeCasteValue(row.caste),
              parent_email: parentEmail,
              emergency_contact: row.father_phone?.trim() || row.phone?.trim() || null,
              guardian_phone: row.guardian_phone?.trim() || null,
              guardian_email: row.guardian_email?.trim().toLowerCase() || null,
              medium: row.medium?.trim() || null,
              is_hostel: row.is_hostel ? (['yes', 'true', '1'].includes(String(row.is_hostel).trim().toLowerCase())) : false,
              distance_km: row.distance_km ? parseFloat(row.distance_km) : null,
              prev_attendance_days: row.prev_attendance_days ? parseInt(row.prev_attendance_days, 10) : null,
            };

            await profileVersioning.create({
              studentId: student.id,
              data: profileData,
              changedBy: importedBy,
              changeReason: 'Bulk admission import',
              transaction: t,
            });

            // 5. Handle Parent User and Family
            if (parentEmail) {
              let parentUserId;
              const [[existingParent]] = await sequelize.query(
                `SELECT id, role FROM users WHERE LOWER(email) = LOWER(:email) AND school_id = :schoolId LIMIT 1`,
                { replacements: { email: parentEmail, schoolId }, transaction: t }
              );

              if (existingParent) {
                if (existingParent.role !== 'parent') {
                  throw new Error(`Parent email "${parentEmail}" is already used by a ${existingParent.role} account.`);
                }
                parentUserId = existingParent.id;
              } else {
                const parentName = profileData.father_name || profileData.mother_name || `${row.last_name} Family`;
                const parentHash = await bcrypt.hash(generateStudentPassword(), 10);
                const [[newParent]] = await sequelize.query(`
                  INSERT INTO users (school_id, name, email, password_hash, role, is_active, created_at, updated_at)
                  VALUES (:schoolId, :name, :email, :hash, 'parent', true, NOW(), NOW())
                  RETURNING id;
                `, {
                  replacements: { schoolId, name: parentName, email: parentEmail, hash: parentHash },
                  transaction: t,
                });
                parentUserId = newParent.id;
              }

              let familyId;
              const [[existingFamily]] = await sequelize.query(
                `SELECT id FROM families WHERE user_id = :parentUserId AND school_id = :schoolId LIMIT 1`,
                { replacements: { parentUserId, schoolId }, transaction: t }
              );

              if (existingFamily) {
                familyId = existingFamily.id;
              } else {
                const familyName = profileData.father_name || profileData.mother_name || `${row.last_name} Family`;
                const [[newFamily]] = await sequelize.query(`
                  INSERT INTO families (school_id, user_id, family_name, primary_contact, phone, email, created_at, updated_at)
                  VALUES (:schoolId, :parentUserId, :familyName, :primaryContact, :phone, :email, NOW(), NOW())
                  RETURNING id;
                `, {
                  replacements: {
                    schoolId,
                    parentUserId,
                    familyName,
                    primaryContact: familyName,
                    phone: profileData.father_phone || profileData.phone,
                    email: parentEmail,
                  },
                  transaction: t,
                });
                familyId = newFamily.id;
              }

              await sequelize.query(`UPDATE students SET family_id = :familyId WHERE id = :studentId`, {
                replacements: { familyId, studentId: student.id },
                transaction: t,
              });
            }

            // 6. Create Enrollment
            if (session && resolved.cls && resolved.section) {
              const classId = resolved.cls.id;
              const sectionId = resolved.section.id;
              const stream = resolved.cls.stream || 'regular';

              await sequelize.query(`SELECT id FROM sections WHERE id = :sectionId FOR UPDATE`, {
                replacements: { sectionId }, transaction: t,
              });

              const [[capCheck]] = await sequelize.query(`
                SELECT s.capacity, COUNT(e.id)::int AS enrolled
                FROM sections s
                LEFT JOIN enrollments e ON e.section_id = s.id AND e.session_id = :sessionId AND e.status = 'active'
                WHERE s.id = :sectionId
                GROUP BY s.id;
              `, { replacements: { sectionId, sessionId: session.id }, transaction: t });

              if (capCheck?.capacity && capCheck.enrolled >= capCheck.capacity) {
                throw new Error(`Section "${resolved.section.name}" is at full capacity (${capCheck.capacity}).`);
              }

              const [[maxRoll]] = await sequelize.query(`
                SELECT MAX(CAST(roll_number AS INTEGER)) AS max_roll
                FROM enrollments
                WHERE section_id = :sectionId
                  AND session_id = :sessionId
                  AND status = 'active'
                  AND roll_number ~ '^\\d+$';
              `, {
                replacements: { sectionId, sessionId: session.id },
                transaction: t,
              });
              const rollNumber = String((parseInt(maxRoll?.max_roll, 10) || 0) + 1);

              const [[importedEnrollment]] = await sequelize.query(`
                INSERT INTO enrollments
                  (student_id, session_id, class_id, section_id, stream, roll_number, joined_date,
                   joining_type, status, created_at, updated_at)
                VALUES
                  (:studentId, :sessionId, :classId, :sectionId, :stream, :rollNumber, :joinedDate,
                   'fresh', 'active', NOW(), NOW())
                RETURNING id;
              `, {
                replacements: {
                  studentId: student.id,
                  sessionId: session.id,
                  classId,
                  sectionId,
                  stream,
                  rollNumber,
                  joinedDate: row.admission_date,
                },
                transaction: t,
              });

              // Assign core subjects for this class
              await sequelize.query(`
                INSERT INTO student_subjects
                  (student_id, session_id, subject_id, is_core, is_active, created_by, updated_by, created_at, updated_at)
                SELECT
                  :studentId,
                  :sessionId,
                  sub.id,
                  true,
                  true,
                  :userId,
                  :userId,
                  NOW(),
                  NOW()
                FROM subjects sub
                WHERE sub.class_id = :classId
                  AND sub.is_core = true
                  AND COALESCE(sub.is_deleted, false) = false
                ON CONFLICT DO NOTHING;
              `, {
                replacements: { studentId: student.id, sessionId: session.id, classId, userId: importedBy },
                transaction: t,
              });

              if (importedEnrollment?.id) {
                await syncInvoicesForEnrollment(importedEnrollment.id, { transaction: t });
              }
            }

            await writeAuditLog(sequelize, {
              tableName: 'students',
              recordId: student.id,
              schoolId,
              changes: [
                { field: 'admission_no', oldValue: null, newValue: admNo },
                { field: 'status', oldValue: null, newValue: 'active' },
              ],
              changedBy: importedBy,
              reason: `Bulk admission import: ${row.first_name.trim()} ${row.last_name.trim()} (${admNo})`,
            }, t);

            await t.commit();
            successCount++;
          } catch (err) {
            await t.rollback();
            errorDetails.push({ row: rowLabel, error: err.message });
          }

          // Update incremental progress periodically
          if ((idx + 1) % 5 === 0 || idx === rows.length - 1) {
            await sequelize.query(`
              UPDATE bulk_import_logs SET
                success_count = :success,
                failed_count = :failed,
                updated_at = NOW()
              WHERE id = :id;
            `, {
              replacements: {
                id: jobId,
                success: successCount,
                failed: (idx + 1) - successCount,
              },
            }).catch(() => {});
          }
        }

        if (successCount > 0) {
          invalidateCache(schoolId, '/api/students*');
          invalidateCache(schoolId, '/api/classes*');
          invalidateCache(schoolId, '/api/dashboard*');
        }
      } catch (outerErr) {
        errorDetails.push({ row: 'GLOBAL', error: outerErr.message || 'Bulk import failed unexpectedly' });
      }

      // Update log completion
      await sequelize.query(`
        UPDATE bulk_import_logs SET
          success_count = :success,
          failed_count = :failed,
          error_details = :errors,
          status = :status,
          updated_at = NOW()
        WHERE id = :id;
      `, {
        replacements: {
          id: jobId,
          success: successCount,
          failed: rows.length - successCount,
          errors: JSON.stringify(errorDetails),
          status: successCount === 0 && rows.length > 0 ? 'failed' : 'completed',
        },
      });
    });

    return res.ok({ job_id: jobId, message: 'Bulk admission started.' });
  } catch (err) { next(err); }
};

// ── GET /api/students/import/:jobId/status ────────────────────────────────
exports.getAdmissionStatus = async (req, res, next) => {
  try {
    const { jobId } = req.params;
    const [[log]] = await sequelize.query(
      `SELECT * FROM bulk_import_logs WHERE id = :id AND school_id = :schoolId AND import_type = 'students'`,
      { replacements: { id: jobId, schoolId: req.user.school_id } }
    );

    if (!log) return res.fail('Import job not found.', [], 404);
    return res.ok(log);
  } catch (err) { next(err); }
};

// ── Standard Student Endpoints ──────────────────────────────────────────────

exports.getById = async (req, res, next) => {
  try {
    const { id } = req.params;

    const [classColumns] = await sequelize.query(`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_name = 'classes';
    `);
    const hasDisplayName = classColumns.some(col => col.column_name === 'display_name');
    const classLabelSelect = hasDisplayName
      ? `COALESCE(NULLIF(c.display_name, ''), c.name)`
      : 'c.name';

    const [[student]] = await sequelize.query(`
      SELECT s.id, s.admission_no, s.first_name, s.last_name, s.date_of_birth, s.gender, s.aadhar_no,
             s.status, s.is_active, s.created_at, s.family_id, s.transport_stop_id,
             sp.address, sp.city, sp.state, sp.pincode, sp.phone, 
             sp.email AS email,
             sp.father_name, sp.father_phone, sp.mother_name, sp.mother_phone,
             sp.mother_email AS mother_email,
             sp.father_qualification, sp.father_aadhar, sp.father_annual_income,
             sp.mother_qualification, sp.mother_aadhar, sp.mother_annual_income, sp.mother_occupation,
             sp.guardian_name, sp.guardian_relation, sp.guardian_phone, sp.guardian_qualification,
             sp.guardian_occupation, sp.guardian_aadhar, sp.guardian_email AS guardian_email,
             sp.parent_email AS parent_email,
             sp.nationality, sp.religion, sp.caste, sp.mother_tongue,
             sp.identification_marks, sp.pen_no, sp.apaar_id,
             sp.is_hostel, sp.medium, sp.prev_attendance_days, sp.distance_km,
             sp.is_permanent_same, sp.perm_address, sp.perm_village, sp.perm_police_station,
             sp.perm_post_office, sp.perm_district, sp.perm_city, sp.perm_state, sp.perm_pincode,
             sp.village, sp.police_station, sp.post_office, sp.district,
             sp.father_occupation,
             sp.blood_group, sp.medical_notes, sp.photo_path, sp.emergency_contact,
             ts.name AS transport_stop, tr.name AS transport_route
      FROM students s
      LEFT JOIN student_profiles sp ON sp.student_id = s.id AND sp.is_current = true
      LEFT JOIN transport_stops ts ON ts.id = s.transport_stop_id
      LEFT JOIN transport_routes tr ON tr.id = ts.route_id
      WHERE s.id = :id AND s.school_id = :schoolId AND s.is_deleted = false;
    `, { replacements: { id, schoolId: req.user.school_id } });

    if (!student) return res.fail('Student not found.', [], 404);

    // Fetch siblings if family_id exists (scoped to same school to prevent cross-tenant leak)
    let siblings = [];
    if (student.family_id) {
      [siblings] = await sequelize.query(`
        SELECT s.id, s.admission_no, s.first_name, s.last_name, 
               c.name AS class_name, sec.name AS section_name
        FROM students s
        LEFT JOIN enrollments e ON e.student_id = s.id AND e.status = 'active'
        LEFT JOIN classes c ON c.id = e.class_id
        LEFT JOIN sections sec ON sec.id = e.section_id
        WHERE s.family_id = :familyId 
          AND s.id <> :studentId
          AND s.school_id = :schoolId
          AND s.is_deleted = false
        ORDER BY s.first_name ASC;
      `, { replacements: { familyId: student.family_id, studentId: id, schoolId: req.user.school_id } });
    }

    // Fetch active library issues
    const [libraryIssues] = await sequelize.query(`
      SELECT li.id, li.book_id, lb.title, lb.isbn, li.issue_date, li.due_date, li.return_date, li.status
      FROM library_issues li
      JOIN library_books lb ON lb.id = li.book_id
      WHERE li.borrower_id = :id AND li.borrower_type = 'student' AND li.status = 'issued'
      ORDER BY li.issue_date DESC;
    `, { replacements: { id } });

    // Current enrollment
    const [[enrollment]] = await sequelize.query(`
      SELECT
        e.id,
        e.class_id,
        e.section_id,
        e.session_id,
        e.stream,
        e.joining_type,
        ${classLabelSelect} AS class,
        sec.name AS section,
        e.roll_number,
        e.joined_date,
        sess.name AS session,
        e.status
      FROM enrollments e
      JOIN classes  c   ON c.id   = e.class_id
      JOIN sections sec ON sec.id = e.section_id
      JOIN sessions sess ON sess.id = e.session_id
      WHERE e.student_id = :id
      ORDER BY CASE WHEN e.status = 'active' THEN 0 ELSE 1 END, e.joined_date DESC, e.id DESC
      LIMIT 1;
    `, { replacements: { id } });

    // Check online status in Redis
    let is_online = false;
    if (redis.status === 'ready') {
      const key = `online:${req.user.school_id}:student:${id}`;
      const val = await redis.get(key);
      is_online = val === '1';
    }

    // Fetch documents
    const [documents] = await sequelize.query(`
      SELECT id, name, document_type, file_path, file_size, created_at
      FROM student_documents
      WHERE student_id = :id
      ORDER BY created_at DESC;
    `, { replacements: { id } });

    // Fetch previous academic records
    const [previous_academic_records] = await sequelize.query(`
      SELECT school_name, location, class_name, year_of_study, percentage_grade
      FROM student_previous_academic_records
      WHERE student_id = :id
      ORDER BY year_of_study DESC;
    `, { replacements: { id } });

    res.ok({ 
      ...student, 
      is_online, 
      current_enrollment: enrollment || null,
      siblings,
      library_issues: libraryIssues,
      documents,
      previous_academic_records,
    }, 'Student retrieved.');
  } catch (err) { next(err); }
};

// ── PATCH /api/students/:id/identity ─────────────────────────────────────────
exports.updateIdentity = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { admission_no, first_name, last_name, date_of_birth, gender, aadhar_no, reason } = req.body;

    // ── Validation Guards ─────────────────────────────────────────────
    if (first_name !== undefined && (!first_name?.trim() || first_name.trim().length < 2))
      return res.fail('First name must be at least 2 characters.', [], 422);
    if (last_name !== undefined && !last_name?.trim())
      return res.fail('Last name is required.', [], 422);
    if (date_of_birth !== undefined && (!date_of_birth || new Date(date_of_birth) >= new Date()))
      return res.fail('Date of birth must be in the past.', [], 422);
    if (gender !== undefined && !['male', 'female', 'other'].includes(gender))
      return res.fail('Gender must be male, female, or other.', [], 422);
    
    if (admission_no !== undefined) {
      if (!admission_no?.trim()) return res.fail('Admission number is required.', [], 422);
      if (!/^[a-zA-Z0-9\-_]+$/.test(admission_no.trim()))
        return res.fail('Admission number contains invalid characters.', [], 422);
    }

    if (aadhar_no && aadhar_no.trim() !== '' && !/^\d{12}$/.test(aadhar_no))
      return res.fail('Aadhaar number must be exactly 12 digits.', [], 422);
    // ──────────────────────────────────────────────────────────────────

    const [[student]] = await sequelize.query(`
      SELECT id, admission_no, first_name, last_name, date_of_birth, gender, aadhar_no
      FROM students WHERE id = :id AND school_id = :schoolId AND is_deleted = false;
    `, { replacements: { id, schoolId: req.user.school_id } });

    if (!student) return res.fail('Student not found.', [], 404);

    if (admission_no && admission_no !== student.admission_no) {
      const [[existing]] = await sequelize.query(`
        SELECT id FROM students
        WHERE school_id = :schoolId
          AND admission_no = :admission_no
          AND id <> :id
        LIMIT 1;
      `, { replacements: { schoolId: req.user.school_id, admission_no, id } });

      if (existing) {
        return res.fail('Admission number already exists for this school.', [], 409);
      }
    }

    const updates = {};
    if (admission_no)  updates.admission_no  = admission_no;
    if (first_name)    updates.first_name    = first_name;
    if (last_name)     updates.last_name     = last_name;
    if (date_of_birth) updates.date_of_birth = date_of_birth;
    if (gender)        updates.gender        = gender;
    if (aadhar_no !== undefined) updates.aadhar_no = aadhar_no;

    if (Object.keys(updates).length === 0) {
      return res.fail('No fields provided to update.');
    }

    const updated = await sequelize.transaction(async (t) => {
      // Set audit context — trigger reads these for each field change
      await auditLogger.setContext(sequelize, {
        changedBy  : req.user.id,
        reason,
        ipAddress  : req.ip,
        deviceInfo : req.headers['user-agent'],
      }, t);

      const setClauses = Object.keys(updates).map(k => `${k} = :${k}`).join(', ');
      const [[resRow]] = await sequelize.query(`
        UPDATE students SET ${setClauses}, updated_at = NOW()
        WHERE id = :id
        RETURNING id, admission_no, first_name, last_name, date_of_birth, gender, aadhar_no, is_active, status;
      `, { replacements: { ...updates, id }, transaction: t });

      return resRow;
    });

    if (updated) {
      res.ok(updated, 'Student identity updated. Audit log written.');

      // Invalidate student list and detail cache
      invalidateCache(req.user.school_id, '/api/students*');
      invalidateCache(req.user.school_id, '/api/dashboard*');
    }
  } catch (err) { next(err); }
};

// ── PATCH /api/students/:id/profile ──────────────────────────────────────────
exports.updateProfile = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { 
      change_reason, 
      first_name, last_name, admission_no, date_of_birth, gender, aadhar_no,
      ...newData 
    } = req.body;

    if (!change_reason?.trim() || change_reason.trim().length < 5)
      return res.fail('A reason for the update is required (minimum 5 characters).', [], 422);

    // ── Validation Guards ─────────────────────────────────────────────
    if (first_name !== undefined && !first_name?.trim()) return res.fail('First name is required.', [], 422);
    if (last_name !== undefined && !last_name?.trim())  return res.fail('Last name is required.', [], 422);
    if (date_of_birth !== undefined && (!date_of_birth || new Date(date_of_birth) > new Date()))
      return res.fail('Date of birth must be in the past.', [], 422);
    if (gender !== undefined && !['male', 'female', 'other'].includes(gender))
      return res.fail('Gender must be male, female, or other.', [], 422);
    if (admission_no !== undefined) {
      if (!admission_no?.trim()) return res.fail('Admission number is required.', [], 422);
      if (!/^[a-zA-Z0-9\-_]+$/.test(admission_no.trim()))
        return res.fail('Admission number contains invalid characters.', [], 422);
    }
    if (aadhar_no && aadhar_no.trim() !== '' && !/^\d{12}$/.test(aadhar_no))
      return res.fail('Aadhaar must be exactly 12 digits.', [], 422);

    // Validate emergency contact, father's phone, and other phone numbers if provided
    const emergencyContact = newData.emergency_contact;
    if (emergencyContact !== undefined) {
      if (!emergencyContact?.trim()) {
        return res.fail('Emergency contact is required.', [], 422);
      }
      if (!/^[6-9]\d{9}$/.test(emergencyContact.trim())) {
        return res.fail('Emergency contact is invalid — enter a valid 10-digit mobile number starting with 6, 7, 8, or 9.', [], 422);
      }
    }

    // Relax father's phone validation during update profile.
    // First, fetch current profile to perform mutual validation on merged values
    // NOTE: Join with students to enforce school_id isolation (pre-ownership-check safety)
    const [[currentProfile]] = await sequelize.query(`
      SELECT sp.* FROM student_profiles sp
      JOIN students s ON s.id = sp.student_id
      WHERE sp.student_id = :id AND sp.is_current = true AND s.school_id = :schoolId LIMIT 1;
    `, { replacements: { id, schoolId: req.user.school_id } });

    const mergedProfile = { ...currentProfile, ...newData };

    const fatherName = mergedProfile.father_name?.trim();
    const fatherPhone = mergedProfile.father_phone?.trim();
    const guardianName = mergedProfile.guardian_name?.trim();
    const guardianRelation = mergedProfile.guardian_relation?.trim();
    const guardianPhone = mergedProfile.guardian_phone?.trim();
    const guardianEmail = mergedProfile.guardian_email?.trim();

    const hasFather = fatherName && fatherPhone && /^[6-9]\d{9}$/.test(fatherPhone);
    const hasGuardian = guardianName && guardianRelation && guardianPhone && /^[6-9]\d{9}$/.test(guardianPhone) && guardianEmail;

    if (!hasFather && !hasGuardian) {
      return res.fail("Either Father's details (Name, Phone) or Guardian's details (Name, Relation, Phone, Email) must be fully provided and valid.", [], 422);
    }

    if (fatherPhone && !/^[6-9]\d{9}$/.test(fatherPhone)) {
      return res.fail("Father's phone must be a valid 10-digit mobile number starting with 6, 7, 8, or 9.", [], 422);
    }
    if (guardianPhone && !/^[6-9]\d{9}$/.test(guardianPhone)) {
      return res.fail("Guardian's phone must be a valid 10-digit mobile number starting with 6, 7, 8, or 9.", [], 422);
    }

    const phoneFields = ['phone'];
    for (const field of phoneFields) {
      const val = newData[field];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        if (!/^[6-9]\d{9}$/.test(String(val).trim())) {
          return res.fail(`${field.replace('_', ' ')} is invalid — enter a valid 10-digit mobile number starting with 6, 7, 8, or 9.`, [], 422);
        }
      }
    }

    // Get existing emails from current profile to verify update conflict (school-scoped)
    const [[existingEmails]] = await sequelize.query(`
      SELECT sp.email, sp.parent_email 
      FROM student_profiles sp
      JOIN students s ON s.id = sp.student_id
      WHERE sp.student_id = :id AND sp.is_current = true AND s.school_id = :schoolId LIMIT 1;
    `, { replacements: { id, schoolId: req.user.school_id } });

    const finalStudentEmail = (newData.email !== undefined ? newData.email : (existingEmails?.email || ''))?.trim().toLowerCase();
    const finalParentEmail = (newData.parent_email !== undefined ? newData.parent_email : (existingEmails?.parent_email || ''))?.trim().toLowerCase();

    if (finalStudentEmail && finalParentEmail && finalStudentEmail === finalParentEmail) {
      return res.fail('Student email and parent email cannot be the same address.', [], 422);
    }
    // ──────────────────────────────────────────────────────────────────

    const [[student]] = await sequelize.query(`
      SELECT * FROM students WHERE id = :id AND school_id = :schoolId AND is_deleted = false;
    `, { replacements: { id, schoolId: req.user.school_id } });

    if (!student) return res.fail('Student not found.', [], 404);

    const result = await sequelize.transaction(async (t) => {
      // Uniqueness checks for multiple fields in updateProfile
      const uniqueFieldsToCheck = [
        { field: 'aadhar_no', label: 'Aadhar Card No.', table: 'students', isProfile: false, val: aadhar_no },
        { field: 'phone', label: 'Student Phone Number', table: 'student_profiles', isProfile: true, val: newData.phone },
        { field: 'email', label: 'Student email', table: 'student_profiles', isProfile: true, val: newData.email },
      ];

      for (const item of uniqueFieldsToCheck) {
        if (item.val !== undefined && item.val !== null && String(item.val).trim() !== '') {
          const cleanVal = String(item.val).trim();
          let conflictFound = false;

          if (item.isProfile) {
            const query = `
              SELECT sp.id 
              FROM student_profiles sp
              JOIN students s ON s.id = sp.student_id
              WHERE s.school_id = :schoolId
                AND s.is_deleted = false
                AND sp.is_current = true
                AND s.id <> :studentId
                AND ${item.field === 'email' || item.field === 'parent_email' || item.field === 'mother_email' ? `LOWER(sp.${item.field}) = LOWER(:val)` : `sp.${item.field} = :val`}
              LIMIT 1;
            `;
            const [[conflict]] = await sequelize.query(query, { replacements: { schoolId: req.user.school_id, val: cleanVal, studentId: parseInt(id) }, transaction: t });
            if (conflict) conflictFound = true;
          } else {
            const query = `
              SELECT id 
              FROM students 
              WHERE school_id = :schoolId 
                AND is_deleted = false 
                AND id <> :studentId
                AND ${item.field} = :val
              LIMIT 1;
            `;
            const [[conflict]] = await sequelize.query(query, { replacements: { schoolId: req.user.school_id, val: cleanVal, studentId: parseInt(id) }, transaction: t });
            if (conflict) conflictFound = true;
          }

          if (conflictFound) {
            throw Object.assign(new Error(`${item.label} already exists.`), { status: 409 });
          }
        }
      }

      // 1. Update Students table if identity fields provided
      const identityUpdates = {};
      if (first_name)    identityUpdates.first_name    = first_name;
      if (last_name)     identityUpdates.last_name     = last_name;
      if (admission_no)  identityUpdates.admission_no  = admission_no;
      if (date_of_birth) identityUpdates.date_of_birth = date_of_birth;
      if (gender)        identityUpdates.gender        = gender;
      if (aadhar_no !== undefined) identityUpdates.aadhar_no = aadhar_no;

      if (Object.keys(identityUpdates).length > 0) {
        // Check admission_no uniqueness if changed
        if (admission_no && admission_no !== student.admission_no) {
          const [[existing]] = await sequelize.query(`
            SELECT id FROM students WHERE school_id = :schoolId AND admission_no = :admission_no AND id <> :id LIMIT 1;
          `, { replacements: { schoolId: req.user.school_id, admission_no, id }, transaction: t });
          if (existing) throw Object.assign(new Error('Admission number already exists.'), { status: 409 });
        }

        const setClauses = Object.keys(identityUpdates).map(k => `${k} = :${k}`).join(', ');
        await sequelize.query(`
          UPDATE students SET ${setClauses}, updated_at = NOW() WHERE id = :id;
        `, { replacements: { ...identityUpdates, id }, transaction: t });
      }

      // 2. Update Student Profile (Versioned)
      await profileVersioning.update({
        studentId    : parseInt(id),
        newData,
        changedBy    : req.user.id,
        changeReason : change_reason,
        ipAddress    : req.ip,
        deviceInfo   : req.headers['user-agent'],
        transaction  : t
      });

      // Sync parent login email in users and families tables if parent_email was updated
      if (newData.parent_email) {
        const cleanEmail = newData.parent_email.trim().toLowerCase();
        await sequelize.query(`
          UPDATE users u
          SET email = :newEmail, updated_at = NOW()
          FROM families f
          JOIN students s ON s.family_id = f.id
          WHERE s.id = :studentId
            AND s.school_id = :schoolId
            AND f.user_id = u.id
            AND u.role = 'parent';
        `, {
          replacements: { newEmail: cleanEmail, studentId: parseInt(id), schoolId: req.user.school_id },
          transaction: t
        });

        await sequelize.query(`
          UPDATE families f
          SET email = :newEmail, updated_at = NOW()
          FROM students s
          WHERE s.id = :studentId
            AND s.school_id = :schoolId
            AND s.family_id = f.id;
        `, {
          replacements: { newEmail: cleanEmail, studentId: parseInt(id), schoolId: req.user.school_id },
          transaction: t
        });
      }

      // 3. Fetch full updated record (school-scoped for defense-in-depth)
      const [[updated]] = await sequelize.query(`
        SELECT s.id, s.admission_no, s.first_name, s.last_name, s.date_of_birth, s.gender, s.aadhar_no,
               s.status, s.is_active, s.created_at, s.family_id, s.transport_stop_id,
               sp.address, sp.city, sp.state, sp.pincode, sp.phone, 
               sp.email AS email,
               sp.father_name, sp.father_phone, sp.mother_name, sp.mother_phone,
               sp.mother_email AS mother_email,
               sp.father_qualification, sp.father_aadhar, sp.father_annual_income,
               sp.mother_qualification, sp.mother_aadhar, sp.mother_annual_income, sp.mother_occupation,
               sp.guardian_name, sp.guardian_relation, sp.guardian_phone, sp.guardian_qualification,
               sp.guardian_occupation, sp.guardian_aadhar, sp.guardian_email AS guardian_email,
               sp.parent_email AS parent_email, 
               sp.nationality, sp.religion, sp.caste, sp.mother_tongue,
               sp.identification_marks, sp.pen_no, sp.apaar_id,
               sp.is_hostel, sp.medium, sp.prev_attendance_days, sp.distance_km,
               sp.is_permanent_same, sp.perm_address, sp.perm_village, sp.perm_police_station,
               sp.perm_post_office, sp.perm_district, sp.perm_city, sp.perm_state, sp.perm_pincode,
               sp.village, sp.police_station, sp.post_office, sp.district,
               sp.father_occupation,
               sp.blood_group, sp.medical_notes, sp.photo_path, sp.emergency_contact
        FROM students s
        LEFT JOIN student_profiles sp ON sp.student_id = s.id AND sp.is_current = true
        WHERE s.id = :id AND s.school_id = :schoolId AND s.is_deleted = false;
      `, { replacements: { id, schoolId: req.user.school_id }, transaction: t });

      return updated;
    });

    // 4. Fetch related data to ensure complete sync
    const [documents] = await sequelize.query(`
      SELECT id, name, document_type, file_path, file_size, created_at FROM student_documents WHERE student_id = :id;
    `, { replacements: { id } });

    res.ok({
      ...result,
      documents
    }, 'Student profile and identity updated. New version created.');

    // Invalidate student list and detail cache
    invalidateCache(req.user.school_id, '/api/students*');
    invalidateCache(req.user.school_id, '/api/dashboard*');
  } catch (err) { next(err); }
};

// ── DELETE /api/students/:id ─────────────────────────────────────────────
exports.resetPassword = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { new_password } = req.body;

    const [[student]] = await sequelize.query(`
      SELECT s.id, s.admission_no, sp.email
      FROM students s
      LEFT JOIN student_profiles sp
        ON sp.student_id = s.id
       AND sp.is_current = true
      WHERE s.id = :id
        AND s.school_id = :schoolId
        AND s.is_deleted = false;
    `, { replacements: { id, schoolId: req.user.school_id } });

    if (!student) return res.fail('Student not found.', [], 404);

    const rawPassword = (new_password || '').trim() || generateStudentPassword();
    const hash = await bcrypt.hash(rawPassword, 12);

    await sequelize.query(`
      UPDATE students
      SET password_hash = :hash,
          last_password_change = NOW(),
          updated_at = NOW(),
          failed_login_attempts = 0,
          locked_until = NULL
      WHERE id = :id;
    `, { replacements: { hash, id } });

    res.ok({
      admission_no: student.admission_no,
      email: student.email || null,
      generated_password: rawPassword,
    }, 'Student portal password reset successfully.');
  } catch (err) { next(err); }
};

exports.resetParentPassword = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { new_password } = req.body;

    const [[student]] = await sequelize.query(`
      SELECT sp.parent_email, sp.id AS profile_id
      FROM student_profiles sp
      JOIN students s ON s.id = sp.student_id
      WHERE s.id = :id
        AND s.school_id = :schoolId
        AND sp.is_current = true
        AND s.is_deleted = false;
    `, { replacements: { id, schoolId: req.user.school_id } });

    if (!student || !student.parent_email) {
      return res.fail('Parent email not found for this student.', [], 404);
    }

    const rawPassword = (new_password || '').trim() || generateStudentPassword();
    const hash = await bcrypt.hash(rawPassword, 12);

    // Update ALL current profiles with this parent email in this school
    await sequelize.query(`
      UPDATE student_profiles sp
      SET parent_password_hash = :hash,
          parent_failed_login_attempts = 0,
          parent_locked_until = NULL
      FROM students s
      WHERE s.id = sp.student_id
        AND s.school_id = :schoolId
        AND sp.is_current = true
        AND LOWER(sp.parent_email) = LOWER(:parentEmail);
    `, { 
      replacements: { 
        hash, 
        schoolId: req.user.school_id, 
        parentEmail: student.parent_email 
      } 
    });

    res.ok({
      parent_email: student.parent_email,
      generated_password: rawPassword,
    }, 'Parent portal password reset successfully.');
  } catch (err) { next(err); }
};

exports.toggleStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    const [[student]] = await sequelize.query(`
      SELECT id, is_active, status FROM students WHERE id = :id AND school_id = :schoolId AND is_deleted = false;
    `, { replacements: { id, schoolId } });

    if (!student) return res.fail('Student not found.', [], 404);

    if (student.status !== 'active') {
      return res.fail(`Cannot activate or deactivate a student who has ${student.status}. Use Re-admit to restore access.`, [], 400);
    }

    const newIsActive = !student.is_active;

    await sequelize.transaction(async (t) => {
      await sequelize.query(`
        UPDATE students SET is_active = :newIsActive, updated_at = NOW() WHERE id = :id;
      `, { replacements: { newIsActive, id }, transaction: t });

      await sequelize.query(`
        INSERT INTO audit_logs
          (table_name, record_id, field_name, old_value, new_value,
           changed_by, reason, ip_address, device_info, created_at)
        VALUES
          ('students', :id, 'is_active', :oldValue, :newValue,
           :changedBy, :reason, :ip, :device, NOW())
      `, { replacements: {
        id,
        oldValue: String(student.is_active),
        newValue: String(newIsActive),
        changedBy: req.user.id,
        reason: `Student account ${newIsActive ? 'activated' : 'deactivated'}`,
        ip: req.ip || null,
        device: (req.headers['user-agent'] || '').slice(0, 299)
      }, transaction: t });
    });

    res.ok({ is_active: newIsActive }, `Student account ${newIsActive ? 'activated' : 'deactivated'} successfully.`);

    // Invalidate student list and detail cache
    invalidateCache(schoolId, '/api/students*');
    invalidateCache(schoolId, '/api/dashboard*');
  } catch (err) { next(err); }
};

exports.remove = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { confirm_name, reason } = req.body;
    const schoolId = req.user.school_id;

    const [[student]] = await sequelize.query(`
      SELECT id, first_name, last_name
      FROM students
      WHERE id = :id AND school_id = :schoolId AND is_deleted = false;
    `, { replacements: { id, schoolId } });

    if (!student) return res.fail('Student not found.', [], 404);

    const expectedName = `${student.first_name} ${student.last_name}`.trim();
    if ((confirm_name || '').trim() !== expectedName) {
      return res.fail('Typed student name does not match.', [], 400);
    }

    await sequelize.transaction(async (t) => {
      await auditLogger.setContext(sequelize, {
        changedBy  : req.user.id,
        reason     : reason || `Student deleted after confirming name ${expectedName}`,
        ipAddress  : req.ip,
        deviceInfo : req.headers['user-agent'],
      }, t);

      await sequelize.query(`
        UPDATE students
        SET is_deleted = true, updated_at = NOW()
        WHERE id = :id AND school_id = :schoolId AND is_deleted = false;
      `, { replacements: { id, schoolId }, transaction: t });
    });

    res.ok({}, 'Student deleted successfully.');

    // Invalidate student list and detail cache
    invalidateCache(schoolId, '/api/students*');
    invalidateCache(schoolId, '/api/dashboard*');
  } catch (err) { next(err); }
};

// ── GET /api/students/:id/history ────────────────────────────────────────────
exports.getHistory = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    // Verify student belongs to this school
    const [[student]] = await sequelize.query(`
      SELECT id FROM students WHERE id = :id AND school_id = :schoolId AND is_deleted = false LIMIT 1;
    `, { replacements: { id, schoolId } });

    if (!student) return res.fail('Student not found.', [], 404);

    const [classColumns] = await sequelize.query(`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_name = 'classes';
    `);
    const hasDisplayName = classColumns.some(col => col.column_name === 'display_name');
    const historyClassLabelSelect = hasDisplayName
      ? `COALESCE(NULLIF(cls.display_name, ''), cls.name)`
      : 'cls.name';

    // Full enrollment history chain
    const [enrollments] = await sequelize.query(`
      WITH RECURSIVE chain AS (
        SELECT e.*, 1 AS depth
        FROM enrollments e
        WHERE e.id = (
          SELECT en.id
          FROM enrollments en
          WHERE en.student_id = :id
          ORDER BY CASE WHEN en.status = 'active' THEN 0 ELSE 1 END, en.joined_date DESC, en.id DESC
          LIMIT 1
        )
        UNION ALL
        SELECT prev.*, c.depth + 1 FROM enrollments prev
        JOIN chain c ON c.previous_enrollment_id = prev.id
      )
      SELECT c.id, c.depth, c.class_id, c.section_id, c.session_id,
             sess.name AS session, ${historyClassLabelSelect} AS class,
             sec.name AS section, c.stream, c.roll_number, c.joining_type,
             c.leaving_type, c.joined_date, c.left_date, c.status
      FROM chain c
      JOIN sessions sess ON sess.id = c.session_id
      JOIN classes  cls  ON cls.id  = c.class_id
      JOIN sections sec  ON sec.id  = c.section_id
      ORDER BY c.depth DESC;
    `, { replacements: { id } });

    // Profile versions
    const profileHistory = await profileVersioning.getHistory(parseInt(id));

    // Exam results per session
    const [results] = await sequelize.query(`
      SELECT sr.percentage, sr.grade, sr.result, sr.is_promoted,
             sess.name AS session
      FROM student_results sr
      JOIN enrollments e ON e.id = sr.enrollment_id
      JOIN sessions sess ON sess.id = sr.session_id
      WHERE e.student_id = :id
      ORDER BY sess.start_date DESC;
    `, { replacements: { id } });

    res.ok({
      enrollment_history : enrollments,
      profile_history    : profileHistory,
      result_history     : results,
    }, 'Student history retrieved.');
  } catch (err) { next(err); }
};

const pdfGen           = require('../utils/pdfGenerator');
const { convertWebPToPng } = require('../utils/puppeteerPdf');

// ── GET /api/students/:id/admission-form ─────────────────────────────────────
exports.downloadAdmissionForm = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    // 1. Fetch Student and current Profile
    const [[student]] = await sequelize.query(`
      SELECT s.*, sp.photo_path
      FROM students s
      LEFT JOIN student_profiles sp ON sp.student_id = s.id AND sp.is_current = true
      WHERE s.id = :id AND s.school_id = :schoolId AND s.is_deleted = false;
    `, { replacements: { id, schoolId } });

    if (!student) return res.fail('Student not found.', [], 404);

    // All sub-queries below use the verified student id (school check above ensures ownership)
    const [[profile]] = await sequelize.query(`
      SELECT sp.* FROM student_profiles sp
      JOIN students s ON s.id = sp.student_id
      WHERE sp.student_id = :id AND sp.is_current = true AND s.school_id = :schoolId;
    `, { replacements: { id, schoolId } });

    // 2. Fetch School and Session info
    const [[school]] = await sequelize.query(`SELECT * FROM schools WHERE id = :schoolId;`, { replacements: { schoolId } });
    
    // Get latest enrollment (school-scoped via students join)
    const [[enrollment]] = await sequelize.query(`
      SELECT e.*, c.name AS class_name, sec.name AS section_name, sess.name AS session_name
      FROM enrollments e
      JOIN students s ON s.id = e.student_id
      JOIN classes c ON c.id = e.class_id
      LEFT JOIN sections sec ON sec.id = e.section_id
      JOIN sessions sess ON sess.id = e.session_id
      WHERE e.student_id = :id AND s.school_id = :schoolId
      ORDER BY e.joined_date DESC, e.id DESC
      LIMIT 1;
    `, { replacements: { id, schoolId } });

    // Fetch Academic Records (school-scoped via students join)
    const [academicRecords] = await sequelize.query(`
      SELECT par.* FROM student_previous_academic_records par
      JOIN students s ON s.id = par.student_id
      WHERE par.student_id = :id AND s.school_id = :schoolId ORDER BY par.created_at ASC;
    `, { replacements: { id, schoolId } });

    // Handle WebP conversion if needed
    let photoBuffer = null;
    if (student.photo_path && student.photo_path.toLowerCase().endsWith('.webp')) {
      console.log('[PDF] Converting WebP photo for PDF...');
      photoBuffer = await convertWebPToPng(student.photo_path);
    }

    // 3. Generate PDF
    const pdfBuffer = await pdfGen.generateAdmissionForm({
      school,
      student,
      profile: profile || {},
      enrollment: enrollment || {},
      session: { name: enrollment?.session_name || 'N/A' },
      academicRecords,
      photoBuffer
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=AdmissionForm_${student.admission_no}.pdf`);
    res.send(pdfBuffer);
  } catch (err) { next(err); }
};

// ── Document Management ───────────────────────────────────────────────────

exports.getDocuments = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    // Verify student belongs to this school
    const [[student]] = await sequelize.query(`
      SELECT id FROM students WHERE id = :id AND school_id = :schoolId AND is_deleted = false LIMIT 1;
    `, { replacements: { id, schoolId } });

    if (!student) return res.fail('Student not found.', [], 404);

    const [docs] = await sequelize.query(`
      SELECT d.*, u.name AS uploader_name
      FROM student_documents d
      LEFT JOIN users u ON u.id = d.uploaded_by
      WHERE d.student_id = :id
      ORDER BY d.created_at DESC;
    `, { replacements: { id } });
    res.ok(docs);
  } catch (err) { next(err); }
};

exports.uploadPhoto = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    const [[student]] = await sequelize.query(`
      SELECT s.id, sp.id AS profile_id, sp.photo_path AS old_photo_path
      FROM students s
      LEFT JOIN student_profiles sp ON sp.student_id = s.id AND sp.is_current = true
      WHERE s.id = :id AND s.school_id = :schoolId AND s.is_deleted = false
      LIMIT 1;
    `, { replacements: { id, schoolId } });

    if (!student) {
      cleanupUploadedFiles(req);
      return res.fail('Student not found.', [], 404);
    }

    if (!req.file) return res.fail('No photo uploaded.', [], 422);

    const photoPath = req.file.path.replace(/\\/g, '/');
    const studentId = parseInt(id, 10);

    if (student.profile_id) {
      await profileVersioning.update({
        studentId,
        newData: { photo_path: photoPath },
        changedBy: req.user.id,
        changeReason: 'Updated student passport photo from profile page',
        ipAddress: req.ip,
        deviceInfo: req.get('user-agent'),
      });
    } else {
      await profileVersioning.create({
        studentId,
        data: { photo_path: photoPath },
        changedBy: req.user.id,
        changeReason: 'Initial profile created on passport photo upload',
      });
    }

    if (student.old_photo_path && student.old_photo_path !== photoPath) {
      try { fs.unlinkSync(student.old_photo_path); } catch (e) {}
    }

    invalidateCache(schoolId, '/api/students*');

    res.ok({ photo_path: photoPath }, 'Passport photo updated successfully.');
  } catch (err) {
    cleanupUploadedFiles(req);
    next(err);
  }
};

exports.uploadDocument = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { name, document_type } = req.body;
    const schoolId = req.user.school_id;

    // Verify student belongs to this school
    const [[student]] = await sequelize.query(`
      SELECT id FROM students WHERE id = :id AND school_id = :schoolId AND is_deleted = false LIMIT 1;
    `, { replacements: { id, schoolId } });

    if (!student) {
      cleanupUploadedFiles(req);
      return res.fail('Student not found.', [], 404);
    }

    if (!req.file) return res.fail('No file uploaded.', [], 422);

    const [[doc]] = await sequelize.query(`
      INSERT INTO student_documents (
        student_id, name, document_type, file_path, file_type, file_size, uploaded_by, created_at, updated_at
      )
      VALUES (
        :student_id, :name, :document_type, :file_path, :file_type, :file_size, :uploaded_by, NOW(), NOW()
      )
      RETURNING *;
    `, {
      replacements: {
        student_id: id,
        name: name || req.file.originalname,
        document_type: document_type || 'other',
        file_path: req.file.path.replace(/\\/g, '/'), // Normalize Windows paths for URLs
        file_type: req.file.mimetype,
        file_size: req.file.size,
        uploaded_by: req.user.id
      }
    });

    invalidateCache(schoolId, '/api/students');
    invalidateCache(schoolId, `/api/students/${id}`);

    try {
      await writeAuditLog(sequelize, {
        tableName: 'students',
        recordId: parseInt(id, 10),
        schoolId,
        changes: { field: `document:${doc.document_type}`, oldValue: null, newValue: doc.name },
        changedBy: req.user.id,
        reason: `Uploaded student document "${doc.name}"`,
        ipAddress: req.ip,
        deviceInfo: req.get('user-agent'),
      });
    } catch (e) {}

    res.ok(doc, 'Document uploaded successfully.', 201);
  } catch (err) {
    cleanupUploadedFiles(req);
    next(err);
  }
};

exports.deleteDocument = async (req, res, next) => {
  try {
    const { id, docId } = req.params;
    const schoolId = req.user.school_id;

    // Verify student belongs to this school
    const [[student]] = await sequelize.query(`
      SELECT id FROM students WHERE id = :id AND school_id = :schoolId AND is_deleted = false LIMIT 1;
    `, { replacements: { id, schoolId } });

    if (!student) return res.fail('Student not found.', [], 404);

    const [[doc]] = await sequelize.query(`
      SELECT id, name, document_type, file_path FROM student_documents WHERE id = :docId AND student_id = :id;
    `, { replacements: { docId, id } });

    if (!doc) return res.fail('Document not found.', [], 404);

    await sequelize.query(`DELETE FROM student_documents WHERE id = :docId;`, { replacements: { docId } });
    
    // Delete file from disk to prevent storage leaks
    if (doc.file_path) {
      try { fs.unlinkSync(doc.file_path); } catch (e) {}
    }

    invalidateCache(schoolId, '/api/students');
    invalidateCache(schoolId, `/api/students/${id}`);

    try {
      await writeAuditLog(sequelize, {
        tableName: 'students',
        recordId: parseInt(id, 10),
        schoolId,
        changes: { field: `document:${doc.document_type || 'deleted'}`, oldValue: doc.name, newValue: null },
        changedBy: req.user.id,
        reason: `Deleted student document "${doc.name}"`,
        ipAddress: req.ip,
        deviceInfo: req.get('user-agent'),
      });
    } catch (e) {}

    res.ok({}, 'Document deleted.');
  } catch (err) { next(err); }
};

// ── Results (Admin facing) ────────────────────────────────────────────────

const roundNumber = (value, digits = 2) => Number(Number(value || 0).toFixed(digits));

function gradeColor(grade) {
  if (grade === 'A+') return 'dark_green';
  if (grade === 'A') return 'green';
  if (grade === 'B') return 'teal';
  if (grade === 'C') return 'blue';
  if (grade === 'D') return 'amber';
  return 'red';
}

async function getFeeSummaryForAdmin(enrollmentId) {
  const [[summary]] = await sequelize.query(`
    SELECT
      COALESCE(SUM(fi.amount_due + fi.late_fee_amount - fi.concession_amount - fi.amount_paid), 0) AS total_pending
    FROM fee_invoices fi
    WHERE fi.enrollment_id = :enrollmentId;
  `, { replacements: { enrollmentId } });

  return {
    total_pending: roundNumber(summary?.total_pending),
  };
}

exports.getStudentResults = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    // Get current enrollment for the student
    const [[student]] = await sequelize.query(`
      SELECT 
        s.id, e.id AS enrollment_id, e.session_id, e.class_id
      FROM students s
      LEFT JOIN enrollments e ON e.student_id = s.id AND e.status = 'active'
      WHERE s.id = :id AND s.school_id = :schoolId
      ORDER BY e.joined_date DESC LIMIT 1;
    `, { replacements: { id, schoolId } });

    if (!student) return res.fail('Student not found or access denied.', [], 404);
    if (!student.enrollment_id) return res.ok({ exams: [] });

    const feeSummary = await getFeeSummaryForAdmin(student.enrollment_id);
    const [[sr]] = await sequelize.query(`
      SELECT release_result FROM student_results WHERE enrollment_id = :enrollmentId LIMIT 1;
    `, { replacements: { enrollmentId: student.enrollment_id } });
    
    const isWithheld = feeSummary.total_pending > 0 && !sr?.release_result;

    const [rows] = await sequelize.query(`
      SELECT
        ex.id, ex.name, ex.exam_type, ex.start_date, ex.end_date, ex.status,
        CASE
          WHEN EXISTS (
            SELECT 1 FROM exam_results er
            WHERE er.exam_id = ex.id AND er.enrollment_id = :enrollmentId
          ) THEN 'published'
          WHEN ex.start_date > CURRENT_DATE THEN 'upcoming'
          ELSE 'awaiting'
        END AS student_status
      FROM exams ex
      WHERE ex.session_id = :sessionId AND ex.class_id = :classId
      ORDER BY ex.start_date DESC, ex.id DESC;
    `, {
      replacements: {
        enrollmentId: student.enrollment_id,
        sessionId: student.session_id,
        classId: student.class_id,
      },
    });

    res.ok({ exams: rows, is_withheld: isWithheld, total_pending: feeSummary.total_pending });
  } catch (err) { next(err); }
};

exports.getStudentResultByExam = async (req, res, next) => {
  try {
    const { id, examId } = req.params;
    const schoolId = req.user.school_id;

    const [[student]] = await sequelize.query(`
      SELECT 
        s.id, e.id AS enrollment_id, e.session_id, e.class_id
      FROM students s
      LEFT JOIN enrollments e ON e.student_id = s.id AND e.status = 'active'
      WHERE s.id = :id AND s.school_id = :schoolId
      ORDER BY e.joined_date DESC LIMIT 1;
    `, { replacements: { id, schoolId } });

    if (!student || !student.enrollment_id) return res.fail('Student or active enrollment not found.', [], 404);

    const [[exam]] = await sequelize.query(`
      SELECT id, name, exam_type, start_date, end_date, status
      FROM exams
      WHERE id = :examId AND session_id = :sessionId AND class_id = :classId
      LIMIT 1;
    `, {
      replacements: {
        examId,
        sessionId: student.session_id,
        classId: student.class_id,
      },
    });

    if (!exam) return res.fail('Exam not found.', [], 404);

    const [rows] = await sequelize.query(`
      SELECT
        sub.id AS subject_id, sub.name AS subject_name, sub.code AS subject_code, sub.subject_type,
        es.combined_total_marks, es.combined_passing_marks,
        er.marks_obtained, er.theory_marks_obtained, er.practical_marks_obtained,
        er.is_absent, er.grade, er.is_pass
      FROM subjects sub
      JOIN exam_subjects es ON es.subject_id = sub.id AND es.exam_id = :examId
      LEFT JOIN exam_results er ON er.subject_id = sub.id AND er.exam_id = :examId AND er.enrollment_id = :enrollmentId
      WHERE sub.class_id = :classId AND sub.is_deleted = false
      ORDER BY sub.order_number ASC, sub.name ASC;
    `, {
      replacements: {
        examId,
        enrollmentId: student.enrollment_id,
        classId: student.class_id,
      },
    });

    const subjects = rows.map((row) => {
      const isPending = row.marks_obtained === null && row.theory_marks_obtained === null && row.practical_marks_obtained === null;
      const total_obtained = row.is_absent || isPending
        ? null
        : Number(row.marks_obtained ?? (Number(row.theory_marks_obtained || 0) + Number(row.practical_marks_obtained || 0)));
      const max_marks = Number(row.combined_total_marks || 0);
      return {
        ...row,
        total_obtained,
        percentage: total_obtained == null || max_marks === 0 ? null : roundNumber((total_obtained / max_marks) * 100),
        status: row.is_absent ? 'absent' : isPending ? 'pending' : row.is_pass ? 'pass' : 'fail',
      };
    });

    const totalObtained = subjects.filter((row) => row.total_obtained != null).reduce((sum, row) => sum + Number(row.total_obtained || 0), 0);
    const totalMax = subjects.reduce((sum, row) => sum + Number(row.combined_total_marks || 0), 0);
    const overall = totalMax > 0 ? roundNumber((totalObtained / totalMax) * 100) : 0;

    let overallGrade = 'F';
    if (overall >= 90) overallGrade = 'A+';
    else if (overall >= 80) overallGrade = 'A';
    else if (overall >= 70) overallGrade = 'B';
    else if (overall >= 60) overallGrade = 'C';
    else if (overall >= 50) overallGrade = 'D';

    const failedSubjects = subjects.filter((row) => row.status === 'fail').map((row) => row.subject_name);
    const result_status = failedSubjects.length === 0 ? 'pass' : failedSubjects.length <= 2 ? 'compartment' : 'fail';

    res.ok({
      exam,
      summary: { percentage: overall, grade: overallGrade, grade_color: gradeColor(overallGrade), result_status },
      subjects,
    });
  } catch (err) { next(err); }
};

exports.getStudentTimetable = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    const [[student]] = await sequelize.query(`
      SELECT 
        s.id, e.id AS enrollment_id, e.session_id, e.class_id, e.section_id
      FROM students s
      LEFT JOIN enrollments e ON e.student_id = s.id AND e.status = 'active'
      WHERE s.id = :id AND s.school_id = :schoolId
      ORDER BY e.joined_date DESC LIMIT 1;
    `, { replacements: { id, schoolId } });

    if (!student || !student.enrollment_id) return res.ok({ timetable: [] });

    const [rows] = await sequelize.query(`
      SELECT
        ts.id, ts.day_of_week, ts.period_number, ts.start_time, ts.end_time, ts.room_number,
        sub.name AS subject_name, sub.code AS subject_code,
        CONCAT(teacher.first_name, ' ', teacher.last_name) AS teacher_name
      FROM timetable_slots ts
      JOIN subjects sub ON sub.id = ts.subject_id
      JOIN teachers teacher ON teacher.id = ts.teacher_id
      WHERE ts.session_id = :sessionId
        AND ts.class_id = :classId
        AND ts.section_id = :sectionId
        AND ts.is_active = true
      ORDER BY
        ARRAY_POSITION(ARRAY['monday','tuesday','wednesday','thursday','friday','saturday'], ts.day_of_week::text),
        ts.period_number ASC;
    `, {
      replacements: {
        sessionId: student.session_id,
        classId: student.class_id,
        sectionId: student.section_id,
      },
    });

    res.ok({ timetable: rows });
  } catch (err) { next(err); }
};

exports.getStudentSummary = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    // 1. Basic Student & Enrollment Info
    const [[student]] = await sequelize.query(`
      SELECT 
        s.id, e.id AS enrollment_id, e.session_id, e.class_id, e.section_id
      FROM students s
      LEFT JOIN enrollments e ON e.student_id = s.id AND e.status = 'active'
      WHERE s.id = :id AND s.school_id = :schoolId
      ORDER BY e.joined_date DESC LIMIT 1;
    `, { replacements: { id, schoolId } });

    if (!student) return res.fail('Student not found.', [], 404);

    const enrollmentId = student.enrollment_id;

    // 2. Attendance Stats
    let attendance = { percentage: 0, status: 'N/A' };
    if (enrollmentId) {
      const stats = await getAttendancePercent(enrollmentId);
      attendance = { percentage: stats.percentage, status: stats.grade };
    }

    // 3. Fee Pending
    let fees = { total_pending: 0 };
    if (enrollmentId) {
      fees = await getFeeSummaryForAdmin(enrollmentId);
    }

    // 4. Latest Exam Result
    let latestResult = { percentage: 0, status: 'N/A' };
    if (enrollmentId) {
      const [[resRow]] = await sequelize.query(`
        SELECT percentage, result, grade
        FROM student_results
        WHERE enrollment_id = :enrollmentId
        ORDER BY created_at DESC LIMIT 1;
      `, { replacements: { enrollmentId } });
      if (resRow) {
        latestResult = { percentage: resRow.percentage, status: resRow.result || resRow.grade };
      }
    }

    // 5. Recent Remark
    const [[remark]] = await sequelize.query(`
      SELECT r.remark_text, CONCAT(t.first_name, ' ', t.last_name) AS teacher_name
      FROM student_remarks r
      JOIN teachers t ON t.id = r.teacher_id
      WHERE r.student_id = :id AND r.is_deleted = false
      ORDER BY r.created_at DESC LIMIT 1;
    `, { replacements: { id } });

    // 6. Next Event (from academic calendar)
    const [[nextEvent]] = await sequelize.query(`
      SELECT title, start_date, start_time
      FROM academic_events
      WHERE school_id = :schoolId 
        AND is_published = true 
        AND start_date >= CURRENT_DATE
        AND (audience = 'everyone' OR (audience = 'students' AND (target_class_id IS NULL OR target_class_id = :classId)))
      ORDER BY start_date ASC, start_time ASC LIMIT 1;
    `, { replacements: { schoolId, classId: student.class_id } });

    res.ok({
      attendance,
      fees,
      academic: latestResult,
      remark: remark || null,
      next_event: nextEvent || null
    });
  } catch (err) { next(err); }
};
