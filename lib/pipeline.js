/**
 * Bounty pipeline — staged orchestration with hard gates.
 *
 * 挖赏金的活不是"派一个 agent 干到底"，而是四个阶段，每个阶段有**明确的产出物**和
 * **进入下一阶段的门禁**。门禁不通过就停，不硬着头皮往下走 —— 这是从 46% run 被
 * 硬截止、以及"六条历史提交全被驳回"里学到的：
 *
 *   recon   资产与暴露面：域、端口、目录、版本            → 产出 http / version 事实
 *   verify  复现与危害：只读、一次、留证                  → 产出 exposure 事实 + 证据文件
 *   report  按平台模板写 finding 草稿                     → 产出 findings/<slug>.md
 *   submit  **不自动执行**：交给人来点提交                → 产出 check 结论与待提交清单
 *
 * 本模块只有纯函数：阶段定义、门禁判定、finding 渲染。真正的派发在 tools.js。
 */

/** Canonical stage order. */
export const STAGE_ORDER = ['recon', 'verify', 'report', 'submit']

/**
 * Stage definitions. `needs` is the gate into the *next* stage: how many facts of which
 * type the engagement must already hold. Keep it minimal — a gate that is easy to satisfy
 * is worse than no gate.
 */
export const STAGES = {
  recon: {
    id: 'recon',
    title: '侦察：把攻击面摊开',
    needs: { http: 1 },
    deliverable: '已确认的存活端点、组件版本、可疑路径（写进 handoff.md 与输出）',
    rules: [
      '先被动后主动：能从不接触目标的地方拿到的信息，不要打目标。',
      '限速：单目标不超过 5 请求/秒；路径枚举优先用字典而不是全量爆破。',
      '只读：GET/HEAD。不提交表单、不登录、不上传。',
      '每确认一条"URL + 状态码"就追加进 handoff.md，格式：`- http <url> <code>`。',
    ],
  },
  verify: {
    id: 'verify',
    title: '验证：把"看起来有问题"变成"可以复现"',
    needs: { exposure: 1 },
    deliverable: '一条可复现证据链：请求、响应、截图位置、危害边界',
    rules: [
      '只验证 recon 阶段列出的候选，不要临时扩大范围。',
      '每个候选最多验证一次；失败就标「已排除」，不要反复试。',
      '证据落在 cwd 下：原始响应头、响应体片段、命令与时间。',
      '结论必须写清边界：能证明什么、不能证明什么。',
    ],
  },
  report: {
    id: 'report',
    title: '写报告：按平台模板成文',
    needs: {},
    deliverable: 'findings/<slug>.md：标题、URL、复现步骤、证据、影响、修复建议',
    rules: [
      '报告里的每条命令都必须自己跑通一遍再写进去。',
      '危害写到能证明的程度，不夸大；不确定的写「未验证」。',
      '敏感数据只取最小样例并脱敏。',
    ],
  },
  submit: {
    id: 'submit',
    title: '提交：人工确认后由人点提交',
    needs: {},
    deliverable: '待提交清单 + 查重结论（插件不自动提交）',
    rules: ['不要自动提交。把清单交给指挥官，由人确认。'],
  },
}

/** Human-readable list of the stage sequence. */
export function stageList() {
  return STAGE_ORDER.map((id) => ({ id, title: STAGES[id].title, needs: STAGES[id].needs }))
}

/**
 * Check whether the engagement has enough facts to enter `stageId`.
 *
 * @param {string} stageId stage to enter
 * @param {any[]} facts engagement facts
 * @returns {{ok: boolean, missing: Array<{type: string, need: number, have: number}>}}
 */
export function gate(stageId, facts) {
  const stage = STAGES[stageId]
  if (!stage) return { ok: false, missing: [{ type: `unknown-stage:${stageId}`, need: 0, have: 0 }] }
  const counts = {}
  for (const fact of facts ?? []) counts[fact.type] = (counts[fact.type] ?? 0) + 1
  const missing = []
  for (const [type, need] of Object.entries(stage.needs ?? {})) {
    const have = counts[type] ?? 0
    if (have < need) missing.push({ type, need, have })
  }
  return { ok: missing.length === 0, missing }
}

