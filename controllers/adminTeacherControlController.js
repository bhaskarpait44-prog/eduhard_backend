'use strict';

const sequelize = require('../config/database');
const redis = require('../config/redis');
const { clearPermissionCache } = require('../middlewares/checkPermission');
const profileVersioning = require('../utils/profileVersioning');
const auditLogger = require('../utils/auditLogger');


const DAY_NAMES = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const TEACHER_BASE_PERMISSION_NAMES = [
  'classes.view',
];
const CLASS_TEACHER_PERMISSION_NAMES = [
  'classes.view',
  'attendance.view',
  'attendance.mark',
  'attendance.edit',
];
const DEFAULT_LEAVE_BALANCES = [
  { leave_type: 'casual', total_allowed: Number(process.env.DEFAULT_CASUAL_LEAVE || 12) },
  { leave_type: 'sick', total_allowed: Number(process.env.DEFAULT_SICK_LEAVE || 10) },
  { leave_type: 'emergency', total_allowed: Number(process.env.DEFAULT_EMERGENCY_LEAVE || 5) },
  { leave_type: 'earned', total_allowed: Number(process.env.DEFAULT_EARNED_LEAVE || 15) },
];

async function audit(tableName, recordId, changes, req) {
  const rows = (Array.isArray(changes) ? changes : [changes]).map((change) => ({
    table_name: tableName,
    record_id: recordId,
    school_id: req.user?.school_id || null,
    field_name: change.field,
    old_value: change.oldValue != null ? String(change.oldValue) : null,
    new_value: change.newValue != null ? String(change.newValue) : null,
    changed_by: req.user?.id || null,
    reason: change.reason || null,
    ip_address: req.ip || null,
    device_info: (req.headers['user-agent'] || '').substring(0, 299),
    created_at: new Date(),
  }));

  if (rows.length) {
    await sequelize.getQueryInterface().bulkInsert('audit_logs', rows);
  }
}

function requireFields(payload, fields) {
  for (const field of fields) {
    if (payload[field] === undefined || payload[field] === null || payload[field] === '') {
      const error = new Error(`${field} is required.`);
      error.status = 422;
      throw error;
    }
  }
}

async function getCurrentSession(schoolId) {
  const [[session]] = await sequelize.query(`
    SELECT id, name, status, is_locked
    FROM sessions
    WHERE school_id = :schoolId
    ORDER BY CASE WHEN is_current = true THEN 0 ELSE 1 END, start_date DESC
    LIMIT 1;
  `, { replacements: { schoolId } });

  return session || null;
}

async function ensureTeacherLeaveBalances(teacherId, sessionId, transaction = null) {
  if (!teacherId || !sessionId) return;

  for (const balance of DEFAULT_LEAVE_BALANCES) {
    const totalAllowed = Number.isFinite(balance.total_allowed) ? balance.total_allowed : 0;
    await sequelize.query(`
      INSERT INTO leave_balances (
        teacher_id, session_id, leave_type, total_allowed, used, remaining, created_at, updated_at
      )
      VALUES (
        :teacherId, :sessionId, :leaveType, :totalAllowed, 0, :totalAllowed, NOW(), NOW()
      )
      ON CONFLICT (teacher_id, session_id, leave_type) DO NOTHING;
    `, {
      replacements: {
        teacherId,
        sessionId,
        leaveType: balance.leave_type,
        totalAllowed,
      },
      transaction,
    });
  }
}

async function grantTeacherAssignmentPermissions(teacherId, { isClassTeacher = false } = {}, grantedBy = null) {
  const names = isClassTeacher
    ? CLASS_TEACHER_PERMISSION_NAMES
    : TEACHER_BASE_PERMISSION_NAMES;

  const [perms] = await sequelize.query(`
    SELECT id, name
    FROM permissions
    WHERE name IN (:names);
  `, {
    replacements: { names },
  });

  if (perms.length > 0) {
    await sequelize.getQueryInterface().bulkInsert(
      'teacher_permissions',
      perms.map((permission) => ({
        teacher_id: Number(teacherId),
        permission_id: permission.id,
        granted_by: grantedBy,
        granted_at: new Date(),
      })),
      { ignoreDuplicates: true }
    );

    clearPermissionCache(Number(teacherId), 'teacher');
  }

  return perms.map((permission) => permission.name);
}

async function syncTeacherAssignmentPermissions(teacherId, grantedBy = null) {
  const [[counts]] = await sequelize.query(`
    SELECT
      COUNT(*) FILTER (WHERE is_active = true)::int AS active_count,
      COUNT(*) FILTER (WHERE is_active = true AND is_class_teacher = true)::int AS ct_count
    FROM teacher_assignments
    WHERE teacher_id = :teacherId;
  `, { replacements: { teacherId: Number(teacherId) } });

  if (counts.ct_count > 0) {
    await grantTeacherAssignmentPermissions(teacherId, { isClassTeacher: true }, grantedBy);
  } else {
    // Revoke class-teacher-only attendance permissions if teacher no longer leads any active section
    const ctOnlyNames = CLASS_TEACHER_PERMISSION_NAMES.filter((n) => !TEACHER_BASE_PERMISSION_NAMES.includes(n) && n !== 'attendance.view');
    if (ctOnlyNames.length) {
      await sequelize.query(`
        DELETE FROM teacher_permissions tp
        USING permissions p
        WHERE tp.permission_id = p.id
          AND tp.teacher_id = :teacherId
          AND p.name IN (:names);
      `, { replacements: { teacherId: Number(teacherId), names: ctOnlyNames } });
    }
    if (counts.active_count > 0) {
      await grantTeacherAssignmentPermissions(teacherId, { isClassTeacher: false }, grantedBy);
    } else {
      clearPermissionCache(Number(teacherId), 'teacher');
    }
  }
  clearPermissionCache(Number(teacherId), 'teacher');
}

exports.overview = async (req, res, next) => {
  try {
    const session = await getCurrentSession(req.user.school_id);

    const [[counts]] = await sequelize.query(`
      SELECT
        (SELECT COUNT(*) FROM teachers WHERE school_id = :schoolId AND is_active = true AND is_deleted = false) AS teachers,
        (SELECT COUNT(*) FROM teacher_assignments WHERE session_id = :sessionId AND is_active = true) AS active_assignments,
        (SELECT COUNT(*) FROM timetable_slots WHERE session_id = :sessionId AND is_active = true) AS timetable_slots,
        (
          SELECT COUNT(*)
          FROM teacher_leaves tl
          JOIN teachers teacher ON teacher.id = tl.teacher_id
          WHERE tl.status = 'pending'
            AND teacher.school_id = :schoolId
            AND teacher.is_deleted = false
        ) AS pending_leaves,
        (
          SELECT COUNT(*)
          FROM profile_correction_requests pcr
          JOIN teachers teacher ON teacher.id = pcr.teacher_id
          WHERE pcr.status = 'pending'
            AND teacher.school_id = :schoolId
            AND teacher.is_deleted = false
        ) AS pending_corrections,
        (
          SELECT COUNT(*)
          FROM student_correction_requests spcr
          JOIN students st ON st.id = spcr.student_id
          WHERE spcr.status = 'pending'
            AND st.school_id = :schoolId
            AND st.is_deleted = false
        ) AS pending_student_corrections,
        (
          SELECT COUNT(*)
          FROM teacher_notices n
          LEFT JOIN teachers u ON u.id = n.teacher_id
          LEFT JOIN users admin ON admin.id = n.created_by_user_id
          WHERE n.is_active = true
            AND n.category != 'fee'
            AND (u.school_id = :schoolId OR admin.school_id = :schoolId)
        ) AS active_notices,
        (
          SELECT COUNT(*)
          FROM homework h
          JOIN teachers u ON u.id = h.teacher_id
          WHERE h.session_id = :sessionId
            AND h.status = 'active'
            AND u.school_id = :schoolId
        ) AS active_homework;

    `, {
      replacements: {
        schoolId: req.user.school_id,
        sessionId: session?.id || 0,
      },
    });

    res.ok({ session, counts }, 'Admin teacher control overview loaded.');
  } catch (err) { next(err); }
};

exports.teachers = async (req, res, next) => {
  try {
    const [teachers] = await sequelize.query(`
      SELECT
        id,
        first_name,
        last_name,
        CONCAT(first_name, ' ', last_name) AS name,
        email,
        phone,
        employee_id,
        department,
        designation,
        joining_date,
        years_of_experience,
        gender
      FROM teachers
      WHERE school_id = :schoolId
        AND is_active = true
        AND is_deleted = false
      ORDER BY first_name ASC, last_name ASC;
    `, {
      replacements: {
        schoolId: req.user.school_id,
      },
    });

    // Check online status in Redis
    const teachersWithOnlineStatus = await Promise.all(teachers.map(async (teacher) => {
      let is_online = false;
      if (redis.status === 'ready') {
        const key = `online:${req.user.school_id}:teacher:${teacher.id}`;
        const val = await redis.get(key);
        is_online = val === '1';
      }
      return { ...teacher, is_online };
    }));

    res.ok({ teachers: teachersWithOnlineStatus }, `${teachersWithOnlineStatus.length} teacher(s) found.`);
  } catch (err) { next(err); }
};

exports.assignments = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const session = await getCurrentSession(schoolId);
    const teacherId = req.query.teacher_id || null;

    const [rows] = await sequelize.query(`
      SELECT
        ta.*,
        CONCAT(u.first_name, ' ', u.last_name) AS teacher_name,
        u.employee_id AS employee_id,
        c.name AS class_name,
        c.order_number AS class_order,
        c.stream AS class_stream,
        sec.name AS section_name,
        sub.name AS subject_name,
        sub.code AS subject_code,
        sess.name AS session_name
      FROM teacher_assignments ta
      JOIN teachers u ON u.id = ta.teacher_id
      JOIN classes c ON c.id = ta.class_id
      JOIN sections sec ON sec.id = ta.section_id
      JOIN sessions sess ON sess.id = ta.session_id
      LEFT JOIN subjects sub ON sub.id = ta.subject_id
      WHERE ta.session_id = :sessionId 
        AND u.school_id = :schoolId
        AND (:teacherId::int IS NULL OR ta.teacher_id = :teacherId)
      ORDER BY ta.is_active DESC, COALESCE(c.order_number, 999) ASC, sec.name ASC, ta.is_class_teacher DESC, u.first_name ASC, u.last_name ASC;
    `, { replacements: { sessionId: session?.id || 0, schoolId, teacherId } });

    // Check online status in Redis for each teacher using a pipeline
    let assignmentsWithOnlineStatus = rows.map(r => ({ ...r, is_online: false }));
    if (redis.status === 'ready' && rows.length > 0) {
      const pipeline = redis.pipeline();
      rows.forEach(r => {
        pipeline.get(`online:${schoolId}:teacher:${r.teacher_id}`);
      });
      const results = await pipeline.exec();
      assignmentsWithOnlineStatus = assignmentsWithOnlineStatus.map((r, idx) => ({
        ...r,
        is_online: results[idx] && results[idx][1] === '1'
      }));
    }

    res.ok({ session, assignments: assignmentsWithOnlineStatus }, `${assignmentsWithOnlineStatus.length} teacher assignment(s) found.`);
  } catch (err) { next(err); }
};

async function upsertSubjectAssignment({ teacherId, sessionId, classId, sectionId, subjectId, transaction = null }) {
  const qOpts = (replacements) => (transaction ? { replacements, transaction } : { replacements });
  const [[existing]] = await sequelize.query(`
    SELECT *
    FROM teacher_assignments
    WHERE session_id = :sessionId
      AND teacher_id = :teacherId
      AND class_id = :classId
      AND section_id = :sectionId
      AND subject_id = :subjectId
    LIMIT 1;
  `, qOpts({ sessionId, teacherId, classId, sectionId, subjectId }));

  if (existing) {
    if (existing.is_active) {
      return { status: 'exists', row: existing };
    }
    const [[reactivated]] = await sequelize.query(`
      UPDATE teacher_assignments
      SET is_active = true, updated_at = NOW()
      WHERE id = :id
      RETURNING *;
    `, qOpts({ id: existing.id }));
    return { status: 'reactivated', row: reactivated };
  }

  const [[created]] = await sequelize.query(`
    INSERT INTO teacher_assignments (
      teacher_id, session_id, class_id, section_id, subject_id, is_class_teacher,
      is_active, created_at, updated_at
    )
    VALUES (
      :teacherId, :sessionId, :classId, :sectionId, :subjectId, false,
      true, NOW(), NOW()
    )
    RETURNING *;
  `, qOpts({ sessionId, teacherId, classId, sectionId, subjectId }));
  return { status: 'created', row: created };
}

exports.schoolSubjectsCatalog = async (req, res, next) => {
  try {
    const [subjects] = await sequelize.query(`
      SELECT s.id, s.class_id, s.name, s.code, c.name AS class_name, c.order_number AS class_order, c.stream AS class_stream
      FROM subjects s
      JOIN classes c ON c.id = s.class_id
      WHERE c.school_id = :schoolId
        AND c.is_deleted = false
        AND c.is_active = true
        AND s.is_deleted = false
        AND s.is_active = true
      ORDER BY COALESCE(c.order_number, 999) ASC, s.order_number ASC, s.name ASC;
    `, { replacements: { schoolId: req.user.school_id } });

    res.ok({ subjects }, `${subjects.length} subject(s) loaded.`);
  } catch (err) { next(err); }
};

