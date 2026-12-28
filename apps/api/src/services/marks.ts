import type { DB } from '../db/client.ts';
import type { MarkedWordsResponse, MarkWordResponse } from '../lib/api-types.ts';
import type { UserRow, WordRow, WordStatus } from '../lib/rows.ts';
import { appError } from '../lib/errors.ts';
import { mapWord } from '../lib/rows.ts';
import { getAccessibleBank } from './bankAccess.ts';

/**
 * Toggle the current user's 重点 mark for a word. Only words already in the
 * learning flow (learning or learned) can be marked or unmarked. Marking never
 * touches user_words, statistics, session revisions or anti schedules.
 */
export function setWordMark(db: DB, user: UserRow, wordId: number, marked: boolean, now: Date): MarkWordResponse {
  const word = db.prepare('SELECT id, bank_id FROM words WHERE id = ?').get(wordId) as { id: number; bank_id: number } | undefined;
  if (!word) throw appError(404, 'WORD_NOT_FOUND');
  // Custom banks stay private: an inaccessible bank reports 404 before any status check.
  getAccessibleBank(db, user.id, word.bank_id);
  const userWord = db.prepare('SELECT status FROM user_words WHERE user_id = ? AND word_id = ?').get(user.id, wordId) as { status: WordStatus } | undefined;
  if (!userWord || (userWord.status !== 'learning' && userWord.status !== 'learned')) {
    throw appError(409, 'MARK_NOT_ALLOWED', '仅正在学习或已首测的单词可以标记重点');
  }
  if (marked) {
    db.prepare(
      `INSERT INTO user_word_marks (user_id, word_id, bank_id, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, word_id) DO NOTHING`,
    ).run(user.id, wordId, word.bank_id, now.toISOString());
  } else {
    db.prepare('DELETE FROM user_word_marks WHERE user_id = ? AND word_id = ?').run(user.id, wordId);
  }
  return { wordId, marked };
}

/**
 * List the current user's 重点 words in one bank. Only words already in the
 * learning flow (learning/learned) and still present in that bank are returned,
 * ordered by the wordbook rank (then id). Every word carries marked: true.
 */
export function listMarkedWords(db: DB, user: UserRow, bankId: number): MarkedWordsResponse {
  // Custom banks stay private: an inaccessible bank reports 404 before any row is read.
  getAccessibleBank(db, user.id, bankId);
  const rows = db.prepare(
    `SELECT w.id, w.headword, w.phonetic_us, w.phonetic_uk, w.meaning_zh, w.pos
       FROM user_word_marks m
       JOIN user_words uw
         ON uw.word_id = m.word_id AND uw.user_id = m.user_id AND uw.bank_id = m.bank_id
       JOIN words w
         ON w.id = uw.word_id AND w.bank_id = uw.bank_id
      WHERE m.user_id = ? AND m.bank_id = ?
        AND uw.status IN ('learning', 'learned')
      ORDER BY w.rank ASC, w.id ASC`,
  ).all(user.id, bankId) as Array<Pick<WordRow, 'id' | 'headword' | 'phonetic_us' | 'phonetic_uk' | 'meaning_zh' | 'pos'>>;
  const words = rows.map((row) => mapWord(row, true));
  return { bankId, count: words.length, words };
}
