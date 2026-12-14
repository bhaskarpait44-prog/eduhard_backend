'use strict';

const sequelize = require('../config/database');

exports.getLogs = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 30,
      from,
      to,
      admin_id,
      table_name,
      record_id,
      search,
      export: isExport = 'false',
    } = req.query;

    const exporting = isExport === 'true';
    const pageNum = exporting ? 1 : Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = exporting ? 5000 : Math.min(Math.max(parseInt(limit, 10) || 30, 1), 100);
    const offset = exporting ? 0 : (pageNum - 1) * limitNum;

    const adminIdNum = admin_id ? parseInt(admin_id, 10) : null;
    const recordIdNum = record_id ? parseInt(record_id, 10) : null;
    const cleanSearch = typeof search === 'string' && search.trim() ? search.trim() : null;

    const replacements = {
      schoolId: req.user.school_id,
      from: from || null,
      to: to || null,
      admin_id: Number.isInteger(adminIdNum) ? adminIdNum : null,
      table_name: table_name ? String(table_name).trim() : null,
      record_id: Number.isInteger(recordIdNum) ? recordIdNum : null,
      searchPattern: cleanSearch ? `%${cleanSearch}%` : null,
      limit: limitNum,
      offset,
    };

    const whereClause = `
      al.school_id = :schoolId
      AND (:from IS NULL OR al.created_at >= CAST(:from AS TIMESTAMP))
      AND (:to IS NULL OR al.created_at < CAST(:to AS TIMESTAMP) + INTERVAL '1 day')
      AND (:admin_id IS NULL OR al.changed_by = CAST(:admin_id AS INTEGER))
      AND (:table_name IS NULL OR al.table_name = :table_name)
      AND (:record_id IS NULL OR al.record_id = CAST(:record_id AS INTEGER))
      AND (
        :searchPattern IS NULL
        OR al.table_name ILIKE :searchPattern
        OR al.field_name ILIKE :searchPattern
        OR COALESCE(al.old_value, '') ILIKE :searchPattern
        OR COALESCE(al.new_value, '') ILIKE :searchPattern
        OR COALESCE(al.reason, '') ILIKE :searchPattern
        OR COALESCE(u.name, '') ILIKE :searchPattern
        OR COALESCE(u.email, '') ILIKE :searchPattern
      )
    `;

    const [[{ total }]] = await sequelize.query(`
      SELECT COUNT(*)::int AS total
      FROM audit_logs al
      LEFT JOIN users u ON u.id = al.changed_by
      WHERE ${whereClause};
    `, { replacements });

    const [logs] = await sequelize.query(`
      SELECT
        al.id,
        al.table_name,
        al.record_id,
        al.field_name,
        al.old_value,
        al.new_value,
        al.reason,
        al.ip_address,
        al.device_info,
        al.changed_by,
        al.created_at,
        u.name AS changed_by_name,
        u.email AS changed_by_email,
        u.role::text AS changed_by_role
      FROM audit_logs al
      LEFT JOIN users u ON u.id = al.changed_by
      WHERE ${whereClause}
      ORDER BY al.created_at DESC, al.id DESC
      LIMIT :limit OFFSET :offset;
    `, { replacements });

    res.ok({
      logs,
      total,
      meta: {
        page: pageNum,
        perPage: limitNum,
        total,
        totalPages: Math.max(Math.ceil(total / limitNum), 1),
      },
    }, `${logs.length} audit log(s) retrieved.`);
  } catch (err) { next(err); }
};

exports.getDetail = async (req, res, next) => {
  try {
    const { id } = req.params;

    const [[log]] = await sequelize.query(`
      SELECT
        al.*,
        u.name AS changed_by_name,
        u.email AS changed_by_email,
        u.role::text AS changed_by_role
      FROM audit_logs al
      LEFT JOIN users u ON u.id = al.changed_by
      WHERE al.id = :id
        AND al.school_id = :schoolId
      LIMIT 1;
    `, { replacements: { id, schoolId: req.user.school_id } });

    if (!log) return res.fail('Audit log not found.', [], 404);
    res.ok(log, 'Audit log detail retrieved.');
  } catch (err) { next(err); }
};