exports.createAssignment = async (req, res, next) => {
  try {
    const session = await getCurrentSession(req.user.school_id);
    if (!session) {
      return res.fail('No current session found.', [], 422);
    }
    if (session.status !== 'active' || session.is_locked) {
      return res.fail(`Current session is ${session.status || 'inactive'}${session.is_locked ? ' (locked)' : ''}. Cannot modify assignments.`, [], 422);
    }

    const { teacher_id, class_id, section_id, subject_id = null, subject_ids = null, is_class_teacher = false } = req.body;
    requireFields(req.body, ['teacher_id', 'class_id', 'section_id']);

    const schoolId = req.user.school_id;

    // Validate active teacher exists in this school
    const [[teacherValid]] = await sequelize.query(`
      SELECT id FROM teachers WHERE id = :teacherId AND school_id = :schoolId AND is_active = true AND is_deleted = false LIMIT 1;
    `, { replacements: { teacherId: teacher_id, schoolId } });
    if (!teacherValid) return res.fail('Active teacher not found or unauthorized.', [], 404);

    // Validate class exists in this school
    const [[classValid]] = await sequelize.query(`
      SELECT id FROM classes WHERE id = :classId AND school_id = :schoolId AND is_deleted = false LIMIT 1;
    `, { replacements: { classId: class_id, schoolId } });
    if (!classValid) return res.fail('Class not found or unauthorized.', [], 404);

    // Validate section belongs to the class
    const [[sectionValid]] = await sequelize.query(`
      SELECT id FROM sections WHERE id = :sectionId AND class_id = :classId AND is_deleted = false LIMIT 1;
    `, { replacements: { sectionId: section_id, classId: class_id } });
    if (!sectionValid) return res.fail('Section not found in the selected class.', [], 404);

    if (is_class_teacher) {
      const [[existingClassTeacher]] = await sequelize.query(`
        SELECT id
        FROM teacher_assignments
        WHERE session_id = :sessionId
          AND class_id = :classId
          AND section_id = :sectionId
          AND is_class_teacher = true
          AND is_active = true
        LIMIT 1;
      `, {
        replacements: {
          sessionId: session?.id || 0,
          classId: class_id,
          sectionId: section_id,
        },
      });

      if (existingClassTeacher) {
        return res.fail('An active class teacher is already assigned to this section.', [], 422);
      }

      const [[assignment]] = await sequelize.query(`
        INSERT INTO teacher_assignments (
          teacher_id, session_id, class_id, section_id, subject_id, is_class_teacher,
          is_active, created_at, updated_at
        )
        VALUES (
          :teacherId, :sessionId, :classId, :sectionId, NULL, true,
          true, NOW(), NOW()
        )
        RETURNING *;
      `, {
        replacements: {
          teacherId: teacher_id,
          sessionId: session?.id || 0,
          classId: class_id,
          sectionId: section_id,
        },
      });

      const permissionsGranted = await grantTeacherAssignmentPermissions(
        Number(teacher_id),
        { isClassTeacher: true },
        req.user.id
      );

      await audit('teacher_assignments', assignment.id, {
        field: 'created',
        oldValue: null,
        newValue: 'class_teacher',
        reason: 'Admin created teacher assignment',
      }, req);

      return res.ok({ assignment, assignments: [assignment], created_count: 1, permissions_granted: permissionsGranted }, 'Teacher assignment created.', 201);
    }

    const requestedSubjects = Array.isArray(subject_ids) && subject_ids.length
      ? [...new Set(subject_ids.map(Number).filter(Boolean))]
      : (subject_id ? [Number(subject_id)] : []);

    if (!requestedSubjects.length) {
      return res.fail('Subject must be selected for subject teacher assignments.', [], 422);
    }

    const [validSubjects] = await sequelize.query(`
      SELECT id FROM subjects WHERE id IN (:subjectIds) AND class_id = :classId AND is_deleted = false;
    `, { replacements: { subjectIds: requestedSubjects, classId: class_id } });
    if (validSubjects.length !== requestedSubjects.length) {
      return res.fail('One or more selected subjects were not found in the selected class.', [], 404);
    }

    const createdAssignments = [];
    let skippedCount = 0;

    for (const subId of requestedSubjects) {
      const result = await upsertSubjectAssignment({
        teacherId: teacher_id,
        sessionId: session?.id || 0,
        classId: class_id,
        sectionId: section_id,
        subjectId: subId,
      });

      if (result.status === 'exists') {
        if (requestedSubjects.length === 1) {
          return res.fail('This subject assignment already exists for the teacher.', [], 422);
        }
        skippedCount += 1;
        continue;
      }

      createdAssignments.push(result.row);

      await audit('teacher_assignments', result.row.id, {
        field: result.status === 'reactivated' ? 'reactivated' : 'created',
        oldValue: result.status === 'reactivated' ? 'false' : null,
        newValue: `subject:${subId}`,
        reason: result.status === 'reactivated' ? 'Admin reactivated teacher assignment' : 'Admin created teacher assignment',
      }, req);
    }

    const permissionsGranted = createdAssignments.length
      ? await grantTeacherAssignmentPermissions(Number(teacher_id), { isClassTeacher: false }, req.user.id)
      : [];

    const msg = createdAssignments.length > 1
      ? `${createdAssignments.length} subject assignments created${skippedCount ? ` (${skippedCount} already existed)` : ''}.`
      : 'Teacher assignment created.';
    res.ok(
      {
        assignment: createdAssignments[0] || null,
        assignments: createdAssignments,
        created_count: createdAssignments.length,
        skipped_count: skippedCount,
        permissions_granted: permissionsGranted,
      },
      msg,
      201
    );
  } catch (err) { next(err); }
};

exports.copySectionAssignments = async (req, res, next) => {
  const tx = await sequelize.transaction();
  try {
    const schoolId = req.user.school_id;
    const session = await getCurrentSession(schoolId);
    if (!session || session.status !== 'active' || session.is_locked) {
      await tx.rollback();
      return res.fail('Current session is locked or inactive.', [], 422);
    }

    const { source_section_id, target_section_id, include_class_teacher = false } = req.body;
    requireFields(req.body, ['source_section_id', 'target_section_id']);
    if (Number(source_section_id) === Number(target_section_id)) {
      await tx.rollback();
      return res.fail('Source and target sections must be different.', [], 422);
    }

    const [[srcSec]] = await sequelize.query(`
      SELECT sec.id, sec.class_id, c.school_id
      FROM sections sec
      JOIN classes c ON c.id = sec.class_id
      WHERE sec.id = :id AND sec.is_deleted = false AND c.school_id = :schoolId LIMIT 1;
    `, { replacements: { id: Number(source_section_id), schoolId }, transaction: tx });
    const [[tgtSec]] = await sequelize.query(`
      SELECT sec.id, sec.class_id, c.school_id
      FROM sections sec
      JOIN classes c ON c.id = sec.class_id
      WHERE sec.id = :id AND sec.is_deleted = false AND c.school_id = :schoolId LIMIT 1;
    `, { replacements: { id: Number(target_section_id), schoolId }, transaction: tx });

    if (!srcSec || !tgtSec) {
      await tx.rollback();
      return res.fail('Source or target section not found.', [], 404);
    }

    const [srcAssignments] = await sequelize.query(`
      SELECT ta.*, sub.name AS subject_name
      FROM teacher_assignments ta
      JOIN teachers t ON t.id = ta.teacher_id
      LEFT JOIN subjects sub ON sub.id = ta.subject_id
      WHERE ta.session_id = :sessionId
        AND ta.section_id = :srcSectionId
        AND ta.is_active = true
        AND t.is_active = true
        AND t.is_deleted = false;
    `, { replacements: { sessionId: session.id, srcSectionId: Number(source_section_id) }, transaction: tx });

    if (!srcAssignments.length) {
      await tx.rollback();
      return res.fail('Source section has no active teacher assignments to copy.', [], 422);
    }

    // Build target class subject map by name so copying also works across different classes
    const tgtSubjectByName = new Map();
    if (srcSec.class_id !== tgtSec.class_id) {
      const [tgtSubjects] = await sequelize.query(`
        SELECT id, name FROM subjects WHERE class_id = :classId AND is_deleted = false AND is_active = true;
      `, { replacements: { classId: tgtSec.class_id }, transaction: tx });
      tgtSubjects.forEach((s) => {
        tgtSubjectByName.set(String(s.name || '').trim().toLowerCase(), s.id);
      });
    }

    let createdCount = 0;
    let skippedCount = 0;
    const touchedTeachers = new Set();

    for (const src of srcAssignments) {
      if (src.is_class_teacher && !include_class_teacher) continue;

      if (src.is_class_teacher) {
        const [[existingCT]] = await sequelize.query(`
          SELECT id FROM teacher_assignments
          WHERE session_id = :sessionId AND class_id = :classId AND section_id = :sectionId AND is_class_teacher = true AND is_active = true LIMIT 1;
        `, { replacements: { sessionId: session.id, classId: tgtSec.class_id, sectionId: Number(target_section_id) }, transaction: tx });
        if (existingCT) { skippedCount += 1; continue; }

        await sequelize.query(`
          INSERT INTO teacher_assignments (
            teacher_id, session_id, class_id, section_id, subject_id, is_class_teacher,
            is_active, created_at, updated_at
          )
          VALUES (
            :teacherId, :sessionId, :classId, :sectionId, NULL, true,
            true, NOW(), NOW()
          );
        `, {
          replacements: {
            teacherId: src.teacher_id,
            sessionId: session.id,
            classId: tgtSec.class_id,
            sectionId: Number(target_section_id),
          },
          transaction: tx,
        });
        createdCount += 1;
        touchedTeachers.add(src.teacher_id);
      } else {
        const targetSubId = srcSec.class_id === tgtSec.class_id
          ? src.subject_id
          : tgtSubjectByName.get(String(src.subject_name || '').trim().toLowerCase());
        if (!targetSubId) {
          skippedCount += 1;
          continue;
        }
        const resUpsert = await upsertSubjectAssignment({
          teacherId: src.teacher_id,
          sessionId: session.id,
          classId: tgtSec.class_id,
          sectionId: Number(target_section_id),
          subjectId: targetSubId,
          transaction: tx,
        });
        if (resUpsert.status === 'exists') {
          skippedCount += 1;
          continue;
        }
        createdCount += 1;
        touchedTeachers.add(src.teacher_id);
      }
    }

    await tx.commit();
    for (const tid of touchedTeachers) {
      await syncTeacherAssignmentPermissions(tid, req.user.id);
    }

    res.ok(
      { created_count: createdCount, skipped_count: skippedCount },
      `Copied ${createdCount} assignment(s)${skippedCount ? ` (${skippedCount} skipped/already assigned)` : ''}.`
    );
  } catch (err) {
    if (tx) await tx.rollback();
    next(err);
  }
};

exports.createCrossClassAssignments = async (req, res, next) => {
  const tx = await sequelize.transaction();
  try {
    const schoolId = req.user.school_id;
    const session = await getCurrentSession(schoolId);
    if (!session || session.status !== 'active' || session.is_locked) {
      await tx.rollback();
      return res.fail('Current session is locked or inactive.', [], 422);
    }

    const { teacher_id, subject_name, targets } = req.body;
    requireFields(req.body, ['teacher_id', 'subject_name']);
    const cleanSubjectName = String(subject_name || '').trim();
    if (!Array.isArray(targets) || !targets.length) {
      await tx.rollback();
      return res.fail('Select at least one class section.', [], 422);
    }

    const [[teacherValid]] = await sequelize.query(`
      SELECT id FROM teachers WHERE id = :teacherId AND school_id = :schoolId AND is_active = true AND is_deleted = false LIMIT 1;
    `, { replacements: { teacherId: Number(teacher_id), schoolId }, transaction: tx });
    if (!teacherValid) {
      await tx.rollback();
      return res.fail('Active teacher not found or unauthorized.', [], 404);
    }

    const [schoolSubjects] = await sequelize.query(`
      SELECT s.id, s.class_id, s.name
      FROM subjects s
      JOIN classes c ON c.id = s.class_id
      WHERE c.school_id = :schoolId
        AND c.is_deleted = false
        AND s.is_deleted = false
        AND s.is_active = true
        AND LOWER(TRIM(s.name)) = LOWER(:subjectName);
    `, { replacements: { schoolId, subjectName: cleanSubjectName }, transaction: tx });

    const subjectByClass = new Map(schoolSubjects.map((s) => [Number(s.class_id), s.id]));

    const created = [];
    let skippedCount = 0;

    for (const target of targets) {
      const cid = Number(target.class_id);
      const sid = Number(target.section_id);
      const subId = subjectByClass.get(cid);
      if (!cid || !sid || !subId) {
        skippedCount += 1;
        continue;
      }

      const [[sectionValid]] = await sequelize.query(`
        SELECT id FROM sections WHERE id = :sectionId AND class_id = :classId AND is_deleted = false LIMIT 1;
      `, { replacements: { sectionId: sid, classId: cid }, transaction: tx });
      if (!sectionValid) {
        skippedCount += 1;
        continue;
      }

      const resUpsert = await upsertSubjectAssignment({
        teacherId: Number(teacher_id),
        sessionId: session.id,
        classId: cid,
        sectionId: sid,
        subjectId: subId,
        transaction: tx,
      });

      if (resUpsert.status === 'exists') {
        skippedCount += 1;
        continue;
      }
      created.push(resUpsert.row);
    }

    await tx.commit();

    if (created.length) {
      await syncTeacherAssignmentPermissions(Number(teacher_id), req.user.id);
    }

    res.ok(
      { created_count: created.length, skipped_count: skippedCount, assignments: created },
      `Assigned ${cleanSubjectName} across ${created.length} section(s)${skippedCount ? ` (${skippedCount} skipped)` : ''}.`,
      201
    );
  } catch (err) {
    if (tx) await tx.rollback();
    next(err);
  }
};

