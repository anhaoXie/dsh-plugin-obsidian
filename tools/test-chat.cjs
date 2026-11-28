#!/usr/bin/env node
/**
 * test-chat.cjs — 离线测试 lib/chat.js（面板内 AI 对话的 host 半区）。
 *
 * 覆盖：
 * - normalizeChatHistory / buildRequestMessages / normalizeContext 的输入契约
 * - keywordCandidates / buildTreeContext / buildVaultContext（目录 + 当前笔记 + 检索 + n-gram 回退）
 * - createChatService.resolveRoute：config 优先、agentDefaultModel 兜底、不可用原因
 * - SSE 流：meta/delta/usage/done、finish error、llm 抛错、req close 中止
 * - createApi 接线：GET /chat/info、POST /chat（SSE）、无 chat 服务时 503、/health 带 chat
 *
 * 运行：node tools/test-chat.cjs
 */
'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const REPO = path.resolve(__dirname, '..')

let passed = 0
let failed = 0
const failures = []

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    failures.push(name)
    console.log(`FAIL ${name}`)
    const stack = error && error.stack ? String(error.stack) : String(error)
    console.log(stack.split('\n').slice(0, 6).map((line) => `     ${line}`).join('\n'))
  }
}

// ── 假 req / res / vault / llm ───────────────────────────────────────────

function makeRequest() {
  const req = new EventEmitter()
  req.method = 'POST'
  req.url = '/dsh-obsidian/api/chat'
  req.headers = {} // 同源 fence 由 api 层测；这里直接测 chat
  return req
}

function makeResponse() {
  const res = {
    statusCode: 0,
    headers: null,
    chunks: [],
    bodyText: '',
    ended: false,
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers || {}
      return this
    },
    write(chunk) {
      const text = String(chunk)
      this.chunks.push(text)
      this.bodyText += text
      return true
    },
    end(chunk) {
      if (chunk !== undefined) {
        this.chunks.push(String(chunk))
        this.bodyText += String(chunk)
      }
      this.ended = true
    },
    get writableEnded() {
      return this.ended
    },
  }
  return res
}

function parseSse(bodyText) {
  const events = []
  for (const block of String(bodyText).split('\n\n')) {
    const lines = block.split('\n').filter((line) => line.startsWith('data:'))
    if (lines.length === 0) continue
    events.push(JSON.parse(lines.map((line) => line.slice(5).trim()).join('\n')))
  }
  return events
}

const NOTE_CONTENT = '# 测试笔记\n\n这是当前笔记正文。\n包含关键词：知识库整理。\n'

function makeVault(overrides = {}) {
  const calls = { status: 0, read: [], search: [], list: [] }
  const vault = {
    status() {
      calls.status += 1
      return { ok: true, available: true, vaultPath: 'C:/fake/vault', noteCount: 42, folderCount: 5, totalBytes: 1024 }
    },
    list(options) {
      calls.list.push(options)
      return {
        dir: '',
        truncated: false,
        entries: [
          { path: '01-笔记', name: '01-笔记', type: 'folder' },
          { path: '01-笔记/原子化.md', name: '原子化', type: 'note' },
          { path: '项目', name: '项目', type: 'folder' },
          { path: '项目/挑战杯.md', name: '挑战杯', type: 'note' },
        ],
      }
    },
    read(options) {
      calls.read.push(options)
      if (options && options.path === 'missing.md') throw new Error('note not found')
      return { path: options && options.path, title: '测试笔记', content: NOTE_CONTENT, size: NOTE_CONTENT.length, truncated: false }
    },
    search(options) {
      calls.search.push(options)
      const query = String((options && options.query) || '')
      if (query.includes('挑战杯') && query.length <= 6) {
        return {
          total: 1,
          truncated: false,
          results: [{ path: '项目/挑战杯.md', title: '挑战杯', line: 1, snippet: '挑战杯冲刺材料', score: 100, matched: 'title' }],
        }
      }
      if (!query.includes('知识库')) return { total: 0, truncated: false, results: [] }
      return {
        total: 2,
        truncated: false,
        results: [
          { path: '04-项目/A.md', title: 'A 项目', line: 3, snippet: 'A 相关片段', score: 140, matched: 'title' },
          { path: '04-项目/B.md', title: 'B 项目', line: 7, snippet: 'B 相关片段', score: 100, matched: 'content' },
        ],
      }
    },
    ...overrides,
  }
  vault.calls = calls
  return vault
}

