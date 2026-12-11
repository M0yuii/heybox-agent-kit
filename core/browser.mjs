/**
 * Agent专用有头 Edge + CDP 控制（零依赖，只用 Node 24 内置 WebSocket / fetch）
 *
 * 设计要点（来自阶段 0 实测与踩坑）：
 *   · 独立 --user-data-dir 一定起独立进程树，不会被用户已开的 Edge 接管
 *   · --remote-debugging-port=0 让系统分配端口，从 DevToolsActivePort 读实际值
 *   · 关浏览器优先 Browser.close（优雅落盘），只有超时才兜底 taskkill，
 *     且必须校验命令行含Agent专属 user-data-dir —— 绝不按进程名杀
 *   · 全程 --no-proxy-server，小黑盒流量强制直连
 */
import { spawn, execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

export const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
]

export const HEYBOX_HOME = 'https://www.xiaoheihe.cn/app/bbs/home'

/** 找 Edge 可执行文件 */
export function findEdge() {
  for (const p of EDGE_CANDIDATES) {
    try {
      if (fs.existsSync(p)) return p
    } catch {}
  }
  return null
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 极简 CDP 客户端：一条 WebSocket 连接 + 自增 id + 事件订阅 */
export class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map()
  }

  async connect(timeoutMs = 15000) {
    const WS = globalThis.WebSocket
    if (typeof WS !== 'function') {
      throw new Error('Node 没有内置 WebSocket（需要 Node 22+）')
    }
    this.ws = new WS(this.wsUrl)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), timeoutMs)
      this.ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      })
      this.ws.addEventListener('error', (e) => {
        clearTimeout(timer)
        reject(new Error('CDP WebSocket 错误: ' + (e && e.message)))
      })
    })
    // ─────────────────────────────────────────────────────────────
    // 2026-12-07 补：WebSocket 断开时立刻让所有挂着的请求失败。
    //
    // 踩到的现象：页面导航时 WS 断了（readyState=3），
    // 但 pending 里的请求没人管，只能干等 30 秒超时。
    // 用户那边看到的就是「卡了 30 秒才报错」。
    //
    // 修法：监听 close，立刻 reject 掉所有 pending，报错说人话。
    // ─────────────────────────────────────────────────────────────
    this.ws.addEventListener('close', () => {
      const n = this.pending.size
      for (const [, p] of this.pending) {
        try {
          p.reject(new Error(
            `CDP WebSocket 断了（热窗口失效，需要重建浏览器）${n ? `；这次连带 ${n} 个挂着的请求一起失败` : ''}`,
          ))
        } catch {}
      }
      this.pending.clear()
    })
    this.ws.addEventListener('message', (ev) => {
      let msg
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data))
      } catch {
        return
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message || 'CDP 错误'))
        else resolve(msg.result)
        return
      }
      if (msg.method) {
        const ls = this.listeners.get(msg.method)
        if (ls) for (const fn of ls) {
          try {
            fn(msg.params)
          } catch {}
        }
      }
    })
    return this
  }

  send(method, params = {}, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      if (!this.ws) return reject(new Error('CDP 未连接'))
      const id = this.nextId++
      // 2026-12-07 用户立第④条：报错必须说人话（卡在哪一步 + 真实原因）。
      // 以前只抛「CDP 调用超时: Runtime.evaluate」——
      // 看不出是「页面卡死」「WS 断了」还是「并发撞车」，等于没说。
      // 现在带上：超时时长、页面 URL、以及最常见的三种成因提示。
      const startedAt = Date.now()
      const timer = setTimeout(() => {
        this.pending.delete(id)
        const spent = Math.round((Date.now() - startedAt) / 1000)
        const url = this.lastUrl || '(还没读到页面地址)'
        const wsState = this.ws && this.ws.readyState
        // WebSocket.OPEN === 1
        const hint = wsState !== 1
          ? `WebSocket 已经断了（readyState=${wsState}），这个热窗口废了，需要重建浏览器`
          : '页面没响应这条命令。常见原因：① 页面卡死/正在弹验证码 ② 两条只读调用同时抢同一个热窗口（读帖没有加锁） ③ 浏览器窗口被关掉了'
        reject(new Error(`CDP 调用超时: ${method}（等了 ${spent} 秒；页面=${url}；${hint}）`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, [])
    this.listeners.get(method).push(fn)
  }

  /** 在页面里执行 JS，返回 JSON 化的结果 */
  async eval(expression, timeoutMs = 30000) {
    // 顺手记下最近一次查询页面地址的结果，超时报错时能告诉用户「卡在哪个页面」
    // （2026-12-07 第④条：报错要说人话）
    if (typeof expression === 'string' && /^\s*location\.href\s*$/.test(expression)) {
      try {
        const r0 = await this.send(
          'Runtime.evaluate',
          { expression, returnByValue: true, awaitPromise: true },
          timeoutMs,
        )
        this.lastUrl = r0 && r0.result ? String(r0.result.value) : '(空)'
        return this.lastUrl
      } catch (e) {
        throw e
      }
    }
    const r = await this.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      timeoutMs,
    )
    if (r && r.exceptionDetails) {
      const ed = r.exceptionDetails
      const desc =
        (ed.exception && (ed.exception.description || ed.exception.value)) ||
        ed.text ||
        'unknown'
      throw new Error('页面 JS 异常: ' + String(desc).slice(0, 400))
    }
    return r && r.result ? r.result.value : undefined
  }

  close() {
    try {
      if (this.ws) this.ws.close()
    } catch {}
    this.ws = null
  }

  /**
   * 判断这条连接是不是废了（2026-12-07 加）
   * WebSocket.OPEN === 1；CLOSING 2 / CLOSED 3 都算废。
   */
  isDead() {
    return !this.ws || this.ws.readyState !== 1
  }

  /**
   * 重连到「当前」页面 target（2026-12-07 加）
   *
   * 为什么需要：页面导航时 Chrome 可能把旧的 page target 换掉，
   * 旧 WS 随之关闭（readyState=3）。这时不重连就只能干等超时。
   *
   * 做法：重新问 /json/list 拿当前活着的 page target，连它的 WS。
   * 拿不到就抛错，让上层决定「重建浏览器」。
   *
   * @param {number} port CDP 端口
   * @returns {Promise<{url:string, id:string}>} 重连后的页面信息
   */
  async reconnect(port) {
    try {
      if (this.ws) this.ws.close()
    } catch {}
    this.ws = null
    this.pending.clear()

    const page = await getPageTarget(port, 8000)
    if (!page) throw new Error('重连失败：找不到活着的页面 target')
    this.wsUrl = page.webSocketDebuggerUrl
    await this.connect(10000)
    return { url: page.url || '', id: page.id || '' }
  }
}

/** 读 DevToolsActivePort：第 1 行端口，第 2 行 browser WS 路径 */
export function readDevToolsPort(userDataDir) {
  const f = path.join(userDataDir, 'DevToolsActivePort')
  try {
    const raw = fs.readFileSync(f, 'utf8')
    const lines = raw.split(/\r?\n/).filter(Boolean)
    if (lines.length < 2) return null
    const port = parseInt(lines[0], 10)
    if (!Number.isFinite(port) || port <= 0) return null
    return { port, wsPath: lines[1] }
  } catch {
    return null
  }
}

/**
 * 启动前清掉「同一个 profile 的残留进程」。
 *
 * 为什么必须做：Edge 用 --user-data-dir 时，如果上次异常退出留下进程，
 * 新实例会把命令转给旧实例然后自己退出，DevToolsActivePort 永远不出现
 * （实测表现为「等不到 DevToolsActivePort」）。
 * 只杀命令行里含**本 profile 路径**的进程，绝不按进程名杀。
 */
/**
 * 擦掉会话恢复痕迹
 *
 * 2026-12-06：强杀留下的 Sessions 会让 Edge 下次启动恢复标签页（就是那堆空白页）。
 * 只删会话文件，**绝不碰 Preferences** —— 那里有登录态相关的数据，动它会掉登录。
 * （试过改 exit_type=Normal，但 27KB JSON 手改风险大于收益，不做。）
 */
function normPathForMatch(p) {
  return String(p || '')
    .replace(/^"+|"+$/g, '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

/** 从 Edge 命令行里精确提取 --user-data-dir 参数值，不做前缀模糊匹配 */
export function extractUserDataDir(cmdLine) {
  const s = String(cmdLine || '')
  const m = s.match(/--user-data-dir=(?:"([^"]+)"|([^\s]+))/i)
  if (!m) return null
  return normPathForMatch(m[1] || m[2] || '')
}

/** 判断某条进程记录是否明确属于本实例启动的 Edge（无法核实归属时一律返回 false） */
export function isOwnedEdgeProcess(proc, { userDataDir, pid, instanceId } = {}) {
  if (!proc) return false
  const cmd = String(proc.CommandLine || '')
  if (instanceId && cmd.includes(`--heybox-agent-instance=${instanceId}`)) {
    return true
  }
  const targetDir = userDataDir ? normPathForMatch(path.resolve(userDataDir)) : null
  const procDir = extractUserDataDir(cmd)
  if (!targetDir || !procDir) return false
  if (pid && Number(proc.ProcessId) === Number(pid)) {
    return procDir === targetDir
  }
  return false
}

/** 仅清理确认属于本实例启动的残留进程，绝不误杀同前缀或其他实例的 Edge，也不动未知归属的会话恢复文件 */
export async function killOwnedEdge({ userDataDir, pid, instanceId } = {}) {
  if (!pid && !instanceId) return []
  const procs = await listEdgeProcesses()
  const victims = procs
    .filter((p) => isOwnedEdgeProcess(p, { userDataDir, pid, instanceId }))
    .map((p) => p.ProcessId)
  if (!victims.length) return []
  for (const v of victims) {
    await new Promise((res) =>
      execFile('taskkill', ['/PID', String(v), '/T', '/F'], { timeout: 8000, windowsHide: true }, () => res()),
    )
  }
  await sleep(600)
  return victims
}

/** 找一个空闲端口（用 net 试探，不占用） */
function findFreePort(start = 9300, end = 9400) {
  return new Promise((resolve) => {
    let port = start
    const tryNext = () => {
      if (port > end) return resolve(null)
      const srv = net.createServer()
      srv.once('error', () => { port += 1; tryNext() })
      srv.once('listening', () => {
        const p = port
        srv.close(() => resolve(p))
      })
      srv.listen(port, '127.0.0.1')
    }
    tryNext()
  })
}

/** 探测某个端口上有没有 CDP 在听 */
/** 探测某个端口上有没有 CDP 在听（导出给热窗口复用判断用） */
export async function probeCdp(port, timeoutMs = 1200) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return null
    const j = await res.json()
    return j && j.webSocketDebuggerUrl ? j.webSocketDebuggerUrl : null
  } catch {
    return null
  }
}

/**
 * 启动Agent专属有头 Edge，返回 { proc, port, browserWs, pid, userDataDir }
 *
 * ⚠️ 两条铁律，改之前先看这段（2026-12-06 真机踩出来的）：
 *
 * ① **绝不能带 URL 启动**。
 *    Edge 有进程单例：命令行里带 URL 时，它认为「要在现有会话打开网页」，
 *    会把请求转交给用户那个常驻主进程（--win-session-start），然后自己退出。
 *    结果 CDP 端口永远起不来，而且会在用户桌面上另开一个窗口堆满标签页
 *    （实测堆了 5 个小黑盒 + 4 个 about:blank，被用户抓到）。
 *    不带 URL 时才会走独立进程，CDP 正常。
 *    → 要打开的页面，拿到 CDP 之后用 Page.navigate 去开。
 *
 * ② **失败必须清理**。
 *    任何一步失败都要把已经起来的进程杀掉，不能留窗口在桌面上。
 */
export async function launchEdge({ userDataDir, waitMs = 45000 }) {
  const edge = findEdge()
  if (!edge) throw new Error('找不到 Edge 可执行文件')

  fs.mkdirSync(userDataDir, { recursive: true })

  const port = await findFreePort()
  if (!port) throw new Error('找不到空闲端口')

  const instanceId = crypto.randomUUID()
  const args = [
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${port}`,
    `--heybox-agent-instance=${instanceId}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--no-proxy-server',
    '--disable-features=Translate',
    '--disable-session-crashed-bubble',
    '--hide-crash-restore-bubble',
  ]

  let browserWs = null
  let proc = null
  try {
    for (let attempt = 1; attempt <= 3; attempt++) {
      proc = spawn(edge, args, { detached: true, stdio: 'ignore', windowsHide: false })
      proc.unref()

      const deadline = Date.now() + waitMs
      while (Date.now() < deadline) {
        browserWs = await probeCdp(port)
        if (browserWs) break
        await sleep(300)
      }
      if (browserWs) break

      await killOwnedEdge({ userDataDir, pid: proc.pid, instanceId })
      await sleep(1200)
    }
    if (!browserWs) throw new Error('Edge 起不来（CDP 端口没响应）')
  } catch (e) {
    // 铁律 ②：只清理本实例刚拉起的进程，绝不误杀外部窗口
    try {
      await killOwnedEdge({ userDataDir, pid: proc && proc.pid, instanceId })
    } catch {}
    throw e
  }

  return { proc, pid: proc.pid, instanceId, port, browserWs, userDataDir, edge }
}

/**
 * 开启焦点模拟，让页面认为自己是可见的（2026-12-07 真机定案）
 *
 * ⚠ 这是传图失败的真凶，卡了两个多小时：
 *
 *   **通过 CDP 远程调试连接的页面，`document.visibilityState` 默认是 `hidden`。**
 *   实测六种启动方式（detached / 不 detached / 给 URL / 不给 URL /
 *   --start-maximized / Browser.setWindowBounds / Page.bringToFront）**全是 hidden**。
 *   和 --no-startup-window 无关，和窗口有没有显示也无关。
 *
 *   而 **Chromium 在文档不可见时不触发文件选择器** ——
 *   点上传区收不到 `Page.fileChooserOpened`，`DOM.setFileInputFiles` 无从下手。
 *
 *   更坑的是它间歇性：之前偶尔能成，是因为页面碰巧还没被判定 hidden，
 *   或者用户手动点过窗口给了真实焦点。表现就是「同一套代码有时通有时不通」，
 *   害我先后误判成遮罩、稳定判据、手势时序、验证码。
 *
 *   解法：`Emulation.setFocusEmulationEnabled({ enabled: true })`
 *     · 调用前：visibilityState = "hidden"
 *     · 调用后：visibilityState = "visible"
 *   实测调用后「真实鼠标点击 → 动态造 input → 收到 fileChooserOpened」整条链路通。
 *
 * 每个新页面（包括 Target.createTarget 造出来的）都要调一次。
 *
 * @returns {Promise<boolean>} 是否成功开启
 */
export async function enableFocusEmulation(pageCdp, log = null) {
  const say = (m) => { try { if (typeof log === 'function') log(m) } catch {} }
  try {
    await pageCdp.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  } catch (e) {
    say('焦点模拟命令失败：' + ((e && e.message) || e))
    return false
  }
  // 单独读回，读失败不影响返回值判断
  let vis = 'unknown'
  try { vis = await pageCdp.eval('document.visibilityState') } catch {}
  say(`焦点模拟已开，visibilityState=${vis}`)
  return vis === 'visible'
}

/** 通过 CDP 拿页面目标（跳过 devtools:// 等内部页） */
export async function getPageTarget(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
        // 强制直连，不吃系统代理
        signal: AbortSignal.timeout(4000),
      })
      if (res.ok) {
        const list = await res.json()
        const page = (list || []).find(
          (t) => t.type === 'page' && !String(t.url || '').startsWith('devtools://'),
        )
        if (page && page.webSocketDebuggerUrl) return page
      }
    } catch {}
    await sleep(300)
  }
  return null
}

