import { execFileSync } from 'node:child_process';

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

const [mode, ref] = process.argv.slice(2);
let id = process.env.QDL_GITHUB_OWNER_ID;
let login = process.env.QDL_GITHUB_OWNER;

if (mode !== '--ci') {
  const account = JSON.parse(execFileSync('gh', ['api', 'user'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }));
  id = String(account.id);
  login = account.login;
}

if (!/^\d+$/.test(id ?? '') || !/^[\w-]+$/.test(login ?? '')) {
  throw new Error('A verified GitHub account ID and login are required.');
}
const expected = (id + '+' + login + '@users.noreply.github.com').toLowerCase();
const emails = mode === '--ci' || mode === '--ref'
  ? git(['show', '-s', '--format=%ae%n%ce', '--end-of-options', ref ?? 'HEAD']).split('\n')
  : ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT'].map(key => /<([^>]+)>/.exec(git(['var', key]))?.[1]);
if (emails.length !== 2 || emails.some(email => email?.toLowerCase() !== expected)) {
  throw new Error('Git author or committer differs from the verified GitHub account. Check configuration and per-command identity overrides.');
}
console.log('Git author and committer match GitHub account ' + login + ' (' + id + ').');