exports.updateAssignment = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;
    const { teacher_id, class_id, section_id, subject_id, is_class_teacher, is_active } = req.body;

    const [[assignment]] = await sequelize.query(`
      SELECT ta.* FROM teacher_assignments ta
      JOIN teachers t ON t.id = ta.teacher_id
      WHERE ta.id = :id AND t.school_id = :schoolId
      LIMIT 1;
    `, { replacements: { id, schoolId } });

    if (!assignment) return res.fail('Assignment not found or unauthorized.', [], 404);

    // Fetch associated session's status
    const [[assocSession]] = await sequelize.query(`
      SELECT id, status, is_locked FROM sessions WHERE id = :sessionId LIMIT 1;
    `, { replacements: { sessionId: assignment.session_id } });
    if (!assocSession || assocSession.status !== 'active' || assocSession.is_locked) {
      return res.fail('The session associated with this assignment is locked or inactive.', [], 422);
    }

    const sessionId = assignment.session_id;

    const finalTeacherId = teacher_id !== undefined ? Number(teacher_id) : assignment.teacher_id;
    const finalClassId = class_id !== undefined ? Number(class_id) : assignment.class_id;
    const finalSectionId = section_id !== undefined ? Number(section_id) : assignment.section_id;
    const finalIsClassTeacher = is_class_teacher !== undefined ? Boolean(is_class_teacher) : assignment.is_class_teacher;
    const finalSubjectId = finalIsClassTeacher ? null : (subject_id !== undefined ? (subject_id ? Number(subject_id) : null) : assignment.subject_id);
    const finalIsActive = is_active !== undefined ? Boolean(is_active) : assignment.is_active;

    // Validate updated or reactivated teacher is active in this school
    if (teacher_id !== undefined || finalIsActive === true) {
      const [[teacherValid]] = await sequelize.query(`
        SELECT id FROM teachers WHERE id = :teacherId AND school_id = :schoolId AND is_active = true AND is_deleted = false LIMIT 1;
      `, { replacements: { teacherId: finalTeacherId, schoolId } });
      if (!teacherValid) return res.fail('Active teacher not found or unauthorized.', [], 404);
    }

    if (class_id !== undefined) {
      const [[classValid]] = await sequelize.query(`
        SELECT id FROM classes WHERE id = :classId AND school_id = :schoolId AND is_deleted = false LIMIT 1;
      `, { replacements: { classId: finalClassId, schoolId } });
      if (!classValid) return res.fail('Class not found or unauthorized.', [], 404);
    }

    if (section_id !== undefined || class_id !== undefined) {
      const [[sectionValid]] = await sequelize.query(`
        SELECT id FROM sections WHERE id = :sectionId AND class_id = :classId AND is_deleted = false LIMIT 1;
      `, { replacements: { sectionId: finalSectionId, classId: finalClassId } });
      if (!sectionValid) return res.fail('Section not found in the selected class.', [], 404);
    }

    if (finalSubjectId && (subject_id !== undefined || class_id !== undefined)) {
      const [[subjectValid]] = await sequelize.query(`
        SELECT id FROM subjects WHERE id = :subjectId AND class_id = :classId AND is_deleted = false LIMIT 1;
      `, { replacements: { subjectId: finalSubjectId, classId: finalClassId } });
      if (!subjectValid) return res.fail('Subject not found in the selected class.', [], 404);
    }

    // Validation if something changed
    if (finalIsActive && (
      finalTeacherId !== assignment.teacher_id ||
      finalClassId !== assignment.class_id ||
      finalSectionId !== assignment.section_id ||
      finalSubjectId !== assignment.subject_id ||
      finalIsClassTeacher !== assignment.is_class_teacher ||
      (finalIsActive !== assignment.is_active && finalIsActive === true)
    )) {
      if (finalIsClassTeacher) {
        const [[existingClassTeacher]] = await sequelize.query(`
          SELECT id
          FROM teacher_assignments
          WHERE session_id = :sessionId
            AND class_id = :classId
            AND section_id = :sectionId
            AND is_class_teacher = true
            AND is_active = true
            AND id != :id
          LIMIT 1;
        `, {
          replacements: {
            sessionId,
            classId: finalClassId,
            sectionId: finalSectionId,
            id
          },
        });

        if (existingClassTeacher) {
          return res.fail('An active class teacher is already assigned to this section.', [], 422);
        }
      } else {
        if (!finalSubjectId) {
          return res.fail('Subject must be selected for subject teacher assignments.', [], 422);
        }
        const [[existingSubjectAssignment]] = await sequelize.query(`
          SELECT id
          FROM teacher_assignments
          WHERE session_id = :sessionId
            AND teacher_id = :teacherId
            AND class_id = :classId
            AND section_id = :sectionId
            AND subject_id = :subjectId
            AND is_active = true
            AND id != :id
          LIMIT 1;
        `, {
          replacements: {
            sessionId,
            teacherId: finalTeacherId,
            classId: finalClassId,
            sectionId: finalSectionId,
            subjectId: finalSubjectId,
            id
          },
        });

        if (existingSubjectAssignment) {
          return res.fail('This subject assignment already exists for the teacher.', [], 422);
        }
      }
    }

    await sequelize.query(`
      UPDATE teacher_assignments
      SET teacher_id = :teacherId,
          class_id = :classId,
          section_id = :sectionId,
          subject_id = :subjectId,
          is_class_teacher = :isClassTeacher,
          is_active = :isActive,
          updated_at = NOW()
      WHERE id = :id;
    `, {
      replacements: {
        id,
        teacherId: finalTeacherId,
        classId: finalClassId,
        sectionId: finalSectionId,
        subjectId: finalSubjectId,
        isClassTeacher: finalIsClassTeacher,
        isActive: finalIsActive,
      },
    });

    await syncTeacherAssignmentPermissions(finalTeacherId, req.user.id);
    if (Number(finalTeacherId) !== Number(assignment.teacher_id)) {
      await syncTeacherAssignmentPermissions(assignment.teacher_id, req.user.id);
    }

    await audit('teacher_assignments', Number(id), {
      field: 'updated',
      oldValue: JSON.stringify(assignment),
      newValue: JSON.stringify({
        teacher_id: finalTeacherId,
        class_id: finalClassId,
        section_id: finalSectionId,
        subject_id: finalSubjectId,
        is_class_teacher: finalIsClassTeacher,
        is_active: finalIsActive,
      }),
      reason: 'Admin updated teacher assignment',
    }, req);

    res.ok({ id: Number(id) }, 'Teacher assignment updated.');
  } catch (err) { next(err); }
};

exports.deleteAssignment = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    const [[assignment]] = await sequelize.query(`
      SELECT ta.* FROM teacher_assignments ta
      JOIN teachers t ON t.id = ta.teacher_id
      WHERE ta.id = :id AND t.school_id = :schoolId
      LIMIT 1;
    `, { replacements: { id, schoolId } });

    if (!assignment) return res.fail('Assignment not found or unauthorized.', [], 404);

    // Fetch associated session's status
    const [[assocSession]] = await sequelize.query(`
      SELECT id, status, is_locked FROM sessions WHERE id = :sessionId LIMIT 1;
    `, { replacements: { sessionId: assignment.session_id } });
    if (!assocSession || assocSession.status !== 'active' || assocSession.is_locked) {
      return res.fail('The session associated with this assignment is locked or inactive.', [], 422);
    }

    await sequelize.query(`DELETE FROM teacher_assignments WHERE id = :id;`, { replacements: { id } });
    await syncTeacherAssignmentPermissions(assignment.teacher_id, req.user.id);

    await audit('teacher_assignments', Number(id), {
      field: 'deleted',
      oldValue: JSON.stringify(assignment),
      newValue: null,
      reason: 'Admin deleted teacher assignment',
    }, req);

    res.ok({ id: Number(id) }, 'Teacher assignment deleted.');
  } catch (err) {
    if (err.name === 'SequelizeForeignKeyConstraintError') {
      return res.fail('Cannot delete assignment as it is referenced by other records. Try deactivating it instead.', [], 422);
    }
    next(err);
  }
};

async function findTimetableConflict({
  sessionId,
  teacherId,
  classId,
  sectionId,
  dayOfWeek,
  periodNumber,
  roomNumber = null,
  excludeIds = [],
  transaction = null,
}) {
  const cleanIds = (Array.isArray(excludeIds) ? excludeIds : [excludeIds]).map(Number).filter(Boolean);
  const excludeClause = cleanIds.length ? `AND ts.id NOT IN (${cleanIds.join(',')})` : '';
  const formattedDay = dayOfWeek.charAt(0).toUpperCase() + dayOfWeek.slice(1);
  const qOpts = (replacements) => (transaction ? { replacements, transaction } : { replacements });

  const [[teacherConflict]] = await sequelize.query(`
    SELECT ts.id, c.name AS class_name, sec.name AS section_name, CONCAT(t.first_name, ' ', t.last_name) AS teacher_name
    FROM timetable_slots ts
    JOIN classes c ON c.id = ts.class_id
    JOIN sections sec ON sec.id = ts.section_id
    JOIN teachers t ON t.id = ts.teacher_id
    WHERE ts.session_id = :sessionId
      AND ts.teacher_id = :teacherId
      AND ts.day_of_week = :dayOfWeek
      AND ts.period_number = :periodNumber
      AND ts.is_active = true
      ${excludeClause}
    LIMIT 1;
  `, qOpts({ sessionId, teacherId, dayOfWeek, periodNumber }));

  if (teacherConflict) {
    return `Teacher ${teacherConflict.teacher_name} is already scheduled for Period ${periodNumber} on ${formattedDay} in Class ${teacherConflict.class_name} ${teacherConflict.section_name}.`;
  }

  const [[slotConflict]] = await sequelize.query(`
    SELECT ts.id, sub.name AS subject_name, CONCAT(t.first_name, ' ', t.last_name) AS teacher_name
    FROM timetable_slots ts
    JOIN subjects sub ON sub.id = ts.subject_id
    JOIN teachers t ON t.id = ts.teacher_id
    WHERE ts.session_id = :sessionId
      AND ts.class_id = :classId
      AND ts.section_id = :sectionId
      AND ts.day_of_week = :dayOfWeek
      AND ts.period_number = :periodNumber
      AND ts.is_active = true
      ${excludeClause}
    LIMIT 1;
  `, qOpts({ sessionId, classId, sectionId, dayOfWeek, periodNumber }));

  if (slotConflict) {
    return `This class section already has ${slotConflict.subject_name} (${slotConflict.teacher_name}) scheduled in Period ${periodNumber} on ${formattedDay}.`;
  }

  const trimmedRoom = roomNumber ? String(roomNumber).trim() : '';
  if (trimmedRoom) {
    const [[roomConflict]] = await sequelize.query(`
      SELECT ts.id, c.name AS class_name, sec.name AS section_name, sub.name AS subject_name
      FROM timetable_slots ts
      JOIN classes c ON c.id = ts.class_id
      JOIN sections sec ON sec.id = ts.section_id
      JOIN subjects sub ON sub.id = ts.subject_id
      WHERE ts.session_id = :sessionId
        AND LOWER(TRIM(COALESCE(ts.room_number, ''))) = LOWER(:roomNumber)
        AND ts.day_of_week = :dayOfWeek
        AND ts.period_number = :periodNumber
        AND ts.is_active = true
        ${excludeClause}
      LIMIT 1;
    `, qOpts({ sessionId, roomNumber: trimmedRoom, dayOfWeek, periodNumber }));

    if (roomConflict) {
      return `Room ${trimmedRoom} is already booked in Period ${periodNumber} on ${formattedDay} for Class ${roomConflict.class_name} ${roomConflict.section_name} (${roomConflict.subject_name}).`;
    }
  }

  return null;
}

exports.timetable = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const session = await getCurrentSession(schoolId);
    const teacherId = req.query.teacher_id || null;

    const [rows] = await sequelize.query(`
      SELECT
        ts.*,
        CONCAT(u.first_name, ' ', u.last_name) AS teacher_name,
        c.name AS class_name,
        c.stream AS class_stream,
        sec.name AS section_name,
        sub.name AS subject_name,
        COALESCE(ta.is_active, false) AS assignment_active
      FROM timetable_slots ts
      JOIN teachers u ON u.id = ts.teacher_id
      JOIN classes c ON c.id = ts.class_id
      JOIN sections sec ON sec.id = ts.section_id
      JOIN subjects sub ON sub.id = ts.subject_id
      LEFT JOIN teacher_assignments ta
        ON ta.session_id = ts.session_id
       AND ta.class_id = ts.class_id
       AND ta.section_id = ts.section_id
       AND ta.teacher_id = ts.teacher_id
       AND ta.subject_id = ts.subject_id
      WHERE ts.session_id = :sessionId 
        AND u.school_id = :schoolId
        AND (:teacherId::int IS NULL OR ts.teacher_id = :teacherId)
      ORDER BY ts.day_of_week ASC, ts.period_number ASC, u.first_name ASC, u.last_name ASC;
    `, { replacements: { sessionId: session?.id || 0, schoolId, teacherId } });

    res.ok({ session, timetable: rows }, `${rows.length} timetable slot(s) found.`);
  } catch (err) { next(err); }
};

exports.getTimetableConfig = async (req, res, next) => {
  try {
    await sequelize.query(`ALTER TABLE schools ADD COLUMN IF NOT EXISTS timetable_config JSONB DEFAULT NULL;`);
    const [[school]] = await sequelize.query(`
      SELECT timetable_config FROM schools WHERE id = :schoolId LIMIT 1;
    `, { replacements: { schoolId: req.user.school_id } });

    res.ok({ config: school?.timetable_config || null }, 'Timetable configuration retrieved.');
  } catch (err) { next(err); }
};

exports.updateTimetableConfig = async (req, res, next) => {
  try {
    await sequelize.query(`ALTER TABLE schools ADD COLUMN IF NOT EXISTS timetable_config JSONB DEFAULT NULL;`);
    const { periods, breaks = [], showSaturday = true } = req.body;
    if (!periods || typeof periods !== 'object' || Array.isArray(periods) || !Object.keys(periods).length) {
      return res.fail('periods object with at least one period is required.', [], 422);
    }

    const cleanConfig = { periods, breaks: Array.isArray(breaks) ? breaks : [], showSaturday: showSaturday !== false };
    await sequelize.query(`
      UPDATE schools
      SET timetable_config = :config::jsonb,
          updated_at = NOW()
      WHERE id = :schoolId;
    `, {
      replacements: {
        schoolId: req.user.school_id,
        config: JSON.stringify(cleanConfig),
      },
    });

    res.ok({ config: cleanConfig }, 'Timetable configuration saved.');
  } catch (err) { next(err); }
};