/**
 * 列出所有 msedge 进程的命令行（用于精确判断某个 user-data-dir 是否在跑）
 *
 * ⚠️ 2026-12-06 修的真 bug：
 *   原来这里 execFile('pwsh', ...) —— **这台机器根本没装 pwsh**（只有 Windows 自带的
 *   powershell.exe）。execFile 报 ENOENT，回调里 `if (err) return resolve([])` 把它
 *   静默吞成空数组。
 *   后果：killStaleProfile 永远杀不掉残留、isOwnProfileRunning 永远说「没在跑」。
 *   表现是「Edge 起不来 / CDP 等不到 / 一卡 139 秒」——我查了半天以为是浏览器的问题。
 *
 *   教训：**「查不到」和「没有」必须分开**。静默 resolve([]) 让失败伪装成空结果，
 *   比直接抛错难查十倍。
 *
 *   现在改成三级兜底，且都只用系统自带命令：
 *     ① wmic（Win10/11 自带，最省事）
 *     ② powershell.exe（一定有）
 *     ③ 都失败 → 抛错，不再假装「没有进程」
 */
export function listEdgeProcesses() {
  return new Promise((resolve, reject) => {
    const wmicArgs = ['process', 'where', "name='msedge.exe'", 'get', 'ProcessId,CommandLine', '/format:csv']

    execFile('wmic', wmicArgs, { timeout: 20000, windowsHide: true }, (err, stdout) => {
      if (!err && stdout && /msedge/i.test(stdout)) {
        const out = []
        for (const line of stdout.split(/\r?\n/)) {
          const t = line.trim()
          if (!t || /^Node,CommandLine,ProcessId$/i.test(t)) continue
          // CSV: Node,CommandLine,ProcessId —— CommandLine 里可能有逗号，所以从两头切
          const firstComma = t.indexOf(',')
          const lastComma = t.lastIndexOf(',')
          if (firstComma < 0 || lastComma <= firstComma) continue
          const cmd = t.slice(firstComma + 1, lastComma).replace(/^"|"$/g, '')
          const pid = t.slice(lastComma + 1).trim()
          if (!/^\d+$/.test(pid)) continue
          out.push({ ProcessId: Number(pid), CommandLine: cmd })
        }
        if (out.length) return resolve(out)
      }

      // 兜底：powershell.exe（这台机器一定有）
      const psArgs = [
        '-NoProfile',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"name='msedge.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
      ]
      execFile('powershell.exe', psArgs, { timeout: 20000, windowsHide: true }, (err2, stdout2) => {
        if (err2) {
          // 两条路都失败 → 抛错，绝不假装「没有进程」
          return reject(new Error('查不到 msedge 进程：' + String(err2.message || err2).slice(0, 120)))
        }
        const trimmed = String(stdout2 || '').trim()
        if (!trimmed) return resolve([])
        try {
          const j = JSON.parse(trimmed)
          const arr = Array.isArray(j) ? j : [j]
          resolve(arr.filter(Boolean))
        } catch (parseErr) {
          reject(new Error('解析 msedge 进程列表失败：' + String((parseErr && parseErr.message) || parseErr).slice(0, 120)))
        }
      })
    })
  })
}