function makeDefaultModel(provider, model) {
  return {
    calls: 0,
    currentSelection() {
      this.calls += 1
      return { provider, model }
    },
  }
}

/** 生成一个假 llm 服务；chunks 依次产出，可记录收到的请求。 */
function makeLlm(chunks, options = {}) {
  const record = { requests: [], aborted: false }
  const llm = {
    record,
    async *stream(request) {
      record.requests.push(request)
      for (const chunk of chunks) {
        if (options.beforeChunk) await options.beforeChunk(request, record)
        if (request.signal && request.signal.aborted) {
          record.aborted = true
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'aborted', message: 'aborted' } } }
          return
        }
        yield chunk
        await new Promise((resolve) => setImmediate(resolve))
      }
      if (options.holdUntilAbort) {
        await new Promise((resolve) => {
          if (request.signal) request.signal.addEventListener('abort', resolve, { once: true })
          else resolve()
        })
        record.aborted = true
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'aborted', message: 'aborted' } } }
      }
    },
  }
  return llm
}

async function loadChat() {
  return import(pathToFileURL(path.join(REPO, 'lib', 'chat.js')).href)
}

// ── 主流程 ───────────────────────────────────────────────────────────────

async function main() {
  const chatLib = await loadChat()
  const {
    normalizeChatHistory,
    buildRequestMessages,
    normalizeContext,
    keywordCandidates,
    buildTreeContext,
    buildVaultContext,
    createChatService,
  } = chatLib

  // ── 1. 纯函数契约 ────────────────────────────────────────────────────

  await test('normalizeChatHistory：接受合法历史', () => {
    const result = normalizeChatHistory([
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '你好，有什么可以帮你？' },
      { role: 'user', content: '整理一下' },
    ])
    assert.equal(result.items.length, 3)
    assert.equal(result.items[2].text, '整理一下')
  })

  await test('normalizeChatHistory：拒绝非法输入', () => {
    assert.throws(() => normalizeChatHistory([]), /非空数组/)
    assert.throws(() => normalizeChatHistory('x'), /非空数组/)
    assert.throws(() => normalizeChatHistory([{ role: 'system', content: 'x' }]), /role/)
    assert.throws(() => normalizeChatHistory([{ role: 'user', content: '' }]), /不能为空/)
    assert.throws(() => normalizeChatHistory([{ role: 'user' }]), /content/)
    assert.throws(() => normalizeChatHistory([{ role: 'user', content: 'x'.repeat(9999) }]), /字符上限/)
    assert.throws(() => normalizeChatHistory([{ role: 'assistant', content: 'x' }]), /最后一条消息必须是 user/)
  })

  await test('buildRequestMessages：user 无 id/source，assistant 带 model 来源', () => {
    const messages = buildRequestMessages([
      { role: 'user', text: '问题' },
      { role: 'assistant', text: '回答' },
      { role: 'user', text: '继续' },
    ], { provider: 'p1', model: 'm1' })
    assert.equal(messages.length, 3)
    assert.equal(messages[0].role, 'user')
    assert.deepEqual(messages[0].content, [{ type: 'text', text: '问题' }])
    assert.equal(messages[0].id, undefined)
    assert.equal(messages[0].source, undefined)
    assert.equal(messages[1].role, 'assistant')
    assert.equal(typeof messages[1].id, 'string')
    assert.ok(messages[1].id.length > 10)
    assert.deepEqual(messages[1].source, { kind: 'model', provider: 'p1', model: 'm1' })
    assert.equal(messages[2].role, 'user')
  })

  await test('normalizeContext：默认检索开、无笔记', () => {
    assert.deepEqual(normalizeContext(undefined), { notePath: null, search: true, query: null })
    assert.deepEqual(normalizeContext({ notePath: ' A.md ', search: false, query: ' 关键词 ' }), { notePath: 'A.md', search: false, query: '关键词' })
    assert.deepEqual(normalizeContext({ notePath: '', search: 'no' }), { notePath: null, search: true, query: null })
  })

  await test('keywordCandidates：口语化问题会产出 n-gram 关键词', () => {
    const candidates = keywordCandidates('找出和挑战杯有关的笔记')
    assert.ok(candidates.includes('挑战杯') || candidates.some((item) => item.includes('挑战杯')), JSON.stringify(candidates))
    assert.ok(candidates.length > 1)
    assert.ok(candidates.every((item) => item.length >= 2 && item.length <= 32))
    assert.deepEqual(keywordCandidates(''), [])
  })

  await test('buildTreeContext：列出文件夹与笔记标题，带条数上限', () => {
    const vault = makeVault()
    const tree = buildTreeContext(vault, 10)
    assert.ok(tree && tree.text)
    assert.match(tree.text, /## 知识库目录/)
    assert.match(tree.text, /01-笔记\//)
    assert.match(tree.text, /挑战杯/)
    assert.equal(tree.notes, 2)
    assert.equal(tree.entries, 4)
    assert.deepEqual(buildTreeContext(null), '')
    assert.deepEqual(buildTreeContext({}), '')
  })

  await test('buildVaultContext：包含概览 / 知识库目录 / 当前笔记 / 检索结果', () => {
    const vault = makeVault()
    const context = buildVaultContext({
      vault,
      context: { notePath: '04-项目/A.md', search: true, query: '知识库' },
      query: '知识库',
      config: {},
    })
    assert.match(context.text, /## 知识库概览/)
    assert.match(context.text, /笔记数：42/)
    assert.match(context.text, /## 知识库目录/)
    assert.match(context.text, /原子化/)
    assert.match(context.text, /## 当前笔记：04-项目\/A\.md/)
    assert.match(context.text, /这是当前笔记正文/)
    assert.match(context.text, /## 知识库检索/)
    assert.match(context.text, /A 项目 · 04-项目\/A\.md（第 3 行）/)
    assert.equal(context.stats.noteCount, 1)
    assert.equal(context.stats.searchHits, 2)
    assert.equal(context.stats.treeEntries, 4)
    assert.ok(context.stats.chars > 50)
    assert.equal(vault.calls.read[0].path, '04-项目/A.md')
    assert.equal(vault.calls.search[0].query, '知识库')
  })

  await test('buildVaultContext：口语化问题用 n-gram 关键词回退检索', () => {
    const vault = makeVault()
    const context = buildVaultContext({
      vault,
      context: { search: true, query: '找出和挑战杯有关的笔记' },
      query: '找出和挑战杯有关的笔记',
      config: {},
    })
    assert.match(context.text, /## 知识库检索（关键词：.*挑战杯/)
    assert.match(context.text, /挑战杯 · 项目\/挑战杯\.md/)
    assert.ok(context.stats.searchHits >= 1)
    const searched = vault.calls.search.map((call) => call.query)
    assert.ok(searched.length >= 2, '应尝试多个候选关键词，实际：' + JSON.stringify(searched))
    assert.ok(searched.some((query) => query.includes('挑战杯')), '候选里应包含 挑战杯，实际：' + JSON.stringify(searched))
  })

  await test('buildVaultContext：笔记读取失败不抛出，检索可关闭', () => {
    const vault = makeVault()
    const context = buildVaultContext({
      vault,
      context: { notePath: 'missing.md', search: false, query: null },
      query: '',
      config: {},
    })
    assert.match(context.text, /读取失败/)
    assert.doesNotMatch(context.text, /## 知识库检索/)
    assert.equal(context.stats.searchHits, 0)
  })

  await test('buildVaultContext：超长内容截断', () => {
    const vault = makeVault({
      read() {
        return { path: 'x.md', content: 'x'.repeat(60000) }
      },
    })
    const context = buildVaultContext({
      vault,
      context: { notePath: 'x.md', search: false, query: null },
      query: '',
      config: { chatContextChars: 1000 },
    })
    assert.match(context.text, /已截断/)
    assert.ok(context.text.length <= 18200)
  })

  // ── 2. createChatService ──────────────────────────────────────────────

  await test('inspect：没有 llm 服务 → 不可用并说明原因', () => {
    const service = createChatService({ getVault: () => makeVault(), getConfig: () => ({}), getState: () => ({}) })
    const info = service.inspect()
    assert.equal(info.ready, false)
    assert.equal(info.llm, false)
    assert.match(info.reason, /llm 服务/)
    assert.equal(info.provider, null)
  })

  await test('inspect：有 llm + 默认模型 → ready，路由来自默认模型', () => {
    const service = createChatService({ getVault: () => makeVault(), getConfig: () => ({}), getState: () => ({}) })
    service.setLlm(makeLlm([]))
    service.setDefaultModel(makeDefaultModel('deepseek-account', 'deepseek-flash'))
    const info = service.inspect()
    assert.equal(info.ready, true)
    assert.equal(info.provider, 'deepseek-account')
    assert.equal(info.model, 'deepseek-flash')
    assert.equal(info.routeSource, 'default')
  })

  await test('inspect：config 覆盖默认模型', () => {
    const service = createChatService({
      getVault: () => makeVault(),
      getConfig: () => ({ chatProvider: 'custom-provider', chatModel: 'custom-model', chatReasoningEffort: 'high' }),
      getState: () => ({}),
    })
    service.setLlm(makeLlm([]))
    service.setDefaultModel(makeDefaultModel('deepseek-account', 'deepseek-flash'))
    const info = service.inspect()
    assert.equal(info.ready, true)
    assert.equal(info.provider, 'custom-provider')
    assert.equal(info.model, 'custom-model')
    assert.equal(info.reasoningEffort, 'high')
    assert.equal(info.routeSource, 'config')
  })

  await test('inspect：有 llm 但没有模型 → 不可用并提示配置', () => {
    const service = createChatService({ getVault: () => makeVault(), getConfig: () => ({}), getState: () => ({}) })
    service.setLlm(makeLlm([]))
    assert.match(service.inspect().reason, /没有可用模型/)
  })

  await test('setLlm/setDefaultModel：写入 state.chat 观测值', () => {
    const state = {}
    const service = createChatService({ getVault: () => makeVault(), getConfig: () => ({}), getState: () => state })
    service.setLlm(makeLlm([]))
    service.setDefaultModel(makeDefaultModel('p', 'm'))
    assert.equal(state.chat.ready, true)
    assert.equal(state.chat.provider, 'p')
    assert.equal(state.chat.model, 'm')
    service.setLlm(null)
    assert.equal(state.chat.ready, false)
  })

  await test('SSE：正常流输出 meta / delta / usage / done', async () => {
    const vault = makeVault()
    const state = {}
    const llm = makeLlm([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: '你好' },
      { type: 'text-delta', index: 0, text: '，整理完成。' },
      { type: 'reasoning-delta', index: 1, text: '思考中' },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 20 } },
      { type: 'block-end', index: 0, block: { type: 'text', text: '你好，整理完成。' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    const service = createChatService({ getVault: () => vault, getConfig: () => ({}), getState: () => state })
    service.setLlm(llm)
    service.setDefaultModel(makeDefaultModel('deepseek-account', 'deepseek-flash'))
    const req = makeRequest()
    const res = makeResponse()
    await service.handleStream(req, res, {
      messages: [{ role: 'user', content: '帮我整理' }],
      context: { notePath: '04-项目/A.md', search: true, query: '知识库' },
    })
    assert.equal(res.statusCode, 200)
    assert.match(String(res.headers['content-type']), /text\/event-stream/)
    assert.equal(res.ended, true)
    const events = parseSse(res.bodyText)
    assert.equal(events[0].type, 'meta')
    assert.equal(events[0].provider, 'deepseek-account')
    assert.equal(events[0].model, 'deepseek-flash')
    assert.equal(events[0].context.searchHits, 2)
    assert.equal(events[0].context.treeEntries, 4)
    const deltas = events.filter((event) => event.type === 'delta').map((event) => event.text)
    assert.deepEqual(deltas, ['你好', '，整理完成。'])
    assert.equal(events.filter((event) => event.type === 'reasoning').length, 1)
    assert.equal(events.filter((event) => event.type === 'usage').length, 1)
    const done = events.find((event) => event.type === 'done')
    assert.equal(done.reason, 'stop')
    const request = llm.record.requests[0]
    assert.match(request.system, /Obsidian 知识库助手/)
    assert.match(request.system, /这是当前笔记正文/)
    assert.match(request.system, /## 知识库目录/)
    assert.equal(request.messages.length, 1)
    assert.equal(request.messages[0].role, 'user')
    assert.equal(request.messages[0].source, undefined)
    assert.equal(request.provider, 'deepseek-account')
  })

  await test('SSE：assistant 历史消息带 id/source，system 包含检索', async () => {
    const vault = makeVault()
    const llm = makeLlm([{ type: 'text-delta', index: 0, text: '好' }, { type: 'finish', reason: { kind: 'stop' } }])
    const service = createChatService({ getVault: () => vault, getConfig: () => ({}), getState: () => ({}) })
    service.setLlm(llm)
    service.setDefaultModel(makeDefaultModel('p', 'm'))
    const res = makeResponse()
    await service.handleStream(makeRequest(), res, {
      messages: [
        { role: 'user', content: '第一问' },
        { role: 'assistant', content: '第一答' },
        { role: 'user', content: '第二问' },
      ],
      context: { search: true, query: '挑战杯' },
    })
    const request = llm.record.requests[0]
    assert.equal(request.messages.length, 3)
    assert.equal(request.messages[1].role, 'assistant')
    assert.equal(typeof request.messages[1].id, 'string')
    assert.deepEqual(request.messages[1].source, { kind: 'model', provider: 'p', model: 'm' })
    assert.match(request.system, /知识库检索/)
    assert.equal(vault.calls.search[0].query, '挑战杯')
  })

  await test('SSE：finish error → error 事件，没有 done', async () => {
    const llm = makeLlm([{ type: 'text-delta', index: 0, text: 'x' }, { type: 'finish', reason: { kind: 'error', failure: { code: 'ACCOUNT_QUOTA', message: '额度不足' } } }])
    const service = createChatService({ getVault: () => makeVault(), getConfig: () => ({}), getState: () => ({}) })
    service.setLlm(llm)
    service.setDefaultModel(makeDefaultModel('p', 'm'))
    const res = makeResponse()
    await service.handleStream(makeRequest(), res, { messages: [{ role: 'user', content: 'hi' }] })
    const events = parseSse(res.bodyText)
    const error = events.find((event) => event.type === 'error')
    assert.ok(error)
    assert.equal(error.code, 'ACCOUNT_QUOTA')
    assert.equal(error.message, '额度不足')
    assert.equal(events.some((event) => event.type === 'done'), false)
  })

  await test('SSE：llm.stream 抛错 → error 事件', async () => {
    const llm = {
      async *stream() {
        throw new Error('provider down')
      },
    }
    const service = createChatService({ getVault: () => makeVault(), getConfig: () => ({}), getState: () => ({}) })
    service.setLlm(llm)
    service.setDefaultModel(makeDefaultModel('p', 'm'))
    const res = makeResponse()
    await service.handleStream(makeRequest(), res, { messages: [{ role: 'user', content: 'hi' }] })
    const events = parseSse(res.bodyText)
    const error = events.find((event) => event.type === 'error')
    assert.ok(error)
    assert.match(error.message, /provider down/)
    assert.equal(res.ended, true)
  })

  await test('SSE：req close 会中止 llm 流并结束响应', async () => {
    const llm = makeLlm([{ type: 'text-delta', index: 0, text: '第一段' }], { holdUntilAbort: true })
    const service = createChatService({ getVault: () => makeVault(), getConfig: () => ({}), getState: () => ({}) })
    service.setLlm(llm)
    service.setDefaultModel(makeDefaultModel('p', 'm'))
    const req = makeRequest()
    const res = makeResponse()
    const pending = service.handleStream(req, res, { messages: [{ role: 'user', content: 'hi' }] })
    await new Promise((resolve) => setTimeout(resolve, 20))
    req.emit('close')
    await pending
    assert.equal(llm.record.aborted, true)
    assert.equal(res.ended, true)
  })

  await test('SSE：不可用服务 → JSON 503', async () => {
    const service = createChatService({ getVault: () => makeVault(), getConfig: () => ({}), getState: () => ({}) })
    const res = makeResponse()
    await service.handleStream(makeRequest(), res, { messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(res.statusCode, 503)
    const payload = JSON.parse(res.bodyText)
    assert.equal(payload.ok, false)
    assert.equal(payload.error.code, 'chat-unavailable')
  })

  await test('SSE：非法请求体 → JSON 400', async () => {
    const service = createChatService({ getVault: () => makeVault(), getConfig: () => ({}), getState: () => ({}) })
    service.setLlm(makeLlm([]))
    service.setDefaultModel(makeDefaultModel('p', 'm'))
    const res = makeResponse()
    await service.handleStream(makeRequest(), res, { messages: [] })
    assert.equal(res.statusCode, 400)
    assert.equal(JSON.parse(res.bodyText).error.code, 'bad-request')
  })

  // ── 3. API 接线 ──────────────────────────────────────────────────────

  await test('createApi：GET /chat/info 返回 chat.inspect()', async () => {
    const { createApi } = await import(pathToFileURL(path.join(REPO, 'lib', 'api.js')).href)
    const service = createChatService({ getVault: () => makeVault(), getConfig: () => ({}), getState: () => ({}) })
    service.setLlm(makeLlm([]))
    service.setDefaultModel(makeDefaultModel('p', 'm'))
    const api = createApi({}, { getVault: () => makeVault(), getChat: () => service, getState: () => ({ toolsRegistered: [] }) })
    const req = new EventEmitter()
    req.method = 'GET'
    req.url = '/dsh-obsidian/api/chat/info'
    req.headers = { host: '127.0.0.1:1' }
    const res = makeResponse()
    await api.handle(req, res)
    assert.equal(res.statusCode, 200)
    const payload = JSON.parse(res.bodyText)
    assert.equal(payload.ok, true)
    assert.equal(payload.chat.ready, true)
    assert.equal(payload.chat.provider, 'p')
    assert.equal(payload.chat.model, 'm')
    api.dispose()
  })

  await test('createApi：POST /chat 走 SSE，不写 JSON 头', async () => {
    const { createApi } = await import(pathToFileURL(path.join(REPO, 'lib', 'api.js')).href)
    const llm = makeLlm([{ type: 'text-delta', index: 0, text: 'OK' }, { type: 'finish', reason: { kind: 'stop' } }])
    const service = createChatService({ getVault: () => makeVault(), getConfig: () => ({}), getState: () => ({}) })
    service.setLlm(llm)
    service.setDefaultModel(makeDefaultModel('p', 'm'))
    const api = createApi({}, { getVault: () => makeVault(), getChat: () => service, getState: () => ({ toolsRegistered: [] }) })
    const req = new EventEmitter()
    req.method = 'POST'
    req.url = '/dsh-obsidian/api/chat'
    req.headers = { host: '127.0.0.1:1', origin: 'http://127.0.0.1:1', 'content-type': 'application/json' }
    const res = makeResponse()
    const pending = api.handle(req, res)
    process.nextTick(() => {
      req.emit('data', Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }), 'utf8'))
      req.readableEnded = true
      req.emit('end')
    })
    await pending
    assert.equal(res.statusCode, 200)
    assert.match(String(res.headers['content-type']), /text\/event-stream/)
    const events = parseSse(res.bodyText)
    assert.equal(events[0].type, 'meta')
    assert.deepEqual(events.filter((event) => event.type === 'delta').map((event) => event.text), ['OK'])
    assert.ok(events.find((event) => event.type === 'done'))
    api.dispose()
  })

  await test('createApi：没有 chat 服务时 POST /chat → 503', async () => {
    const { createApi } = await import(pathToFileURL(path.join(REPO, 'lib', 'api.js')).href)
    const api = createApi({}, { getVault: () => makeVault(), getChat: () => null, getState: () => ({ toolsRegistered: [] }) })
    const req = new EventEmitter()
    req.method = 'POST'
    req.url = '/dsh-obsidian/api/chat'
    req.headers = { host: '127.0.0.1:1', origin: 'http://127.0.0.1:1' }
    const res = makeResponse()
    const pending = api.handle(req, res)
    process.nextTick(() => {
      req.emit('data', Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }), 'utf8'))
      req.readableEnded = true
      req.emit('end')
    })
    await pending
    assert.equal(res.statusCode, 503)
    assert.equal(JSON.parse(res.bodyText).error.code, 'chat-unavailable')
    api.dispose()
  })

  await test('createApi：/health 带 chat 观测值', async () => {
    const { createApi } = await import(pathToFileURL(path.join(REPO, 'lib', 'api.js')).href)
    const state = { toolsRegistered: ['obsidian_vault_list'] }
    const service = createChatService({ getVault: () => makeVault(), getConfig: () => ({}), getState: () => state })
    service.setLlm(makeLlm([]))
    service.setDefaultModel(makeDefaultModel('p', 'm'))
    const api = createApi({}, { getVault: () => makeVault(), getState: () => state, getChat: () => service })
    const req = new EventEmitter()
    req.method = 'GET'
    req.url = '/dsh-obsidian/api/health'
    req.headers = { host: '127.0.0.1:1' }
    const res = makeResponse()
    await api.handle(req, res)
    const payload = JSON.parse(res.bodyText)
    assert.equal(payload.ok, true)
    assert.equal(payload.chat.ready, true)
    assert.equal(payload.chat.provider, 'p')
    api.dispose()
  })

  // ── 汇总 ─────────────────────────────────────────────────────────────

  console.log('\n──────────────────────────────────────────────')
  console.log(`chat suite: ${passed} passed, ${failed} failed`)
  if (failed > 0) {
    console.log('failed: ' + failures.join(', '))
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error('test-chat crashed:', error)
  process.exitCode = 1
})
