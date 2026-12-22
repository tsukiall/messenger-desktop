// Builds the Windows installer (dist/MessengerDesktop-Setup-<version>.exe).
//
// On Windows this just runs electron-builder. From WSL, electron-builder can't
// finish the installer without Wine, so this copies the source into a build
// folder under the Windows user's %LOCALAPPDATA%\Temp, builds it there with the
// Windows copy of Node.js, and copies the installer back into ./dist.

import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const installerName = `MessengerDesktop-Setup-${version}.exe`;
const builderArgs = ['electron-builder', '--win', 'nsis', '--x64'];

function run(command, args, options) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const isWsl = process.platform === 'linux' && existsSync('/mnt/c') &&
  readFileSync('/proc/version', 'utf8').toLowerCase().includes('microsoft');

if (!isWsl) {
  run('npx', builderArgs, { cwd: root, shell: process.platform === 'win32' });
  process.exit(0);
}

const localAppData = execFileSync('cmd.exe', ['/c', 'echo %LOCALAPPDATA%'], { cwd: '/mnt/c', encoding: 'utf8' }).trim();
const buildDir = join(execFileSync('wslpath', [localAppData], { encoding: 'utf8' }).trim(), 'Temp', 'messenger-desktop-build');
console.log(`Building on Windows in ${buildDir}`);

// Refresh the source but keep the Windows node_modules between builds.
mkdirSync(buildDir, { recursive: true });
const lockChanged = !existsSync(join(buildDir, 'package-lock.json')) ||
  !readFileSync(join(buildDir, 'package-lock.json')).equals(readFileSync(join(root, 'package-lock.json')));
for (const entry of ['src', 'assets', 'build', 'scripts', 'test', 'dist']) {
  rmSync(join(buildDir, entry), { recursive: true, force: true });
}
for (const entry of ['src', 'assets', 'build', 'scripts', 'test', 'package.json', 'package-lock.json']) {
  cpSync(join(root, entry), join(buildDir, entry), { recursive: true });
}

const windowsCommand = [
  ...(lockChanged || !existsSync(join(buildDir, 'node_modules')) ? ['npm ci --no-audit --no-fund'] : []),
  `npx ${builderArgs.join(' ')}`,
].join(' && ');
run('cmd.exe', ['/c', windowsCommand], { cwd: buildDir });

mkdirSync(join(root, 'dist'), { recursive: true });
cpSync(join(buildDir, 'dist', installerName), join(root, 'dist', installerName));
console.log(`\nInstaller: dist/${installerName}`);
