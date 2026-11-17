import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const picomatchAdvisory = 'https://github.com/advisories/GHSA-fc5q-39xc-vjpf';
const buildPackages = new Set(['picomatch', 'fdir', 'tinyglobby', 'vite']);
const npm = spawnSync(process.execPath, [process.env.npm_execpath, 'audit', '--json', '--audit-level=high'], {
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});

if (npm.error || ![0, 1].includes(npm.status)) {
  console.error(npm.error?.message ?? npm.stderr ?? 'No se pudo ejecutar npm audit.');
  process.exit(1);
}

let report;
try {
  report = JSON.parse(npm.stdout);
} catch {
  console.error('npm audit no devolvio un reporte valido.', npm.stderr);
  process.exit(1);
}
if (report.error || !report.vulnerabilities || !report.metadata?.vulnerabilities) {
  console.error('No se pudo completar la auditoria del frontend.', report.error ?? npm.stderr);
  process.exit(1);
}

const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
const vulnerabilities = report.vulnerabilities;

// This advisory has no patched release. Its only paths here are dev dependencies
// used to compile the frontend. The runtime image copies only the built assets.
function isKnownBuildAdvisory(name, visiting = new Set()) {
  const issue = vulnerabilities[name];
  if (!buildPackages.has(name) || visiting.has(name) || issue?.severity !== 'high'
    || !issue.nodes?.length || !issue.nodes.every(path => lock.packages[path]?.dev === true)
    || !issue.via?.length) return false;

  const ancestors = new Set([...visiting, name]);
  return issue.via.every(source => typeof source === 'string'
    ? isKnownBuildAdvisory(source, ancestors)
    : name === 'picomatch' && source.url === picomatchAdvisory && source.severity === 'high');
}

const remaining = Object.entries(vulnerabilities).filter(([, issue]) => ['high', 'critical'].includes(issue.severity));
const blocked = remaining.filter(([name]) => !isKnownBuildAdvisory(name));
if (blocked.length) {
  console.error('Vulnerabilidades altas o criticas que bloquean el despliegue:');
  for (const [name, issue] of blocked) {
    console.error(`${name}: ${issue.severity}`, issue.via);
  }
  process.exitCode = 1;
} else if (remaining.length) {
  console.warn(`Excepcion de compilacion para ${picomatchAdvisory}: ${remaining.map(([name]) => name).join(', ')}.`);
} else if (npm.status !== 0) {
  console.error('npm audit fallo sin reportar vulnerabilidades altas o criticas.');
  process.exitCode = 1;
} else {
  console.log('Sin vulnerabilidades altas o criticas en el frontend.');
}
