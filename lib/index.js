// dsh-my-market — a self-built DSH plugin marketplace.
// Host half: registers agent tools backed by public HTTP APIs.
// No npx/npm/uvx required: uses the global fetch built into Node 18+ (DSH ships Node 24),
// so this plugin works on any machine with DeepSeek Harness installed.

// Public endpoints are configurable via environment variables so self-hosted
// mirrors / proxies work without code edits. Defaults stay on public APIs.
// 只接受 https:// 且禁止 URL 凭据（user:pass）；端点来自可信宿主环境变量，
// 因此允许指向内网镜像/代理，而不必是公网域名。
function envUrl(name, fallback) {
  try {
    const v = process.env?.[name]
    if (!v) return fallback
    const s = v.trim()
    if (!s || /[\s\x00-\x1f\x7f]/.test(s)) {
      console.warn(`[dsh-my-market] invalid endpoint env ${name}: 含空白或控制字符，将回退默认公网端点`)
      return fallback
    }
    const u = new URL(s)
    if (u.protocol !== 'https:' || u.username || u.password) {
      console.warn(`[dsh-my-market] invalid endpoint env ${name}: 仅允许无凭据的 https://，将回退默认公网端点`)
      return fallback
    }
    u.hash = ''
    // 只清理 pathname 尾斜杠后再序列化，避免破坏 query 值末尾的 '/'
    u.pathname = u.pathname.replace(/\/+$/, '')
    return u.toString()
  } catch {
    console.warn(`[dsh-my-market] invalid endpoint env ${name}: 不是合法 URL，将回退默认公网端点`)
    return fallback
  }
}
const npmSearch = envUrl('DSH_MY_MARKET_SEARCH_API', 'https://registry.npmjs.org/-/v1/search')
const npmRegistry = envUrl('DSH_MY_MARKET_NPM_REGISTRY', 'https://registry.npmjs.org')
const ghSearch = envUrl('DSH_MY_MARKET_GITHUB_API', 'https://api.github.com/search/repositories')

// 统一用 new URL(base) + searchParams.set() 构造请求 URL，
// 避免 base 自带 query/hash 时被字符串拼接破坏。
function makeUrl(base, path = '', params = {}) {
  const u = new URL(base)
  if (path) u.pathname = `${u.pathname.replace(/\/+$/, '')}${path}`
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v))
  u.hash = ''
  return u.toString()
}

const MAX_RETRY_AFTER_MS = 10000
const MAX_JSON_BYTES = 5 * 1024 * 1024
const MAX_ERROR_BYTES = 1024

// DSH Host 的 ToolDefinition 契约支持 timeoutMs；4 个工具统一显式声明，
// 避免宿主默认超时在 httpJson 退避重试阶段提前打断执行。
// httpJson 内部预算：3 次 × 15s fetch = 45s，加最多 2 次退避
// （默认 500ms/1000ms；若上游给出 Retry-After，单次上限 MAX_RETRY_AFTER_MS=10s，
// 即最多再增加约 20s）。TOOL_TIMEOUT_MS=60000 是宿主侧总预算，与常规路径对齐；
// 当 Retry-After 使总耗时逼近预算时，宿主超时通过 exec.signal 取消
// fetch / abortableSleep 并正确收尾，因此单次退避上限不能设成 60s。
const TOOL_TIMEOUT_MS = 60000

function cancelError(signal) {
  const reason = signal?.reason
  // 透传 Host deadline 写入 signal.reason 的诊断信息（如 TOOL_TIMEOUT），
  // 同时保持 name='AbortError' 便于现有取消/超时判定。
  const opts = reason instanceof Error ? { cause: reason } : undefined
  const e = new Error(reason instanceof Error && reason.message ? reason.message : '请求已取消', opts)
  e.name = 'AbortError'
  return e
}

function abortableSleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(cancelError(signal))
  const wait = Math.max(0, Math.floor(ms))
  if (!wait) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(cancelError(signal))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, wait)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function retryAfterMs(res) {
  try {
    const h = res.headers?.get?.('retry-after')
    // null = 无/非法头，0 = 显式 Retry-After: 0（应零退避立即重试）
    if (!h || !h.trim()) return null
    const sec = Number(h)
    if (Number.isFinite(sec)) return Math.max(0, Math.min(MAX_RETRY_AFTER_MS, Math.floor(sec * 1000)))
    const at = Date.parse(h) // HTTP-date form
    if (Number.isFinite(at)) return Math.max(0, Math.min(MAX_RETRY_AFTER_MS, Math.floor(at - Date.now())))
  } catch {}
  return null
}

// 流式读取并限制字节数，防止上游超大响应体拖垮 Host 内存。
async function readTextLimited(res, maxBytes) {
  const body = res.body
  if (!body || typeof body.getReader !== 'function') {
    const t = await res.text()
    if (Buffer.byteLength(t, 'utf8') > maxBytes) throw new Error('上游响应体过大')
    return t
  }
  const reader = body.getReader()
  const parts = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value?.byteLength || 0
      if (size > maxBytes) {
        try { await reader.cancel() } catch {}
        throw new Error('上游响应体过大')
      }
      if (value) parts.push(Buffer.from(value))
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
  return Buffer.concat(parts).toString('utf8')
}

function toNonNegInt(v, fallback = 0) {
  const n = Math.floor(Number(v))
  return n === 0 ? 0 : Number.isFinite(n) && n >= 0 ? n : fallback
}

function clampInt(v, min, max, fallback) {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback
}

// Node 24 undici 在响应体读取阶段超时可能直接抛 TimeoutError，
// 也可能以内部 AbortError 形态出现（reason/cause 为 TimeoutError）。
function isTimeoutErr(ex) {
  return ex?.name === 'TimeoutError'
    || ex?.reason?.name === 'TimeoutError'
    || ex?.cause?.name === 'TimeoutError'
}

