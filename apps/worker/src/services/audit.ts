import type { Db } from '../db.ts';

export type AuditResult = 'success' | 'failure';

export const AUDIT_ACTIONS = {
  adminLogin: 'admin.login',
  userCreate: 'user.create',
  userUpdate: 'user.update',
  passwordReset: 'user.reset_password',
  forceLogout: 'user.force_logout',
  userDelete: 'user.delete',
  siteSettingsUpdate: 'site_settings.update',
} as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];

export interface AuditEntry {
  operatorUserId: number | null;
  targetType: string;
  targetId: string | null;
  action: AuditAction | string;
  result: AuditResult;
}

/**
 * Append one admin audit row through the primary session. Auditing is
 * best-effort: a logging failure never rolls back or fails the business write.
 * Callers only pass identifiers/actions; never passwords, tokens or invite codes.
 */
export async function writeAudit(db: Db, entry: AuditEntry, nowIso: string): Promise<void> {
  try {
    await db.run(
      `INSERT INTO admin_audit_log (operator_user_id, target_type, target_id, action, result, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [entry.operatorUserId, entry.targetType, entry.targetId, entry.action, entry.result, nowIso],
    );
  } catch (error) {
    console.error('[audit] failed to write admin_audit_log', error);
  }
}
