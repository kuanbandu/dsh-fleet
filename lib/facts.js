/**
 * Engagement facts — the plugin's half of "shared memory".
 *
 * 为什么需要：worker 是短命的，一个 run 结束就什么都不剩；而挖赏金真正值钱的是
 * "这个目标上已经确认了什么" —— 哪些 URL 探过、返回什么、版本多少、哪里是重复的面。
 * 没有这层，第二个 worker 会把同一批路径再打一遍，报告也会和生产历史撞"重复提交"。
 *
 * 存储：`<dataDir>/engagements/<target>/facts.jsonl`，一行一条 JSON，只追加。
 * 不进插件包，不跨机器同步 —— 它就是本机的交战笔记。
 *
 * 一条 fact 的形状：
 *   { key, type, url?, value, evidence?, runId?, ts }
 * `key` 由 type+归一化后的 url/value 组成，用来去重（同一个 URL 的 200 只记一次）。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Directory holding every engagement's notes. */
export function engagementsRoot(dataDir) {
  return join(dataDir ?? '.', 'engagements')
}

/** Filesystem-safe engagement name (`www.Example.com:443` → `www.example.com-443`). */
export function safeName(target) {
  const cleaned = String(target ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.@_-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
  return cleaned || 'default'
}

/** Absolute path of one engagement's facts file. */
export function factsPath(dataDir, target) {
  return join(engagementsRoot(dataDir), safeName(target), 'facts.jsonl')
}

/** Normalize a URL so `http://A/x/` and `http://a/x` collapse to one key. */
export function normalizeUrl(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return ''
  try {
    const url = new URL(text)
    const path = url.pathname.replace(/\/+$/, '')
    return `${url.protocol}//${url.host.toLowerCase()}${path}${url.search}`
  } catch {
    return text.toLowerCase().replace(/\/+$/, '')
  }
}

/** Stable identity of a fact, used to suppress duplicates. */
export function factKey(fact) {
  const type = String(fact?.type ?? 'note').toLowerCase()
  const target = normalizeUrl(fact?.url ?? '')
  const value = String(fact?.value ?? '').trim().toLowerCase()
  return `${type}|${target}|${value}`
}

/**
 * Read one engagement's facts. Never throws; malformed lines are skipped.
 *
 * @param {string} dataDir plugin data dir
 * @param {string} target engagement name (vendor, domain, program id…)
 * @param {{limit?: number}} [options] keep only the newest N
 * @returns {any[]} facts, oldest first
 */
export function readFacts(dataDir, target, options = {}) {
  const path = factsPath(dataDir, target)
  if (!existsSync(path)) return []
  const out = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object') out.push(parsed)
    } catch {
      // 手工编辑坏了不该让整个 engagement 读不出来
    }
  }
  const limit = options.limit ?? 0
  return limit > 0 ? out.slice(-limit) : out
}

/**
 * Append facts, dropping ones already known (same key) and duplicates inside the batch.
 *
 * @param {string} dataDir plugin data dir
 * @param {string} target engagement name
 * @param {any[]} facts candidate facts
 * @param {{runId?: string, source?: string}} [meta]
 * @returns {{path: string, added: number, skipped: number, facts: any[]}}
 */
export function appendFacts(dataDir, target, facts, meta = {}) {
  const path = factsPath(dataDir, target)
  const seen = new Set(readFacts(dataDir, target).map(factKey))
  const batch = []
  let skipped = 0
  for (const raw of facts ?? []) {
    if (!raw || typeof raw !== 'object') {
      skipped += 1
      continue
    }
    const fact = {
      ...raw,
      type: String(raw.type ?? 'note').toLowerCase(),
      key: factKey(raw),
      ts: raw.ts ?? new Date().toISOString(),
      ...(meta.runId ? { runId: meta.runId } : {}),
      ...(meta.source ? { source: meta.source } : {}),
    }
    if (seen.has(fact.key)) {
      skipped += 1
      continue
    }
    seen.add(fact.key)
    batch.push(fact)
  }
  if (batch.length > 0) {
    mkdirSync(join(path, '..'), { recursive: true })
    appendFileSync(path, batch.map((f) => JSON.stringify(f)).join('\n') + '\n', 'utf8')
  }
  return { path, added: batch.length, skipped, facts: batch }
}

