import { describe, expect, it } from 'vitest';
import { resolveRelativeZipUrl } from '../src/services/wordbooks.ts';

describe('resolveRelativeZipUrl', () => {
  it('resolves repo-root-relative zipUrl from the production manifest location', () => {
    expect(
      resolveRelativeZipUrl(
        'data/source-books/1521164673602_GaoZhongluan_2.zip',
        'https://raw.githubusercontent.com/YangZiyueZY/EasyEnglishLearning/main/data/source-books/manifest.json',
      ),
    ).toBe('https://raw.githubusercontent.com/YangZiyueZY/EasyEnglishLearning/main/data/source-books/1521164673602_GaoZhongluan_2.zip');
  });

  it('keeps manifest-directory-relative zipUrl working for test/other manifests', () => {
    expect(resolveRelativeZipUrl('zips/a-v1.zip', 'http://127.0.0.1:4321/manifest.json')).toBe(
      'http://127.0.0.1:4321/zips/a-v1.zip',
    );
    expect(resolveRelativeZipUrl('zips/a-v1.zip', 'https://example.com/data/source-books/manifest.json')).toBe(
      'https://example.com/data/source-books/zips/a-v1.zip',
    );
  });

  it('handles repeated trailing directory overlap only once', () => {
    expect(resolveRelativeZipUrl('data/source-books/file.zip', 'https://example.com/repo/main/data/source-books/manifest.json')).toBe(
      'https://example.com/repo/main/data/source-books/file.zip',
    );
  });
});