exports.createTimetableSlot = async (req, res, next) => {
  try {
    const session = await getCurrentSession(req.user.school_id);
    if (!session) {
      return res.fail('No current session found.', [], 422);
    }
    if (session.status !== 'active' || session.is_locked) {
      return res.fail(`Current session is ${session.status || 'inactive'}${session.is_locked ? ' (locked)' : ''}. Cannot modify timetable.`, [], 422);
    }

    const {
      teacher_id, class_id, section_id, subject_id,
      day_of_week, period_number, start_time, end_time, room_number = null,
    } = req.body;

    requireFields(req.body, ['teacher_id', 'class_id', 'section_id', 'subject_id', 'day_of_week', 'period_number', 'start_time', 'end_time']);
    if (!DAY_NAMES.includes(day_of_week)) {
      return res.fail('Invalid day_of_week.', [], 422);
    }
    const parsedPeriod = Number(period_number);
    if (!Number.isInteger(parsedPeriod) || parsedPeriod < 1) {
      return res.fail('period_number must be a positive integer.', [], 422);
    }
    if (String(end_time) <= String(start_time)) {
      return res.fail('end_time must be after start_time.', [], 422);
    }

    const schoolId = req.user.school_id;

    // Validate active teacher exists in this school
    const [[teacherValid]] = await sequelize.query(`
      SELECT id FROM teachers WHERE id = :teacherId AND school_id = :schoolId AND is_active = true AND is_deleted = false LIMIT 1;
    `, { replacements: { teacherId: teacher_id, schoolId } });
    if (!teacherValid) return res.fail('Active teacher not found or unauthorized.', [], 404);

    // Validate class exists in this school
    const [[classValid]] = await sequelize.query(`
      SELECT id FROM classes WHERE id = :classId AND school_id = :schoolId AND is_deleted = false LIMIT 1;
    `, { replacements: { classId: class_id, schoolId } });
    if (!classValid) return res.fail('Class not found or unauthorized.', [], 404);

    // Validate section belongs to the class
    const [[sectionValid]] = await sequelize.query(`
      SELECT id FROM sections WHERE id = :sectionId AND class_id = :classId AND is_deleted = false LIMIT 1;
    `, { replacements: { sectionId: section_id, classId: class_id } });
    if (!sectionValid) return res.fail('Section not found in the selected class.', [], 404);

    // Validate subject belongs to the class
    const [[subjectValid]] = await sequelize.query(`
      SELECT id FROM subjects WHERE id = :subjectId AND class_id = :classId AND is_deleted = false LIMIT 1;
    `, { replacements: { subjectId: subject_id, classId: class_id } });
    if (!subjectValid) return res.fail('Subject not found in the selected class.', [], 404);

    const [[assignment]] = await sequelize.query(`
      SELECT id
      FROM teacher_assignments
      WHERE session_id = :sessionId
        AND teacher_id = :teacherId
        AND class_id = :classId
        AND section_id = :sectionId
        AND subject_id = :subjectId
        AND is_active = true
      LIMIT 1;
    `, {
      replacements: {
        sessionId: session?.id || 0,
        teacherId: teacher_id,
        classId: class_id,
        sectionId: section_id,
        subjectId: subject_id,
      },
    });

    if (!assignment) {
      return res.fail('The selected teacher is not actively assigned to this subject for the chosen class and section.', [], 422);
    }

    const conflictMsg = await findTimetableConflict({
      sessionId: session?.id || 0,
      teacherId: teacher_id,
      classId: class_id,
      sectionId: section_id,
      dayOfWeek: day_of_week,
      periodNumber: parsedPeriod,
      roomNumber: room_number,
    });
    if (conflictMsg) return res.fail(conflictMsg, [], 422);

    const [[slot]] = await sequelize.query(`
      INSERT INTO timetable_slots (
        session_id, class_id, section_id, teacher_id, subject_id, day_of_week,
        period_number, start_time, end_time, room_number, is_active
      )
      VALUES (
        :sessionId, :classId, :sectionId, :teacherId, :subjectId, :dayOfWeek,
        :periodNumber, :startTime, :endTime, :roomNumber, true
      )
      RETURNING *;
    `, {
      replacements: {
        sessionId: session?.id || 0,
        classId: class_id,
        sectionId: section_id,
        teacherId: teacher_id,
        subjectId: subject_id,
        dayOfWeek: day_of_week,
        periodNumber: period_number,
        startTime: start_time,
        endTime: end_time,
        roomNumber: room_number,
      },
    });

    await audit('timetable_slots', slot.id, {
      field: 'created',
      oldValue: null,
      newValue: `${day_of_week}:${period_number}`,
      reason: 'Admin created timetable slot',
    }, req);

    res.ok({ slot }, 'Timetable slot created.', 201);
  } catch (err) { next(err); }
};

exports.updateTimetableSlot = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    const [[slot]] = await sequelize.query(`
      SELECT ts.*, s.status, s.is_locked FROM timetable_slots ts
      JOIN sessions s ON s.id = ts.session_id
      WHERE ts.id = :id AND s.school_id = :schoolId
      LIMIT 1;
    `, { replacements: { id, schoolId } });

    if (!slot) return res.fail('Timetable slot not found or unauthorized.', [], 404);
    if (slot.status !== 'active' || slot.is_locked) {
      return res.fail(`Timetable session is ${slot.status || 'inactive'}${slot.is_locked ? ' (locked)' : ''}. Cannot modify timetable slot.`, [], 422);
    }

    const fields = [
      'teacher_id', 'class_id', 'section_id', 'subject_id',
      'day_of_week', 'period_number', 'start_time', 'end_time',
      'room_number', 'is_active'
    ];
    const updates = fields.filter((field) => req.body[field] !== undefined);
    if (!updates.length) return res.fail('No timetable fields provided.', [], 422);

    const finalTeacherId = req.body.teacher_id !== undefined ? Number(req.body.teacher_id) : slot.teacher_id;
    const finalClassId = req.body.class_id !== undefined ? Number(req.body.class_id) : slot.class_id;
    const finalSectionId = req.body.section_id !== undefined ? Number(req.body.section_id) : slot.section_id;
    const finalSubjectId = req.body.subject_id !== undefined ? Number(req.body.subject_id) : slot.subject_id;
    const finalDayOfWeek = req.body.day_of_week !== undefined ? req.body.day_of_week : slot.day_of_week;
    const finalPeriodNumber = req.body.period_number !== undefined ? Number(req.body.period_number) : slot.period_number;
    const finalStartTime = req.body.start_time !== undefined ? String(req.body.start_time) : String(slot.start_time);
    const finalEndTime = req.body.end_time !== undefined ? String(req.body.end_time) : String(slot.end_time);
    const finalRoomNumber = req.body.room_number !== undefined ? req.body.room_number : slot.room_number;
    const finalIsActive = req.body.is_active !== undefined ? Boolean(req.body.is_active) : slot.is_active;

    if (req.body.day_of_week !== undefined && !DAY_NAMES.includes(finalDayOfWeek)) {
      return res.fail('Invalid day_of_week.', [], 422);
    }
    if (!Number.isInteger(finalPeriodNumber) || finalPeriodNumber < 1) {
      return res.fail('period_number must be a positive integer.', [], 422);
    }
    if (finalEndTime <= finalStartTime) {
      return res.fail('end_time must be after start_time.', [], 422);
    }

    // Validate teacher exists
    if (req.body.teacher_id !== undefined) {
      const [[teacherValid]] = await sequelize.query(`
        SELECT id FROM teachers WHERE id = :teacherId AND school_id = :schoolId AND is_deleted = false LIMIT 1;
      `, { replacements: { teacherId: finalTeacherId, schoolId } });
      if (!teacherValid) return res.fail('Teacher not found or unauthorized.', [], 404);
    }

    // Validate class exists
    if (req.body.class_id !== undefined) {
      const [[classValid]] = await sequelize.query(`
        SELECT id FROM classes WHERE id = :classId AND school_id = :schoolId AND is_deleted = false LIMIT 1;
      `, { replacements: { classId: finalClassId, schoolId } });
      if (!classValid) return res.fail('Class not found or unauthorized.', [], 404);
    }

    // Validate section belongs to class
    if (req.body.section_id !== undefined || req.body.class_id !== undefined) {
      const [[sectionValid]] = await sequelize.query(`
        SELECT id FROM sections WHERE id = :sectionId AND class_id = :classId AND is_deleted = false LIMIT 1;
      `, { replacements: { sectionId: finalSectionId, classId: finalClassId } });
      if (!sectionValid) return res.fail('Section not found in the selected class.', [], 404);
    }

    // Validate subject belongs to class
    if (req.body.subject_id !== undefined || req.body.class_id !== undefined) {
      const [[subjectValid]] = await sequelize.query(`
        SELECT id FROM subjects WHERE id = :subjectId AND class_id = :classId AND is_deleted = false LIMIT 1;
      `, { replacements: { subjectId: finalSubjectId, classId: finalClassId } });
      if (!subjectValid) return res.fail('Subject not found in the selected class.', [], 404);
    }

    // Validate teacher assignment
    if (
      req.body.teacher_id !== undefined ||
      req.body.class_id !== undefined ||
      req.body.section_id !== undefined ||
      req.body.subject_id !== undefined
    ) {
      const [[assignment]] = await sequelize.query(`
        SELECT id
        FROM teacher_assignments
        WHERE session_id = :sessionId
          AND teacher_id = :teacherId
          AND class_id = :classId
          AND section_id = :sectionId
          AND subject_id = :subjectId
          AND is_active = true
        LIMIT 1;
      `, {
        replacements: {
          sessionId: slot.session_id,
          teacherId: finalTeacherId,
          classId: finalClassId,
          sectionId: finalSectionId,
          subjectId: finalSubjectId,
        },
      });

      if (!assignment) {
        return res.fail('The teacher is not actively assigned to this subject for the chosen class and section.', [], 422);
      }
    }

    if (finalIsActive) {
      const conflictMsg = await findTimetableConflict({
        sessionId: slot.session_id,
        teacherId: finalTeacherId,
        classId: finalClassId,
        sectionId: finalSectionId,
        dayOfWeek: finalDayOfWeek,
        periodNumber: finalPeriodNumber,
        roomNumber: finalRoomNumber,
        excludeIds: [Number(id)],
      });
      if (conflictMsg) return res.fail(conflictMsg, [], 422);
    }

    const setClause = updates.map((field) => `${field} = :${field}`).join(', ');
    // Bug #8 fix: build explicit replacements from allowed fields only — never spread raw req.body into SQL
    const safeReplacements = { id };
    updates.forEach((field) => { safeReplacements[field] = req.body[field]; });
    await sequelize.query(`
      UPDATE timetable_slots
      SET ${setClause}
      WHERE id = :id;
    `, { replacements: safeReplacements });

    await audit('timetable_slots', Number(id), {
      field: 'updated',
      oldValue: JSON.stringify(slot),
      newValue: JSON.stringify({ ...slot, ...req.body }),
      reason: 'Admin updated timetable slot details',
    }, req);

    res.ok({ id: Number(id) }, 'Timetable slot updated.');
  } catch (err) { next(err); }
};

exports.deleteTimetableSlot = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    const [[slot]] = await sequelize.query(`
      SELECT ts.*, s.status, s.is_locked FROM timetable_slots ts
      JOIN sessions s ON s.id = ts.session_id
      WHERE ts.id = :id AND s.school_id = :schoolId
      LIMIT 1;
    `, { replacements: { id, schoolId } });

    if (!slot) return res.fail('Timetable slot not found or unauthorized.', [], 404);
    if (slot.status !== 'active' || slot.is_locked) {
      return res.fail(`Timetable session is ${slot.status || 'inactive'}${slot.is_locked ? ' (locked)' : ''}. Cannot modify timetable slot.`, [], 422);
    }

    await sequelize.query(`DELETE FROM timetable_slots WHERE id = :id;`, { replacements: { id } });

    await audit('timetable_slots', Number(id), {
      field: 'deleted',
      oldValue: JSON.stringify(slot),
      newValue: null,
      reason: 'Admin deleted timetable slot',
    }, req);

    res.ok({ id: Number(id) }, 'Timetable slot deleted.');
  } catch (err) { next(err); }
};

exports.swapTimetableSlots = async (req, res, next) => {
  const tx = await sequelize.transaction();
  try {
    const { slot_a_id, slot_b_id } = req.body;
    requireFields(req.body, ['slot_a_id', 'slot_b_id']);
    const idA = Number(slot_a_id);
    const idB = Number(slot_b_id);
    if (!idA || !idB || idA === idB) {
      await tx.rollback();
      return res.fail('Two distinct valid slot IDs are required to swap.', [], 422);
    }

    const schoolId = req.user.school_id;
    const [rows] = await sequelize.query(`
      SELECT ts.*, s.status, s.is_locked
      FROM timetable_slots ts
      JOIN sessions s ON s.id = ts.session_id
      WHERE ts.id IN (:idA, :idB) AND s.school_id = :schoolId;
    `, { replacements: { idA, idB, schoolId }, transaction: tx });

    if (rows.length !== 2) {
      await tx.rollback();
      return res.fail('One or both timetable slots were not found.', [], 404);
    }
    const slotA = rows.find((r) => Number(r.id) === idA);
    const slotB = rows.find((r) => Number(r.id) === idB);

    if (slotA.session_id !== slotB.session_id) {
      await tx.rollback();
      return res.fail('Cannot swap slots from different academic sessions.', [], 422);
    }
    if (slotA.status !== 'active' || slotA.is_locked) {
      await tx.rollback();
      return res.fail('Timetable session is locked or inactive.', [], 422);
    }

    // Verify swapping positions does not conflict with any third active slot
    if (slotA.is_active) {
      const msgA = await findTimetableConflict({
        sessionId: slotA.session_id,
        teacherId: slotA.teacher_id,
        classId: slotA.class_id,
        sectionId: slotA.section_id,
        dayOfWeek: slotB.day_of_week,
        periodNumber: slotB.period_number,
        roomNumber: slotA.room_number,
        excludeIds: [idA, idB],
        transaction: tx,
      });
      if (msgA) {
        await tx.rollback();
        return res.fail(`Swap blocked: ${msgA}`, [], 422);
      }
    }

    if (slotB.is_active) {
      const msgB = await findTimetableConflict({
        sessionId: slotB.session_id,
        teacherId: slotB.teacher_id,
        classId: slotB.class_id,
        sectionId: slotB.section_id,
        dayOfWeek: slotA.day_of_week,
        periodNumber: slotA.period_number,
        roomNumber: slotB.room_number,
        excludeIds: [idA, idB],
        transaction: tx,
      });
      if (msgB) {
        await tx.rollback();
        return res.fail(`Swap blocked: ${msgB}`, [], 422);
      }
    }

    await sequelize.query(`
      UPDATE timetable_slots
      SET day_of_week = :dayOfWeek,
          period_number = :periodNumber,
          start_time = :startTime,
          end_time = :endTime,
          updated_at = NOW()
      WHERE id = :id;
    `, {
      replacements: {
        id: idA,
        dayOfWeek: slotB.day_of_week,
        periodNumber: slotB.period_number,
        startTime: slotB.start_time,
        endTime: slotB.end_time,
      },
      transaction: tx,
    });

    await sequelize.query(`
      UPDATE timetable_slots
      SET day_of_week = :dayOfWeek,
          period_number = :periodNumber,
          start_time = :startTime,
          end_time = :endTime,
          updated_at = NOW()
      WHERE id = :id;
    `, {
      replacements: {
        id: idB,
        dayOfWeek: slotA.day_of_week,
        periodNumber: slotA.period_number,
        startTime: slotA.start_time,
        endTime: slotA.end_time,
      },
      transaction: tx,
    });

    await tx.commit();

    await audit('timetable_slots', idA, {
      field: 'swapped',
      oldValue: `${slotA.day_of_week}:${slotA.period_number}`,
      newValue: `${slotB.day_of_week}:${slotB.period_number}`,
      reason: `Swapped with timetable slot #${idB}`,
    }, req);

    res.ok({ slot_a_id: idA, slot_b_id: idB }, 'Timetable slots swapped successfully.');
  } catch (err) {
    if (tx) await tx.rollback();
    next(err);
  }
};

