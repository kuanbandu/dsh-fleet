#!/usr/bin/env node
/**
 * Self-test for dsh-fleet's scheduler half. Runs no model and no external CLI:
 * every worker is `scripts/stub-agent.mjs` spawned with this Node binary, so the
 * queue, deadline, retry, stop, adoption, and log paths are all exercised for
 * real. `node scripts/selftest.mjs` prints one line per check and exits non-zero
 * on the first failure.
 */

import { mkdtempSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildAgentTable, buildBrief, DEFAULT_AGENTS, readLocalOverrides } from '../lib/agents.js'
import { parseTranscript, readAgentTranscript } from '../lib/transcript.js'
import { appendFacts, briefFacts, extractFacts, findDuplicates, readFacts, safeName } from '../lib/facts.js'
import { STAGE_ORDER, gate, pipelineAssignment, renderFinding, slugify, stageBrief } from '../lib/pipeline.js'
import { Fleet, isAlive, readHandoff, tailFile, usageOf } from '../lib/runner.js'

const STUB = new URL('./stub-agent.mjs', import.meta.url).pathname
let failures = 0
let checks = 0

/** Print one check result and remember failures. */
function check(label, condition, detail) {
  checks += 1
  if (condition) {
    console.log(`  ok   ${label}`)
  } else {
    failures += 1
    console.log(`  FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

/** Fresh data directory for one scenario. */
function freshDir(label) {
  return mkdtempSync(join(tmpdir(), `dsh-fleet-${label}-`))
}

/** Stub agent table: a real process, no login, no tokens. */
function stubAgents(extra = {}) {
  return buildAgentTable([
    { id: 'stub', label: 'Stub', command: process.execPath, args: [STUB, '{brief}'], ...extra },
  ], ['claude', 'codex', 'cyberstrike', 'artex'])
}

/** Wait until a predicate holds or the budget runs out. */
async function until(predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return false
}

console.log('dsh-fleet selftest')

// --- catalog ---------------------------------------------------------------
{
  console.log('catalog')
  const table = buildAgentTable([{ id: 'opencode', args: ['run', '{prompt}'] }])
  check('shipped catalog has the five runnable-agent slots + two services', DEFAULT_AGENTS.length === 7, DEFAULT_AGENTS.length)
  check('override replaces only the fields it sets', table.get('opencode').args.join(' ') === 'run {prompt}' && table.get('opencode').adapter === 'cli')
  check('disabled ids are dropped', !stubAgents().has('claude'))
  check('cyberstrike 走 MCP 适配器并带驱动', buildAgentTable().get('cyberstrike').adapter === 'mcp' && Boolean(buildAgentTable().get('cyberstrike').driver))
  check('artex 走 HTTP 适配器并带驱动', buildAgentTable().get('artex').adapter === 'http' && Boolean(buildAgentTable().get('artex').driver))
}

// --- brief -----------------------------------------------------------------
{
  console.log('brief')
  const agent = { id: 'stub', label: 'Stub' }
  const brief = buildBrief({ agent, runId: 'r-1', goal: '给客户的原始需求', assignment: '只做第一步', cwd: '/tmp', timeoutSec: 600 })
  check('brief carries the verbatim goal', brief.includes('给客户的原始需求'))
  check('brief carries the worker assignment', brief.includes('只做第一步'))
  check('brief states the deadline in minutes', brief.includes('约 10 分钟'))
  check('brief demands the three-part deliverable', brief.includes('## 结论') && brief.includes('## 证据 / 产出') && brief.includes('## 未完成 / 风险'))
}

// --- happy path ------------------------------------------------------------
{
  console.log('happy path')
  const fleet = new Fleet({ dataDir: freshDir('ok'), agents: stubAgents(), maxConcurrent: 2, pollMs: 200 })
  const before = fleet.dispatch({ agentId: 'stub', goal: '跑通闭环', assignment: '打印三步', brief: id => `goal 跑通闭环 run ${id}`, cwd: tmpdir() })
  const after = fleet.dispatch({ agentId: 'stub', goal: '跑通闭环', assignment: '打印三步', brief: id => `goal 跑通闭环 run ${id}`, cwd: tmpdir() })
  check('dispatch returns distinct run ids', before.runId !== after.runId)
  check('run starts in queued or running', ['queued', 'running'].includes(before.state), before.state)
  await fleet.waitFor([before.runId, after.runId], 20_000)
  const one = fleet.view(before.runId, 40)
  check('worker reaches done', one.state === 'done', `${one.state} exit=${one.exitCode}`)
  check('brief.md written with the run id', readFileSync(one.briefPath, 'utf8').includes(before.runId))
  check('out.log has the header, the work, and the deliverable', one.tail.includes('attempt 1') && one.tail.includes('## 结论') && one.tail.includes('## 证据'))
  check('worker inherited FLEET_RUN_ID', one.tail.includes(before.runId))
  check('summary counts both runs as done', fleet.summary().done === 2, JSON.stringify(fleet.summary()))
  check('a clean worker carries no suspect flags', one.suspect.length === 0, JSON.stringify(one.suspect))
  fleet.dispose()
}

// --- concurrency slots -----------------------------------------------------
{
  console.log('concurrency')
  const fleet = new Fleet({ dataDir: freshDir('slots'), agents: stubAgents({ env: { STUB_SLEEP_MS: '1500' } }), maxConcurrent: 1, pollMs: 100 })
  const first = fleet.dispatch({ agentId: 'stub', goal: 'g', brief: 'b', cwd: tmpdir() })
  const second = fleet.dispatch({ agentId: 'stub', goal: 'g', brief: 'b', cwd: tmpdir() })
  await new Promise(resolve => setTimeout(resolve, 400))
  check('one slot means the second run waits in the queue', fleet.view(first.runId).state === 'running' && fleet.view(second.runId).state === 'queued')
  await fleet.waitFor([first.runId, second.runId], 20_000)
  check('queued run eventually runs', fleet.view(second.runId).state === 'done')
  fleet.dispose()
}

// --- exit code vs. real work -----------------------------------------------
{
  console.log('suspect output')
  const fleet = new Fleet({ dataDir: freshDir('suspect'), agents: stubAgents({ env: { STUB_FAKE_ERROR: '1' } }), pollMs: 100 })
  const run = fleet.dispatch({ agentId: 'stub', goal: 'g', brief: 'b', cwd: tmpdir() })
  await fleet.waitFor([run.runId], 20_000)
  const view = fleet.view(run.runId, 10)
  check('exit 0 with a provider failure stays "done"', view.state === 'done' && view.exitCode === 0)
  check('but it is flagged suspect', view.suspect.length >= 2, JSON.stringify(view.suspect))
  check('the note explains why it is not a success', String(view.note ?? '').includes('失败特征'), view.note)
  fleet.dispose()
}

// --- deadline --------------------------------------------------------------
{
  console.log('deadline')
  const fleet = new Fleet({ dataDir: freshDir('timeout'), agents: stubAgents({ env: { STUB_SLEEP_MS: '9000' } }), pollMs: 100 })
  const run = fleet.dispatch({ agentId: 'stub', goal: 'g', brief: 'b', cwd: tmpdir(), timeoutSec: 2 })
  const finished = await until(() => ['timeout', 'stopped', 'failed', 'done'].includes(fleet.view(run.runId).state), 20_000)
  const view = fleet.view(run.runId)
  check('deadline kills the worker', finished && view.state === 'timeout', view.state)
  // 2026-12 起改成三段式：0.85T 收尾窗口、0.95T SIGTERM、1.0T 硬截止。
  check('deadline 触发收尾窗口标记', Boolean(view.windDownAt), String(view.windDownAt))
  check('deadline 触发 SIGTERM 收尾标记', Boolean(view.termAt), String(view.termAt))
  check('超时后保留输出尾巴（字段存在即可，可能为空）', typeof view.partialTail === 'string' || view.partialTail === null, String(view.partialTail).slice(0, 60))
  // 走到哪一段取决于轮询落点：硬截止写「截止时间」，0.95T 优雅 SIGTERM 写「收尾」，两者都算记录在案
  check('deadline is recorded on the run', /截止时间|收尾/.test(String(view.note ?? '')), view.note)
  fleet.dispose()
}

// --- stop ------------------------------------------------------------------
{
  console.log('stop')
  const fleet = new Fleet({ dataDir: freshDir('stop'), agents: stubAgents({ env: { STUB_SLEEP_MS: '9000' } }), pollMs: 100 })
  const run = fleet.dispatch({ agentId: 'stub', goal: 'g', brief: 'b', cwd: tmpdir() })
  await until(() => fleet.view(run.runId).state === 'running', 5000)
  const result = fleet.stop(run.runId)
  const finished = await until(() => fleet.view(run.runId).state === 'stopped', 20_000)
  check('stop reports the live run', result.stopped.includes(run.runId))
  check('stop lands in the stopped state', finished, fleet.view(run.runId).state)
  fleet.dispose()
}

// --- failure and retry -----------------------------------------------------
{
  console.log('retry')
  const fleet = new Fleet({ dataDir: freshDir('retry'), agents: stubAgents({ env: { STUB_EXIT_CODE: '3' } }), pollMs: 100, retryLimit: 1 })
  const run = fleet.dispatch({ agentId: 'stub', goal: 'g', brief: 'b', cwd: tmpdir() })
  const finished = await until(() => fleet.view(run.runId).state === 'failed', 25_000)
  const view = fleet.view(run.runId)
  check('failed attempt is retried once', view.attempts === 2, view.attempts)
  check('retry keeps the exit code', finished && view.exitCode === 3, view.exitCode)
  check('both attempts are in the log', (readFileSync(view.logPath, 'utf8').match(/attempt \d/g) ?? []).length === 2)
  fleet.dispose()
}

// --- restart adoption ------------------------------------------------------
{
  console.log('adoption')
  const dir = freshDir('adopt')
  const runsDir = join(dir, 'runs')
  mkdirSync(join(runsDir, 'r-20260101-000000-abcd'), { recursive: true })
  const orphan = {
    id: 'r-20260101-000000-abcd',
    agentId: 'stub',
    state: 'running',
    pid: process.pid,
    attempts: 1,
    timeoutSec: 600,
    createdAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    logPath: join(runsDir, 'r-20260101-000000-abcd', 'out.log'),
    briefPath: join(runsDir, 'r-20260101-000000-abcd', 'brief.md'),
  }
  writeFileSync(join(runsDir, orphan.id, 'state.json'), JSON.stringify(orphan))
  writeFileSync(join(runsDir, 'r-20260101-000000-aaaa.state.json'), '{}')
  writeFileSync(join(runsDir, orphan.id, 'out.log'), 'line-1\nline-2\nline-3\nline-4\nline-5\n')
  const fleet = new Fleet({ dataDir: dir, agents: stubAgents(), pollMs: 200 })
  const adopted = fleet.view(orphan.id, 0)
  check('a live pid from a previous Harness is re-adopted', adopted?.state === 'running' && adopted.note.includes('按 pid'), adopted?.note)
  check('isAlive rejects a dead pid', isAlive(999_999_999) === false)
  const tail = tailFile(join(runsDir, orphan.id, 'out.log'), 2)
  check('tailFile returns the last lines of a log', tail.includes('line-5') && !tail.includes('line-1'), JSON.stringify(tail))
  fleet.dispose()
}

// --- remote adapters (mcp / http) -----------------------------------------
{
  console.log('remote adapters')
  const { spawn } = await import('node:child_process')
  const stubPath = new URL('./stub-mcp-server.mjs', import.meta.url).pathname
  const stub = spawn(process.execPath, [stubPath], { env: { ...process.env, STUB_POLLS: '2' }, stdio: ['ignore', 'pipe', 'inherit'] })
  const port = await new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => reject(new Error('stub 平台没起来')), 8000)
    stub.stdout.on('data', (chunk) => {
      buffer += String(chunk)
      const match = buffer.match(/PORT=(\d+)/)
      if (match) {
        clearTimeout(timer)
        resolve(Number(match[1]))
      }
    })
  })
  const base = 'http://127.0.0.1:' + String(port)

  const dir = freshDir('remote')
  writeFileSync(join(dir, 'secrets.json'), JSON.stringify({
    stub: { mcpToken: 'stub-token', username: 'stub-user', password: 'stub-password' },
  }))

  const remoteAgents = buildAgentTable([
    {
      id: 'stub-mcp',
      adapter: 'mcp',
      endpoint: base + '/mcp',
      identity: 'stub',
      spec: {
        headers: { 'X-MCP-Token': '@stub.mcpToken' },
        create: { tool: 'batch_task_create', toText: 'tasks', args: { title: 'stub {runId}' } },
        start: { tool: 'batch_task_start' },
        poll: { tool: 'batch_task_get', intervalSec: 1, doneQueueStatuses: ['completed'], failQueueStatuses: ['failed'] },
      },
    },
    {
      id: 'stub-http',
      adapter: 'http',
      endpoint: base,
      identity: 'stub',
      spec: {
        login: { path: '/api/auth/login', body: { username: '@stub.username', password: '@stub.password' }, tokenPath: 'token' },
        create: { path: '/api/tasks', body: { description: 'dsh-fleet {runId}', goal: '{brief}' }, idPath: 'id' },
        poll: { path: '/api/tasks/{id}', statePath: 'status', intervalSec: 1, doneStatuses: ['completed'], failStatuses: ['failed'] },
        outcome: { path: '/api/tasks/{id}/outcome' },
      },
    },
  ], ['claude', 'codex', 'cyberstrike', 'artex'])

  const fleet = new Fleet({ dataDir: dir, agents: remoteAgents, pollMs: 100 })
  const mcpRun = fleet.dispatch({ agentId: 'stub-mcp', goal: '平台任务', brief: (id) => 'goal 平台任务 run ' + id, cwd: tmpdir() })
  const httpRun = fleet.dispatch({ agentId: 'stub-http', goal: '平台任务', brief: (id) => 'goal 平台任务 run ' + id, cwd: tmpdir() })
  await fleet.waitFor([mcpRun.runId, httpRun.runId], 40_000)
  const mcpView = fleet.view(mcpRun.runId, 80)
  const httpView = fleet.view(httpRun.runId, 80)
  check('mcp 适配器把一个队列跑成一个 run', mcpView.state === 'done', mcpView.state + ' exit=' + String(mcpView.exitCode) + ' ' + String(mcpView.tail).slice(-300))
  check('mcp 驱动读到队列 id 并落地结论', mcpView.tail.includes('队列 q-stub') && mcpView.tail.includes('## 结论'))
  check('http 适配器登录→建任务→轮询→取结果', httpView.state === 'done', httpView.state + ' exit=' + String(httpView.exitCode) + ' ' + String(httpView.tail).slice(-300))
  check('http 驱动带上平台任务 id 与结果', httpView.tail.includes('任务 #7') && httpView.tail.includes('stub outcome'))
  check('远端 run 不被误判 suspect', mcpView.suspect.length === 0 && httpView.suspect.length === 0)
  fleet.dispose()
  stub.kill('SIGTERM')
}

// --- stop-loss artefacts ---------------------------------------------------
console.log('stop-loss')
{
  const dir = freshDir('handoff')
  check('handoff: 没有文件时 found=false', readHandoff(dir).found === false)
  writeFileSync(join(dir, 'handoff.md'), '## 已确认\n- /phpMyAdmin 返回 200\n')
  const got = readHandoff(dir)
  check('handoff: 读到内容', got.found && got.text.includes('/phpMyAdmin'), got.text)
  writeFileSync(join(dir, 'handoff.md'), 'x'.repeat(9000))
  check('handoff: 超长截断', readHandoff(dir, 6000).text.length < 6200, String(readHandoff(dir, 6000).text.length))

  check('usage: 解析 total_tokens', usageOf('done. total_tokens: 12,345')?.total === 12345, JSON.stringify(usageOf('done. total_tokens: 12,345')))
  check('usage: 解析 input/output 相加', usageOf('{"input_tokens":100,"output_tokens":250}')?.total === 350, JSON.stringify(usageOf('{"input_tokens":100,"output_tokens":250}')))
  check('usage: 无 token 时返回 null（不编数字）', usageOf('all good, nothing to report') === null)
}

// --- engagement facts ------------------------------------------------------
console.log('facts')
{
  const text = [
    '1. 打开 https://www.infosec.com.cn/phpMyAdmin/index.php ，返回 200，就是登录页',
    '2. https://www.infosec.com.cn/phpMyAdmin/README 返回 200，phpMyAdmin Version 3.5.8.2',
    '3. https://www.infosec.com.cn/admin 返回 302 跳到 /admin/log/login',
    '4. 这个 https://www.infosec.com.cn/phpMyAdmin/ 是未授权暴露',
  ].join('\n')
  const facts = extractFacts(text)
  check('facts: 抽出 URL+状态码', facts.filter(f => f.type === 'http').length >= 3, JSON.stringify(facts.map(f => f.type)))
  check('facts: 抽出组件版本', facts.some(f => f.type === 'version' && f.value === '3.5.8.2'), JSON.stringify(facts.find(f => f.type === 'version')))
  check('facts: 组件名不吞 URL 残片', facts.filter(f => f.type === 'version').every(f => !String(f.asset ?? '').includes('.')), JSON.stringify(facts.filter(f => f.type === 'version')))

  const dir = freshDir('facts')
  const target = 'www.infosec.com.cn:443'
  const first = appendFacts(dir, target, facts, { runId: 'r-1' })
  const second = appendFacts(dir, target, facts, { runId: 'r-2' })
  check('facts: 首次写入', first.added === facts.length, JSON.stringify({ added: first.added, skipped: first.skipped }))
  check('facts: 重复写入被抑制', second.added === 0 && second.skipped === facts.length, JSON.stringify(second))
  check('facts: 读回条数一致', readFacts(dir, target).length === facts.length)
  check('facts: 目录名安全化', safeName('www.Infosec.com.cn:443') === 'www.infosec.com.cn-443', safeName('www.Infosec.com.cn:443'))

  const hits = findDuplicates(readFacts(dir, target), [{ type: 'http', url: 'https://www.infosec.com.cn/phpMyAdmin/index.php/', value: '200' }])
  check('facts: 尾斜杠也能查重', hits.length === 1, JSON.stringify(hits.map(h => h.known.key)))
  const brief = briefFacts(readFacts(dir, target))
  check('facts: 简报片段包含已知 URL', brief.includes('phpMyAdmin/index.php'), brief.slice(0, 80))
  check('facts: 空 engagement 返回空简报', briefFacts([]) === '')
}

// --- bounty pipeline -------------------------------------------------------
console.log('pipeline')
{
  check('pipeline: 阶段顺序固定', STAGE_ORDER.join('>') === 'recon>verify>report>submit', STAGE_ORDER.join('>'))

  const empty = gate('verify', [])
  check('pipeline: 空笔记进 verify 被拦', empty.ok === false && empty.missing[0].type === 'exposure', JSON.stringify(empty))

  const facts = [
    { type: 'http', url: 'https://www.infosec.com.cn/phpMyAdmin/index.php', value: '200', ts: '2026-12-02' },
    { type: 'version', asset: 'phpmyadmin', value: '3.5.8.2', ts: '2026-12-02' },
    { type: 'exposure', url: 'https://www.infosec.com.cn/phpMyAdmin/', value: '未授权', ts: '2026-12-02' },
  ]
  check('pipeline: 有 exposure 后放行 verify', gate('verify', facts).ok === true, JSON.stringify(gate('verify', facts)))
  check('pipeline: recon 门禁需要 http 事实', gate('recon', [{ type: 'version', value: '1' }]).ok === false)

  const brief = stageBrief('verify')
  check('pipeline: 阶段简报含纪律', brief.includes('不要临时扩大范围') || brief.includes('只验证 recon 阶段列出的候选'), brief.slice(0, 60))
  check('pipeline: 阶段简报含产出要求', brief.includes('产出要求'), brief.slice(0, 40))

  const finding = renderFinding(facts, { target: 'www.infosec.com.cn', platform: '补天' })
  check('pipeline: 草稿含事实表', finding.markdown.includes('| http | https://www.infosec.com.cn/phpMyAdmin/index.php | 200 |'), finding.markdown.slice(0, 120))
  check('pipeline: 草稿含可复现命令', finding.markdown.includes("curl -sk --noproxy '*'") && finding.markdown.includes('期望 200'))
  check('pipeline: 草稿含提交前自检', finding.markdown.includes('提交前自检') && finding.markdown.includes('查过重复'))
  check('pipeline: 草稿不编造利用结论', finding.markdown.includes('未能证明'), '缺少边界声明')
  check('pipeline: slug 可作文件名', /^[a-z0-9\u4e00-\u9fa5-]+$/.test(slugify('https://www.infosec.com.cn/phpMyAdmin/')), slugify('https://www.infosec.com.cn/phpMyAdmin/'))

  const asg = pipelineAssignment('recon', 'www.infosec.com.cn', '把暴露面摊开')
  check('pipeline: 分工里带目标与阶段', asg.includes('www.infosec.com.cn') && asg.includes('本次阶段'), asg.slice(0, 60))
}

// --- cooperative cancellation (DSH 0.3) -----------------------------------
console.log('cancellation')
{
  const fleet = new Fleet({ dataDir: freshDir('abort'), agents: stubAgents({ env: { STUB_SLEEP_MS: '9000' } }), pollMs: 100 })
  const run = fleet.dispatch({ agentId: 'stub', goal: 'g', brief: 'b', cwd: tmpdir(), timeoutSec: 30 })
  const ac = new AbortController()
  ac.abort()
  const t0 = Date.now()
  const settled = await fleet.waitFor([run.runId], 10_000, ac.signal)
  const waited = Date.now() - t0
  check('abort: 已取消的 signal 立即结束等待', settled === false && waited < 1500, `waited=${waited}ms settled=${settled}`)
  const ac2 = new AbortController()
  const t1 = Date.now()
  const quick = await fleet.waitFor([run.runId], 1200, ac2.signal)
  check('abort: 未取消时照常等到超时', quick === false && Date.now() - t1 >= 1000, `elapsed=${Date.now() - t1}ms`)
  fleet.stop(run.runId)
  fleet.dispose()
}

// --- per-machine overrides -------------------------------------------------
console.log('local overrides')
{
  const dir = freshDir('local-overrides')
  check('local overrides: 缺文件时安全返回空', readLocalOverrides(dir).agents.length === 0)
  writeFileSync(join(dir, 'agents.local.json'), JSON.stringify({ agents: [{ id: 'x', command: '/bin/true' }], disabled: ['y'] }))
  const got = readLocalOverrides(dir)
  check('local overrides: 读到 agents 与 disabled', got.agents.length === 1 && got.disabled[0] === 'y', JSON.stringify(got))
  writeFileSync(join(dir, 'agents.local.json'), '{ not json')
  check('local overrides: 坏 JSON 不抛错', readLocalOverrides(dir).agents.length === 0)
}

// --- platform transcripts --------------------------------------------------
{
  console.log('transcripts')
  const dir = freshDir('transcript')
  const planner = join(dir, 'exp9-planner.jsonl')
  const worker = join(dir, 'exp9-worker-i1.jsonl')
  writeFileSync(planner, [
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'plan it' }] } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '## 结论\n规划器第一版' }] } }),
  ].join('\n'))
  writeFileSync(worker, [
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '## 结论\n执行器最终结论' }] } }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'x' }] } }),
  ].join('\n'))
  // Deterministic order: the worker transcript is newer, so its text wins.
  const now = Date.now() / 1000
  utimesSync(planner, now - 10, now - 10)
  utimesSync(worker, now, now)

  const read = readAgentTranscript({ dir, pattern: 'exp{id}-*.jsonl', id: '9' })
  check('transcript: 取到最后一个 assistant 文本', read.found && read.text.includes('执行器最终结论'), read.text)
  check('transcript: 只匹配该任务的文件', read.files.length === 2, read.files.join(','))
  check('transcript: 无匹配时安全返回', !readAgentTranscript({ dir, pattern: 'exp{id}-*.jsonl', id: '10' }).found)
  check('transcript: 目录不存在时安全返回', !readAgentTranscript({ dir: '/nonexistent-dir', pattern: '*', id: '1' }).found)
  check('transcript: 只有 tool_use 的消息不产出空文本', parseTranscript(JSON.stringify({ message: { role: 'assistant', content: [{ type: 'tool_use' }] } })).length === 0)
}

// --- retention -------------------------------------------------------------
{
  console.log('retention')
  const dir = freshDir('prune')
  const fleet = new Fleet({ dataDir: dir, agents: stubAgents(), pollMs: 100, keepRuns: 1 })
  const first = fleet.dispatch({ agentId: 'stub', goal: 'g', brief: 'b', cwd: tmpdir() })
  await fleet.waitFor([first.runId], 20_000)
  const second = fleet.dispatch({ agentId: 'stub', goal: 'g', brief: 'b', cwd: tmpdir() })
  await fleet.waitFor([second.runId], 20_000)
  fleet.dispose()
  const before = readdirSync(join(dir, 'runs')).length
  const reopened = new Fleet({ dataDir: dir, agents: stubAgents(), pollMs: 100, keepRuns: 1 })
  const after = readdirSync(join(dir, 'runs')).length
  check('activation prunes finished runs beyond keepRuns', before === 2 && after === 1, `${before} → ${after}`)
  check('the newest run survives pruning', reopened.runs.has(second.runId) && !reopened.runs.has(first.runId))
  reopened.dispose()
}

// --- unknown ---------------------------------------------------------------
{
  console.log('validation')
  const fleet = new Fleet({ dataDir: freshDir('valid'), agents: stubAgents(), pollMs: 200 })
  let threw = false
  try {
    fleet.dispatch({ agentId: 'nope', goal: 'g', brief: 'b', cwd: tmpdir() })
  } catch {
    threw = true
  }
  check('dispatching an unknown agent throws', threw)
  fleet.dispose()
}

console.log(failures === 0 ? `\nPASS ${checks} checks` : `\nFAIL ${failures}/${checks} checks`)
process.exit(failures === 0 ? 0 : 1)