exports.getAdmins = async (req, res, next) => {
  try {
    // audit_logs.changed_by maps strictly to users.id (never teachers.id, which would collide on numeric IDs)
    const [users] = await sequelize.query(`
      SELECT id, name, email, role::text AS role
      FROM users
      WHERE school_id = :schoolId
        AND is_deleted = false
        AND role IN ('admin', 'super_admin', 'accountant', 'staff', 'librarian', 'receptionist')
      ORDER BY name ASC;
    `, { replacements: { schoolId: req.user.school_id } });

    res.ok({ users }, `${users.length} user(s) retrieved for audit filtering.`);
  } catch (err) { next(err); }
};

exports.getTables = async (req, res, next) => {
  try {
    const [tables] = await sequelize.query(`
      SELECT table_name, COUNT(*)::int AS count
      FROM audit_logs
      WHERE school_id = :schoolId
      GROUP BY table_name
      ORDER BY count DESC, table_name ASC;
    `, { replacements: { schoolId: req.user.school_id } });

    res.ok({ tables });
  } catch (err) { next(err); }
};

exports.getHistory = async (req, res, next) => {
  try {
    const { table, record_id } = req.params;
    const limitNum = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
    const offsetNum = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const schoolId = req.user.school_id;

    const [logs] = await sequelize.query(`
      SELECT al.*,
             u.name AS changed_by_name, u.email AS changed_by_email
      FROM audit_logs al
      LEFT JOIN users u ON u.id = al.changed_by
      WHERE al.table_name = :table AND al.record_id = :record_id
        AND al.school_id = :schoolId
      ORDER BY al.created_at DESC, al.id DESC
      LIMIT :limit OFFSET :offset;
    `, { replacements: { table, record_id, schoolId, limit: limitNum, offset: offsetNum } });

    res.ok({ table, record_id, total: logs.length, logs }, `${logs.length} audit log(s) retrieved.`);
  } catch (err) { next(err); }
};

exports.getByAdmin = async (req, res, next) => {
  try {
    const { admin_id } = req.params;
    const { from, to, page = 1, limit = 50 } = req.query;

    const pageNum = Math.max(parseInt(page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);
    const offset = (pageNum - 1) * limitNum;
    const schoolId = req.user.school_id;

    const replacements = {
      admin_id,
      schoolId,
      from: from || null,
      to: to || null,
      limit: limitNum,
      offset,
    };

    const whereClause = `
      al.changed_by = :admin_id
      AND al.school_id = :schoolId
      AND (:from IS NULL OR al.created_at >= CAST(:from AS TIMESTAMP))
      AND (:to IS NULL OR al.created_at < CAST(:to AS TIMESTAMP) + INTERVAL '1 day')
    `;

    const [[{ total }]] = await sequelize.query(`
      SELECT COUNT(*)::int AS total
      FROM audit_logs al
      WHERE ${whereClause};
    `, { replacements });

    const [logs] = await sequelize.query(`
      SELECT al.*,
             u.name AS changed_by_name, u.email AS changed_by_email
      FROM audit_logs al
      LEFT JOIN users u ON u.id = al.changed_by
      WHERE ${whereClause}
      ORDER BY al.created_at DESC, al.id DESC
      LIMIT :limit OFFSET :offset;
    `, { replacements });

    const [breakdown] = await sequelize.query(`
      SELECT al.table_name, COUNT(*)::int AS count
      FROM audit_logs al
      WHERE ${whereClause}
      GROUP BY al.table_name
      ORDER BY count DESC, al.table_name ASC;
    `, { replacements });

    res.ok({
      admin_id,
      logs,
      total,
      breakdown,
      meta: {
        page: pageNum,
        perPage: limitNum,
        total,
        totalPages: Math.max(Math.ceil(total / limitNum), 1),
      },
    }, `${logs.length} change(s) by this admin.`);
  } catch (err) { next(err); }
};
