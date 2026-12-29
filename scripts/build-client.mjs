#!/usr/bin/env node
// Strips the ESM `export {}` marker tsc appends under `"type": "module"` and
// verifies `lib/client.js` parses cleanly as a browser Classic Script.

import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const artifact = path.join(repoRoot, 'lib', 'client.js')

const source = await readFile(artifact, 'utf8')
const stripped = source.replace(/\nexport \{\};\s*$/, '\n')

const bad = stripped.match(/^\s*(?:import(?:\s+(?!\()|['"])|export(?:\s|\{))/m)?.[0]?.trim()
if (bad !== undefined) {
  console.error(`build-client: FAIL — lib/client.js still carries module syntax (${bad})`)
  process.exit(1)
}
if (!stripped.includes('__ModuleLoader__')) {
  console.error('build-client: FAIL — lib/client.js missing __ModuleLoader__.load registration')
  process.exit(1)
}
new vm.Script(stripped, { filename: artifact })
await writeFile(artifact, stripped, 'utf8')
console.log('build-client: OK — lib/client.js verified as classic script')
