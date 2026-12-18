import { initDb } from './client.ts';
import { config } from '../config.ts';

const username = (process.argv[2] ?? '').trim();
if (!username) {
  console.error('用法: pnpm admin:promote <username>');
  process.exit(1);
}
const db = initDb();
try {
  const user = db.prepare('SELECT id, username, role FROM users WHERE username = ?').get(username) as
    | { id: number; username: string; role: string }
    | undefined;
  if (!user) {
    console.error('用户不存在: ' + username + ' (database: ' + config.databasePath + ')');
    process.exitCode = 1;
  } else {
    db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(user.id);
    console.log(`已将 ${user.username} (id=${user.id}) 设为管理员；请使用 /admin/login 登录管理后台。`);
  }
} finally {
  try { db.close(); } catch { /* ignore */ }
}
