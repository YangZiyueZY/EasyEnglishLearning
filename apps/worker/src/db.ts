export type DbSource = D1Database | D1DatabaseSession;

export interface SqlStatement {
  sql: string;
  params?: readonly unknown[];
}

function normalize(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

/**
 * Thin async wrapper over D1 or a D1 session. Services should prefer the named
 * helpers over repeating prepare/bind/all/first calls.
 */
export class Db {
  private readonly source: DbSource;

  constructor(source: DbSource) {
    this.source = source;
  }

  prepare(sql: string): D1PreparedStatement {
    return this.source.prepare(sql);
  }

  private statement(sql: string, params: readonly unknown[] = []): D1PreparedStatement {
    return this.source.prepare(sql).bind(...params.map(normalize));
  }

  async first<T>(sql: string, params: readonly unknown[] = []): Promise<T | null> {
    return (await this.statement(sql, params).first<T>()) ?? null;
  }

  async all<T>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
    const result = await this.statement(sql, params).all<T>();
    return result.results;
  }

  async run(sql: string, params: readonly unknown[] = []): Promise<D1Result<unknown>> {
    return await this.statement(sql, params).run();
  }

  async batch(statements: SqlStatement[]): Promise<D1Result<unknown>[]> {
    if (statements.length === 0) return [];
    return await this.source.batch(statements.map((statement) => this.statement(statement.sql, statement.params)));
  }

  getBookmark(): string | null {
    if ('getBookmark' in this.source) return this.source.getBookmark();
    return null;
  }
}

export function openReadDb(db: D1Database, bookmark?: string | null): Db {
  const session = bookmark && bookmark.length <= 4096 ? db.withSession(bookmark) : db.withSession('first-unconstrained');
  return new Db(session);
}

export function openPrimaryDb(db: D1Database): Db {
  return new Db(db.withSession('first-primary'));
}

export function openUnconstrainedDb(db: D1Database): Db {
  return new Db(db.withSession('first-unconstrained'));
}

/** A fresh primary-anchored point read for security and strongly consistent checks. */
export async function primaryFirst<T>(db: D1Database, sql: string, params: readonly unknown[] = []): Promise<T | null> {
  const session = db.withSession('first-primary');
  return (await session.prepare(sql).bind(...params.map(normalize)).first<T>()) ?? null;
}

export function rowChanges(result: D1Result<unknown>): number {
  return Number(result.meta.changes ?? 0);
}

export function lastInsertId(result: D1Result<unknown>): number {
  return Number(result.meta.last_row_id ?? 0);
}