exports.copyTimetableDay = async (req, res, next) => {
  const tx = await sequelize.transaction();
  try {
    const schoolId = req.user.school_id;
    const session = await getCurrentSession(schoolId);
    if (!session) {
      await tx.rollback();
      return res.fail('No current session found.', [], 422);
    }
    if (session.status !== 'active' || session.is_locked) {
      await tx.rollback();
      return res.fail('Current session is locked or inactive.', [], 422);
    }

    const { source_day, target_days, class_id = null, section_id = null, teacher_id = null } = req.body;
    if (!DAY_NAMES.includes(source_day)) {
      await tx.rollback();
      return res.fail('Invalid source_day.', [], 422);
    }
    const cleanTargets = (Array.isArray(target_days) ? target_days : []).filter(
      (d) => DAY_NAMES.includes(d) && d !== source_day
    );
    if (!cleanTargets.length) {
      await tx.rollback();
      return res.fail('Select at least one target day different from source_day.', [], 422);
    }

    const [sourceSlots] = await sequelize.query(`
      SELECT ts.*
      FROM timetable_slots ts
      JOIN teachers t ON t.id = ts.teacher_id
      WHERE ts.session_id = :sessionId
        AND t.school_id = :schoolId
        AND ts.day_of_week = :sourceDay
        AND ts.is_active = true
        AND (:classId::int IS NULL OR ts.class_id = :classId)
        AND (:sectionId::int IS NULL OR ts.section_id = :sectionId)
        AND (:teacherId::int IS NULL OR ts.teacher_id = :teacherId)
      ORDER BY ts.period_number ASC;
    `, {
      replacements: {
        sessionId: session.id,
        schoolId,
        sourceDay: source_day,
        classId: class_id ? Number(class_id) : null,
        sectionId: section_id ? Number(section_id) : null,
        teacherId: teacher_id ? Number(teacher_id) : null,
      },
      transaction: tx,
    });

    if (!sourceSlots.length) {
      await tx.rollback();
      return res.fail(`No active slots found on ${source_day} matching your filters.`, [], 422);
    }

    let createdCount = 0;
    const skipped = [];

    for (const targetDay of cleanTargets) {
      for (const s of sourceSlots) {
        const conflict = await findTimetableConflict({
          sessionId: session.id,
          teacherId: s.teacher_id,
          classId: s.class_id,
          sectionId: s.section_id,
          dayOfWeek: targetDay,
          periodNumber: s.period_number,
          roomNumber: s.room_number,
          transaction: tx,
        });
        if (conflict) {
          skipped.push({ day: targetDay, period: s.period_number, reason: conflict });
          continue;
        }
        await sequelize.query(`
          INSERT INTO timetable_slots (
            session_id, class_id, section_id, teacher_id, subject_id, day_of_week,
            period_number, start_time, end_time, room_number, is_active
          )
          VALUES (
            :sessionId, :classId, :sectionId, :teacherId, :subjectId, :dayOfWeek,
            :periodNumber, :startTime, :endTime, :roomNumber, true
          );
        `, {
          replacements: {
            sessionId: session.id,
            classId: s.class_id,
            sectionId: s.section_id,
            teacherId: s.teacher_id,
            subjectId: s.subject_id,
            dayOfWeek: targetDay,
            periodNumber: s.period_number,
            startTime: s.start_time,
            endTime: s.end_time,
            roomNumber: s.room_number,
          },
          transaction: tx,
        });
        createdCount += 1;
      }
    }

    await tx.commit();

    res.ok(
      { created_count: createdCount, skipped_count: skipped.length, skipped },
      `Copied ${createdCount} slot(s)${skipped.length ? ` (${skipped.length} skipped due to conflicts)` : ''}.`
    );
  } catch (err) {
    if (tx) await tx.rollback();
    next(err);
  }
};

exports.homework = async (req, res, next) => {
  try {
    const session = await getCurrentSession(req.user.school_id);
    const [rows] = await sequelize.query(`
      SELECT
        h.*,
        CONCAT(u.first_name, ' ', u.last_name) AS teacher_name,
        c.name AS class_name,
        c.stream AS class_stream,
        sec.name AS section_name,
        sub.name AS subject_name,
        COUNT(DISTINCT e.id) AS student_count,
        COUNT(hs.id) FILTER (WHERE hs.status IN ('submitted', 'graded')) AS submitted_count
      FROM homework h
      JOIN teachers u ON u.id = h.teacher_id
      JOIN classes c ON c.id = h.class_id
      JOIN sections sec ON sec.id = h.section_id
      JOIN subjects sub ON sub.id = h.subject_id
      LEFT JOIN enrollments e
        ON e.class_id = h.class_id
       AND e.section_id = h.section_id
       AND e.session_id = h.session_id
       AND e.status = 'active'
      LEFT JOIN homework_submissions hs
        ON hs.homework_id = h.id
       AND hs.enrollment_id = e.id
      WHERE h.session_id = :sessionId
        AND u.school_id = :schoolId
        AND u.is_deleted = false
      GROUP BY h.id, u.id, c.id, c.name, c.stream, sec.id, sec.name, sub.id, sub.name
      ORDER BY h.created_at DESC;
    `, { 
      replacements: { 
        sessionId: session?.id || 0,
        schoolId: req.user.school_id
      } 
    });

    res.ok({ homework: rows }, `${rows.length} homework item(s) found.`);
  } catch (err) { next(err); }
};

exports.updateHomework = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const schoolId = req.user.school_id;
    if (!['active', 'completed', 'cancelled'].includes(status)) {
      return res.fail('Invalid homework status.', [], 422);
    }

    const [[homework]] = await sequelize.query(`
      SELECT h.id, h.status, s.status AS session_status, s.is_locked FROM homework h
      JOIN teachers t ON t.id = h.teacher_id
      JOIN sessions s ON s.id = h.session_id
      WHERE h.id = :id AND t.school_id = :schoolId
      LIMIT 1;
    `, { replacements: { id, schoolId } });
    if (!homework) return res.fail('Homework not found or unauthorized.', [], 404);
    if (homework.session_status !== 'active' || homework.is_locked) {
      return res.fail(`Session is ${homework.session_status || 'inactive'}${homework.is_locked ? ' (locked)' : ''}. Cannot modify homework.`, [], 422);
    }

    await sequelize.query(`
      UPDATE homework
      SET status = :status,
          updated_at = NOW()
      WHERE id = :id;
    `, { replacements: { id, status } });

    await audit('homework', Number(id), {
      field: 'status',
      oldValue: homework.status,
      newValue: status,
      reason: 'Admin updated homework status',
    }, req);

    res.ok({ id: Number(id), status }, 'Homework status updated.');
  } catch (err) { next(err); }
};

exports.notices = async (req, res, next) => {
  try {
    const { teacher_id, role, startDate, endDate, limit = 7 } = req.query;

    let whereClause = 'WHERE (u.school_id = :schoolId OR admin.school_id = :schoolId)';
    const replacements = { schoolId: req.user.school_id };

    if (teacher_id) {
      whereClause += ' AND n.teacher_id = :teacherId';
      replacements.teacherId = teacher_id;
    }

    if (role) {
      if (role === 'teacher') {
        whereClause += ' AND n.teacher_id IS NOT NULL';
      } else {
        whereClause += ' AND n.created_by_role = :role';
        replacements.role = role;
      }
    }

    if (startDate) {
      whereClause += ' AND n.publish_date >= :startDate';
      replacements.startDate = startDate;
    }

    if (endDate) {
      whereClause += ' AND n.publish_date <= :endDate';
      replacements.endDate = endDate;
    }

    const [rows] = await sequelize.query(`
      SELECT
        n.*,
        COALESCE(NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), ''), admin.name) AS teacher_name,
        COALESCE(n.created_by_role, 'teacher') AS teacher_role,
        CONCAT(tu.first_name, ' ', tu.last_name) AS target_teacher_name,
        CONCAT(ts.first_name, ' ', ts.last_name) AS target_student_name,
        c.name AS class_name,
        c.stream AS class_stream,
        sec.name AS section_name,
        sub.name AS subject_name,
        COUNT(DISTINCT nr.id) AS teacher_read_count,
        COUNT(DISTINCT snr.id) AS student_read_count
      FROM teacher_notices n
      LEFT JOIN teachers u ON u.id = n.teacher_id
      LEFT JOIN users admin ON admin.id = n.created_by_user_id
      LEFT JOIN teachers tu ON tu.id = n.target_teacher_id
      LEFT JOIN students ts ON ts.id = n.target_student_id
      LEFT JOIN classes c ON c.id = n.class_id
      LEFT JOIN sections sec ON sec.id = n.section_id
      LEFT JOIN subjects sub ON sub.id = n.subject_id
      LEFT JOIN teacher_notice_reads nr ON nr.notice_id = n.id
      LEFT JOIN student_notice_reads snr ON snr.notice_id = n.id
      ${whereClause}
      GROUP BY n.id, u.id, u.first_name, u.last_name, admin.id, admin.name, tu.id, tu.first_name, tu.last_name, ts.id, ts.first_name, ts.last_name, c.id, c.name, c.stream, sec.id, sec.name, sub.id, sub.name
      ORDER BY n.publish_date DESC
      LIMIT :limit;
    `, {
      replacements: { ...replacements, limit: Number(limit) },
    });

    res.ok({ notices: rows }, `${rows.length} notice(s) found.`);
  } catch (err) { next(err); }
};

exports.createNotice = async (req, res, next) => {
  try {
    const { notifyAllTeachers, notifyAllStudents, notifyClass, notifySubject, sendNotification } = require('../utils/notification');
    const {
      title,
      content,
      category = 'general',
      target_scope,
      class_id = null,
      section_id = null,
      subject_id = null,
      target_student_id = null,
      target_teacher_id = null,
      attachment_path = null,
      publish_date = new Date(),
      expiry_date = null,
      posted_by_teacher_id = null, // Allow specifying a teacher ID if posted on behalf of one
    } = req.body;

    let resolvedExpiryDate = expiry_date;
    if (resolvedExpiryDate && /^\d{4}-\d{2}-\d{2}$/.test(resolvedExpiryDate)) {
      resolvedExpiryDate = `${resolvedExpiryDate}T23:59:59`;
    }

    const allowedCategories = new Set(['general', 'homework', 'exam', 'event', 'holiday', 'other', 'fee']);
    const allowedScopes = new Set(['teachers', 'all_students', 'specific_section', 'specific_student', 'specific_teacher', 'specific_subject', 'whole_class', 'whole_school']);
    if (!title || !content || !target_scope) return res.fail('title, content and target_scope are required.', [], 422);
    if (!allowedCategories.has(category)) return res.fail('category is invalid.', [], 422);
    if (!allowedScopes.has(target_scope)) return res.fail('target_scope is invalid.', [], 422);
    if (resolvedExpiryDate && publish_date) {
      const expiry = new Date(resolvedExpiryDate).toISOString().slice(0, 10);
      const publish = new Date(publish_date).toISOString().slice(0, 10);
      if (expiry < publish) {
        return res.fail('expiry_date cannot be earlier than publish_date.', [], 422);
      }
    }
    if ((target_scope === 'specific_section' || target_scope === 'whole_class') && !class_id) {
      return res.fail('class_id is required for class or section notices.', [], 422);
    }
    if (target_scope === 'specific_subject' && (!class_id || !subject_id)) {
      return res.fail('class_id and subject_id are required for subject-wise notices.', [], 422);
    }
    if (target_scope === 'specific_student' && !target_student_id) {
      return res.fail('target_student_id is required for student-wise notices.', [], 422);
    }
    if (target_scope === 'specific_teacher' && !target_teacher_id) {
      return res.fail('target_teacher_id is required for teacher-wise notices.', [], 422);
    }

    const schoolId = req.user.school_id;

    if (posted_by_teacher_id) {
      const [[teacherValid]] = await sequelize.query(`
        SELECT id FROM teachers WHERE id = :teacherId AND school_id = :schoolId AND is_deleted = false LIMIT 1;
      `, { replacements: { teacherId: posted_by_teacher_id, schoolId } });
      if (!teacherValid) return res.fail('Posted by teacher not found or unauthorized.', [], 404);
    }

    if (target_teacher_id) {
      const [[teacherValid]] = await sequelize.query(`
        SELECT id FROM teachers WHERE id = :teacherId AND school_id = :schoolId AND is_deleted = false LIMIT 1;
      `, { replacements: { teacherId: target_teacher_id, schoolId } });
      if (!teacherValid) return res.fail('Target teacher not found or unauthorized.', [], 404);
    }

    if (target_student_id) {
      const [[studentValid]] = await sequelize.query(`
        SELECT id FROM students WHERE id = :studentId AND school_id = :schoolId AND is_deleted = false LIMIT 1;
      `, { replacements: { studentId: target_student_id, schoolId } });
      if (!studentValid) return res.fail('Target student not found or unauthorized.', [], 404);
    }

    if (class_id) {
      const [[classValid]] = await sequelize.query(`
        SELECT id FROM classes WHERE id = :classId AND school_id = :schoolId AND is_deleted = false LIMIT 1;
      `, { replacements: { classId: class_id, schoolId } });
      if (!classValid) return res.fail('Class not found or unauthorized.', [], 404);
    }

    if (section_id) {
      const [[sectionValid]] = await sequelize.query(`
        SELECT id FROM sections WHERE id = :sectionId AND class_id = :classId AND is_deleted = false LIMIT 1;
      `, { replacements: { sectionId: section_id, classId: class_id || 0 } });
      if (!sectionValid) return res.fail('Section not found or unauthorized.', [], 404);
    }

    if (subject_id) {
      const [[subjectValid]] = await sequelize.query(`
        SELECT id FROM subjects WHERE id = :subjectId AND class_id = :classId AND is_deleted = false LIMIT 1;
      `, { replacements: { subjectId: subject_id, classId: class_id || 0 } });
      if (!subjectValid) return res.fail('Subject not found or unauthorized.', [], 404);
    }

    // Handle attribution properly
    let teacherId = null;
    let createdByUserId = null;
    let createdByRole = req.user.role;

    if (req.user.role === 'teacher') {
      teacherId = req.user.id;
    } else {
      createdByUserId = req.user.id;
      // If admin is posting on behalf of a teacher
      if (posted_by_teacher_id) {
        teacherId = posted_by_teacher_id;
      }
    }

    const attachmentPath = req.file ? req.file.path.replace(/\\/g, '/') : (attachment_path || null);

    const [[notice]] = await sequelize.query(`
      INSERT INTO teacher_notices (
        teacher_id, created_by_user_id, created_by_role,
        class_id, section_id, subject_id, target_student_id, target_teacher_id,
        title, content, category, target_scope, attachment_path,
        publish_date, expiry_date, is_active, created_at, updated_at
      )
      VALUES (
        :teacherId, :createdByUserId, :createdByRole,
        :classId, :sectionId, :subjectId, :targetStudentId, :targetTeacherId,
        :title, :content, :category, :targetScope, :attachmentPath,
        :publishDate, :expiryDate, true, NOW(), NOW()
      )
      RETURNING *;
    `, {
      replacements: {
        teacherId,
        createdByUserId,
        createdByRole,
        classId: class_id,
        sectionId: section_id,
        subjectId: subject_id,
        targetStudentId: target_student_id,
        targetTeacherId: target_teacher_id,
        title,
        content,
        category,
        targetScope: target_scope,
        attachmentPath,
        publishDate: publish_date,
        expiryDate: resolvedExpiryDate,
      },
    });

    const pushTitle = `New Notice: ${title}`;
    const pushContent = content.length > 100 ? content.substring(0, 97) + '...' : content;
    const data = { notice_id: notice.id, category };

    if (target_scope === 'all_students') {
      await notifyAllStudents(req.user.school_id, pushTitle, pushContent, 'notice', data);
    } else if (target_scope === 'whole_school') {
      await Promise.all([
        notifyAllStudents(req.user.school_id, pushTitle, pushContent, 'notice', data),
        notifyAllTeachers(req.user.school_id, pushTitle, pushContent, 'notice', data),
      ]);
    } else if (target_scope === 'teachers') {
      await notifyAllTeachers(req.user.school_id, pushTitle, pushContent, 'notice', data);
    } else if (target_scope === 'specific_section' || target_scope === 'whole_class') {
      await notifyClass(class_id, section_id, pushTitle, pushContent, 'notice', data);
    } else if (target_scope === 'specific_subject') {
      await notifySubject(subject_id, pushTitle, pushContent, 'notice', data);
    } else if (target_scope === 'specific_student') {
      await sendNotification({ studentId: target_student_id, title: pushTitle, content: pushContent, type: 'notice', data });
    } else if (target_scope === 'specific_teacher') {
      await sendNotification({ teacherId: target_teacher_id, title: pushTitle, content: pushContent, type: 'notice', data });
    }

    await audit('teacher_notices', notice.id, {
      field: 'created',
      oldValue: null,
      newValue: title,
      reason: 'Admin notice posted',
    }, req);

    res.ok({ notice }, 'Notice posted successfully.', 201);
  } catch (err) { next(err); }
};

