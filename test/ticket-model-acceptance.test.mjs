import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const execFileP = promisify(execFile)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const script = path.join(root, 'scripts', 'cleanup-legacy-labels.mjs')

function makeServer() {
  const calls = []
  const issues = [
    { number: 1, labels: [{ name: 'superagent' }, { name: 'bug' }, { name: 'track:TRK-9' }], pull_request: {} },
    { number: 2, labels: [{ name: 'issue:#12' }, { name: 'superagent' }] },
    { number: 3, labels: [{ name: 'issue:not-legacy' }] },
  ]
  const labels = [{ name: 'superagent' }, { name: 'bug' }, { name: 'track:TRK-9' }, { name: 'issue:#12' }]
  const server = http.createServer((req, res) => {
    calls.push({ method: req.method, url: req.url })
    if (req.method === 'GET' && req.url.startsWith('/repos/o/r/issues')) {
      res.end(JSON.stringify(issues))
    } else if (req.method === 'GET' && req.url.startsWith('/repos/o/r/labels')) {
      res.end(JSON.stringify(labels))
    } else if (req.method === 'DELETE') {
      res.statusCode = 204
      res.end()
    } else if (req.method === 'POST') {
      res.end(JSON.stringify({ name: 'superagent' }))
    } else {
      res.statusCode = 404
      res.end('{}')
    }
  })
  return { server, calls }
}

test('cleanup-legacy-labels dry-run performs zero writes and apply deletes only legacy labels', async () => {
  const { server, calls } = makeServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const api = `http://127.0.0.1:${server.address().port}`
  try {
    const dry = await execFileP(process.execPath, [script, '--repo', 'o/r', '--api', api], { env: { ...process.env, GITHUB_TOKEN: 't' } })
    assert.match(dry.stdout, /DRY-RUN/)
    assert.equal(calls.some(c => c.method !== 'GET'), false, 'dry-run must never write')

    calls.length = 0
    const out = await execFileP(process.execPath, [script, '--repo', 'o/r', '--api', api, '--apply'], { env: { ...process.env, GITHUB_TOKEN: 't' } })
    const deletes = calls.filter(c => c.method === 'DELETE').map(c => decodeURIComponent(c.url))
    // Only legacy relationship labels are deleted.
    assert.deepEqual(new Set(deletes), new Set([
      '/repos/o/r/issues/1/labels/track:TRK-9',
      '/repos/o/r/issues/2/labels/issue:#12',
      '/repos/o/r/labels/track:TRK-9',
      '/repos/o/r/labels/issue:#12',
    ]))
    assert.equal(deletes.some(u => /superagent|\/bug/.test(u)), false, 'static labels are preserved')
    assert.equal(calls.some(c => c.method === 'POST'), false, 'superagent already exists so no create call')
    assert.match(out.stdout, /issue\/PR removals=2, label definitions=2/)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})
