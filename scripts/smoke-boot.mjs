/**
 * Smoke test: loads the compiled `@aiwayds/dsh-superagent` plugin directly on a
 * real Cordis Context from the global DSH closure and validates `cordis.patch.yml`.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import * as superagent from '../lib/index.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const patch = readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')
assert.ok(patch.includes('id: dsh-superagent'))
assert.ok(patch.includes('id: superagent-router'))
assert.ok(patch.includes('id: superagent-worker'))

const stateDir = mkdtempSync(path.join(tmpdir(), 'sa-smoke-'))
const ctx = new Context()
try {
  const fiber = ctx.plugin(superagent, { stateDir })
  await fiber.await()
  assert.ok(fiber)
  await fiber.dispose()
  console.log('smoke-boot: OK — plugin mounted, awaited, and disposed cleanly on real Cordis context')
} finally {
  rmSync(stateDir, { recursive: true, force: true })
}
