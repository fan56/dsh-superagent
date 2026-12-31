import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('lib/client.js loads as classic script and registers sidebar + main slots', () => {
  const code = readFileSync(path.join(root, 'lib', 'client.js'), 'utf8')
  let registered = null
  const sandbox = {
    globalThis: null,
    window: null,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: async () => ({ json: async () => ({ result: { ok: true, value: {} } }) }),
    __ModuleLoader__: {
      load(entry) { registered = entry },
    },
  }
  sandbox.globalThis = sandbox
  sandbox.window = sandbox
  vm.runInNewContext(code, sandbox, { filename: 'lib/client.js' })

  assert.ok(registered)
  assert.equal(registered.id, '@aiwayds/dsh-superagent')

  const mod = registered.factory((spec) => {
    assert.equal(spec, 'react')
    return {
      createElement: () => null,
      useState: (v) => [v, () => {}],
      useEffect: () => {},
      useCallback: (fn) => fn,
      useRef: (v) => ({ current: v }),
      useMemo: (fn) => fn(),
    }
  })

  assert.equal(Array.isArray(mod.inject), true)
  assert.equal(mod.inject.includes('slots'), true)
  assert.equal(mod.inject.includes('connection'), true)

  const slots = []
  mod.apply({
    get: () => undefined,
    connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
    slots: {
      inject(_name, fn) { fn() },
      register(opts) { slots.push(opts); return () => {} },
    },
  })

  assert.equal(slots.some(s => s.name === 'main' && s.key === 'superagent'), true)
  assert.equal(slots.some(s => s.name === 'sidebar.panellist' && s.id === 'superagent' && s.label === 'SuperAgent'), true)

  assert.equal(code.includes('data-ds-dark-theme'), true)
  assert.equal(code.includes('-webkit-app-region: drag'), true)
  assert.equal(code.includes('#0C5B66'), true)
  assert.equal(code.includes('#F4F6F8'), true)
  assert.equal(code.includes('sa-statusbar'), true)
  assert.equal(code.includes('sa-composer-card'), true)
  assert.equal(code.includes('orchestratorCombos'), true)
  assert.equal(code.includes('llmCatalog'), true)
  assert.equal(code.includes('workerProvider'), true)
  assert.equal(code.includes('gemini-decision-1'), true)
  assert.equal(code.includes('opencode-go'), true)
  assert.equal(code.includes('openrouter'), true)
  assert.equal(code.includes('opencode go'), true)
  assert.equal(code.includes('TypeSafe'), true)
  assert.equal(code.includes('自定义'), true)
  assert.equal(code.includes('decisionProvider'), true)
  assert.equal(code.includes('decision/key/set'), true)
  assert.equal(code.includes('decision/test'), true)
  assert.equal(code.includes('跟随宿主默认'), true)
  assert.equal(code.includes('超时阈值（秒）'), true)
  assert.equal(code.includes('Router 预筛超时（秒'), true)
  assert.equal(code.includes('sa-links-svg'), true)
  assert.equal(code.includes('sa-drawer'), true)
  assert.equal(code.includes('sa-divider-v'), true)
  assert.equal(code.includes('sa-inline-num'), true)
  assert.equal(code.includes('routerEffort'), true)
  assert.equal(code.includes('workerEffort'), true)
  assert.equal(code.includes('decisionEffort'), true)
  assert.equal(code.includes('Thinking'), true)
  assert.equal(code.includes('saFlowDash'), true)
  assert.equal(code.includes('worktreeIsolation'), true)
  assert.equal(code.includes('defaultWorktreeIsolation'), true)
  assert.equal(code.includes('request/disambiguate'), true)
  assert.equal(code.includes('worktree/cleanup'), true)
  assert.equal(code.includes('ticketKey'), true)
  assert.equal(code.includes('sa-wt-pill'), true)
  assert.equal(code.includes('sa-composer-textarea'), true)
  assert.equal(code.includes('sa-cmp-pill'), true)
  assert.equal(code.includes('sa-cmp-menu'), true)
  assert.equal(code.includes('sa-send-btn'), true)
  assert.equal(code.includes('sa-cmp-effort-btn'), true)
  assert.equal(code.includes('sa-cmp-menu-3col'), true)
  assert.equal(code.includes('sa-cmp-cols'), true)
  assert.equal(code.includes('sa-cmp-col'), true)
  assert.equal(code.includes('sa-task-card'), true)
  assert.equal(code.includes('sa-composer-dock'), true)
  assert.equal(code.includes('gitlab/glab/install'), true)
  assert.equal(code.includes('gitlab/test'), true)
  assert.equal(code.includes('request/confirm-repo'), true)
  assert.equal(code.includes('completions/mark-read'), false)
  assert.equal(code.includes('全部已阅'), false)
  assert.equal(code.includes('sa-overview-panels'), true)
  assert.equal(code.includes('sa-needs-panel'), true)
  assert.equal(code.includes('sa-recent-panel'), false)
  assert.equal(code.includes('sa-recent-row'), false)
  assert.equal(code.includes('sa-recent-popover'), false)
  assert.equal(code.includes('最近完成'), false)
  assert.equal(code.includes('需要我处理 ('), true)
  assert.equal(code.includes('sa-repo-opt'), true)
  assert.equal(code.includes('is-hover'), true)
  assert.equal(code.includes('sa-issue-question-card'), true)
  assert.equal(code.includes('issue/reply'), true)
  assert.equal(code.includes('kind === \'clarify\'') || code.includes("kind === 'clarify'"), true)
  assert.equal(code.includes('sa-composer-attachments'), true)
  assert.equal(code.includes('composerImages'), true)
  assert.equal(code.includes('onPaste'), true)
  assert.equal(code.includes('已确认完成'), false)
  assert.equal(code.includes('sa-orbit-hover-pulse'), true)
  assert.equal(code.includes('hover-pulse'), true)
  assert.equal(code.includes('track/read'), true)
  assert.equal(code.includes('一键安装 glab'), true)
  assert.equal(code.includes('gitlab/projects/search'), true)
  assert.equal(code.includes('gitlab/local/search'), true)
  assert.equal(code.includes('gitlab/repo/clone'), true)
  assert.equal(code.includes('搜索或输入 group/repo'), true)
  assert.equal(code.includes('sa-topbar-inner'), true)
  assert.equal(code.includes('sa-tab-tags'), true)
  assert.equal(code.includes('sa-tab-tag'), true)
  assert.equal(code.includes('sa-width-handle'), true)
  assert.equal(code.includes('--sa-content-width'), true)
  assert.equal(code.includes('data-tab'), true)
  assert.equal(code.includes('gitlab/repo/upsert-batch'), true)
  assert.equal(code.includes('sa-combo-bar'), true)
  assert.equal(code.includes('批量添加'), true)
  assert.equal(code.includes('全选'), true)
  assert.equal(code.includes('进入目录'), true)
  assert.equal(code.includes('请先点选至少一个目标仓库'), true)
  assert.equal(code.includes('request/cancel'), true)
  assert.equal(code.includes('session/finish'), true)
  assert.equal(code.includes('取消任务'), true)
  assert.equal(code.includes('结束任务'), true)
  assert.equal(code.includes('sa-live-shell'), true)
  assert.equal(code.includes('sa-orbit-svg'), true)
  assert.equal(code.includes('sa-state-bracket'), true)
  assert.equal(code.includes('sa-wave-path'), false)
  assert.equal(code.includes('sa-mini-activity'), false)
  assert.equal(code.includes('实时执行动态'), true)
  assert.equal(code.includes('dsh-superagent-orbit-collapsed'), true)
  assert.equal(code.includes('track/finish'), true)
  assert.equal(code.includes('track/cancel'), true)
  assert.equal(code.includes('任务已完成 · 待确认'), true)
  assert.equal(code.includes("s.state === \"done\" || s.state === \"idle\"") || code.includes("s.state === 'done' || s.state === 'idle'"), true)
  assert.equal(code.includes('fadeOut'), true)
  assert.equal(code.includes('hasPendingReview'), true)
  assert.equal(code.includes('avoidTopLabelAngle'), true)
  assert.equal(code.includes('r: 104'), true)
  assert.equal(code.includes('ORBIT_CY - 107'), true)
  assert.equal(code.includes('session/report'), true)
  assert.equal(code.includes('session/proof-file'), true)
  assert.equal(code.includes('session/request-proof'), true)
  assert.equal(code.includes('track/report'), true)
  assert.equal(code.includes('sa-md-table'), true)
  assert.equal(code.includes('打回补证'), true)
  assert.equal(code.includes('重新总结'), true)
  assert.equal(code.includes('talk-like-human'), true)
  assert.equal(code.includes('ORBIT_MAX_ISSUES'), true)
  assert.equal(code.includes('ORBIT_FLAT_TASK_LIMIT'), true)
  assert.equal(code.includes('worktreeRoot'), true)
  assert.equal(code.includes('worktree/validate'), true)
  assert.equal(code.includes('requiresWorktreeRootConfirmation'), true)
  assert.equal(code.includes('worktreeRetentionDays'), true)
  assert.equal(code.includes('worktreeMaxCount'), true)
  assert.equal(code.includes('worktree/gc'), true)
  assert.equal(code.includes('Worktree 统一放置目录'), true)
  assert.equal(code.includes('立即清理 Worktree'), true)
  assert.equal(code.includes('runtime/halt'), true)
  assert.equal(code.includes('runtime/resume'), true)
  assert.equal(code.includes('停止全部'), true)
  assert.equal(code.includes('续跑全部'), true)
  assert.equal(code.includes('可安全重启'), true)
  assert.equal(code.includes('distributeSpokeAngles'), true)
  assert.equal(code.includes('sa-roster-children'), true)
  assert.equal(code.includes('max-height: 240px'), true)
  assert.equal(code.includes('grid-template-columns: minmax(0, 1fr);'), true)
  assert.equal(code.includes('minmax(0, 1fr) minmax(0, 1fr)'), false)
  assert.equal(code.includes('max-width: 320px'), true)
  assert.equal(code.includes('max-width: 120px'), false)
  assert.equal(code.includes('container-type: inline-size'), true)
  assert.equal(code.includes('ORBIT_DONE_TTL_MS'), true)
  assert.equal(code.includes('done-task-row'), true)
  assert.equal(code.includes('done-list-toggle'), true)
  assert.equal(code.includes('sa-task-tooltip'), true)
  assert.equal(code.includes('var(--sa-content-width, 100%)'), true)
  assert.equal(code.includes('#3B5BDB'), true)
  assert.equal(code.includes('polygon'), true)
  assert.equal(code.includes('sa-orbit-spoke-hit'), true)
  assert.equal(code.includes('活跃 Issue'), true)
  assert.equal(code.includes('全部 Issue'), true)
  assert.equal(code.includes('track/ask'), true)
  assert.equal(code.includes('session/ask'), true)
  assert.equal(code.includes('targetTrackId'), true)
  assert.equal(code.includes('附着 Issue：自动判断'), true)
  assert.equal(code.includes('仅问报告'), true)
  assert.equal(code.includes('直接派单'), true)
  assert.equal(code.includes('关闭 Issue'), true)
  assert.equal(code.includes('sa-qa-thread'), true)
  assert.equal(code.includes('summaryGenerating'), true)
  assert.equal(code.includes('总结已就绪'), true)
  assert.equal(code.includes('computeDoneAngles'), true)
  assert.equal(code.includes('打回继续解决') || code.includes('派子任务核查'), true)
  assert.equal(code.includes('stroke-dashoffset'), true)
  assert.equal(code.includes('sa-level-bar'), true)
  assert.equal(code.includes('sa-issue-progress'), true)
  assert.equal(code.includes('saProgressSweep'), true)
  assert.equal(code.includes('智能对话'), true)
  assert.equal(code.includes('主验收台'), true)
  assert.equal(code.includes('子任务 · 证据钻取'), true)
  assert.equal(code.includes('fmtClock'), true)
  assert.equal(code.includes('getUiWorkspace'), true)
  assert.equal(code.includes('关联工单与会话'), true)
  assert.equal(code.includes('进入会话'), true)
  assert.equal(code.includes('自动识别仓库（LLM 自然语言识别）'), true)
  assert.equal(code.includes('dangerouslySetInnerHTML'), false)
  assert.equal(code.includes('（ms'), false)
  assert.equal(code.includes('超时阈值（ms）'), false)
  assert.equal(/volvo/i.test(code), false)
})
