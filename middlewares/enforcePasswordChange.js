'use strict';

/**
 * Middleware to enforce password change if force_password_change is true.
 * Should be applied after the authenticate middleware.
 */
const enforcePasswordChange = (req, res, next) => {
  // Skip for student role (if not implemented for them) 
  // or if the user doesn't have the flag
  if (req.user && req.user.role !== 'student' && req.user.force_password_change) {
    // Allow password change, auth session checks, logout, and profile updates
    const url = req.originalUrl || '';
    const isAllowedRoute =
      url.includes('/change-password') ||
      url.includes('/auth/me') ||
      url.includes('/auth/logout') ||
      url.includes('/auth/refresh') ||
      (req.method === 'PATCH' && req.path.includes('/profile'));

    if (!isAllowedRoute) {
      return res.status(403).json({
        success: false,
        message: 'Password change required.',
        errors: ['You must change your password before accessing other features.'],
        force_password_change: true
      });
    }
  }
  next();
};

module.exports = enforcePasswordChange;
