// Client half of dsh-my-market: a three-tab plugin market (Home / Discover / Installed).
// Home & Discover fetch the public npm registry directly from the browser (CORS-enabled),
// needing no Host bridge. Installed uses ctx.remote.pluginManager (a generated Remote),
// wrapped in ctx.remoteAccess.whenAccess so it works on trusted peers only.
// React comes from the browser module table; no bundled copy, CDN or UMD lookup.

window.__ModuleLoader__.load({
  id: 'dsh-my-market',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState } = React
    // Wrap useEffect so a throwing effect can't bubble to the Host error boundary
    // (which would blank the whole main slot as data-slot-error). Log for diagnosis.
    const useEffect = (fn, deps) => React.useEffect(() => {
      try {
        const c = fn()
        return typeof c === 'function' ? () => {
          try { c() } catch (e) { console.error('dsh-my-market cleanup error:', (e && e.stack) || String(e)) }
        } : undefined
      }
      catch (e) { console.error('dsh-my-market effect error:', (e && e.stack) || String(e)) }
    }, deps)
    // DSH's精简 React runtime only exposes createElement/useState/useEffect — no
    // useRef. Implement an equivalent ref via useState's one-time initializer:
    // the box object is stable across renders, mutating .current never re-renders.
    const useRef = (typeof React.useRef === 'function')
      ? React.useRef
      : (initial) => { const [box] = useState(() => ({ current: initial })); return box }

    // Shared host face. Populated in apply(ctx); components read it from the
    // factory closure (slot register options are NOT passed as component props).
    let faceRef = null

    const SEARCH = 'https://registry.npmjs.org/-/v1/search'
    const DETAIL = 'https://registry.npmjs.org'
    const DOWNLOADS = 'https://api.npmjs.org/downloads/point/last-week'
    const DSH_SEARCH = 'keywords:dsh-plugin'
    const NPM_TIMEOUT_MS = 10000       // never let a hung npm request block Discover forever
    const NPM_PAGE_GAP_MS = 650        // >= 0.6s between pages, aligned with deploy-server
    const DISCOVER_CACHE_TTL = 30 * 60 * 1000
    // Dedup key shared with deploy-server/refresh.py: case/space-insensitive name.
    function keyOf(name) { return String(name || '').trim().toLowerCase() }
    function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)) }

    // Optional catalog server (enhancement only, never a hard dependency).
    // Default empty = pure public-API mode so anyone can install this plugin.
    // Configure via the gear button in the UI (stored in localStorage) or set
    // the same key yourself: dsh-my-market:server = 'http://YOUR_IP:8080'.
    // If unreachable, every view silently falls back to npm/GitHub direct.
    const SERVER_KEY = 'dsh-my-market:server'
    function getCatalogBase() {
      try { return (localStorage.getItem(SERVER_KEY) || '').trim() } catch { return '' }
    }
    // Built-in curated fallback (same names as registry/verified.json). Basis is
    // maintainer/community curation, NOT an official DSH certification.
    const BUILTIN_VERIFIED = [
      'dsh-better-sidebar', 'dsh-context', 'dsh-live-compact', 'dsh-mem0',
      'dsh-my-market', 'dsh-playwright-browser', 'dsh-plugin-langfuse',
      'dsh-session-recall', 'dsh-undo-savepoint', 'dsh-union-search', 'meow-memory',
    ]
    // Evaluate the source label at runtime instead of freezing factory-load locale.
    function builtinVerifiedSource() {
      return isEn() ? 'Community / maintainer curated list' : '社区/维护者精选清单'
    }
    function freshVerifiedIndex() {
      return new Map(BUILTIN_VERIFIED.map(n => [n, builtinVerifiedSource()]))
    }
    let catalogVerifiedNames = new Map()  // provenance derived from the active catalog only
    let indexVerifiedNames = new Map()    // provenance derived from active third-party indexes only
    let verifiedIndex = freshVerifiedIndex()
    // Always derive a NEW index from built-in + currently effective sources.
    // In-place mutation made catalog/index switches and resets ineffective.
    function rebuildVerifiedIndex() {
      const out = freshVerifiedIndex()
      for (const m of [catalogVerifiedNames, indexVerifiedNames]) {
        for (const [n, src] of m) if (src) out.set(n, src)
      }
      verifiedIndex = out
    }
    function resetVerifiedIndex() {
      catalogVerifiedNames = new Map()
      indexVerifiedNames = new Map()
      rebuildVerifiedIndex()
    }
    // Merge catalog/index provenance into card objects without overriding an
    // explicit provenance already present on the item.
    function decorateVerified(list) {
      return (list || []).map(p => {
        if (!p || !p.name) return p
        const info = verifiedInfoOf(p)
        if (info.verified) return p
        const known = verifiedIndex.get(p.name)
        return known ? { ...p, verified: true, verifiedBy: known } : p
      })
    }
    function verifiedTipText(info, t) {
      const src = info && info.source ? info.source : ''
      if (!src) return t.auditOnlyTip || t.unverifiedTip || ''
      // Callback replacement so `$&`/`$'` in source names are never interpreted.
      return typeof t.verifiedTip === 'function'
        ? t.verifiedTip(src)
        : String(t.verifiedTip || '').replace('{source}', () => src)
    }
    function normalizeCatalog(j) {
      if (!j || typeof j !== 'object') return null
      const v = validateCatalog(j)
      if (!v.featured.length && !v.categories.length) return null
      if (v.problems.length) { try { console.warn('[dsh-my-market] catalog schema:', v.problems.join(', ')) } catch {} }
      const names = verifiedNamesOf(j)
      catalogVerifiedNames = names
      rebuildVerifiedIndex()
      // Backfill critical category fields from the built-in taxonomy by key.
      const byKey = Object.create(null)
      for (const c of CATEGORIES) if (c && c.key) byKey[c.key] = c
      const cleanItems = arr => decorateVerified(Array.isArray(arr) ? arr.filter(
        p => p && typeof p === 'object' && typeof p.name === 'string' && p.name.trim()) : [])
      const categories = v.categories.map(c => {
        const local = byKey[c.key] || {}
        return {
          ...c,
          zh: typeof c.zh === 'string' && c.zh ? c.zh : (local.zh || c.key),
          en: typeof c.en === 'string' && c.en ? c.en : (local.en || c.key),
          q: typeof c.q === 'string' && c.q ? c.q : (local.q || ''),
          items: cleanItems(c.items),
        }
      })
      // Clean cat.groups[].items with the same rules as categories[].items so
      // Discover counts and seeds never see malformed entries.
      const groups = Array.isArray(j.groups) ? j.groups
        .filter(g => g && typeof g === 'object' && typeof g.key === 'string' && g.key)
        .map(g => ({ ...g, items: cleanItems(g.items) })) : []
      // Merge catalog.registry / catalog.verified object entries as supplements.
      const featured = v.featured.slice()
      const seen = new Set(featured.map(p => p && keyOf(p.name)))
      for (const field of ['registry', 'verified']) {
        const arr = Array.isArray(j[field]) ? j[field] : []
        for (const x of arr) {
          if (!x || typeof x !== 'object') continue
          const n = typeof x.name === 'string' ? x.name.trim() : (typeof x.packageName === 'string' ? x.packageName.trim() : '')
          const k = keyOf(n)
          if (!n || !k || seen.has(k)) continue
          seen.add(k)
          const src = names.get(n) || ''
          featured.push({
            name: n, version: x.version || '', description: x.description || '',
            verified: Boolean(src),
            verifiedBy: src,
            audit: x.audit || '',
          })
        }
      }
      return { ...j, featured: decorateVerified(featured), categories, groups, verifiedNames: names,
        stale: Boolean(j && j.stale) }
    }
    let catalogCache = null   // { featured, categories, updatedAt, stale? } | null
    let catalogGen = 0        // generation guard: ignore out-of-order loads
    let catalogInFlight = null // dedupe concurrent loads only (never blocks TTL refresh)
    // Null-prototype so keys like 'constructor'/'toString' can't collide with Object.prototype.
    const TR_CACHE = Object.create(null)
    const TR_INFLIGHT = new Map()
    const CATALOG_TTL = 30 * 60 * 1000  // 30 min: a cached catalog is fresh enough
    function resetCatalog() {
      catalogCache = null; catalogInFlight = null; catalogGen++
      resetVerifiedIndex()
      // A server/index change invalidates every derived cache; leaving them for
      // up to 30 min would let old data override the new source.
      try { for (const k of Object.keys(TR_CACHE)) delete TR_CACHE[k] } catch {}
      TR_INFLIGHT.clear()
      try {
        const doomed = []
        for (let i = 0; i < (localStorage.length || 0); i++) {
          const k = localStorage.key(i)
          if (k && k.indexOf('dsh-my-market:cache:') === 0) doomed.push(k)
        }
        for (const k of doomed) localStorage.removeItem(k)
      } catch {}
    }
    function isFresh(cat) {
      if (!cat || !cat.updatedAt) return false
      const age = Date.now() - new Date(cat.updatedAt).getTime()
      return isFinite(age) && age < CATALOG_TTL
    }
    function loadCatalog(force) {
      const base = getCatalogBase()
      // fresh cache within TTL -> reuse without a network hit (unless forced)
      if (!force && catalogCache && !catalogCache.stale && isFresh(catalogCache)) return Promise.resolve(catalogCache)
      // Deduplicate only a genuinely in-flight request for the same server.
      // NOTE: never reuse a finished load here — that made the 30-min TTL a no-op
      // (an expired cache was returned forever until settings changed).
      if (!force && catalogInFlight && catalogInFlight.base === base) return catalogInFlight.promise
      if (!base) { catalogVerifiedNames = new Map(); rebuildVerifiedIndex(); return Promise.resolve(null) }
      const gen = ++catalogGen
      const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null
      const timer = ctl ? setTimeout(() => ctl.abort(), 3000) : null
      const promise = fetch(base.replace(/\/$/, '') + '/catalog.json', {
        signal: ctl ? ctl.signal : undefined, headers: { accept: 'application/json' },
      })
        .then(r => r.ok ? r.json() : null)
        .then(j => {
          if (gen !== catalogGen) return catalogCache  // superseded by a newer load
          // Schema-check: a malformed catalog must not silently disable features
          // (e.g. missing `q` collapsed all Discover categories into one query).
          const norm = normalizeCatalog(j)
          if (norm) {
            // Respect the server's stale flag: partial refreshes reuse old
            // sections and must not be presented as fully fresh data.
            catalogCache = norm
            return catalogCache
          }
          catalogVerifiedNames = new Map(); rebuildVerifiedIndex()
          return catalogCache
        })
        .catch(() => {
          // stale-while-revalidate: on failure, keep last good data but mark stale
          if (gen !== catalogGen) return catalogCache
          if (catalogCache) catalogCache = { ...catalogCache, stale: true }
          return catalogCache
        })
        .finally(() => {
          if (timer) clearTimeout(timer)
          if (catalogInFlight && catalogInFlight.gen === gen) catalogInFlight = null
        })
      catalogInFlight = { base, gen, promise }
      return promise
    }

    // ---- Optional third-party indexes (market-pro style multi-source) --------
    // Configured in the ⚙ dialog, stored as newline-separated URLs in localStorage.
    // Each index may be a Q4 catalog ({items:[...]}), {plugins:[...]}, or a plain array.
    // Unreachable / non-CORS indexes are silently skipped so this stays a pure boost.
    const SOURCES_KEY = 'dsh-my-market:sources'
    function getSources() {
      try { return (localStorage.getItem(SOURCES_KEY) || '').split(/\r?\n/).map(s => s.trim()).filter(s => /^https?:\/\//i.test(s)) } catch { return [] }
    }
    // Only clean http(s) URLs may ever reach an href / img src (blocks javascript:,
    // credentials and control characters from bad indexes).
    function safeUrl(u) {
      const s = typeof u === 'string' ? u.trim() : ''
      if (!s || s.length > 2048 || /[\r\n\t\0-\x1f]/.test(s)) return ''
      try {
        const parsed = new URL(s)
        if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) return ''
        return s
      } catch { return '' }
    }
    let indexCache = null, indexCacheAt = 0, indexGen = 0, indexInFlight = null
    const INDEX_TTL = 30 * 60 * 1000
    function resetIndexes() {
      indexCache = null; indexCacheAt = 0; indexGen++; indexInFlight = null
      indexVerifiedNames = new Map(); rebuildVerifiedIndex()
    }
    function normalizeIndexItem(x) {
      if (!x || typeof x !== 'object') return null
      const name = x.packageName || x.name || x.fullName || ''
      if (!name) return null
      const info = x.installInfo
      const target = Array.isArray(info?.targets) ? info.targets[0] : null
      const install = target?.install || x.install || ''
      const owner = x.owner || String(x.fullName || '').split('/')[0]
      const vi = verifiedInfoOf(x)
      return {
        name, version: x.version || '',
        description: String(x.description || x.descriptionEn || '').slice(0, 300),
        weekly: Number(x.npmWeeklyDownloads || x.npmWeeklyDownloadsMirror || 0) || 0,
        stars: Number(x.stars || 0) || 0,
        pushedAt: x.pushedAt || '',
        updated: x.pushedAt || '',
        category: x.categoryZh || x.categoryEn || x.category || '',
        npmUrl: safeUrl(x.npmUrl) || `https://www.npmjs.com/package/${name}`,
        avatar: safeUrl(x.icon) || safeUrl(x.avatar) || (owner ? `https://github.com/${owner}.png?size=80` : ''),
        install, dshEngine: target?.dshEngine || '',
        source: 'index',
        verified: vi.verified || undefined,
        verifiedBy: vi.source,
        audit: vi.audit || x.audit || '',
      }
    }
    function loadExtraIndexes(force) {
      const urls = getSources()
      if (!force && indexCache && Date.now() - indexCacheAt < INDEX_TTL) return Promise.resolve(indexCache)
      if (!urls.length) return Promise.resolve([])
      const key = urls.join('\n')
      if (!force && indexInFlight && indexInFlight.key === key) return indexInFlight.promise
      const gen = ++indexGen
      const jobs = urls.map(async u => {
        const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null
        const timer = ctl ? setTimeout(() => ctl.abort(), 8000) : null
        try {
          const r = await fetch(u, { signal: ctl?.signal, headers: { accept: 'application/json' } })
          if (!r.ok) return []
          const j = await r.json()
          const arr = Array.isArray(j) ? j : Array.isArray(j.items) ? j.items : Array.isArray(j.plugins) ? j.plugins : []
          return arr.map(normalizeIndexItem).filter(Boolean)
        } catch { return [] }
        finally { if (timer) clearTimeout(timer) }
      })
      const promise = Promise.all(jobs).then(groups => {
        const merged = []
        const seen = new Set()
        for (const g of groups) for (const p of g) {
          const k = keyOf(p.name)
          if (k && !seen.has(k)) { seen.add(k); merged.push(p) }
        }
        const decorated = decorateVerified(merged)
        if (gen === indexGen) {
          indexVerifiedNames = verifiedNamesFromItems(merged)
          rebuildVerifiedIndex()
          indexCache = decorated; indexCacheAt = Date.now()
        }
        return decorated
      }).finally(() => { if (indexInFlight && indexInFlight.gen === gen) indexInFlight = null })
      indexInFlight = { gen, key, promise }
      return promise
    }

    // Discover categories: taxonomy + semantic rules injected at build time from
    // deploy-server/categories.json (single source shared with refresh.py).
    const CATEGORIES = CATEGORY_RULES.categories
    // GROUPS / groupOf / groupOfSubcategory / subcategoryOf come from pure.js
    // (derived from CATEGORY_RULES.groups), so they survive an old catalog without
    // top-level `groups` by classifying locally with classifyByRules.
    const DISCOVER_ALL = { key: 'all', zh: '全部插件', en: 'All plugins', subcategories: [] }

    // Unique pool of every catalog-supplied plugin (featured + groups + categories).
    function discoverCatalogPool(cat) {
      const out = [], seen = new Set()
      const add = p => {
        if (!p || typeof p !== 'object' || typeof p.name !== 'string' || !p.name.trim()) return
        const k = keyOf(p.name)
        if (!k || seen.has(k)) return
        seen.add(k); out.push(p)
      }
      if (cat && typeof cat === 'object') {
        if (Array.isArray(cat.featured)) for (const p of cat.featured) add(p)
        if (Array.isArray(cat.groups)) for (const g of cat.groups) if (g && Array.isArray(g.items)) for (const p of g.items) add(p)
        if (Array.isArray(cat.categories)) for (const c of cat.categories) if (c && Array.isArray(c.items)) for (const p of c.items) add(p)
      }
      return out
    }
    // Seed and counts share ONE source: discoverCatalogPool deduped by keyOf +
    // groupOf(p). A group's seed can never disagree with its displayed count.
    function discoverSeedFor(cat, active) {
      if (!active) return []
      if (!cat || typeof cat !== 'object') return []
      const pool = discoverCatalogPool(cat)
      if (active.key === 'all') return pool
      if (GROUPS.some(g => g.key === active.key)) {
        return pool.filter(p => groupOf(p) === active.key)
      }
      // Legacy small-category card: use its own items.
      const out = [], seen = new Set()
      for (const p of (Array.isArray(active.items) ? active.items : [])) {
        if (!p || typeof p !== 'object' || typeof p.name !== 'string' || !p.name.trim()) continue
        const k = keyOf(p.name)
        if (k && !seen.has(k)) { seen.add(k); out.push(p) }
      }
      return out
    }
    function discoverGroupCounts(cat) {
      const counts = Object.create(null)
      for (const g of GROUPS) counts[g.key] = 0
      const pool = discoverCatalogPool(cat)
      for (const p of pool) {
        const gk = groupOf(p)
        if (Object.prototype.hasOwnProperty.call(counts, gk)) counts[gk]++
      }
      return { counts, all: pool.length }
    }

    const STR = {
      zh: {
        tabDiscover: '发现', home: '首页', discover: '发现', installed: '已安装',
        searchPh: '搜索 DSH 插件，如 dsh-context / browser / mcp', search: '搜索', searching: '搜索中…',
        empty: '输入关键词开始搜索插件。', noResult: '没有找到匹配的插件。', error: '加载失败：',
        weekly: '周下载', weeklyShort: '周下载', open: '打开 npm ↗', detail: '详情', back: '返回', license: '许可证',
        hint: '默认直接读取 npm 公开源；配置插件市场服务器后优先使用，不可用时自动降级',
        staleTip: '插件市场服务器暂不可达，已自动降级为公开源或缓存数据',
        homeTitle: '热门精选', homeSub: '从 npm 上筛选的 100 个高频 DSH 插件，按实时周下载量排序',
        hot: '热门', curated: '精选',
        discoverTitle: '按用途发现插件', discoverSub: '先选大分类，再按小分类浏览所有可搜索到的 DSH 插件',
        catCount: '个插件', pickCat: '选择一个分类开始浏览',
        allPlugins: '全部插件', allPluginsSub: '浏览所有可搜索到的 DSH 插件',
        subAll: '全部', subFilterLabel: '小分类',
        instTitle: '已安装插件', instSub: '当前 profile 安装的所有插件，可一键更新到兼容的最新版',
        updateAll: '一键更新', updating: '更新中…', confirmUpdate: '将逐个检查并更新所有可更新的已安装插件（等同于卸载重装，可能需重启 DSH）。确定继续？',
        noUpdate: '没有可更新的插件', updateDone: '更新完成', restartTip: '部分插件需重启 DSH 后生效',
        enabled: '已启用', disabled: '已禁用', skip: '跳过', updated: '已更新', failed: '失败',
        official: '官方', bundle: '插件包',
        install: '安装', installing: '安装中…', installed: '已安装', viewInstalled: '已在已安装页管理',
        sortBy: '排序', sortHot: '下载量', sortName: '名称', sortUpdated: '更新时间',
        clearSearch: '清除搜索', filterToggle: '筛选', openSource: '开源',
        favorite: '收藏', unfavorite: '取消收藏', favorites: '我的收藏',
        enable: '启用', disable: '停用', enabling: '处理中…',
        updatedAt: '数据更新于', retry: '重试',
        sourceServer: '服务器', sourcePublic: '公开源',
        confirmInstall: '安装「{name}」？这会新增插件并修改当前 profile，确定继续？',
        installOk: '安装成功', installFail: '安装失败',
        installTitle: '安装插件', installTarget: '安装目标', installFrom: '来源', installProfile: '当前 profile',
        installVersion: '版本', installVersionHint: '留空=最新版；可填具体版本号（如 0.95.3）',
        installWarn: '安装会新增依赖并修改 profile 与锁文件；若含构建脚本会要求你在官方界面确认。',
        confirmInstallBtn: '确认安装', installingStage: '正在安装', installStageCheck: '检查规格与版本…',
        installStageRun: '正在安装（可能需要几十秒，请勿关闭）…', installCancel: '取消安装',
        installCanceled: '已取消安装', cancelTooLate: '取消太晚，安装可能已经完成', cancelNotRunning: '安装已结束，无需取消', cancelFailed: '取消失败，请检查插件管理器', pendingBuilds: '待确认的构建脚本',
        undoTip: '安装已改动 profile，如需撤销请用 dsh-undo-savepoint 回退',
        checkingUpdates: '正在检查可更新的插件…', checkUpdatesFailed: '检查更新失败', updatePlanTitle: '发现以下更新',
        fromTo: '从', toVersion: '到', confirmUpdateBtn: '确认更新', cancel: '取消',
        updatingItem: '正在更新', noUpdatableHint: '当前没有可更新的插件（都为最新或不满足兼容要求）。',
        detailTitle: '详细说明',
        homepage: '主页',
        serverSetup: '服务器设置', serverHint: '可选：填写自建缓存/翻译服务器地址以加速。留空则只用公开源，任何人装上都能用。',
        serverLabel: '服务器地址', serverPlaceholder: 'http://IP:8080（留空=公开源）', serverSave: '保存', serverClear: '清空',
        serverSaved: '服务器地址已保存', serverNeedReload: '设置已保存，重新打开市场即可生效',
        batchRemove: '批量卸载', batchRemoveTitle: '卸载选中插件', batchRemoveWarn: '将逐个卸载所选插件（等同 dsh plugin remove，会修改 profile 与锁文件，已自动快照可回退）。市场自身排到最后卸载。',
        batchRemoveSelfNote: '（市场自身，最后卸载）', removeDone: '卸载完成', removed: '已卸载', removeFail: '卸载失败',
        batchRemoveConfirmBtn: '确认卸载',
        stopAfterCurrent: '当前完成后停止', stopping: '正在停止…', noSelection: '请先勾选要卸载的插件',
        selectAll: '全选', selectNone: '取消全选', skipped: '已跳过',
        loadConnect: '连接数据源…', loadDownload: '下载插件列表…', loadIndex: '筛选整理中…', loadSlow: '数据较多，仍在整理…',
        batchProgress: '已完成 {done} · 失败 {failed} · 剩余 {remaining}', updateStop: '当前完成后停止', updateStopping: '将在当前项完成后停止…',
        compatNote: '{count} 个版本因兼容性被跳过（需升级 DSH 或等待插件兼容版）',
        retryFailed: '重试失败项 ({count})', updateSummary: '共 {total} 个：成功 {succeeded} 个，失败 {failed} 个',
        sortActive: '活跃热度', pageRange: '第 {start}–{end} 个，共 {total} 个', page: '第 {page} / {pages} 页',
        prevPage: '上一页', nextPage: '下一页', paginationLabel: '插件列表分页',
        crashTitle: '界面出错了', crashHint: '这个区域加载失败，你可以重试或复制诊断信息反馈。',
        crashRetry: '重试', crashCopy: '复制诊断信息', crashCopied: '已复制', crashCopyFailed: '复制失败，请手动选择', diagnostic: '诊断信息',
        sources: '数据源', addSource: '添加索引源', sourceHint: '可选：添加第三方插件索引（每行一个 URL），与 npm 结果合并。留空则只用默认源。',
        sourcePlaceholder: 'https://example.com/index.json', sourceSaved: '索引源已保存', sourcesTip: '第三方索引需支持跨域(CORS)，不可达时自动跳过。',
        staleCached: '（缓存，服务器暂不可达）', dshOnly: '仅 DSH', unverified: '已应用但未能复核版本',
        partialFailure: 'npm 第 {pages} 页失败（{reason}），仅显示已获取项',
        // #1 verified & audit basis
        verifiedBadge: '✓ 已验证',
        verifiedTip: source => `验证来源：${source}（社区/维护者登记依据，非 DSH 官方认证；仅表示有可核对的登记记录）`,
        unverifiedBadge: '未验证',
        unverifiedTip: '暂无可核对的验证来源或审核依据，非 DSH 官方认证',
        auditOnlyBadge: '未验证（仅审计信息）',
        auditOnlyTip: '仅有审核说明，缺少可核对的验证来源，非 DSH 官方认证',
        filterVerifiedTip: '仅显示有明确可核对验证来源的插件',
        auditTitle: '验证与审核依据',
        auditNone: '暂无审核说明；请自行核对来源、许可证与兼容性。',
        // #5 purposes & #7 combined filters
        purposeFilter: '用途标签（多选）', purposeClear: '清空筛选',
        purposeBadge: '主用途',
        filterPanel: '筛选条件',
        filterVerified: '仅已验证', lifecycleFilter: '维护状态',
        lifecycleAll: '全部状态', lifecycleActive: '活跃', lifecycleAging: '长期未更新',
        lifecycleStale: '维护停滞', lifecycleUnknown: '无法判定',
        lifecycleTip: '依据发布/更新时间判定：>180 天标「长期未更新」，>365 天标「维护停滞」；无可靠时间则标「无法判定」，不代表插件不可用。',
        // #6 multi-dimensional sort
        sortStars: '星标数', sortCompat: 'DSH 兼容度',
        sortStarsNone: '当前数据源没有 Stars 字段，Stars 排序无数据，已按周下载量回退。',
        sortCompatTip: '按元数据中声明的 DSH 版本要求与生态相关性排序；无声明项靠后，不代表不兼容，也不保证已验证兼容。',
        // #8 personal rating (local only)
        myRating: '个人评分',
        myRatingTip: '个人评分 · 仅存本机，不代表社区评分',
        myRatingClear: '清除评分',
        // #14 version pin & rollback
        pinTitle: '版本固定与回滚',
        pinHint: '安装时可填具体版本号以固定版本；改版已自动快照，可在官方插件管理器用 dsh-undo-savepoint 回退。',
        pinCopy: '复制指定版本安装命令',
        pinCopied: '已复制', pinCopyFailed: '复制失败，请手动选择命令',
        rollbackHint: '回退上一版本前请先在 npm 版本列表核对真实版本号，再以 name@version 指定安装；git 源没有可核验的提交号，需手动更新。',
        gitUpdateHint: 'git 源：不伪造提交号或一键更新，请在官方插件管理器手动更新/切换版本。',
        // #15 ops history & diagnostics
        opsHistory: '操作历史',
        opsNone: '本浏览器暂无安装/更新/卸载/启停记录。',
        opsActions: { install: '安装', update: '更新', remove: '卸载', enable: '启用',
          disable: '停用', checkUpdates: '检查更新', cancelInstall: '取消安装' },
        opsOk: '成功', opsFail: '失败',
        opsExport: '导出诊断报告',
        opsExportOk: '诊断报告已复制到剪贴板（已尽量脱敏敏感信息）',
        opsExportFailed: '复制失败，请手动选择下方报告文本',
        opsReport: '诊断报告',
      },
      en: {
        tabDiscover: 'Discover', home: 'Home', discover: 'Discover', installed: 'Installed',
        searchPh: 'Search DSH plugins, e.g. dsh-context / browser / mcp', search: 'Search', searching: 'Searching…',
        empty: 'Type a keyword to discover plugins.', noResult: 'No plugins matched.', error: 'Load failed: ',
        weekly: 'weekly downloads', weeklyShort: 'wk', open: 'Open on npm ↗', detail: 'Details', back: 'Back', license: 'License',
        hint: 'From the public npm registry by default; a configured market server is used first when available',
        staleTip: 'Market server unreachable; falling back to public sources or cached data',
        homeTitle: 'Popular picks', homeSub: '100 high-traffic DSH plugins filtered from npm, sorted by live weekly downloads',
        hot: 'Popular', curated: 'Curated',
        discoverTitle: 'Discover by purpose', discoverSub: 'Pick a big group, then narrow by small category across all discoverable DSH plugins',
        catCount: 'plugins', pickCat: 'Pick a category to start browsing',
        allPlugins: 'All plugins', allPluginsSub: 'Browse every discoverable DSH plugin',
        subAll: 'All', subFilterLabel: 'Subcategory',
        instTitle: 'Installed plugins', instSub: 'All plugins in the current profile; update compatible ones in one click',
        updateAll: 'Update all', updating: 'Updating…', confirmUpdate: 'This checks and updates every updatable installed plugin (equal to reinstall; some need a DSH restart). Continue?',
        noUpdate: 'Nothing to update', updateDone: 'Update complete', restartTip: 'Some updates need a DSH restart',
        enabled: 'Enabled', disabled: 'Disabled', skip: 'Skipped', updated: 'Updated', failed: 'Failed',
        official: 'Official', bundle: 'Bundle',
        install: 'Install', installing: 'Installing…', installed: 'Installed', viewInstalled: 'Managed in Installed tab',
        sortBy: 'Sort', sortHot: 'Downloads', sortName: 'Name', sortUpdated: 'Updated',
        clearSearch: 'Clear search', filterToggle: 'Filters', openSource: 'Open source',
        favorite: 'Favorite', unfavorite: 'Unfavorite', favorites: 'My favorites',
        enable: 'Enable', disable: 'Disable', enabling: 'Working…',
        updatedAt: 'Updated', retry: 'Retry',
        sourceServer: 'Server', sourcePublic: 'Public',
        confirmInstall: 'Install "{name}"? This adds a plugin and changes the current profile. Continue?',
        installOk: 'Installed', installFail: 'Install failed',
        installTitle: 'Install plugin', installTarget: 'Target', installFrom: 'Source', installProfile: 'Current profile',
        installVersion: 'Version', installVersionHint: 'Blank = latest; or enter an exact version (e.g. 0.95.3)',
        installWarn: 'Install adds a dependency and changes the profile & lockfile; build scripts need your approval in the official UI.',
        confirmInstallBtn: 'Confirm install', installingStage: 'Installing', installStageCheck: 'Checking spec & version…',
        installStageRun: 'Installing (may take a while, please keep this open)…', installCancel: 'Cancel install',
        installCanceled: 'Install cancelled', cancelTooLate: 'Too late to cancel — the install may already be done', cancelNotRunning: 'No install is running', cancelFailed: 'Cancellation failed — check the plugin manager', pendingBuilds: 'Pending build scripts',
        undoTip: 'Install changed the profile; roll back with dsh-undo-savepoint if needed',
        checkingUpdates: 'Checking for updates…', checkUpdatesFailed: 'Update check failed', updatePlanTitle: 'Updates found',
        fromTo: 'from', toVersion: 'to', confirmUpdateBtn: 'Confirm update', cancel: 'Cancel',
        updatingItem: 'Updating', noUpdatableHint: 'Nothing to update (all up to date or not compatible).',
        detailTitle: 'README',
        homepage: 'Homepage',
        serverSetup: 'Server', serverHint: 'Optional: set a self-hosted cache/translation server to speed things up. Leave empty for public sources only — works for everyone.',
        serverLabel: 'Server URL', serverPlaceholder: 'http://IP:8080 (empty = public)', serverSave: 'Save', serverClear: 'Clear',
        serverSaved: 'Server saved', serverNeedReload: 'Saved. Reopen the market to apply.',
        batchRemove: 'Batch uninstall', batchRemoveTitle: 'Uninstall selected', batchRemoveWarn: 'Each selected plugin will be removed (like dsh plugin remove; changes the profile & lockfile, auto-snapshotted for rollback). This market itself is removed last.',
        batchRemoveSelfNote: '(this market, removed last)', removeDone: 'Uninstall complete', removed: 'Removed', removeFail: 'Uninstall failed',
        batchRemoveConfirmBtn: 'Confirm uninstall',
        stopAfterCurrent: 'Stop after current', stopping: 'Stopping…', noSelection: 'Select plugins to uninstall first',
        selectAll: 'Select all', selectNone: 'Clear', skipped: 'Skipped',
        loadConnect: 'Connecting to source…', loadDownload: 'Downloading plugin list…', loadIndex: 'Filtering & sorting…', loadSlow: 'Large dataset, still organizing…',
        batchProgress: 'Done {done} · Failed {failed} · Remaining {remaining}', updateStop: 'Stop after current', updateStopping: 'Will stop after the current item…',
        compatNote: '{count} version(s) skipped for compatibility (upgrade DSH or wait for a compatible plugin build)',
        retryFailed: 'Retry failed ({count})', updateSummary: 'Total {total}: {succeeded} succeeded, {failed} failed',
        sortActive: 'Active heat', pageRange: '{start}–{end} of {total}', page: 'Page {page} / {pages}',
        prevPage: 'Previous page', nextPage: 'Next page', paginationLabel: 'Plugin pages',
        crashTitle: 'Something broke', crashHint: 'This section failed to load. Retry or copy the diagnostic report.',
        crashRetry: 'Retry', crashCopy: 'Copy diagnostic', crashCopied: 'Copied', crashCopyFailed: 'Copy failed, select manually', diagnostic: 'Diagnostic',
        sources: 'Data sources', addSource: 'Add index', sourceHint: 'Optional: add third-party plugin indexes (one URL per line), merged with npm results. Empty = default sources only.',
        sourcePlaceholder: 'https://example.com/index.json', sourceSaved: 'Indexes saved', sourcesTip: 'Third-party indexes need CORS; unreachable ones are skipped.',
        staleCached: ' (cached, server unreachable)', dshOnly: 'DSH only', unverified: 'Applied but version could not be verified',
        partialFailure: 'npm page {pages} failed ({reason}); showing fetched items only',
        // #1 verified & audit basis
        verifiedBadge: '✓ Verified',
        verifiedTip: source => `Verified by ${source} (community / maintainer registry basis, not an official DSH certification; only indicates a checkable registration record)`,
        unverifiedBadge: 'Unverified',
        unverifiedTip: 'No checkable verification source or audit note; not an official DSH certification',
        auditOnlyBadge: 'Unverified (audit note only)',
        auditOnlyTip: 'Only an audit note is available, with no checkable verification source; not an official DSH certification',
        filterVerifiedTip: 'Only show plugins with a checkable verification source',
        auditTitle: 'Verification & audit basis',
        auditNone: 'No audit note available; check source, license and compatibility yourself.',
        // #5 purposes & #7 combined filters
        purposeFilter: 'Purpose tags (multi-select)', purposeClear: 'Clear filters',
        purposeBadge: 'Primary purpose',
        filterPanel: 'Filter options',
        filterVerified: 'Verified only', lifecycleFilter: 'Maintenance',
        lifecycleAll: 'All states', lifecycleActive: 'Active', lifecycleAging: 'Long unchanged',
        lifecycleStale: 'Stale', lifecycleUnknown: 'Unknown',
        lifecycleTip: 'Based on publish/update time: >180 days = long unchanged, >365 days = stale; missing date = unknown. Not a claim that the plugin is broken.',
        // #6 multi-dimensional sort
        sortStars: 'Stars', sortCompat: 'DSH compatibility',
        sortStarsNone: 'No Stars data in the current sources; falling back to weekly downloads.',
        sortCompatTip: 'Sorted by declared DSH engine requirement and ecosystem signal; undeclared items rank lower, not marked incompatible or verified.',
        // #8 personal rating (local only)
        myRating: 'Personal rating',
        myRatingTip: 'Personal rating · stored locally only, not a community rating',
        myRatingClear: 'Clear rating',
        // #14 version pin & rollback
        pinTitle: 'Version pinning & rollback',
        pinHint: 'Enter an exact version during install to pin it; profile changes are snapshotted and can be rolled back with dsh-undo-savepoint in the official manager.',
        pinCopy: 'Copy pinned install command',
        pinCopied: 'Copied', pinCopyFailed: 'Copy failed, select the command manually',
        rollbackHint: 'Check the real previous version in the npm version list before rolling back via name@version; git sources have no verifiable commit ID and must be updated manually.',
        gitUpdateHint: 'Git source: no fabricated commit ID or one-click update; update/switch version manually in the official Plugins manager.',
        // #15 ops history & diagnostics
        opsHistory: 'Operation history',
        opsNone: 'No install/update/remove/enable-disable records in this browser.',
        opsActions: { install: 'Install', update: 'Update', remove: 'Remove', enable: 'Enable',
          disable: 'Disable', checkUpdates: 'Check updates', cancelInstall: 'Cancel install' },
        opsOk: 'OK', opsFail: 'FAIL',
        opsExport: 'Export diagnostic report',
        opsExportOk: 'Diagnostic report copied (sensitive information redacted where possible)',
        opsExportFailed: 'Copy failed, select the report below manually',
        opsReport: 'Diagnostic report',
      },
    }

    // WAI-ARIA tab keyboard pattern: Arrow keys cycle, Home/End jump, focus follows.
    function tabKeyHandler(keys, current, onSelect) {
      return (e) => {
        let next = null
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (current + 1) % keys.length
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (current - 1 + keys.length) % keys.length
        else if (e.key === 'Home') next = 0
        else if (e.key === 'End') next = keys.length - 1
        if (next !== null) {
          e.preventDefault()
          onSelect(keys[next])
          // move focus to the newly selected tab after render
          try {
            const bar = e.currentTarget && e.currentTarget.parentElement
            const btns = bar && bar.querySelectorAll('[role="tab"]')
            if (btns && btns[next]) btns[next].focus()
          } catch {}
        }
      }
    }

    // Error normalization: map raw errors to actionable categories, like market-pro's
    // code tables + stderr sniffing. UI shows a short cause + next step, not a raw stack.
    function classifyError(ex) {
      const s = String((ex && (ex.message || ex.code || ex.diagnostic)) || ex || '').toLowerCase()
      if (/429|too many requests|rate.?limit|配额|配额已|mymemory warning/.test(s)) return 'quota'
      if (/incompatible|version|engine|不兼容|版本/.test(s)) return 'compat'
      if (/401|403|permission|forbidden|management-required|gateway|权限|未授权/.test(s)) return 'permission'
      if (/restart|重启/.test(s)) return 'restart'
      if (/timeout|timed? ?out|network|fetch failed|failed to fetch|econnrefused|enotfound|http 5|502|503|504|网络/.test(s)) return 'network'
      if (/already|not.bundle|not removable|not-removable|unknown|不存在|已安装/.test(s)) return 'conflict'
      if (/cancel|abort|取消/.test(s)) return 'cancelled'
      return 'unknown'
    }
    function errorText(ex) {
      const t = STR[isEn() ? 'en' : 'zh']
      const raw = String((ex && (ex.message || ex.code || ex.diagnostic)) || ex || '')
      const cat = classifyError(ex)
      const map = isEn()
        ? { quota: 'Rate limit / daily quota reached. Try again later.', compat: 'Version incompatible — update DSH or the plugin.', permission: 'Permission denied. Check your access in the Plugins page.', restart: 'Needs a DSH restart to take effect.', network: 'Network error — check your connection and retry.', conflict: 'Conflicting state (already installed / not removable).', cancelled: 'Cancelled.', unknown: 'Something went wrong.' }
        : { quota: '配额已用完或请求过于频繁，请稍后再试。', compat: '版本不兼容——请升级 DSH 或该插件。', permission: '权限不足，请在插件管理器中检查授权。', restart: '需要重启 DSH 后生效。', network: '网络异常，请检查连接后重试。', conflict: '状态冲突（已安装 / 不可移除等）。', cancelled: '已取消。', unknown: '出错了，请重试。' }
      const detail = raw && raw !== map[cat] ? redactSensitive(raw.slice(0, 90)) : ''
      if (!detail) return map[cat] || map.unknown
      return isEn() ? `${map[cat] || map.unknown} (${detail})` : `${map[cat] || map.unknown}（${detail}）`
    }
    function isEn() {
      try {
        const l = (document.documentElement.lang || navigator.language || '').toLowerCase()
        return l.startsWith('en')
      } catch { return false }
    }

    const CSS = `
.dsmm-root{color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5;min-width:0;max-width:100%;width:100%;box-sizing:border-box}
.dsmm-root *{box-sizing:border-box}
.dsmm-tabs{position:relative;z-index:1;display:flex;flex-wrap:nowrap;align-items:flex-end;gap:4px 24px;min-height:36px;border-bottom:1px solid var(--dsw-alias-border-l1);margin-bottom:16px;overflow-x:auto;scrollbar-width:none;box-sizing:border-box}
.dsmm-tabs::-webkit-scrollbar{display:none}
/* market-pro style tab: subtle bottom-line indicator via ::after + transition */
.dsmm-tab{position:relative;padding:8px 4px;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:13px;font-weight:500;line-height:20px;white-space:nowrap;cursor:pointer;flex:0 0 auto;transition:color var(--ds-transition-duration-fast,120ms) var(--ds-ease-in-out,ease)}
.dsmm-tab::after{content:'';position:absolute;left:0;right:0;bottom:0;height:2px;border-radius:2px;background:transparent;transition:background var(--ds-transition-duration-fast,120ms) var(--ds-ease-in-out,ease)}
.dsmm-tab:hover{color:var(--dsw-alias-label-secondary)}
.dsmm-tab.active{color:var(--dsw-alias-brand-primary)}
.dsmm-tab.active::after{background:var(--dsw-alias-brand-primary)}
.dsmm-bar{display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap}
.dsmm-input{flex:1 1 160px;min-width:0;padding:8px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:13px;outline:none}
.dsmm-input:focus{border-color:var(--dsw-alias-brand-primary)}
.dsmm-btn{padding:8px 16px;border-radius:8px;border:1px solid var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary);color:#fff;font-size:13px;cursor:pointer;white-space:nowrap;flex:0 0 auto}
.dsmm-btn:disabled{opacity:.5;cursor:default}
.dsmm-btn.secondary{background:transparent;color:var(--dsw-alias-label-secondary);border-color:var(--dsw-alias-border-l1)}
/* Pin a solid brand color: the host defines --dsw-alias-brand-primary as a
   white/light value in this theme, so using the token made primary buttons
   white-on-white. !important keeps it from being overwritten by host CSS. */
.dsmm-btn:not(.secondary){background:#2f6add!important;border-color:#2f6add!important;color:#fff!important}
.dsmm-btn:not(.secondary):hover{background:#2456c9!important}
.dsmm-btn:not(.secondary):focus-visible{outline:2px solid #2f6add;outline-offset:2px}
.dsmm-hint{color:var(--dsw-alias-label-secondary);font-size:12px;margin:0 0 12px}
.dsmm-list{display:flex;flex-direction:column;gap:12px;min-width:0}
.dsmm-card{padding:16px;border-radius:var(--dsw-radius-xl,14px);border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l1));background:var(--dsw-alias-bg-layer-1);min-width:0}
.dsmm-title{font-weight:600;font-size:14px;margin:0 0 4px;word-break:break-word;overflow-wrap:anywhere}
.dsmm-ver{color:var(--dsw-alias-brand-primary);font-weight:500;margin-left:8px}
.dsmm-desc{color:var(--dsw-alias-label-secondary);margin:0 0 8px;font-size:12.5px;word-break:break-word}
.dsmm-meta{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dsmm-link{color:var(--dsw-alias-brand-primary);text-decoration:none;cursor:pointer}
.dsmm-link:hover{text-decoration:underline}
.dsmm-install-btn{color:var(--dsw-alias-brand-primary);background:transparent;border:1px solid var(--dsw-alias-brand-primary);border-radius:8px;padding:4px 8px;font-size:11.5px;cursor:pointer;white-space:nowrap}
.dsmm-install-btn:hover{background:var(--dsw-alias-brand-primary-alpha-12,rgba(79,140,255,.14))}
.dsmm-install-btn:disabled{opacity:.5;cursor:default}
.dsmm-installed{display:inline-flex;align-items:center;gap:4px;padding:4px 8px;border-radius:8px;font-size:11.5px;white-space:nowrap;color:var(--dsw-alias-state-success-primary,#3fb950);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);cursor:default}
.dsmm-toast{margin:12px 0;padding:8px 12px;border-radius:8px;font-size:12.5px;border:1px solid var(--dsw-alias-border-l1);word-break:break-word}
.dsmm-toast.ok{color:var(--dsw-alias-state-success-primary,#3fb950)}
.dsmm-toast.bad{color:var(--dsw-alias-state-error-primary)}
.dsmm-confirm{padding:16px;border-radius:var(--dsw-radius-xl,14px);border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l1));background:var(--dsw-alias-bg-layer-1);margin:12px 0;min-width:0}
.dsmm-confirm-title{font-weight:600;font-size:14px;margin:0 0 8px}
.dsmm-plan-list{list-style:none;margin:0 0 12px;padding:0;max-height:220px;overflow-y:auto}
.dsmm-plan-list li{padding:8px 0;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:12.5px;word-break:break-word}
.dsmm-plan-list li b{color:var(--dsw-alias-label-primary)}
.dsmm-plan-ver{color:var(--dsw-alias-brand-primary)}
.dsmm-progress{padding:8px 12px;border-radius:8px;background:var(--dsw-alias-brand-primary-alpha-12,rgba(79,140,255,.12));color:var(--dsw-alias-brand-primary);font-size:12.5px;margin:12px 0}
.dsmm-progress{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dsmm-loadline{height:3px;border-radius:3px;background:var(--dsw-alias-brand-primary-alpha-12,rgba(79,140,255,.14));overflow:hidden;margin:0 0 12px}
.dsmm-loadline > i{display:block;height:100%;background:var(--dsw-alias-brand-primary);border-radius:3px;transition:width .4s ease}
.dsmm-stage{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-secondary);font-size:12.5px;margin:0 0 12px}
.dsmm-stage .dsmm-pct{margin-left:auto;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary)}
.dsmm-spinner{display:inline-block;width:13px;height:13px;border:2px solid var(--dsw-alias-brand-primary-alpha-12,rgba(79,140,255,.25));border-top-color:var(--dsw-alias-brand-primary);border-radius:50%;animation:dsmm-spin .7s linear infinite;flex:none}
@keyframes dsmm-spin{to{transform:rotate(360deg)}}
.dsmm-empty{padding:40px 16px;text-align:center;color:var(--dsw-alias-label-secondary);display:flex;flex-direction:column;align-items:center;gap:12px}
.dsmm-empty-icon{font-size:34px;line-height:1;opacity:.7;filter:grayscale(.3)}
.dsmm-empty-title{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary)}
.dsmm-empty-sub{font-size:12px;color:var(--dsw-alias-label-tertiary);max-width:360px;line-height:1.6}
.dsmm-err{color:var(--dsw-alias-state-error-primary);word-break:break-word}
.dsmm-detail{padding:16px;border-radius:var(--dsw-radius-xl,14px);border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l1));background:var(--dsw-alias-bg-layer-1);margin-top:12px;min-width:0}
.dsmm-detail h3{margin:0 0 8px;font-size:15px;word-break:break-word;overflow-wrap:anywhere}
.dsmm-kv{margin:4px 0;font-size:12.5px;word-break:break-word;overflow-wrap:anywhere}
.dsmm-kv b{color:var(--dsw-alias-label-secondary);font-weight:500;margin-right:8px}
.dsmm-actions{display:flex;gap:8px;margin-bottom:12px;align-items:center;flex-wrap:wrap}
/* installed view — aligned with dsh-market-pro's card language */
.dsmm-filterbar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 12px;margin-bottom:12px}
.dsmm-filter-actions{display:flex;align-items:center;flex:1 1 320px;gap:8px;margin-left:auto;min-width:0}
.dsmm-instcard{padding:16px;min-height:152px;gap:12px;display:flex;flex-direction:column}
.dsmm-instcard .dsmm-feat-head{display:flex;align-items:center;gap:8px;min-width:0}
.dsmm-instcard .dsmm-feat-name{font-size:14px;line-height:20px}
.dsmm-inststate{flex:none;max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;font-weight:500}
.dsmm-inststate[data-state='running']{color:var(--dsw-alias-state-success-primary,var(--dsw-alias-state-business-primary))}
.dsmm-inststate[data-state='disabled'],.dsmm-inststate[data-state='unregistered']{color:var(--dsw-alias-label-tertiary)}
.dsmm-inststate[data-state='failed'],.dsmm-inststate[data-state='incompatible'],.dsmm-inststate[data-state='readFailed']{color:var(--dsw-alias-state-error-primary)}
.dsmm-inststate[data-state='updatable']{color:var(--dsw-alias-state-business-primary)}
.dsmm-tag{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;font-size:11px;line-height:17px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);white-space:nowrap;font-variant-numeric:tabular-nums}
.dsmm-tag.biz{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);color:var(--dsw-alias-state-business-primary)}
.dsmm-instcard .dsmm-feat-desc{-webkit-line-clamp:2;display:-webkit-box;-webkit-box-orient:vertical;overflow:hidden}
.dsmm-instcard .dsmm-feat-foot{margin-top:auto;padding-top:2px}
.dsmm-spacer{flex:1 1 12px}
.dsmm-page{display:flex;flex-direction:column;height:100%;min-height:0;min-width:0;overflow:hidden;box-sizing:border-box}
.dsmm-page *{box-sizing:border-box}
.dsmm-page-head{flex:none;width:100%;max-width:1100px;margin:0 auto;padding:clamp(14px,2.5vw,24px) clamp(12px,3vw,28px) 0}
.dsmm-page-scroll{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;width:100%;padding:0 clamp(12px,3vw,28px) clamp(16px,3vw,28px);box-sizing:border-box;overscroll-behavior:contain}
.dsmm-page-scroll > .dsmm-root{max-width:1100px;margin:0 auto}
/* market-pro headingRow: 20px/28px title with a baseline-aligned version fact + trailing actions */
.dsmm-page-title{display:flex;flex-wrap:wrap;align-items:baseline;gap:8px;min-width:0;margin:0 0 4px;font-size:20px;line-height:28px;font-weight:600;color:var(--dsw-alias-label-primary)}
.dsmm-version{font-size:12px;font-weight:400;color:var(--dsw-alias-label-tertiary)}
.dsmm-heading-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 16px;min-width:0}
.dsmm-heading-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-left:auto}
.dsmm-home-sub{margin:0 0 20px;font-size:12.5px;color:var(--dsw-alias-label-secondary)}
.dsmm-cat{margin-bottom:24px}
.dsmm-cat-title{font-size:14px;font-weight:600;margin:0 0 8px;display:flex;align-items:center;gap:8px}
/* market-pro cards: fluid columns, rows stretch; cards use host settings-card material */
.dsmm-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,320px),1fr));align-items:stretch;gap:12px;margin:0;padding:0;list-style:none}
@media (max-width:900px){.dsmm-grid{grid-template-columns:minmax(0,1fr)}}
/* Market-Pro style card: host settings-card material + 14px radius + 1px unified stroke. */
.dsmm-feat{display:flex;flex-direction:column;gap:12px;min-width:0;padding:16px;border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l1));border-radius:var(--dsw-radius-xl,14px);background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-3));transition:border-color .16s ease}
/* Subtle hover: only a faint border tint, no lift/shadow, so cards stay visually consistent. */
.dsmm-feat:hover{border-color:var(--dsw-alias-brand-primary-alpha-24,rgba(79,140,255,.24))}
.dsmm-feat-ident{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}
/* catalog-card name: clamp to 2 lines like market-pro, so long names don't break the row */
.dsmm-feat-name{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;white-space:normal;overflow:hidden;overflow-wrap:anywhere;font-weight:600;font-size:14px;line-height:20px;color:var(--dsw-alias-label-primary);word-break:break-word}
.dsmm-pkgname{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}
.dsmm-badge{display:inline-flex;align-items:center;padding:0 8px;border-radius:999px;font-size:11px;line-height:24px;font-weight:400;white-space:nowrap;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.dsmm-dl{font-size:11px;font-weight:400;white-space:normal;background:transparent;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.dsmm-feat-desc{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-size:12.5px;line-height:18px;color:var(--dsw-alias-label-secondary);margin:0}
.dsmm-clamp[tabindex='0']{cursor:help}
.dsmm-clamp[tabindex='0']:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dsmm-feat-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.dsmm-feat-foot{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:0}
.dsmm-cat-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,170px),1fr));gap:12px}
.dsmm-cat-card{padding:16px;border-radius:var(--dsw-radius-xl,14px);border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l1));background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1));cursor:pointer;display:flex;flex-direction:column;gap:8px;min-width:0;transition:border-color .16s ease}
.dsmm-cat-card:hover{border-color:var(--dsw-alias-brand-primary-alpha-24,rgba(79,140,255,.24))}
.dsmm-cat-card-name{font-weight:600;font-size:14px;color:var(--dsw-alias-label-primary);word-break:break-word}
.dsmm-cat-card-sub{font-size:12px;color:var(--dsw-alias-label-secondary);word-break:break-word}
.dsmm-dot{display:inline-block;width:6px;height:6px;border-radius:50%;margin-right:8px;flex:0 0 auto}
.dsmm-dot.on{background:var(--dsw-alias-state-success-primary,#3fb950)}
.dsmm-dot.off{background:var(--dsw-alias-label-secondary)}
.dsmm-result-bar{display:flex;gap:8px;align-items:center;margin-bottom:12px;flex-wrap:wrap;min-width:0}
/* Sticky back row in Discover results: stays reachable while scrolling deep. */
.dsmm-sticky-bar{position:sticky;top:0;z-index:5;padding:12px 0;margin:-12px 0 12px;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-body,#1e1e1e));border-bottom:1px solid var(--dsw-alias-border-l1)}
.dsmm-sort{display:flex;gap:4px;align-items:center;flex-wrap:wrap}
.dsmm-sort-btn{padding:4px 8px;border-radius:14px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);font-size:11.5px;cursor:pointer;white-space:nowrap}
.dsmm-sort-btn.on{background:var(--dsw-alias-brand-primary-alpha-12,rgba(79,140,255,.14));border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);font-weight:600}
.dsmm-logo{width:30px;height:30px;border-radius:7px;flex:0 0 auto;object-fit:cover;background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2));border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l1))}
.dsmm-logo-fb{width:30px;height:30px;border-radius:7px;flex:0 0 auto;display:flex;align-items:center;justify-content:center;font-weight:600;font-size:14px;color:#fff;background:linear-gradient(135deg,#4f8cff,#7b5cff)}
.dsmm-feat-head{display:flex;align-items:center;gap:8px;min-width:0}
.dsmm-feat-head .dsmm-feat-name{flex:1;min-width:0}
/* Hot marker is a low-key text pill in the meta row, not a special border —
    keeps every card visually consistent. */
.dsmm-star{border:none;background:transparent;cursor:pointer;font-size:15px;line-height:1;padding:2px;color:var(--dsw-alias-label-secondary);flex:0 0 auto}
.dsmm-star.on{color:#f5a623}
.dsmm-src{font-size:10.5px;padding:2px 8px;border-radius:20px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary)}
.dsmm-updated{font-size:11px;color:var(--dsw-alias-label-secondary);margin:-8px 0 12px}
.dsmm-toggle{padding:4px 8px;border-radius:8px;font-size:11.5px;cursor:pointer;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dsmm-toggle.on{color:var(--dsw-alias-state-success-primary,#3fb950);border-color:var(--dsw-alias-state-success-primary,#3fb950)}
.dsmm-skel{position:relative;overflow:hidden;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l1));border-radius:var(--dsw-radius-xl,14px);padding:16px;min-height:76px}
.dsmm-skel::after{content:'';position:absolute;inset:0;transform:translateX(-100%);background:linear-gradient(90deg,transparent,var(--dsw-alias-brand-primary-alpha-8,rgba(128,128,128,.12)),transparent);animation:dsmm-shimmer 1.3s infinite}
@keyframes dsmm-shimmer{100%{transform:translateX(100%)}}
.dsmm-pagination{display:flex;align-items:center;justify-content:center;gap:8px;flex-wrap:wrap;margin:16px 0 4px;font-variant-numeric:tabular-nums}
.dsmm-pageRange{font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dsmm-pageNumber{font-size:12px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dsmm-pageBtn{width:30px;height:30px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;display:inline-flex;align-items:center;justify-content:center}
.dsmm-pageBtn:disabled{opacity:.4;cursor:default}
.dsmm-crash{padding:16px;border-radius:var(--dsw-radius-xl,14px);border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l1));background:var(--dsw-alias-bg-layer-1);margin:12px 0}
.dsmm-crash h3{margin:0 0 8px;font-size:14px;color:var(--dsw-alias-state-error-primary)}
.dsmm-crash p{margin:4px 0;font-size:12.5px;color:var(--dsw-alias-label-secondary);word-break:break-word}
.dsmm-crash pre{max-height:180px;overflow:auto;font-size:11px;background:var(--dsw-alias-bg-layer-2);padding:8px;border-radius:8px;white-space:pre-wrap;word-break:break-word}
.dsmm-skel-line{height:10px;border-radius:5px;background:var(--dsw-alias-bg-layer-2);margin:8px 0}
.dsmm-skel-line.w60{width:60%}.dsmm-skel-line.w40{width:40%}
.dsmm-retry{margin-top:12px}
/* ---- detail page: cover banner + info + README ---- */
.dsmm-detail-page{display:flex;flex-direction:column;gap:16px;min-width:0}
.dsmm-cover{position:relative;width:100%;border-radius:var(--dsw-radius-xl,14px);overflow:hidden;border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l1));background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1));display:flex;align-items:center;padding:16px;box-sizing:border-box}
.dsmm-cover-title{position:relative;display:flex;align-items:center;gap:12px;color:var(--dsw-alias-label-primary);font-size:clamp(18px,3vw,22px);font-weight:600;word-break:break-word;overflow-wrap:anywhere}
.dsmm-cover-title .dsmm-logo,.dsmm-cover-title .dsmm-logo-fb{width:48px;height:48px;border-radius:var(--dsw-radius-xl,14px);font-size:20px;border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l1))}
.dsmd-head{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap}
.dsmd-head-main{flex:1 1 200px;min-width:0}
.dsmd-name{font-size:18px;font-weight:600;color:var(--dsw-alias-label-primary);word-break:break-word;overflow-wrap:anywhere;margin:0}
.dsmd-sub{font-size:12.5px;color:var(--dsw-alias-label-secondary);margin:4px 0 0;line-height:1.5}
.dsmd-tags{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0 0}
.dsmd-tag{font-size:11px;padding:4px 8px;border-radius:20px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.dsmd-facts{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,180px),1fr));gap:8px;margin-top:12px}
.dsmd-fact{padding:16px;border-radius:var(--dsw-radius-xl,14px);border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l1));background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-1));transition:border-color .16s ease}
.dsmd-fact:hover{border-color:var(--dsw-alias-brand-primary-alpha-24,rgba(79,140,255,.24))}
.dsmd-fact b{display:block;font-size:11px;font-weight:500;color:var(--dsw-alias-label-tertiary);margin-bottom:4px}
.dsmd-fact span{font-size:13px;color:var(--dsw-alias-label-primary);word-break:break-word;overflow-wrap:anywhere}
.dsmd-section-title{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary);margin:4px 0 0;display:flex;align-items:center;gap:8px}
.dsmd-section-title::before{content:'';width:3px;height:14px;border-radius:2px;background:var(--dsw-alias-brand-primary)}
.dsmd-readme{border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l1));border-radius:var(--dsw-radius-xl,14px);background:var(--dsw-alias-bg-layer-1);padding:16px 20px;line-height:1.75;min-width:0}
.dsmd-readme pre{max-height:240px;overflow:auto;scrollbar-width:thin}
.dsmd-readme .h:first-child{margin-top:0}
.dsmd-readme a{text-decoration:underline;text-underline-offset:2px}
.dsmd-readme a:hover{opacity:.8}
.dsmd-readme .p + .p{margin-top:8px}
.dsmd-readme .h{font-weight:600;color:var(--dsw-alias-label-primary);margin:16px 0 8px;word-break:break-word;overflow-wrap:anywhere}
.dsmd-readme .h1{font-size:18px}.dsmd-readme .h2{font-size:16px}.dsmd-readme .h3{font-size:14px}
.dsmd-readme .p{font-size:12.5px;color:var(--dsw-alias-label-primary);margin:8px 0;word-break:break-word;overflow-wrap:anywhere}
.dsmd-readme .li{font-size:12.5px;color:var(--dsw-alias-label-primary);margin:4px 0 4px 16px;word-break:break-word;overflow-wrap:anywhere}
.dsmd-readme .imgcap{font-size:11px;color:var(--dsw-alias-label-secondary);font-style:italic}
.dsmd-readme a{color:var(--dsw-alias-brand-primary)}
.dsmd-readme code{font-size:11.5px;background:var(--dsw-alias-bg-layer-2);padding:1px 4px;border-radius:4px;word-break:break-all}
/* Low-key text pills (no special borders / color bars) shared by verified,
   lifecycle, purpose and personal-rating indicators. */
.dsmm-pill{display:inline-flex;align-items:center;padding:0 8px;border-radius:999px;font-size:11px;line-height:24px;border:0;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);white-space:nowrap}
button.dsmm-pill{cursor:pointer;font:inherit;font-size:11px;line-height:24px}
button.dsmm-pill:hover{color:var(--dsw-alias-label-primary)}
button.dsmm-pill.on{background:var(--dsw-alias-brand-primary-alpha-12,rgba(79,140,255,.14));color:var(--dsw-alias-brand-primary);font-weight:600}
.dsmm-filter-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:0 0 8px}
.dsmm-filter-label{font-size:11.5px;color:var(--dsw-alias-label-tertiary);margin-right:4px}
.dsmm-hit{background:var(--dsw-alias-brand-primary-alpha-12,rgba(79,140,255,.18));color:var(--dsw-alias-label-primary);border-radius:3px;padding:0 1px}
.dsmm-rate-btn{border:0;background:transparent;cursor:pointer;padding:0 4px;font-size:15px;line-height:1;color:var(--dsw-alias-label-tertiary)}
.dsmm-rate-btn.on{color:#f5a623}
.dsmm-fold{border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l1));border-radius:var(--dsw-radius-xl,14px);background:var(--dsw-alias-bg-layer-1);padding:12px 16px;margin:12px 0}
.dsmm-fold summary{cursor:pointer;font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary)}
.dsmm-fold pre{max-height:220px;overflow:auto;font-size:11px;background:var(--dsw-alias-bg-layer-2);padding:8px;border-radius:8px;white-space:pre-wrap;word-break:break-word}
@media (prefers-reduced-motion:reduce){.dsmm-feat,.dsmm-cat-card,.dsmd-fact,.dsmm-spinner,.dsmm-skel::after{transition:none;animation:none}}
`
    function fmt(n) { return typeof n === 'number' ? n.toLocaleString() : '—' }
    // #5 compact counts: zh uses 万/亿, en uses M/K; <10000 keeps thousands separators.
    // Defined here (not pure.js) so build.mjs never dedups it away; name avoids DEDUP_FUNCS.
    function formatCompactCount(n) {
      const s = String(n == null ? '' : n).trim().replace(/,/g, '')
      const v = Number(s)
      if (!s || !Number.isFinite(v)) return '—'
      const abs = Math.abs(v)
      const trim = x => String(x).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
      if (abs < 10000) return v.toLocaleString(isEn() ? 'en-US' : 'zh-CN')
      if (isEn()) {
        if (abs >= 1e6) return trim(Math.floor(v / 1e4) / 100) + 'M'
        return trim(Math.floor(v / 100) / 10) + 'K'
      }
      if (abs >= 1e8) return trim(Math.floor(v / 1e6) / 100) + '亿'
      return trim(Math.floor(v / 1000) / 10) + '万'
    }
    // Version label from build info (injected at build time), never hardcoded.
    function versionLabel() {
      const b = (typeof __BUILD_INFO__ !== 'undefined') ? __BUILD_INFO__ : {}
      return 'v' + (b.version || '?') + (b.build ? ' · ' + b.build : '') + (b.commit ? ' · ' + b.commit : '')
    }
    // Deterministic color from the package name: every plugin gets a stable,
    // distinct gradient tile instead of the same purple letter box.
    const LOGO_COLORS = [
      ['#4f8cff', '#2f6add'], ['#7b5cff', '#4f8cff'], ['#00b4a2', '#0e8f8a'],
      ['#ff7a59', '#e2543a'], ['#e0457b', '#a52f6c'], ['#f0a020', '#d97b0a'],
      ['#3fb950', '#1f8b3c'], ['#8b5cf6', '#6d3fd4'], ['#06b6d4', '#0284a8'],
    ]
    function hashOf(s) { let n = 0; for (let i = 0; i < (s || '').length; i++) n = (n * 31 + s.charCodeAt(i)) >>> 0; return n }
    // Owner avatar from fullName/owner fallback, market-pro style (validated owner).
    function ownerAvatar(name) {
      const owner = String(name || '').replace(/^@/, '').split('/')[0]
      if (!/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(owner)) return ''
      return `https://avatars.githubusercontent.com/${owner}?s=96`
    }
    // Don't use referrerPolicy:no-referrer here — github.com/{owner}.png and
    // avatars.githubusercontent.com may 404/403 without a referrer in some
    // WebViews, which left cards showing a grey empty box. Load eagerly so the
    // onError fallback chain to the colored letter tile actually fires.
    const IMG_ATTRS = { decoding: 'async', draggable: false }
    function letterTile(name) {
      const letter = (name || '?').replace(/^@/, '').charAt(0).toUpperCase()
      const [a, b] = LOGO_COLORS[hashOf(name) % LOGO_COLORS.length]
      return h('span', { className: 'dsmm-logo-fb', style: { background: `linear-gradient(135deg,${a},${b})` } }, letter)
    }
    function logoOf(name, avatar) {
      if (avatar) return h('img', Object.assign({ className: 'dsmm-logo', src: avatar, alt: '' }, IMG_ATTRS))
      return letterTile(name)
    }
    // #10 immediate letter-tile fallback: never leave an empty broken-image box.
    function PackageLogo({ name, avatar }) {
      const [failed, setFailed] = useState(false)
      if (avatar && !failed) return h('img', Object.assign({ className: 'dsmm-logo', src: avatar, alt: '', key: avatar,
        onError: () => setFailed(true) }, IMG_ATTRS))
      return letterTile(name)
    }
    const FAV_KEY = 'dsh-my-market:favorites'
    const FAV_EVENT = 'dsh-my-market:fav-changed'
    function getFavorites() {
      try { return JSON.parse(localStorage.getItem(FAV_KEY) || '[]') } catch { return [] }
    }
    function toggleFavorite(name) {
      try {
        const cur = getFavorites()
        const next = cur.indexOf(name) >= 0 ? cur.filter(x => x !== name) : cur.concat(name)
        localStorage.setItem(FAV_KEY, JSON.stringify(next))
        // Cross-tab: storage event fires in OTHER tabs. Same-window: CustomEvent
        // reaches other component instances (market-pro uses storage + CustomEvent).
        try { window.dispatchEvent(new CustomEvent(FAV_EVENT, { detail: name })) } catch {}
        return next.indexOf(name) >= 0
      } catch { return false }
    }
    function isFavorite(name) { return getFavorites().indexOf(name) >= 0 }
    // Subscribe a component to favorite changes from any tab / instance.
    // Returns a version counter so callers can DERIVE favorite state from it;
    // storing a local `fav` state that only updates on [p.name] misses cross-tab
    // and cross-card changes (the force re-render alone doesn't re-run that effect).
    function useFavorites() {
      const [v, force] = useState(0)
      useEffect(() => {
        const onStorage = e => { if (e.key === FAV_KEY) force(n => n + 1) }
        const onLocal = () => force(n => n + 1)
        try { window.addEventListener('storage', onStorage); window.addEventListener(FAV_EVENT, onLocal) } catch {}
        return () => { try { window.removeEventListener('storage', onStorage); window.removeEventListener(FAV_EVENT, onLocal) } catch {} }
      }, [])
      return v
    }
    // #8 local personal rating — never aggregated into a community score.
    const RATING_PREFIX = 'dsh-my-market:rating:'
    const RATING_EVENT = 'dsh-my-market:rating-changed'
    function getRating(name) {
      try {
        const v = Number(localStorage.getItem(RATING_PREFIX + name))
        return Number.isInteger(v) && v >= 1 && v <= 5 ? v : 0
      } catch { return 0 }
    }
    function setRating(name, stars) {
      try {
        if (stars <= 0) localStorage.removeItem(RATING_PREFIX + name)
        else localStorage.setItem(RATING_PREFIX + name, String(stars))
        try { window.dispatchEvent(new CustomEvent(RATING_EVENT, { detail: name })) } catch {}
      } catch {}
    }
    function useRatings() {
      const [v, force] = useState(0)
      useEffect(() => {
        const onStorage = e => { if (e.key && e.key.indexOf(RATING_PREFIX) === 0) force(n => n + 1) }
        const onLocal = () => force(n => n + 1)
        try { window.addEventListener('storage', onStorage); window.addEventListener(RATING_EVENT, onLocal) } catch {}
        return () => { try { window.removeEventListener('storage', onStorage); window.removeEventListener(RATING_EVENT, onLocal) } catch {} }
      }, [])
      return v
    }
    // #15 local operation log (last 50 entries) + diagnostic report (no secrets).
    const OPS_KEY = 'dsh-my-market:ops'
    const OPS_EVENT = 'dsh-my-market:ops-changed'
    function readOps() {
      try { const a = JSON.parse(localStorage.getItem(OPS_KEY) || '[]'); return Array.isArray(a) ? a : [] } catch { return [] }
    }
    function logOp(action, name, application, ok, error) {
      try {
        const entry = {
          time: new Date().toISOString(), action: redactSensitive(action),
          name: redactSensitive(name),
          application: redactSensitive(application), ok: !!ok,
          error: error ? redactSensitive(String(error).slice(0, 300)) : '',
        }
        localStorage.setItem(OPS_KEY, JSON.stringify(readOps().concat(entry).slice(-50)))
        try { window.dispatchEvent(new CustomEvent(OPS_EVENT, { detail: entry })) } catch {}
      } catch {}
    }
    function useOps() {
      const [v, force] = useState(0)
      useEffect(() => {
        const onStorage = e => { if (e.key === OPS_KEY) force(n => n + 1) }
        const onLocal = () => force(n => n + 1)
        try { window.addEventListener('storage', onStorage); window.addEventListener(OPS_EVENT, onLocal) } catch {}
        return () => { try { window.removeEventListener('storage', onStorage); window.removeEventListener(OPS_EVENT, onLocal) } catch {} }
      }, [])
      return v
    }
    function diagnosticReport() {
      const b = (typeof __BUILD_INFO__ !== 'undefined') ? __BUILD_INFO__ : {}
      return {
        generatedAt: new Date().toISOString(),
        plugin: 'dsh-my-market',
        version: b.version || '?', build: b.build || '', commit: b.commit || '',
        serverConfigured: !!getCatalogBase(),
        indexSourcesCount: getSources().length,
        catalogStale: !!(catalogCache && catalogCache.stale),
        catalogUpdatedAt: (catalogCache && catalogCache.updatedAt) || '',
        // Redact on export too, so older pre-fix log entries cannot leak secrets.
        ops: readOps().map(o => ({
          time: o.time, action: redactSensitive(o.action), name: redactSensitive(o.name),
          application: redactSensitive(o.application), ok: !!o.ok,
          error: redactSensitive(o.error),
        })),
      }
    }
    function copyText(text, onDone) {
      try {
        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(text).then(() => onDone(true), () => onDone(false))
          return
        }
      } catch {}
      onDone(false)
    }
    // Safe search highlight: split text into parts and render <mark> nodes.
    function HighlightText({ text, terms }) {
      const parts = searchParts(text, terms)
      return h('span', null, parts.map((seg, i) => seg.hit
        ? h('mark', { className: 'dsmm-hit', key: i }, seg.text)
        : seg.text))
    }
    // Low-key status pills shared by cards and detail view.
    function LifecyclePill({ p, t }) {
      const lc = lifecycleOf(p.pushedAt, p.updated)
      if (lc !== 'stale' && lc !== 'aging') return null
      return h('span', { className: 'dsmm-pill', title: t.lifecycleTip },
        lc === 'stale' ? t.lifecycleStale : t.lifecycleAging)
    }
    function SortBar({ sort, setSort, t, items }) {
      const opts = [['hot', 'sortHot'], ['active', 'sortActive'], ['stars', 'sortStars'],
        ['updated', 'sortUpdated'], ['compat', 'sortCompat'], ['name', 'sortName']]
      const noStars = sort === 'stars' && !(items || []).some(p => p && numOr0(p.stars) > 0)
      return h('div', null,
        h('div', { className: 'dsmm-sort' },
          h('span', { className: 'dsmm-hint', style: { margin: 0 } }, t.sortBy + ':'),
          opts.map(([k, label]) => h('button', { key: k, className: 'dsmm-sort-btn' + (sort === k ? ' on' : ''),
            title: k === 'compat' ? t.sortCompatTip : k === 'stars' ? t.sortStars : undefined,
            'aria-pressed': sort === k ? 'true' : 'false',
            onClick: () => setSort(k) }, t[label]))),
        noStars && h('p', { className: 'dsmm-hint', style: { margin: '6px 0 0' }, role: 'status' }, t.sortStarsNone))
    }
    const DAY = 86400000
    function heatScore(p, now) {
      const dl = Math.max(0, Number(p.weekly) || 0)
      const stars = Math.max(0, Number(p.stars) || 0)
      if ((!dl && !stars) || p.archived || p.disabled) return 0
      const pushed = p.pushedAt || p.updated || p.date
      const t = pushed ? Date.parse(pushed) : NaN
      if (!Number.isFinite(t)) return 0
      const base = Math.max(dl > 0 ? Math.log10(1 + dl) * 40 + Math.log10(1 + stars) * 10 : 0, Math.log10(1 + stars) * 18)
      const age = Math.max(0, (now - t) / DAY)
      return base / Math.pow(1 + age / 45, 1.2)
    }
    function sortItems(list, by) {
      const a = list.slice()
      if (by === 'name') return a.sort((x, y) => (x.name || '').localeCompare(y.name || ''))
      if (by === 'updated') return a.sort((x, y) => String(y.updated || y.pushedAt || y.date || '').localeCompare(String(x.updated || x.pushedAt || x.date || '')))
      if (by === 'stars') return a.sort((x, y) => (numOr0(y.stars) - numOr0(x.stars))
        || (numOr0(y.weekly) - numOr0(x.weekly))
        || String(y.updated || y.pushedAt || y.date || '').localeCompare(String(x.updated || x.pushedAt || x.date || ''))
        || (x.name || '').localeCompare(y.name || ''))
      if (by === 'compat') return a.sort((x, y) => (compatScore(y) - compatScore(x))
        || (numOr0(y.weekly) - numOr0(x.weekly))
        || String(y.updated || y.pushedAt || y.date || '').localeCompare(String(x.updated || x.pushedAt || x.date || ''))
        || (x.name || '').localeCompare(y.name || ''))
      if (by === 'active') {
        const now = Date.now()
        return a.sort((x, y) => (heatScore(y, now) - heatScore(x, now))
          || (numOr0(y.weekly) - numOr0(x.weekly))
          || String(y.updated || y.pushedAt || y.date || '').localeCompare(String(x.updated || x.pushedAt || x.date || ''))
          || (x.name || '').localeCompare(y.name || ''))
      }
      return a.sort((x, y) => numOr0(y.weekly) - numOr0(x.weekly))
    }
    // #15 empty-state guidance: optional clear-filters / show-all actions.
    function EmptyState({ icon, title, sub, action, onClearFilters, onShowAll, t }) {
      return h('div', { className: 'dsmm-empty' },
        h('div', { className: 'dsmm-empty-icon', 'aria-hidden': 'true' }, icon || '📦'),
        h('div', { className: 'dsmm-empty-title' }, title),
        sub && h('div', { className: 'dsmm-empty-sub' }, sub),
        action,
        (onClearFilters || onShowAll) && h('div', { className: 'dsmm-actions', style: { marginBottom: 0, justifyContent: 'center' } },
          onClearFilters && h('button', { className: 'dsmm-btn secondary', onClick: onClearFilters }, t.purposeClear),
          onShowAll && h('button', { className: 'dsmm-btn secondary', onClick: onShowAll }, t.allPlugins)))
    }
    // #15 inline × button inside a search field; clears q and resets pagination.
    function SearchClear({ value, onClear, label }) {
      if (!value) return null
      return h('button', { type: 'button', className: 'dsmm-link', 'aria-label': label, title: label,
        style: { border: 0, background: 'transparent', cursor: 'pointer', padding: '0 8px', fontSize: 16, lineHeight: 1, color: 'var(--dsw-alias-label-tertiary)' },
        onClick: onClear }, '×')
    }
    function Skeletons({ count }) {
      return h('div', { className: 'dsmm-grid' }, Array.from({ length: Math.min(count || 8, 12) }, (_, i) =>
        h('div', { className: 'dsmm-skel', key: i },
          h('div', { className: 'dsmm-skel-line w60' }),
          h('div', { className: 'dsmm-skel-line w40' }))))
    }
    // Stage-based loading progress (market-pro style): semantic phases + an
    // asymptotic percentage that never claims 100% until data actually lands.
    function StageProgress({ t }) {
      const [ms, setMs] = useState(0)
      useEffect(() => {
        const start = Date.now()
        const id = setInterval(() => setMs(Date.now() - start), 150)
        return () => clearInterval(id)
      }, [])
      let label = t.loadConnect, pct
      if (ms < 900) pct = 6 + (ms / 900) * 22
      else if (ms < 2200) { label = t.loadDownload; pct = 28 + ((ms - 900) / 1300) * 36 }
      else if (ms < 4200) { label = t.loadIndex; pct = 64 + ((ms - 2200) / 2000) * 20 }
      else { label = t.loadSlow; pct = Math.min(94, 84 + 10 * (1 - Math.exp(-(ms - 4200) / 9000))) }
      pct = Math.round(pct)
      return h('div', null,
        h('div', { className: 'dsmm-stage', role: 'status' },
          h('span', { className: 'dsmm-spinner' }),
          h('span', null, label),
          h('span', { className: 'dsmm-pct' }, pct + '%')),
        h('div', { className: 'dsmm-loadline' }, h('i', { style: { width: pct + '%' } })),
        h(Skeletons, { count: 8 }))
    }
    // market-pro pagination: nav aria-label, range播报, 页码 aria-live, 上下页按钮。
    function Pagination({ total, page, pageSize, onPage, t }) {
      const pages = Math.max(1, Math.ceil(total / pageSize))
      if (pages <= 1) return null
      const cur = Math.min(page, pages - 1)
      const start = total ? cur * pageSize + 1 : 0
      const end = Math.min((cur + 1) * pageSize, total)
      const arrow = (dir) => h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 2, 'aria-hidden': 'true' },
        h('path', { d: dir === 'prev' ? 'm15 18-6-6 6-6' : 'm9 18 6-6-6-6' }))
      return h('nav', { className: 'dsmm-pagination', 'aria-label': t.paginationLabel },
        h('button', { className: 'dsmm-pageBtn', type: 'button', disabled: cur <= 0,
          'aria-label': t.prevPage, onClick: () => onPage(cur - 1) }, arrow('prev')),
        h('span', { className: 'dsmm-pageRange' },
          t.pageRange.replace('{start}', start).replace('{end}', end).replace('{total}', total)),
        h('span', { className: 'dsmm-pageNumber', 'aria-live': 'polite' },
          t.page.replace('{page}', cur + 1).replace('{pages}', pages)),
        h('button', { className: 'dsmm-pageBtn', type: 'button', disabled: cur >= pages - 1,
          'aria-label': t.nextPage, onClick: () => onPage(cur + 1) }, arrow('next')))
    }
    function textOf(x) {
      if (typeof x === 'string') return x
      if (x && typeof x === 'object') {
        // i18n objects like {zh, en, de, ...}: pick by OUR UI language, not the
        // host's locale order. Chinese UI must prefer zh even if de/fr sort first
        // (otherwise installed official plugins show German titles).
        if (isEn()) return typeof x.en === 'string' ? x.en : (x.zh || Object.values(x).find(v => typeof v === 'string') || '')
        if (typeof x.zh === 'string' && x.zh) return x.zh
        return Object.values(x).find(v => typeof v === 'string') || (x.en || '')
      }
      return ''
    }

    // Minimal synchronous MD5 (RFC 1321) for built-in translation lookup.
    const BUILTIN_TR = {
  "e1367557233bb2c0c0ba7b258c127416": "为 DeepSeek Harness 提供 Windows 桌面自动化——通过官方 MCP 客户端桥接把 CursorTouch/Windows-MCP(截图、UI 自动化、输入、剪贴板、进程、注册表)接入 DSH。",
  "cec6251e690ecf95c550333c4747fcab": "面向 DeepSeek Harness 的 SkillPie 技能库:在插件页「发现」旁新增 Skills 标签——搜索并安装 Agent 技能、配对登录、用积分解锁付费技能、微信支付充值与会员、发布你自己的技能。",
  "525d137dc0fe8295f290d886a3e323fb": "DSH 手机 App 的移动端 API(/api/mobile/v1)与中继客户端——桌面 profile 构建版(dsh 0.2.x / 0.3.x,节点由宿主解析)。",
  "ab1aaf1da51b265df12386416ff5da1e": "用 Cheso 把你的想法、文件和研究变成演示文稿(PPT)、图片、海报、视频与动效。",
  "dd344a285eac75e79f54527ed2d1ae3f": "默认静默地驱动 Windows 窗口、按需可见:一个工具、二十一种动作(窗口、状态、点击、输入、聚焦、快照、截图、预览、获取、等待、启动、剪贴板、窗口、按键、滚动、悬停、拖拽、鼠标、序列),一个通道。",
  "7b817995da3bf7e7130b0ed249e1b98e": "面向 DeepSeek Harness 的 SSH 远程工作区:跨主机并行项目、远程文件浏览与编辑、递归搜索、终端、Git diff,以及绑定工作区的 Agent 工具,可远程编辑、构建与测试。可选 IDE 布局。",
  "a1cdd429164666d1318f1a12ca47b1bc": "面向 DeepSeek Harness 的联合网页搜索(由 dsh-free-search 更名而来):免费免密钥引擎 + 众多专业付费搜索 API——68 个可用引擎,覆盖免费免密钥/免费增值/付费三档(Bing/DuckDuckGo/360/Degoog/微信/头条/SearXNG 多实例……)。",
  "5b3f09e4fd95822b62073a0950772a5e": "面向 DeepSeek Harness 0.1.5 系列的权限闸门:单一自足、确定性优先、失败即拒绝的闸门,覆盖 P0 硬拒绝→P1 会话授权→P2 静态规则(允许/拒绝)链→P3 可选 LLM 语义分类器→P4 询问。",
  "0d090237f717d921647f4a2c768f9f87": "一个让 DeepSeek Harness 更清爽的插件:阅读视图 + 消息轨道 + 智能历史加载,适用于 Harness 0.1.0-0.2.1(所有 rc)。",
  "ce02cd91120bbd1cd685629ebe3bcef2": "面向 DeepSeek Harness 的 MCP 连接器:连接企业、金融、法律、专利与研究数据的市场。管理授权、搜索工具、排查 MCP 连接问题。支持 OAuth、API 密钥与 HTTP/stdio。",
  "123eb0fd8d762420c75667a6ffd4dab9": "面向 DeepSeek Harness 的免费网页搜索:36 个内置引擎(18 个免密钥 + 18 个需密钥)外加 10 个可选扩展引擎(brave、outcrawl、tinyfish、jina、baidu、kimi、aliyun、openai、gemini、claude),具备自动路由、回退、工具箱模式与网页设置界面。",
  "dffc14e4dfac7766da12c61c778d5830": "面向 DeepSeek Harness 的预设医生:自动检测损坏的 agent 预设(旧格式、包改名、配置键失效)并按当前 0.1.7+ 语法机械修复,带备份、原子写入与幂等。还会校验预设提示词。",
  "1fa3a34237cb8d756deb09bde73eccc4": "面向 DeepSeek Harness 的可组合、基于视图的上下文:可插拔的来源与策略,开箱即用的分层记忆与自演进技能。",
  "74e1ce3b2e50092b0e43261e4cdc2502": "Windows x64、Linux x64 和 macOS arm64/x64 上 DSH 的原生文件与 PTC 工具;仅 Windows 提供可选的 Bash 载荷与宿主 PowerShell 集成。",
  "78b45f023dd051cc05740746b90571f7": "基于 P2P、端到端加密的远程访问,可从网页和手机客户端访问 DeepSeek Harness、CodeX、Claude Code、Pi 等工作区。",
  "5a2a998f3e4564487ebaaac6e936e600": "为 DSH 网页界面提供 Wallpaper Engine 壁纸:把你本地的 Wallpaper Engine 壁纸渲染在聊天背后——Scene 和 Web 通过内置 WebWallGL 引擎实时渲染,Video 直接播放——带 iOS 风格液态玻璃、可调模糊/遮罩/亮度。",
  "69655da6cb519e21aa36639c53244a12": "DS Bot:为 DeepSeek Harness 提供一组长期存在的 Bot,包含主 Bot、Bot 间消息与群聊。",
  "193f196df811e7608e25d669c8caf8d3": "把类似 ChatGPT 的图片生成能力带到 DeepSeek Harness——Gemini、OpenAI、Seedream、DashScope、本地 ComfyUI 等。",
  "dd9b59345ec6378af0f701d43736c1b7": "修复因桌面客户端 Chromium cookie 存储中 dsh-auth-* cookie 堆积导致的「桌面欢迎:Web 认证失败」(HTTP 431)启动故障(每次启动随机端口、约 70 条溢出 16KB 头部上限)。报告残留条目。",
  "7153c5472c21b85b89619e47352aa77e": "面向 DeepSeek Harness 的补丁式文件编辑:一个 apply_patch 工具,接受 git/unified diff(默认)和 Codex apply_patch 语法(可选),全有或全无的应用、写前读意图校验、感知沙箱的删除/移动。",
  "7682748422044ca73dfa8980d94b277c": "面向 DeepSeek Harness 的媒体证据透镜 + 提供方路由:media_read_video / media_read_audio / media_read_image 把本地媒体转成结构化证据(时间线/转录/区域)。构建在两个可选同伴插件之上。",
  "73ec04a0329897d003ab91091631df5b": "DSH × Univer 集成,内置协作网关与查看器:内联预览、实时浮动的 Worktree 窗口,以及 DeepSeek Harness 中的会话结束审查动作。",
  "5408cdf741dd0f6249810125de02d828": "面向 DeepSeek Harness 的 AgentTeams:多 Agent 团队协作(队长、成员、带依赖的任务、消息),由自然语言驱动,网页界面带树形监控器。",
  "6132a7edaa4d2efdb6add571b19b42bd": "面向 DeepSeek Harness 的 Windows 电脑操作:MCP stdio 服务器 + PowerShell UIA 后端,通过 @deepseek-ai/dsh-mcp-client 桥接进 DSH。读取/操作真实 Windows 桌面应用(UI Automation 树、截图、键入、OCR、窗口管理)。",
  "201fb1782e8afac88fd1be0ed6127085": "为 DeepSeek Harness(dsh)网页界面提供 Claude Code Desktop 主题——视觉与交互全面改造。",
  "47146fe214991af2f7e8674936956199": "面向 DSH 的大任务看板:五个区域(概念→需求→计划→执行→完成),SQLite 作为分配权威,从 .agents/plans 导入计划,通过 progressAnchor 获取实时会话子进度。只读监控视图,不是监视器。",
  "09bb3bc86d5b35d50c14d4b478b87511": "面向 DeepSeek Harness Agent、会话与工具的交互式终端界面。",
  "e776945b397e36be634238d780a04918": "Deep View:在任意 DeepSeek Harness 聊天中提供交互式视图(图表、表格、输入、答案)。",
  "2a44e3639002112e4ea13825b3dac80b": "面向 DeepSeek Harness 的 Claude Code agent 预设。",
  "b204fc21867dcee8e4d0873498715b2c": "面向 Archify 架构图技能的可选 DeepSeek Harness 纯技能 bundle。",
  "da9ae0a3259036b5ad5d7498c057ee45": "DSH 网页界面的方向键导航:上/下切换当前工作区内的会话,左/右切换工作区。",
  "d6b182145c5b044bad2a99d8aad02de9": "在 DeepSeek Harness 中使用 ChatGPT 与 Codex 订阅,支持 OAuth、多账号配额、网页搜索、连接器、图片、草图板、语音、手机远程控制,以及 Mac 上的 Skydive。",
  "34e38bc9190680e00babd76161af32a1": "为 DeepSeek Harness 接入 Google Antigravity(agy CLI)模型——把 Gemini/Claude/GPT-OSS 订阅流式接入 DSH,带思考、工具活动、token 用量和界面内 Google OAuth 登录。",
  "698acd535bcd98fdd881d2c105f934c2": "面向 DeepSeek Harness(DSH)的多提供方订阅中枢与 agent 运行时增强。",
  "7b2c0869afd115aa77b63bd72189a654": "捆绑 BrowserSkill 技能与按需 bsk CLI 安装的 DeepSeek Harness 插件。",
  "b1c5a7da10cc56d3ed482af99a39a75f": "面向 DeepSeek Harness 的可审计记忆:带信任状态、逐字证据与可度量召回。纯 Markdown,零服务器,零向量嵌入。",
  "0b8852740a8d1ade2f0923cfa2cc09ce": "面向编码 Agent 的最强免费网页搜索插件。为没有原生网页访问能力的模型提供插件式网页搜索、X 搜索与页面抓取。开箱免费:无需注册、无需 API 密钥(Firecrawl 免密钥,每月 1000 免费额度)。",
  "7216e889412e6a5db6a0a6717ba49647": "Reflect2Evolve 记忆插件:分层 L1/L2/L3 记忆、反思加权价值回传、跨任务策略归纳、技能固化,以及面向 OpenClaw、Hermes Agent 和 DeepSeek Harness 的三级检索。",
  "f5e97f10fbca7e5cf1e9194c5fa0c3bc": "面向 DeepSeek Harness 的可视化多 Agent 工作流画布——并行子 Agent、条件分支、可控重试循环、Lead 闸门与侧栏零 token 运行摘要。",
  "0104dd53520b0f823da79d9fd65ff2b5": "Hive 集群的统一入口:init、roles、sync、run、tasks、board、commit、stats、doctor 和 plan,路由到四个工具。",
  "dd14255fe0810d842cceb4cca5d8dba8": "DeepSeek Harness 右侧栏中的设计工作台:观看网页/应用/小程序/海报在带设备框架的画布上生成,点击元素或用画笔标注即可发送到聊天,打开已有 HTML 页面或项目,微调……",
  "bf313117d59be7d315767e85568dd95d": "面向 DeepSeek Harness 的 AnySearch 网页搜索与抓取提供方及高级工具。",
  "9f21cf54e2b3fd5f26c79015e73a2d86": "面向 DSH 的 dota2.ai:独立回放审查页、DSH 宿主模型 Agent、教练工具与技能。",
  "a7187a3532cf6946a18086022e795e71": "一个 DSH 模型池汇总你所有免费额度:合并所有本地已登录的 WorkBuddy 账号并自动故障转移,扫码/网页登录 22 家厂商,聚合 77 家外部厂商密钥,外加用量面板、模型路由、本地 OpenAI 兼容网关……",
  "d2114a7dd45805403e36e0460a18388b": "把视频转成可引用的分镜图:每个镜头一帧,单元格尺寸随剪辑密度变化(1/1 … 1/8),按行打包成尽可能少的图片,带模型可引用的时间戳索引和可覆盖的层级映射。",
  "ed60f3503c01a65b3599ca6dd4957295": "面向 DeepSeek Harness 的 GenUI:在助手回复中内联渲染交互式图表、表单、计算器、仪表盘和迷你应用,操作可回流给模型。",
  "a65f8a600521fd8ec21b641a26073272": "面向 DeepSeek Harness 的可视化对话地图:无限白板,每个会话是一张卡片——拖拽排列、双击原地开始聊天、连线创建带注入上下文的新会话。为 ADHD 友好的空间记忆而构建。",
  "1cbe471eb032dda56a1a3d13e1257595": "DeepSeek Harness 插件:仅在无人值守工作运行时保持机器唤醒(Agent 回合、后台任务、手动压缩;可选 30 分钟/2 小时保持),播放完成/失败/提问提示音(可自定义及工作时段音效),重试……",
  "06a09c94aff188d2082c9c530cf73205": "面向 DeepSeek Harness 的侧栏浏览器,带导航、结构化引用与 dsh_browser_* 工具。浏览器工具需要宿主提供的可控侧栏。外部 Chrome、Edge 或独立 Electron 窗口需显式选择加入;自动模式……",
  "f45e11972cefb962865cb4bbf424450a": "面向 DeepSeek Harness 插件的静态能力披露:能力、注入提示词、安装脚本与来源,每项都带 file:line 证据。陈述事实,不作安全裁决。",
  "0faa9fc814f6e2308c63404030d3a783": "DeepSeek Harness 网页插件:增加选区标注、就地翻译、通过官方实验性 sidechat 插件实现侧栏提问,以及默认浏览器打开链接。选中文本会随你下一条消息一起带走,来源保留其……",
  "dc9e24b7ddc33c0d18241d07c122518e": "通过 stdio 与官方 Antigravity ACP 服务器通信的 DeepSeek Harness 宿主 bundle(Agent Client Protocol v1)。",
  "d20b9a37d1c78dc01066c1eb3a6a1e6c": "面向 DeepSeek Harness 的 Deep PTC:确认、暂停与取消任务,用证据核验结果,探索交互卡片,协调 Deep Group Agent。原生会话面板、项目规则、深度休眠、虚拟 DSH 与 20 个按需技能。",
  "8f6b43fbec033e065e1ef1343b9eb556": "StrataGate 为 DeepSeek Harness 提供六层、随时间衰减的记忆,持久事件与关系沉淀到知识图谱。最近的对话保持鲜活,旧的淡化为摘要而非遗忘。可从其他 AI 导入记忆……",
  "1c01b813664a80e2b386135233cde928": "面向 DeepSeek Harness 的 Magic Context——elvisw 分支:可逆上下文回收、带外历史记录、m[0]/m[1] 基线、插件自有语料中的项目记忆,以及压缩接缝。",
  "faf30e66ebf134bed1a945e40ddbfbd1": "面向 DeepSeek Harness 的带内置治理的记忆插件。",
  "f43718f2fc67a21715ef28eedf924afa": "面向 DeepSeek Harness(DSH)的记忆中枢:人工批准的长期记忆,本地优先搜索、提案/批准工作流、引用与日志。轻量宿主适配——所有逻辑在 agent-memory-hub 核心;也作为独立 MCP 服务器/CLI 提供。",
  "956606fc25bc65f3ec774ce21c1cea7f": "面向 DeepSeek Harness 的 Mem0 长期记忆:托管平台、自托管服务器或本地 SQLite 存储(无需 Python),带可视化设置页、自动召回/捕获、可编辑记忆摘要、token 预算与每周记忆清理。",
  "29688c02aaf40f94d780423fcf54bf83": "面向 DeepSeek Harness 的跨会话记忆:本地 SQLite 存储配人工可编辑的 Markdown 镜像,四路召回(关键词、向量、BM25、实体图谱),空闲时 autoDream 整合,以及网页记忆面板。12 个模型工具、一个 MCP 服务器、一个 HTTP……",
  "8b7ba86b8abbfa100ce09bfaf06bfa12": "面向 DeepSeek Harness Agent 的作用域受限、有界、需批准的长期记忆。",
  "e83f489c05632cd5f6b798ce3a69983c": "面向 dsh Agent 的持久项目记忆:把索引文档(PDF/Markdown/文本)与代码符号索引到每工作区可搜索的存储,带引用来源召回,并让经验条目(问题→解决方案)按需可搜索。",
  "470fcce2bba388baa0c899c93aeca5d9": "面向 dsh 的 CREMATOR:三层上下文管理——模型引导的可逆剪枝(T1)、零调用的时间顺序折叠(T2)、缓存前缀摘要回退(T3)。",
  "02589b6a7d26d78974f6f84fc2bf8cf8": "面向 DeepSeek Harness 的分层长期记忆:提示词只看到稳定索引,全文一次查找即得。双时态事实、严格作用域隔离、仅验证后注入。可与 dsh-panel-dock 配合把此卡片停靠在对话旁。",
  "1d42aebf88844edb5c8c77da6d855222": "dsh-plugin:面向 dsh 的质量优先话题记忆——一个话题保留起始问题、结论、影响与依赖,而非过程;本地优先、git 追踪的 OKF bundle,有预算、无 LLM 的注入。",
  "9430eabf713fc1bec7ef67236be1348b": "面向 DeepSeek Harness 的层级式 Claude Code 风格持久记忆:用户 + 项目(git 共享)作用域、会话启动自动注入、MEMORY.md 索引守卫。纯文件,零依赖。",
  "5dcd479faddd7eac1b977c7db3fa5c15": "连续性宿主核心,默认关闭引用折叠影子、有界原始检索,以及 DSH 折叠/会话适配器。",
  "33f6e7b6729c68d9327633e4ccf82128": "面向 DeepSeek Harness 的代码库记忆 MCP 桥接插件:知识图谱代码搜索、片段、架构、调用路径追踪,以及自动启动的图谱可视化界面。",
  "32554d605fe897064a5ce0dc968bdd8a": "上下文与记忆",
  "a7db117b4da35a298183479213e91f1e": "面向 DeepSeek Harness 0.3.0 的多会话控制台:在面板内创建原生会话、并排运行带 Agent 图谱的面板、高峰/低谷成本徽章、压缩警告、面板内预览与交接协议。",
  "5e2cb0f95014e6f66697a421a4aee563": "面向 DeepSeek Harness 的 Quill:内联输入补全、草稿改写、后续建议与历史补全。",
  "f7b040889ea48972813efb319e66007c": "DSH Web 中的 Hive 看板与 queen 模式:限定在会话仓库范围内的对话视图,通过 DSH shell 接缝提供允许列表内的任务卡动作。",
  "56d61b8660129772d6cde9407a38b4ba": "面向 DeepSeek Harness 的任务池、调度器、后台工作器、机器验收与网页仪表盘。",
  "9214d8a0829f760ba9cf828dd899137b": "面向 DeepSeek Harness 的 Telegram 会话、话题、模型控制与审批。",
  "a657a66beef66cc7ec2135db0e1745ad": "面向 DSH 网页界面的待办面板:停靠为右栏或浮在聊天上,内置番茄钟、今天/更多分组与独立的全部项目标签。",
  "1378a85d82d7fba34ace707ab724611e": "发送前用 AI 生成的技术细节增强你的提示词——外加实时任务计划,带实时跟踪、加权进度与任务依赖,面向 DeepSeek Harness。",
  "d24865c252268ebab2ad6583d44b42fb": "dsh-decision-engine:面向 DeepSeek Harness 的判断层——在主模型行动前,一个小而便宜的决策模型判断每次调用:允许、升级、改路由到更便宜的模型或跳过。插件提供免费决策模型,全新安装即可用……",
  "7bdd2de56f854d582382751782e0b752": "Expert Orchestrator——面向 DeepSeek Harness(dsh)的多 Agent 编排 agent 预设:分诊→PM 规划→通过合并名册(summon_expert)委派实现给领域专家,原生计划树与共享任务,分层交付闸门……",
  "d444fa8e619d3fd4c81e54a337b4af4d": "增加 /swarm 命令与实时集群面板:协调者把任务拆分给具名工作 Agent,它们在一个共享提及板上协作。",
  "aec44535a3883584445f35c725ea00c5": "DSH 网页插件:给任意会话加颜色标记,在侧栏显示为小标签,从对话头部选取。标记存储在宿主端,因此一台设备上选的颜色在其他所有设备可见——包括局域网和隧道。",
  "5839364f36d6443a6c393506e032d21a": "DSH 网页插件:面向 DeepSeek Harness 的页内任务通知——增强或柔和状态提示、对话左上角可折叠堆叠、答复按钮、后台标签页提醒,以及页面隐藏时也播放的 WebAudio 提示音……",
  "35bb9c11882e875be5e3c918397905cb": "面向 DeepSeek Harness 的任务契约与完成认证层。",
  "89a6f06357d8545045e9a352305637fb": "面向 DeepSeek Harness 的可视化看板:Gitea 和 GitHub 支持的任务、工作流列,以及每个任务专用的 Agent 会话。",
  "73015ecba0f4f12bb5a49cdd0796137a": "效率工具",
  "406c126d8fe80ceef5cf4aaa81a2ec45": "面向官方 DeepSeek Harness MCP 客户端的 MCP 管理控制台:/mcp 命令带健康诊断、管理器原生状态与通过官方设置进行的 config.servers 增删改查、OAuth 动作、走官方管线的工具试用控制台、凭证……",
  "14625cf23f8f133e8bc7ab562c7daa1b": "通过 Streamable HTTP 管理自定义 MCP 服务器:在设置中添加、编辑、测试、启用、禁用、重启与移除服务器。",
  "12e01a135c1e40e727aaef36f886d618": "面向 DeepSeek Harness 的社区连接器枢纽;非 DeepSeek 官方产品。",
  "d00c1733b443f8cb4be9621b2f890c49": "面向 DeepSeek Harness 的 Telegram 控制面板——工作区共享群组,每个会话一个论坛话题。",
  "14df5dffc979278c348a6e47f75ec7f5": "在 DSH 内打开 DeepSeek Chat,并把对话导入为 DSH 会话。",
  "d8023e382c554792de0d6bedb5505a6f": "在 DeepSeek Harness 中使用 draw.io 图表:AI 在侧栏的实时画布上绘图,你也可以手工编辑,带版本与撤销。",
  "e42d070dcb9cdd0786b7a274553309a7": "DSH 插件:导入 DBeaver 已保存的连接(含已存密码),通过九个 MCP 工具跨 SQLite、PostgreSQL、MySQL、Oracle 与 openGauss 查询——被每个 DSH profile 和任意其他 MCP 客户端共享,默认只读……",
  "0c7a12fce02ca6163b20c1e9bbfa293f": "DeepSeek Harness 插件:连接自托管的 Magpie 网关,每个上游所有者一条真实提供方路由(在原版 DSH 上显示分组的模型选择器)、自动多行故障转移、只读用量卡片、模型可见性、默认思考强度与每会话快速……",
  "499b8a3df7558fca7178ad10578fc0b5": "面向 DeepSeek Harness 的桥接插件,提供完整的 local-shell-mcp 工具面与每会话实时工作区。",
  "f3dfe47ad759ceb9c5a2e80c3cb5c87b": "让 Codex 与 Antigravity 专注规划和代码审查,而 DeepSeek Harness 在你的 Git 仓库中直接处理繁重的编码与测试循环——节省 65%–75% 的宿主模型成本,零轮询等待,每项目权限控制,交付验证……",
  "11b9d88ccd702ef7a189691bd3171a46": "面向 DeepSeek Harness 及其他 AI Agent 的 Garmin Connect 插件与 MCP 服务器,使用官方个人 API 与安全的浏览器 MFA。",
  "68ee5b0d6ca1610c0e6be893b046933d": "面向 DeepSeek Harness 的 OOMOL Connector 集成:通过渐进式 MCP 发现连接应用并调用 Actions。",
  "c4133f791b924c07772bc3ba55117b20": "面向 51 家俄罗斯/中国商店(综合市场、PC 硬件、12 家连锁超市、6 家 DIY、4 家药店、5 家数字/游戏店、图书、美妆、分类信息及 Cian)的只读 MCP 服务器与比价——123 个工具、6 个提示词与 53 个面向 DeepSeek 的 Agent 技能。",
  "a17297604e30d52a366914a57f878e3d": "把这台 DeepSeek Harness 暴露为 MCP 服务器:创建工作区与会话、在 Git worktree 中隔离会话、驱动 DSH Agent、编辑文件、运行命令(前台与后台)、分叉/重命名/改模型/归档/固定会话、运行斜杠命令及……",
  "240832f342641e7a830aea490e7997a5": "把一个音频链接变成可演奏的钢琴谱:五线谱、简谱、MusicXML、MIDI。一个编曲配三种调。",
  "1f50ac61a2fb2c818a2aaf3a774bcfa0": "面向 DeepSeek Harness(dsh)的精选、已验证 MCP 服务器 bundle:一次安装即带来演示、记忆、文件系统、GitHub、Playwright 与远程 HTTP MCP 服务器,带连通性验证器与 CI 检查。",
  "8b8a6a13c2d480051b7916d4c87bff19": "把 Tripo Studio 的远程 MCP 服务器连接到 DSH(MCP,不是 Tripo API):一个回环 OAuth token 桥接加一次 ctx.mcpManager 注册,让 Agent 在你的 Studio 订阅额度上获得 39 个 mcp__tripo__* 工具。",
  "ab0f7f5296fd94e8f9809b208795615b": "MCP 与连接器",
  "b195da3fcc75cb08b30840ae2553f4cb": "把 DeepSeek Harness 侧栏变成一个整洁的工作区:美观的名称、每行图标与颜色、紧凑顶栏,以及真正永久的聊天和项目删除。",
  "34197f7b4e389b7704b2cca607ccfc7c": "插件面板的统一所有者:对话旁可停靠的右栏加受管理的左栈。可与 dsh-ustc-quota、dsh-loci、dsh-codex-advisor 等卡片插件配合。",
  "02f0e18db1965495477e660bec5e0837": "2-4 个真实聊天,完全用键盘重新排列、保存为命名布局,并按哪个面板需要你来快速跳转。",
  "1e00f263af62086e7137176c2e323811": "面向 DeepSeek Harness 的图片生成:一个 generate_image 工具,带可插拔提供方——FAL 队列、任意 OpenAI 兼容图片 API,或无需 API 密钥的 ChatGPT/Grok 订阅。图片内联显示在对话中,模型接收……",
  "6330dfd0534beaa0fe37e600ef75515f": "dsh 插件:持久的全机器 LLM 用量账本,带 markdown /llm-stats 报告与侧栏用量面板(趋势折线图、模型环形图、每模型缓存命中条、暗色主题增亮层)。",
  "26cb8c8d8f618b92e037195c802b904a": "从 DeepSeek Harness 读取 IMAP 邮件、监听新消息,并发送经过审阅、可选附件的 multipart HTML 回复。",
  "9430104ac8a4c60be5dca9f6ec9bad20": "面向 DSH 的 AI Prison:十个治理工具封装 aiprison CLI(levels、status、watchdog status、demo、drill、inspect、verify、repair-tail、watchdog bridge、版本可见性),外加 L0–L5 矩阵面板、审计链状态及各层……",
  "37858981b33271b4f517ceb63cb88c99": "预检、发布与测试 DeepSeek Harness 插件:检查文件夹或任意 GitHub 仓库、等待 npm 真正提供该版本,并保持市场索引诚实。",
  "1daf8c1027f42825923bd20928b3891a": "面向 DeepSeek Harness 的 ThoughtDAG:把当前 DSH 会话变成无限画布上可编辑的思维图。来源、发布与问题:github.com/chenxiachan/thoughtdag",
  "b411de98d35f4cc1a42ee19220bb0e16": "面向 DeepSeek Harness 的本地 AOSP Android 虚拟机:以最高 60 fps 预览已 root 的 APK、自动化 UIAutomator 流程,并为每个 Agent 提供隔离的虚拟机。",
  "2613357fb9e8baa615946b8df9353e0f": "面向 DeepSeek Harness 的 VS Code(Code OSS)风格 Git 源代码管理侧栏。",
  "c4bccbcdac839a2740b3a6b1fe733d75": "面向 DeepSeek Harness 的工作区与会话界面:侧栏、最近记录、项目文件夹、分区、输入补全与历史(两者都启用时让位给 dsh-composer-predictions 插件)、主题、设置工作台与移动布局。",
  "77733ad7b84053849feeb984f36b2963": "面向 DeepSeek Harness 的思维导图插件:工作目录中的一个纯 markdown 文件就是思维导图;聊天逐步编辑它,右侧面板实时跟随。",
  "5db9e9ab2d9c100dd828586dc0237064": "在 DeepSeek Harness 会话首次请求前查看它注入的一切——提示词段落、运行时上下文、技能、工具模式与工作区规则——带可打开每项来源的内容浏览器、跨会话注入趋势……",
  "4ba7f713bb32a9fd85277e6ef4647323": "从设置页界面把 chat.deepseek.com 的对话导入为可恢复的 DeepSeek Harness 会话。",
  "77681ed37288c4727ae1ed77c4982f00": "在 DeepSeek Harness 中拖拽重新排列左侧栏面板条目(插件、市场、日程及任何插件添加的面板)。顺序跨重启保持,适用于任意界面语言。",
  "5e1a63fa2fd742326355f20f3fc10422": "调整 DeepSeek Harness 整体外观与行为的开关,不只是少数界面——每个都可独立使用,随外壳成长还会增加:八主题极简画廊、侧栏面板折叠、重载/重启按钮……",
  "9ccf7b3ec4b267a65843e7256b383aa9": "面向 dsh-TUI 的右侧收件箱侧栏:按工作区分组的运行中、未读与最近会话。",
  "0d0643ba463266786c11778901afa57c": "面向 DeepSeek Harness 内置右侧栏浏览器的 Agent 控制:快照引用、点击/输入/悬停/按键/选择/滚动、整页截图、shadow DOM、每会话标签页,加上查询域读取与变更 diff,让长页面保持低成本。",
  "36b78e90f7d23f66b8a7298498efdee5": "查看一段对话喂给模型什么、你的规则排除了什么,以及点一下会改变什么。",
  "c05389a42c958147d42071eb3d01dec1": "界面与体验",
  "c85e3910318cec135aa4788ed3e23675": "dsh-skill-mcp-panel:从 DSH 网页侧栏以及统一的 dsh-panel CLI 管理技能与 MCP 服务器。",
  "01469f61b1bbbbf31f2e80a3d0933d05": "面向 DeepSeek Harness 与 DSH Go 的 Android APK 逆向工程技能:在手机(proot Ubuntu)或 PC 上解码、打补丁、重打包、签名与验证 APK。",
  "4020c6206c3ca94e1d0c9b7712e61acc": "面向 DeepSeek Harness 的华秋 PCB 初始布局技能,作为独立 DSH 技能插件提供。",
  "e2d89904e3d3672937463d8cc93b4db2": "DeepSeek Harness 插件:来自 baoyu-design 的 claude-slides 技能。Agent 把可编辑的幻灯片写成文件,并在本地幻灯片编辑器中打开。",
  "063cc0cd4adba8a006e241b8bfc88736": "DeepSeek Harness 插件:来自 baoyu-design 的 claude-design-system 技能。Agent 把设计系统(token、排版、组件、资源)写成文件,并在本地设计系统页面打开。",
  "9e11d0a95aee21dda77f3566a367d8a5": "DeepSeek Harness 插件:来自 baoyu-design 的 claude-data 技能。Agent 把数据驱动的仪表盘写成文件,并在本地仪表盘编辑器打开。",
  "c082f2b1eec0e561c50c38e83940318a": "DeepSeek Harness 插件:来自 baoyu-design 的 claude-design 技能。Agent 把画板画布写成文件,并在本地画布编辑器打开。",
  "760dfa21fb326724327478f3849f5979": "DeepSeek Harness 插件:来自 baoyu-design 的 claude-motion 技能。Agent 用代码逐场景编写简短动画影片,在本地 Motion 播放器播放并导出 MP4 或 GIF。",
  "fab3b0328cf68b3f44e195ba66eafb94": "dsh 网页界面技能中心:浏览/搜索所有本地技能、按技能/分组切换、安装时审计(隐藏字符、管道到 shell)、带 commit 固定的 GitHub 市场、本地编辑检测、跨 Agent 导入、可恢复回收站。",
  "408919e3f231ad95074b10c7e95fc084": "DeepSeek Harness 插件:来自 baoyu-design 的 claude-whiteboard 技能。Agent 在白板上排布图表、流程、想法地图与计划,在本地白板编辑器中打开,可移动、绘制与评论。",
  "5c07fcd493878be7998e55743904e282": "DeepSeek Harness 技能与 MCP 分组管理器:技能分组、过滤模型技能目录、切换 MCP 服务器、居中管理对话框。",
  "857cf3a5a4b63a55f8010d719d9a5dfb": "DeepSeek Harness 插件:baoyu-design 插件的共性——侧栏的 Artifacts 页面,以及来自其编辑器的评论回传到 Agent。",
  "ba0626f2db8a87a886ed487c74869a07": "面向 DSH 的技能驾驶舱:应用级导航中的一个页面(官方 sidebar.panellist 席位,order 5),列出这台机器实际暴露的每个技能(全部六种技能根类型,不只是 ~/.dsh/skills),解释技能为何不可见(dropped:* / 缺失……)。",
  "75a6bf421161c5bec9b7417ab7ea98df": "通用 DSH 技能适配器——通过 CLI 一条命令或 DSH 网页面板几次点击,把任意 git SKILL.md 仓库注册为 DSH 技能。",
  "6db7722781bf40a7d1bc6afd7550ddb6": "在一个插件中管理 DeepSeek Harness 技能:通过 git 仓库分发(安装、更新、贡献、合并),并从输入框或插件页把每个技能切换为开/仅用户/关。",
  "4f252761806568f24d37c12f96da54fa": "面向 DeepSeek Harness 的技能管理器:带触发钩子的主动技能激活、GitHub 源同步与设置管理界面。",
  "c85212ee5defee775edcd507c1cc616f": "技能管理",
  "a6bd8d4f10de28f79d32a5642e13d132": "在不削减模型智能的前提下降低 token 成本——一个 DeepSeek Harness(dsh)bundle 插件:结构感知压缩 + TOON 风格无损编码优先 + 可逆溢写到磁盘 + 实时仪表盘。",
  "9a9fde23c7d8b2d79cf31afd5c871bb3": "一个免费池,把你所有符合条件的官方免费 API 额度汇到一个密钥后,自动替你领取每日签到积分,用一个 OpenAI 兼容地址汇聚模型来源,含 44 个内置来源加自定义端点。适用于 DeepSeek Harness(dsh)及其他 OpenAI……",
  "495c82e667c1d813ef64cbdf6e4b77f5": "DSH Agent 控制中心:在一个设置页中编辑 AGENTS.md(带备份)、工具清单、会话、真实 token 用量、Agent 元数据、诊断与模板。",
  "7c9f1b2cf4e3ca1b7e86b93655175b11": "面向 DeepSeek Harness 的 ChatGPT OAuth 与 Codex 模型。",
  "635fd42c8d76a5c858c9c91bf5158d11": "DeepSeek Harness 桥接插件:在内置 pi-ai 目录赶上之前,在 zai-coding-cn 路由上暴露最新的智谱/Z.AI 编程计划模型(如 glm-5.3)。",
  "45d26171571835e36688121f742a3936": "面向 DeepSeek Harness 0.3.0-rc.3 的自定义 Claude 提供方支持。",
  "bd5c99b576984be49627f8895235c363": "消除日常 DSH 工作的摩擦:预测下一条消息、一个只读顾问模型每隔 N 步审阅主模型,以及不进入模型上下文的侧栏旁问。",
  "0affebb909807cafbd0ef365f413f006": "面向 DeepSeek Harness 的 token 用量:从 DSH 自身会话日志统计每个会话的 token,按天、模型、工作区与会话维度。",
  "85a66ed96d02de47e8ef863ee01d61fd": "dsh 插件:同步 pi.dev 内置提供方,把受支持的官方同步厂商(OpenCode Go、Z.AI)拆分为按协议划分的托管自定义提供方。",
  "8740299f166e7ae9e738676d019dd263": "共享库,让 DSH 插件一致地描述提供方、模型与思考强度设置,并共享模型列表与选择器菜单;由依赖它的插件自动安装。",
  "0e2d62891fe8c99fe2fb1c330c4b051d": "在 DeepSeek Harness 中用 ChatGPT 登录,并用你的 ChatGPT 订阅提供模型。",
  "1b1b9ba31e5d6f977c35f887df3326ba": "面向 DeepSeek Harness 的网页搜索与检索设置:DeepSeek Search API、Messages、八种搜索后端、本地 HTTP 与 DeepSeek Fetch API。",
  "7829ec4ad22877a4620faee87bb260fc": "在 GenKaKu 网络上使用点对点推理。",
  "311e05de074d46156df538df373cda7a": "DeepSeek Harness token 用量仪表盘:缓存与未缓存 token、估算人民币成本、热力图与来自本地会话日志的账号归属。",
  "90a62d22bbf5985a9b3ce20a3385c181": "在 GenKaKu 网络上分享本机的 Ollama 模型。",
  "f15db82c26d87880d358f92f8080be0a": "面向 DeepSeek Harness 的剩余时间、token 预算与参考成本估算,本地校准,无需单独的模型调用。",
  "7a3457f3e8375bf3217c96673f49812f": "在输入框中显示当前对话模型的提供方余额或剩余额度。",
  "45689981cf2956110290a5b5acdbc96f": "模型与 token",
  "bbf44ed7b13365ed315b929221aac399": "面向 DeepSeek Harness 网页界面的 Git 胶囊:会话头部显示分支与工作区变更、带分支/标签检出的提交图,以及右侧栏逐文件 diff 审阅。",
  "d5f6c64b188ab63815705917684c29d8": "DSH 原生 Tower:任务规划、worktree 隔离、审查把关的合并,以及人工拥有的 Tower 模式。",
  "f6f09486f19013a3d7bb04616f9d3af5": "面向 DSH 网页界面的 Agent 优先任务看板:宿主权威的任务账本,带 taskboard_* Agent 工具、项目(=工作区)认领边界、每任务模型执行(可选复用现有会话)、可选的每任务 git-worktree 隔离(专用……)。",
  "7016a75f1540ab8b98595b7a8bbab2f3": "面向 DeepSeek Harness 的排队消息增强器:把排队消息变成后台子 Agent 通道,安全时在当前分支继续、会冲突时在独立分支,然后自动合并回去。",
  "a92567a8b0b90cd009abad4e93b89270": "为 DSH 网页界面增加 Worktree 视图:按 Git worktree 分组会话,同时保持 DSH 为唯一真相来源。",
  "bc93229d1ca24e47e8a8cbd6772714ce": "导入缺陷表格(Excel/CSV)或文字描述,让当前会话的 AI 在隔离的本地 Git worktree 中修复每个缺陷,把所有修复收集到一个本地 bug 修复分支,遇问暂停,解决冲突,然后合并到选定的……",
  "3645bae6579a8bc351d6778082bd9342": "无锁 MVCC/OCC + 因果部分回滚 + Git Worktree 隔离 + 深度=2 的层级委派 + TypeScript AST 契约验证,用于 DeepSeek Harness 中的高并发多 Agent 集群。",
  "2be385632589e7c15fa3b9bf30eff387": "面向 DeepSeek Harness 的 Git 工作台:右侧栏 Git 工作区,带整文件并排 diff、按块暂存、提交、历史、分支、stash 与同步。",
  "f537b44f4bc5345be3372a62fd44bde9": "Worktree 服务替换:从链接 worktree 内部创建的新检出也落到主检出的池中。",
  "934cea8fcb6f35acda7828e6afb9fb9d": "面向 DeepSeek Harness 的 Git 状态徽章:输入框一行小标签与侧栏会话行操作图标,每次安装即生效——无需补丁和手动步骤。基于 SSE 的事件驱动新鲜度。",
  "0514a098f72f46beb287aa9346b7c9c3": "通过停靠在自带工作区浏览器之上,为 DeepSeek Harness 侧栏增加仓库、时间与标签分组、worktree 聚合、状态标签页、工作区图标与会话标签:自带包保持启用,插件从不注册服务……",
  "e248994835f9f0208a8850cfc90f89a7": "把根 Agent 变成大副:规划工作,把每个独立片段交给自己的 git worktree 中的船员子 Agent,然后验证并报告结果。",
  "f7a210593d95e3128ed4b9c7658d3ca4": "DeepSeek Harness 完整的 Git worktree 支持:任务作用域的隔离 worktree、每仓库清单、工作区注册、带回主分支、直接提交与持久状态。参考:Qoder / Codex / Claude Code worktree。",
  "86266ed5c8944555bee80d63f6039d45": "在 DeepSeek Harness 网页界面中使用 worktree、diff、pull request 与 issue 引用——现以四个可独立切换的功能插件交付。",
  "c8bd4efab96e5923a9be628e2a5151e1": "一个项目 ROADMAP.md 里程碑与任务的看板:任意 git worktree 中的 Agent 认领、备注与提交任务;人工批准或反馈。",
  "597123fa4f92dd44862711c8c125e3dd": "面向 DeepSeek Harness 的评分把关 Agent Teams 工作流。",
  "34a9e9021313a9df4bcb3cfe4da17977": "在 DeepSeek Harness 内部调优插件:工具执行、文件工具、沙箱与凭证保护,以及聊天界面修复,每项都对照真实会话数据检验。",
  "f2064880c27ed25356f19b849d3bc46e": "面向 DeepSeek Harness 的 Git worktree 插件:创建任务分支、把 worktree 注册为 DSH 工作区,并打开隔离会话。",
  "fc748c32903375512424b9a4d07ae421": "面向 DeepSeek Harness 的 Git worktree 感知工作区浏览器:项目分区、按仓库分组的 worktree 与自动工作区同步。",
  "4059cbfb5c48b77b5f7235c5c3dd8cd2": "面向 DeepSeek Harness 的一键 git worktree 启动器:拨动输入框分支标签旁的开关,会话即在一个全新 worktree 中继续,空闲 worktree 自动清理。",
  "f27f9080d9aad73c40b0138acb6eaca1": "面向 dsh 的 Git-worktree 会话:在输入框工作区选择器旁选择「在主检出上工作」、已有链接 worktree 或「新 worktree」。选择 worktree 会在新会话首条消息时把工作目录移入其中……",
  "965b826f67ceb7915ca191c674589f5d": "DeepSeek Harness git 开发工作台:把 git 上下文(分支、状态、worktree、stash、最近提交)捕获到每个会话,会话开始时询问在哪个分支/worktree 开发,并通过……切换分支/创建与管理 worktree。",
  "d715bb7cedbb4ff397b36532a8bca3f2": "Git 与工作区",
  "f1b18e32e4ece1e74aa3adfc4e7fd4ba": "DSH Playwright MCP 桥接,内置离线依赖、会话作用域标签页、系统 Chrome、按需后台工具、空闲清理,以及带窗口仪表盘的离线 Chrome 扩展。",
  "cb3b6041b57bb5e930fd8931bc8f688f": "dsh 与 DSH Browser Control 浏览器扩展之间的本地 WebSocket 桥接,提供面向模型的 browser_* 工具与设置管理的开关。",
  "4f4172dde3c9dea486843de5d2be2eae": "一个由 Agent 拥有的 Chromium 侧车镜像到 DeepSeek Harness 右栏:Agent 驱动它,你可以观看并接管鼠标,登录状态跨重启保留。",
  "9a0e4f7c384e5407e445a6c244927992": "浏览器桥接:经过认证的 WebSocket 传输、页面控制、截图与开发者工具,通过用户的浏览器扩展。",
  "e211fe223ee08f73ef9b22565e1dd582": "面向 DeepSeek Harness 的(DSH)软件工程师工作流编排器与只读工作流监控器。",
  "d3a4fd916156a7e270206bb7436b1126": "内置交互式浏览器侧栏、@ 元素/区域视觉引用、实时错误诊断,以及面向 DSH Agent 的 27 个 Playwright 驱动的浏览器工具。",
  "519358a9a1857a326fbf57ba43833896": "面向 DeepSeek Harness 的浏览器自动化:Playwright 驱动的打开/点击/输入/截图/求值工具,让 Agent 驱动真实网页。",
  "596f1525498ff1c787f43372a8c7b8aa": "一个 DeepSeek Harness bundle,把个性化记忆、归档管理、浏览器 MCP 连接、用量统计与带回滚的最新消息编辑组合在一起,每个都是可独立切换的组件。",
  "88e7691df93140a82efe49db5ebd1a29": "一个供 Agent 使用的真实 Chrome 或 Edge,镜像在侧栏中,你可以观看并接管。每个会话一个浏览器,各自保留登录。",
  "4d42a709de7279f6324f7506c0916468": "浏览器 MCP 组件:通过 stdio 连接本地 Playwright MCP 服务器,让 Agent 驱动浏览器。",
  "956519617a25845ff9315effaabfd27b": "浏览器标签页、元素标注与 MCP/CLI 优先的桌面应用控制,面向 DeepSeek Harness。",
  "53e70696d498c2ff53a9c61dd1f54827": "一个 DeepSeek Harness 插件,给每个会话一个隔离的 Playwright 浏览器,并让 Agent 把同一窗口交给用户进行登录。",
  "c3ac585023476a9879a3df11abe11af4": "面向 DeepSeek Harness 的 Playwright/CDP 网页抓取提供方:在真实浏览器中渲染页面、去噪(Readability + DOMPurify)并返回 markdown。",
  "56705a133a2c969872af49d322e6a3db": "面向 DeepSeek Harness 的浏览器自动化,一个插件搞定:在真实页面中填表、抓取列表、跨标签工作,使用你已有的登录。运行在可见窗口,最小化时保持安静;原生对话框被挂起而非确认……",
  "39f3678f6938c905c6ac1d59ad3a0067": "面向 DSH 右侧栏浏览器的原生 Agent 控制:管理标签页,通过其 Electron guest 读取、点击、输入、滚动、运行 JavaScript 并截图真实页面。",
  "d6b14865c4d804da7310da3f96fe3867": "面向 DSH 的小红书笔记发布工具包:通过本地 Chrome + opencli Browser Bridge 驱动创作者平台,生成封面卡、上传图片、填写标题/正文、添加话题、通过 xhs-publish-btn 组件发布、保存草稿……",
  "4679ad7793dc5502739d6d5e3ad34883": "给每个顶层 DeepSeek Harness 会话一个隔离的 Playwright 浏览器上下文,带来自 Playwright MCP 的浏览器自动化工具。",
  "9dbdf0d9eaf2bbe8e1a2fba4c9309fda": "自动发现 .agents/mcp.json 中声明的项目级 MCP 服务器,按 Agent 会话挂载它们,并在网页界面显示会话 MCP 清单面板。",
  "41d815b057ec35d2b541daf4d9bb9bee": "你的 DeepSeek Harness Agent 之手——带原生权限模型的自主浏览器操作。基于无障碍引用的页面快照让纯文本模型无需视觉或 CSS 选择器猜测即可导航、行动与测试。",
  "eb6c55890740dcd206a59911678603bb": "面向 DeepSeek Harness 的语义化、多标签 Playwright 浏览器自动化。",
  "177d4b4cef3fc832f11e30b2399660c2": "面向 DeepSeek Harness 与 QA Surface 的会话作用域 Playwright 浏览器运行时。",
  "57b7256c7d649d104c1cc465ad018e7f": "面向 DSH 的浏览器录制工具:通过 CDP 附加到已打开的浏览器窗口(例如带调试端口的 Playwright MCP 浏览器)或启动有头浏览器,在用户引导的会话中记录真实点击、输入、导航与网络请求……",
  "4f05cd4501160563b4222520fa1de6ca": "浏览器自动化",
  "18fe93d22abe8ec07c8fb7bf0c3df953": "DSH 边缘办公——dsh-univer-office(DreamNum)的可编辑 Univer 侧栏分支,以细粒度里程碑从 0.0.0 发布。",
  "60d44de9ed6fafa7ec098dbff86e695b": "用量统计组件:侧栏仪表盘显示真实会话 token 用量——汇总指标、热力图、每日趋势与每模型环形图。",
  "36cda915e77c711ff62f906b4c81a711": "从 Markdown 大纲生成原生可编辑的学术 PowerPoint:31 种页型引擎、三层质量闸门(内容、布局 R01-R16、渲染检查)、原生公式、动画、演讲备注 DOCX 导出、数据直连图表与模板槽……",
  "f6783fc9e505156919f76f33891d920c": "DeepSeek Harness 插件:通过 Gemini API 或本地 Antigravity CLI 提供多模态工具(图片/音频/视频/文档理解、转录、图片生成)。",
  "0f9c6ae9657191f079fc3d41b6c83650": "面向 DeepSeek Harness(dsh)、Claude Code(MCP)和 pi 的学习助手扩展:为你的 Agent 提供 DeepTutor 辅导——深度讲解、自测题、学习路径、个人知识库搜索(RAG)、笔记归档,以及任意其他 DeepTutor CLI……",
  "4597ae582107f86380655b0c79bba817": "学术论文图表制作规则:根据文字宽度计算印刷字号、验证导出像素,并选择与信息匹配的图表类型。",
  "c8eb7cfb67b7f3d2c3c1cee68056bacc": "影视工作台——从左侧栏面板跨 TMDB、IMDb 与豆瓣搜索影视作品。",
  "51eb8cec234fc3e89f34087980897667": "图表",
  "7cf6b1f7d80cd6f63a9f27590ec0c56f": "面向 DeepSeek Harness 的会话级超级 Agent:监视 GitHub 仓库,在有事要做时唤醒会话。凭证永不接触模型。",
  "1aed11a381e2006c36c2b1e62a8e6e71": "面向 DeepSeek Harness 的安全、可恢复对话管理器:把对话删除到插件自有的回收站而非丢失,连同其工作区槽位与父关系一起恢复,删除前备份到 ZIP,导出为 Markdown、HT……",
  "387d80456f17fd4f5a6a48716989431f": "一个 DeepSeek Harness 插件,为每个工作区或单个会话绑定独立的 DeepSeek API 密钥,让一个密钥的开销只留在你选择的会话上。",
  "3c2734062dc0efb5e5715e51d7316a79": "面向 DeepSeek Harness 会话的跨设备同步:会话存储的专用 git 镜像、append-only 三方合并(保留双方 + 分叉冲突解决)、/sync 命令、sync_pull/sync_push/sync_status 工具与可配置自动推拉……",
  "b792225b755107140c73b32f01afad02": "面向 DeepSeek Harness 的确定性会话证据报告:/transcript 从规范会话日志写出带样式的单文件 HTML / Markdown / JSON 报告,/stats 打印终端统计卡,/archive 写出每会话 ZIP。",
  "98bd4f47ca51730ee42334f54fe5792c": "面向 DeepSeek Harness 的独立 OpenTelemetry GenAI 可观测性插件。",
  "e48b3fb093ec49c849dd0e4c836d75ab": "从 DSH 网页侧栏删除会话:在会话行菜单增加「删除」动作,带风险同意对话框,把会话日志、工作区记账与实时会话状态送入系统回收站(或直接移除),选择加入时隔离……",
  "f76bef7411c2b40acc2195ce3e9152f5": "像本地会话一样运行的 SSH 远程开发:注册一台主机后,插件自行安装远程 DSH 运行时,把远程工作区与会话镜像到侧栏,并通过一条隧道路由远程终端、文件和开发服务器。",
  "eb555ca999f3f8e6d8669ee7a0fc1e59": "面向 DeepSeek Harness 的 Session Watcher:看守长时间运行的 Agent 会话并及时交接,无需重写上下文。",
  "84657fce02dfc61de0f22853ed5bb6bd": "面向 DeepSeek Harness 的确定性跨会话记录检索:面向模型的 `recall` 工具用显式作用域控制搜索过去的会话日志。",
  "56833f278b3dd18fe7e96eda534b7dd3": "面向 DeepSeek Harness 的 Langfuse 可观测性:OpenTelemetry 追踪、压缩、反馈评分与分叉谱系。",
  "edc18d7365d5817727841b08367fd966": "会话管理",
  "a2b0ff82fbbcc1a9a52df0b4c14c9248": "面向 DeepSeek Harness 的跨会话长期记忆:空闲会话被提取并整合到可搜索的、基于文件的记忆工作区,然后通过带引用追踪的提示词注入召回,带设置页、侧栏状态入口……",
  "6fb5dd6011a651547241ea7a0f0fa82b": "面向席位团队的悬浮团队面板:lead → 一级 Agent → 其子 Agent,一键打开任意成员会话,每行显示其 Agent 模式;侧栏页面按最近活动优先列出当前树的子 Agent,并可停止或删除……",
};
    function md5hex(str) {
      var K=[],X=[],i,j;
      for(i=0;i<64;i++)K[i]=Math.floor(Math.abs(Math.sin(i+1))*4294967296);
      function add32(a,b){return (a+b)&0xffffffff}
      function cmn(q,a,b,x,s,t){a=add32(add32(a,q),add32(x,t));return add32((a<<s)|(a>>>(32-s)),b)}
      function ff(a,b,c,d,x,s,t){return cmn((b&c)|((~b)&d),a,b,x,s,t)}
      function gg(a,b,c,d,x,s,t){return cmn((b&d)|(c&(~d)),a,b,x,s,t)}
      function hh(a,b,c,d,x,s,t){return cmn(b^c^d,a,b,x,s,t)}
      function ii(a,b,c,d,x,s,t){return cmn(c^(b|(~d)),a,b,x,s,t)}
      function md5cycle(x,k){var a=x[0],b=x[1],c=x[2],d=x[3];
        a=ff(a,b,c,d,k[0],7,-680876936);d=ff(d,a,b,c,k[1],12,-389564586);c=ff(c,d,a,b,k[2],17,606105819);b=ff(b,c,d,a,k[3],22,-1044525330);
        a=ff(a,b,c,d,k[4],7,-176418897);d=ff(d,a,b,c,k[5],12,1200080426);c=ff(c,d,a,b,k[6],17,-1473231341);b=ff(b,c,d,a,k[7],22,-45705983);
        a=ff(a,b,c,d,k[8],7,1770035416);d=ff(d,a,b,c,k[9],12,-1958414417);c=ff(c,d,a,b,k[10],17,-42063);b=ff(b,c,d,a,k[11],22,-1990404162);
        a=ff(a,b,c,d,k[12],7,1804603682);d=ff(d,a,b,c,k[13],12,-40341101);c=ff(c,d,a,b,k[14],17,-1502002290);b=ff(b,c,d,a,k[15],22,1236535329);
        a=gg(a,b,c,d,k[1],5,-165796510);d=gg(d,a,b,c,k[6],9,-1069501632);c=gg(c,d,a,b,k[11],14,643717713);b=gg(b,c,d,a,k[0],20,-373897302);
        a=gg(a,b,c,d,k[5],5,-701558691);d=gg(d,a,b,c,k[10],9,38016083);c=gg(c,d,a,b,k[15],14,-660478335);b=gg(b,c,d,a,k[4],20,-405537848);
        a=gg(a,b,c,d,k[9],5,568446438);d=gg(d,a,b,c,k[14],9,-1019803690);c=gg(c,d,a,b,k[3],14,-187363961);b=gg(b,c,d,a,k[8],20,1163531501);
        a=gg(a,b,c,d,k[13],5,-1444681467);d=gg(d,a,b,c,k[2],9,-51403784);c=gg(c,d,a,b,k[7],14,1735328473);b=gg(b,c,d,a,k[12],20,-1926607734);
        a=hh(a,b,c,d,k[5],4,-378558);d=hh(d,a,b,c,k[8],11,-2022574463);c=hh(c,d,a,b,k[11],16,1839030562);b=hh(b,c,d,a,k[14],23,-35309556);
        a=hh(a,b,c,d,k[1],4,-1530992060);d=hh(d,a,b,c,k[4],11,1272893353);c=hh(c,d,a,b,k[7],16,-155497632);b=hh(b,c,d,a,k[10],23,-1094730640);
        a=hh(a,b,c,d,k[13],4,681279174);d=hh(d,a,b,c,k[0],11,-358537222);c=hh(c,d,a,b,k[3],16,-722521979);b=hh(b,c,d,a,k[6],23,76029189);
        a=hh(a,b,c,d,k[9],4,-640364487);d=hh(d,a,b,c,k[12],11,-421815835);c=hh(c,d,a,b,k[15],16,530742520);b=hh(b,c,d,a,k[2],23,-995338651);
        a=ii(a,b,c,d,k[0],6,-198630844);d=ii(d,a,b,c,k[7],10,1126891415);c=ii(c,d,a,b,k[14],15,-1416354905);b=ii(b,c,d,a,k[5],21,-57434055);
        a=ii(a,b,c,d,k[12],6,1700485571);d=ii(d,a,b,c,k[3],10,-1894986606);c=ii(c,d,a,b,k[10],15,-1051523);b=ii(b,c,d,a,k[1],21,-2054922799);
        a=ii(a,b,c,d,k[8],6,1873313359);d=ii(d,a,b,c,k[15],10,-30611744);c=ii(c,d,a,b,k[6],15,-1560198380);b=ii(b,c,d,a,k[13],21,1309151649);
        a=ii(a,b,c,d,k[4],6,-145523070);d=ii(d,a,b,c,k[11],10,-1120210379);c=ii(c,d,a,b,k[2],15,718787259);b=ii(b,c,d,a,k[9],21,-343485551);
        x[0]=add32(a,x[0]);x[1]=add32(b,x[1]);x[2]=add32(c,x[2]);x[3]=add32(d,x[3])}
      function md5blk(s){var blks=[],i;for(i=0;i<64;i+=4)blks[i>>2]=s.charCodeAt(i)+(s.charCodeAt(i+1)<<8)+(s.charCodeAt(i+2)<<16)+(s.charCodeAt(i+3)<<24);return blks}
      function md51(s){var n=s.length,state=[1732584193,-271733879,-1732584194,271733878],i;
        for(i=64;i<=n;i+=64)md5cycle(state,md5blk(s.substring(i-64,i)));
        s=s.substring(i-64);var tail=[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0],j;
        for(j=0;j<s.length;j++)tail[j>>2]|=s.charCodeAt(j)<<((j%4)*8);
        tail[j>>2]|=0x80<<((j%4)*8);if(j>=56){md5cycle(state,tail);tail=[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]}
        tail[14]=n*8;md5cycle(state,tail);return state}
      function rhex(n){var s='',j=0,h='0123456789abcdef';for(;j<4;j++)s+=h.charAt((n>>>(j*8+4))&15)+h.charAt((n>>>(j*8))&15);return s}
      var x=md51(unescape(encodeURIComponent(str))),out='';for(i=0;i<x.length;i++)out+=rhex(x[i]);return out;
    }

    // Translation order: 1) built-in bundled cache (instant, offline, zero quota)
    // 2) optional server /translate  3) direct MyMemory. Chinese UI only.
    function htmlUnescape(s) {
      if (typeof s !== 'string' || s.indexOf('&') < 0) return s
      const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }
      return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, ent) => {
        const k = ent.toLowerCase()
        if (k.charAt(0) === '#') {
          const n = parseInt(k.charAt(1) === 'x' ? k.slice(2) : k.slice(1), k.charAt(1) === 'x' ? 16 : 10)
          return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m
        }
        return Object.prototype.hasOwnProperty.call(named, k) ? named[k] : m
      })
    }
    function looksEnglish(s) {
      if (typeof s !== 'string' || !/[A-Za-z]{3}/.test(s)) return false
      const zh = (s.match(/[\u4e00-\u9fff]/g) || []).length
      if (!zh) return true
      const en = (s.match(/[A-Za-z]/g) || []).length
      const words = (s.match(/\b[A-Za-z]{3,}\b/g) || []).length
      return en > zh * 2 && words >= 4
    }
    async function translateText(s) {
      if (!looksEnglish(s)) return s
      if (TR_CACHE[s] !== undefined) return TR_CACHE[s]
      if (TR_INFLIGHT.has(s)) return TR_INFLIGHT.get(s)
      const p = doTranslate(s).finally(() => { TR_INFLIGHT.delete(s) })
      TR_INFLIGHT.set(s, p)
      return p
    }
    async function doTranslate(s) {
      const short = s.slice(0, 500)
      // 0) built-in bundled translation (md5 of source, offline & quota-free)
      const bi = BUILTIN_TR[md5hex(short)]
      if (bi && !looksEnglish(bi)) { TR_CACHE[s] = bi; return bi }
      // 1) server-side proxy (cached, multi-source, no client-side quota)
      const server = getCatalogBase()
      if (server) {
        const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null
        const timer = ctl ? setTimeout(() => ctl.abort(), 8000) : null
        try {
          const r = await fetch(server.replace(/\/$/, '') + '/translate?q=' + encodeURIComponent(short),
            { signal: ctl ? ctl.signal : undefined, headers: { accept: 'application/json' } })
          if (r.ok) {
            const j = await r.json()
            const val = typeof j?.text === 'string' ? htmlUnescape(j.text) : ''
            if (val && !looksEnglish(val)) {
              TR_CACHE[s] = val
              return val
            }
          }
        } catch {}
        finally { if (timer) clearTimeout(timer) }
      }
      // 2) direct MyMemory fallback (may be quota-limited)
      try {
        const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(short)}&langpair=en|zh-CN`
        const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null
        const timer = ctl ? setTimeout(() => ctl.abort(), 8000) : null
        try {
          const r = await fetch(url, { signal: ctl ? ctl.signal : undefined })
          const j = await r.json()
          const out = j?.responseData?.translatedText
          const val = (typeof out === 'string' && out && !/^MYMEMORY WARNING/i.test(out)) ? htmlUnescape(out) : s
          // Never cache a failed/fallback result — that would freeze a quota error forever.
          if (val !== s && !looksEnglish(val)) TR_CACHE[s] = val
          return val
        } finally { if (timer) clearTimeout(timer) }
      } catch { return s }
    }
    async function translateMany(arr) {
      return Promise.all(arr.map(translateText))
    }

    // Renders any text, auto-translating English to Chinese on the zh UI.
    // Used everywhere English may appear: cards, installed list, detail.
    function AutoText({ text, className, title }) {
      const original = typeof text === 'string' ? text : ''
      const [out, setOut] = useState(original)
      useEffect(() => {
        setOut(original)
        if (!isEn() && looksEnglish(original)) {
          let alive = true
          translateText(original).then(v => { if (alive) setOut(v) })
          return () => { alive = false }
        }
      }, [original])
      return h('span', { className, title: title || out }, out)
    }

    // Per-factory random prefix so HMR's two DOM trees never share clamp ids.
    const CLAMP_PREFIX = 'dsmm-clamp-' + Math.random().toString(36).slice(2, 8) + '-'
    let clampSeq = 0
    // ClampText: measure real overflow; only then make it focusable with a full-text
    // tooltip (native title). Avoids noisy title on every card (market-pro approach).
    function ClampText({ text, className, lines = 2 }) {
      const ref = useRef(null)
      const [meta] = useState(() => ({ id: CLAMP_PREFIX + (++clampSeq), node: null }))
      const [clipped, setClipped] = useState(false)
      useEffect(() => {
        // The精简 host runtime may not backfill object DOM refs; prefer ref.current,
        // then the callback ref, then the stable id as a last resort.
        const el = ref.current || meta.node
          || ((typeof document !== 'undefined' && typeof document?.getElementById === 'function') ? document.getElementById(meta.id) : null)
        if (!el) return
        const check = () => {
          const overH = el.scrollHeight - el.clientHeight > 2
          const overW = el.scrollWidth - el.clientWidth > 2
          setClipped(overH || overW)
        }
        check()
        const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(check) : null
        if (ro) ro.observe(el)
        return () => { if (ro) ro.disconnect() }
      }, [text])
      return h('div', {
        id: meta.id, 'data-dsmm-clamp': meta.id,
        ref: node => { ref.current = node; meta.node = node },
        className: (className || '') + ' dsmm-clamp',
        style: { display: '-webkit-box', WebkitLineClamp: lines, WebkitBoxOrient: 'vertical', overflow: 'hidden' },
        tabIndex: clipped ? 0 : void 0,
        title: clipped ? (typeof text === 'string' ? text : '') : void 0,
      }, text)
    }

    // ---- shared: fetch a batch of npm objects for a text query ----
    async function fetchNpm(text, size, from) {
      const qs = `text=${encodeURIComponent(text)}&size=${size}` + (from ? `&from=${from}` : '')
      const url = `${SEARCH}?${qs}`
      // 10s timeout + one bounded backoff retry for 429/5xx only; other errors surface.
      for (let attempt = 0; attempt < 2; attempt++) {
        const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null
        let timedOut = false
        const timer = ctl ? setTimeout(() => { timedOut = true; ctl.abort() }, NPM_TIMEOUT_MS) : null
        let retryable = false
        try {
          const res = await fetch(url, { signal: ctl ? ctl.signal : undefined, headers: { accept: 'application/json' } })
          if ((res.status === 429 || res.status >= 500) && attempt === 0) {
            retryable = true
            try { if (res.body && res.body.cancel) res.body.cancel() } catch {}
          } else {
            if (!res.ok) throw new Error('HTTP ' + res.status)
            const data = await res.json()
            return Array.isArray(data.objects) ? data.objects : []
          }
        } catch (ex) {
          if (timedOut) throw new Error('npm request timed out')
          throw ex
        } finally { if (timer) clearTimeout(timer) }
        if (retryable) await sleep(700 + Math.floor(Math.random() * 300))
      }
      throw new Error('HTTP 429/5xx after retry')
    }
    function ghAvatar(repoUrl) {
      const m = String(repoUrl || '').match(/github\.com[\/:]([^\/]+)\//i)
      return m && /^[A-Za-z0-9_.-]+$/.test(m[1]) ? `https://github.com/${m[1]}.png?size=80` : ''
    }
    function mapObj(o) {
      const p = (o && o.package) || {}, links = p.links || {}
      if (typeof p.name !== 'string' || !p.name.trim()) return null
      return {
        name: p.name.trim(), version: p.version || '',
        description: String(p.description || '').slice(0, 300),
        weekly: (o.downloads && o.downloads.weekly) || 0,
        npmUrl: safeUrl(links.npm) || `https://www.npmjs.com/package/${p.name.trim()}`,
        avatar: ghAvatar(links.repository) || ghAvatar(p.repository?.url),
        updated: p.date || '',
      }
    }
    // Client-side DSH-ecosystem filter, mirroring the Host tool's isDshRelated.
    // npm's search total is full-text noise, so filter by package name / keywords / description.
    function isDshRelated(p) {
      const name = String(p.name || '').toLowerCase()
      const short = name.split('/').pop() || name
      const blob = `${p.name || ''} ${p.description || ''}`.toLowerCase()
      if (short.startsWith('dsh-') || short === 'dsh') return true
      if (/deepseek[ -]harness|\bdsh\b|dsh-plugin|cordis/.test(blob)) return true
      return false
    }
    function InstallBtn({ name, t, onInstall }) {
      // Confirmation + progress are handled centrally by MarketPanel.installPlugin.
      return h('button', { className: 'dsmm-install-btn', onClick: () => onInstall(name) },
        '+ ' + t.install)
    }

    function PluginCard({ p, t, onDetail, onInstall, hot, source, installed, highlight }) {
      const favVersion = useFavorites()  // re-renders on any favorite change
      void favVersion                    // keep the subscription meaningful
      useRatings()                       // re-renders on any local rating change
      const fav = isFavorite(p.name)     // derive from localStorage on every render
      const myRate = getRating(p.name)
      const vi = verifiedInfoOf(p)
      const pk = primaryPurposeOf(p)
      const pkLabel = pk ? purposeLabel(pk, isEn()) : ''
      const terms = Array.isArray(highlight) ? highlight : []
      const titleText = p.name
      const [desc, setDesc] = useState(p.description || '')
      useEffect(() => {
        const original = p.description || ''
        setDesc(original)
        let alive = true
        // Chinese UI: translate English one-line descriptions in the background.
        if (!isEn() && looksEnglish(original)) {
          translateText(original).then(zh => { if (alive && zh && zh !== original) setDesc(zh) })
        }
        return () => { alive = false }
      }, [p.name, p.description])
      const secondaryMeta = ['· ' + formatCompactCount(p.weekly) + ' ' + t.weeklyShort,
        p.license ? t.openSource : '', source || ''].filter(Boolean).join(' · ')
      return h('div', { className: 'dsmm-feat', key: p.name },
        // head: logo + vertical identity (name / package id) + star
        h('div', { className: 'dsmm-feat-head' },
          h(PackageLogo, { name: p.name, avatar: p.avatar }),
          h('div', { className: 'dsmm-feat-ident' },
            h('span', { className: 'dsmm-feat-name', title: p.name },
              terms.length ? h(HighlightText, { text: titleText, terms }) : titleText),
            // No duplicate package-id row when the title already shows p.name;
            // category is displayed in the meta pill below.
            null),
          h('button', { className: 'dsmm-star' + (fav ? ' on' : ''), title: fav ? t.unfavorite : t.favorite,
            onClick: () => toggleFavorite(p.name) }, fav ? '★' : '☆')),
        // meta (#4): primary category pill + low-key status pills; downloads /
        // open-source / source share one low-contrast plain-text line below.
        h('div', { className: 'dsmm-feat-meta' },
          hot && h('span', { className: 'dsmm-pill' }, t.hot),
          h('span', { className: 'dsmm-badge' }, p.category || (isEn() ? 'Plugin' : '插件')),
          pkLabel && h('span', { className: 'dsmm-pill', title: t.purposeBadge }, pkLabel),
          vi.verified
            ? h('span', { className: 'dsmm-pill', title: verifiedTipText(vi, t) }, t.verifiedBadge)
            : vi.audit && h('span', { className: 'dsmm-pill', title: t.auditOnlyTip }, t.auditOnlyBadge),
          h(LifecyclePill, { p, t }),
          myRate > 0 && h('span', { className: 'dsmm-pill', title: t.myRatingTip }, '★ ' + myRate + '/5'),
          h('span', { className: 'dsmm-dl' }, secondaryMeta)),
        // description (2-line clamp, focusable tooltip only when actually clipped)
        desc && (terms.length
          ? h('p', { className: 'dsmm-feat-desc' }, h(HighlightText, { text: desc, terms }))
          : h(ClampText, { text: desc, className: 'dsmm-feat-desc', lines: 2 })),
        // foot: detail + repo + install
        h('div', { className: 'dsmm-feat-foot' },
          h('button', { className: 'dsmm-link', type: 'button', style: { border: 0, background: 'transparent', padding: 0, font: 'inherit' },
            onClick: () => onDetail(p.name) }, t.detail),
          safeUrl(p.npmUrl) && h('a', { className: 'dsmm-link', href: safeUrl(p.npmUrl), target: '_blank', rel: 'noreferrer' }, t.open),
          h('span', { className: 'dsmm-spacer' }),
          installed
            ? h('span', { className: 'dsmm-installed', title: t.viewInstalled }, '✓ ' + t.installed)
            : (onInstall && h(InstallBtn, { name: p.name, t, onInstall })))
      )
    }
    // Minimal, safe markdown-to-elements: no raw HTML, just styled text lines.
    function Markdown({ source, zh }) {
      if (!source) return h('div', { className: 'dsmd-readme' }, h('p', { className: 'p' }, '—'))
      const tr = (s) => (zh && zh[s]) ? zh[s] : s
      const lines = source.split(/\r?\n/)
      const nodes = []
      let inCode = false
      for (let i = 0; i < lines.length; i++) {
        const raw = lines[i]
        const line = raw.replace(/\r$/, '')
        if (/^\s*```/.test(line)) { inCode = !inCode; continue }
        if (inCode) {
          nodes.push(h('div', { className: 'p', key: 'c' + i, style: { whiteSpace: 'pre-wrap', fontFamily: 'monospace', opacity: .85 } }, line))
          continue
        }
        const img = line.match(/^!\[([^\]]*)\]\(([^)\s]+)/)
        if (img) { nodes.push(h('div', { className: 'imgcap', key: i }, '🖼 ' + (img[1] || 'image'))); continue }
        const h1 = line.match(/^#\s+(.*)$/), h2 = line.match(/^##\s+(.*)$/), h3 = line.match(/^###\s+(.*)$/)
        if (h1 || h2 || h3) {
          const cls = h1 ? 'h h1' : h2 ? 'h h2' : 'h h3'
          const head = (h1 || h2 || h3)[1]
          nodes.push(h('div', { className: cls, key: i }, tr(head))); continue
        }
        const li = line.match(/^\s*(?:[-*+]|\d+\.)\s+(.*)$/)
        if (li) { nodes.push(h('div', { className: 'li', key: i }, '• ' + tr(li[1]))); continue }
        if (/^\s*\|/.test(line)) continue // skip tables to keep it clean
        if (!line.trim()) continue
        // inline code only (no HTML injection); strip markdown links to label
        const text = line.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\*\*/g, '').replace(/`/g, '')
        nodes.push(h('div', { className: 'p', key: i }, tr(text)))
      }
      return h('div', { className: 'dsmd-readme' }, nodes.slice(0, 400))
    }

    function DetailView({ detail, detailLoading, t, onBack, onInstall, installed }) {
      useRatings()  // subscribe to local rating changes
      const [copied, setCopied] = useState('')
      if (detailLoading) return h('div', { className: 'dsmm-detail-page' },
        h('div', { className: 'dsmm-actions dsmm-sticky-bar' }, h('button', { className: 'dsmm-btn secondary', onClick: onBack }, '← ' + t.back)),
        h('div', { className: 'dsmm-empty' }, t.searching + '…'))
      if (!detail) return null
      if (detail.error) return h('div', { className: 'dsmm-detail' },
        h('div', { className: 'dsmm-actions dsmm-sticky-bar' }, h('button', { className: 'dsmm-btn secondary', onClick: onBack }, '← ' + t.back)),
        h('div', { className: 'dsmm-err' }, detail.error))
      const vi = verifiedInfoOf(detail)
      const pk = primaryPurposeOf(detail)
      const pkLabel = pk ? purposeLabel(pk, isEn()) : ''
      const myRate = getRating(detail.name)
      const pinCmd = `dsh plugin install ${detail.name}@${detail.version || '<version>'}`
      // Only an installed bundle's `update === 'git'` proves a git source;
      // npm repository.url (git+https://...) is metadata, not an install spec.
      const isGit = detail.update === 'git'
      return h('div', { className: 'dsmm-detail-page' },
        h('div', { className: 'dsmm-actions dsmm-sticky-bar' }, h('button', { className: 'dsmm-btn secondary', onClick: onBack }, '← ' + t.back)),
        // Detail header — same calm settings-card material as plugin cards (#1)
        h('div', { className: 'dsmm-cover' },
          h('div', { className: 'dsmm-cover-title' },
            h(PackageLogo, { name: detail.name, avatar: detail.avatar }),
            h('span', null, detail.name))),
        // Head: name + description + install button
        h('div', { className: 'dsmd-head' },
          h('div', { className: 'dsmd-head-main' },
            h('h2', { className: 'dsmd-name' }, detail.name, h('span', { className: 'dsmm-ver' }, '@' + detail.version)),
            h('p', { className: 'dsmd-sub' }, h(AutoText, { text: detail.ghDesc || detail.description || '' })),
            h('div', { className: 'dsmd-tags' },
              pkLabel && h('span', { className: 'dsmm-pill', title: t.purposeBadge }, pkLabel),
              vi.verified
                ? h('span', { className: 'dsmm-pill', title: verifiedTipText(vi, t) }, t.verifiedBadge)
                : vi.audit
                  ? h('span', { className: 'dsmm-pill', title: t.auditOnlyTip }, t.auditOnlyBadge)
                  : h('span', { className: 'dsmm-pill', title: t.unverifiedTip }, t.unverifiedBadge),
              h(LifecyclePill, { p: detail, t }),
              myRate > 0 && h('span', { className: 'dsmm-pill', title: t.myRatingTip }, '★ ' + myRate + '/5')),
            detail.keywords && detail.keywords.length
              ? h('div', { className: 'dsmd-tags' }, Array.from(new Set(detail.keywords)).map(k => h('span', { className: 'dsmd-tag', key: k }, h(AutoText, { text: k }))))
              : null),
          installed
            ? h('span', { className: 'dsmm-installed', title: t.viewInstalled }, '✓ ' + t.installed)
            : (onInstall && detail.name && h(InstallBtn, { name: detail.name, t, onInstall }))),
        // Facts grid
        h('div', { className: 'dsmd-facts' },
          h('div', { className: 'dsmd-fact' }, h('b', null, t.license), h('span', null, detail.license || '—')),
          detail.node && h('div', { className: 'dsmd-fact' }, h('b', null, 'Node'), h('span', null, detail.node)),
          safeUrl(detail.homepage) && h('div', { className: 'dsmd-fact' }, h('b', null, t.homepage || '主页'),
            h('span', null, h('a', { className: 'dsmm-link', href: safeUrl(detail.homepage), target: '_blank', rel: 'noreferrer' }, safeUrl(detail.homepage).replace(/^https?:\/\//, '').slice(0, 32) + ' ↗'))),
          h('div', { className: 'dsmd-fact' }, h('b', null, 'npm'),
            h('span', null, h('a', { className: 'dsmm-link', href: `https://www.npmjs.com/package/${detail.name}`, target: '_blank', rel: 'noreferrer' }, t.open)))),
        // #1 verification basis / audit note (honest "未验证" when absent)
        h('div', { className: 'dsmm-detail' },
          h('h3', { className: 'dsmd-section-title' }, t.auditTitle),
          h('p', { className: 'dsmm-hint', style: { margin: '6px 0' } },
            vi.verified ? `${t.verifiedBadge} — ${verifiedTipText(vi, t)}`
              : vi.audit ? `${t.auditOnlyBadge} — ${t.auditOnlyTip}`
              : `${t.unverifiedBadge} — ${t.unverifiedTip}`),
          vi.audit
            ? h('p', { className: 'dsmm-hint', style: { margin: 0 } }, h(AutoText, { text: vi.audit }))
            : h('p', { className: 'dsmm-hint', style: { margin: 0 } }, t.auditNone)),
        // #8 personal rating: local-only, never aggregated as a community score
        h('div', null,
          h('h3', { className: 'dsmd-section-title' }, t.myRating),
          h('p', { className: 'dsmm-hint', style: { margin: '4px 0' } }, t.myRatingTip),
          h('div', { className: 'dsmm-actions', style: { marginBottom: 0 } },
            [1, 2, 3, 4, 5].map(n => h('button', { key: n, type: 'button',
              className: 'dsmm-rate-btn' + (myRate >= n ? ' on' : ''),
              title: `${n}/5 · ${t.myRatingTip}`,
              'aria-label': `${t.myRating} ${n}/5`,
              'aria-pressed': myRate === n ? 'true' : 'false',
              onClick: () => setRating(detail.name, n) }, '★')),
            myRate > 0 && h('button', { className: 'dsmm-link', type: 'button', style: { border: 0, background: 'transparent', padding: 0, font: 'inherit' },
              onClick: () => setRating(detail.name, 0) }, t.myRatingClear))),
        // #14 version pin & rollback guidance
        h('div', null,
          h('h3', { className: 'dsmd-section-title' }, t.pinTitle),
          h('p', { className: 'dsmm-hint', style: { margin: '4px 0' } }, t.pinHint),
          h('div', { className: 'dsmm-actions', style: { marginBottom: 0 } },
            h('code', { className: 'dsmm-kv', style: { flex: '1 1 240px', margin: 0 } }, pinCmd),
            h('button', { className: 'dsmm-btn secondary', onClick: () => copyText(pinCmd, ok => setCopied(ok ? 'ok' : 'fail')) }, t.pinCopy),
            copied && h('span', { className: 'dsmm-hint', style: { margin: 0 }, role: 'status' },
              copied === 'ok' ? t.pinCopied : t.pinCopyFailed)),
          h('p', { className: 'dsmm-hint', style: { margin: '6px 0 0' } }, t.rollbackHint),
          isGit && h('p', { className: 'dsmm-hint', style: { margin: '6px 0 0' } }, t.gitUpdateHint),
          copied === 'fail' && h('pre', { className: 'dsmm-fold', style: { cursor: 'auto' } }, pinCmd)),
        // README
        h('div', null,
          h('h3', { className: 'dsmd-section-title' }, t.detailTitle || 'README'),
          detail.readmeLoading
            ? h('div', { className: 'dsmm-empty' }, t.searching + '…')
            : h(Markdown, { source: detail.readme, zh: detail.readmeZh }))
      )
    }

    // ---- Home: top 100 DSH plugins by weekly downloads ----
    function HomeView({ onDetail, onInstall, isInstalled, restoreState, onState }) {
      const t = STR[isEn() ? 'en' : 'zh']
      useFavorites()
      const init = restoreState && restoreState.view === 'home' ? restoreState : null
      const [items, setItems] = useState(init ? init.items : [])
      const [status, setStatus] = useState(init ? init.status : 'loading')
      const [err, setErr] = useState(init ? init.err : '')
      const [sort, setSort] = useState(init ? init.sort : 'hot')
      const [favOnly, setFavOnly] = useState(init ? init.favOnly : false)
      const [fromServer, setFromServer] = useState(init ? init.fromServer : false)
      const [reloadKey, setReloadKey] = useState(0)
      const [hintOpen, setHintOpen] = useState(false)
      useEffect(() => {
        if (onState) onState({ view: 'home', items, status, err, sort, favOnly, fromServer })
      }, [items, status, err, sort, favOnly, fromServer])
      useEffect(() => {
        let alive = true
        const LS = typeof localStorage !== 'undefined' ? localStorage : null
        // Instant offline / weak-network fallback: paint cached items first,
        // then refresh in the background. Cache is never treated as authoritative.
        const cached = readCache(LS, 'home', 30 * 60 * 1000)
        if (cached && cached.length) { setItems(decorateVerified(cached)); setStatus('done') }
        else setStatus('loading')
        Promise.all([loadCatalog(), loadExtraIndexes()]).then(([cat, extra]) => {
          if (!alive) return
          const mergeExtra = (base) => {
            const seen = new Set(base.map(p => keyOf(p.name)))
            for (const p of extra) {
              const k = keyOf(p.name)
              if (k && !seen.has(k)) { seen.add(k); base.push(p) }
            }
            return decorateVerified(base)
          }
          if (cat && cat.featured.length) {
            const list = mergeExtra(cat.featured.filter(p => p && p.name).slice())
            setItems(list); setFromServer(true); setStatus('done'); writeCache(LS, 'home', list); return
          }
          setFromServer(false)
          return fetchNpm(DSH_SEARCH, 250)
            .then(objs => {
              if (!alive) return
              const list = mergeExtra(objs.map(mapObj).filter(p => p && p.name)).sort((a, b) => b.weekly - a.weekly).slice(0, 100)
              setItems(list); setStatus('done'); writeCache(LS, 'home', list)
            })
        })
          .catch(ex => { if (alive) { setErr(String(ex?.message ?? ex)); if (!cached) setStatus('error'); else setStatus('done') } })
        return () => { alive = false }
      }, [reloadKey])
      const max = Math.max(1, ...items.map(p => p.weekly))
      const favs = favOnly ? items.filter(p => isFavorite(p.name)) : items
      const shown = sortItems(favs, sort)
      const src = fromServer ? t.sourceServer : t.sourcePublic
      const updated = fromServer && catalogCache && catalogCache.updatedAt
        ? new Date(catalogCache.updatedAt).toLocaleString() + (catalogCache.stale ? t.staleCached : '') : ''
      return h('div', null,
        h('div', { className: 'dsmm-heading-row' },
          // #6: version + data-source explanation are behind a discreet ⓘ toggle.
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 } },
            h('h2', { className: 'dsmm-page-title', title: versionLabel(), style: { margin: 0 } }, t.homeTitle),
            h('button', { type: 'button', className: 'dsmm-link', title: t.hint, 'aria-label': t.hint,
              'aria-expanded': hintOpen ? 'true' : 'false',
              style: { border: 0, background: 'transparent', padding: 0, font: 'inherit', fontSize: 13,
                color: 'var(--dsw-alias-label-tertiary)', cursor: 'pointer', flex: '0 0 auto' },
              onClick: () => setHintOpen(v => !v) }, 'ⓘ')),
          h('div', { className: 'dsmm-heading-actions' },
            h('span', { className: 'dsmm-src' }, src),
            h('button', { className: 'dsmm-sort-btn' + (favOnly ? ' on' : ''), 'aria-pressed': favOnly ? 'true' : 'false', onClick: () => setFavOnly(v => !v) }, '★ ' + t.favorites))),
        h('p', { className: 'dsmm-home-sub' }, t.homeSub),
        hintOpen && h('p', { className: 'dsmm-hint', style: { margin: '8px 0 0' }, role: 'note' }, t.hint),
        catalogCache && catalogCache.stale && h('p', { className: 'dsmm-hint', style: { margin: '8px 0 0' }, role: 'status' }, t.staleTip),
        updated && h('p', { className: 'dsmm-updated' }, t.updatedAt + ': ' + updated),
        status !== 'error' && h(SortBar, { sort, setSort, t, items: shown }),
        status === 'loading' ? h(StageProgress, { t })
          : status === 'error' ? h('div', { className: 'dsmm-empty dsmm-err' }, t.error + errorText(err),
              h('div', null, h('button', { className: 'dsmm-btn secondary dsmm-retry', onClick: () => setReloadKey(n => n + 1) }, t.retry)))
          : shown.length === 0 ? h(EmptyState, { icon: favOnly ? '⭐' : '🔍', title: favOnly ? (isEn() ? 'No favorites yet' : '还没有收藏') : t.noResult,
              sub: favOnly ? (isEn() ? 'Star a plugin to pin it here.' : '点插件卡片右上角的星标，就能把它固定到这里。') : (isEn() ? 'Try a different keyword or browse Discover.' : '换个关键词，或去「发现」页按分类浏览。'),
              t, onClearFilters: favOnly ? () => setFavOnly(false) : undefined,
              onShowAll: favOnly ? undefined : () => setFavOnly(false) })
          : h('div', { className: 'dsmm-grid' }, shown.map(p => h(PluginCard, {
              key: p.name, p, t, onDetail, onInstall, source: src,
              installed: isInstalled && isInstalled(p.name),
              hot: p.weekly >= max * 0.5,
            })))
      )
    }

    // ---- Discover: big-group cards -> small-category nav + results ----
    function DiscoverView({ onDetail, onInstall, isInstalled, restoreState, onState }) {
      const t = STR[isEn() ? 'en' : 'zh']
      const init = restoreState && restoreState.view === 'discover' ? restoreState : null
      const [active, setActive] = useState(init ? init.active || null : null)
      const [sub, setSub] = useState(init ? init.sub || '' : '')
      const [items, setItems] = useState(init ? init.items : [])
      const [status, setStatus] = useState(init ? init.status : 'idle')
      const [err, setErr] = useState(init ? init.err : '')
      const [partial, setPartial] = useState(init ? init.partial : '')
      const [q, setQ] = useState(init ? init.q : '')
      const [useCat, setUseCat] = useState(init ? init.useCat : false)
      const [sort, setSort] = useState(init ? init.sort : 'hot')
      const [page, setPage] = useState(init ? init.page : 0)
      const [selectedPurposes, setSelectedPurposes] = useState(init ? init.selectedPurposes : [])
      const [verifiedOnly, setVerifiedOnly] = useState(init ? init.verifiedOnly : false)
      const [lifecycle, setLifecycle] = useState(init ? init.lifecycle : 'all')
      const [filtersOpen, setFiltersOpen] = useState(init && init.filtersOpen ? true : false)
      const [, force] = useState(0)
      const reqRef = useRef(0)
      // Report current view state so entering detail can snapshot it and restore
      // the exact big group / small category / keyword / page / filters on back.
      useEffect(() => {
        if (onState) onState({ view: 'discover', active, sub, items, status, err, partial, q, useCat, sort, page, selectedPurposes, verifiedOnly, lifecycle, filtersOpen })
      }, [active, sub, items, status, err, partial, q, useCat, sort, page, selectedPurposes, verifiedOnly, lifecycle, filtersOpen])
      const cats = (catalogCache && catalogCache.categories && catalogCache.categories.length)
        ? catalogCache.categories : CATEGORIES
      const groups = GROUPS.length ? GROUPS : (CATEGORY_RULES.groups || [])

      async function run(query, target, keyword) {
        if (!query.trim() && !target) return
        const id = ++reqRef.current
        const LS = typeof localStorage !== 'undefined' ? localStorage : null
        const nq = String(keyword || '').trim().toLowerCase()
        const ck = 'discover:' + (target ? target.key : query) + ':' + nq
        const cached = readCache(LS, ck, DISCOVER_CACHE_TTL)
        setErr(''); setPartial(''); setPage(0)
        // Server-curated seed for this big group (or every catalog item for
        // `all`), never capped: merge the full multi-page npm scan so every
        // searchable DSH plugin lands in Discover.
        const seed = decorateVerified(discoverSeedFor(catalogCache, target))
        // Only mark `sourceServer` when a catalog seed actually participates.
        setUseCat(seed.length > 0)
        if (cached && cached.length) { setItems(decorateVerified(cached)); setStatus('done') } else setStatus('loading')
        try {
          const seen = new Set(seed.map(p => p && keyOf(p.name)).filter(Boolean))
          const list = seed
          const isBig = target && groups.some(g => g.key === target.key)
          const keepGroup = isBig && target.key !== 'all' ? target.key : ''
          const keepSub = !isBig && target && target.key !== 'all' ? target.key : ''
          const keep = p => {
            if (keepGroup) return groupOf(p) === keepGroup
            if (keepSub) return subcategoryOf(p) === keepSub
            return true
          }
          const failures = []
          try {
            // 4 pages x 250 mirrors deploy-server/refresh.py's full npm scan.
            for (let p = 0; p < 4; p++) {
              if (p > 0) await sleep(NPM_PAGE_GAP_MS)
              if (id !== reqRef.current) return
              let objs
              try { objs = await fetchNpm(query, 250, p * 250) }
              catch (ex) {
                failures.push({ page: p + 1, reason: String(ex?.message ?? ex) })
                break // stop paging on failure; report partial results honestly
              }
              if (id !== reqRef.current) return
              for (const o of objs) {
                const item = mapObj(o)
                if (!item || !item.name || seen.has(keyOf(item.name))) continue
                if (!isDshRelated(item)) continue  // DSH-ecosystem packages only
                if (!keep(item)) continue
                seen.add(keyOf(item.name)); list.push(item)
              }
              if (objs.length < 250) break
            }
          } catch (_) { /* defensive: per-page failures are recorded above */ }
          // merge third-party indexes (best-effort; skip on failure)
          try {
            const extra = await loadExtraIndexes()
            for (const p of extra) {
              if (!p || !p.name || seen.has(keyOf(p.name))) continue
              if (!keep(p)) continue
              seen.add(keyOf(p.name)); list.push(p)
            }
          } catch (_) {}
          if (id !== reqRef.current) return
          if (failures.length) {
            const pages = failures.map(f => f.page).join('、')
            const reason = failures.map(f => f.reason).filter(Boolean).map(r => errorText(r)).join('；')
            if (t.partialFailure) {
              setPartial(t.partialFailure.replace('{pages}', () => pages).replace('{reason}', () => reason))
            }
          }
          list.sort((a, b) => (b.weekly || 0) - (a.weekly || 0))
          const decorated = decorateVerified(list)
          setItems(decorated); setStatus('done')
          // A partial npm scan must never be cached as complete data for 30 min.
          if (!failures.length) writeCache(LS, ck, decorated)
        } catch (ex) { if (id === reqRef.current) { setErr(String(ex?.message ?? ex)); setStatus(cached && cached.length ? 'done' : 'error') } }
      }
      function pick(group) {
        setActive(group); setSub(''); setQ('')
        setSelectedPurposes([]); setVerifiedOnly(false); setLifecycle('all')
        setPage(0); setPartial('')
        run(DSH_SEARCH, group, '')
      }
      function back() {
        ++reqRef.current
        setActive(null); setSub(''); setItems([]); setStatus('idle'); setUseCat(false); setPartial('')
      }
      useEffect(() => {
        let alive = true
        loadCatalog().then(() => { if (alive) force(n => n + 1) })
        return () => { alive = false }
      }, [])

      if (!active) {
        const { counts, all } = discoverGroupCounts(catalogCache)
        const topCards = groups.map(g => ({ ...g, count: counts[g.key] || 0 }))
        topCards.push({ ...DISCOVER_ALL, count: all })
        return h('div', null,
          h('h2', { className: 'dsmm-page-title' }, t.discoverTitle),
          h('p', { className: 'dsmm-home-sub' }, t.discoverSub),
          h('div', { className: 'dsmm-cat-grid' }, topCards.map(c =>
            h('div', { className: 'dsmm-cat-card', key: c.key, role: 'button', tabIndex: 0,
              title: c.key === 'all' ? t.allPluginsSub : undefined,
              onClick: () => pick(c),
              onKeyDown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(c) } } },
              h('div', { className: 'dsmm-cat-card-name' }, isEn() ? (c.en || c.zh) : (c.zh || c.key)),
              h('div', { className: 'dsmm-cat-card-sub' },
                catalogCache && all ? `${c.count} ${t.catCount}` : t.pickCat)))))
      }
      const terms = q.trim().split(/\s+/).filter(Boolean)
      // Small-category pills filter the already-loaded items locally — no new
      // network request — and compose with purpose/verified/lifecycle/keyword.
      const subKeys = active.key === 'all'
        ? Array.from(new Set(groups.flatMap(g => g.subcategories)))
        : (Array.isArray(active.subcategories) ? active.subcategories : [])
      const subCounts = Object.create(null)
      for (const p of items) {
        const sk = subcategoryOf(p)
        subCounts[sk] = (subCounts[sk] || 0) + 1
      }
      const subFiltered = sub ? items.filter(p => subcategoryOf(p) === sub) : items
      const filtered = filterDiscover(subFiltered, { purposes: selectedPurposes, verifiedOnly, lifecycle, terms })
      const sorted = sortItems(filtered, sort)
      const activeFilterCount = selectedPurposes.length + (verifiedOnly ? 1 : 0)
        + (lifecycle !== 'all' ? 1 : 0) + terms.length
      function clearFilters() {
        setPage(0); setSelectedPurposes([]); setVerifiedOnly(false); setLifecycle('all'); setQ(''); setSub('')
      }
      return h('div', null,
        h('div', { className: 'dsmm-result-bar dsmm-sticky-bar' },
          h('button', { className: 'dsmm-btn secondary', onClick: back }, '← ' + t.back),
          h('h2', { className: 'dsmm-page-title', style: { margin: 0 } }, isEn() ? (active.en || active.zh) : active.zh)),
        h('div', { className: 'dsmm-filter-row', role: 'group', 'aria-label': t.subFilterLabel },
          h('span', { className: 'dsmm-filter-label' }, t.subFilterLabel + ':'),
          h('button', { key: 'all', type: 'button',
            className: 'dsmm-pill' + (!sub ? ' on' : ''),
            'aria-pressed': !sub ? 'true' : 'false',
            onClick: () => { setPage(0); setSub('') } },
            `${t.subAll} (${items.length})`),
          subKeys.map(sk => {
            const sc = cats.find(c => c.key === sk)
            const builtin = CATEGORIES.find(c => c.key === sk)
            // Built-in 11-category labels (incl. `other`) win over an old server's
            // raw key so "其他插件" never degrades to "other".
            const known = (builtin && (isEn() ? (builtin.en || builtin.zh) : (builtin.zh || builtin.en)))
              || purposeLabel(sk, isEn())
            const server = isEn() ? (sc && (sc.en || sc.zh)) : (sc && (sc.zh || sc.en))
            const label = known || server || sk
            return h('button', { key: sk, type: 'button',
              className: 'dsmm-pill' + (sub === sk ? ' on' : ''),
              'aria-pressed': sub === sk ? 'true' : 'false',
              onClick: () => { setPage(0); setSub(sk) } },
              `${label} (${subCounts[sk] || 0})`)
          })),
        h('form', { className: 'dsmm-bar', onSubmit: e => {
          e.preventDefault(); setPage(0)
          const term = q.trim()
          if (!term) {
            // Empty keyword: reuse the current group's results; no duplicate 4-page scan.
            if (!items.length || status === 'error') run(DSH_SEARCH, active, '')
            return
          }
          run(`${DSH_SEARCH} ${term}`, active, term)
        } },
          h('div', { style: { display: 'flex', flex: '1 1 160px', minWidth: 0, alignItems: 'center' } },
            h('input', { className: 'dsmm-input', value: q, placeholder: t.searchPh,
              onChange: e => { setQ(e.target.value); setPage(0) } }),
            h(SearchClear, { value: q, label: t.clearSearch, onClear: () => { setQ(''); setPage(0) } })),
          h('button', { className: 'dsmm-btn', type: 'submit' }, t.search),
          // #7 purpose/verified/lifecycle filters hidden behind one toggle by default
          h('button', { type: 'button', className: 'dsmm-btn secondary',
            'aria-expanded': filtersOpen ? 'true' : 'false',
            onClick: () => setFiltersOpen(v => !v) },
            t.filterToggle,
            activeFilterCount > 0 && h('span', { className: 'dsmm-pill', style: { marginLeft: 8, padding: '0 8px' } }, activeFilterCount))),
        h(SortBar, { sort, setSort, t, items: filtered }),
        status !== 'loading' && items.length > 0 && filtersOpen && (() => {
          const hasFilters = activeFilterCount > 0 || !!sub
          return h('div', null,
            h('div', { className: 'dsmm-filter-row' },
              h('span', { className: 'dsmm-filter-label' }, t.filterPanel)),
            h('div', { className: 'dsmm-filter-row' },
              h('span', { className: 'dsmm-filter-label' }, t.purposeFilter + ':'),
              PURPOSES.map(pk => h('button', { key: pk.key, type: 'button',
                className: 'dsmm-pill' + (selectedPurposes.includes(pk.key) ? ' on' : ''),
                'aria-pressed': selectedPurposes.includes(pk.key) ? 'true' : 'false',
                onClick: () => { setPage(0); setSelectedPurposes(prev => prev.includes(pk.key)
                  ? prev.filter(k => k !== pk.key) : prev.concat(pk.key)) } },
                isEn() ? pk.en : pk.zh))),
            h('div', { className: 'dsmm-filter-row' },
              h('span', { className: 'dsmm-filter-label' }, t.lifecycleFilter + ':'),
              [['all', 'lifecycleAll'], ['active', 'lifecycleActive'], ['aging', 'lifecycleAging'],
                ['stale', 'lifecycleStale'], ['unknown', 'lifecycleUnknown']].map(([k, label]) =>
                h('button', { key: k, type: 'button',
                  className: 'dsmm-pill' + (lifecycle === k ? ' on' : ''),
                  title: k === 'all' ? undefined : t.lifecycleTip,
                  'aria-pressed': lifecycle === k ? 'true' : 'false',
                  onClick: () => { setPage(0); setLifecycle(k) } }, t[label])),
              h('button', { type: 'button', className: 'dsmm-pill' + (verifiedOnly ? ' on' : ''),
                title: t.filterVerifiedTip,
                'aria-pressed': verifiedOnly ? 'true' : 'false',
                onClick: () => { setPage(0); setVerifiedOnly(v => !v) } }, t.filterVerified),
              hasFilters && h('button', { type: 'button', className: 'dsmm-pill',
                onClick: clearFilters }, t.purposeClear)))
        })(),
        (() => {
          return status === 'loading' ? h(StageProgress, { t })
            : status === 'error' ? h('div', { className: 'dsmm-empty dsmm-err' }, t.error + errorText(err))
            : items.length === 0 ? h(EmptyState, { icon: '🔎', title: t.noResult,
                sub: isEn() ? 'No DSH plugins matched. Try a broader keyword.' : '没有匹配的 DSH 插件，换个更宽泛的关键词试试。',
                t, onClearFilters: activeFilterCount || sub ? clearFilters : undefined, onShowAll: back })
            : filtered.length === 0 ? h(EmptyState, { icon: '🔎', title: t.noResult,
                sub: isEn() ? 'No plugin matches the current filters.' : '当前筛选条件下没有插件，试试清空筛选。',
                t, onClearFilters: clearFilters, onShowAll: back })
            : h('p', { className: 'dsmm-hint' }, `${filtered.length} / ${items.length} ${t.catCount}` +
                (useCat ? ' · ' + t.sourceServer : ' · ' + t.sourcePublic) +
                (useCat && catalogCache && catalogCache.stale ? (t.staleCached || '') : ''))
        })(),
        partial && h('p', { className: 'dsmm-hint dsmm-err', role: 'status' }, partial),
        status !== 'loading' && (() => {
          const PAGE_SIZE = 60
          const pages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE))
          const cur = Math.min(page, pages - 1)
          return h('div', null,
            h('div', { className: 'dsmm-grid' },
              sorted.slice(cur * PAGE_SIZE, (cur + 1) * PAGE_SIZE).map(p => h(PluginCard, {
                key: p.name, p, t, onDetail, onInstall, source: useCat ? t.sourceServer : undefined,
                installed: isInstalled && isInstalled(p.name),
                highlight: terms,
              }))),
            h(Pagination, { total: sorted.length, page: cur, pageSize: PAGE_SIZE,
              onPage: p => { setPage(p); try { document.querySelector('.dsmm-page-scroll')?.scrollTo({ top: 0, behavior: 'smooth' }) } catch {} }, t }))
        })()
      )
    }

    // ---- Installed: list all installed bundles + one-click update ----
    // State classifier mirroring dsh-market-pro's stateOf: derive a semantic state
    // from the bundle's raw flags so the badge can use tone colors like the original.
    function installStateOf(b, realUpdatable) {
      if (b.error || (b.readOnlyReason && b.readOnlyReason !== 'management-required')) return b.error ? 'readFailed' : 'unregistered'
      if (b.enabled === false) return 'disabled'
      // Never trust the Host b.update flag here: version-range specs make it
      // report "updatable" even when npm latest == installed. Only the real
      // checkUpdates result counts; until it arrives, show nothing (no false badge).
      if (realUpdatable) return realUpdatable.has(b.name) ? 'updatable' : 'running'
      return 'running'
    }
    function installStateLabel(s, t) {
      const map = { running: t.enabled, disabled: t.disabled, updatable: (isEn() ? 'Update available' : '有更新'),
        unregistered: (isEn() ? 'Unmanaged' : '不受管理'), readFailed: t.failed }
      return map[s] || s
    }

    function InstalledView({ onUpdateAll, updateBusy, reloadKey, onChanged }) {
      const t = STR[isEn() ? 'en' : 'zh']
      const [bundles, setBundles] = useState([])
      const [status, setStatus] = useState('loading')
      const [err, setErr] = useState('')
      const [inlineErr, setInlineErr] = useState('')
      const [busyName, setBusyName] = useState('')
      const [instQ, setInstQ] = useState('')
      const [instFilter, setInstFilter] = useState('all')
      const [selected, setSelected] = useState({})   // name -> true
      const [removeConfirm, setRemoveConfirm] = useState(false)
      const [removeBusy, setRemoveBusy] = useState('')   // progress text
      const [removeStopLabel, setRemoveStopLabel] = useState(false)
      const removeStopRef = useRef(false)   // ref so the running loop sees the stop flag
      const removeBusyRef = useRef(false)   // ref-level guard against double-confirm uninstall
      const [removeResults, setRemoveResults] = useState(null)
      // Host's b.update flag is often stale/over-broad (version-range specs make
      // it report "updatable" even when npm latest == installed). Cross-check
      // with a real checkUpdates pass so the badge matches the update dialog.
      const [realUpdatable, setRealUpdatable] = useState(null)   // null = not checked yet
      const loadGenRef = useRef(0)          // ignore stale listBundles responses on reload
      useOps()                              // subscribe to local operation log changes
      const [opsStatus, setOpsStatus] = useState('')
      const [opsReport, setOpsReport] = useState('')

      async function load() {
        const gen = ++loadGenRef.current
        const face = faceRef
        if (!face) { setErr(isEn() ? 'Host face unavailable' : '宿主接口不可用'); setStatus('error'); return }
        setStatus('loading'); setErr(''); setInlineErr('')
        try {
          const ans = await face.listBundles()
          if (gen !== loadGenRef.current) return
          if (!ans.ok) throw new Error(ans.error?.message || 'remote error')
          setBundles(ans.value.filter(b => b.installed))
          setStatus('done')
        } catch (ex) { if (gen === loadGenRef.current) { setErr(String(ex?.message ?? ex)); setStatus('error') } }
      }
      useEffect(() => {
        let alive = true
        // Reset stale reconciliation state on every reload so old "updatable" badges
        // cannot survive an update/uninstall until the new cross-check finishes.
        setRealUpdatable(null)
        load().then(() => {
          if (!alive) return
          // Background cross-check: which packages REALLY have a newer compatible version.
          const face = faceRef
          if (face && face.checkUpdates) {
            face.checkUpdates().then(plan => {
              if (alive) setRealUpdatable(new Set((plan || []).map(p => p.name)))
            }).catch(ex => {
              // Do not hide a failed check: show the reason and mark reconciliation done.
              if (alive) { setRealUpdatable(new Set()); setInlineErr((t.checkUpdatesFailed || '检查更新失败') + ': ' + errorText(ex)) }
            })
          } else if (alive) setRealUpdatable(new Set())
        })
        return () => { alive = false }
      }, [reloadKey])

      async function toggleBundle(b) {
        const face = faceRef
        if (!face || busyName) return
        setBusyName(b.name)
        setInlineErr('')
        try {
          const r = await face.setEnabled(b.name, !b.enabled)
          const res = unwrapChange(r)
          logOp(b.enabled ? 'disable' : 'enable', b.name, res.application, res.ok, res.error || (res.ok ? '' : t.failed))
          if (res.ok) await load()
          else setInlineErr(redactSensitive(res.error || (res.application ? `application=${res.application}` : t.failed)))
        } catch (ex) { logOp(b.enabled ? 'disable' : 'enable', b.name, '', false, errorText(ex)); setInlineErr(errorText(ex)) }
        finally { setBusyName('') }
      }

      // Batch uninstall: self last, stoppable, failures skipped, result summary.
      async function applyBatchRemove() {
        if (removeBusyRef.current) return
        removeBusyRef.current = true
        try {
        const face = faceRef
        setRemoveConfirm(false)
        const names = Object.keys(selected).filter(n => selected[n])
        if (!names.length) { setInlineErr(t.noSelection); return }
        // self (this market) goes last so the UI stays alive until the end
        names.sort((a, b) => (a === 'dsh-my-market' ? 1 : 0) - (b === 'dsh-my-market' ? 1 : 0))
        removeStopRef.current = false
        setRemoveStopLabel(false)
        const results = []
        for (let i = 0; i < names.length; i++) {
          if (removeStopRef.current) { results.push({ name: names[i], skipped: true }); continue }
          const n = names[i]
          setRemoveBusy(`${t.removed || 'Remove'} ${i + 1}/${names.length}: ${n}`)
          try {
            const r = await face.removeBundle(n)
            const res = unwrapChange(r)
            results.push({ name: n, ok: res.ok, restart: res.restart,
              reason: !res.ok ? (res.error || (res.application ? `application=${res.application}` : 'remove did not apply')) : '' })
            logOp('remove', n, res.application, res.ok, res.ok ? '' : (res.error || (res.application ? `application=${res.application}` : 'remove did not apply')))
          } catch (ex) { results.push({ name: n, ok: false, reason: errorText(ex) }); logOp('remove', n, '', false, errorText(ex)) }
        }
        setRemoveBusy(''); setRemoveResults(results)
        try { await load() } catch {}
        setSelected({})
        // Tell the parent to refresh installedNames so market cards stop showing
        // "installed" for packages just removed here.
        try { onChanged && onChanged() } catch {}
        } finally { removeBusyRef.current = false }
      }

      const shown = bundles.filter(b => {
        if (instFilter === 'updatable') {
          if (!realUpdatable || !realUpdatable.has(b.name)) return false
        }
        if (instFilter === 'official' && !b.official) return false
        if (instQ && !(b.name + ' ' + (textOf(b.meta?.title) || '')).toLowerCase().includes(instQ.toLowerCase())) return false
        return true
      })
      return h('div', null,
        h('div', { className: 'dsmm-page-title', style: { marginBottom: 4 } },
          h(AutoText, { text: t.instTitle })),
        h('p', { className: 'dsmm-home-sub' }, t.instSub),
        h('div', { className: 'dsmm-filterbar' },
          h('div', { className: 'dsmm-tabs', style: { margin: 0, border: 0 }, role: 'tablist', 'aria-label': t.instTitle,
            onKeyDown: tabKeyHandler(['all', 'updatable', 'official'], ['all', 'updatable', 'official'].indexOf(instFilter), k => setInstFilter(k)) },
            [['all', isEn() ? 'All' : '全部'], ['updatable', isEn() ? 'Updatable' : '可更新'], ['official', isEn() ? 'Official' : '官方']].map(([k, label]) =>
              h('button', { key: k, role: 'tab', 'aria-selected': instFilter === k ? 'true' : 'false', tabIndex: instFilter === k ? 0 : -1,
                className: 'dsmm-tab' + (instFilter === k ? ' active' : ''), onClick: () => setInstFilter(k) }, label))),
          h('div', { className: 'dsmm-filter-actions' },
            h('div', { style: { display: 'flex', flex: '1 1 160px', minWidth: 0, alignItems: 'center' } },
              h('input', { className: 'dsmm-input', type: 'search', value: instQ, placeholder: isEn() ? 'Search installed…' : '搜索已安装插件…', onChange: e => setInstQ(e.target.value) }),
              h(SearchClear, { value: instQ, label: t.clearSearch, onClear: () => setInstQ('') })),
            h('button', { className: 'dsmm-btn secondary', onClick: () => setRemoveConfirm(true),
              disabled: !!removeBusy || status === 'loading' }, t.batchRemove),
            h('button', { className: 'dsmm-btn' + (removeConfirm ? ' secondary' : ''), onClick: onUpdateAll, disabled: updateBusy || status === 'loading' },
              updateBusy ? t.updating : '↻ ' + t.updateAll))),
        inlineErr && h('div', { className: 'dsmm-toast bad', role: 'alert' }, inlineErr),
        status === 'loading' ? h(StageProgress, { t })
          : status === 'error' ? h('div', { className: 'dsmm-empty dsmm-err' }, t.error + errorText(err))
          : shown.length === 0 ? h(EmptyState, { icon: instFilter === 'updatable' && realUpdatable === null ? '⏳' : (instFilter === 'updatable' ? '✅' : '📭'),
              title: instFilter === 'updatable' && realUpdatable === null ? (isEn() ? 'Checking for updates…' : '正在对账更新…')
                : instFilter === 'updatable' ? (isEn() ? 'All up to date' : '都是最新版') : (isEn() ? 'Nothing here.' : '没有匹配的插件。'),
              sub: instFilter === 'updatable' && realUpdatable === null ? (isEn() ? 'Comparing installed versions with the registry.' : '正在比对已安装版本与线上版本，请稍候。')
                : instFilter === 'updatable' ? (isEn() ? 'No compatible updates available right now.' : '当前没有可更新的插件。') : (isEn() ? 'Try a different filter or search.' : '换个筛选条件或搜索词试试。'),
              t, onClearFilters: instQ || instFilter !== 'all' ? () => { setInstQ(''); setInstFilter('all') } : undefined })
          : h('div', { className: 'dsmm-grid' }, shown.map(b => {
              const title = textOf(b.meta?.title) || b.name
              const desc = textOf(b.meta?.description) || b.description || ''
              const st = installStateOf(b, realUpdatable)
              return h('div', { className: 'dsmm-feat dsmm-instcard', key: b.name },
                h('div', { className: 'dsmm-feat-head' },
                  !b.readOnlyReason && h('input', { type: 'checkbox', 'aria-label': t.batchRemove,
                    style: { flex: '0 0 auto', width: 15, height: 15, cursor: 'pointer' },
                    checked: !!selected[b.name], onChange: e => setSelected(s => ({ ...s, [b.name]: e.target.checked })) }),
                  h(PackageLogo, { name: b.name, avatar: b.meta?.icon }),
                  h('div', { style: { flex: 1, minWidth: 0 } },
                    h('span', { className: 'dsmm-feat-name', title: title }, h(AutoText, { text: title })),
                    h('div', { className: 'dsmm-pkgname', title: b.name, style: { fontSize: 11.5, color: 'var(--dsw-alias-label-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, b.name)),
                  h('span', { className: 'dsmm-inststate', 'data-state': st }, installStateLabel(st, t))),
                h('div', { className: 'dsmm-meta' },
                  b.official && h('span', { className: 'dsmm-tag' }, t.official),
                  b.version && h('span', { className: 'dsmm-tag' }, 'v' + b.version),
                  realUpdatable && realUpdatable.has(b.name) && h('span', { className: 'dsmm-tag biz' }, '↻ ' + (isEn() ? 'Updatable' : '可更新'))),
                desc && h('p', { className: 'dsmm-feat-desc', title: desc }, h(AutoText, { text: desc })),
                h('div', { className: 'dsmm-feat-foot dsmm-meta', style: { marginTop: 'auto' } },
                  !b.readOnlyReason && h('button', { className: 'dsmm-toggle' + (b.enabled ? ' on' : ''),
                    disabled: busyName === b.name,
                    onClick: () => toggleBundle(b) },
                    busyName === b.name ? t.enabling : (b.enabled ? t.disable : t.enable))))
            })),
        removeBusy && h('div', { className: 'dsmm-progress', role: 'status' },
          h('span', { className: 'dsmm-spinner' }), removeBusy,
          h('button', { className: 'dsmm-btn secondary', style: { marginLeft: 8, padding: '4px 8px', fontSize: 12 },
            onClick: () => { removeStopRef.current = true; setRemoveStopLabel(true) } }, removeStopLabel ? t.stopping : t.stopAfterCurrent)),
        removeConfirm && h('div', { className: 'dsmm-confirm', role: 'dialog' },
          h('div', { className: 'dsmm-confirm-title' }, t.batchRemoveTitle),
          h('p', { className: 'dsmm-hint' }, t.batchRemoveWarn),
          h('div', { className: 'dsmm-actions' },
            h('button', { className: 'dsmm-btn secondary', onClick: () => setSelected({}) }, t.selectNone),
            h('button', { className: 'dsmm-btn', onClick: applyBatchRemove,
              disabled: Object.keys(selected).filter(n => selected[n]).length === 0 },
              `${t.batchRemoveConfirmBtn} (${Object.keys(selected).filter(n => selected[n]).length})`),
            h('button', { className: 'dsmm-btn secondary', onClick: () => setRemoveConfirm(false) }, t.cancel))),
        removeResults && h('div', { className: 'dsmm-detail' },
          h('h3', null, t.removeDone),
          removeResults.map((r, i) => h('div', { className: 'dsmm-kv', key: i },
            h('b', null, redactSensitive(r.name || '') + ':'),
            r.skipped ? t.skipped : (r.ok ? t.removed + (r.restart ? ' (' + t.restartTip + ')' : '') : t.removeFail + ': ' + redactSensitive(r.reason || ''))))),
        h('details', { className: 'dsmm-fold' },
          h('summary', null, t.opsHistory),
          (() => {
            const ops = readOps().slice(-10).reverse()
            return ops.length === 0 ? h('p', { className: 'dsmm-hint', style: { margin: '8px 0 0' } }, t.opsNone)
              : h('div', null, ops.map((o, i) => h('div', { className: 'dsmm-kv', key: i },
                h('b', null, String(o.time || '').replace('T', ' ').slice(0, 19) + ' · ' + (t.opsActions[o.action] || o.action) + ':'),
                ' ' + redactSensitive(o.name || '—') + (o.application ? ` [${redactSensitive(o.application)}]` : '') + ' · ' + (o.ok ? t.opsOk : (redactSensitive(o.error) || t.opsFail)))))
          })()),
        h('div', { className: 'dsmm-actions', style: { marginBottom: 0 } },
          h('button', { className: 'dsmm-btn secondary', onClick: () => {
            const text = JSON.stringify(diagnosticReport(), null, 2)
            setOpsReport(text)
            copyText(text, ok => setOpsStatus(ok ? 'ok' : 'fail'))
          } }, t.opsExport),
          opsStatus && h('span', { className: 'dsmm-hint', style: { margin: 0 }, role: 'status' },
            opsStatus === 'ok' ? t.opsExportOk : t.opsExportFailed)),
        opsStatus === 'fail' && opsReport && h('pre', { className: 'dsmm-fold' }, opsReport)
        )
    }

    // ---- top-level market with 3 tabs ----
    function MarketPanel() {
      const t = STR[isEn() ? 'en' : 'zh']
      const [installedReloadKey, setInstalledReloadKey] = useState(0)
      const [tab, setTab] = useState('home')
      const [q, setQ] = useState('')
      const [items, setItems] = useState([])
      const [searchStatus, setSearchStatus] = useState('idle')
      const [err, setErr] = useState('')
      const [detail, setDetail] = useState(null)
      const [detailOrigin, setDetailOrigin] = useState(null)  // snapshot to restore when leaving detail
      const viewStateRef = useRef(null)  // live internal state of HomeView / DiscoverView
      const restoreViewRef = useRef(null)  // one-shot snapshot consumed on detail-back remount
      const scrollRef = useRef(0)  // .dsmm-page-scroll scrollTop before entering detail
      const [detailLoading, setDetailLoading] = useState(false)
      const [searching, setSearching] = useState(false)
      const [toast, setToast] = useState(null)
      const [updatePlan, setUpdatePlan] = useState(null)   // null = no dialog; [] = checked, nothing to update
      const [updateBusy, setUpdateBusy] = useState('')      // progress text while applying
      const [updateResults, setUpdateResults] = useState(null)
      const [updateStopLabel, setUpdateStopLabel] = useState(false)
      const updateStopRef = useRef(false)   // ref so the running loop sees the stop flag
      const [installTarget, setInstallTarget] = useState(null)  // plugin name awaiting install confirm
      const [installVersion, setInstallVersion] = useState('')   // optional explicit version (blank = latest)
      const [installStage, setInstallStage] = useState('')      // progress text while installing
      const [installReq, setInstallReq] = useState(null)        // { id, name } of active install (for cancel)
      const [installPendingBuilds, setInstallPendingBuilds] = useState(null)
      const [serverOpen, setServerOpen] = useState(false)
      const [searchDshOnly, setSearchDshOnly] = useState(true)
      const [searchVisible, setSearchVisible] = useState(60)
      const [installedNames, setInstalledNames] = useState(null)  // Set of installed package names; null = not loaded yet
      const [catalogEpoch, setCatalogEpoch] = useState(0)
      const searchReqRef = useRef(0)
      const detailReqRef = useRef(0)
      const installInflightRef = useRef(false)
      const updateInflightRef = useRef(false)

      // Cross-tab settings edits must invalidate caches immediately, not wait 30 min.
      useEffect(() => {
        const onStorage = e => {
          if (e && (e.key === SERVER_KEY || e.key === SOURCES_KEY)) {
            resetCatalog(); resetIndexes(); clearPendingLoads(); setCatalogEpoch(n => n + 1)
          }
        }
        try { window.addEventListener('storage', onStorage) } catch {}
        return () => { try { window.removeEventListener('storage', onStorage) } catch {} }
      }, [])
      // Invalidate in-flight loads and clear both loading flags on tab switch / back.
      function clearPendingLoads() {
        ++searchReqRef.current; ++detailReqRef.current
        setSearching(false); setDetailLoading(false)
      }

      // Load installed package names so market cards can be marked "installed"
      // and never offer a second install. Fails silently (public-only mode).
      useEffect(() => {
        const face = faceRef
        if (!face) return
        face.listBundles().then(ans => {
          if (ans && ans.ok && Array.isArray(ans.value)) {
            setInstalledNames(new Set(ans.value.filter(b => b.installed).map(b => b.name)))
          } else setInstalledNames(new Set())
        }).catch(() => setInstalledNames(new Set()))
      }, [])
      const isInstalled = (name) => !!(installedNames && installedNames.has(name))
      // Re-read installed packages (used after batch uninstall in the Installed tab).
      function refreshInstalledNames() {
        const face = faceRef
        if (!face) return
        face.listBundles().then(ans => {
          if (ans && ans.ok && Array.isArray(ans.value)) setInstalledNames(new Set(ans.value.filter(b => b.installed).map(b => b.name)))
        }).catch(() => {})
      }

      // Click "Update all" -> check first, then show a confirm dialog with exact versions.
      async function beginUpdate() {
        const face = faceRef
        if (!face || updateBusy) return
        setToast(null); setUpdateResults(null); setUpdatePlan(null)
        // Show progress immediately and keep it visible long enough to read.
        setUpdateBusy(t.checkingUpdates)
        const started = Date.now()
        try {
          const plan = await face.checkUpdates()
          // Keep the checking state at least ~600ms so it never "flashes" invisibly.
          const wait = 600 - (Date.now() - started)
          if (wait > 0) await new Promise(r => setTimeout(r, wait))
          setUpdatePlan(plan)   // always open dialog (even empty -> "nothing to update")
        } catch (ex) {
          // Persistent visible error (a plain toast may be missed / auto-cleared).
          setUpdateResults([{ name: 'checkUpdates', ok: false, reason: errorText(ex) }])
          logOp('checkUpdates', '', '', false, errorText(ex))
        } finally { setUpdateBusy('') }
      }

      // Confirm -> update one by one, showing live progress, then a result summary.
      // market-pro style batch update: progress = done/failed/remaining, stoppable,
      // keeps failed items for retry. Results are shown with a summary.
      async function applyUpdatePlan(planArg) {
        if (updateInflightRef.current) return
        // Guard: React passes the click Event as the first arg when used directly
        // as onClick. Only accept an explicit array; otherwise use the current plan.
        const arg = Array.isArray(planArg) ? planArg : updatePlan
        const plan = (arg || []).filter(p => p.name !== '__error__' && p.name !== '__info__')
        if (!plan.length) { setUpdatePlan(null); return }
        updateInflightRef.current = true
        setUpdatePlan(null)
        try {
          updateStopRef.current = false; setUpdateStopLabel(false)
          const results = []
          for (let i = 0; i < plan.length; i++) {
            if (updateStopRef.current) { results.push({ ...plan[i], skipped: true }); continue }
            const p = plan[i]
            const done = results.filter(r => r.ok).length
            const failed = results.filter(r => r.ok === false).length
            const remaining = plan.length - i
            setUpdateBusy(t.batchProgress.replace('{done}', done).replace('{failed}', failed).replace('{remaining}', remaining) + ` · ${p.name} (${p.from} → ${p.to})`)
            try {
              const r = await faceRef.updateOne(p)
              results.push(r)
              logOp('update', p.name, r.application || '', r.ok, r.ok ? '' : (r.reason || ''))
            } catch (ex) {
              results.push({ name: p.name, from: p.from, to: p.to, ok: false, reason: errorText(ex) })
              logOp('update', p.name, '', false, errorText(ex))
            }
          }
          setUpdateBusy(''); setUpdateResults(results)
          // Refresh the installed list so versions and "updatable" flags reflect reality.
          if (results.some(r => r.ok || r.actuallyAt)) setInstalledReloadKey(k => k + 1)
          const okN = results.filter(r => r.ok).length, failN = results.filter(r => r.ok === false).length
          setToast({ ok: failN === 0,
            msg: t.updateSummary.replace('{total}', plan.length).replace('{succeeded}', okN).replace('{failed}', failN) +
              (results.some(r => r.unverified) ? ' — ' + t.unverified : '') })
        } finally { updateInflightRef.current = false }
      }

      async function doSearch(e) {
        if (e) e.preventDefault()
        const term = q.trim()
        if (!term) return
        const id = ++searchReqRef.current
        const LS = typeof localStorage !== 'undefined' ? localStorage : null
        const ck = 'search:' + term + ':' + (searchDshOnly ? '1' : '0')
        const cached = readCache(LS, ck, 30 * 60 * 1000)
        setErr(''); setDetail(null); setSearchVisible(60)
        if (cached && cached.length) { setItems(decorateVerified(cached)); setSearchStatus('done'); setSearching(false) }
        else { setSearching(true); setSearchStatus('loading') }
        try {
          // Fetch a wide page then filter to the DSH ecosystem (npm's size-25 page
          // was mostly noise); cap to 250 per registry limit.
          const objs = await fetchNpm(term, 250)
          if (id !== searchReqRef.current) return
          let list = objs.map(mapObj).filter(p => p && p.name)
          try {
            const extra = await loadExtraIndexes()
            const seen = new Set(list.map(p => keyOf(p.name)))
            for (const p of extra) {
              const k = keyOf(p.name)
              if (k && !seen.has(k)) { seen.add(k); list.push(p) }
            }
          } catch (_) {}
          if (searchDshOnly) list = list.filter(isDshRelated)
          list.sort((a, b) => b.weekly - a.weekly)
          const shown = decorateVerified(list.slice(0, 120))
          if (id !== searchReqRef.current) return
          setItems(shown); setSearchStatus('done'); writeCache(LS, ck, shown)
        } catch (ex) { if (id === searchReqRef.current) { setErr(String(ex?.message ?? ex)); setSearchStatus(cached && cached.length ? 'done' : 'error') } }
        finally { if (id === searchReqRef.current) setSearching(false) }
      }
      // Leave detail: restore the exact view we came from instead of jumping home.
      function closeDetail() {
        const o = detailOrigin
        const top = scrollRef.current
        clearPendingLoads()
        setDetail(null); setDetailOrigin(null)
        restoreViewRef.current = o && o.viewState ? o.viewState : null
        if (o) {
          // clearPendingLoads invalidates any in-flight search, so never restore
          // 'loading' without an active request — that would freeze the old list.
          setTab(o.tab); setSearchStatus(o.searchStatus === 'loading' ? 'idle' : o.searchStatus); setItems(o.items)
          setQ(o.q); setSearchVisible(o.searchVisible)
        } else { setSearchStatus('idle'); setItems([]) }
        // Restore scroll AFTER the list re-renders (double rAF for safety).
        const restore = () => { try { document.querySelector('.dsmm-page-scroll')?.scrollTo({ top }) } catch {} }
        try {
          requestAnimationFrame(() => requestAnimationFrame(restore))
        } catch { setTimeout(restore, 0) }
      }
      async function openDetail(name) {
        const detailId = ++detailReqRef.current
        // Remember exactly where we came from so "back" restores it (not the home tab).
        // Include the scroll position: data restore alone puts the list back at row 1.
        try { scrollRef.current = document.querySelector('.dsmm-page-scroll')?.scrollTop || 0 } catch { scrollRef.current = 0 }
        // viewState includes Discover's active (big group / all) and sub
        // (small category) plus page, so closeDetail restores the exact view.
        const vs = viewStateRef.current
        setDetailOrigin({ tab, searchStatus, items, q, searchVisible, viewState: vs,
          active: vs && vs.active ? vs.active : null, sub: vs && vs.sub ? vs.sub : '' })
        setDetailLoading(true); setDetail(null)
        try { document.querySelector('.dsmm-page-scroll')?.scrollTo({ top: 0 }) } catch {}
        try {
          // npm metadata (keywords, license, links) — fast, authoritative.
          const res = await fetch(`${DETAIL}/${encodeURIComponent(name)}/latest`, { headers: { accept: 'application/json' } })
          if (detailId !== detailReqRef.current) return
          if (!res.ok) throw new Error('HTTP ' + res.status)
          const d = await res.json()
          if (detailId !== detailReqRef.current) return
          const homepage = safeUrl(d.homepage)
          const repo = typeof d.repository === 'string' ? d.repository : (d.repository?.url || '')
          const catItem = (catalogCache && catalogCache.featured || []).find(x => x && x.name === (d.name || name))
          const catVi = verifiedInfoOf(catItem)
          const verSource = catVi.source || verifiedIndex.get(d.name || name) || ''
          const audit = catVi.audit
          const pushedAt = (catItem && (catItem.pushedAt || catItem.updated)) || ''
          setDetail({
            name: d.name || name, version: d.version || '', description: d.description || '',
            license: d.license || '', homepage,
            node: d.engines?.node ? String(d.engines.node) : '',
            keywords: Array.isArray(d.keywords) ? d.keywords.filter(k => typeof k === 'string').slice(0, 12) : [],
            cover: '', readme: '', readmeLoading: true,
            verified: Boolean(verSource),
            verifiedBy: verSource,
            audit, pushedAt, updated: pushedAt,
            repository: repo,
          })
          // Git evidence comes ONLY from an installed bundle's `update` field;
          // npm repository.url (git+https://...) is not a git install source.
          Promise.resolve().then(async () => {
            try {
              const face = faceRef
              if (!face || !face.listBundles) return
              const ans = await face.listBundles()
              const row = ans && ans.ok && Array.isArray(ans.value)
                && ans.value.find(b => b.name === (d.name || name) && b.installed)
              if (row && detailId === detailReqRef.current) {
                setDetail(cur => cur && cur.name === (d.name || name) ? { ...cur, update: row.update || '' } : cur)
              }
            } catch {}
          })
          // Side loads: README (unpkg CDN), cover image + GitHub description.
          const ghRepo = (repo.match(/github\.com[\/:]([^\/]+\/[^\/]+?)(?:\.git)?\/?$/) || [])[1]
          Promise.allSettled([
            fetch(`https://unpkg.com/${encodeURIComponent(name)}@latest/README.md`).then(r => r.ok ? r.text() : ''),
            ghRepo ? fetch(`https://api.github.com/repos/${ghRepo}`).then(r => r.ok ? r.json() : null) : Promise.resolve(null),
          ]).then(([readmeRes, ghRes]) => {
            if (detailId !== detailReqRef.current) return
            const md = readmeRes.status === 'fulfilled' ? readmeRes.value : ''
            const gh = ghRes.status === 'fulfilled' ? ghRes.value : null
            // First remote image in README makes a great cover (often a social preview).
            const img = (md.match(/!\[[^\]]*\]\((https?:[^)\s]+)\)/) || [])[1] || ''
            const avatar = gh?.owner?.avatar_url || ''
            const ghDesc = typeof gh?.description === 'string' ? gh.description : ''
            setDetail(cur => detailId === detailReqRef.current && cur && cur.name === (d.name || name) ? {
              ...cur, readme: md, cover: img || avatar, avatar,
              ghDesc, readmeLoading: false,
            } : cur)
            // Chinese UI: translate the short fields always, and the readable
            // README prose lines in the background (bounded; code/badges skipped).
            if (!isEn()) {
              const kws = Array.isArray(d.keywords) ? d.keywords.filter(k => typeof k === 'string').slice(0, 12) : []
              Promise.all([
                translateText(d.description || ''),
                translateText(ghDesc),
                translateMany(kws),
              ]).then(([descT, ghT, kwsT]) => {
                setDetail(cur => detailId === detailReqRef.current && cur && cur.name === (d.name || name) ? {
                  ...cur, description: descT, ghDesc: ghT,
                  keywords: kwsT,
                } : cur)
              })
              // README: translate only prose lines (headings / list / paragraph),
              // first 40 English lines, keeping code and badges as-is.
              const lines = md.split(/\r?\n/)
              const targets = []
              for (let i = 0; i < lines.length && targets.length < 40; i++) {
                const L = lines[i]
                if (/^\s*(```|!\[|\||<)/.test(L) || !looksEnglish(L)) continue
                const isHeading = /^#{1,3}\s+/.test(L)
                const isList = /^\s*(?:[-*+]|\d+\.)\s+/.test(L)
                let cleaned = isHeading ? L.replace(/^#{1,3}\s+/, '')
                  : isList ? L.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '') : L
                // Match Markdown's paragraph lookup key (links -> label, strip ** and `).
                if (!isHeading && !isList) cleaned = cleaned.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\*\*/g, '').replace(/`/g, '')
                if (looksEnglish(cleaned) && cleaned.length > 8) targets.push({ i, text: cleaned })
              }
              if (targets.length) translateMany(targets.map(x => x.text)).then(done => {
                const map = {}
                targets.forEach((x, k) => { map[x.text] = done[k] })
                setDetail(cur => detailId === detailReqRef.current && cur && cur.name === (d.name || name) ? { ...cur, readmeZh: map } : cur)
              })
            }
          })
        } catch (ex) { if (detailId === detailReqRef.current) setDetail({ error: errorText(ex) }) }
        finally { if (detailId === detailReqRef.current) setDetailLoading(false) }
      }
      const onDetail = name => openDetail(name)

      function installPlugin(name) {
        if (installStage) return
        setToast(null); setInstallTarget(name); setInstallVersion('')
      }

      async function confirmInstall() {
        if (installInflightRef.current) return
        const face = faceRef
        if (installStage) return
        const name = installTarget
        if (!face || !name) return
        installInflightRef.current = true
        let off = () => {}
        // Hoisted outside the first try: the second try must read the same spec/requestId.
        let spec = ''
        let requestId = ''
        try {
          // market-pro: honor the chosen install target/version; blank version = latest
          const ver = (installVersion || '').trim().replace(/^v/i, '')
          spec = ver ? `${name}@${ver}` : name
          setInstallTarget(null)
          requestId = face.newId()
          setInstallReq({ id: requestId, name: spec })
          setInstallPendingBuilds(null)
          setInstallStage(t.installStageCheck)
          // Try to follow host progress events; fall back to stage text below.
          off = face.onInstallState(ev => {
            const ph = ev && (ev.step || ev.phase || ev.stage)
            if (ph) setInstallStage(`${t.installingStage} ${name} — ${ph}`)
          }) || (() => {})
        } catch {}
        try {
          setInstallStage(`${t.installingStage} ${spec} — ${t.installStageRun}`)
          const r = await face.install(spec, requestId)
          // r.ok only means the Remote CALL succeeded; real outcome is application (unwrapChange).
          const res = unwrapChange(r)
          const why = redactSensitive(res.error || (res.application ? `application=${res.application}` : ''))
          logOp('install', name, res.application, res.ok, res.ok ? '' : why)
          if (res.ok) {
            setInstalledNames(prev => new Set(prev || []).add(name))  // mark installed instantly
            setToast({ ok: true, msg: `${t.installOk}: ${name}` + (res.restart ? ' — ' + t.restartTip : '') })
          } else {
            if (res.pendingBuilds.length) setInstallPendingBuilds({ name, builds: res.pendingBuilds, requestId })
            else {
              setToast({ ok: false, msg: `${t.installFail}: ${name}${why ? ' — ' + why.slice(0, 120) : ''} — ${t.undoTip}` })
            }
          }
        } catch (ex) { logOp('install', name, '', false, errorText(ex)); setToast({ ok: false, msg: `${t.installFail}: ${errorText(ex)} — ${t.undoTip}` }) }
        finally { off(); setInstallReq(null); setInstallStage(''); installInflightRef.current = false }
      }

      async function cancelInstall() {
        const face = faceRef
        if (!face || !installReq) return
        try {
          // Host returns PluginInstallCancellation{status:'cancelled'|'too-late'|'not-running'}.
          // Only 'cancelled' is a real success; the rest must be reported honestly.
          const res = await face.cancelInstall(installReq.id)
          const status = res && (res.status || (res.value && res.value.status))
          logOp('cancelInstall', installReq.name || '', '', status === 'cancelled', status === 'cancelled' ? '' : String(status || 'unknown'))
          if (status === 'cancelled') setToast({ ok: true, msg: t.installCanceled })
          else if (status === 'too-late') setToast({ ok: false, msg: t.cancelTooLate || '取消太晚，安装可能已经完成' })
          else if (status === 'not-running') setToast({ ok: false, msg: t.cancelNotRunning || '安装已结束，无需取消' })
          else setToast({ ok: false, msg: t.cancelFailed || '取消失败，请检查插件管理器' })
        } catch (ex) { logOp('cancelInstall', installReq.name || '', '', false, errorText(ex)); setToast({ ok: false, msg: (t.cancelFailed ? t.cancelFailed + ': ' : '取消失败: ') + errorText(ex) }) }
      }

      let body
      const updateRetry = (updateResults || []).filter(r => r.ok === false && r.name !== 'checkUpdates' && r.to)
      if (searching || detailLoading || detail || searchStatus !== 'idle') {
        // a search or detail view overrides the active tab's body
        body = h('div', null,
          // Only show the outer back button for search results; the detail view has its own.
          !detail && !detailLoading && h('div', { className: 'dsmm-result-bar' },
            h('button', { className: 'dsmm-btn secondary', onClick: () => { clearPendingLoads(); setSearchStatus('idle'); setItems([]); setErr('') } }, '← ' + t.back)),
          h(DetailView, { detail, detailLoading, t, onBack: closeDetail, onInstall: installPlugin,
            installed: detail && isInstalled(detail.name) }),
          !detail && !detailLoading && (searchStatus === 'error'
            ? h('div', { className: 'dsmm-empty dsmm-err' }, t.error + errorText(err))
            : items.length === 0 ? h(EmptyState, { icon: '🔎', title: t.noResult,
                sub: isEn() ? `Try turning off "${t.dshOnly}" or use a different term.` : `试试关掉「${t.dshOnly}」开关，或换个关键词。`,
                t, onClearFilters: () => { setQ(''); setSearchDshOnly(false) },
                onShowAll: () => { clearPendingLoads(); setSearchStatus('idle'); setItems([]); setErr('') } })
            : h('div', null,
                h('div', { className: 'dsmm-grid' }, items.slice(0, searchVisible).map(p => h(PluginCard, {
                  key: p.name, p, t, onDetail, onInstall: installPlugin, installed: isInstalled(p.name),
                  highlight: q.trim().split(/\s+/).filter(Boolean),
                }))),
                items.length > searchVisible && h('div', { className: 'dsmm-result-bar', style: { justifyContent: 'center', marginTop: 16 } },
                  h('button', { className: 'dsmm-btn secondary', onClick: () => setSearchVisible(v => v + 60) },
                    (isEn() ? 'Show more' : '显示更多') + ` (${items.length - searchVisible})`))))
        )
      } else if (tab === 'home') body = h(HomeView, { key: catalogEpoch, onDetail, onInstall: installPlugin, isInstalled,
        restoreState: restoreViewRef.current, onState: s => { viewStateRef.current = s; restoreViewRef.current = null } })
      else if (tab === 'discover') body = h(DiscoverView, { key: catalogEpoch, onDetail, onInstall: installPlugin, isInstalled,
        restoreState: restoreViewRef.current, onState: s => { viewStateRef.current = s; restoreViewRef.current = null } })
      else body = h(InstalledView, { onUpdateAll: beginUpdate, updateBusy: !!updateBusy, reloadKey: installedReloadKey, onChanged: refreshInstalledNames })

      return h('div', { className: 'dsmm-root' },
        h('style', null, CSS),
        h('div', { className: 'dsmm-tabs', role: 'tablist', 'aria-label': t.home,
          onKeyDown: tabKeyHandler(['home', 'discover', 'installed'], ['home', 'discover', 'installed'].indexOf(tab), k => { clearPendingLoads(); restoreViewRef.current = null; setTab(k); setDetail(null); setSearchStatus('idle'); setItems([]) }) },
          ['home', 'discover', 'installed'].map((k, idx) =>
            h('button', { key: k, role: 'tab', 'aria-selected': tab === k ? 'true' : 'false',
              'data-active': tab === k ? 'true' : void 0, tabIndex: tab === k ? 0 : -1,
              className: 'dsmm-tab' + (tab === k ? ' active' : ''),
              onClick: () => { clearPendingLoads(); restoreViewRef.current = null; setTab(k); setDetail(null); setSearchStatus('idle'); setItems([]) } }, t[k])),
          h('div', { className: 'dsmm-spacer' }),
          h('button', { className: 'dsmm-btn secondary', style: { padding: '4px 8px', fontSize: 13 },
            title: t.serverSetup, 'aria-label': t.serverSetup, onClick: () => setServerOpen(true) }, '⚙'),
          h('button', { className: 'dsmm-btn secondary', style: { padding: '4px 8px', fontSize: 12 },
            onClick: beginUpdate, disabled: !!updateBusy },
            updateBusy ? t.updating : '↻ ' + t.updateAll)),
        tab !== 'installed' && h('form', { className: 'dsmm-bar', onSubmit: doSearch },
          h('div', { style: { display: 'flex', flex: '1 1 160px', minWidth: 0, alignItems: 'center' } },
            h('input', { className: 'dsmm-input', value: q, placeholder: t.searchPh, onChange: e => setQ(e.target.value) }),
            h(SearchClear, { value: q, label: t.clearSearch, onClear: () => setQ('') })),
          h('button', { className: 'dsmm-sort-btn' + (searchDshOnly ? ' on' : ''), type: 'button',
            'aria-pressed': searchDshOnly ? 'true' : 'false',
            onClick: () => setSearchDshOnly(v => !v) }, t.dshOnly),
          // #6: the data-source explanation stays reachable via ⓘ, not a permanent banner.
          h('button', { type: 'button', className: 'dsmm-link', title: t.hint, 'aria-label': t.hint,
            style: { border: 0, background: 'transparent', padding: '0 8px', font: 'inherit', fontSize: 13,
              color: 'var(--dsw-alias-label-tertiary)', cursor: 'pointer', flex: '0 0 auto' } }, 'ⓘ'),
          h('button', { className: 'dsmm-btn', type: 'submit', disabled: searching }, searching ? t.searching : t.search)),
        catalogCache && catalogCache.stale && h('p', { className: 'dsmm-hint', role: 'status' }, t.staleTip),
        toast && h('div', { className: 'dsmm-toast ' + (toast.ok ? 'ok' : 'bad') }, toast.msg),
        serverOpen && h(ServerDialog, { t, onClose: () => setServerOpen(false),
          onSaved: (v, err) => { setToast(err ? { ok: false, msg: err } : { ok: true, msg: t.serverSaved + ' — ' + t.serverNeedReload }) } }),
        updateBusy && h('div', { className: 'dsmm-progress', role: 'status' },
          h('span', { className: 'dsmm-spinner' }), updateBusy,
          h('button', { className: 'dsmm-btn secondary', style: { marginLeft: 8, padding: '4px 8px', fontSize: 12 },
            onClick: () => { updateStopRef.current = true; setUpdateStopLabel(true) } }, updateStopLabel ? t.updateStopping : t.updateStop)),
        updatePlan !== null && h('div', { className: 'dsmm-confirm', role: 'dialog' },
          h('div', { className: 'dsmm-confirm-title' }, t.updatePlanTitle),
          updatePlan.length === 0
            ? h('p', { className: 'dsmm-hint' }, t.noUpdatableHint)
            : h('ul', { className: 'dsmm-plan-list' }, updatePlan.map(p =>
                p.name === '__error__'
                  ? h('li', { key: '__error__', className: 'dsmm-err' }, p.note)
                  : p.name === '__info__'
                    ? h('li', { key: '__info__' + p.note, className: 'dsmm-hint', style: { margin: 0 } }, p.note)
                    : h('li', { key: p.name },
                      h('b', null, p.name), ' ',
                      h('span', { className: 'dsmm-plan-ver' }, `${t.fromTo} ${p.from} ${t.toVersion} ${p.to}`),
                      p.blocked ? h('div', { className: 'dsmm-hint', style: { margin: '4px 0 0' } },
                        t.compatNote.replace('{count}', p.blocked)) : null))),
          h('div', { className: 'dsmm-actions' },
            updatePlan.filter(p => p.name !== '__error__' && p.name !== '__info__').length > 0 &&
              h('button', { className: 'dsmm-btn', onClick: () => applyUpdatePlan() },
                `${t.confirmUpdateBtn} (${updatePlan.filter(p => p.name !== '__error__' && p.name !== '__info__').length})`),
            h('button', { className: 'dsmm-btn secondary', onClick: () => setUpdatePlan(null) }, t.cancel))),
        updateResults && h('div', { className: 'dsmm-detail' },
          h('h3', null, t.updateDone),
          updateResults.map((r, i) => h('div', { className: 'dsmm-kv', key: i },
            h('b', null, r.name + ':'),
              r.skipped ? t.skipped || 'skipped' : (
                r.ok
                  ? (r.unverified
                    ? `${t.unverified} (${r.from || ''} → ${r.to || ''})`
                    : `${t.updated} ${r.from || ''} → ${r.to || ''}`) +
                  (r.actuallyAt && r.actuallyAt !== r.to ? ` — ${isEn() ? 'BUT still at' : '但实际仍是'} ${r.actuallyAt}` : '') +
                  (r.restart ? ' (' + t.restartTip + ')' : '')
                : `${t.failed}: ${r.reason || ''}`))),
          updateRetry.length > 0 && h('button', { className: 'dsmm-btn secondary', style: { marginTop: 12 },
            onClick: () => applyUpdatePlan(updateRetry.map(r => ({ name: r.name, from: r.from, to: r.to, registry: r.registry }))) },
            t.retryFailed.replace('{count}', updateRetry.length))),
        installStage && h('div', { className: 'dsmm-progress', role: 'status' },
          h('span', { className: 'dsmm-spinner' }), installStage,
          installReq && h('button', { className: 'dsmm-btn secondary', style: { marginLeft: 8, padding: '4px 8px', fontSize: 12 },
            onClick: cancelInstall }, t.installCancel)),
        installTarget && h('div', { className: 'dsmm-confirm', role: 'dialog' },
          h('div', { className: 'dsmm-confirm-title' }, t.installTitle),
          h('div', { className: 'dsmm-kv' }, h('b', null, t.installTarget + ':'), installTarget),
          h('div', { className: 'dsmm-kv' }, h('b', null, t.installFrom + ':'), t.installProfile),
          h('div', { className: 'dsmm-kv', style: { alignItems: 'center', marginTop: 8 } },
            h('b', null, t.installVersion + ':'),
            h('input', { className: 'dsmm-input', style: { flex: '1 1 140px', padding: '4px 8px' },
              value: installVersion, placeholder: t.installVersionHint,
              onChange: e => setInstallVersion(e.target.value) })),
          h('p', { className: 'dsmm-hint' }, t.installWarn),
          h('div', { className: 'dsmm-actions' },
            h('button', { className: 'dsmm-btn', onClick: confirmInstall }, t.confirmInstallBtn),
            h('button', { className: 'dsmm-btn secondary', onClick: () => setInstallTarget(null) }, t.cancel))),
        installPendingBuilds && h('div', { className: 'dsmm-detail' },
          h('h3', null, t.pendingBuilds + ': ' + installPendingBuilds.name),
          h('ul', { className: 'dsmm-plan-list' }, installPendingBuilds.builds.map((b, i) => h('li', { key: i }, String(b)))),
          h('p', { className: 'dsmm-hint' }, t.installWarn),
          h('p', { className: 'dsmm-hint' }, t.undoTip)),
        body
      )
    }

    function ServerDialog({ t, onClose, onSaved }) {
      const [val, setVal] = useState(() => getCatalogBase())
      const [sources, setSources] = useState(() => { try { return localStorage.getItem(SOURCES_KEY) || '' } catch { return '' } })
      function save() {
        try {
          const v = val.trim()
          if (v) localStorage.setItem(SERVER_KEY, v); else localStorage.removeItem(SERVER_KEY)
          const s = sources.trim()
          if (s) localStorage.setItem(SOURCES_KEY, s); else localStorage.removeItem(SOURCES_KEY)
          resetCatalog(); resetIndexes()
          onSaved && onSaved(v)
          onClose()
        } catch (ex) {
          onSaved && onSaved(null, (isEn() ? 'Save failed: ' : '保存失败：') + String(ex?.message || ex))
        }
      }
      return h('div', { className: 'dsmm-confirm', role: 'dialog' },
        h('div', { className: 'dsmm-confirm-title' }, '⚙ ' + t.serverSetup),
        h('p', { className: 'dsmm-hint' }, t.serverHint),
        h('div', { className: 'dsmm-bar', style: { marginBottom: 12 } },
          h('input', { className: 'dsmm-input', value: val, placeholder: t.serverPlaceholder,
            onChange: e => setVal(e.target.value) }),
          h('button', { className: 'dsmm-btn', onClick: save }, t.serverSave)),
        h('div', { className: 'dsmm-confirm-title', style: { marginTop: 12 } }, t.sources),
        h('p', { className: 'dsmm-hint' }, t.sourceHint),
        h('textarea', { value: sources, placeholder: t.sourcePlaceholder, rows: 3,
          onChange: e => setSources(e.target.value),
          style: { width: '100%', padding: '8px 10px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', font: 'inherit', fontSize: 12, resize: 'vertical' } }),
        h('p', { className: 'dsmm-hint', style: { marginTop: 8, marginBottom: 0 } }, t.sourcesTip),
        h('div', { className: 'dsmm-actions', style: { marginTop: 12, marginBottom: 0 } },
          h('button', { className: 'dsmm-btn secondary', onClick: () => { try { localStorage.removeItem(SERVER_KEY); localStorage.removeItem(SOURCES_KEY) } catch {} resetCatalog(); resetIndexes(); setVal(''); setSources(''); onSaved && onSaved(''); onClose() } }, t.serverClear),
          h('button', { className: 'dsmm-btn secondary', onClick: onClose }, t.cancel)))
    }

    // Lightweight functional error boundary. The host's slim React has no
    // React.Component, so we wrap render in try/catch (catches synchronous
    // render errors). Async errors are handled by each view's own try/catch.
    // market-pro uses a class boundary; this is the safe equivalent here.
    function CrashNotice({ surface, err, t, onRetry }) {
      const [copied, setCopied] = useState('')
      const report = redactSensitive(`[dsh-my-market] ${surface}\n${String(err?.stack || err?.message || err || '')}\nUA: ${(() => { try { return navigator.userAgent } catch { return '' } })()}`)
      function copy() {
        try {
          if (navigator.clipboard?.writeText) { navigator.clipboard.writeText(report).then(() => setCopied('ok'), () => setCopied('fail')); return }
        } catch {}
        setCopied('fail')
      }
      return h('div', { className: 'dsmm-crash' },
        h('div', { role: 'alert' },
          h('h3', null, t.crashTitle + ' (' + surface + ')'),
          h('p', null, t.crashHint),
          h('p', null, redactSensitive(err?.message || err || '')),
          h('div', { className: 'dsmm-actions', style: { marginTop: 8 } },
            h('button', { className: 'dsmm-btn secondary', onClick: onRetry }, t.crashRetry),
            h('button', { className: 'dsmm-btn secondary', onClick: copy }, t.crashCopy),
            copied && h('span', { role: 'status', className: 'dsmm-hint', style: { margin: 0 } },
              copied === 'ok' ? t.crashCopied : t.crashCopyFailed))),
        h('details', null, h('summary', { className: 'dsmm-hint' }, t.diagnostic), h('pre', null, report)))
    }
    function guard(renderFn, surface) {
      return function Guarded(props) {
        const t = STR[isEn() ? 'en' : 'zh']
        const [attempt, setAttempt] = useState(0)
        try {
          // attempt is read so a retry actually re-invokes this render path
          void attempt
          return renderFn(props)
        } catch (e) {
          return h(CrashNotice, { surface, err: e, t, onRetry: () => setAttempt(a => a + 1) })
        }
      }
    }

    function MarketIcon(props) {
      const size = (props && props.size) || 18
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('path', { d: 'M5 8h14l-1.1 11.2a1 1 0 0 1-1 .8H7.1a1 1 0 0 1-1-.8L5 8Z' }),
        h('path', { d: 'M9 8V6.2a3 3 0 0 1 6 0V8' }),
        h('circle', { cx: 12, cy: 14, r: 1.6 }),
        h('path', { d: 'M16.4 15.6 18 17.2' }))
    }

    function MarketPage() {
      return h('div', { className: 'dsmm-page' },
        h('div', { className: 'dsmm-page-head' },
          h('h2', { className: 'dsmm-page-title' }, (isEn() ? 'Plugin market' : '插件市场'),
            h('span', { style: { fontSize: 11, opacity: .5, marginLeft: 8, fontWeight: 400 }, title: versionLabel() }, versionLabel()))),
        h('div', { className: 'dsmm-page-scroll' },
          h(MarketPanel)))
    }

    // A face exposing the Host Remote operations to components. Built once per ctx.
    function makeFace(ctx) {
      // Mirror dsh-market-pro's version-choice logic: prerelease = any '-' in version,
      // default picks non-blocked/non-deprecated/non-prerelease; registry candidate
      // additionally requires a bundle and no incompatibility.
      function isPrereleaseVersion(v) { return String(v || '').includes('-') }
      // Compare two semver-ish versions (numeric parts only); returns true if a > b.
      function versionNewer(a, b) {
        const pa = String(a || '').split('-')[0].replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0)
        const pb = String(b || '').split('-')[0].replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0)
        for (let i = 0; i < 3; i++) { if ((pa[i] || 0) > (pb[i] || 0)) return true; if ((pa[i] || 0) < (pb[i] || 0)) return false }
        return false
      }
      // Normalize semver-ish versions for equality: strip leading v and +build,
      // pad core to 3 segments (1.2 == 1.2.0), and keep the full prerelease
      // suffix (so 1.2.3-rc-1 != 1.2.3-rc-2 and 1.2.3-rc.1 != 1.2.3).
      function normalizeVersion(v) {
        const s = String(v || '').trim().replace(/^v/i, '').split('+')[0]
        const i = s.indexOf('-')
        const core = i < 0 ? s : s.slice(0, i)
        const pre = i < 0 ? '' : s.slice(i + 1)
        if (!/^\d+(?:\.\d+){0,2}$/.test(core)) return ''
        const parts = core.split('.').map(n => parseInt(n, 10) || 0)
        while (parts.length < 3) parts.push(0)
        return parts.join('.') + (pre ? '-' + pre : '')
      }
      function sameVersion(a, b) {
        const sa = String(a || ''), sb = String(b || '')
        if (!sa || !sb) return false
        if (sa === sb) return true
        const na = normalizeVersion(sa), nb = normalizeVersion(sb)
        return !!(na && nb && na === nb)
      }
      function pickDefaultUpdateChoice(list, allowPre) {
        return list.find(x => !x.blocked && !x.deprecated && (allowPre || !x.prerelease))
      }
      function pickRegistryUpdateCandidate(list, allowPre) {
        return list.find(x => x.bundle && !x.incompatible && !x.deprecated && (allowPre || !x.prerelease))
      }
      // listBundles arg shape: current DSH (0.3.0-rc.2) REQUIRES exactly one arg
      // ({names?}); calling it with zero args throws "expected 1 argument(s), got 0".
      // Default to the one-arg form; only fall back to zero-arg for older hosts.
      // Must be async + await: generated-remote arg validation rejects asynchronously,
      // so a synchronous try/catch cannot catch it.
      async function listBundles(names) {
        const pm = ctx.remote.pluginManager
        try {
          return await pm.listBundles(names ? { names } : {})
        } catch (e) {
          try { return await pm.listBundles() }
          catch { return { ok: false, error: { message: String(e?.message || e) } } }
        }
      }
      return {
        listBundles,
        setEnabled(name, enabled) {
          return ctx.remote.pluginManager.setBundleEnabled(name, enabled)
        },
        removeBundle(name) {
          return ctx.remote.pluginManager.removeBundle(name)
        },
        newId() { return (globalThis.crypto?.randomUUID?.() || ('mm-' + Date.now() + '-' + Math.random())) },
        async install(spec, requestId) {
          return await ctx.remote.pluginManager.installBundle(spec, { enabled: true, requestId })
        },
        async cancelInstall(requestId) {
          // Do not swallow errors: the UI must tell "cancelled" from "too-late" /
          // "not-running" / a failed call instead of always claiming success.
          return await ctx.remote.pluginManager.cancelInstall(requestId)
        },
        // Subscribe to install/update progress if the host exposes the events.
        onInstallState(cb) {
          try {
            if (ctx.remote.$on) return ctx.remote.$on('plugin-manager/install-state', cb) || (() => {})
          } catch {}
          return () => {}
        },
        onUpdateState(cb) {
          try {
            if (ctx.remote.$on) return ctx.remote.$on('plugin-manager/update-state', cb) || (() => {})
          } catch {}
          return () => {}
        },
        // Step 1: inspect what can be updated, WITHOUT changing anything.
        async checkUpdates() {
          const listed = await listBundles()
          if (!listed.ok) throw new Error(listed.error?.message || 'listBundles failed')
          // registry sources: standard listVersions-based update. git sources:
          // try listVersions too (some git bundles expose versions), and expose a
          // clear note if the host has no index service to resolve a commit spec.
          const targets = listed.value.filter(b => b.installed && (b.update === 'registry' || b.update === 'git') && !b.readOnlyReason)
          const plan = []
          const errors = []
          const notes = []
          for (const b of targets) {
            if (b.update === 'git') {
              // git updates need a pinned commit spec from an index service that
              // this self-built market does not host. Be honest instead of faking it.
              notes.push(isEn() ? `${b.name}: git-sourced — update manually in the official Plugins manager` : `${b.name}: git 源——需在官方插件管理器手动更新`)
              continue
            }
            try {
              const lv = await ctx.remote.pluginManager.listVersions(b.name, {})
              if (!lv || !lv.ok) { errors.push(`${b.name}: ${redactSensitive(lv?.error?.message || lv?.error?.code || 'listVersions failed')}`); continue }
              if (lv.value.status !== 'listed') { errors.push(`${b.name}: ${lv.value.reason || 'not listed'}`); continue }
              const list = lv.value
              // market-pro: candidates are versions newer than installed; mark blocked
              // ones for an actionable "update DSH / plugin" hint instead of silently hiding.
              // Only consider versions STRICTLY newer than installed: updating to
              // the same/older version is a no-op and leaves the "updatable" badge on.
              const newer = (list.versions || []).filter(v => versionNewer(v.version, list.installed))
              const choices = newer.map(v => ({
                version: v.version,
                prerelease: isPrereleaseVersion(v.version),
                deprecated: v.deprecated,
                bundle: !!v.bundle,
                incompatible: v.incompatible,
                blocked: v.incompatible ? (v.incompatible.requirements || 'incompatible') : undefined,
              }))
              // Prefer a compatible bundle candidate; if none, fall back to any
              // non-blocked version so the user can still act (marked with warnings).
              const cand = pickRegistryUpdateCandidate(choices, false) || pickDefaultUpdateChoice(choices, false)
              if (cand) plan.push({ name: b.name, from: list.installed, to: cand.version, registry: list.registry,
                blocked: choices.filter(c => c.blocked).length, choices: choices.length })
            } catch (ex) { errors.push(`${b.name}: ${redactSensitive(ex?.message ?? ex)}`) }
          }
          // Always surface query errors — even when there are real updates — so a
          // partial check is not mistaken for a complete one (honesty over tidiness).
          if (errors.length) plan.push({ name: '__error__', note: errors.join(' | ') })
          for (const n of notes) plan.push({ name: '__info__', note: n })
          return plan
        },
        // Step 2: update a single planned item, returning a result row.
        async updateOne(p) {
          try {
            const requestId = (globalThis.crypto?.randomUUID?.() || ('mm-' + Date.now() + '-' + Math.random()))
            const r = await ctx.remote.pluginManager.updateBundle(p.name, p.to, { registry: p.registry, requestId })
            // r.ok means the CALL succeeded, not the change — unwrapChange reads application.
            const res = unwrapChange(r)
            const changed = res.ok
            // Host may bury the failure reason deep; unwrapChange collects the known slots.
            let errMsg = res.error
            if (!errMsg) { try { const d = JSON.stringify(r); errMsg = d && d.length > 6 ? redactSensitive(d.slice(0, 240)) : '' } catch {} }
            let verify = ''
            if (changed) {
              try {
                const after = await listBundles()
                const row = after.ok && (after.value || []).find(b => b.name === p.name)
                if (row) verify = String(row.version || '')
              } catch {}
            }
            // A claimed "applied" that didn't actually move the version is a failure.
            const reallyApplied = changed && (!verify || sameVersion(verify, p.to))
            const unverified = changed && !verify
            const reason = !changed ? (errMsg || (res.application ? `application=${res.application}` : 'update did not apply'))
              : unverified ? STR[isEn() ? 'en' : 'zh'].unverified
              : (!reallyApplied ? (isEn()
                ? `version still ${verify || p.from} (expected ${p.to})`
                : `版本仍是 ${verify || p.from}（期望 ${p.to}）`) : '')
            return { name: p.name,
              ok: reallyApplied,
              unverified,
              registry: p.registry,
              from: p.from, to: p.to,
              restart: res.restart,
              actuallyAt: verify,
              reason }
          } catch (ex) { return { name: p.name, ok: false, registry: p.registry, from: p.from, to: p.to, reason: redactSensitive(ex?.message ?? ex) } }
        },
      }
    }

    return {
      inject: ['slots', 'remote', 'remote.pluginManager', 'remote.pluginInventory', 'remoteAccess', 'layout'],
      apply(ctx) {
        faceRef = makeFace(ctx)
        // The npm-backed tabs need no Host access. The Installed tab reads and updates
        // plugins through pluginManager Remote, which must run inside a grant lifecycle.
        ctx.effect(() => {
          const offHome = ctx.slots.inject('plugins.tab', () => ctx.slots.register({
            name: 'plugins.tab', id: 'dsh-my-market', order: -1,
            label: () => isEn() ? 'Discover' : '发现',
          }, guard(MarketPanel, 'tab')))
          const offSide = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
            name: 'sidebar.panellist', id: 'dsh-my-market', order: 40,
            label: () => isEn() ? 'Plugin market' : '插件市场',
          }, guard(MarketIcon, 'sidebar')))
          const offMain = ctx.slots.inject('main', () => {
            // Mirror dsh-market-pro: the main slot registration must carry an
            // `inject` option (its props provider). Without it the host marks
            // the slot data-slot-error="main" and renders a blank panel.
            try { ctx.layout?.selectPanel?.('dsh-my-market') } catch (_) {}
            return ctx.slots.register({
              name: 'main', key: 'dsh-my-market',
              inject: () => ({}),
            }, guard(MarketPage, 'main'))
          })
          let offAccess
          if (ctx.remoteAccess && typeof ctx.remoteAccess.whenAccess === 'function') {
            offAccess = ctx.remoteAccess.whenAccess('pluginManager/listBundles', function* () {
              yield ctx.remote.$on?.('plugin-manager/changed', () => {})
            })
          }
          return () => { offHome?.(); offSide?.(); offMain?.(); offAccess?.() }
        }, 'dsh-my-market: pages')
      },
    }
  },
})