async function httpJson(url, signal) {
  // Built-in timeout + bounded exponential backoff for 429/5xx/timeouts.
  const attempts = 3
  let lastErr
  for (let i = 0; i < attempts; i++) {
    let useSignal = signal
    try {
      if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
        const t = AbortSignal.timeout(15000)
        useSignal = signal ? AbortSignal.any([signal, t]) : t
      }
    } catch {}
    let res
    try {
      res = await fetch(url, { signal: useSignal, headers: { accept: 'application/json', 'user-agent': 'dsh-my-market' } })
    } catch (ex) {
      // 判定顺序：先 signal.aborted，再 TimeoutError，最后 AbortError。
      if (signal?.aborted) throw cancelError(signal)
      const isTimeout = isTimeoutErr(ex) || /timeout/i.test(String(ex?.message || ''))
      if (!isTimeout && ex?.name === 'AbortError') throw cancelError(signal)
      lastErr = isTimeout ? new Error('请求超时（15s），上游无响应') : ex
      if (isTimeout && i < attempts - 1) {
        await abortableSleep(500 * 2 ** i, signal)
        continue
      }
      throw lastErr
    }
    if (!res.ok) {
      const retryable = res.status === 429 || res.status >= 500
      let detail = ''
      try {
        detail = (await readTextLimited(res, MAX_ERROR_BYTES)).replace(/\s+/g, ' ').slice(0, 160)
      } catch (ex) {
        if (signal?.aborted) throw cancelError(signal)
        if (isTimeoutErr(ex)) {
          if (i < attempts - 1) {
            await abortableSleep(500 * 2 ** i, signal)
            continue
          }
          throw new Error('请求超时（15s），上游无响应')
        }
        // 错误体读取失败（含过大）不影响 HTTP 状态码本身的上报
      }
      if (retryable && i < attempts - 1) {
        const ra = retryAfterMs(res)
        await abortableSleep(ra !== null ? ra : 500 * 2 ** i, signal)
        continue
      }
      const hint = res.status === 429 ? '（触发限流，请稍后重试）' : ''
      throw new Error(`HTTP ${res.status}${hint}${detail ? ' — ' + detail : ''}`)
    }
    let raw
    try {
      raw = await readTextLimited(res, MAX_JSON_BYTES)
    } catch (ex) {
      if (signal?.aborted) throw cancelError(signal)
      if (isTimeoutErr(ex)) {
        if (i < attempts - 1) {
          await abortableSleep(500 * 2 ** i, signal)
          continue
        }
        throw new Error('请求超时（15s），上游无响应')
      }
      // Internal AbortSignal.timeout 可能以 AbortError 形态出现且 reason 非 TimeoutError；
      // 外部取消已由上面的 signal?.aborted 优先拦截。
      if (ex?.name === 'AbortError') throw cancelError(signal)
      if (ex?.message === '上游响应体过大') throw ex
      throw new Error(`上游读取响应失败：${String(ex?.message || ex).slice(0, 160)}`)
    }
    let data
    try {
      data = JSON.parse(raw)
    } catch {
      throw new Error('上游返回非法 JSON')
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('上游返回数据格式异常')
    return data
  }
}

// npm license is either a string or an SPDX object {type,url}.
function licenseOf(v) {
  if (typeof v === 'string') return v
  if (v && typeof v === 'object' && typeof v.type === 'string') return v.type
  return ''
}

const text = (s) => [{ type: 'text', text: s }]

// 仅放行安全的 http(s) 链接，拒绝凭据、控制字符/CRLF 与超长值。
function safeUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return ''
  if (/[\s\x00-\x1f\x7f]/.test(value)) return ''
  try {
    const u = new URL(value)
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return ''
    return value
  } catch {
    return ''
  }
}

// npm 仓库字段常为 git+https://... 或 git://...；归一化后再过 safeUrl。
// 仍拒绝 git+ssh: 等非 http(s) 协议及含凭据的 URL。
function normalizeRepoUrl(value) {
  if (typeof value !== 'string') return ''
  let s = value.trim()
  if (s.startsWith('git+')) s = s.slice(4)
  // npm 常见的简写：github:owner/repo、gitlab:owner/repo → 公开 https URL
  const shorthand = /^(github|gitlab):([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:\.git)?)$/.exec(s)
  if (shorthand) {
    const host = shorthand[1] === 'gitlab' ? 'gitlab.com' : 'github.com'
    return safeUrl(`https://${host}/${shorthand[2]}`)
  }
  // SCP 风格：git@github.com:owner/repo.git → https://github.com/owner/repo.git
  const scp = /^git@([A-Za-z0-9.-]+):([A-Za-z0-9._/-]+(?:\.git)?)$/.exec(s)
  if (scp) return safeUrl(`https://${scp[1]}/${scp[2].replace(/^\/+/, '')}`)
  if (s.startsWith('git://')) s = `https://${s.slice(6)}`
  return safeUrl(s)
}

// 从归一化后的仓库 URL 提取可信来源主机（github/gitlab/gitee 等）。
function repoHostOf(url) {
  if (!url) return ''
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

const TRUSTED_REPO_HOSTS = ['github.com', 'gitlab.com', 'gitee.com', 'bitbucket.org', 'codeberg.org']

// npm 包名校验：≤214 字符、小写、禁尾点/尾横线、保留名禁用。
const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
function validNpmName(name) {
  if (!name || name.length > 214 || !NPM_NAME_RE.test(name)) return false
  if (/[.-]$/.test(name)) return false
  if (name.startsWith('@')) {
    const scope = name.slice(1, name.indexOf('/'))
    if (!scope || /[.-]$/.test(scope)) return false
  }
  const lower = name.toLowerCase()
  return lower !== 'node_modules' && lower !== 'favicon.ico'
}

// standard semver (semver.org): 正确区分 prerelease 与 build 元数据
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/
// 仅比较主/次/补丁号（构建元数据不影响顺序）；调用方需先确保是合法 semver。
function compareSemver(a, b) {
  const pa = a.split('+')[0].split('-')[0].split('.').map(Number)
  const pb = b.split('+')[0].split('-')[0].split('.').map(Number)
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i]
  return 0
}

