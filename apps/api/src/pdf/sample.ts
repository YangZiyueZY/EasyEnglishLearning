import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { initDb } from '../db/client.ts';
import { renderDailyPdf, type DailyPdfInput } from './render.ts';

interface SampleRow {
  headword: string;
  phonetic_us: string | null;
  phonetic_uk: string | null;
  meaning_zh: string;
  pos: string | null;
}

function fallbackWords(): DailyPdfInput['words'] {
  return [
    { headword: 'apple', phoneticUs: 'ˈæpl', phoneticUk: 'ˈæpl', meaningZh: '苹果；苹果树；苹果公司', pos: 'n' },
    { headword: 'abandon', phoneticUs: "ə'bændən", phoneticUk: "ə'bænd(ə)n", meaningZh: '放任；狂热；遗弃；放弃', pos: 'n/v' },
    { headword: 'although', phoneticUs: "ɔl'ðo", phoneticUk: "ɔːl'ðəʊ; ɒl-", meaningZh: '尽管；虽然；但是；然而', pos: 'conj' },
    { headword: 'straightforward', phoneticUs: 'ˌstreɪtˈfɔːrwərd', phoneticUk: 'ˌstreɪtˈfɔːwəd', meaningZh: '简单的；坦率的；径直的', pos: 'adj' },
    { headword: 'take off', phoneticUs: 'teɪk ɔf', phoneticUk: 'teɪk ɒf', meaningZh: '脱掉；起飞；（使）离开；突然成功', pos: 'v' },
  ];
}

function loadWords(count: number): DailyPdfInput['words'] {
  try {
    const db = initDb(config.databasePath);
    try {
      const rows = db
        .prepare(
          `SELECT w.headword AS headword, w.phonetic_us AS phonetic_us, w.phonetic_uk AS phonetic_uk,
                  w.meaning_zh AS meaning_zh, w.pos AS pos
           FROM words w JOIN banks b ON b.id = w.bank_id
           WHERE b.slug = 'gaokao-image'
           ORDER BY w.rank ASC LIMIT ?`,
        )
        .all(count) as SampleRow[];
      if (rows.length > 0) {
        return rows.map((row) => ({
          headword: row.headword,
          phoneticUs: row.phonetic_us,
          phoneticUk: row.phonetic_uk,
          meaningZh: row.meaning_zh,
          pos: row.pos,
        }));
      }
    } finally {
      db.close();
    }
  } catch {
    /* fall through to built-in samples */
  }
  const base = fallbackWords();
  const words: DailyPdfInput['words'] = [];
  while (words.length < count) words.push({ ...base[words.length % base.length] });
  return words;
}

async function main(): Promise<void> {
  const outPath = path.resolve(process.argv[2] ?? '/tmp/easily-daily-sample.pdf');
  const count = Number(process.argv[3] ?? '27');
  const input: DailyPdfInput = {
    bankTitle: '高考必备词汇（图片记忆）',
    date: new Date().toISOString().slice(0, 10),
    includeIpa: true,
    words: loadWords(Number.isFinite(count) && count > 0 ? count : 27),
  };
  const pdf = await renderDailyPdf(input);
  fs.writeFileSync(outPath, pdf);
  console.log(`[sample-pdf] wrote ${outPath} (${pdf.length} bytes, ${input.words.length} words, header=${pdf.subarray(0, 5).toString('latin1')})`);
}

main().catch((error) => {
  console.error('[sample-pdf] failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
