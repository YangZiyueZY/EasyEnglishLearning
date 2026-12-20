import type { Db } from '../db.ts';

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
  features: { customBanks: boolean; aiImageRecognition: boolean };
  updatedAt: string;
}

export type SiteSettingsPatch = Partial<Omit<SiteSettings, 'updatedAt'>>;

export interface SiteDefaults {
  allowRegistration: boolean;
  inviteCode: string;
  defaultTimezone: string;
}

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

export async function ensureSiteSettings(db: Db, nowIso: string, defaults: SiteDefaults): Promise<SiteSettings> {
  const existing = await db.first<SiteSettingsRow>('SELECT * FROM site_settings WHERE id = 1');
  if (existing) return mapRow(rowSafe(existing));
  const timezone = isValidTimezone(defaults.defaultTimezone) ? defaults.defaultTimezone : 'Asia/Shanghai';
  await db.run(
    `INSERT OR IGNORE INTO site_settings (
       id, site_name, site_subtitle, announcement, registration_enabled, invite_code,
       maintenance_mode, default_theme, default_timezone, custom_banks_enabled, ai_image_enabled, updated_at
     ) VALUES (1, '易学英语', '单词背诵系统', '', ?, ?, 0, 'light', ?, 1, 1, ?)`,
    [defaults.allowRegistration ? 1 : 0, defaults.inviteCode, timezone, nowIso],
  );
  const row = await db.first<SiteSettingsRow>('SELECT * FROM site_settings WHERE id = 1');
  if (!row) throw new Error('site_settings unavailable');
  return mapRow(row);
}

function rowSafe(row: SiteSettingsRow): SiteSettingsRow {
  return row;
}

/** Whitelisted patch field -> column mapping; unknown keys can never reach the SET clause. */
const SITE_SETTINGS_COLUMNS: Record<keyof SiteSettingsPatch, string> = {
  siteName: 'site_name',
  siteSubtitle: 'site_subtitle',
  announcement: 'announcement',
  registrationEnabled: 'registration_enabled',
  inviteCode: 'invite_code',
  maintenanceMode: 'maintenance_mode',
  defaultTheme: 'default_theme',
  defaultTimezone: 'default_timezone',
  customBanksEnabled: 'custom_banks_enabled',
  aiImageEnabled: 'ai_image_enabled',
};

export async function updateSiteSettings(db: Db, patch: SiteSettingsPatch, nowIso: string, defaults: SiteDefaults): Promise<SiteSettings> {
  await ensureSiteSettings(db, nowIso, defaults);
  // Only touch the columns named by this patch. Two concurrent PATCH requests
  // for different fields therefore merge instead of one overwriting the other.
  const assignments: string[] = [];
  const params: unknown[] = [];
  for (const field of Object.keys(SITE_SETTINGS_COLUMNS) as Array<keyof SiteSettingsPatch>) {
    const value = patch[field];
    if (value === undefined) continue;
    assignments.push(`${SITE_SETTINGS_COLUMNS[field]} = ?`);
    params.push(typeof value === 'boolean' ? (value ? 1 : 0) : value);
  }
  assignments.push('updated_at = ?');
  params.push(nowIso);
  await db.run(`UPDATE site_settings SET ${assignments.join(', ')} WHERE id = 1`, params);
  const row = await db.first<SiteSettingsRow>('SELECT * FROM site_settings WHERE id = 1');
  if (!row) throw new Error('site_settings unavailable');
  return mapRow(row);
}

export function toPublicSite(settings: SiteSettings): PublicSiteSettings {
  return {
    siteName: settings.siteName,
    siteSubtitle: settings.siteSubtitle,
    announcement: settings.announcement,
    registrationOpen: settings.registrationEnabled && !settings.maintenanceMode,
    inviteRequired: settings.inviteCode !== '',
    maintenanceMode: settings.maintenanceMode,
    defaultTheme: settings.defaultTheme,
    features: { customBanks: settings.customBanksEnabled, aiImageRecognition: settings.aiImageEnabled },
    updatedAt: settings.updatedAt,
  };
}

export async function getPublicSite(db: Db, nowIso: string, defaults: SiteDefaults): Promise<PublicSiteSettings> {
  return toPublicSite(await ensureSiteSettings(db, nowIso, defaults));
}
