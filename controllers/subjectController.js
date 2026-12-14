'use strict';

const { Op } = require('sequelize');
const sequelize = require('../config/database');
const { Class, Subject } = require('../models');
const { writeAuditLog, diffFields } = require('../utils/writeAuditLog');
const { invalidateCache, invalidateClassCache } = require('../middlewares/cache');
// Fix #1: import the shared utility so combined-marks logic is not duplicated
const computeSubjectMarks = require('../utils/computeSubjectMarks');

const auditCtx = (req) => ({
  schoolId: req.user?.school_id || null,
  changedBy: req.user?.id || null,
  ipAddress: req.ip || null,
  deviceInfo: req.headers['user-agent'] || null,
});

const toNumberOrNull = (value) => {
  if (value === '' || value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

function normalizeSubjectPayload(input, isCreate = false) {
  const payload = { ...input };
  const subjectType = payload.subject_type || 'theory';

  const normalized = {
    name: payload.name?.trim(),
    code: payload.code?.trim()?.toUpperCase(),
    subject_type: subjectType,
    is_core: payload.is_core !== undefined ? Boolean(payload.is_core) : true,
    order_number: payload.order_number !== undefined ? Number(payload.order_number) : undefined,
    description: payload.description?.trim() || null,
    theory_total_marks: toNumberOrNull(payload.theory_total_marks),
    theory_passing_marks: toNumberOrNull(payload.theory_passing_marks),
    practical_total_marks: toNumberOrNull(payload.practical_total_marks),
    practical_passing_marks: toNumberOrNull(payload.practical_passing_marks),
    is_active: payload.is_active !== undefined ? Boolean(payload.is_active) : true,
  };

  if (isCreate && !normalized.order_number) normalized.order_number = 1;

  if (!['theory', 'practical', 'both'].includes(subjectType)) {
    const error = new Error('subject_type must be one of theory, practical, both.');
    error.status = 422;
    throw error;
  }

  if (subjectType === 'theory') {
    normalized.practical_total_marks = null;
    normalized.practical_passing_marks = null;
    if (normalized.theory_total_marks == null || normalized.theory_passing_marks == null) {
      const error = new Error('Theory total and passing marks are required for theory subjects.');
      error.status = 422;
      throw error;
    }
  }

  if (subjectType === 'practical') {
    normalized.theory_total_marks = null;
    normalized.theory_passing_marks = null;
    if (normalized.practical_total_marks == null || normalized.practical_passing_marks == null) {
      const error = new Error('Practical total and passing marks are required for practical subjects.');
      error.status = 422;
      throw error;
    }
  }

  if (subjectType === 'both') {
    if (
      normalized.theory_total_marks == null ||
      normalized.theory_passing_marks == null ||
      normalized.practical_total_marks == null ||
      normalized.practical_passing_marks == null
    ) {
      const error = new Error('Theory and practical marks are required when subject type is both.');
      error.status = 422;
      throw error;
    }
  }

  if (
    normalized.theory_total_marks != null &&
    normalized.theory_passing_marks != null &&
    normalized.theory_passing_marks >= normalized.theory_total_marks
  ) {
    const error = new Error('Theory passing marks must be less than theory total marks.');
    error.status = 422;
    throw error;
  }

  if (
    normalized.practical_total_marks != null &&
    normalized.practical_passing_marks != null &&
    normalized.practical_passing_marks >= normalized.practical_total_marks
  ) {
    const error = new Error('Practical passing marks must be less than practical total marks.');
    error.status = 422;
    throw error;
  }

  // Fix #1: delegate combined-marks computation to the shared utility.
  // Fix #2: use >= (not >) so passing === total is also rejected (e.g. 100/100).
  const { combined_total_marks, combined_passing_marks } = computeSubjectMarks(normalized);

  if (combined_total_marks <= 0 || combined_passing_marks <= 0 || combined_passing_marks >= combined_total_marks) {
    const error = new Error('Invalid combined marks configuration.');
    error.status = 422;
    throw error;
  }

  normalized.combined_total_marks = combined_total_marks;
  normalized.combined_passing_marks = combined_passing_marks;

  // Keep legacy fields populated for backward-compatible reads.
  normalized.total_marks = combined_total_marks;
  normalized.passing_marks = combined_passing_marks;

  return normalized;
}

async function ensureClass(req, classId) {
  return Class.findOne({
    where: {
      id: classId,
      school_id: req.user.school_id,
      is_deleted: false,
    },
  });
}

exports.list = async (req, res, next) => {
  try {
    const classId = Number(req.params.classId);
    if (isNaN(classId)) return res.fail('Invalid Class ID.', [], 400);

    const cls = await ensureClass(req, classId);
    if (!cls) return res.fail('Class not found.', [], 404);

    // FIX #7: Filter by class_id AND school_id (via the verified class) for explicit isolation
    const subjects = await Subject.findAll({
      where: { class_id: cls.id, is_deleted: false },
      order: [['order_number', 'ASC'], ['id', 'ASC']],
    });

    return res.ok(subjects);
  } catch (err) { next(err); }
};

exports.getById = async (req, res, next) => {
  try {
    const classId = Number(req.params.classId);
    const id = Number(req.params.id);
    if (isNaN(classId) || isNaN(id)) return res.fail('Invalid IDs.', [], 400);

    const cls = await ensureClass(req, classId);
    if (!cls) return res.fail('Class not found.', [], 404);

    // FIX #7: Use cls.id (the verified class) to bind school_id implicitly
    const subject = await Subject.findOne({
      where: { id, class_id: cls.id, is_deleted: false },
    });
    if (!subject) return res.fail('Subject not found.', [], 404);

    return res.ok(subject);
  } catch (err) { next(err); }
};

exports.create = async (req, res, next) => {
  try {
    const classId = Number(req.params.classId);
    const cls = await ensureClass(req, classId);
    if (!cls) return res.fail('Class not found.', [], 404);

    const normalized = normalizeSubjectPayload(req.body, true);

    const codeConflict = await Subject.findOne({
      where: {
        class_id: classId,
        is_deleted: false,
        code: normalized.code,
      },
    });
    if (codeConflict) return res.fail(`Subject code "${normalized.code}" already exists in this class.`, [], 409);

    const nameConflict = await Subject.findOne({
      where: {
        class_id: classId,
        is_deleted: false,
        name: normalized.name,
      },
    });
    if (nameConflict) return res.fail(`Subject "${normalized.name}" already exists in this class.`, [], 409);

    if (!normalized.order_number || normalized.order_number < 1) {
      const last = await Subject.findOne({
        where: { class_id: classId, is_deleted: false },
        order: [['order_number', 'DESC']],
      });
      normalized.order_number = (last?.order_number || 0) + 1;
    }

    const subject = await Subject.create({
      ...normalized,
      class_id: classId,
      created_by: req.user.id,
      updated_by: req.user.id,
    });

    await writeAuditLog(sequelize, {
      tableName: 'subjects',
      recordId: subject.id,
      changes: [
        { field: 'name', oldValue: null, newValue: subject.name },
        { field: 'code', oldValue: null, newValue: subject.code },
        { field: 'subject_type', oldValue: null, newValue: subject.subject_type },
        { field: 'combined_total_marks', oldValue: null, newValue: subject.combined_total_marks },
        { field: 'combined_passing_marks', oldValue: null, newValue: subject.combined_passing_marks },
      ],
      reason: 'Subject created',
      ...auditCtx(req),
    });

    invalidateClassCache(req.user.school_id, classId);
    return res.ok(subject, 'Subject created successfully.', 201);
  } catch (err) { next(err); }
};

exports.update = async (req, res, next) => {
  try {
    const classId = Number(req.params.classId);
    const id = Number(req.params.id);
    const { reason, ...updates } = req.body;

    const cls = await ensureClass(req, classId);
    if (!cls) return res.fail('Class not found.', [], 404);

    const subject = await Subject.findOne({
      where: { id, class_id: classId, is_deleted: false },
    });
    if (!subject) return res.fail('Subject not found.', [], 404);

    const normalized = normalizeSubjectPayload({ ...subject.toJSON(), ...updates });

    if (normalized.code && normalized.code !== subject.code) {
      const conflict = await Subject.findOne({
        where: {
          class_id: classId,
          is_deleted: false,
          code: normalized.code,
          id: { [Op.ne]: id },
        },
      });
      if (conflict) return res.fail(`Subject code "${normalized.code}" already exists in this class.`, [], 409);
    }

    if (normalized.name && normalized.name !== subject.name) {
      const conflict = await Subject.findOne({
        where: {
          class_id: classId,
          is_deleted: false,
          name: normalized.name,
          id: { [Op.ne]: id },
        },
      });
      if (conflict) return res.fail(`Subject "${normalized.name}" already exists in this class.`, [], 409);
    }

    const watchFields = [
      'name', 'code', 'subject_type', 'is_core', 'order_number', 'description',
      'theory_total_marks', 'theory_passing_marks', 'practical_total_marks', 'practical_passing_marks',
      'combined_total_marks', 'combined_passing_marks', 'is_active',
    ];
    const changes = diffFields(subject.toJSON(), normalized, watchFields);

    await subject.update({ ...normalized, updated_by: req.user.id });

    if (changes.length > 0) {
      await writeAuditLog(sequelize, {
        tableName: 'subjects',
        recordId: subject.id,
        changes,
        reason: reason || 'Subject updated',
        ...auditCtx(req),
      });
    }

    invalidateClassCache(req.user.school_id, classId);
    return res.ok(subject, 'Subject updated successfully.');
  } catch (err) { next(err); }
};

exports.remove = async (req, res, next) => {
  try {
    const classId = Number(req.params.classId);
    const id = Number(req.params.id);

    const cls = await ensureClass(req, classId);
    if (!cls) return res.fail('Class not found.', [], 404);

    const subject = await Subject.findOne({
      where: { id, class_id: classId, is_deleted: false },
    });
    if (!subject) return res.fail('Subject not found.', [], 404);

    const [[resultRow]] = await sequelize.query(
      `SELECT COUNT(*) AS cnt FROM exam_results WHERE subject_id = :subjectId;`,
      { replacements: { subjectId: id } }
    );
    const resultCount = Number(resultRow?.cnt || 0);
    if (resultCount > 0) {
      return res.fail(
        'Cannot delete this subject because exam marks are already entered for it.',
        [{ code: 'SUBJECT_HAS_RESULTS', count: resultCount }],
        400
      );
    }

    // Fix #9: also block deletion when the subject is scheduled in an exam
    // (exam_subjects exists) even if no marks have been entered yet.
    const [[examSubjRow]] = await sequelize.query(
      `SELECT COUNT(*) AS cnt FROM exam_subjects WHERE subject_id = :subjectId;`,
      { replacements: { subjectId: id } }
    );
    const examSubjCount = Number(examSubjRow?.cnt || 0);
    if (examSubjCount > 0) {
      return res.fail(
        'Cannot delete this subject because it is already scheduled in one or more exams.',
        [{ code: 'SUBJECT_IN_EXAM', count: examSubjCount }],
        400
      );
    }

    await subject.update({ is_deleted: true, updated_by: req.user.id });

    await writeAuditLog(sequelize, {
      tableName: 'subjects',
      recordId: subject.id,
      changes: [{ field: 'is_deleted', oldValue: false, newValue: true }],
      reason: req.body.reason || 'Subject deleted',
      ...auditCtx(req),
    });

    invalidateClassCache(req.user.school_id, classId);
    return res.ok({}, 'Subject deleted successfully.');
  } catch (err) { next(err); }
};

exports.reorder = async (req, res, next) => {
  try {
    const classId = Number(req.params.classId);
    const cls = await ensureClass(req, classId);
    if (!cls) return res.fail('Class not found.', [], 404);

    const subjectOrders = Array.isArray(req.body.subject_orders) ? req.body.subject_orders : [];
    if (subjectOrders.length === 0) {
      return res.fail('subject_orders is required.', [], 422);
    }

    const ids = subjectOrders.map((row) => Number(row.id)).filter(Boolean);
    const subjects = await Subject.findAll({
      where: { class_id: classId, is_deleted: false, id: ids },
      order: [['order_number', 'ASC']],
    });

    if (subjects.length !== ids.length) {
      return res.fail('One or more subjects do not belong to this class.', [], 422);
    }

    await sequelize.transaction(async (t) => {
      for (let i = 0; i < subjectOrders.length; i += 1) {
        const row = subjectOrders[i];
        const orderNumber = Number(row.order_number) || i + 1;
        await Subject.update(
          { order_number: orderNumber, updated_by: req.user.id },
          { where: { id: Number(row.id), class_id: classId }, transaction: t }
        );
      }
    });

    const reordered = await Subject.findAll({
      where: { class_id: classId, is_deleted: false },
      order: [['order_number', 'ASC'], ['id', 'ASC']],
    });

    invalidateClassCache(req.user.school_id, classId);
    return res.ok(reordered, 'Subjects reordered successfully.');
  } catch (err) { next(err); }
};

exports.downloadPdf = async (req, res, next) => {
  try {
    const classIdParam = req.params.classId;
    const schoolId = req.user.school_id;
    const { streamSubjectsPdf } = require('../utils/subjectPdf');

    const [[school]] = await sequelize.query(
      `SELECT name FROM schools WHERE id = :schoolId LIMIT 1`,
      { replacements: { schoolId } }
    );

    if (classIdParam === 'all') {
      const classes = await Class.findAll({
        where: { school_id: schoolId, is_deleted: false },
        order: [['order_number', 'ASC'], ['id', 'ASC']],
      });

      const subjects = classes.length
        ? await Subject.findAll({
            where: {
              class_id: { [Op.in]: classes.map(c => c.id) },
              is_deleted: false,
            },
            order: [['class_id', 'ASC'], ['order_number', 'ASC'], ['id', 'ASC']],
          })
        : [];

      const subjectsByClassId = new Map();
      classes.forEach(c => subjectsByClassId.set(c.id, []));
      subjects.forEach((sub) => {
        if (subjectsByClassId.has(sub.class_id)) {
          subjectsByClassId.get(sub.class_id).push(sub);
        }
      });

      return streamSubjectsPdf(res, {
        schoolName: school?.name || 'School',
        classes,
        subjectsByClassId,
        isAllClasses: true,
        filename: 'All-Classes-Subjects.pdf',
      });
    }

    const classId = Number(classIdParam);
    if (isNaN(classId)) return res.fail('Invalid Class ID.', [], 400);

    const cls = await Class.findOne({
      where: { id: classId, school_id: schoolId, is_deleted: false },
    });
    if (!cls) return res.fail('Class not found.', [], 404);

    const subjects = await Subject.findAll({
      where: { class_id: classId, is_deleted: false },
      order: [['order_number', 'ASC'], ['id', 'ASC']],
    });

    const streamPart = cls.stream && cls.stream !== 'regular'
      ? `-${cls.stream.charAt(0).toUpperCase() + cls.stream.slice(1)}`
      : '';
    const filename = `${cls.name}${streamPart}-subjects.pdf`.replace(/[^a-z0-9-_.]+/gi, '-');

    const subjectsByClassId = new Map([[cls.id, subjects]]);
    return streamSubjectsPdf(res, {
      schoolName: school?.name || 'School',
      classes: [cls],
      subjectsByClassId,
      isAllClasses: false,
      filename,
    });
  } catch (err) { next(err); }
};
