import type { Db } from '../db.ts';
import type { PrintWord } from '../api-types.ts';

/** Words first heard on the given account-local day (learning or learned). */
export async function getDailyWords(db: Db, userId: number, bankId: number, date: string): Promise<PrintWord[]> {
  const rows = await db.all<{
    id: number; headword: string; phonetic_us: string | null; phonetic_uk: string | null;
    meaning_zh: string; pos: string | null;
  }>(
    `SELECT w.id AS id, w.headword AS headword, w.phonetic_us AS phonetic_us, w.phonetic_uk AS phonetic_uk,
            w.meaning_zh AS meaning_zh, w.pos AS pos
     FROM user_words uw JOIN words w ON w.id = uw.word_id
     WHERE uw.user_id = ? AND uw.bank_id = ? AND uw.learned_on = ? AND uw.status IN ('learning','learned')
     ORDER BY uw.first_heard_at ASC, w.id ASC`,
    [userId, bankId, date],
  );
  return rows.map((row) => ({
    id: row.id,
    headword: row.headword,
    phoneticUs: row.phonetic_us,
    phoneticUk: row.phonetic_uk,
    meaningZh: row.meaning_zh,
    pos: row.pos,
  }));
}