// ---------- 安全审计 / 生命周期 / 跨生态信号 --------------------------------
const LIFECYCLE_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare']
const HIDDEN_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069]/
// 语句按 [;&|\n] 边界切分（不含单管道），逐条语句检查管道链：
// 要求首段含 curl/wget、末段为解释器，保留 curl | tar -xz | sh 多段管道能力，
// 避免 echo curl && echo ok | sh 这种跨命令分隔符误报。
const SHELL_DOWNLOAD_RE = /\b(?:curl|wget)\b/i
const SHELL_INTERPRETER_RE = /^\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|node|python\d?)\b/i
// Split on command separators, but strip fd redirections (2>&1, &>, >&2) first
// so their '&' is never mistaken for a background/command separator.
function splitStatements(cmd) {
  return String(cmd).replace(/\d?>&\d|&>/g, ' ').split(/\|\||[;&\n]+/)
}
function hasShellPipe(cmd) {
  for (const stmt of splitStatements(cmd)) {
    const segs = stmt.split('|')
    if (segs.length < 2) continue
    if (!SHELL_DOWNLOAD_RE.test(segs[0])) continue
    if (SHELL_INTERPRETER_RE.test(segs.at(-1))) return true
  }
  return false
}
// 下载落盘（curl -o/--output、wget -O）后再交给 shell/解释器执行的最小规则。
const DOWNLOAD_OUTPUT_RE = /(?:^|\s)(?:-o|--output|-O)(?:=|\s+)(["']?)([^\s"';&|<>]+)\1/i
function hasDownloadThenExec(cmd) {
  const stmts = splitStatements(cmd).map(s => s.trim()).filter(Boolean)
  const files = new Set()
  for (const stmt of stmts) {
    if (!/^\s*(?:sudo\s+)?(?:curl|wget)\b/i.test(stmt)) continue
    const m = DOWNLOAD_OUTPUT_RE.exec(stmt)
    if (m) files.add(m[2].replace(/^.*[/\\]/, ''))
  }
  if (!files.size) return false
  for (const stmt of stmts) {
    const exec = SHELL_INTERPRETER_RE.exec(stmt)
    if (!exec) continue
    const tokens = stmt.slice(exec[0].length).split(/[\s"'`]+/).filter(Boolean)
      .map(t => t.replace(/^.*[/\\]/, ''))
    if (tokens.some(t => files.has(t))) return true
  }
  return false
}
// bash -c "$(curl ...)" / sh -c 'wget ...' 等命令替换直接执行远程载荷。
const SHELL_CURL_EXEC_RE = /\b(?:sh|bash|zsh|dash|ksh)\s+-c\s+["'`]?\s*(?:\$\(\s*)?(?:sudo\s+)?(?:curl|wget)\b/i
const EVAL_RE = /\beval\b/i
const BASE64_DECODE_RE = /\bbase64\s+(?:-d(?:i)?|--decode|-D)\b|\bcertutil\s+-decode(?:64)?\b/i
const NODE_E_RE = /\bnode(?:js)?\s+(?:-e|-pe|--eval)\b/i
const SYS_PATH_RE = /(?:^|[\s"'>=,(])\/(?:etc|usr|bin|sbin|var|lib|boot|dev|proc|sys|root)\/|[A-Za-z]:\\(?:Windows|Program Files)\\/i
const SED_INPLACE_RE = /\bsed\b[^\n]*\s-i(?:[.\w-]*)\b/i
const WRITE_VERB_RE = /\b(?:tee|cp|mv|rm|chmod|chown|dd|install|writeFileSync|appendFileSync)\b|>>?/
const REDIRECT_TARGET_RE = />>?\s*["']?([^\s"'|&;<>]+)/g

// 仅当系统路径出现在重定向目标或写命令的目标参数位时才判定为系统目录写入，
// 避免 cat /etc/hosts、cp /etc/hosts ./ 等只读/拷出操作误报 high。
function hasSystemPathWrite(cmd) {
  if (!SYS_PATH_RE.test(cmd) || !(WRITE_VERB_RE.test(cmd) || SED_INPLACE_RE.test(cmd))) return false
  for (const m of cmd.matchAll(REDIRECT_TARGET_RE)) {
    const target = m[1]
    if (!target.startsWith('&') && SYS_PATH_RE.test(target)) return true
  }
  for (const seg of cmd.split(/[;&|\n]+/)) {
    const verb = /\b(tee|cp|mv|rm|chmod|chown|dd|install|writeFileSync|appendFileSync)\b/i.exec(seg)
    const sedInPlace = !verb && SED_INPLACE_RE.test(seg)
    if (!verb && !sedInPlace) continue
    const after = verb ? seg.slice(verb.index + verb[0].length) : seg.slice(seg.search(/\bsed\b/i) + 3)
    const args = after.replace(/^[(\s]+/, '').trim().split(/[\s,()]+/).filter(Boolean)
    const v = verb ? verb[1].toLowerCase() : ''
    let candidates = args
    if (v === 'cp' || v === 'mv' || sedInPlace) candidates = args.slice(-1)
    else if (v === 'dd') candidates = args.filter(a => /^of=/i.test(a)).map(a => a.slice(3))
    if (candidates.some(a => SYS_PATH_RE.test(a))) return true
  }
  return false
}

// 判断 engines.node 是否过窄：锁定精确版本，或区间跨度不足一个 minor。
function isNarrowNodeRange(range) {
  if (typeof range !== 'string' || !range.trim()) return false
  // 按 || 拆段，任一段锁定精确版本 / ~ 单 minor / 窄连字符或比较区间即视为过窄。
  return range.split('||').map(s => s.trim()).filter(Boolean).some(seg => {
    if (/^(?:=\s*)?v?\d+(?:\.\d+){0,2}$/.test(seg)) return true
    if (/^~v?\d+(?:\.\d+){0,2}$/.test(seg)) return true
    const vs = [...seg.matchAll(/v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/g)]
      .map(m => Number(m[1]) * 10000 + Number(m[2] || 0) * 100 + Number(m[3] || 0))
    return vs.length >= 2 && Math.max(...vs) - Math.min(...vs) < 100
  })
}

// 纯函数：基于 npm registry 的 /latest 或 /<version> 元数据做安装前静态审计。
// 不执行任何命令、不阻断安装步骤，只把风险如实呈现给用户。
function auditPackage(data) {
  const findings = []
  const add = (rule, severity, detail) => findings.push({ rule, severity, detail })
  const scripts = data?.scripts && typeof data.scripts === 'object' && !Array.isArray(data.scripts) ? data.scripts : {}
  for (const name of LIFECYCLE_SCRIPTS) {
    const cmd = typeof scripts[name] === 'string' ? scripts[name] : ''
    if (!cmd) continue
    const pipeHit = hasShellPipe(cmd) || SHELL_CURL_EXEC_RE.test(cmd)
    if (pipeHit) {
      add('shell-pipe', 'high', `安装脚本 ${name} 含 curl/wget 下载后直接管道/交给 shell 或解释器执行，安装时可能执行远程任意代码`)
    } else if (hasDownloadThenExec(cmd)) {
      add('shell-download-exec', 'high', `安装脚本 ${name} 含 curl/wget 下载落盘（-o/--output）后再交给 shell 或解释器执行，安装时可能执行远程任意代码`)
    }
    if (EVAL_RE.test(cmd)) {
      add('eval', 'high', `安装脚本 ${name} 含 eval，可动态执行隐藏逻辑`)
    }
    if (BASE64_DECODE_RE.test(cmd)) {
      add('base64-decode', 'high', `安装脚本 ${name} 含 base64 解码，常用于混淆真实载荷`)
    }
    if (NODE_E_RE.test(cmd)) {
      add('node-e', 'medium', `安装脚本 ${name} 含 node -e/-pe 内联执行，可能混淆安装行为`)
    }
    if (hasSystemPathWrite(cmd)) {
      add('system-path-write', 'high', '脚本引用系统目录且含写/重定向操作，需人工确认是否越权')
    }
  }

  // 零宽字符 / 双向控制字符可伪装包名、简介或入口文件
  const textFields = [
    ['name', typeof data?.name === 'string' ? data.name : ''],
    ['description', typeof data?.description === 'string' ? data.description : ''],
    ['main', typeof data?.main === 'string' ? data.main : ''],
    ...(Array.isArray(data?.keywords) ? data.keywords.map((k, i) => [`keywords[${i}]`, String(k)]) : []),
  ]
  for (const [field, value] of textFields) {
    const m = value.match(HIDDEN_UNICODE_RE)
    if (m) {
      const code = m[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')
      add('hidden-unicode', 'high', `字段 ${field} 含隐藏 Unicode 控制字符（如 U+${code}），可能用于伪装名称或描述`)
    }
  }

  if (data?.deprecated) {
    add('deprecated', 'medium', `包已被标记为 deprecated：${String(data.deprecated).slice(0, 160)}`)
  }
  const runtimeDeps = new Set()
  const devDeps = new Set()
  for (const [group, bucket] of [
    [data?.dependencies, runtimeDeps],
    [data?.optionalDependencies, runtimeDeps],
    [data?.devDependencies, devDeps],
  ]) {
    if (group && typeof group === 'object' && !Array.isArray(group)) {
      for (const k of Object.keys(group)) bucket.add(k)
    }
  }
  const depNames = new Set([...runtimeDeps, ...devDeps])
  if (depNames.size > 80) {
    add('too-many-deps', 'medium', `依赖声明多达 ${depNames.size} 项（运行/可选依赖 ${runtimeDeps.size} 项、devDependencies ${devDeps.size} 项，去重合计 >80），对插件而言异常，需评估供应链风险`)
  }
  const nodeRange = typeof data?.engines?.node === 'string' ? data.engines.node.trim() : ''
  if (nodeRange && isNarrowNodeRange(nodeRange)) {
    add('narrow-node', 'low', `engines.node 范围过窄（${nodeRange.slice(0, 80)}），可能无法在目标环境安装`)
  }

  const weight = { high: 3, medium: 2, low: 1 }
  const score = findings.reduce((n, f) => n + (weight[f.severity] || 1), 0)
  const level = findings.some(f => f.severity === 'high') ? 'high' : findings.length ? 'caution' : 'safe'
  return { level, findings, score }
}

// >365 天 'stale'，>180 天 'aging'，其余 'active'；无法解析时间则 'unknown'。
function stalenessOf(pushedAt, updated) {
  for (const v of [pushedAt, updated]) {
    let t
    if (typeof v === 'number' && Number.isFinite(v)) t = v
    else if (typeof v === 'string' && v.trim()) t = Date.parse(v)
    if (!Number.isFinite(t)) continue
    const days = (Date.now() - t) / 86400000
    if (days < -1) continue // 未来时间戳不可信，回退检查 updated
    if (days > 365) return 'stale'
    if (days > 180) return 'aging'
    return 'active'
  }
  return 'unknown'
}

function dateOf(v) {
  if (typeof v !== 'string' || !v.trim()) return 0
  const t = Date.parse(v)
  return Number.isFinite(t) ? t : 0
}

function pickString(...values) {
  for (const v of values) if (typeof v === 'string' && v.trim()) return v
  return ''
}

function pickNonNegInt(...values) {
  for (const v of values) {
    if (v === undefined || v === null) continue
    const s = String(v).trim()
    if (!s) continue
    const n = Math.floor(Number(s))
    if (Number.isFinite(n) && n >= 0) return n === 0 ? 0 : n
  }
  return ''
}
// DSH ToolDefinition output.schema requires a single type (no type arrays), so
// optional counts are emitted as decimal strings or '' when upstream lacks them.
// >=1e21 的数值转字符串会变成科学计数法，此时回退上游原始十进制字符串；
// 若原始值非纯十进制整数则限制在安全整数上限。
function pickCountStr(...values) {
  const n = pickNonNegInt(...values)
  if (n === '') return ''
  const s = String(n)
  if (!s.includes('e') && !s.includes('E')) return s
  for (const v of values) {
    if (v === undefined || v === null) continue
    const raw = String(v).trim()
    if (/^\d+$/.test(raw)) return raw
  }
  return String(Number.MAX_SAFE_INTEGER)
}

// 跨 Agent 生态清单信号；泛化的 plugin.json 需同时出现 Agent 生态词，避免误收普通插件。
const CROSS_MANIFEST_RE = /\.claude-plugin|\.codex-plugin|\bclaude-plugin\b(?!\.json)|\bcodex-plugin\b(?!\.json)|\bplugin\.json\b|\bmcp\.json\b|\bskill\.md\b/gi
const AGENT_SIGNAL_RE = /\b(?:claude|codex|agent|dsh|deepseek|mcp|skill|copilot|cursor)\b/i
// 泛化 plugin.json 必须带路径/文件名上下文，且排除校验/解析/文档类元工具包。
const PLUGIN_JSON_CONTEXT_RE = /[/\\]plugin\.json\b|\bplugin\.json\b(?=\s*(?:["'`)\],;]|$|\s+(?:file|manifest|配置文件|清单)))/i
const META_TOOL_RE = /\b(?:validator|schema|parser|lint(?:er)?|docs?|documentation|formatter|checker|spec|generator)\b/i
function crossManifestSignals(p) {
  const blob = `${typeof p?.name === 'string' ? p.name : ''} ${typeof p?.description === 'string' ? p.description : ''} ${Array.isArray(p?.keywords) ? p.keywords.map(k => String(k)).join(' ') : ''}`
  const hits = new Set()
  for (const m of blob.matchAll(CROSS_MANIFEST_RE)) {
    const hit = m[0].toLowerCase().replace(/^\./, '')
    if (hit === 'plugin.json') {
      const ctx = blob.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40)
      if (!PLUGIN_JSON_CONTEXT_RE.test(ctx) || META_TOOL_RE.test(blob)) continue
    }
    hits.add(hit)
  }
  if (hits.size === 1 && hits.has('plugin.json') && !AGENT_SIGNAL_RE.test(blob)) return []
  return [...hits]
}

// 内置用途分类：按包名/简介/关键词匹配，供 category 筛选使用。
const CATEGORY_ALIASES = {
  插件: 'plugin', 扩展: 'plugin',
  技能: 'skill',
  浏览器: 'browser',
  上下文: 'context', 记忆: 'memory',
  开发: 'dev', 测试: 'dev',
  搜索: 'search', 检索: 'search',
  安全: 'security', 审计: 'security',
  工具: 'utility',
}
const CATEGORY_RE = {
  plugin: /\b(?:plugins?|bundles?)\b|插件|扩展/i,
  skill: /\bskills?\b|技能/i,
  mcp: /\bmcps?\b|\bmodel[- ]context[- ]protocol\b/i,
  browser: /\b(?:browsers?|playwright|puppeteer|chrome|chromium)\b|浏览器/i,
  context: /\bcontexts?\b|上下文/i,
  memory: /\bmemor(?:y|ies)\b|记忆/i,
  dev: /\b(?:dev|devs|development|test|tests|testing|lint|linter|build|ci|debug)\b|开发|测试/i,
  search: /\b(?:search|searches|searching|registry|registries)\b|检索|搜索/i,
  security: /\b(?:audit|audits|security|sandbox|sandboxes)\b|安全|审计/i,
  utility: /\b(?:utility|utilities|utils|tool|tools|helper|helpers)\b|工具/i,
}
const SORT_CRITERIA = ['weekly', 'updated', 'active', 'name']
const LIFECYCLE_RANK = { active: 0, aging: 1, stale: 2, unknown: 3 }

function searchBlob(obj) {
  const p = obj?.package || {}
  return `${typeof p.name === 'string' ? p.name : ''} ${typeof p.description === 'string' ? p.description : ''} ${Array.isArray(p.keywords) ? p.keywords.map(k => String(k)).join(' ') : ''}`
}

// verifiedOnly 的明确口径：有可信仓库托管主机且未被标记 deprecated；
// 这是本工具基于公开元数据的来源核验，不代表 npm 官方认证。
function hasTrustedSource(obj) {
  const p = obj?.package || {}
  if (p.deprecated) return false
  const repo = normalizeRepoUrl(p.links?.repository) || normalizeRepoUrl(typeof p.repository === 'string' ? p.repository : p.repository?.url)
  return TRUSTED_REPO_HOSTS.includes(repoHostOf(repo))
}

function sortSearchObjects(list, sort) {
  const arr = [...list]
  const byDownloads = (a, b) => toNonNegInt(b?.downloads?.weekly) - toNonNegInt(a?.downloads?.weekly)
  if (sort === 'name') {
    arr.sort((a, b) => String(a?.package?.name || '').localeCompare(String(b?.package?.name || '')))
  } else if (sort === 'updated') {
    arr.sort((a, b) => dateOf(b?.package?.date) - dateOf(a?.package?.date) || byDownloads(a, b))
  } else if (sort === 'active') {
    const life = (o) => stalenessOf(o?.pushedAt || o?.package?.pushedAt, o?.package?.date)
    arr.sort((a, b) => LIFECYCLE_RANK[life(a)] - LIFECYCLE_RANK[life(b)] ||
      dateOf(b?.pushedAt || b?.package?.pushedAt || b?.package?.date) - dateOf(a?.pushedAt || a?.package?.pushedAt || a?.package?.date) ||
      byDownloads(a, b))
  } else {
    arr.sort(byDownloads)
  }
  return arr
}
// ---------- shared filtering (方向 1: 数据源精修) ------------------------
// npm 的 total 是全文匹配数，噪音极大；API 的 keywords= 参数实测不精准。
// 所以在客户端按包名前缀 + 关键词白名单过滤，只留真正的 DSH 生态包。
function isDshRelated(obj) {
  const p = (obj && obj.package) || {}
  const name = String(p.name || '').toLowerCase()
  const kws = Array.isArray(p.keywords) ? p.keywords.map(k => String(k).toLowerCase()) : []
  const desc = String(p.description || '').toLowerCase()
  const short = name.split('/').pop() || name
  if (short.startsWith('dsh-') || short === 'dsh') return true
  if (kws.some(k => ['dsh', 'dsh-plugin', 'deepseek-harness', 'deepseek', 'cordis'].includes(k))) return true
  if (/deepseek[ -]harness|\bdsh\b/.test(desc)) return true
  // 跨 Agent 生态清单信号（.claude-plugin/.codex-plugin/plugin.json/mcp.json/skill.md 等）
  // 是「确为 Agent 插件」的强判据；泛化词另受 AGENT_SIGNAL_RE 约束，避免误收无关包。
  if (crossManifestSignals(p).length) return true
  return false
}

function compactNpm(obj) {
  const p = (obj && obj.package) || {}
  const links = p.links || {}
  const name = typeof p.name === 'string' ? p.name : ''
  const repository = normalizeRepoUrl(links.repository) || normalizeRepoUrl(typeof p.repository === 'string' ? p.repository : p.repository?.url)
  const homepage = safeUrl(pickString(p.homepage, links.homepage))
  const updated = typeof p.date === 'string' ? p.date : ''
  // 只取上游真实存在的字段；缺失时输出空字符串，绝不伪造 stars/forks/pushedAt。
  const pushedAt = pickString(obj?.pushedAt, p.pushedAt)
  const stars = pickCountStr(obj?.stars, p.stars, p.starsCount)
  const forks = pickCountStr(obj?.forks, p.forks, p.forksCount)
  return {
    name,
    version: typeof p.version === 'string' ? p.version : '',
    description: typeof p.description === 'string' ? p.description.slice(0, 300) : '',
    weeklyDownloads: toNonNegInt(obj?.downloads?.weekly),
    updated,
    keywords: Array.isArray(p.keywords) ? p.keywords.filter(k => typeof k === 'string').slice(0, 8) : [],
    npmUrl: safeUrl(links.npm) || (name ? `https://www.npmjs.com/package/${encodeURIComponent(name)}` : ''),
    repository,
    homepage,
    repoHost: repoHostOf(repository),
    stars,
    forks,
    pushedAt,
    lifecycle: stalenessOf(pushedAt, updated),
    deprecated: typeof p.deprecated === 'string' ? p.deprecated : '',
    crossManifest: crossManifestSignals(p),
  }
}

// ---------- tool 1: search ----------------------------------------------
const searchTool = {
  name: 'my_market_search',
  timeoutMs: TOOL_TIMEOUT_MS,
  description: '搜索 DSH 插件市场（数据来自 npm registry 公共 API，真实在线数据）。默认只保留 DSH 生态及跨 Agent 生态清单（.claude-plugin/.codex-plugin/plugin.json/mcp.json/skill.md 等）相关插件，默认按周下载量排序，可选 sort/verifiedOnly/category 组合筛选。用于“找插件 / 插件市场 / 有没有做某事的插件”这类需求。需要完整信息用 my_market_detail，安装用 my_market_install。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['query'],
    properties: {
      query: {
        type: 'string',
        description: '搜索关键词，例如 dsh-plugin、browser、context、mcp。中英文均可。',
      },
      size: {
        type: 'integer',
        default: 10,
        description: '返回条数，1~25，默认 10。',
      },
      dshOnly: {
        type: 'boolean',
        default: true,
        description: '默认 true，只返回 DSH 生态相关插件（过滤 npm 噪音）；设为 false 则返回全部 npm 结果。',
      },
      sort: {
        type: 'string',
        enum: SORT_CRITERIA,
        default: 'weekly',
        description: '排序口径（过滤后生效）：weekly=周下载量降序（默认）、updated=最近更新时间降序、active=按维护活跃度（active>aging>stale>unknown，同级按最近时间）、name=包名升序。',
      },
      verifiedOnly: {
        type: 'boolean',
        default: false,
        description: '默认 false；设为 true 仅返回有可信仓库托管来源（github/gitlab/gitee/bitbucket/codeberg）且未标记 deprecated 的包。这是本工具的公开元数据来源核验，非 npm 官方认证。',
      },
      category: {
        type: 'string',
        description: '可选，按内置用途分类过滤 name/description/keywords，可与 dshOnly/verifiedOnly 组合。可选值：' + Object.keys(CATEGORY_RE).join('/') + '（及中文别名：插件/技能/浏览器/上下文/记忆/开发/测试/搜索/检索/安全/审计/工具）。',
      },
    },
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        query: { type: 'string' },
        total: { type: 'integer' },
        rawTotal: { type: 'integer' },
        scanned: { type: 'integer' },
        dshOnly: { type: 'boolean' },
        sort: { type: 'string' },
        filters: { type: 'object' },
        plugins: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' }, version: { type: 'string' },
              description: { type: 'string' }, weeklyDownloads: { type: 'integer' },
              updated: { type: 'string' }, keywords: { type: 'array', items: { type: 'string' } },
              npmUrl: { type: 'string' }, repository: { type: 'string' },
              homepage: { type: 'string' }, repoHost: { type: 'string' },
              stars: { type: 'string' }, forks: { type: 'string' },
              pushedAt: { type: 'string' }, lifecycle: { type: 'string' },
              deprecated: { type: 'string' }, crossManifest: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        error: { type: 'string' },
      },
    },
    render: (_args, value) => {
      const v = value || {}
      if (!v.ok) return text(`❌ 插件搜索失败：${v.error || '未知错误'}`)
      const lines = (v.plugins || []).map((p, i) => {
        const dl = typeof p.weeklyDownloads === 'number' ? p.weeklyDownloads.toLocaleString() : '?'
        const desc = p.description ? p.description.replace(/\s+/g, ' ').slice(0, 160) : '（无简介）'
        const tags = []
        if (p.crossManifest?.length) tags.push('兼容多 Agent 生态')
        if (p.lifecycle === 'stale') tags.push('维护停滞')
        else if (p.lifecycle === 'aging') tags.push('长期未更新')
        if (p.deprecated) tags.push('已标记 deprecated')
        const signalBits = []
        if (p.stars !== '' && p.stars !== undefined && p.stars !== null) signalBits.push(`⭐${p.stars}`)
        if (p.forks !== '' && p.forks !== undefined && p.forks !== null) signalBits.push(`⑂${p.forks}`)
        if (p.repoHost) signalBits.push(`来源 ${p.repoHost}`)
        const tagLine = tags.length ? `\n   标记：${tags.join(' / ')}` : ''
        const signalLine = signalBits.length ? `\n   可信度信号：${signalBits.join('，')}` : ''
        return `${i + 1}. ${p.name}@${p.version} — 周下载 ${dl}${tagLine}${signalLine}\n   ${desc}${p.npmUrl ? `\n   ${p.npmUrl}` : ''}`
      })
      const total = toNonNegInt(v.total)
      const scanned = toNonNegInt(v.scanned)
      const npmTotal = toNonNegInt(v.rawTotal)
      const shown = (v.plugins || []).length
      const title = v.dshOnly === false
        ? `🔍 “${v.query}” 命中 ${total} 个包`
        : `🔍 “${v.query}” 命中 ${total} 个 DSH 插件`
      const head = `${title}，从扫描的 ${scanned} 条中筛出 ${total} 条（npm 总计 ${npmTotal} 条），展示前 ${shown} 个：\n\n`
      const sortLabel = {
        weekly: '周下载量降序', updated: '最近更新时间降序',
        active: '维护活跃度优先', name: '包名升序',
      }[v.sort || 'weekly'] || v.sort
      const f = v.filters || {}
      const activeFilters = []
      if (f.dshOnly === true) activeFilters.push('DSH 生态')
      if (f.verifiedOnly) activeFilters.push('可信仓库来源')
      if (f.category) activeFilters.push(`分类=${f.category}`)
      return text(head + (lines.join('\n\n') || '（没有结果）') +
        `\n\n排序口径：${sortLabel}；已启用筛选：${activeFilters.length ? activeFilters.join('、') : '无'}。` +
        '\n用 my_market_detail 看详情，my_market_install 获取安装步骤。')
    },
  },
  async execute(args, exec) {
    const query = typeof args?.query === 'string' ? args.query.trim() : ''
    if (!query) throw new Error('query 不能为空')
    const size = clampInt(args.size, 1, 25, 10)
    const dshOnly = args.dshOnly !== false
    const sort = SORT_CRITERIA.includes(args.sort) ? args.sort : 'weekly'
    const verifiedOnly = args.verifiedOnly === true
    const rawCategory = typeof args.category === 'string' ? args.category.trim() : ''
    const category = rawCategory ? (CATEGORY_ALIASES[rawCategory.toLowerCase()] || rawCategory.toLowerCase()) : ''
    if (category && !CATEGORY_RE[category]) {
      throw new Error(`不支持的 category：${rawCategory}；可选：${[...Object.keys(CATEGORY_RE), ...Object.keys(CATEGORY_ALIASES)].join(', ')}`)
    }
    // 多取一些再过滤，避免过滤后不足 size 条（npm search size 上限 250）
    const needsClientFilter = dshOnly || verifiedOnly || Boolean(category)
    const fetchSize = needsClientFilter ? Math.min(250, Math.max(80, size * 10)) : size
    const url = makeUrl(npmSearch, '', { text: query, size: fetchSize })
    const data = await httpJson(url, exec?.signal)
    const objects = (Array.isArray(data.objects) ? data.objects : []).filter(o => o && typeof o === 'object')
    const afterDsh = dshOnly ? objects.filter(isDshRelated) : objects
    const afterCategory = category ? afterDsh.filter(o => CATEGORY_RE[category].test(searchBlob(o))) : afterDsh
    const afterVerified = verifiedOnly ? afterCategory.filter(hasTrustedSource) : afterCategory
    const filtered = sortSearchObjects(afterVerified, sort)
    return {
      ok: true,
      query,
      total: filtered.length,
      rawTotal: toNonNegInt(data.total, objects.length),
      scanned: objects.length,
      dshOnly,
      sort,
      filters: {
        query, dshOnly, sort, verifiedOnly, category: category || '',
        scanned: objects.length,
        afterDshOnly: afterDsh.length,
        afterCategory: afterCategory.length,
        afterVerifiedOnly: afterVerified.length,
      },
      plugins: filtered.slice(0, size).map(compactNpm),
    }
  },
}

// ---------- tool 2: detail ----------------------------------------------
const detailTool = {
  name: 'my_market_detail',
  timeoutMs: TOOL_TIMEOUT_MS,
  description: '查看 npm registry 上某个包的最新版本详情（真实在线数据）：版本、简介、许可证、主页、仓库及其托管主机、关键词、Node 要求、DSH 版本要求、维护活跃度；stars/forks/pushedAt/dist-tags/versions 仅在上游返回时如实展示，否则标明未获取。发布时间未获取（/latest 不含该字段，跳过完整 packument 下载以提速）。通常先用 my_market_search 找到包名，再用本工具查看详情；传入的必须是确切的 npm 包名。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['name'],
    properties: {
      name: { type: 'string', description: '确切的 npm 包名，例如 dsh-context 或 @scope/name。' },
    },
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' }, name: { type: 'string' }, version: { type: 'string' },
        description: { type: 'string' }, license: { type: 'string' }, homepage: { type: 'string' },
        repository: { type: 'string' }, keywords: { type: 'array', items: { type: 'string' } },
        node: { type: 'string' }, dsh: { type: 'string' }, published: { type: 'string' },
        npmUrl: { type: 'string' }, error: { type: 'string' },
        repoHost: { type: 'string' },
        stars: { type: 'string' }, forks: { type: 'string' },
        pushedAt: { type: 'string' }, lifecycle: { type: 'string' },
        distTags: { type: 'object' }, stableVersion: { type: 'string' },
        prereleaseVersions: { type: 'array', items: { type: 'string' } },
      },
    },
    render: (_args, value) => {
      const v = value || {}
      if (!v.ok) return text(`❌ 查询详情失败：${v.error || '未知错误'}`)
      const lifecycleText = {
        active: '活跃', aging: '长期未更新', stale: '维护停滞', unknown: '未获取（无法判定维护状态）',
      }[v.lifecycle || 'unknown']
      const distLines = []
      if (v.stableVersion) distLines.push(`稳定版：${v.stableVersion}`)
      if (v.prereleaseVersions?.length) distLines.push(`预发布版：${v.prereleaseVersions.join(', ')}`)
      if (!distLines.length) distLines.push('稳定版/预发布版区分：未获取（/latest 不含 dist-tags/versions）')
      return text([
        `📦 ${v.name}@${v.version}`,
        v.description ? `\n${v.description}` : '',
        `\n许可证：${v.license || '未声明'}`,
        v.node ? `Node 要求：${v.node}` : '',
        v.dsh ? `DSH 版本要求：${v.dsh}` : '',
        v.published ? `发布时间：${v.published}` : '发布时间：未获取（/latest 不含该字段，已跳过完整元数据下载）',
        `维护状态：${lifecycleText}`,
        v.stars !== '' && v.stars !== undefined && v.stars !== null ? `stars：${v.stars}` : 'stars：未获取',
        v.forks !== '' && v.forks !== undefined && v.forks !== null ? `forks：${v.forks}` : 'forks：未获取',
        v.pushedAt ? `最近推送：${v.pushedAt}` : '最近推送：未获取',
        v.keywords?.length ? `关键词：${v.keywords.join(', ')}` : '',
        v.homepage ? `主页：${v.homepage}` : '',
        v.repository ? `仓库：${v.repository}` : '',
        v.repoHost ? `仓库托管方：${v.repoHost}` : '',
        ...distLines,
        v.npmUrl ? `npm：${v.npmUrl}` : '',
      ].filter(Boolean).join('\n'))
    },
  },
  async execute(args, exec) {
    const name = typeof args?.name === 'string' ? args.name.trim() : ''
    if (!name) throw new Error('name 不能为空')
    // /latest 不含 time 字段；不拉取完整 packument（最坏数十秒、数 MB），
    // published 留空并在渲染文案中说明，避免阻塞成功路径与吞掉取消异常。
    const data = await httpJson(makeUrl(npmRegistry, `/${encodeURIComponent(name)}/latest`), exec?.signal)
    const repo = typeof data.repository === 'string'
      ? data.repository : (typeof data.repository?.url === 'string' ? data.repository.url : '')
    const repository = normalizeRepoUrl(repo)
    const homepage = safeUrl(data.homepage)
    const pushedAt = pickString(data.pushedAt, data.time?.modified)
    const stars = pickCountStr(data.stars, data.starsCount)
    const forks = pickCountStr(data.forks, data.forksCount)
    const distTags = data['dist-tags'] && typeof data['dist-tags'] === 'object' && !Array.isArray(data['dist-tags'])
      ? data['dist-tags'] : {}
    const versions = Array.isArray(data.versions)
      ? data.versions.filter(v => typeof v === 'string')
      : (data.versions && typeof data.versions === 'object' && !Array.isArray(data.versions) ? Object.keys(data.versions) : [])
    const isPrerelease = (v) => SEMVER_RE.test(v) && v.split('+')[0].includes('-')
    const stableCandidates = versions.filter(v => SEMVER_RE.test(v) && !isPrerelease(v))
    if (typeof distTags.latest === 'string' && SEMVER_RE.test(distTags.latest) && !isPrerelease(distTags.latest)) {
      stableCandidates.push(distTags.latest)
    }
    const stableVersion = stableCandidates.sort(compareSemver).at(-1) || ''
    const prereleaseVersions = versions.filter(isPrerelease).slice(0, 5)
    return {
      ok: true,
      name: typeof data.name === 'string' ? data.name : name,
      version: typeof data.version === 'string' ? data.version : '',
      description: typeof data.description === 'string' ? data.description : '',
      license: licenseOf(data.license),
      homepage,
      repository,
      repoHost: repoHostOf(repository),
      keywords: Array.isArray(data.keywords) ? data.keywords.filter(k => typeof k === 'string').slice(0, 12) : [],
      node: data.engines?.node ? String(data.engines.node) : '',
      dsh: data.engines?.dsh ? String(data.engines.dsh) : '',
      published: '',
      stars,
      forks,
      pushedAt,
      lifecycle: stalenessOf(pushedAt, pickString(data.date)),
      distTags,
      stableVersion,
      prereleaseVersions,
      npmUrl: `https://www.npmjs.com/package/${encodeURIComponent(name)}`,
    }
  },
}

// ---------- tool 3: install guidance (方向 2: 安全装卸闭环) --------------
// Host 插件不能静默安装；此工具只核验包并提供标准安装步骤，
// 由 Agent 走官方 plugin_manager install_bundle 并保留用户确认。
const installTool = {
  name: 'my_market_install',
  timeoutMs: TOOL_TIMEOUT_MS,
  description: '获取某个 DSH 插件的安全安装步骤（不静默安装）。先用 npm registry 核验包存在与版本/许可证并读取 engines.dsh 要求（不自动判断与当前 DSH 的兼容性），并给出安装前安全审计结果，然后返回标准安装指令，供 Agent 展示给用户确认后用官方 plugin_manager 安装；可选 version 精确锁定版本并给出回退到上一版本与 dsh-undo-savepoint 指引。用于“怎么装 X 插件 / 帮我装 X”这类需求。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['name'],
    properties: {
      name: { type: 'string', description: '确切的 npm 包名。' },
      version: { type: 'string', description: '可选，精确 npm semver 版本号（如 1.2.3）；传入时锁定安装 name@version 并给出回退上一版本与快照回滚指引。' },
    },
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' }, name: { type: 'string' }, version: { type: 'string' },
        license: { type: 'string' }, dsh: { type: 'string' }, npmUrl: { type: 'string' },
        spec: { type: 'string' }, steps: { type: 'array', items: { type: 'string' } },
        warning: { type: 'string' }, error: { type: 'string' },
        audit: { type: 'object' }, pinned: { type: 'boolean' }, rollback: { type: 'string' },
      },
    },
    render: (_args, value) => {
      const v = value || {}
      if (!v.ok) return text(`❌ 无法获取安装步骤：${v.error || '未知错误'}`)
      const audit = v.audit
      const auditLines = audit && audit.level !== 'safe'
        ? [
            audit.level === 'high'
              ? `🚨 安装前安全审计：高风险（风险分 ${audit.score}，共 ${audit.findings.length} 项）— 请务必逐条确认后再决定是否安装`
              : `⚠️ 安装前安全审计：需谨慎（风险分 ${audit.score}，共 ${audit.findings.length} 项）— 请确认后再决定是否安装`,
            ...(audit.findings || []).map(f => `   - [${f.severity}] ${f.rule}：${f.detail}`),
          ]
        : []
      return text([
        `📦 安装 ${v.name}@${v.version}`,
        v.license ? `许可证：${v.license}` : '',
        v.dsh ? `DSH 版本要求：${v.dsh}` : '',
        v.pinned ? '版本锁定：已指定精确版本（未自动升级到 latest）' : '',
        ...auditLines,
        '',
        ...(v.steps || []).map((s, i) => `${i + 1}. ${s}`),
        '',
        v.warning ? `⚠️ ${v.warning}` : '',
        v.rollback ? `回退指引：${v.rollback}` : '',
        v.npmUrl ? `来源：${v.npmUrl}` : '',
      ].filter(x => x !== '').join('\n'))
    },
  },
  async execute(args, exec) {
    const name = typeof args?.name === 'string' ? args.name.trim() : ''
    if (!name) throw new Error('name 不能为空')
    const requestedVersion = typeof args?.version === 'string' ? args.version.trim() : ''
    if (requestedVersion && !SEMVER_RE.test(requestedVersion)) {
      throw new Error(`version 必须为合法 semver（如 1.2.3）：${requestedVersion}`)
    }
    // Basic npm name / semver validation: a malformed name should not be reported
    // as "verified". Scoped names look like @scope/pkg.
    if (!validNpmName(name)) throw new Error(`包名格式不合法：${name}`)
    const path = requestedVersion
      ? `/${encodeURIComponent(name)}/${encodeURIComponent(requestedVersion)}`
      : `/${encodeURIComponent(name)}/latest`
    const data = await httpJson(makeUrl(npmRegistry, path), exec?.signal)
    const version = typeof data.version === 'string' ? data.version : ''
    if (!version || !SEMVER_RE.test(version)) throw new Error(`${name} 未找到有效版本（registry 返回 ${version || '空'}）`)
    if (requestedVersion && version !== requestedVersion) {
      throw new Error(`registry 返回版本 ${version} 与请求的 ${requestedVersion} 不一致`)
    }
    const spec = `${name}@${version}`
    const license = licenseOf(data.license)
    const dsh = data.engines?.dsh ? String(data.engines.dsh) : ''
    const audit = auditPackage(data)
    // build 元数据中的 '-' 不算 prerelease，先取 '+' 之前的部分。
    const prerelease = version.split('+')[0].includes('-')
    const warnings = []
    if (prerelease) warnings.push(`${version} 是预发布版本，稳定性不保证`)
    if (data.deprecated) warnings.push(`包被标记为 deprecated：${typeof data.deprecated === 'string' ? data.deprecated.slice(0, 120) : '是'}`)
    if (!license) warnings.push('未声明许可证，商用前请自行确认')
    if (!dsh) warnings.push('未声明 engines.dsh，无法自动判断与当前 DSH 的兼容性，需用户确认')
    if (audit.level !== 'safe') warnings.push(`安装前安全审计为 ${audit.level}（风险分 ${audit.score}），详见 audit.findings`)
    const rollback = requestedVersion
      ? `回退上一版本：由用户自行确认上一版本号后替换 <上一版本>，再调用 plugin_manager(action="install_bundle", target="${name}@<上一版本>")；版本历史可从 npm 包页面或 registry 完整元数据 GET /<name> 查看；也可用 dsh-undo-savepoint 执行 undo_list → undo_restore(mode="undo") 回退安装前的 profile 快照`
      : `安装前可用 dsh-undo-savepoint 的 undo_snapshot 保存快照；安装后如需回退执行 undo_list → undo_restore(mode="undo")（或 undo_restore(mode="id", snapshot_id=...)）`
    return {
      ok: true,
      name,
      version,
      license,
      dsh,
      npmUrl: `https://www.npmjs.com/package/${encodeURIComponent(name)}`,
      spec,
      pinned: Boolean(requestedVersion),
      audit,
      rollback,
      steps: [
        `核验：仅确认 ${spec} 存在于 npm registry（未验证与当前 DSH 的兼容性）`,
        `审计：安装前安全审计结果 ${audit.level}（风险分 ${audit.score}，${audit.findings.length} 项），由用户自行决定是否继续`,
        `确认：请用户确认要安装 ${name}`,
        `安装：Agent 调用 plugin_manager(action="install_bundle", target="${spec}")`,
        `验证：在插件管理器确认 ${name} 已启用；如需回退用 dsh-undo-savepoint 的 undo_list → undo_restore(mode="undo")`,
        requestedVersion
          ? `回退版本：由用户自行确认上一版本号后替换 <上一版本>，再执行 plugin_manager(action="install_bundle", target="${name}@<上一版本>")（版本历史可从 npm 包页面或 registry 完整元数据 GET /<name> 查看；也可用 dsh-undo-savepoint 的 undo_list → undo_restore(mode="undo") 回退快照）`
          : `版本回退：由用户自行确认目标版本后执行 plugin_manager(action="install_bundle", target="${name}@<目标版本>")（版本历史可从 npm 包页面或 registry 完整元数据 GET /<name> 查看）`,
      ],
      warning: [
        '本工具只提供步骤，不会静默安装；安装会修改 profile，建议用 dsh-undo-savepoint 回退。',
        ...warnings,
      ].join(' '),
    }
  },
}

// ---------- tool 4: GitHub 聚合 (方向 5: 多源聚合) -----------------------
const githubTool = {
  name: 'my_market_github',
  timeoutMs: TOOL_TIMEOUT_MS,
  description: '在 GitHub 上搜索 DSH 插件/技能/MCP 相关仓库（真实在线数据，按 star 排序），覆盖未发布到 npm 的项目。数据来自 GitHub 公共搜索 API，未认证时每小时限 60 次请求。用于“GitHub 上有哪些 DSH 插件”这类需求。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['query'],
    properties: {
      query: { type: 'string', description: '搜索关键词，例如 dsh plugin、context、mcp。' },
      limit: { type: 'integer', default: 10, description: '返回条数，1~20，默认 10。' },
    },
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' }, query: { type: 'string' }, total: { type: 'integer' },
        repos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              fullName: { type: 'string' }, description: { type: 'string' },
              stars: { type: 'integer' }, url: { type: 'string' }, updated: { type: 'string' },
            },
          },
        },
        error: { type: 'string' },
      },
    },
    render: (_args, value) => {
      const v = value || {}
      if (!v.ok) return text(`❌ GitHub 搜索失败：${v.error || '未知错误'}`)
      const lines = (v.repos || []).map((r, i) =>
        `${i + 1}. ${r.fullName} ⭐${r.stars}\n   ${(r.description || '').replace(/\s+/g, ' ').slice(0, 160)}\n   ${r.url}`)
      return text(`🐙 GitHub “${v.query}” 过滤后 ${(v.repos || []).length} 条 / 上游共 ${toNonNegInt(v.total)} 条：\n\n` +
        (lines.join('\n\n') || '（没有结果）'))
    },
  },
  async execute(args, exec) {
    const query = typeof args?.query === 'string' ? args.query.trim() : ''
    if (!query) throw new Error('query 不能为空')
    const limit = clampInt(args.limit, 1, 20, 10)
    // 收窄到 DSH 生态，但不过度强制前缀；query 已含 DSH 词时不重复加前缀。
    const hasDshTerm = /\b(dsh|deepseek-harness)\b/i.test(query)
    const q = hasDshTerm ? query : `(deepseek-harness OR dsh-plugin OR "dsh-") ${query}`
    const url = makeUrl(ghSearch, '', { q, sort: 'stars', order: 'desc', per_page: limit })
    const data = await httpJson(url, exec?.signal)
    const items = (Array.isArray(data.items) ? data.items : []).filter(r => r && typeof r === 'object')
    // 二次过滤：放宽到 topics / html_url，用词边界 \bdsh\b 避免误伤普通单词。
    const keep = items.filter(r => {
      const topics = Array.isArray(r.topics) ? r.topics.join(' ') : ''
      const blob = `${r.full_name || ''} ${r.description || ''} ${topics} ${r.html_url || ''}`.toLowerCase()
      return /\bdsh\b|deepseek[ -]harness/i.test(blob)
    })
    return {
      ok: true,
      query,
      total: toNonNegInt(data.total_count, keep.length),
      repos: keep.map(r => ({
        fullName: r.full_name || '',
        description: typeof r.description === 'string' ? r.description.slice(0, 300) : '',
        stars: toNonNegInt(r.stargazers_count),
        url: safeUrl(r.html_url),
        updated: typeof r.updated_at === 'string' ? r.updated_at : '',
      })),
    }
  },
}

// Declare the Host service this plugin depends on; without it ctx.tools is not accessible.
export const inject = ['tools']

/** DSH plugin entry. Registers the marketplace tools for the lifetime of this plugin. */
export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(searchTool))
  ctx.effect(() => ctx.tools.register(detailTool))
  ctx.effect(() => ctx.tools.register(installTool))
  ctx.effect(() => ctx.tools.register(githubTool))
}
