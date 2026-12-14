'use strict';

const sequelize = require('../config/database');
const { sendPushToStudents, sendPushToUsers } = require('../utils/pushNotifier');
const { invalidateCache } = require('../middlewares/cache');
const { generateAcademicCalendarPdf } = require('../utils/pdfGenerator');
const { writeAuditLog, diffFields } = require('../utils/writeAuditLog');
const { loadUserPermissions } = require('../middlewares/checkPermission');
const { ADMIN_ROLES } = require('../utils/permissionConstants');

// Ensure column academic_event_id exists in notices table (for sync)
sequelize.query(`
  ALTER TABLE notices 
  ADD COLUMN IF NOT EXISTS academic_event_id INTEGER REFERENCES academic_events(id) ON DELETE CASCADE;
`).catch(err => console.error('[AcademicCalendar] Notices ALTER TABLE failed:', err.message));

const auditCtx = (req) => ({
  schoolId   : req.user?.school_id || null,
  changedBy  : req.user?.id || null,
  ipAddress  : req.ip || null,
  deviceInfo : req.headers['user-agent'] || null,
});

/**
 * Download Academic Calendar as PDF
 * GET /api/academic-calendar/download?session_id=&month=&year=&event_type=
 */
exports.downloadPdf = async (req, res, next) => {
  try {
    const { session_id, month, year, event_type, audience, view_type } = req.query;
    const schoolId = req.user.school_id;

    if (!session_id) {
      return res.fail('session_id is required');
    }

    // Validate month/year are real numbers & within 1..12 if provided
    if ((month && !year) || (!month && year)) {
      return res.fail('Both month and year must be provided together');
    }
    if (month && year) {
      const m = parseInt(month, 10);
      const y = parseInt(year, 10);
      if (isNaN(m) || isNaN(y) || m < 1 || m > 12 || y < 1900 || y > 2100) {
        return res.fail('month (1-12) and year must be valid numbers');
      }
    }

    // 1. Fetch School Details
    const [[school]] = await sequelize.query(
      `SELECT name, address, phone, email, logo_url FROM schools WHERE id = :schoolId`,
      { replacements: { schoolId } }
    );

    // FIX: guard against missing school row
    if (!school) return res.fail('School not found', [], 404);

    // 2. Fetch Session Details
    const [[session]] = await sequelize.query(
      `SELECT id, name, start_date, end_date FROM sessions WHERE id = :sessionId AND school_id = :schoolId`,
      { replacements: { sessionId: session_id, schoolId } }
    );

    if (!session) {
      return res.fail('Session not found or access denied', [], 404);
    }

    // 2b. Fetch Session Working Days
    const [[workingDays]] = await sequelize.query(
      `SELECT monday, tuesday, wednesday, thursday, friday, saturday, sunday FROM session_working_days WHERE session_id = :sessionId`,
      { replacements: { sessionId: session_id } }
    );

    // 3. Fetch Events
    const columns = `
      ae.id, ae.school_id, ae.session_id, ae.title, ae.description, ae.event_type, 
      ae.start_date, ae.end_date, ae.start_time, ae.end_time, ae.is_all_day, 
      ae.audience, ae.target_class_id, ae.color, ae.is_published, 
      ae.notify_on_publish, ae.created_by, ae.updated_by, ae.created_at, ae.updated_at
    `;

    let query = `
      SELECT ${columns}, c.name as target_class_name, CAST(NULL AS VARCHAR) as holiday_type
      FROM academic_events ae
      LEFT JOIN classes c ON c.id = ae.target_class_id
      WHERE ae.school_id = :schoolId AND ae.session_id = :sessionId AND ae.is_published = true
    `;
    const replacements = { schoolId, sessionId: session_id };

    if (month && year) {
      const m = parseInt(month, 10);
      const y = parseInt(year, 10);
      const firstDay = `${y}-${String(m).padStart(2, '0')}-01`;
      const lastDayNum = new Date(Date.UTC(y, m, 0)).getUTCDate();
      const lastDay = `${y}-${String(m).padStart(2, '0')}-${String(lastDayNum).padStart(2, '0')}`;
      query += ` AND ae.start_date <= :lastDay AND ae.end_date >= :firstDay`;
      replacements.firstDay = firstDay;
      replacements.lastDay = lastDay;
    }

    if (event_type) {
      query += ` AND ae.event_type = :eventType`;
      replacements.eventType = event_type;
    }

    if (audience) {
      query += ` AND ae.audience = :audience`;
      replacements.audience = audience;
    }

    // Bug fix 1: Always include session holidays regardless of audience filter.
    // Holidays affect everyone (school closure) — they should not disappear when
    // audience is filtered to 'students', 'teachers', etc.
    if (!event_type || event_type === 'holiday') {
      let holidaysQuery = `
        SELECT 
          id, :schoolId as school_id, session_id, name as title, CAST(NULL AS TEXT) as description, 'holiday' as event_type, 
          holiday_date as start_date, holiday_date as end_date, CAST(NULL AS TIME) as start_time, CAST(NULL AS TIME) as end_time,
          true as is_all_day, 'everyone' as audience, CAST(NULL AS INTEGER) as target_class_id, '#16a34a' as color,
          true as is_published, false as notify_on_publish, added_by as created_by, CAST(NULL AS INTEGER) as updated_by,
          created_at, created_at as updated_at, CAST(NULL AS VARCHAR) as target_class_name, CAST(type AS VARCHAR) as holiday_type
        FROM session_holidays
        WHERE session_id = :sessionId
      `;
      if (month && year) {
        holidaysQuery += ` AND holiday_date >= :firstDay AND holiday_date <= :lastDay`;
      }
      query = `(${query}) UNION ALL (${holidaysQuery})`;
    }

    // Bug fix 2: Use NULLS LAST on start_time so holiday rows (with NULL start_time)
    // sort after timed events on the same day, not randomly before them.
    query += ` ORDER BY start_date ASC, start_time ASC NULLS LAST`;

    const [events] = await sequelize.query(query, { replacements });

    // 4. Generate PDF
    const pdfBuffer = await generateAcademicCalendarPdf({
      school,
      session,
      events,
      workingDays,
      viewType: view_type,
      selectedMonth: month,
      selectedYear: year,
      filters: { event_type, audience },
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=Academic_Calendar_${session.name.replace(/\s+/g, '_')}.pdf`);
    res.send(pdfBuffer);
  } catch (err) {
    next(err); // FIX: use next(err) not res.fail(err.message) to avoid leaking internals
  }
};

/**
 * List events
 * GET /api/academic-calendar?session_id=&month=&year=&event_type=
 */
exports.list = async (req, res, next) => {
  try {
    const { session_id, month, year, event_type, audience } = req.query; // FIX: was missing audience param
    const schoolId = req.user.school_id;

    if (!session_id) {
      return res.fail('session_id is required');
    }

    // Validate month/year
    if ((month && !year) || (!month && year)) {
      return res.fail('Both month and year must be provided together');
    }
    if (month && year) {
      const m = parseInt(month, 10);
      const y = parseInt(year, 10);
      if (isNaN(m) || isNaN(y) || m < 1 || m > 12 || y < 1900 || y > 2100) {
        return res.fail('month (1-12) and year must be valid numbers');
      }
    }

    // Validate Session
    const [[session]] = await sequelize.query(
      `SELECT id FROM sessions WHERE id = :sessionId AND school_id = :schoolId`,
      { replacements: { sessionId: session_id, schoolId } }
    );
    if (!session) return res.fail('Invalid session ID or access denied', [], 404);

    const columns = `
      ae.id, ae.school_id, ae.session_id, ae.title, ae.description, ae.event_type, 
      ae.start_date, ae.end_date, ae.start_time, ae.end_time, ae.is_all_day, 
      ae.audience, ae.target_class_id, ae.color, ae.is_published, 
      ae.notify_on_publish, ae.created_by, ae.updated_by, ae.created_at, ae.updated_at
    `;

    const isAdmin = ADMIN_ROLES.includes(req.user?.role);
    let canManageDrafts = isAdmin;
    if (!canManageDrafts && req.user?.id) {
      const perms = await loadUserPermissions(req.user.id, req.user.role);
      canManageDrafts = perms.has('calendar.create') || perms.has('calendar.edit');
    }

    let query = `
      SELECT ${columns}, c.name as target_class_name, false as is_readonly, CAST(NULL AS VARCHAR) as holiday_type
      FROM academic_events ae
      LEFT JOIN classes c ON c.id = ae.target_class_id
      WHERE ae.school_id = :schoolId AND ae.session_id = :sessionId
      ${canManageDrafts ? '' : 'AND ae.is_published = true'}
    `;
    const replacements = { schoolId, sessionId: session_id };

    if (month && year) {
      const m = parseInt(month, 10);
      const y = parseInt(year, 10);
      const firstDay = `${y}-${String(m).padStart(2, '0')}-01`;
      const lastDayNum = new Date(Date.UTC(y, m, 0)).getUTCDate();
      const lastDay = `${y}-${String(m).padStart(2, '0')}-${String(lastDayNum).padStart(2, '0')}`;
      query += ` AND ae.start_date <= :lastDay AND ae.end_date >= :firstDay`;
      replacements.firstDay = firstDay;
      replacements.lastDay = lastDay;
    }

    if (event_type) {
      query += ` AND ae.event_type = :eventType`;
      replacements.eventType = event_type;
    }

    // FIX: audience filter was silently ignored in list (only applied in downloadPdf)
    if (audience) {
      query += ` AND ae.audience = :audience`;
      replacements.audience = audience;
    }

    // Bug fix 1: Always include session holidays regardless of audience filter.
    // Holidays affect everyone (school closure) — they should not disappear when
    // audience is filtered to 'students', 'teachers', etc.
    if (!event_type || event_type === 'holiday') {
      let holidaysQuery = `
        SELECT 
          id, :schoolId as school_id, session_id, name as title, CAST(NULL AS TEXT) as description, 'holiday' as event_type, 
          holiday_date as start_date, holiday_date as end_date, CAST(NULL AS TIME) as start_time, CAST(NULL AS TIME) as end_time,
          true as is_all_day, 'everyone' as audience, CAST(NULL AS INTEGER) as target_class_id, '#16a34a' as color,
          true as is_published, false as notify_on_publish, added_by as created_by, CAST(NULL AS INTEGER) as updated_by,
          created_at, created_at as updated_at, CAST(NULL AS VARCHAR) as target_class_name, true as is_readonly, CAST(type AS VARCHAR) as holiday_type
        FROM session_holidays
        WHERE session_id = :sessionId
      `;
      if (month && year) {
        holidaysQuery += ` AND holiday_date >= :firstDay AND holiday_date <= :lastDay`;
      }
      query = `(${query}) UNION ALL (${holidaysQuery})`;
    }

    // Bug fix 2: NULLS LAST on start_time so holiday rows sort after timed events on the same day.
    query += ` ORDER BY start_date ASC, start_time ASC NULLS LAST`;

    const [events] = await sequelize.query(query, { replacements });

    res.ok(events);
  } catch (err) {
    next(err); // FIX: use next(err)
  }
};

/**
 * Create event
 * POST /api/academic-calendar
 */
exports.create = async (req, res, next) => {
  try {
    const {
      session_id, title, description, event_type, start_date, end_date,
      start_time, end_time, is_all_day, audience, target_class_id,
      color, is_published, notify_on_publish
    } = req.body;
    const schoolId = req.user.school_id;
    const userId = req.user.id;

    if (!session_id || !String(title || '').trim() || !event_type || !start_date || !end_date) {
      return res.fail('Missing required fields');
    }

    const isAllDay = is_all_day !== undefined ? Boolean(is_all_day) : true;
    const cleanStartTime = isAllDay ? null : (start_time || null);
    const cleanEndTime = isAllDay ? null : (end_time || null);
    if (!isAllDay && !cleanStartTime) {
      return res.fail('Start time is required for timed events');
    }
    if (!isAllDay && cleanStartTime && cleanEndTime && start_date === end_date && cleanEndTime < cleanStartTime) {
      return res.fail('End time cannot be before start time on the same day');
    }

    // Validate Session
    const [[session]] = await sequelize.query(
      `SELECT id, start_date, end_date FROM sessions WHERE id = :sessionId AND school_id = :schoolId`,
      { replacements: { sessionId: session_id, schoolId } }
    );
    if (!session) return res.fail('Invalid session ID or access denied');

    const startStr = String(start_date).slice(0, 10);
    const endStr = String(end_date).slice(0, 10);
    const sessStart = String(session.start_date).slice(0, 10);
    const sessEnd = String(session.end_date).slice(0, 10);

    if (endStr < startStr) {
      return res.fail('End date cannot be before start date');
    }
    if (startStr < sessStart || endStr > sessEnd) {
      return res.fail(`Event dates must fall within the session window (${sessStart} to ${sessEnd})`);
    }

    // Validate Class if provided (only if audience is students)
    const finalTargetClassId = (audience === 'students' && target_class_id) ? Number(target_class_id) : null;
    if (finalTargetClassId) {
      const [[cls]] = await sequelize.query(
        `SELECT id FROM classes WHERE id = :classId AND school_id = :schoolId`,
        { replacements: { classId: finalTargetClassId, schoolId } }
      );
      if (!cls) return res.fail('Invalid class ID or access denied');
    }

    const [eventId] = await sequelize.query(`
      INSERT INTO academic_events (
        school_id, session_id, title, description, event_type, start_date, end_date,
        start_time, end_time, is_all_day, audience, target_class_id,
        color, is_published, notify_on_publish, created_by, updated_by,
        created_at, updated_at
      ) VALUES (
        :schoolId, :sessionId, :title, :description, :eventType, :startDate, :endDate,
        :startTime, :endTime, :isAllDay, :audience, :targetClassId,
        :color, :isPublished, :notifyOnPublish, :createdBy, :updatedBy,
        NOW(), NOW()
      ) RETURNING id
    `, {
      replacements: {
        schoolId, sessionId: session_id, title: String(title).trim(),
        description: description || null, eventType: event_type,
        startDate: startStr, endDate: endStr, startTime: cleanStartTime,
        endTime: cleanEndTime, isAllDay,
        audience: audience || 'everyone', targetClassId: finalTargetClassId,
        color: color || null, isPublished: Boolean(is_published),
        notifyOnPublish: Boolean(notify_on_publish), createdBy: userId, updatedBy: userId
      }
    });

    const [[event]] = await sequelize.query(`
      SELECT ae.*, c.name as target_class_name, false as is_readonly
      FROM academic_events ae
      LEFT JOIN classes c ON c.id = ae.target_class_id
      WHERE ae.id = :id AND ae.school_id = :schoolId
    `, { replacements: { id: eventId[0].id, schoolId } });

    await writeAuditLog(sequelize, {
      tableName : 'academic_events',
      recordId  : event.id,
      changes   : [
        { field: 'title', oldValue: null, newValue: event.title },
        { field: 'event_type', oldValue: null, newValue: event.event_type },
        { field: 'start_date', oldValue: null, newValue: event.start_date },
        { field: 'end_date', oldValue: null, newValue: event.end_date },
        { field: 'audience', oldValue: null, newValue: event.audience },
        { field: 'target_class_id', oldValue: null, newValue: event.target_class_id },
        { field: 'is_published', oldValue: null, newValue: event.is_published },
      ],
      reason    : `Academic event created: "${event.title}"`,
      ...auditCtx(req),
    });

    invalidateCache(schoolId, '/api/academic-calendar*');

    if (event.is_published && event.notify_on_publish) {
      fireEventNotification(event);
      await upsertEventNotice(event);
    }

    res.ok(event, 'Event created successfully');
  } catch (err) {
    next(err); // FIX: use next(err)
  }
};

/**
 * Update event
 * PATCH /api/academic-calendar/:id
 */
exports.update = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;
    const userId = req.user.id;
    const updates = req.body;

    // Check ownership and get existing state along with session bounds
    const [[existing]] = await sequelize.query(
      `SELECT ae.*, s.start_date AS session_start, s.end_date AS session_end
       FROM academic_events ae
       JOIN sessions s ON s.id = ae.session_id
       WHERE ae.id = :id AND ae.school_id = :schoolId`,
      { replacements: { id, schoolId } }
    );

    if (!existing) {
      return res.fail('Event not found or access denied', [], 404);
    }

    // Sanitize empty strings & audience-dependent target_class_id
    const cleanUpdates = { ...updates };
    if (cleanUpdates.title !== undefined) {
      cleanUpdates.title = String(cleanUpdates.title).trim();
      if (!cleanUpdates.title) return res.fail('Title cannot be empty');
    }
    if (cleanUpdates.description === '') cleanUpdates.description = null;
    if (cleanUpdates.color === '') cleanUpdates.color = null;
    if (cleanUpdates.start_time === '') cleanUpdates.start_time = null;
    if (cleanUpdates.end_time === '') cleanUpdates.end_time = null;
    if (cleanUpdates.target_class_id === '') cleanUpdates.target_class_id = null;

    const finalAudience = cleanUpdates.audience !== undefined ? cleanUpdates.audience : existing.audience;
    if (finalAudience !== 'students') {
      cleanUpdates.target_class_id = null;
    } else if (cleanUpdates.target_class_id !== undefined && cleanUpdates.target_class_id !== null) {
      cleanUpdates.target_class_id = Number(cleanUpdates.target_class_id);
      const [[cls]] = await sequelize.query(
        `SELECT id FROM classes WHERE id = :classId AND school_id = :schoolId`,
        { replacements: { classId: cleanUpdates.target_class_id, schoolId } }
      );
      if (!cls) return res.fail('Invalid class ID or access denied');
    }

    const startDate = String(cleanUpdates.start_date || existing.start_date).slice(0, 10);
    const endDate = String(cleanUpdates.end_date || existing.end_date).slice(0, 10);
    const sessStart = String(existing.session_start).slice(0, 10);
    const sessEnd = String(existing.session_end).slice(0, 10);

    if (endDate < startDate) {
      return res.fail('End date cannot be before start date');
    }
    if (startDate < sessStart || endDate > sessEnd) {
      return res.fail(`Event dates must fall within the session window (${sessStart} to ${sessEnd})`);
    }

    const finalIsAllDay = cleanUpdates.is_all_day !== undefined ? Boolean(cleanUpdates.is_all_day) : existing.is_all_day;
    if (finalIsAllDay) {
      cleanUpdates.start_time = null;
      cleanUpdates.end_time = null;
    } else {
      const st = cleanUpdates.start_time !== undefined ? cleanUpdates.start_time : existing.start_time;
      const et = cleanUpdates.end_time !== undefined ? cleanUpdates.end_time : existing.end_time;
      if (!st) return res.fail('Start time is required for timed events');
      if (et && startDate === endDate && et < st) {
        return res.fail('End time cannot be before start time on the same day');
      }
    }

    const fields = [];
    const replacements = { id, userId, schoolId };

    const allowedFields = [
      'title', 'description', 'event_type', 'start_date', 'end_date',
      'start_time', 'end_time', 'is_all_day', 'audience', 'target_class_id',
      'color', 'is_published', 'notify_on_publish'
    ];

    allowedFields.forEach(field => {
      if (cleanUpdates[field] !== undefined) {
        fields.push(`${field} = :${field}`);
        replacements[field] = cleanUpdates[field];
      }
    });

    if (fields.length === 0) {
      return res.fail('No fields to update');
    }

    await sequelize.query(`
      UPDATE academic_events
      SET ${fields.join(', ')}, updated_by = :userId, updated_at = NOW()
      WHERE id = :id AND school_id = :schoolId
    `, { replacements });

    const changes = diffFields(existing, cleanUpdates, allowedFields);
    if (changes.length > 0) {
      await writeAuditLog(sequelize, {
        tableName : 'academic_events',
        recordId  : id,
        changes,
        reason    : req.body.reason || `Academic event updated: "${existing.title}"`,
        ...auditCtx(req),
      });
    }

    const [[event]] = await sequelize.query(`
      SELECT ae.*, c.name as target_class_name, false as is_readonly
      FROM academic_events ae
      LEFT JOIN classes c ON c.id = ae.target_class_id
      WHERE ae.id = :id AND ae.school_id = :schoolId
    `, { replacements: { id, schoolId } });

    invalidateCache(schoolId, '/api/academic-calendar*');

    if (event.is_published && event.notify_on_publish) {
      await upsertEventNotice(event);
      if (updates.is_published && !existing.is_published) {
        fireEventNotification(event);
      }
    } else {
      await removeEventNotice(event.id);
    }

    res.ok(event, 'Event updated successfully');
  } catch (err) {
    next(err); // FIX: use next(err)
  }
};

/**
 * Delete event
 * DELETE /api/academic-calendar/:id
 */
exports.destroy = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;

    const [[eventToDelete]] = await sequelize.query(
      `SELECT title FROM academic_events WHERE id = :id AND school_id = :schoolId`,
      { replacements: { id, schoolId } }
    );

    if (!eventToDelete) {
      return res.fail('Event not found or access denied', [], 404);
    }

    await sequelize.query(
      `DELETE FROM academic_events WHERE id = :id AND school_id = :schoolId`,
      { replacements: { id, schoolId } }
    );

    await writeAuditLog(sequelize, {
      tableName : 'academic_events',
      recordId  : id,
      changes   : [{ field: 'is_deleted', oldValue: false, newValue: true }],
      reason    : req.body.reason || `Academic event deleted: "${eventToDelete.title}"`,
      ...auditCtx(req),
    });

    await removeEventNotice(id);
    invalidateCache(schoolId, '/api/academic-calendar*');
    res.ok(null, 'Event deleted successfully');
  } catch (err) {
    next(err); // FIX: use next(err)
  }
};

/**
 * Toggle publish
 * PATCH /api/academic-calendar/:id/publish
 */
exports.togglePublish = async (req, res, next) => {
  try {
    const { id } = req.params;
    const schoolId = req.user.school_id;
    const userId = req.user.id;

    const [[existing]] = await sequelize.query(
      `SELECT title, is_published, notify_on_publish FROM academic_events WHERE id = :id AND school_id = :schoolId`,
      { replacements: { id, schoolId } }
    );

    if (!existing) {
      return res.fail('Event not found', [], 404);
    }

    const newPublished = !existing.is_published;

    await sequelize.query(
      `UPDATE academic_events SET is_published = :newPublished, updated_by = :userId, updated_at = NOW() WHERE id = :id AND school_id = :schoolId`,
      { replacements: { id, newPublished, userId, schoolId } }
    );

    const [[event]] = await sequelize.query(`
      SELECT ae.*, c.name as target_class_name, false as is_readonly
      FROM academic_events ae
      LEFT JOIN classes c ON c.id = ae.target_class_id
      WHERE ae.id = :id AND ae.school_id = :schoolId
    `, { replacements: { id, schoolId } });

    await writeAuditLog(sequelize, {
      tableName : 'academic_events',
      recordId  : id,
      changes   : [{ field: 'is_published', oldValue: existing.is_published, newValue: newPublished }],
      reason    : `Event "${existing.title}" ${newPublished ? 'published' : 'unpublished'}`,
      ...auditCtx(req),
    });

    invalidateCache(schoolId, '/api/academic-calendar*');

    if (newPublished && event.notify_on_publish) {
      // Bug fix 3: Only fire push notification when transitioning from unpublished → published.
      // Avoid sending duplicate pushes every time an already-published event is toggled.
      if (!existing.is_published) {
        fireEventNotification(event);
      }
      await upsertEventNotice(event);
    } else {
      await removeEventNotice(event.id);
    }

    res.ok(event, `Event ${newPublished ? 'published' : 'unpublished'} successfully`);
  } catch (err) {
    next(err); // FIX: use next(err)
  }
};

/**
 * Helper to fire push notifications
 */
async function fireEventNotification(event) {
  try {
    const schoolId = event.school_id;
    const payload = {
      title: `New Event: ${event.title}`,
      body: event.description || `A new ${event.event_type.replace('_', ' ')} has been scheduled for ${event.start_date}.`,
      data: {
        type: 'academic_event',
        event_id: event.id,
        event_type: event.event_type
      }
    };

    if (event.audience === 'everyone' || event.audience === 'students') {
      let studentQuery = `SELECT id FROM students WHERE school_id = :schoolId AND is_active = true AND is_deleted = false`;
      const replacements = { schoolId };
      
      if (event.target_class_id) {
        studentQuery = `
          SELECT s.id 
          FROM students s
          JOIN enrollments e ON e.student_id = s.id
          WHERE s.school_id = :schoolId AND e.class_id = :classId AND e.status = 'active'
        `;
        replacements.classId = event.target_class_id;
      }
      
      const [students] = await sequelize.query(studentQuery, { replacements });
      const studentIds = students.map(s => s.id);
      if (studentIds.length > 0) {
        sendPushToStudents(studentIds, payload);
      }
    }

    // For parents
    if (event.audience === 'everyone' || event.audience === 'parents') {
      let parentQuery = `
        SELECT DISTINCT f.user_id 
        FROM families f
        JOIN students s ON s.family_id = f.id
        WHERE s.school_id = :schoolId AND s.is_active = true AND s.is_deleted = false AND f.user_id IS NOT NULL
      `;
      const replacements = { schoolId: event.school_id };

      if (event.target_class_id) {
        parentQuery = `
          SELECT DISTINCT f.user_id
          FROM families f
          JOIN students s ON s.family_id = f.id
          JOIN enrollments e ON e.student_id = s.id
          WHERE s.school_id = :schoolId AND e.class_id = :classId AND e.status = 'active' AND f.user_id IS NOT NULL
        `;
        replacements.classId = event.target_class_id;
      }

      const [parents] = await sequelize.query(parentQuery, { replacements });
      const parentUserIds = parents.map(p => p.user_id);
      if (parentUserIds.length > 0) {
        sendPushToUsers(parentUserIds, payload);
      }
    }

    // For staff/teachers
    if (event.audience === 'everyone' || event.audience === 'teachers' || event.audience === 'staff') {
      const [users] = await sequelize.query(`
        SELECT id FROM users 
        WHERE school_id = :schoolId AND is_active = true AND is_deleted = false 
        AND role IN ('admin', 'teacher', 'accountant', 'receptionist', 'librarian')
      `, { replacements: { schoolId } });
      
      const userIds = users.map(u => u.id);
      if (userIds.length > 0) {
        sendPushToUsers(userIds, payload);
      }
    }
  } catch (err) {
    console.error('[EventNotification] Error:', err.message);
  }
}

/**
 * Helper to upsert a notice representing the academic calendar event
 */
async function upsertEventNotice(event) {
  try {
    const schoolId = event.school_id;
    const eventId = event.id;
    
    // Map event audience to notices audience
    let audience = 'school_wide';
    let isSchoolWide = false;
    let targetClassId = event.target_class_id || null;
    
    if (event.audience === 'everyone') {
      audience = 'school_wide';
      isSchoolWide = true;
    } else if (event.audience === 'students') {
      if (targetClassId) {
        audience = 'class';
      } else {
        audience = 'school_wide';
        isSchoolWide = true;
      }
    } else if (event.audience === 'teachers' || event.audience === 'staff') {
      audience = 'teachers';
    } else if (event.audience === 'parents') {
      audience = 'parents';
    }
    
    // Format notice title and body
    const title = `New Event: ${event.title}`;
    const dateStr = event.start_date === event.end_date 
      ? event.start_date 
      : `${event.start_date} to ${event.end_date}`;
    const timeStr = event.is_all_day ? 'All Day' : `${event.start_time || ''} - ${event.end_time || ''}`;
    // Bug fix 4: Use \n\n for paragraph breaks so most renderers show line breaks.
    // Bug fix 5: Use replaceAll to replace ALL underscores in event_type (e.g. 'fee_deadline' → 'FEE DEADLINE').
    const eventTypeLabel = event.event_type.replaceAll('_', ' ').toUpperCase();
    const body = `An academic event has been scheduled.

Date: ${dateStr}
Time: ${timeStr}
Type: ${eventTypeLabel}

${event.description || ''}`;

    // Check if notice already exists for this event
    const [[existingNotice]] = await sequelize.query(
      `SELECT id FROM notices WHERE academic_event_id = :eventId LIMIT 1`,
      { replacements: { eventId } }
    );
    
    if (existingNotice) {
      // Update existing notice
      await sequelize.query(`
        UPDATE notices SET
          title = :title,
          body = :body,
          audience = :audience,
          is_school_wide = :isSchoolWide,
          target_class_id = :targetClassId,
          expires_at = :expiresAt,
          updated_at = NOW()
        WHERE id = :noticeId
      `, {
        replacements: {
          title,
          body,
          audience,
          isSchoolWide,
          targetClassId,
          expiresAt: `${event.end_date} 23:59:59`,
          noticeId: existingNotice.id
        }
      });
    } else {
      // Insert new notice
      await sequelize.query(`
        INSERT INTO notices (
          school_id, title, body, posted_by_user_id, posted_by_role,
          audience, is_school_wide, target_class_id, priority,
          expires_at, academic_event_id, created_at, updated_at
        ) VALUES (
          :schoolId, :title, :body, :postedByUserId, 'admin',
          :audience, :isSchoolWide, :targetClassId, 'info',
          :expiresAt, :eventId, NOW(), NOW()
        )
      `, {
        replacements: {
          schoolId,
          title,
          body,
          postedByUserId: event.created_by || null,
          audience,
          isSchoolWide,
          targetClassId,
          expiresAt: `${event.end_date} 23:59:59`,
          eventId
        }
      });
    }
  } catch (err) {
    console.error('[EventNotice] Error upserting event notice:', err.message);
  }
}

/**
 * Helper to delete a notice associated with the academic calendar event
 */
async function removeEventNotice(eventId) {
  try {
    await sequelize.query(
      `DELETE FROM notices WHERE academic_event_id = :eventId`,
      { replacements: { eventId } }
    );
  } catch (err) {
    console.error('[EventNotice] Error deleting event notice:', err.message);
  }
}