exports.updateNotice = async (req, res, next) => {
  try {
    const { id } = req.params;
    const [[notice]] = await sequelize.query(`
      SELECT n.id, n.title, n.category, n.is_active, n.expiry_date
      FROM teacher_notices n
      LEFT JOIN teachers t ON t.id = n.teacher_id
      LEFT JOIN users u ON u.id = n.created_by_user_id
      WHERE n.id = :id
        AND (t.school_id = :schoolId OR u.school_id = :schoolId)
      LIMIT 1;
    `, { replacements: { id, schoolId: req.user.school_id } });
    if (!notice) return res.fail('Notice not found.', [], 404);

    const attachmentPath = req.file ? req.file.path.replace(/\\/g, '/') : undefined;

    let finalExpiryDate = req.body.hasOwnProperty('expiry_date') ? (req.body.expiry_date || null) : null;
    if (finalExpiryDate && /^\d{4}-\d{2}-\d{2}$/.test(finalExpiryDate)) {
      finalExpiryDate = `${finalExpiryDate}T23:59:59`;
    }

    await sequelize.query(`
      UPDATE teacher_notices
      SET title = COALESCE(:title, title),
          content = COALESCE(:content, content),
          category = COALESCE(:category, category),
          attachment_path = COALESCE(:attachmentPath, attachment_path),
          is_active = COALESCE(:isActive, is_active),
          expiry_date = CASE WHEN :expiryDateChanged THEN :expiryDate ELSE expiry_date END,
          updated_at = NOW()
      WHERE id = :id;
    `, {
      replacements: {
        id,
        title: req.body.title || null,
        content: req.body.content || null,
        category: req.body.category || null,
        attachmentPath: attachmentPath || null,
        isActive: req.body.is_active !== undefined ? req.body.is_active : null,
        expiryDate: finalExpiryDate,
        expiryDateChanged: req.body.hasOwnProperty('expiry_date'),
      },
    });

    const noticeAuditChanges = [];
    if (req.body.title !== undefined && req.body.title !== notice.title) {
      noticeAuditChanges.push({ field: 'title', oldValue: notice.title, newValue: req.body.title, reason: 'Admin updated teacher notice' });
    }
    if (req.body.category !== undefined && req.body.category !== notice.category) {
      noticeAuditChanges.push({ field: 'category', oldValue: notice.category, newValue: req.body.category, reason: 'Admin updated teacher notice' });
    }
    if (req.body.is_active !== undefined && req.body.is_active !== notice.is_active) {
      noticeAuditChanges.push({ field: 'is_active', oldValue: notice.is_active, newValue: req.body.is_active, reason: 'Admin updated teacher notice' });
    }
    if (req.body.hasOwnProperty('expiry_date')) {
      noticeAuditChanges.push({ field: 'expiry_date', oldValue: notice.expiry_date, newValue: finalExpiryDate, reason: 'Admin updated teacher notice' });
    }
    if (!noticeAuditChanges.length) {
      noticeAuditChanges.push({ field: 'updated', oldValue: null, newValue: req.body.title || notice.title, reason: 'Admin updated teacher notice' });
    }
    await audit('teacher_notices', Number(id), noticeAuditChanges, req);

    res.ok({ id: Number(id) }, 'Teacher notice updated.');
  } catch (err) { next(err); }
};

exports.leaves = async (req, res, next) => {
  try {
      const teacherId = req.query.teacher_id || null;
      const [rows] = await sequelize.query(`
      SELECT
        tl.*,
        CONCAT(u.first_name, ' ', u.last_name) AS teacher_name,
        reviewer.name AS reviewed_by_name
      FROM teacher_leaves tl
      JOIN teachers u ON u.id = tl.teacher_id
      LEFT JOIN users reviewer ON reviewer.id = tl.reviewed_by
      WHERE u.school_id = :schoolId
        AND u.is_deleted = false
        AND (:teacherId::int IS NULL OR tl.teacher_id = :teacherId)
      ORDER BY CASE WHEN tl.status = 'pending' THEN 0 ELSE 1 END, tl.created_at DESC;
    `, {
      replacements: {
        schoolId: req.user.school_id,
        teacherId,
      },
    });

    res.ok({ applications: rows }, `${rows.length} leave application(s) found.`);
  } catch (err) { next(err); }
};

const { sendNotification } = require('../utils/notification');

exports.reviewLeave = async (req, res, next) => {
  const tx = await sequelize.transaction();
  try {
    const session = await getCurrentSession(req.user.school_id);
    if (!session) {
      await tx.rollback();
      return res.fail('No current session found.', [], 422);
    }
    if (session.status !== 'active' || session.is_locked) {
      await tx.rollback();
      return res.fail(`Current session is ${session.status || 'inactive'}${session.is_locked ? ' (locked)' : ''}. Cannot review leave.`, [], 422);
    }

    const { id } = req.params;
    const { status, review_note = null } = req.body;
    if (!['approved', 'rejected'].includes(status)) {
      await tx.rollback();
      return res.fail('status must be approved or rejected.', [], 422);
    }

    const [[leave]] = await sequelize.query(`
      SELECT tl.*, t.first_name, t.last_name
      FROM teacher_leaves tl
      JOIN teachers t ON t.id = tl.teacher_id
      WHERE tl.id = :id
        AND t.school_id = :schoolId
        AND t.is_deleted = false
      LIMIT 1;
    `, {
      replacements: {
        id,
        schoolId: req.user.school_id,
      },
      transaction: tx,
    });

    if (!leave) {
      await tx.rollback();
      return res.fail('Leave application not found.', [], 404);
    }
    if (leave.status !== 'pending') {
      await tx.rollback();
      return res.fail('Only pending leave applications can be reviewed.', [], 422);
    }

    await sequelize.query(`
      UPDATE teacher_leaves
      SET status = :status,
          reviewed_by = :reviewedBy,
          review_note = :reviewNote,
          reviewed_at = NOW(),
          updated_at = NOW()
      WHERE id = :id;
    `, {
      replacements: {
        id,
        status,
        reviewedBy: req.user.id,
        reviewNote: review_note,
      },
      transaction: tx,
    });

    if (status === 'approved' && leave.leave_type !== 'without_pay') {
      // Bug #2 fix: reuse already-fetched session from top of function — no second DB call needed
      await ensureTeacherLeaveBalances(leave.teacher_id, session?.id || 0, tx);

      await sequelize.query(`
        UPDATE leave_balances
        SET used = used + :daysCount,
            remaining = remaining - :daysCount,
            updated_at = NOW()
        WHERE teacher_id = :teacherId
          AND session_id = :sessionId
          AND leave_type = :leaveType;
      `, {
        replacements: {
          teacherId: leave.teacher_id,
          sessionId: session?.id || 0,
          leaveType: leave.leave_type,
          daysCount: leave.days_count,
        },
        transaction: tx,
      });
    }

    await tx.commit();

    // FCM Notification
    await sendNotification({
      teacherId: leave.teacher_id,
      title: `Leave ${status === 'approved' ? 'Approved' : 'Rejected'}`,
      content: `Your leave request for ${leave.from_date} to ${leave.to_date} has been ${status}.${review_note ? ' Note: ' + review_note : ''}`,
      type: 'leave_status',
      data: { leave_id: leave.id, status }
    }).catch(err => console.error('FCM Error (Leave):', err));

    // Create System Notice
    await sequelize.query(`
      INSERT INTO notices (
        school_id, title, body, posted_by_user_id, posted_by_role, audience, 
        target_teacher_id, priority, created_at, updated_at
      ) VALUES (
        :schoolId, :title, :body, :userId, :role, 'specific_teacher',
        :targetTeacherId, 'info', NOW(), NOW()
      )
    `, {
      replacements: {
        schoolId: req.user.school_id,
        title: `Leave ${status.charAt(0).toUpperCase() + status.slice(1)}`,
        body: `Your leave request for ${leave.from_date} to ${leave.to_date} has been ${status}.${review_note ? ' Note: ' + review_note : ''}`,
        userId: req.user.id,
        role: req.user.role,
        targetTeacherId: leave.teacher_id
      }
    }).catch(err => console.error('Notice Error (Leave):', err));

    await audit('teacher_leaves', Number(id), {
      field: 'status',
      oldValue: leave.status,
      newValue: status,
      reason: 'Admin reviewed leave application',
    }, req);

    res.ok({ id: Number(id), status }, 'Leave application reviewed.');
  } catch (err) {
    if (tx) await tx.rollback();
    next(err);
  }
};

exports.correctionRequests = async (req, res, next) => {
  try {
    const [rows] = await sequelize.query(`
      SELECT
        pcr.*,
        CONCAT(u.first_name, ' ', u.last_name) AS teacher_name,
        reviewer.name AS reviewed_by_name
      FROM profile_correction_requests pcr
      JOIN teachers u ON u.id = pcr.teacher_id
      LEFT JOIN users reviewer ON reviewer.id = pcr.reviewed_by
      WHERE u.school_id = :schoolId
        AND u.is_deleted = false
      ORDER BY CASE WHEN pcr.status = 'pending' THEN 0 ELSE 1 END, pcr.created_at DESC;
    `, {
      replacements: {
        schoolId: req.user.school_id,
      },
    });

    res.ok({ requests: rows }, `${rows.length} correction request(s) found.`);
  } catch (err) { next(err); }
};

exports.reviewCorrectionRequest = async (req, res, next) => {
  const tx = await sequelize.transaction();
  try {
    const { id } = req.params;
    const { status, review_note = null } = req.body;
    if (!['approved', 'rejected'].includes(status)) {
      await tx.rollback();
      return res.fail('status must be approved or rejected.', [], 422);
    }

    const [[request]] = await sequelize.query(`
      SELECT pcr.*
      FROM profile_correction_requests pcr
      JOIN teachers teacher ON teacher.id = pcr.teacher_id
      WHERE pcr.id = :id
        AND teacher.school_id = :schoolId
        AND teacher.is_deleted = false
      LIMIT 1;
    `, {
      replacements: {
        id,
        schoolId: req.user.school_id,
      },
      transaction: tx,
    });

    if (!request) {
      await tx.rollback();
      return res.fail('Correction request not found.', [], 404);
    }
    if (request.status !== 'pending') {
      await tx.rollback();
      return res.fail('Only pending correction requests can be reviewed.', [], 422);
    }

    const allowedFields = new Set(['phone', 'email', 'address', 'first_name', 'last_name', 'department', 'designation', 'joining_date', 'employee_id', 'date_of_birth', 'gender']);
    ['highest_qualification', 'specialization', 'university_name', 'graduation_year', 'years_of_experience'].forEach((field) => allowedFields.add(field));
    if (status === 'approved' && !allowedFields.has(request.field_name)) {
      await tx.rollback();
      return res.fail('This profile field cannot be updated from correction requests.', [], 422);
    }

    if (status === 'approved') {
      let coercedValue = request.requested_value != null ? String(request.requested_value).trim() : '';

      if (['first_name', 'last_name', 'email'].includes(request.field_name) && !coercedValue) {
        await tx.rollback();
        return res.fail(`${request.field_name} cannot be empty.`, [], 422);
      }

      if (request.field_name === 'graduation_year') {
        const yr = Number(coercedValue);
        if (!Number.isInteger(yr) || yr < 1950 || yr > 2100) {
          await tx.rollback();
          return res.fail('graduation_year must be a valid 4-digit year (1950–2100).', [], 422);
        }
        coercedValue = yr;
      } else if (request.field_name === 'years_of_experience') {
        const exp = Number(coercedValue);
        if (!Number.isFinite(exp) || exp < 0 || exp > 70) {
          await tx.rollback();
          return res.fail('years_of_experience must be a valid non-negative number.', [], 422);
        }
        coercedValue = exp;
      } else if (['date_of_birth', 'joining_date'].includes(request.field_name)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(coercedValue) || Number.isNaN(Date.parse(coercedValue))) {
          await tx.rollback();
          return res.fail(`${request.field_name} must be a valid date (YYYY-MM-DD).`, [], 422);
        }
      } else if (request.field_name === 'gender') {
        coercedValue = coercedValue.toLowerCase();
        if (!['male', 'female', 'other'].includes(coercedValue)) {
          await tx.rollback();
          return res.fail('gender must be male, female, or other.', [], 422);
        }
      }

      if (request.field_name === 'email') {
        const [[dupEmail]] = await sequelize.query(`
          SELECT id FROM teachers
          WHERE school_id = :schoolId AND LOWER(email) = LOWER(:email) AND id <> :teacherId AND is_deleted = false
          LIMIT 1;
        `, {
          replacements: {
            schoolId: req.user.school_id,
            email: coercedValue,
            teacherId: request.teacher_id,
          },
          transaction: tx,
        });
        if (dupEmail) {
          await tx.rollback();
          return res.fail('Another teacher in this school already uses that email address.', [], 422);
        }
      }

      await sequelize.query(`
        UPDATE teachers
        SET ${request.field_name} = :requestedValue,
            updated_at = NOW()
        WHERE id = :teacherId;
      `, {
        replacements: {
          requestedValue: coercedValue,
          teacherId: request.teacher_id,
        },
        transaction: tx,
      });
    }

    await sequelize.query(`
      UPDATE profile_correction_requests
      SET status = :status,
          reviewed_by = :reviewedBy,
          review_note = :reviewNote,
          reviewed_at = NOW(),
          updated_at = NOW()
      WHERE id = :id;
    `, {
      replacements: {
        id,
        status,
        reviewedBy: req.user.id,
        reviewNote: review_note,
      },
      transaction: tx,
    });

    await tx.commit();

    // FCM Notification
    await sendNotification({
      teacherId: request.teacher_id,
      title: `Correction Request ${status === 'approved' ? 'Approved' : 'Rejected'}`,
      content: `Your profile correction request for '${request.field_name}' has been ${status}.`,
      type: 'correction_status',
      data: { request_id: request.id, status }
    }).catch(err => console.error('FCM Error (Correction):', err));

    await audit('profile_correction_requests', Number(id), {
      field: 'status',
      oldValue: request.status,
      newValue: status,
      reason: 'Admin reviewed teacher profile correction request',
    }, req);

    if (status === 'approved') {
      await audit('teachers', request.teacher_id, {
        field: request.field_name,
        oldValue: request.current_value,
        newValue: request.requested_value,
        reason: 'Profile correction request approved',
      }, req);
    }

    res.ok({ id: Number(id), status }, 'Correction request reviewed.');
  } catch (err) {
    if (tx) await tx.rollback();
    next(err);
  }
};

