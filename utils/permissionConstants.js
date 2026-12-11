'use strict';

// All valid permission strings — single source of truth
const PERMISSIONS = {
  // Fees
  FEES_VIEW    : 'fees.view',
  FEES_COLLECT : 'fees.collect',
  FEES_EDIT    : 'fees.edit',
  FEES_WAIVE   : 'fees.waive',
  FEES_REPORT  : 'fees.report',
  FEES_REFUND  : 'fees.refund',

  // Students
  STUDENTS_VIEW     : 'students.view',
  STUDENTS_CREATE   : 'students.create',
  STUDENTS_EDIT     : 'students.edit',
  STUDENTS_DELETE   : 'students.delete',
  STUDENTS_PROMOTE  : 'students.promote',
  STUDENTS_TRANSFER : 'students.transfer',

  // Attendance
  ATTENDANCE_VIEW   : 'attendance.view',
  ATTENDANCE_MARK   : 'attendance.mark',
  ATTENDANCE_EDIT   : 'attendance.edit',
  ATTENDANCE_REPORT : 'attendance.report',

  // Results
  RESULTS_VIEW     : 'results.view',
  RESULTS_ENTER    : 'results.enter',
  RESULTS_EDIT     : 'results.edit',
  RESULTS_OVERRIDE : 'results.override',
  RESULTS_PUBLISH  : 'results.publish',

  // Classes
  CLASSES_VIEW   : 'classes.view',
  CLASSES_CREATE : 'classes.create',
  CLASSES_EDIT   : 'classes.edit',
  CLASSES_DELETE : 'classes.delete',

  // Exams
  EXAMS_VIEW   : 'exams.view',
  EXAMS_CREATE : 'exams.create',
  EXAMS_EDIT   : 'exams.edit',
  EXAMS_DELETE : 'exams.delete',

  // Reports
  REPORTS_FEES       : 'reports.fees',
  REPORTS_ATTENDANCE : 'reports.attendance',
  REPORTS_RESULTS    : 'reports.results',
  REPORTS_EXPORT     : 'reports.export',

  // Users
  USERS_VIEW        : 'users.view',
  USERS_CREATE      : 'users.create',
  USERS_EDIT        : 'users.edit',
  USERS_DELETE      : 'users.delete',
  USERS_PERMISSIONS : 'users.permissions',

  // Audit
  AUDIT_VIEW   : 'audit.view',
  AUDIT_EXPORT : 'audit.export',

  // Notices
  NOTICES_VIEW        : 'notices.view',
  NOTICES_POST        : 'notices.post',
  NOTICES_ALL_CLASSES : 'notices.all_classes',
  NOTICES_EDIT        : 'notices.edit',
  NOTICES_DELETE      : 'notices.delete',

  // Calendar
  CALENDAR_VIEW   : 'calendar.view',
  CALENDAR_CREATE : 'calendar.create',
  CALENDAR_EDIT   : 'calendar.edit',
};