/**
 * 检查本实例 Edge 进程状态（三态）：
 * - 'running'    : 明确命中归属（instanceId 或 pid + 精确 userDataDir）
 * - 'unverified' : 目标 pid 仍在进程列表中，但命令行缺失/无法核实归属（绝不当成已退出，也不误杀）
 * - 'exited'     : 既无归属进程，目标 pid 也已不在进程列表中
 */
export async function checkOwnedEdgeStatus({ userDataDir, pid, instanceId } = {}, deps = {}) {
  if (!pid && !instanceId) return 'exited'
  const listFn = typeof deps.listEdgeProcesses === 'function' ? deps.listEdgeProcesses : listEdgeProcesses
  const procs = await listFn()
  if (procs.some((p) => isOwnedEdgeProcess(p, { userDataDir, pid, instanceId }))) {
    return 'running'
  }
  if (pid && procs.some((p) => Number(p && p.ProcessId) === Number(pid))) {
    return 'unverified'
  }
  return 'exited'
}

/** 本实例启动的 Edge 进程是否仍在运行 */
export async function isOwnedEdgeRunning({ userDataDir, pid, instanceId } = {}, deps = {}) {
  return (await checkOwnedEdgeStatus({ userDataDir, pid, instanceId }, deps)) === 'running'
}