/** Which candidates already exist in the engagement's notes. */
export function findDuplicates(existing, candidates) {
  const known = new Map()
  for (const fact of existing ?? []) known.set(factKey(fact), fact)
  const hits = []
  for (const candidate of candidates ?? []) {
    const key = factKey(candidate)
    if (known.has(key)) hits.push({ candidate, known: known.get(key) })
  }
  return hits
}

/**
 * Extract facts from a worker's output. Deliberately conservative: only patterns a
 * reviewer could re-check by hand (HTTP status beside a URL, a version string).
 * 宁可少记，也不要往交战笔记里灌幻觉。
 *
 * @param {string} text worker output / handoff
 * @param {{target?: string}} [options]
 * @returns {any[]}
 */
export function extractFacts(text, options = {}) {
  const body = String(text ?? '')
  if (body === '') return []
  const facts = []
  const push = (fact) => {
    const key = factKey(fact)
    if (!facts.some((f) => factKey(f) === key)) facts.push({ ...fact, key })
  }

  // 1) 「URL … 200/302/403/500」：同一行里出现 URL 和状态码
  // 不要在中文关键词前用 \b：CJK 不是 \w，`\b返回` 永远不匹配（踩过）。
  const httpRe = /(https?:\/\/[^\s"'<>()（）\]]+)[^\n]{0,60}?(?:返回|状态码|→|=>|HTTP\/1|status)\D{0,8}([1-5]\d\d)/gi
  for (const m of body.matchAll(httpRe)) {
    push({ type: 'http', url: m[1], value: m[2], evidence: m[0].trim().slice(0, 160) })
  }

  // 2) 版本号：phpMyAdmin / nginx / 组件 + Version
  // 组件名只取紧邻 Version 的纯单词；带点号的（www.infosec.c）一律丢掉，
  // 否则会把 URL 的残片当成组件名写进笔记。
  const versionRe = /(?:([A-Za-z][A-Za-z0-9_-]{1,24})\s+)?(?:Version|version|版本)\s*[:：]?\s*(\d+(?:\.\d+){1,3}[a-z0-9.\-]*)/g
  for (const m of body.matchAll(versionRe)) {
    const component = (m[1] ?? '').trim()
    const evidence = body.slice(Math.max(0, m.index - 30), m.index + 40).trim()
    push({ type: 'version', ...(component ? { asset: component.toLowerCase() } : {}), value: m[2], evidence })
  }

  // 3) 明确的暴露面结论（关键词 + 200/可直接访问），只在有 URL 的同一行里取
  const exposedRe = /(https?:\/\/[^\s"'<>()（）\]]+)[^\n]{0,40}(未授权|可直接访问|无需登录|暴露)/g
  for (const m of body.matchAll(exposedRe)) {
    push({ type: 'exposure', url: m[1], value: m[2], evidence: m[0].trim().slice(0, 160) })
  }

  return options.target ? facts.map((f) => ({ ...f, target: options.target })) : facts
}

/** Render facts as a brief section the worker can actually use. */
export function briefFacts(facts, options = {}) {
  const max = options.max ?? 25
  const rows = (facts ?? []).slice(-max)
  if (rows.length === 0) return ''
  const lines = ['## 已知事实（本 engagement 的历史记录，别重复探测）', '']
  for (const fact of rows) {
    const where = fact.url ?? fact.asset ?? ''
    const when = fact.ts ? `（${String(fact.ts).slice(0, 10)}）` : ''
    lines.push(`- [${fact.type}] ${where ? `${where} ` : ''}${fact.value ?? ''}${when}`)
  }
  lines.push('', '如果你要核实其中某条，只做一次只读确认；确认过的别再探。', '')
  return lines.join('\n')
}
