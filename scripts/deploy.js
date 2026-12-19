const { execFileSync } = require('child_process');

function runFile(bin, args, extraEnv = {}) {
  return execFileSync(bin, args, {
    stdio: 'inherit',
    env: { ...process.env, ...extraEnv }
  });
}

const msg = process.argv.slice(2).join(' ').trim() || `Update ${new Date().toISOString().replace('T', ' ').slice(0, 19)}`;

console.log('1. Running smoke tests (Native SQLite)...');
try {
  runFile(process.execPath, ['test.js']);
} catch (e) {
  console.error('\nSQLite tests failed! Aborting push to prevent breaking the live site.');
  process.exit(1);
}

console.log('\n2. Running smoke tests (Stateless MemoryDB / Vercel)...');
try {
  runFile(process.execPath, ['test.js'], { VERCEL: '1' });
} catch (e) {
  console.error('\nMemoryDB tests failed! Aborting push to prevent breaking the live site.');
  process.exit(1);
}

console.log('\n3. Checking staged changes (explicit staging required — never git add -A)...');
const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { encoding: 'utf8' })
  .split(/\r?\n/)
  .map((s) => s.trim())
  .filter(Boolean);

if (!staged.length) {
  console.error('No staged files found. Stage intended files explicitly with `git add <files>` before running deploy.');
  process.exit(1);
}

const forbidden = staged.filter((f) =>
  /(?:^|\/)\.env(?:\.|$)|\.(?:db|sqlite|sqlite3|pem|key|p12)$|service-account|firebase-adminsdk|Clinic_.*Financial_Model|^exports\//i.test(f)
);
if (forbidden.length) {
  console.error('SECURITY ABORT: Refusing to commit sensitive/excluded files:', forbidden.join(', '));
  process.exit(1);
}

console.log(`\n4. Committing ${staged.length} staged file(s): "${msg}"...`);
try {
  runFile('git', ['commit', '-m', msg]);
} catch (e) {
  console.error('Commit failed or nothing new to commit.');
  process.exit(1);
}

console.log('\n5. Pushing to GitHub (main)...');
runFile('git', ['push', 'origin', 'main']);

console.log('\nSUCCESS: Pushed to GitHub (main)!');
console.log('Vercel will automatically detect this push and update your live site within ~20-30 seconds.');