exports.studentCorrectionRequests = async (req, res, next) => {
  try {
    const [rows] = await sequelize.query(`
      SELECT
        scr.*,
        CONCAT(s.first_name, ' ', s.last_name) AS student_name,
        s.admission_no,
        reviewer.name AS reviewed_by_name
      FROM student_correction_requests scr
      JOIN students s ON s.id = scr.student_id
      LEFT JOIN users reviewer ON reviewer.id = scr.reviewed_by
      WHERE s.school_id = :schoolId
        AND s.is_deleted = false
      ORDER BY CASE WHEN scr.status = 'pending' THEN 0 ELSE 1 END, scr.created_at DESC;
    `, {
      replacements: {
        schoolId: req.user.school_id,
      },
    });

    res.ok({ requests: rows }, `${rows.length} student correction request(s) found.`);
  } catch (err) { next(err); }
};

exports.reviewStudentCorrectionRequest = async (req, res, next) => {
  const tx = await sequelize.transaction();
  try {
    const { id } = req.params;
    const { status, admin_response = null } = req.body;
    if (!['approved', 'rejected'].includes(status)) {
      await tx.rollback();
      return res.fail('status must be approved or rejected.', [], 422);
    }

    const [[request]] = await sequelize.query(`
      SELECT scr.*
      FROM student_correction_requests scr
      JOIN students s ON s.id = scr.student_id
      WHERE scr.id = :id
        AND s.school_id = :schoolId
        AND s.is_deleted = false
      LIMIT 1;
    `, {
      replacements: {
        id,
        schoolId: req.user.school_id,
      },
      transaction: tx,
    });

    if (!request) {
      await tx.rollback();
      return res.fail('Correction request not found.', [], 404);
    }
    if (request.status !== 'pending') {
      await tx.rollback();
      return res.fail('Only pending correction requests can be reviewed.', [], 422);
    }

    const allowedFields = new Set(['phone', 'email', 'address', 'first_name', 'last_name', 'date_of_birth', 'gender', 'father_name', 'mother_name']);
    if (status === 'approved' && !allowedFields.has(request.field_name)) {
      await tx.rollback();
      return res.fail('This profile field cannot be updated via correction request.', [], 422);
    }

    if (status === 'approved') {
      let coercedStudentValue = request.requested_value != null ? String(request.requested_value).trim() : '';
      const requestReason = request.reason || request.change_reason || 'N/A';

      if (['first_name', 'last_name'].includes(request.field_name) && !coercedStudentValue) {
        await tx.rollback();
        return res.fail(`${request.field_name} cannot be empty.`, [], 422);
      }
      if (request.field_name === 'date_of_birth') {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(coercedStudentValue) || Number.isNaN(Date.parse(coercedStudentValue))) {
          await tx.rollback();
          return res.fail('date_of_birth must be a valid date (YYYY-MM-DD).', [], 422);
        }
      }
      if (request.field_name === 'gender') {
        coercedStudentValue = coercedStudentValue.toLowerCase();
        if (!['male', 'female', 'other'].includes(coercedStudentValue)) {
          await tx.rollback();
          return res.fail('gender must be male, female, or other.', [], 422);
        }
      }

      const isProfileField = ['phone', 'email', 'address', 'father_name', 'mother_name'].includes(request.field_name);
      
      if (isProfileField) {
        // Use versioned profile updates to avoid trigger exception
        await profileVersioning.update({
          studentId: request.student_id,
          newData: { [request.field_name]: coercedStudentValue },
          changedBy: req.user.id,
          changeReason: `Approved Correction Request: ${requestReason}`,
          ipAddress: req.ip,
          deviceInfo: req.headers['user-agent'],
          transaction: tx
        });
      } else {
        // Set audit context so trigger attributes name/dob/gender change correctly
        await auditLogger.setContext(sequelize, {
          changedBy: req.user.id,
          reason: `Approved Correction Request: ${requestReason}`,
          ipAddress: req.ip,
          deviceInfo: req.headers['user-agent']
        }, tx);

        await sequelize.query(`
          UPDATE students
          SET ${request.field_name} = :requestedValue,
              updated_at = NOW()
          WHERE id = :studentId;
        `, {
          replacements: {
            requestedValue: coercedStudentValue,
            studentId: request.student_id,
          },
          transaction: tx,
        });
      }
    }

    await sequelize.query(`
      UPDATE student_correction_requests
      SET status = :status,
          reviewed_by = :reviewedBy,
          admin_response = :adminResponse,
          reviewed_at = NOW(),
          updated_at = NOW()
      WHERE id = :id;
    `, {
      replacements: {
        id,
        status,
        reviewedBy: req.user.id,
        adminResponse: admin_response,
      },
      transaction: tx,
    });

    await tx.commit();

    // FCM Notification
    await sendNotification({
      studentId: request.student_id,
      title: `Correction Request ${status === 'approved' ? 'Approved' : 'Rejected'}`,
      content: `Your profile correction request for '${request.field_name}' has been ${status}.`,
      type: 'correction_status',
      data: { request_id: request.id, status }
    }).catch(err => console.error('FCM Error (Student Correction):', err));

    await audit('student_correction_requests', Number(id), {
      field: 'status',
      oldValue: request.status,
      newValue: status,
      reason: 'Admin reviewed student profile correction request',
    }, req);

    res.ok({ id: Number(id), status }, 'Correction request reviewed.');
  } catch (err) {
    if (tx) await tx.rollback();
    next(err);
  }
};

exports.attendance = async (req, res, next) => {
  try {
    const session = await getCurrentSession(req.user.school_id);
    const [rows] = await sequelize.query(`
      SELECT
        a.id,
        a.date,
        a.status,
        a.override_reason,
        a.marked_at,
        s.first_name,
        s.last_name,
        e.roll_number,
        c.name AS class_name,
        c.stream AS class_stream,
        sec.name AS section_name,
        marker.name AS marked_by_name
      FROM attendance a
      JOIN enrollments e ON e.id = a.enrollment_id
      JOIN students s ON s.id = e.student_id
      JOIN classes c ON c.id = e.class_id
      JOIN sections sec ON sec.id = e.section_id
      LEFT JOIN users marker ON marker.id = a.marked_by
      WHERE e.session_id = :sessionId
        AND s.school_id = :schoolId
      ORDER BY a.date DESC, c.name ASC, sec.name ASC, e.roll_number ASC
      LIMIT 300;
    `, { replacements: { sessionId: session?.id || 0, schoolId: req.user.school_id } });

    res.ok({ attendance: rows }, `${rows.length} attendance record(s) found.`);
  } catch (err) { next(err); }
};

exports.updateAttendance = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status, reason } = req.body;
    const schoolId = req.user.school_id;
    requireFields(req.body, ['status', 'reason']);

    const [[record]] = await sequelize.query(`
      SELECT a.id, a.status, sess.status AS session_status, sess.is_locked FROM attendance a
      JOIN enrollments e ON e.id = a.enrollment_id
      JOIN students s ON s.id = e.student_id
      JOIN sessions sess ON sess.id = e.session_id
      WHERE a.id = :id AND s.school_id = :schoolId
      LIMIT 1;
    `, { replacements: { id, schoolId } });
    if (!record) return res.fail('Attendance record not found or unauthorized.', [], 404);
    if (record.session_status !== 'active' || record.is_locked) {
      return res.fail(`Session is ${record.session_status || 'inactive'}${record.is_locked ? ' (locked)' : ''}. Cannot modify attendance.`, [], 422);
    }

    await sequelize.query(`
      UPDATE attendance
      SET status = :status,
          override_reason = :reason,
          marked_by = :markedBy,
          marked_at = NOW(),
          updated_at = NOW()
      WHERE id = :id;
    `, {
      replacements: {
        id,
        status,
        reason,
        markedBy: req.user.id,
      },
    });

    await audit('attendance', Number(id), {
      field: 'status',
      oldValue: record.status,
      newValue: status,
      reason: `Admin override: ${reason}`,
    }, req);

    res.ok({ id: Number(id), status }, 'Attendance updated by admin.');
  } catch (err) { next(err); }
};

exports.marks = async (req, res, next) => {
  try {
    const session = await getCurrentSession(req.user.school_id);
    const [rows] = await sequelize.query(`
      SELECT
        er.id,
        er.exam_id,
        er.enrollment_id,
        er.subject_id,
        er.marks_obtained,
        er.grade,
        er.is_absent,
        er.is_pass,
        er.override_reason,
        ex.name AS exam_name,
        s.first_name,
        s.last_name,
        e.roll_number,
        c.name AS class_name,
        c.stream AS class_stream,
        sec.name AS section_name,
        sub.name AS subject_name
      FROM exam_results er
      JOIN exams ex ON ex.id = er.exam_id
      JOIN enrollments e ON e.id = er.enrollment_id
      JOIN students s ON s.id = e.student_id
      JOIN classes c ON c.id = e.class_id
      JOIN sections sec ON sec.id = e.section_id
      JOIN subjects sub ON sub.id = er.subject_id
      WHERE e.session_id = :sessionId
        AND s.school_id = :schoolId
      ORDER BY ex.id DESC, c.name ASC, sec.name ASC, e.roll_number ASC
      LIMIT 300;
    `, { replacements: { sessionId: session?.id || 0, schoolId: req.user.school_id } });

    res.ok({ marks: rows }, `${rows.length} mark record(s) found.`);
  } catch (err) { next(err); }
};

exports.updateMark = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { marks_obtained, is_absent = false, reason } = req.body;
    const schoolId = req.user.school_id;
    requireFields(req.body, ['reason']);

    const [[record]] = await sequelize.query(`
      SELECT er.id, er.marks_obtained, er.is_absent, er.subject_id, er.exam_id, ex.total_marks, sess.status AS session_status, sess.is_locked
      FROM exam_results er
      JOIN exams ex ON ex.id = er.exam_id
      JOIN enrollments e ON e.id = er.enrollment_id
      JOIN students s ON s.id = e.student_id
      JOIN sessions sess ON sess.id = e.session_id
      WHERE er.id = :id AND s.school_id = :schoolId
      LIMIT 1;
    `, { replacements: { id, schoolId } });
    if (!record) return res.fail('Mark record not found or unauthorized.', [], 404);
    if (record.session_status !== 'active' || record.is_locked) {
      return res.fail(`Session is ${record.session_status || 'inactive'}${record.is_locked ? ' (locked)' : ''}. Cannot modify marks.`, [], 422);
    }

    if (!is_absent && (marks_obtained === undefined || marks_obtained === null || Number(marks_obtained) < 0 || Number(marks_obtained) > Number(record.total_marks))) {
      return res.fail('marks_obtained must be within valid exam range.', [], 422);
    }

    await sequelize.query(`
      UPDATE exam_results er
      SET marks_obtained = :marksObtained,
          is_absent = :isAbsent,
          grade = CASE
            WHEN :isAbsent THEN 'AB'
            WHEN :marksObtained >= es.combined_passing_marks THEN 'P'
            ELSE 'F'
          END,
          is_pass = CASE
            WHEN :isAbsent THEN false
            WHEN :marksObtained >= es.combined_passing_marks THEN true
            ELSE false
          END,
          override_reason = :reason,
          entered_by = :enteredBy,
          updated_at = NOW()
      FROM exam_subjects es
      WHERE er.id = :id AND es.exam_id = er.exam_id AND es.subject_id = er.subject_id;
    `, {
      replacements: {
        id,
        marksObtained: is_absent ? null : marks_obtained,
        isAbsent: Boolean(is_absent),
        reason,
        enteredBy: req.user.id,
      },
    });

    await audit('exam_results', Number(id), {
      field: 'marks_obtained',
      oldValue: record.marks_obtained,
      newValue: is_absent ? 'ABSENT' : marks_obtained,
      reason: `Admin override: ${reason}`,
    }, req);

    res.ok({ id: Number(id) }, 'Marks updated by admin.');
  } catch (err) { next(err); }
};

exports.remarks = async (req, res, next) => {
  try {
    const [rows] = await sequelize.query(`
      SELECT
        sr.id,
        sr.student_id,
        sr.teacher_id,
        sr.remark_type,
        sr.remark_text,
        sr.visibility,
        sr.is_edited,
        sr.is_deleted,
        sr.created_at,
        CONCAT(t.first_name, ' ', t.last_name) AS teacher_name,
        s.first_name,
        s.last_name,
        e.roll_number,
        c.name AS class_name,
        c.stream AS class_stream,
        sec.name AS section_name
      FROM student_remarks sr
      JOIN students s ON s.id = sr.student_id
      JOIN enrollments e ON e.id = sr.enrollment_id
      JOIN classes c ON c.id = e.class_id
      JOIN sections sec ON sec.id = e.section_id
      JOIN teachers t ON t.id = sr.teacher_id
      WHERE sr.is_deleted = false
        AND s.school_id = :schoolId
      ORDER BY sr.created_at DESC
      LIMIT 300;
    `, {
      replacements: {
        schoolId: req.user.school_id,
      },
    });

    res.ok({ remarks: rows }, `${rows.length} remark(s) found.`);
  } catch (err) { next(err); }
};

