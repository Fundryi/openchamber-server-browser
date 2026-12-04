import { execFileSync } from 'node:child_process';

const UPSTREAM_URL = 'https://github.com/JosueGalRe/openchamber-server-browser.git';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

try {
  const remotes = git('remote').split(/\r?\n/);
  if (!remotes.includes('upstream')) {
    git('remote', 'add', 'upstream', UPSTREAM_URL);
    git('remote', 'set-url', '--push', 'upstream', 'DISABLED');
  }
  git('fetch', '--quiet', 'upstream', 'main');
} catch (error) {
  console.log(`Upstream check skipped: ${error.stderr?.toString().trim() || error.message}`);
  process.exit(0);
}

const count = Number(git('rev-list', '--count', 'main..upstream/main'));
if (count === 0) {
  console.log('Upstream: no new commits.');
  process.exit(0);
}

const head = git('rev-parse', '--short', 'upstream/main');
const log = git('log', '--oneline', '--no-decorate', '-20', 'main..upstream/main');
console.log(`Upstream has ${count} new commit${count === 1 ? '' : 's'} (upstream/main at ${head}):\n${log}\n`);
console.log('Copy this to the agent:');
console.log(`Merge upstream/main (${head}, ${count} new commit${count === 1 ? '' : 's'}) into main as AGENTS.md says. Resolve conflicts with our changes, rebuild, run the tests, update the spec and STATE.md if a fact changed, and show me the diff before pushing.`);
