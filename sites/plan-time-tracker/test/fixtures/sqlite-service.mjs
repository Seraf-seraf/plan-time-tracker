import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const server = fileURLToPath(new URL('../../dist/release/tracker-db.mjs', import.meta.url));

export async function startService(t, file, token, signingKey = '') {
  const proc = spawn(process.execPath, [server], {
    env: { ...process.env, DB_TOKEN: token, DB_FILE: file, DB_PORT: '0', DB_MIGRATION_KEY: signingKey },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exit = once(proc, 'exit');
  t.after(async () => {
    proc.kill();
    await exit;
  });
  const lines = createInterface({ input: proc.stdout });
  const [line] = await Promise.race([
    once(lines, 'line'),
    exit.then(([code]) => { throw new Error('SQLite service exited with code ' + code); }),
  ]);
  return line.match(/ready on port (\d+)/)[1];
}