/**
 * 优雅关闭：优先 Browser.close；超时才兜底 taskkill，
 * 且严格只关闭确认属于本实例（instanceId / pid + 精确 userDataDir）的进程。
 * 将「无法核实进程归属（unverified）」与「已退出（exited）」严格区分：
 * - unverified 时不误杀、不返回成功，保留窗口并提示「尚未确认关闭，可重试」
 * - 只有确认进程已退出（exited）才返回 ok: true, closed: true
 */
export async function closeEdge({ browserCdp, userDataDir, pid, instanceId, timeoutMs = 12000 }, deps = {}) {
  const result = { ok: false, closed: false, unverified: false, method: 'none', killedPids: [], error: null }
  if (!browserCdp && !pid && !instanceId) {
    return { ...result, ok: true, closed: false, method: 'none' }
  }
  const killFn = typeof deps.killOwnedEdge === 'function' ? deps.killOwnedEdge : killOwnedEdge
  try {
    if (browserCdp) {
      await browserCdp.send('Browser.close', {}, 4000)
      result.method = 'browser.close'
    }
  } catch (e) {
    result.error = String((e && e.message) || e)
  }

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const st = await checkOwnedEdgeStatus({ userDataDir, pid, instanceId }, deps)
      if (st === 'exited') {
        return { ...result, ok: true, closed: true, unverified: false, error: null }
      }
      if (st === 'unverified') {
        return {
          ...result,
          ok: false,
          closed: false,
          unverified: true,
          method: 'unverified',
          error: '无法确认进程归属，尚未确认关闭，可重试',
        }
      }
    } catch (e) {
      result.error = String((e && e.message) || e)
      break
    }
    await sleep(300)
  }

  // 兜底：仅杀确认属于本实例的进程
  try {
    const victims = await killFn({ userDataDir, pid, instanceId })
    if (victims.length) {
      result.killedPids = victims
      result.method = 'taskkill'
    }
    const finalStatus = await checkOwnedEdgeStatus({ userDataDir, pid, instanceId }, deps)
    if (finalStatus === 'exited') {
      return { ...result, ok: true, closed: true, unverified: false, error: null }
    }
    if (finalStatus === 'unverified') {
      return {
        ...result,
        ok: false,
        closed: false,
        unverified: true,
        method: 'unverified',
        error: '无法确认进程归属，尚未确认关闭，可重试',
      }
    }
    return {
      ...result,
      ok: false,
      closed: false,
      unverified: false,
      error: '浏览器进程仍在运行，尚未确认关闭，可重试',
    }
  } catch (e) {
    return { ...result, ok: false, closed: false, unverified: false, error: String((e && e.message) || e) }
  }
}

export { sleep }
