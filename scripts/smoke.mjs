// Launches the app with a throwaway profile and runs test/smoke.js.
// Usage: npm run smoke [-- screenshot.png]
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import electron from 'electron';

const profile = mkdtempSync(join(tmpdir(), 'messenger-desktop-smoke-'));
const screenshot = resolve(process.argv[2] ?? join(profile, '..', 'messenger-desktop-smoke.png'));
const child = spawn(electron, ['.'], {
  stdio: ['ignore', 'inherit', 'ignore'],
  env: { ...process.env, MD_USER_DATA: profile, MD_SMOKE_TEST: screenshot },
});
child.on('exit', (code) => {
  rmSync(profile, { recursive: true, force: true });
  console.log(`Screenshot: ${screenshot}`);
  process.exit(code ?? 1);
});