exports.updateRemark = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;
    const { remark_text, visibility, reason } = req.body;
    requireFields(req.body, ['remark_text', 'reason']);

    const [[record]] = await sequelize.query(`
      SELECT sr.id, sr.remark_text, sr.visibility, sess.status AS session_status, sess.is_locked
      FROM student_remarks sr
      JOIN students s ON s.id = sr.student_id
      JOIN enrollments e ON e.id = sr.enrollment_id
      JOIN sessions sess ON sess.id = e.session_id
      WHERE sr.id = :id AND sr.is_deleted = false AND s.school_id = :schoolId
      LIMIT 1;
    `, { replacements: { id, schoolId } });
    if (!record) return res.fail('Remark not found or unauthorized.', [], 404);
    if (record.session_status !== 'active' || record.is_locked) {
      return res.fail(`Session is ${record.session_status || 'inactive'}${record.is_locked ? ' (locked)' : ''}. Cannot modify remarks.`, [], 422);
    }

    await sequelize.query(`
      UPDATE student_remarks
      SET remark_text = :remarkText,
          visibility = COALESCE(:visibility, visibility),
          is_edited = true,
          edited_at = NOW(),
          updated_at = NOW()
      WHERE id = :id;
    `, {
      replacements: {
        id,
        remarkText: remark_text,
        visibility: visibility || null,
      },
    });

    await audit('student_remarks', Number(id), {
      field: 'remark_text',
      oldValue: record.remark_text,
      newValue: remark_text,
      reason: `Admin override: ${reason}`,
    }, req);

    res.ok({ id: Number(id) }, 'Remark updated by admin.');
  } catch (err) { next(err); }
};

exports.revokeLeave = async (req, res, next) => {
  try {
    const session = await getCurrentSession(req.user.school_id);
    if (!session) {
      return res.fail('No current session found.', [], 422);
    }
    if (session.status !== 'active' || session.is_locked) {
      return res.fail(`Current session is ${session.status || 'inactive'}${session.is_locked ? ' (locked)' : ''}. Cannot revoke leave.`, [], 422);
    }

    const { id } = req.params;
    const schoolId = req.user.school_id;

    const [[leave]] = await sequelize.query(`
      SELECT tl.id, tl.status, tl.teacher_id, tl.leave_type, tl.days_count, tl.from_date
      FROM teacher_leaves tl
      JOIN teachers t ON t.id = tl.teacher_id
      WHERE tl.id = :id AND t.school_id = :schoolId;
    `, { replacements: { id, schoolId } });

    if (!leave) return res.fail('Leave application not found.', [], 404);
    if (leave.status !== 'approved') {
      return res.fail('Only approved leave applications can be revoked.', [], 422);
    }

    await sequelize.transaction(async (t) => {
      await sequelize.query(`
        UPDATE teacher_leaves
        SET status = 'cancelled', updated_at = NOW()
        WHERE id = :id;
      `, { replacements: { id }, transaction: t });

      if (leave.leave_type !== 'without_pay') {
        await sequelize.query(`
          UPDATE leave_balances
          SET used = GREATEST(used - :daysCount, 0),
              remaining = remaining + :daysCount,
              updated_at = NOW()
          WHERE teacher_id = :teacherId
            AND session_id = :sessionId
            AND leave_type = :leaveType;
        `, {
          replacements: {
            daysCount: leave.days_count,
            teacherId: leave.teacher_id,
            sessionId: session.id,
            leaveType: leave.leave_type
          },
          transaction: t
        });
      }

      await audit('teacher_leaves', Number(id), {
        field: 'status',
        oldValue: 'approved',
        newValue: 'cancelled',
        reason: 'Admin revoked approved leave application',
      }, req);
    });

    // FCM Notification for Revoke
    sendNotification({
      teacherId: leave.teacher_id,
      title: 'Leave Application Revoked',
      content: `Your approved leave application for ${leave.from_date} has been revoked by the administrator.`,
      type: 'leave_status',
      data: { leave_id: leave.id, status: 'cancelled' }
    }).catch(err => console.error('FCM Error (Revoke):', err));

    // Create System Notice for Revoke
    sequelize.query(`
      INSERT INTO notices (
        school_id, title, body, posted_by_user_id, posted_by_role, audience, 
        target_teacher_id, priority, created_at, updated_at
      ) VALUES (
        :schoolId, :title, :body, :userId, :role, 'specific_teacher',
        :targetTeacherId, 'urgent', NOW(), NOW()
      )
    `, {
      replacements: {
        schoolId: req.user.school_id,
        title: 'Leave Application Revoked',
        body: `Your approved leave application for ${leave.from_date} has been revoked by the administrator.`,
        userId: req.user.id,
        role: req.user.role,
        targetTeacherId: leave.teacher_id
      }
    }).catch(err => console.error('Notice Error (Revoke):', err));

    res.ok({ id: Number(id) }, 'Leave application revoked.');
  } catch (err) { next(err); }
};

exports.getLeaveBalances = async (req, res, next) => {
  try {
    const schoolId = req.user.school_id;
    const currentSession = await getCurrentSession(schoolId);
    const sessionId = currentSession?.id || 0;

    if (sessionId) {
      const [activeTeachers] = await sequelize.query(`
        SELECT id FROM teachers
        WHERE school_id = :schoolId AND is_active = true AND is_deleted = false;
      `, { replacements: { schoolId } });

      for (const t of activeTeachers) {
        await ensureTeacherLeaveBalances(t.id, sessionId);
      }
    }

    const [balances] = await sequelize.query(`
      SELECT
        t.id AS teacher_id,
        CONCAT(t.first_name, ' ', t.last_name) AS name,
        t.employee_id,
        t.is_active,
        JSON_AGG(
          JSON_BUILD_OBJECT(
            'leave_type', lb.leave_type,
            'total_allowed', lb.total_allowed,
            'used', lb.used,
            'remaining', lb.remaining,
            'session_id', lb.session_id
          )
          ORDER BY lb.leave_type ASC
        ) FILTER (WHERE lb.id IS NOT NULL) AS balances
      FROM teachers t
      LEFT JOIN leave_balances lb ON lb.teacher_id = t.id AND lb.session_id = :sessionId
      WHERE t.school_id = :schoolId
        AND t.is_deleted = false
      GROUP BY t.id, t.first_name, t.last_name, t.employee_id, t.is_active
      ORDER BY t.first_name ASC, t.last_name ASC;
    `, { replacements: { schoolId, sessionId } });

    res.ok({ balances, session_id: sessionId }, 'Teacher leave balances retrieved.');
  } catch (err) { next(err); }
};

const ALLOWED_LEAVE_TYPES = new Set(['casual', 'sick', 'emergency', 'earned', 'without_pay']);

async function upsertTeacherLeaveQuota({ teacherId, sessionId, leaveType, totalAllowed = null, remaining = null, req, transaction }) {
  const [[existing]] = await sequelize.query(`
    SELECT id, used, total_allowed, remaining
    FROM leave_balances
    WHERE teacher_id = :teacherId AND session_id = :sessionId AND leave_type = :leaveType
    LIMIT 1;
  `, {
    replacements: { teacherId, sessionId, leaveType },
    transaction,
  });

  const currentUsed = Number(existing?.used || 0);
  let nextTotal;
  let nextRemaining;

  if (remaining !== null && remaining !== undefined && remaining !== '') {
    const remNum = Number(remaining);
    if (!Number.isFinite(remNum) || remNum < 0) {
      const err = new Error('remaining must be a non-negative number.');
      err.status = 422;
      throw err;
    }
    nextRemaining = remNum;
    nextTotal = currentUsed + remNum;
  } else {
    const totNum = Number(totalAllowed);
    if (!Number.isFinite(totNum) || totNum < 0) {
      const err = new Error('total_allowed must be a non-negative number.');
      err.status = 422;
      throw err;
    }
    if (totNum < currentUsed) {
      const err = new Error(`total_allowed (${totNum}) cannot be less than already used days (${currentUsed}).`);
      err.status = 422;
      throw err;
    }
    nextTotal = totNum;
    nextRemaining = totNum - currentUsed;
  }

  const [[saved]] = await sequelize.query(`
    INSERT INTO leave_balances (
      teacher_id, session_id, leave_type, total_allowed, used, remaining, created_at, updated_at
    )
    VALUES (
      :teacherId, :sessionId, :leaveType, :totalAllowed, :used, :remaining, NOW(), NOW()
    )
    ON CONFLICT (teacher_id, session_id, leave_type)
    DO UPDATE SET
      total_allowed = EXCLUDED.total_allowed,
      remaining = EXCLUDED.remaining,
      updated_at = NOW()
    RETURNING id, teacher_id, session_id, leave_type, total_allowed, used, remaining;
  `, {
    replacements: {
      teacherId,
      sessionId,
      leaveType,
      totalAllowed: nextTotal,
      used: currentUsed,
      remaining: nextRemaining,
    },
    transaction,
  });

  await audit('leave_balances', saved.id, {
    field: existing ? 'total_allowed' : 'created',
    oldValue: existing ? existing.total_allowed : null,
    newValue: nextTotal,
    reason: `Admin ${existing ? 'updated' : 'created'} ${leaveType} leave quota (remaining=${nextRemaining}) for teacher ${teacherId}`,
  }, req);

  return saved;
}

async function resolveWritableLeaveContext(schoolId, sessionId) {
  const targetSession = sessionId
    ? await (async () => {
        const [[row]] = await sequelize.query(
          `SELECT id, status, is_locked FROM sessions WHERE id = :sessionId AND school_id = :schoolId LIMIT 1;`,
          { replacements: { sessionId, schoolId } }
        );
        return row || null;
      })()
    : await getCurrentSession(schoolId);

  if (!targetSession) {
    const err = new Error('Session not found or unauthorized.');
    err.status = 404;
    throw err;
  }
  if (targetSession.status !== 'active' || targetSession.is_locked) {
    const err = new Error(`Session is ${targetSession.status || 'inactive'}${targetSession.is_locked ? ' (locked)' : ''}. Cannot modify leave balance.`);
    err.status = 422;
    throw err;
  }
  return targetSession;
}

exports.createLeaveQuota = async (req, res, next) => {
  const tx = await sequelize.transaction();
  try {
    const schoolId = req.user.school_id;
    const { teacher_id, apply_to_all = false, leave_type, total_allowed = null, remaining = null, session_id = null } = req.body;

    if (!leave_type || !ALLOWED_LEAVE_TYPES.has(leave_type)) {
      await tx.rollback();
      return res.fail('Valid leave_type (casual, sick, emergency, earned, without_pay) is required.', [], 422);
    }
    if ((remaining === null || remaining === undefined || remaining === '') && (total_allowed === null || total_allowed === undefined || total_allowed === '')) {
      await tx.rollback();
      return res.fail('Either remaining or total_allowed is required.', [], 422);
    }

    const sessionValid = await resolveWritableLeaveContext(schoolId, session_id);
    const applyAll = Boolean(apply_to_all) || String(teacher_id) === 'all';

    let targetTeacherIds = [];
    if (applyAll) {
      const [rows] = await sequelize.query(`
        SELECT id FROM teachers
        WHERE school_id = :schoolId AND is_active = true AND is_deleted = false;
      `, { replacements: { schoolId }, transaction: tx });
      targetTeacherIds = rows.map((r) => r.id);
      if (!targetTeacherIds.length) {
        await tx.rollback();
        return res.fail('No active teachers found.', [], 404);
      }
    } else {
      if (!teacher_id) {
        await tx.rollback();
        return res.fail('teacher_id is required when apply_to_all is false.', [], 422);
      }
      const [[teacherValid]] = await sequelize.query(`
        SELECT id FROM teachers
        WHERE id = :teacherId AND school_id = :schoolId AND is_active = true AND is_deleted = false
        LIMIT 1;
      `, { replacements: { teacherId: Number(teacher_id), schoolId }, transaction: tx });
      if (!teacherValid) {
        await tx.rollback();
        return res.fail('Active teacher not found or unauthorized.', [], 404);
      }
      targetTeacherIds = [teacherValid.id];
    }

    const updated = [];
    for (const tid of targetTeacherIds) {
      await ensureTeacherLeaveBalances(tid, sessionValid.id, tx);
      const saved = await upsertTeacherLeaveQuota({
        teacherId: tid,
        sessionId: sessionValid.id,
        leaveType: leave_type,
        totalAllowed: total_allowed,
        remaining,
        req,
        transaction: tx,
      });
      updated.push(saved);
    }

    await tx.commit();
    res.ok(
      { count: updated.length, balances: updated },
      `Leave quota saved for ${updated.length} teacher${updated.length !== 1 ? 's' : ''}.`,
      201
    );
  } catch (err) {
    if (tx) await tx.rollback();
    if (err.status) return res.fail(err.message, [], err.status);
    next(err);
  }
};

exports.updateLeaveBalance = async (req, res, next) => {
  const tx = await sequelize.transaction();
  try {
    const { teacher_id } = req.params;
    const { leave_type, total_allowed = null, remaining = null, session_id = null } = req.body;
    const schoolId = req.user.school_id;

    if (!leave_type || !ALLOWED_LEAVE_TYPES.has(leave_type)) {
      await tx.rollback();
      return res.fail('Valid leave_type (casual, sick, emergency, earned, without_pay) is required.', [], 422);
    }
    if ((remaining === null || remaining === undefined || remaining === '') && (total_allowed === null || total_allowed === undefined || total_allowed === '')) {
      await tx.rollback();
      return res.fail('Either remaining or total_allowed is required.', [], 422);
    }

    const [[teacherValid]] = await sequelize.query(`
      SELECT id FROM teachers WHERE id = :teacherId AND school_id = :schoolId AND is_active = true AND is_deleted = false LIMIT 1;
    `, { replacements: { teacherId: teacher_id, schoolId }, transaction: tx });
    if (!teacherValid) {
      await tx.rollback();
      return res.fail('Active teacher not found or unauthorized.', [], 404);
    }

    const sessionValid = await resolveWritableLeaveContext(schoolId, session_id);
    await ensureTeacherLeaveBalances(Number(teacher_id), sessionValid.id, tx);

    const saved = await upsertTeacherLeaveQuota({
      teacherId: Number(teacher_id),
      sessionId: sessionValid.id,
      leaveType: leave_type,
      totalAllowed: total_allowed,
      remaining,
      req,
      transaction: tx,
    });

    await tx.commit();
    res.ok({ id: saved.id, balance: saved }, 'Leave balance updated.');
  } catch (err) {
    if (tx) await tx.rollback();
    if (err.status) return res.fail(err.message, [], err.status);
    next(err);
  }
};
