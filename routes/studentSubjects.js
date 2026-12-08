'use strict';

const router = require('express').Router();
const { authenticate, requireAdmin, requireTeacher } = require('../middlewares/auth');
const { requirePermission } = require('../middlewares/checkPermission');
const ctrl = require('../controllers/studentSubjectController');

// All routes require auth
router.use(authenticate);

// Assign subjects to student (admin/teacher)
router.post('/assign', requirePermission('students.create'), ctrl.assignSubjects);

// Auto-assign core subjects to student
router.post('/auto-assign-core', requirePermission('students.create'), ctrl.autoAssignCoreSubjects);

// Get student's subjects
router.get('/:student_id/session/:session_id', requireAdmin, ctrl.getStudentSubjects);

// Remove subject from student
router.delete('/:student_id/session/:session_id/subject/:subject_id', requireAdmin, ctrl.removeSubject);

module.exports = router;
