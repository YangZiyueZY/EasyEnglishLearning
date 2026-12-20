import type { Hono } from 'hono';
import type { Env } from './env.ts';
import type { RequestContext } from './context.ts';
import type { UserRow } from './types.ts';

export type AppEnv = {
  Bindings: Env;
  Variables: {
    ctx: RequestContext;
    user: UserRow;
  };
};

export type App = Hono<AppEnv>;