const PERMISSION_DEFINITIONS = [
  // Fees
  { name: PERMISSIONS.FEES_VIEW,    display_name: 'View Fee Records',       category: 'fees',       description: 'View fee structures, invoices, and payment history' },
  { name: PERMISSIONS.FEES_COLLECT, display_name: 'Collect Payments',       category: 'fees',       description: 'Record fee payments from students and parents' },
  { name: PERMISSIONS.FEES_EDIT,    display_name: 'Edit Fee Structure',     category: 'fees',       description: 'Modify fee components and amounts' },
  { name: PERMISSIONS.FEES_WAIVE,   display_name: 'Waive or Concede Fees',  category: 'fees',       description: 'Grant fee waivers, concessions, or scholarships' },
  { name: PERMISSIONS.FEES_REPORT,  display_name: 'Generate Fee Reports',   category: 'fees',       description: 'Access and export fee collection reports' },
  { name: PERMISSIONS.FEES_REFUND,  display_name: 'Process Refunds',        category: 'fees',       description: 'Issue refunds and reverse payments' },

  // Students
  { name: PERMISSIONS.STUDENTS_VIEW,     display_name: 'View Students',     category: 'students',   description: 'View student profiles and details' },
  { name: PERMISSIONS.STUDENTS_CREATE,   display_name: 'Admit Students',    category: 'students',   description: 'Create new student admissions' },
  { name: PERMISSIONS.STUDENTS_EDIT,     display_name: 'Edit Student Data', category: 'students',   description: 'Modify student profiles and identity information' },
  { name: PERMISSIONS.STUDENTS_DELETE,   display_name: 'Delete Students',   category: 'students',   description: 'Soft-delete student records' },
  { name: PERMISSIONS.STUDENTS_PROMOTE,  display_name: 'Promote Students',  category: 'students',   description: 'Promote or detain students at year end' },
  { name: PERMISSIONS.STUDENTS_TRANSFER, display_name: 'Transfer Students', category: 'students',   description: 'Transfer students between sections' },

  // Attendance
  { name: PERMISSIONS.ATTENDANCE_VIEW,   display_name: 'View Attendance',    category: 'attendance', description: 'View attendance records and reports' },
  { name: PERMISSIONS.ATTENDANCE_MARK,   display_name: 'Mark Attendance',    category: 'attendance', description: 'Take daily class attendance' },
  { name: PERMISSIONS.ATTENDANCE_EDIT,   display_name: 'Edit Attendance',    category: 'attendance', description: 'Override and correct attendance records' },
  { name: PERMISSIONS.ATTENDANCE_REPORT, display_name: 'Attendance Reports', category: 'attendance', description: 'Generate attendance analysis reports' },

  // Results
  { name: PERMISSIONS.RESULTS_VIEW,     display_name: 'View Results',     category: 'results',    description: 'View exam results and marks' },
  { name: PERMISSIONS.RESULTS_ENTER,    display_name: 'Enter Marks',      category: 'results',    description: 'Enter exam marks for students' },
  { name: PERMISSIONS.RESULTS_EDIT,     display_name: 'Edit Marks',       category: 'results',    description: 'Modify entered exam marks' },
  { name: PERMISSIONS.RESULTS_OVERRIDE, display_name: 'Override Results', category: 'results',    description: 'Override calculated results with reason' },
  { name: PERMISSIONS.RESULTS_PUBLISH,  display_name: 'Publish Results',  category: 'results',    description: 'Make results visible to students' },

  // Classes
  { name: PERMISSIONS.CLASSES_VIEW,   display_name: 'View Classes',   category: 'classes',    description: 'View class, section, and subject structure' },
  { name: PERMISSIONS.CLASSES_CREATE, display_name: 'Create Classes', category: 'classes',    description: 'Create new classes and sections' },
  { name: PERMISSIONS.CLASSES_EDIT,   display_name: 'Edit Classes',   category: 'classes',    description: 'Modify class details and subjects' },
  { name: PERMISSIONS.CLASSES_DELETE, display_name: 'Delete Classes', category: 'classes',    description: 'Remove classes and sections' },

  // Exams
  { name: PERMISSIONS.EXAMS_VIEW,   display_name: 'View Exams',   category: 'exams',      description: 'View exam schedules and details' },
  { name: PERMISSIONS.EXAMS_CREATE, display_name: 'Create Exams', category: 'exams',      description: 'Create new exam schedules' },
  { name: PERMISSIONS.EXAMS_EDIT,   display_name: 'Edit Exams',   category: 'exams',      description: 'Modify exam details' },
  { name: PERMISSIONS.EXAMS_DELETE, display_name: 'Delete Exams', category: 'exams',      description: 'Remove exam schedules' },

  // Reports
  { name: PERMISSIONS.REPORTS_FEES,       display_name: 'Fee Reports',        category: 'reports',    description: 'Access fee collection reports' },
  { name: PERMISSIONS.REPORTS_ATTENDANCE, display_name: 'Attendance Reports', category: 'reports',    description: 'Access attendance analysis' },
  { name: PERMISSIONS.REPORTS_RESULTS,    display_name: 'Result Reports',     category: 'reports',    description: 'Access academic result reports' },
  { name: PERMISSIONS.REPORTS_EXPORT,     display_name: 'Export Reports',     category: 'reports',    description: 'Download reports as PDF or Excel' },

  // Users
  { name: PERMISSIONS.USERS_VIEW,        display_name: 'View Users',       category: 'users',      description: 'View user list and profiles' },
  { name: PERMISSIONS.USERS_CREATE,      display_name: 'Create Users',     category: 'users',      description: 'Create new user accounts' },
  { name: PERMISSIONS.USERS_EDIT,        display_name: 'Edit Users',       category: 'users',      description: 'Modify user account details' },
  { name: PERMISSIONS.USERS_DELETE,      display_name: 'Delete Users',     category: 'users',      description: 'Deactivate and delete users' },
  { name: PERMISSIONS.USERS_PERMISSIONS, display_name: 'Edit Permissions', category: 'users',      description: 'Assign and revoke user permissions' },

  // Audit
  { name: PERMISSIONS.AUDIT_VIEW,   display_name: 'View Audit Logs',   category: 'audit',      description: 'View all system audit trail entries' },
  { name: PERMISSIONS.AUDIT_EXPORT, display_name: 'Export Audit Logs', category: 'audit',      description: 'Download audit log as CSV or PDF' },

  // Notices
  { name: PERMISSIONS.NOTICES_VIEW,        display_name: 'View Notices',        category: 'notices',    description: 'View notice board and announcements' },
  { name: PERMISSIONS.NOTICES_POST,        display_name: 'Post Notices',        category: 'notices',    description: 'Create and publish notices' },
  { name: PERMISSIONS.NOTICES_ALL_CLASSES, display_name: 'Post to All Classes', category: 'notices',    description: 'Send school-wide notices' },
  { name: PERMISSIONS.NOTICES_EDIT,        display_name: 'Edit Notices',        category: 'notices',    description: 'Edit published notices' },
  { name: PERMISSIONS.NOTICES_DELETE,      display_name: 'Delete Notices',      category: 'notices',    description: 'Delete notice board entries' },

  // Calendar
  { name: PERMISSIONS.CALENDAR_VIEW,   display_name: 'View Calendar',   category: 'calendar',   description: 'View academic calendar and holidays' },
  { name: PERMISSIONS.CALENDAR_CREATE, display_name: 'Create Calendar', category: 'calendar',   description: 'Create academic calendar events' },
  { name: PERMISSIONS.CALENDAR_EDIT,   display_name: 'Edit Calendar',   category: 'calendar',   description: 'Edit academic calendar events' },
];

