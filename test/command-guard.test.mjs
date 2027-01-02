import test from 'node:test'
import assert from 'node:assert/strict'
import { checkWorkerCommand, isCommandBlocked, checkWorkerCommandWithAccess } from '../lib/index.js'

test('checkWorkerCommand blocks raw gh/glab outbound writes, tag pushes, and alias bypasses', () => {
  const blocked = [
    'gh issue comment 12 --body "hi"',
    'gh pr comment 3 --body "ok"',
    'gh pr merge 5 --merge',
    'gh issue close 9',
    'gh release create v1.0.0',
    'gh label create custom',
    'glab mr merge 4',
    'glab issue note 4 -m "hi"',
    'git tag v1.0.0',
    'git push --tags',
    'git push origin refs/tags/v1.0.0',
    'git config alias.p "!gh pr merge 1"',
    'gh pr create --title "t" --body "b" --label bad-label',
  ]
  for (const cmd of blocked) {
    const res = checkWorkerCommand(cmd)
    assert.equal(res.allowed, false, `expected blocked: ${cmd}`)
    assert.equal(isCommandBlocked(cmd), true, `isCommandBlocked should match: ${cmd}`)
    assert.ok(res.reason && res.reason.length > 0)
  }

  const allowed = [
    'git status',
    'git diff HEAD~1',
    'git add src/index.ts && git commit -m "fix"',
    'git push -u origin sa/t-1-fix',
    'npm test',
    'gh pr view 1',
    'gh pr create --title "t" --body "b" --label superagent',
  ]
  for (const cmd of allowed) {
    const res = checkWorkerCommand(cmd)
    assert.equal(res.allowed, true, `expected allowed: ${cmd} (reason: ${res.reason})`)
  }
})

test('checkWorkerCommand defeats shell wrappers, substitutions, xargs, find -exec, PowerShell, and Windows paths', () => {
  const encodedMerge = Buffer.from('gh pr merge 1', 'utf16le').toString('base64')
  const evasions = [
    `sh -c 'gh pr merge 1'`,
    `bash -lc "glab mr merge 2"`,
    `env FOO=1 gh issue comment 3 --body x`,
    `sudo gh pr merge 1`,
    `xargs gh pr merge`,
    `find . -exec gh pr merge {} \\;`,
    `eval 'gh pr merge 1'`,
    `echo $(gh pr merge 1)`,
    'echo `gh pr merge 1`',
    `pwsh -Command "gh pr merge 1"`,
    `pwsh -EncodedCommand ${encodedMerge}`,
    `pwsh -File script.ps1`,
    `C:\\bin\\gh.exe pr merge 1`,
  ]
  for (const cmd of evasions) {
    assert.equal(checkWorkerCommand(cmd).allowed, false, `evasion must be blocked: ${cmd}`)
  }
})

test('checkWorkerCommandWithAccess(cmd, false) enforces strict read-only allowlist', () => {
  const allowedReadOnly = [
    'ls -la',
    'cat README.md',
    'rg foo src/',
    'git status',
    'git log -n 5',
    'git diff',
    'gh issue view 1',
  ]
  for (const cmd of allowedReadOnly) {
    const res = checkWorkerCommandWithAccess(cmd, false)
    assert.equal(res.allowed, true, `read-only should allow: ${cmd} (reason: ${res.reason})`)
  }

  const blockedReadOnly = [
    'echo hi > file.txt',
    'rm -rf tmp',
    'mv a.txt b.txt',
    `sed -i 's/a/b/' README.md`,
    'git commit -m "nope"',
    'git push origin main',
    `node -e 'console.log(1)'`,
    `python3 -c 'print(1)'`,
    'curl -X POST https://example.com',
  ]
  for (const cmd of blockedReadOnly) {
    assert.equal(checkWorkerCommandWithAccess(cmd, false).allowed, false, `read-only must block: ${cmd}`)
  }
})