/** Stage brief fragment: what this stage is, what to produce, what not to do. */
export function stageBrief(stageId) {
  const stage = STAGES[stageId]
  if (!stage) return ''
  const lines = [`## 本次阶段：${stage.title}`, '', `**产出要求**：${stage.deliverable}`, '', '**纪律**：']
  for (const rule of stage.rules) lines.push(`- ${rule}`)
  return lines.join('\n')
}

/** Turn a title into a filesystem-safe slug. */
export function slugify(text) {
  return String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/https?:\/\//g, '')
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'finding'
}

/**
 * Render a finding draft from engagement facts. Deliberately plain: the human still edits
 * wording, but the evidence table is generated so it cannot drift from the notes.
 *
 * @param {any[]} facts engagement facts
 * @param {{target: string, title?: string, platform?: string}} meta
 * @returns {{slug: string, markdown: string}}
 */
export function renderFinding(facts, meta) {
  const target = meta.target ?? 'unknown-target'
  const rows = (facts ?? []).filter((f) => ['http', 'version', 'exposure'].includes(f.type))
  const title = meta.title ?? `【待定级】${target} 暴露面与版本信息泄露`
  const slug = slugify(`${target}-${rows.find((f) => f.type === 'exposure')?.value ?? 'exposure'}`)

  const http = rows.filter((f) => f.type === 'http')
  const versions = rows.filter((f) => f.type === 'version')
  const exposures = rows.filter((f) => f.type === 'exposure')

  const lines = [
    `# ${title}`,
    '',
    `- 目标：${target}`,
    `- 平台：${meta.platform ?? '（填写）'}`,
    `- 生成时间：${new Date().toISOString()}`,
    '',
    '## 1. 已确认的事实（来自交战笔记，可逐条复核）',
    '',
    '| 类型 | 目标 | 结论 | 记录时间 |',
    '|---|---|---|---|',
    ...(rows.length > 0
      ? rows.map((f) => `| ${f.type} | ${f.url ?? f.asset ?? ''} | ${f.value ?? ''} | ${String(f.ts ?? '').slice(0, 10)} |`)
      : ['| — | — | 暂无 | — |']),
    '',
    '## 2. 复现步骤（每条命令都必须已经跑通）',
    '',
    '```bash',
    ...(http.length > 0
      ? http.slice(0, 10).map((f) => `curl -sk --noproxy '*' -o /dev/null -w '%{http_code}\\n' '${f.url}'   # 期望 ${f.value}`)
      : ['# 待补：verify 阶段没有留下 http 事实']),
    '```',
    '',
    '## 3. 影响与边界',
    '',
    `- 暴露面条目：${exposures.length}；组件版本条目：${versions.length}；状态码条目：${http.length}`,
    ...(versions.length > 0 ? [`- 涉及组件版本：${[...new Set(versions.map((f) => `${f.asset ?? 'component'} ${f.value}`))].join('；')}`] : []),
    '- 未能证明：是否可登录、是否存在可直接利用的漏洞（本阶段不做利用测试）。',
    '',
    '## 4. 修复建议',
    '',
    '1. 收敛暴露面：不需要对公网提供管理的组件下线或加访问控制。',
    '2. 清理版本信息泄露与敏感元数据文件（如 .DS_Store、README、ChangeLog）。',
    '3. 组件升级到仍在维护的版本，并在发布流程里加敏感文件扫描。',
    '',
    '## 5. 提交前自检',
    '',
    '- [ ] 标题不含「某单位」之类的模糊指代（写域名或机构名）',
    '- [ ] 等级按最坏**可证明**影响定，不虚高',
    '- [ ] 漏洞类型与实际一致（信息泄露 / 越权 / 未授权访问…）',
    '- [ ] 已用 `fleet_facts action=check` 查过重复',
    '- [ ] 正文含完整请求与响应，且命令可复现',
    '',
  ]
  return { slug, markdown: lines.join('\n') }
}

/** Wrap a stage brief into the worker plan handed to fleet_dispatch. */
export function pipelineAssignment(stageId, target, goal) {
  const stage = STAGES[stageId]
  if (!stage) return goal
  return [
    `目标：${target}`,
    '',
    stageBrief(stageId),
    '',
    '## 指挥官的意图',
    '',
    String(goal ?? '').trim(),
  ].join('\n')
}