// Roles that have full access regardless of permission table
const ADMIN_ROLES = ['admin'];

const DEFAULT_ROLE_PERMISSIONS = {
  teacher: [
    PERMISSIONS.STUDENTS_VIEW,
    PERMISSIONS.ATTENDANCE_VIEW,
    PERMISSIONS.ATTENDANCE_MARK,
    PERMISSIONS.EXAMS_VIEW,
    PERMISSIONS.RESULTS_VIEW,
    PERMISSIONS.RESULTS_ENTER,
    PERMISSIONS.NOTICES_VIEW,
    PERMISSIONS.NOTICES_POST,
    PERMISSIONS.CLASSES_VIEW,
    PERMISSIONS.CALENDAR_VIEW,
  ],
  accountant: [
    PERMISSIONS.FEES_VIEW,
    PERMISSIONS.FEES_COLLECT,
    PERMISSIONS.FEES_EDIT,
    PERMISSIONS.FEES_REPORT,
    PERMISSIONS.REPORTS_EXPORT,
    PERMISSIONS.CALENDAR_VIEW,
    PERMISSIONS.STUDENTS_VIEW,
    PERMISSIONS.STUDENTS_CREATE,
  ],
  librarian: [
    PERMISSIONS.STUDENTS_VIEW,
    PERMISSIONS.NOTICES_VIEW,
    PERMISSIONS.CALENDAR_VIEW,
  ],
  receptionist: [
    PERMISSIONS.STUDENTS_VIEW,
    PERMISSIONS.STUDENTS_CREATE,
    PERMISSIONS.STUDENTS_EDIT,
    PERMISSIONS.NOTICES_VIEW,
    PERMISSIONS.CALENDAR_VIEW,
  ],
  staff: [
    PERMISSIONS.STUDENTS_VIEW,
    PERMISSIONS.ATTENDANCE_VIEW,
    PERMISSIONS.NOTICES_VIEW,
    PERMISSIONS.CALENDAR_VIEW,
  ],
  student: [
    PERMISSIONS.RESULTS_VIEW,
    PERMISSIONS.NOTICES_VIEW,
  ],
  parent: [
    PERMISSIONS.RESULTS_VIEW,
    PERMISSIONS.NOTICES_VIEW,
    PERMISSIONS.FEES_VIEW,
  ],
};

module.exports = {
  PERMISSIONS,
  PERMISSION_DEFINITIONS,
  ADMIN_ROLES,
  DEFAULT_ROLE_PERMISSIONS,
};
