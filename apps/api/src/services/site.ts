import type { DB } from '../db/client.ts';
import { config } from '../config.ts';

export type SiteTheme = 'light' | 'dark';

export interface SiteSettings {
  siteName: string;
  siteSubtitle: string;
  announcement: string;
  registrationEnabled: boolean;
  inviteCode: string;
  maintenanceMode: boolean;
  defaultTheme: SiteTheme;
  defaultTimezone: string;
  customBanksEnabled: boolean;
  aiImageEnabled: boolean;
  updatedAt: string;
}

export interface PublicSiteSettings {
  siteName: string;
  siteSubtitle: string;
  announcement: string;
  registrationOpen: boolean;
  inviteRequired: boolean;
  maintenanceMode: boolean;
  defaultTheme: SiteTheme;
  features: {
    customBanks: boolean;
    aiImageRecognition: boolean;
  };
  updatedAt: string;
}

export type SiteSettingsPatch = Partial<Omit<SiteSettings, 'updatedAt'>>;

interface SiteSettingsRow {
  id: number;
  site_name: string;
  site_subtitle: string;
  announcement: string;
  registration_enabled: number;
  invite_code: string;
  maintenance_mode: number;
  default_theme: SiteTheme;
  default_timezone: string;
  custom_banks_enabled: number;
  ai_image_enabled: number;
  updated_at: string;
}

export function isValidTimezone(value: string): boolean {
  const tz = value.trim();
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function mapRow(row: SiteSettingsRow): SiteSettings {
  return {
    siteName: row.site_name,
    siteSubtitle: row.site_subtitle,
    announcement: row.announcement,
    registrationEnabled: row.registration_enabled === 1,
    inviteCode: row.invite_code,
    maintenanceMode: row.maintenance_mode === 1,
    defaultTheme: row.default_theme,
    defaultTimezone: row.default_timezone,
    customBanksEnabled: row.custom_banks_enabled === 1,
    aiImageEnabled: row.ai_image_enabled === 1,
    updatedAt: row.updated_at,
  };
}

/** Read the singleton settings row, creating it from env/defaults on first use. */
export function ensureSiteSettings(db: DB, nowIso: string): SiteSettings {
  const existing = db.prepare('SELECT * FROM site_settings WHERE id = 1').get() as SiteSettingsRow | undefined;
  if (existing) return mapRow(existing);
  const tz = isValidTimezone(config.defaultTimezone) ? config.defaultTimezone : 'Asia/Shanghai';
  db.prepare(
    `INSERT OR IGNORE INTO site_settings (
       id, site_name, site_subtitle, announcement, registration_enabled, invite_code,
       maintenance_mode, default_theme, default_timezone, custom_banks_enabled, ai_image_enabled, updated_at
     ) VALUES (1, '易学英语', '单词背诵系统', '', ?, ?, 0, 'light', ?, 1, 1, ?)`,
  ).run(config.allowRegistration ? 1 : 0, config.inviteCode, tz, nowIso);
  const row = db.prepare('SELECT * FROM site_settings WHERE id = 1').get() as SiteSettingsRow;
  return mapRow(row);
}

export function updateSiteSettings(db: DB, patch: SiteSettingsPatch, nowIso: string): SiteSettings {
  const current = ensureSiteSettings(db, nowIso);
  const next: SiteSettings = {
    ...current,
    ...patch,
    updatedAt: nowIso,
  };
  db.prepare(
    `UPDATE site_settings SET
       site_name = ?, site_subtitle = ?, announcement = ?, registration_enabled = ?, invite_code = ?,
       maintenance_mode = ?, default_theme = ?, default_timezone = ?, custom_banks_enabled = ?,
       ai_image_enabled = ?, updated_at = ?
     WHERE id = 1`,
  ).run(
    next.siteName,
    next.siteSubtitle,
    next.announcement,
    next.registrationEnabled ? 1 : 0,
    next.inviteCode,
    next.maintenanceMode ? 1 : 0,
    next.defaultTheme,
    next.defaultTimezone,
    next.customBanksEnabled ? 1 : 0,
    next.aiImageEnabled ? 1 : 0,
    next.updatedAt,
  );
  return next;
}

export function getPublicSite(db: DB, nowIso: string): PublicSiteSettings {
  const settings = ensureSiteSettings(db, nowIso);
  return {
    siteName: settings.siteName,
    siteSubtitle: settings.siteSubtitle,
    announcement: settings.announcement,
    registrationOpen: settings.registrationEnabled && !settings.maintenanceMode,
    inviteRequired: settings.inviteCode !== '',
    maintenanceMode: settings.maintenanceMode,
    defaultTheme: settings.defaultTheme,
    features: {
      customBanks: settings.customBanksEnabled,
      aiImageRecognition: settings.aiImageEnabled,
    },
    updatedAt: settings.updatedAt,
  };
}
