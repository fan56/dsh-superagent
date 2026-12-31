import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DecisionClient, SuperAgentRuntime, TelemetryCollector, dispatchRpc, maskToken } from '../lib/index.js'
import {
  DEFAULT_SETTINGS,
  DECISION_PROVIDER_IDS,
  DECISION_PROVIDER_PRESETS,
  decisionKeysFilePath,
  readDecisionKeys,
  readPersistedSettings,
  resolveSettings,
  writeDecisionKey,
  writePersistedSettings,
} from '../lib/config.js'

test('decision layer returns off when disabled and makes zero calls', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-dec-'))
  try {
    const telemetry = new TelemetryCollector(dir, { enabled: true })
    let called = 0
    const client = new DecisionClient({
      getSettings: () => ({ ...DEFAULT_SETTINGS, decisionEnabled: false }),
      telemetry,
      smallLlm: async () => { called++; return '{}' },
    })
    const res = await client.classify({
      site: 'intake_triage',
      state: 'hello',
      questions: { q: { type: 'noul', criteria: { true: 'yes', false: 'no' } } },
    })
    assert.equal(res.kind, 'off')
    assert.equal(called, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('decision layer supports small-llm happy path and fails open on error', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-dec2-'))
  try {
    const telemetry = new TelemetryCollector(dir, { enabled: true })
    let seenEffort
    const okClient = new DecisionClient({
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        decisionEnabled: true,
        decisionBackend: 'small-llm',
        decisionModel: 'deepseek/deepseek-flash',
        decisionEffort: 'low',
      }),
      telemetry,
      smallLlm: async ({ reasoningEffort }) => {
        seenEffort = reasoningEffort
        return JSON.stringify({
          answers: {
            target_workspace: { type: 'choice', selected: 'ws_ui', probabilities: { ws_ui: 0.91, ws_api: 0.09 } },
            action: { type: 'choice', selected: 'new', probabilities: { new: 0.9, continue: 0.1 } },
            use_orchestrator: { type: 'noul', value: 0.85 },
          },
        })
      },
    })
    const hint = await okClient.triageIntake('fix navbar', [
      { id: 'ws_ui', name: 'ui', cwd: '/ui', description: 'web ui', tags: [], defaultOrchestrator: true, maxConcurrency: 10, createdAt: 1, updatedAt: 1 },
      { id: 'ws_api', name: 'api', cwd: '/api', description: 'backend', tags: [], defaultOrchestrator: true, maxConcurrency: 10, createdAt: 1, updatedAt: 1 },
    ], [])
    assert.equal(seenEffort, 'low')
    assert.equal(hint?.targetWorkspaceId, 'ws_ui')
    assert.equal(hint?.backend, 'small-llm')

    const failClient = new DecisionClient({
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        decisionEnabled: true,
        decisionBackend: 'small-llm',
        decisionModel: 'deepseek/deepseek-flash',
      }),
      telemetry,
      smallLlm: async () => { throw new Error('network down') },
    })
    const failRes = await failClient.classify({
      site: 'intake_triage',
      state: 'hi',
      questions: { q: { type: 'noul', criteria: { true: 'yes', false: 'no' } } },
    })
    assert.equal(failRes.kind, 'failed')
    assert.equal(telemetry.computeMetrics(7).decision.failed, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('decision provider presets expose four providers and legacy settings migrate without persisting API keys', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-dec-upgrade-'))
  try {
    assert.deepEqual([...DECISION_PROVIDER_IDS], ['opencode-go', 'typesafe', 'openrouter', 'custom'])
    assert.equal(DECISION_PROVIDER_PRESETS['opencode-go'].label, 'opencode go')
    assert.equal(DECISION_PROVIDER_PRESETS['opencode-go'].endpoint, 'https://opencode.ai/inference/go/systemone/v1/systemone')
    assert.equal(DECISION_PROVIDER_PRESETS['opencode-go'].defaultModel, 'jev-1.14')
    assert.equal(DECISION_PROVIDER_PRESETS.typesafe.label, 'TypeSafe')
    assert.equal(DECISION_PROVIDER_PRESETS.typesafe.endpoint, 'https://api.typesafe.ai/v1/systemone')
    assert.equal(DECISION_PROVIDER_PRESETS.typesafe.defaultModel, 'jev-1.13.0')
    assert.equal(DECISION_PROVIDER_PRESETS.openrouter.label, 'openrouter')
    assert.equal(DECISION_PROVIDER_PRESETS.openrouter.endpoint, 'https://openrouter.ai/api/alpha/decisions')
    assert.equal(DECISION_PROVIDER_PRESETS.openrouter.defaultModel, 'typesafe/jev-1.13')
    assert.equal(DECISION_PROVIDER_PRESETS.custom.label, '自定义')
    assert.equal(DECISION_PROVIDER_PRESETS.custom.protocol, 'openai')
    assert.equal(DECISION_PROVIDER_PRESETS.custom.requiresKey, false)

    const settingsFile = path.join(dir, 'settings.json')
    writeFileSync(settingsFile, JSON.stringify({
      decisionSystemOneProvider: 'go',
      decisionApiKey: 'sk-should-not-persist-123456',
    }), 'utf8')
    const migratedGo = readPersistedSettings(dir)
    assert.equal(migratedGo.decisionProvider, 'opencode-go')
    assert.equal(migratedGo.decisionApiKey, undefined)

    writeFileSync(settingsFile, JSON.stringify({ decisionSystemOneProvider: 'native' }), 'utf8')
    assert.equal(readPersistedSettings(dir).decisionProvider, 'typesafe')

    const settings = resolveSettings({
      stateDir: dir,
      decisionProvider: 'openrouter',
      decisionApiKey: 'sk-leak-test-123456',
    })
    writePersistedSettings(dir, settings)
    const rawText = readFileSync(settingsFile, 'utf8')
    assert.equal(rawText.includes('sk-leak-test-123456'), false)
    assert.equal(rawText.includes('"stateDir"'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('decision key file stores keys with 0600 permissions and removes the file when cleared', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-dec-keys-'))
  try {
    writeDecisionKey(dir, 'openrouter', 'sk-or-test-abcdefg')
    const filePath = decisionKeysFilePath(dir)
    assert.equal(filePath, path.join(dir, 'decision-keys.json'))
    assert.equal(readDecisionKeys(dir).openrouter, 'sk-or-test-abcdefg')
    assert.equal(statSync(filePath).mode & 0o777, 0o600)
    writeDecisionKey(dir, 'openrouter', '')
    assert.equal(existsSync(filePath), false)
    assert.deepEqual(readDecisionKeys(dir), {})
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('preset providers speak SystemOne with defaults and parse normalized kind/value answers', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-dec-presets-'))
  try {
    const workspaces = [
      { id: 'ws_ui', name: 'ui', cwd: '/ui', description: 'web ui', tags: [], defaultOrchestrator: true, maxConcurrency: 10, createdAt: 1, updatedAt: 1 },
      { id: 'ws_api', name: 'api', cwd: '/api', description: 'backend', tags: [], defaultOrchestrator: true, maxConcurrency: 10, createdAt: 1, updatedAt: 1 },
    ]
    for (const provider of ['opencode-go', 'typesafe', 'openrouter']) {
      const preset = DECISION_PROVIDER_PRESETS[provider]
      writeDecisionKey(dir, provider, `saved-key-${provider}-123456`)
      const calls = []
      const client = new DecisionClient({
        getSettings: () => ({
          ...DEFAULT_SETTINGS,
          stateDir: dir,
          decisionEnabled: true,
          decisionBackend: 'systemone',
          decisionProvider: provider,
          decisionBaseUrl: '',
          decisionModel: '',
          decisionProtocol: 'systemone',
        }),
        env: {},
        resolveCredential: async () => undefined,
        keychainImpl: async () => undefined,
        fetchImpl: async (url, init) => {
          calls.push({ url, init })
          return new Response(JSON.stringify({
            model: 'jev-test-1',
            answers: {
              target_workspace: { choice: 'ws_ui', probabilities: { ws_ui: 0.8, ws_api: 0.07, ambiguous: 0.07, multi: 0.06 } },
              action: { choice: 'new', probabilities: { new: 0.8, continue: 0.07, clarify: 0.07, wayfinder: 0.06 } },
              use_orchestrator: { noul: 0.85 },
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        },
      })
      const hint = await client.triageIntake('fix navbar', workspaces, [])
      assert.equal(hint?.targetWorkspaceId, 'ws_ui')
      assert.equal(hint?.action, 'new')
      assert.equal(hint?.useOrchestrator, true)
      assert.equal(hint?.backend, 'systemone')
      assert.equal(hint?.model, 'jev-test-1')
      assert.equal(typeof hint?.confidence, 'number')
      assert.equal(typeof hint?.margin, 'number')
      assert.equal(calls.length, 1)
      assert.equal(calls[0].url, preset.endpoint)
      assert.equal(calls[0].init.headers.authorization, `Bearer saved-key-${provider}-123456`)
      const body = JSON.parse(calls[0].init.body)
      assert.equal(body.model, preset.defaultModel)
      assert.equal(body.state, JSON.stringify({
        request: 'fix navbar',
        activeSessions: [],
      }))
      for (const question of Object.values(body.questions)) {
        assert.equal(typeof question.instructions, 'string')
        assert.ok(question.instructions.length > 0)
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('decision key resolution prefers saved key over env and fails open without network when missing', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-dec-priority-'))
  const dir2 = mkdtempSync(path.join(tmpdir(), 'sa-dec-nokey-'))
  try {
    writeDecisionKey(dir, 'typesafe', 'saved-key-1234567890')
    let seenAuth = ''
    const clientSaved = new DecisionClient({
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        stateDir: dir,
        decisionEnabled: true,
        decisionBackend: 'systemone',
        decisionProvider: 'typesafe',
        decisionProtocol: 'systemone',
        decisionModel: '',
      }),
      env: { TYPESAFE_API_KEY: 'env-key-1234567890' },
      resolveCredential: async () => undefined,
      keychainImpl: async () => undefined,
      fetchImpl: async (_url, init) => {
        seenAuth = init.headers.authorization
        return new Response(JSON.stringify({
          answers: { q: { noul: 0.9 } },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    const ok = await clientSaved.classify({
      site: 'intake_triage',
      state: 'hello',
      questions: { q: { type: 'noul', criteria: { true: 'yes', false: 'no' } } },
    })
    assert.equal(ok.kind, 'ok')
    assert.equal(seenAuth, 'Bearer saved-key-1234567890')

    let fetchCalls = 0
    const clientNoKey = new DecisionClient({
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        stateDir: dir2,
        decisionEnabled: true,
        decisionBackend: 'systemone',
        decisionProvider: 'typesafe',
        decisionProtocol: 'systemone',
        decisionModel: '',
      }),
      env: {},
      resolveCredential: async () => undefined,
      keychainImpl: async () => undefined,
      fetchImpl: async () => {
        fetchCalls++
        throw new Error('should not call network without key')
      },
    })
    const res = await clientNoKey.classify({
      site: 'intake_triage',
      state: 'hello',
      questions: { q: { type: 'noul', criteria: { true: 'yes', false: 'no' } } },
    })
    assert.equal(res.kind, 'failed')
    assert.equal(res.code, 'no-key')
    assert.equal(fetchCalls, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(dir2, { recursive: true, force: true })
  }
})

test('gemini-decision-1 uses input wire shape on opencode-go and is rejected on other providers', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-dec-gemini-'))
  try {
    const calls = []
    const client = new DecisionClient({
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        stateDir: dir,
        decisionEnabled: true,
        decisionBackend: 'systemone',
        decisionProvider: 'opencode-go',
        decisionProtocol: 'systemone',
        decisionModel: 'gemini-decision-1',
      }),
      env: { OPENCODE_GO_API_KEY: 'go-key-1234567890' },
      resolveCredential: async () => undefined,
      keychainImpl: async () => undefined,
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        return new Response(JSON.stringify({
          model: 'gemini-decision-1',
          answers: { q: { type: 'yes_no', probability: 0.82 } },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    const res = await client.classify({
      site: 'intake_triage',
      state: 'hello',
      questions: { q: { type: 'noul', criteria: { true: 'yes', false: 'no' } } },
    })
    assert.equal(res.kind, 'ok')
    assert.equal(res.answers.q.kind, 'noul')
    assert.equal(res.answers.q.value, 0.82)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://opencode.ai/inference/go/systemone/v1/systemone')
    const body = JSON.parse(calls[0].init.body)
    assert.equal(body.input, 'hello')
    assert.equal(body.model, 'gemini-decision-1')
    assert.equal(calls[0].init.headers['x-goog-api-key'], 'go-key-1234567890')
    assert.equal(calls[0].init.headers.authorization, 'Bearer go-key-1234567890')

    let fetchCalls = 0
    const badClient = new DecisionClient({
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        stateDir: dir,
        decisionEnabled: true,
        decisionBackend: 'systemone',
        decisionProvider: 'typesafe',
        decisionProtocol: 'systemone',
        decisionModel: 'gemini-decision-1',
      }),
      env: {},
      resolveCredential: async () => undefined,
      keychainImpl: async () => undefined,
      fetchImpl: async () => {
        fetchCalls++
        return new Response('{}', { status: 200 })
      },
    })
    const bad = await badClient.classify({
      site: 'intake_triage',
      state: 'hello',
      questions: { q: { type: 'noul', criteria: { true: 'yes', false: 'no' } } },
    })
    assert.equal(bad.kind, 'failed')
    assert.equal(bad.code, 'invalid-model')
    assert.equal(fetchCalls, 0)

    const missingClient = new DecisionClient({
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        stateDir: dir,
        decisionEnabled: true,
        decisionBackend: 'systemone',
        decisionProvider: 'custom',
        decisionProtocol: 'openai',
        decisionBaseUrl: '',
        decisionModel: '',
      }),
      env: {},
      resolveCredential: async () => undefined,
      keychainImpl: async () => undefined,
      fetchImpl: async () => {
        fetchCalls++
        return new Response('{}', { status: 200 })
      },
    })
    const missing = await missingClient.classify({
      site: 'intake_triage',
      state: 'hello',
      questions: { q: { type: 'noul', criteria: { true: 'yes', false: 'no' } } },
    })
    assert.equal(missing.kind, 'failed')
    assert.equal(missing.code, 'not-configured')
    assert.equal(fetchCalls, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runtime persists custom OpenAI decision config, reloads it, and calls a real local HTTP mock', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-dec-http-'))
  const received = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      received.push({ url: req.url, method: req.method, auth: req.headers.authorization, body: JSON.parse(body || '{}') })
      if (req.url === '/v1/chat/completions') {
        const content = JSON.stringify({
          answers: {
            target_workspace: { type: 'choice', selected: 'ws_ui', probabilities: { ws_ui: 0.8, ws_api: 0.07, ambiguous: 0.07, multi: 0.06 } },
            action: { type: 'choice', selected: 'continue', probabilities: { new: 0.07, continue: 0.8, clarify: 0.07, wayfinder: 0.06 } },
            use_orchestrator: { type: 'noul', value: 0.8 },
            probe: { type: 'noul', value: 0.9 },
          },
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ model: 'mock-decision-model', choices: [{ message: { content } }] }))
      } else {
        res.writeHead(404)
        res.end('not found')
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  const testKey = 'sk-test-t5-fake-key-1234567890'
  const fakeCtx = {
    get: () => undefined,
    on: () => () => {},
    logger: { info: () => {}, warn: () => {} },
  }
  const runtime = new SuperAgentRuntime(fakeCtx, { stateDir: dir })
  try {
    const updated = await dispatchRpc(runtime, 'config/update', {
      decisionEnabled: true,
      decisionBackend: 'systemone',
      decisionProvider: 'custom',
      decisionBaseUrl: `http://127.0.0.1:${port}/v1`,
      decisionModel: 'mock-decision-model',
      decisionProtocol: 'openai',
      decisionApiKey: testKey,
    })
    assert.equal(updated.settings.decisionProvider, 'custom')
    assert.equal(updated.settings.decisionBaseUrl, `http://127.0.0.1:${port}/v1`)
    assert.equal(updated.settings.decisionModel, 'mock-decision-model')
    assert.equal(updated.settings.decisionProtocol, 'openai')
    assert.equal(JSON.stringify(updated).includes(testKey), false)

    const settingsText = readFileSync(path.join(dir, 'settings.json'), 'utf8')
    assert.equal(settingsText.includes(testKey), false)
    assert.equal(JSON.parse(settingsText).decisionProvider, 'custom')
    const keysFile = path.join(dir, 'decision-keys.json')
    const keysText = readFileSync(keysFile, 'utf8')
    assert.ok(keysText.includes(testKey))
    assert.equal(statSync(keysFile).mode & 0o777, 0o600)

    const runtime2 = new SuperAgentRuntime(fakeCtx, { stateDir: dir })
    try {
      const s = runtime2.getSettings()
      assert.equal(s.decisionProvider, 'custom')
      assert.equal(s.decisionBaseUrl, `http://127.0.0.1:${port}/v1`)
      assert.equal(s.decisionModel, 'mock-decision-model')
      assert.equal(s.decisionProtocol, 'openai')
      assert.equal(s.decisionBackend, 'systemone')

      const hint = await runtime2.decision.triageIntake('继续修复语音插件', [
        { id: 'ws_ui', name: 'ui', cwd: '/ui', description: 'web ui', tags: [], defaultOrchestrator: true, maxConcurrency: 10, createdAt: 1, updatedAt: 1 },
        { id: 'ws_api', name: 'api', cwd: '/api', description: 'backend', tags: [], defaultOrchestrator: true, maxConcurrency: 10, createdAt: 1, updatedAt: 1 },
      ], [])
      assert.equal(hint?.targetWorkspaceId, 'ws_ui')
      assert.equal(hint?.action, 'continue')
      assert.equal(hint?.useOrchestrator, true)
      assert.equal(hint?.backend, 'openai')
      assert.equal(hint?.model, 'mock-decision-model')
      const call = received[received.length - 1]
      assert.equal(call.method, 'POST')
      assert.equal(call.url, '/v1/chat/completions')
      assert.equal(call.auth, `Bearer ${testKey}`)
      assert.equal(call.body.model, 'mock-decision-model')
      assert.equal(call.body.messages[0].role, 'system')

      const testResult = await dispatchRpc(runtime2, 'decision/test', {})
      assert.equal(testResult.result.ok, true)
      assert.equal(testResult.result.provider, 'custom')
      assert.equal(testResult.result.model, 'mock-decision-model')
      assert.equal(JSON.stringify(testResult).includes(testKey), false)

      const snap = await dispatchRpc(runtime2, 'snapshot', {})
      assert.equal(snap.decisionKeyStatus.custom.configured, true)
      assert.equal(snap.decisionKeyStatus.custom.source, 'saved')
      assert.equal(snap.decisionKeyStatus.custom.mask.includes(testKey), false)
      assert.equal(JSON.stringify(snap).includes(testKey), false)
      const telemetryDir = path.join(dir, 'telemetry')
      const telemetryFiles = existsSync(telemetryDir) ? readdirSync(telemetryDir) : []
      assert.ok(telemetryFiles.length > 0)
      for (const file of telemetryFiles) {
        assert.equal(readFileSync(path.join(telemetryDir, file), 'utf8').includes(testKey), false)
      }

      const cleared = await dispatchRpc(runtime2, 'decision/key/set', { provider: 'custom', apiKey: '' })
      assert.equal(cleared.status.configured, false)
      assert.equal(existsSync(keysFile), false)
      const beforeNoAuth = received.length
      const noAuth = await runtime2.decision.testConnection()
      assert.equal(noAuth.ok, true)
      assert.equal(received[beforeNoAuth].auth, undefined)
    } finally {
      runtime2.stop()
    }
  } finally {
    runtime.stop()
    await new Promise(resolve => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('OpenAI-compatible HTTP errors, malformed JSON, and timeouts fail open and never leak the API key', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-dec-errors-'))
  const server = createServer((req, res) => {
    if (req.url === '/error/v1/chat/completions') {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end(`upstream rejected key ${req.headers.authorization}`)
      return
    }
    if (req.url === '/bad/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'this is not json' } }] }))
      return
    }
    if (req.url === '/slow/v1/chat/completions') {
      setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end('{}')
        }
      }, 2000)
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  const fakeCtx = {
    get: () => undefined,
    on: () => () => {},
    logger: { info: () => {}, warn: () => {} },
  }
  const testKey = 'sk-test-t5-error-key-1234567890'
  const runtime = new SuperAgentRuntime(fakeCtx, { stateDir: dir })
  try {
    await dispatchRpc(runtime, 'config/update', {
      decisionEnabled: true,
      decisionTimeoutMs: 500,
      decisionProvider: 'custom',
      decisionProtocol: 'openai',
      decisionModel: 'mock-model',
      decisionApiKey: testKey,
    })
    const questions = { q: { type: 'noul', criteria: { true: 'yes', false: 'no' } } }
    for (const [route, expectedCode] of [['error', 'error'], ['bad', 'error'], ['slow', 'timeout']]) {
      await dispatchRpc(runtime, 'config/update', { decisionBaseUrl: `http://127.0.0.1:${port}/${route}/v1` })
      const res = await runtime.decision.classify({ site: 'intake_triage', state: 'hello', questions })
      assert.equal(res.kind, 'failed')
      assert.equal(res.code, expectedCode)
      assert.equal(res.message.includes(testKey), false)
      assert.equal(JSON.stringify(res).includes(testKey), false)
    }
    const telemetryDir = path.join(dir, 'telemetry')
    const telemetryFiles = existsSync(telemetryDir) ? readdirSync(telemetryDir) : []
    assert.ok(telemetryFiles.length > 0)
    for (const file of telemetryFiles) {
      assert.equal(readFileSync(path.join(telemetryDir, file), 'utf8').includes(testKey), false)
    }
  } finally {
    runtime.stop()
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runtime decisionKeyStatus resolves DSH credentials and masks the key', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-dec-cred-'))
  const previous = process.env.OPENCODE_GO_API_KEY
  delete process.env.OPENCODE_GO_API_KEY
  try {
    let credCalls = 0
    const fakeCtx = {
      get: (name) => name === 'credentials'
        ? {
            resolve: async (ref) => {
              credCalls++
              return ref === 'OPENCODE_GO_API_KEY' ? { value: 'go-cred-key-1234567890' } : undefined
            },
          }
        : undefined,
      on: () => () => {},
      logger: { info: () => {}, warn: () => {} },
    }
    const runtime = new SuperAgentRuntime(fakeCtx, { stateDir: dir, decisionProvider: 'opencode-go' })
    try {
      let describeCalls = 0
      const origDescribeBound = runtime.decision.describeKey.bind(runtime.decision)
      runtime.decision.describeKey = async (provider) => {
        describeCalls++
        return origDescribeBound(provider)
      }
      const snap = await dispatchRpc(runtime, 'snapshot', {})
      const expected = {
        configured: true,
        mask: maskToken('go-cred-key-1234567890'),
        source: 'credential',
      }
      assert.equal(describeCalls, 4)
      const credCallsAfterFirst = credCalls
      assert.ok(credCallsAfterFirst > 0)
      assert.deepEqual(snap.decisionKeyStatus['opencode-go'], expected)
      assert.equal(snap.decisionKeyStatus['opencode-go'].mask.includes('go-cred-key-1234567890'), false)
      assert.equal(JSON.stringify(snap).includes('go-cred-key-1234567890'), false)
      assert.deepEqual(await origDescribeBound('opencode-go'), expected)
      const credCallsAfterDirect = credCalls

      // Simulate the dashboard's 5s snapshot polling: cached statuses avoid new describeKey lookups.
      for (let i = 0; i < 3; i++) {
        await dispatchRpc(runtime, 'snapshot', {})
      }
      assert.equal(describeCalls, 4)
      assert.equal(credCalls, credCallsAfterDirect)

      // Writing a key invalidates only that provider; the next snapshot refreshes only it.
      const keyResult = await dispatchRpc(runtime, 'decision/key/set', {
        provider: 'opencode-go',
        apiKey: 'saved-override-key-123456',
      })
      assert.equal(keyResult.status.configured, true)
      assert.equal(keyResult.status.source, 'saved')
      assert.equal(JSON.stringify(keyResult).includes('saved-override-key-123456'), false)
      const afterKeySnap = await dispatchRpc(runtime, 'snapshot', {})
      assert.deepEqual(afterKeySnap.decisionKeyStatus['opencode-go'], {
        configured: true,
        mask: maskToken('saved-override-key-123456'),
        source: 'saved',
      })
      assert.equal(JSON.stringify(afterKeySnap).includes('saved-override-key-123456'), false)
      assert.equal(describeCalls, 5)
    } finally {
      runtime.stop()
    }
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_GO_API_KEY
    else process.env.OPENCODE_GO_API_KEY = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

test('decision describeKey reports keychain source without exposing the key', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-dec-keychain-'))
  try {
    const client = new DecisionClient({
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        stateDir: dir,
        decisionProvider: 'typesafe',
      }),
      env: {},
      resolveCredential: async () => undefined,
      keychainImpl: async () => 'keychain-key-abcdef1234',
    })
    const desc = await client.describeKey('typesafe')
    assert.equal(desc.configured, true)
    assert.equal(desc.source, 'keychain')
    assert.equal(desc.mask, maskToken('keychain-key-abcdef1234'))
    assert.equal(desc.mask.includes('keychain-key-abcdef1234'), false)
    assert.equal(JSON.stringify(desc).includes('keychain-key-abcdef1234'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
