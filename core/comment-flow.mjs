/**
 * 有头 Edge 站内流程：读帖 + 发评论（共用同一个浏览器实例）
 *
 * 设计（按用户 2026-12-06 定下的口径）：
 *   · xhh_read 改走有头 Edge 站内点击，不再碰 /bbs/app/link/tree
 *   · 读完保持浏览器 60 秒热窗口，xhh_comment 直接复用，不用重新起窗口
 *   · 全程站内点击进帖，绝不 navigate 到 /app/bbs/link/<id>
 *   · 出现验证码 / 登录失效 / 空壳 → 立刻收手，不点任何按钮
 *
 * 实测要点（phase0 已确认）：
 *   · 坐标点击卡片会被封面图吞掉 → 改用 a.click()
 *   · 评论框必须先 el.focus() 才能输入，否则 activeElement 一直是 none
 *   · 发送按钮 .link-reply__menu-btn.hb-color__btn--confirm 只在输入后才出现
 */
import fs from 'node:fs'
import {
  HEYBOX_HOME,
  launchEdge,
  getPageTarget,
  Cdp,
  closeEdge,
  probeCdp,
  sleep,
} from './browser.mjs'
import {
  HOME_CARD_LINK,
  SEARCH_CARD_LINK,
  SEARCH_PAGE_URL,
  DETAIL_CONTENT,
  DETAIL_COMMENT_LIST,
  REPLY_EDITOR,
  REPLY_SEND_BTN,
  CAPTCHA_TEXT_RE,
  LOGIN_BTN_RE,
  MIN_PAGE_TEXT_LEN,
  DETAIL_LOADED_JS,
} from './selectors.mjs'
// 真人节奏（2026-12-07 用户观察后要求）：落地缓冲 / 点击前停顿 / 进帖缓冲 / 防瞬跳
import {
  settlePage,
  settleDetail,
  humanClick,
  guardNavGap,
} from './human-rhythm.mjs'

/** 热窗口：读完之后浏览器保持多久，供 comment 复用 */
export const HOT_WINDOW_MS = 60 * 1000

/**
 * 撞验证码时窗口留多久。
 *
 * 2026-12-06 用户点掉的教训：撞了验证码我直接返回，窗口 60 秒后自动关，
 * 爸妈根本来不及点 —— 走浏览器本来就是为了「验证码能点掉」，结果点不到，等于白走。
 * 所以撞了之后窗口要**挂着不动**，留足时间让人来点。
 */
export const CAPTCHA_HOLD_MS = 10 * 60 * 1000

// ── 进程内的热浏览器（MCP 服务常驻，所以能跨工具调用复用）──
let hot = null // { cdp, browserCdp, pid, port, userDataDir, openedAt, postId, holdCaptcha }

/**
 * 跳转节奏状态（2026-12-07 用户要求第④点：防瞬间二次跳转）
 * 记「上次 Page.navigate 是什么时候」，两次导航之间强制隔够时间。
 */
const navState = { lastNavAt: 0 }

/** 当前是不是有「等爸妈点验证码」的窗口挂着 */
export function captchaHoldState() {
  if (!hot || !hot.holdCaptcha) return { active: false }
  return {
    active: true,
    heldMs: Date.now() - hot.openedAt,
    url: hot.url || '',
    leftMs: Math.max(0, CAPTCHA_HOLD_MS - (Date.now() - hot.openedAt)),
  }
}

/**
 * 当前热窗口的 CDP 端口（没有热窗口返回 0）。
 *
 * 给发帖那边用：发帖页挂的是腾讯 tcaptcha，和搜索/读帖不是一套风控，
 * 但解冻时要查的是**同一个窗口**，所以要能拿到它的端口。
 */
export function hotPort() {
  if (!hot) return 0
  return Number(hot.port || 0)
}

/** 当前热窗口的 cdp 句柄（没有返回 null）。只在同进程内用，别外传。 */
export function hotCdp() {
  return hot ? hot.cdp : null
}

/**
 * 懒检查：爸妈点完验证码了吗？
 *
 * 为什么不写后台常驻轮询：
 *   ① 挂 10 分钟就是 10 分钟的定时器，白烧资源；
 *   ② 只轮询「验证码 DOM 消失」不可靠 —— 弹窗关闭、超时、页面报错都会让它消失，
 *      那不叫「点完了」，叫「不知道跑哪去了」。
 *
 * 所以反过来查**正向成功特征**：页面真的显示出内容了，才算点完。
 * 而且只在下次调用 read/search/feed/comment 时查一次，零后台开销。
 *
 * 注意：本模块不 import state.mjs（避免循环依赖），所以这里只负责
 * 「报告状态 + 清 holdCaptcha 标记」，冷却由 server 层看到 cleared 后自己清。
 *
 * @returns {{held:boolean, cleared:boolean, expired?:boolean}}
 */
export async function tryCaptchaCleared() {
  if (!hot || !hot.holdCaptcha) return { held: false, cleared: false }

  // 挂太久了就别再赌，让它自然过期重建
  if (Date.now() - hot.openedAt > CAPTCHA_HOLD_MS) {
    return { held: true, cleared: false, expired: true }
  }

  try {
    const st = await pageState(hot.cdp)

    // 还看得见验证码 → 没点完
    if (st.captcha) return { held: true, cleared: false }
    if (st.loggedOut) return { held: true, cleared: false }

    // 正向特征：结构在 + 没有验证码节点。
    //
    // ⚠ 2026-12-07 用户立第⑤条铁律后重查这处：
    //   原来这里用纯字数门槛（详情页 800 / 发帖页 300），
    //   结果**短帖永远解冻不了** —— 用户那篇出道帖只有 591 字，
    //   验证码点完了，但因为 591 < 800，这函数一直返回「还没点完」，
    //   于是热窗口永远挂在 holdCaptcha 状态，谁也别想再用浏览器。
    //   改成结构判据：正文容器在 / 编辑器在，就是页面正常了。
    const st2 = await hot.cdp.eval(DETAIL_LOADED_JS)
    const ok = Boolean(st2 && st2.ok) && !st.pageCaptcha
    if (!ok) return { held: true, cleared: false }

    // 真点完了 → 自动解冻，下次调用不用再传 unfreeze
    hot.holdCaptcha = false
    hot.openedAt = Date.now()
    return { held: true, cleared: true }
  } catch {
    return { held: true, cleared: false }
  }
}

export function hotState() {
  if (!hot) return { active: false }
  const age = Date.now() - hot.openedAt
  // 挂着验证码的窗口不算「过期」，它有自己的时间窗
  const limit = hot.holdCaptcha ? CAPTCHA_HOLD_MS : HOT_WINDOW_MS
  return {
    active: age < limit,
    ageMs: age,
    postId: hot.postId,
    holdCaptcha: Boolean(hot.holdCaptcha),
  }
}

/** 关掉热浏览器（确认退出后才清除实例记录；失败或仍待确认时保留 hot 以便重试） */
export async function closeHot(deps = {}) {
  if (!hot) return { ok: true, closed: false, method: 'none', message: '当前没有由本实例打开的热浏览器' }
  const h = hot
  const doClose = typeof deps.closeEdge === 'function' ? deps.closeEdge : closeEdge
  try {
    const r = await doClose({
      browserCdp: h.browserCdp,
      userDataDir: h.userDataDir,
      pid: h.pid,
      instanceId: h.instanceId,
    })
    if (r && r.ok && r.closed) {
      hot = null
      try { h.cdp.close(); h.browserCdp.close() } catch {}
      return {
        ok: true,
        closed: true,
        method: r.method,
        killedPids: r.killedPids || [],
        error: null,
      }
    }
    // 关闭失败或仍待确认：保留 hot 状态以便用户再次重试
    return {
      ok: false,
      closed: false,
      unverified: Boolean(r && r.unverified),
      method: (r && r.method) || 'error',
      killedPids: (r && r.killedPids) || [],
      error: (r && r.error) || '浏览器尚未确认关闭，已保留会话记录，可重试',
    }
  } catch (e) {
    // 异常时同样保留 hot 以便重试
    return { ok: false, closed: false, method: 'error', error: String((e && e.message) || e) }
  }
}

/**
 * 撞验证码时的统一处理：**把窗口挂着不动，等爸妈来点**。
 *
 * 2026-12-06 用户点掉验证码那次的教训：
 *   原来撞了就直接 return，窗口 60 秒后自动关 —— 爸妈根本来不及点。
 *   走浏览器本来就是为了「验证码能点掉」，结果点不到，等于白走。
 *
 * 所以这里做三件事：
 *   ① 给 hot 打 holdCaptcha 标记（ensureBrowser 会因此用 10 分钟的长窗口）
 *   ② 刷新 openedAt（续命）
 *   ③ 绝不调 closeHot、绝不刷新页面（刷新会重新弹验证码，白点）
 *
 * @returns 统一格式的失败结果，带 needHuman:true 让上层知道要叫人
 */
function holdForCaptcha(h, message) {
  // 有些调用点（openPostInSite / extractDetail）手上只有 cdp，没有 h ——
  // 那就落到模块级的热窗口上，别让它们传 undefined 把标记丢了。
  const target = h || hot
  if (target) {
    target.holdCaptcha = true
    target.openedAt = Date.now()
  }
  return {
    ok: false,
    captcha: true,
    needHuman: true,
    holdMs: CAPTCHA_HOLD_MS,
    message: message || '撞验证码了，窗口留着了。',
  }
}

/**
 * 页面状态体检
 *
 * ⚠️ captcha 判定宁可误报，绝不能漏报（2026-12-06 教训）。
 *    我一度把它放宽成「关键词出现在短文本里才算」，结果真验证码（弹层/iframe，
 *    innerText 抓不到正文，页面只剩导航文字）被判成正常，一路往下走还去点发送。
 *    验证码会把惩罚从 2 小时升到 12 小时，不能赌。
 *
 *    现在：命中任意一条就算撞了 ——
 *      · 页面文字出现验证类关键词
 *      · 出现 geetest / captcha / 滑块 的 DOM
 *      · 页面文字异常少（< 600 字，说明正文被验证页顶掉了）
 */
/**
 * 当前页面的状态（验证码 / 掉登录 / 正文在不在）。
 *
 * 导出给发帖用 —— 2026-12-06 用户纠正：发帖页那个验证码和评论是同一套，
 * 不该各写一份判据。
 */
export async function pageState(cdp) {
  const captchaWords = ['验证码', '安全验证', '尝试太多', '点击次数过多', '操作过于频繁',
    '请完成验证', '滑动验证', '人机验证', '访问异常', '请稍后再试', '拖动滑块']
  return cdp.eval(`
    (() => {
      const t = (document.body && document.body.innerText) || ''
      const words = ${JSON.stringify(captchaWords)}
      const hasLoginBtn = [...document.querySelectorAll('button,a')]
        .some(el => el.offsetParent !== null && /^\\s*(登录|立即登录|扫码登录)\\s*$/.test((el.innerText||'').trim()))
      const hasUserAvatar = Boolean(
        document.querySelector('[class*="avatar"], [class*="user-info"], [class*="header-user"]')
      )
      const hitWords = words.filter(w => t.includes(w))
      // 验证码组件：geetest / 滑块 / iframe
      const captchaWidget = Boolean(
        document.querySelector('.geetest_panel, .geetest_holder, [class*="geetest"], ' +
          '[class*="captcha"], iframe[src*="captcha"], .nc_wrapper, #nc_1_wrapper, [class*="slider-verify"]')
      )
      // 页面被验证页顶掉时，正文会突然变得很短。
      // ⚠️ 这个阈值不能当 captcha 的唯一判据（实测正常详情页也会短），
      //    它只用来决定「冷却记 2 小时还是 12 小时」，见下面的 captcha 组合。
      const looksStripped = t.length > 0 && t.length < 1000
      // 在详情页时，正文容器必须在；不在就是被顶掉了
      const isDetailUrl = location.href.includes('/link/')
      const hasContentBox = Boolean(document.querySelector('${DETAIL_CONTENT}'))
      const detailBroken = isDetailUrl && !hasContentBox
      // 发帖页同理（2026-12-06 用户纠正：发帖页那个验证码和评论是同一套）。
      // 编辑器不在 = 被顶成验证页了。
      const isEditorUrl = location.href.includes('/creator/editor')
      const hasEditorBox = Boolean(document.querySelector('.ProseMirror'))
      const editorBroken = isEditorUrl && !hasEditorBox
      // Agent §24.1 记的「页面态」特征：正文一个字没有，只剩导航 + 「立即下载小黑盒APP」+ 页脚
      const pageLevelSign = /立即下载小黑盒|下载小黑盒APP/.test(t) && !hasContentBox && !hasEditorBox
      return {
        url: location.href,
        textLen: t.length,
        hasLoginBtn,
        loggedOut: hasLoginBtn && !hasUserAvatar,
        hitWords,
        captchaWidget,
        looksStripped,
        detailBroken,
        editorBroken,
        pageLevelSign,
        isEditorUrl,
        // captcha 只认「硬证据」：验证码组件 / 验证关键词 / 正文容器不见了。
        // 不看 textLen —— 那是软指标，正常页面也会短。
        captcha: captchaWidget || hitWords.length > 0 || detailBroken || editorBroken,
        // 页面态（重档，12 小时）：正文容器没了 + 出现下载 APP 的兜底页特征
        pageCaptcha: pageLevelSign || detailBroken || editorBroken,
        title: document.title,
      }
    })()
  `)
}

/** 首页卡片列表 */
async function listCards(cdp) {
  return cdp.eval(`
    (() => [...document.querySelectorAll('${HOME_CARD_LINK}')].map(a => {
      const m = (a.getAttribute('href') || '').match(/\\/link\\/(\\d+)/)
      if (!m) return null
      const txt = (a.innerText || '').trim()
      return { id: m[1], text: txt.slice(0, 120) }
    }).filter(Boolean))()
  `)
}

/** 滚一屏 */
async function scrollScreen(cdp) {
  await cdp.eval(`window.scrollBy(0, Math.floor(window.innerHeight * 0.85))`)
}

/**
 * 确保有一个可用的浏览器页面。热窗口内直接复用，否则新起。
 *
 * 注意：launchEdge 不带 URL（见那边的铁律 ①），所以这里负责导航到首页。
 */
export async function ensureBrowser({ profileDir, forceNew = false, log = () => {} }, deps = {}) {
  const closeHotFn = typeof deps.closeHot === 'function' ? deps.closeHot : closeHot
  const launchEdgeFn = typeof deps.launchEdge === 'function' ? deps.launchEdge : launchEdge
  const probeCdpFn = typeof deps.probeCdp === 'function' ? deps.probeCdp : probeCdp

  if (!forceNew && hot) {
    const age = Date.now() - hot.openedAt
    // 挂着验证码的窗口用长窗口（10 分钟），正常热窗口仍 60 秒。
    // 关键：绝不能让「过期」把等爸妈点的窗口判死 —— 那验证码就白弹了。
    const limit = hot.holdCaptcha ? CAPTCHA_HOLD_MS : HOT_WINDOW_MS
    if (age < limit) {
      // 判断「还活着」只看 CDP 端口通不通。
      // 不要用 listEdgeProcesses()：它要起子进程查 WMI，慢且可能失败，
      // 会被误判成「进程没了」然后白开一个新浏览器
      // ——实测就是这个 bug 导致 feed 抓到的帖子在 read 时全没了（首页被重新加载）。
      const alive = await probeCdpFn(hot.port, 2000)
      log(
        `ensureBrowser: hot age=${age}ms limit=${limit}ms hold=${Boolean(hot.holdCaptcha)} cdpAlive=${Boolean(alive)}`,
      )
      if (alive) {
        // 顺便确认页面还连得上
        try {
          await hot.cdp.eval('location.href')
          return { ...hot, reused: true }
        } catch {
          log('ensureBrowser: hot cdp 连不上页面，重建')
        }
      }
    } else {
      log(`ensureBrowser: hot expired age=${age}ms limit=${limit}ms hold=${Boolean(hot.holdCaptcha)}`)
    }
  }

  // 只要还存在上一个热窗口，启动新窗口前必须确认旧窗口已真正关闭；
  // 若仍待确认/关闭失败，保留原 hot 会话、暂缓本次启动并向用户返回重试提示，绝不复用同一资料目录硬起新 Edge。
  if (hot) {
    const closeRes = await closeHotFn()
    if (!closeRes || !closeRes.ok) {
      const msg = (closeRes && closeRes.error) || '上一个浏览器窗口尚未确认关闭，已保留原会话，可重试'
      throw new Error(`暂缓启动新浏览器：${msg}`)
    }
  }

  log('ensureBrowser: launching NEW browser')

  const L = await launchEdgeFn({ userDataDir: profileDir, waitMs: 45000 })
  const browserCdp = new Cdp(L.browserWs)
  await browserCdp.connect()

  // 不带 URL 启动，所以先要一个页面，再自己导航过去
  let page = await getPageTarget(L.port, 20000)
  if (!page) {
    try {
      await browserCdp.send('Target.createTarget', { url: 'about:blank' })
      await sleep(900)
      page = await getPageTarget(L.port, 15000)
    } catch {}
  }
  if (!page) {
    try { await closeEdge({ browserCdp, userDataDir: profileDir, pid: L.pid, instanceId: L.instanceId }) } catch {}
    throw new Error('拿不到页面目标')
  }

  const cdp = new Cdp(page.webSocketDebuggerUrl)
  await cdp.connect()
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')

  // 导航到首页（这一步是唯一该开页面的时候）
  //
  // ⚠️ 2026-12-07 用户观察后改：
  //   原来这里导航完**零停顿**就返回，紧接着 openPostInSite 又导航到帖子，
  //   浏览器里看到的是「首页闪一下 → 直接落到帖子页」，人类点不出这种速度。
  //   现在导航后先做落地缓冲（2.0~3.5 秒 + 轻微滚轮），再交出去。
  await cdp.send('Page.navigate', { url: HEYBOX_HOME })
  await settlePage(cdp, sleep, log, '开首页缓冲')
  navState.lastNavAt = Date.now()

  hot = {
    cdp,
    browserCdp,
    pid: L.pid,
    instanceId: L.instanceId,
    port: L.port,
    userDataDir: profileDir,
    openedAt: Date.now(),
    postId: '',
  }
  return { ...hot, reused: false }
}

/**
 * 站内点开指定帖子（从首页找卡片，最多滚 3 屏）
 * @returns {{ok:boolean, message?:string, captcha?:boolean, notFound?:boolean}}
 */
async function openPostInSite(cdp, postId, log) {
  // 先看是不是已经在目标帖
  const cur = await cdp.eval('location.href')
  if (String(cur).includes(`/link/${postId}`)) return { ok: true }

  // ─────────────────────────────────────────────────────────────
  // 2026-12-06 用户报的问题：搜索能搜到旧帖，但读不了 ——
  //   提示「这条帖滑出首页前排找不到了」。
  //
  // 根因：原来进帖只能「从首页卡片点进去」，靠滚屏找那张卡。
  //       首页只有随机的一批新帖，搜到的旧帖当然不在里面。
  //       搜索刚打通，这个限制立刻暴露出来。
  //
  // 改法：直接 Page.navigate 到帖子 URL。
  //       详情页是服务端渲染的独立路由，不依赖「先看见卡片」。
  //       点卡片那条路保留作兜底（万一直接导航被拦）。
  // ─────────────────────────────────────────────────────────────
  const directUrl = `https://www.xiaoheihe.cn/app/bbs/link/${postId}`
  log && log(`openPostInSite: 直接导航 ${directUrl}`)

  try {
    // ★ 第④点：防瞬间二次跳转。
    //   ensureBrowser 刚导航到首页，这里要是立刻再跳帖子，
    //   浏览器里就是「首页闪一下 → 落到帖子」，太假。
    //   这里会看距上次导航过了多久，不够就补足 2.5~4 秒。
    await guardNavGap(navState, sleep, log)
    await cdp.send('Page.navigate', { url: directUrl })
    // ★ 第③点：进帖后别秒读，先等页面自然渲染稳定
    await settleDetail(sleep, log, '进帖缓冲')
    await sleep(1200) // 原逻辑的额外等待保留，不缩短

    // ───────────────────────────────────────────────────────────
    // 2026-12-07 补：导航后 CDP 连接可能已经断了。
    //
    // 实测：Page.navigate 之后 WS 变成 readyState=3（Chrome 换掉了 page target），
    // 接下来的 Runtime.evaluate 要干等 30 秒才超时。
    // 用户那边看到的就是「卡了半分钟」。
    //
    // 修法：导航后先看连接活不活，断了就重连到当前页面 target。
    // ───────────────────────────────────────────────────────────
    if (cdp.isDead && cdp.isDead()) {
      log && log('openPostInSite: 导航后 CDP 连接断了，重连当前页面')
      try {
        const info = await cdp.reconnect(hot ? hot.port : 0)
        log && log(`openPostInSite: 重连成功，页面=${info.url}`)
        await cdp.send('Page.enable', {})
        await sleep(600)
      } catch (e) {
        log && log('openPostInSite: 重连失败 ' + ((e && e.message) || e))
        return { ok: false, message: '进帖后浏览器连接断了，没能重连上。让用户下次再试。' }
      }
    }

    let st0 = await pageState(cdp)
    if (st0.captcha) return holdForCaptcha(null, '进帖就撞验证码了。')
    if (st0.loggedOut) return { ok: false, message: '小黑盒掉登录了，得让爸爸重新扫一次码。' }

    // 直接导航成功：URL 对上了，且详情页真的渲染出来了
    //
    // ⚠️ 2026-12-07 改判据：以前是 `textLen >= 800`，把**短帖**误杀成空壳。
    //    用户报「198739799 打不开」，实测那篇全文只有 591 字但页面完全正常
    //    （正文、作者、评论都在）。改用结构判据，见 selectors.mjs 的 DETAIL_LOADED_JS。
    const loaded0 = await cdp.eval(DETAIL_LOADED_JS)
    if (String(st0.url).includes(`/link/${postId}`) && loaded0 && loaded0.ok) {
      log && log(`openPostInSite: 直接导航成功（${loaded0.why}）`)
      return { ok: true }
    }
    log && log(`openPostInSite: 直接导航没成 (url=${st0.url} len=${st0.textLen} why=${loaded0 && loaded0.why})，退回点卡片`)
  } catch (e) {
    log && log('openPostInSite: 直接导航异常 ' + (e && e.message) + '，退回点卡片')
  }

  // ── 兜底：老办法，从首页找卡片点进去 ──
  // ⚠️ 如果已经在首页，**绝不能重新导航**。
  //    首页每次加载都是新的一批随机帖子，重新导航会让 feed 刚抓到的卡片全部消失
  //    （实测：feed 抓到 4 篇，read 报「滑出首页前排找不到」，就是这个原因）。
  const cur2 = await cdp.eval('location.href')
  const onHome = String(cur2).includes('/app/bbs/home')
  if (!onHome) {
    const back = await cdp.eval(`
      (() => {
        const b = [...document.querySelectorAll('button,div,span,a')]
          .find(el => el.offsetParent && /^(返回|首页)$/.test((el.innerText || '').trim()))
        if (b) { b.click(); return 'clicked' }
        return 'none'
      })()
    `)
    if (back === 'none') {
      // 第④点：导航前防瞬跳 + 导航后落地缓冲
      await guardNavGap(navState, sleep, log)
      await cdp.send('Page.navigate', { url: HEYBOX_HOME })
      await settlePage(cdp, sleep, log, '回首页缓冲')
      navState.lastNavAt = Date.now()
    }
    await sleep(3200)
  }

  let st = await pageState(cdp)
  if (st.captcha) return holdForCaptcha(null, '一打开就撞验证码了。')
  if (st.loggedOut) return { ok: false, message: '小黑盒掉登录了，得让爸爸重新扫一次码。' }

  let cards = await listCards(cdp)
  let hit = cards.find((c) => c.id === String(postId))
  let scrolled = 0

  while (!hit && scrolled < 3) {
    await scrollScreen(cdp)
    scrolled += 1
    await sleep(1500 + Math.floor(Math.random() * 1000))
    cards = await listCards(cdp)
    hit = cards.find((c) => c.id === String(postId))
    st = await pageState(cdp)
    if (st.captcha) return holdForCaptcha(null, '滚动时撞验证码了。')
  }

  if (!hit) {
    // 2026-12-07 改文案：以前一律说「删了或设了权限」，但真机查实最常见的原因是
    // **风控降级** —— 详情页只渲染出 277 字的导航+页脚，正文评论区全空，
    // 换哪篇帖都一样（自己的、别人的、新的、老的都试过，见踩坑 §118.1）。
    // 这种时候让人去「重试」只会加重风控，所以要明确说「等一会儿」。
    //
    // ⚠️ 同一天第二次修：判空壳不能只看字数。用户报「198739799 打不开」，
    //    实测那篇只有 591 字但页面完全正常（正文/作者/评论都在）——
    //    纯字数门槛把**短帖**误杀成空壳了。改用结构判据。
    const loadedFail = await cdp.eval(DETAIL_LOADED_JS)
    const shell = Boolean(loadedFail && loadedFail.why === 'shell')
    return {
      ok: false,
      notFound: true,
      rateLimitedShell: shell,
      message: shell
        ? '这篇帖打开是空壳（只有导航栏）。多半是风控降级，不是帖没了 —— 等十几分钟再试，别连着刷。'
        : '这篇帖打不开（直接访问和首页找都没成）。可能是删了或者设了权限。',
    }
  }

  log && log(`found card ${postId}, scrolling into view`)
  // 滚到可视区再点
  const cardRect = await cdp.eval(`
    (() => {
      const a = [...document.querySelectorAll('${HOME_CARD_LINK}')]
        .find(x => (x.getAttribute('href')||'').includes('${postId}'))
      if (!a) return null
      a.scrollIntoView({ block: 'center' })
      const r = a.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }
    })()
  `)
  await sleep(700)

  // ─────────────────────────────────────────────────────────────
  // ★ 第②点（2026-12-07 用户要求）：点击前分步移动鼠标 + 停顿 0.5~1 秒。
  //
  // 原来是 `a.click()` —— 直接调 DOM 方法，**鼠标根本不动**，
  // 浏览器里看到的就是「页面自己跳走了」，这是最明显的机器特征。
  // 现在改成真实鼠标事件：移过去 → 顿一下 → 按下抬起。
  //
  // ⚠️ 保留 a.click() 作兜底：以前实测过「坐标点击会被封面图吞掉」，
  //    所以真实鼠标点完如果没跳转，再补一次 a.click()。
  // ─────────────────────────────────────────────────────────────
  let clicked = false
  if (cardRect && Number.isFinite(cardRect.x) && Number.isFinite(cardRect.y)) {
    try {
      await humanClick(cdp, sleep, { x: Math.round(cardRect.x), y: Math.round(cardRect.y) }, log)
      clicked = true
      log && log('openPostInSite: 用真人鼠标点了卡片')
      await sleep(2500)
      const nowUrl = await cdp.eval('location.href')
      if (!String(nowUrl).includes(`/link/${postId}`)) {
        log && log('openPostInSite: 真人点击没跳转（可能被封面图吞了），补 a.click()')
        clicked = false
      }
    } catch (e) {
      log && log('openPostInSite: 真人点击失败 ' + ((e && e.message) || e) + '，退回 a.click()')
      clicked = false
    }
  }

  if (!clicked) {
    clicked = await cdp.eval(`
      (() => {
        const a = [...document.querySelectorAll('${HOME_CARD_LINK}')]
          .find(x => (x.getAttribute('href')||'').includes('${postId}'))
        if (!a) return false
        a.click()
        return true
      })()
    `)
  }
  if (!clicked) return { ok: false, message: '没找到那篇帖的入口。' }

  // ★ 第③点：点进详情页后别秒读，等页面自然渲染稳定
  await settleDetail(sleep, log, '点卡片进帖缓冲')
  await sleep(1500)

  st = await pageState(cdp)
  if (st.captcha) return holdForCaptcha(null, '进帖就撞验证码了。')
  if (st.loggedOut) return { ok: false, message: '掉登录了，得重新扫码。' }
  if (!String(st.url).includes(`/link/${postId}`)) {
    return { ok: false, message: '点开的不是那篇帖。' }
  }
  // 结构判据，别用纯字数（短帖会被误杀，见 selectors.mjs 的 DETAIL_LOADED_JS）
  const loaded = await cdp.eval(DETAIL_LOADED_JS)
  if (!loaded || !loaded.ok) {
    return {
      ok: false,
      rateLimitedShell: loaded && loaded.why === 'shell',
      message: loaded && loaded.why === 'shell'
        ? '帖子页是空壳（只有导航栏），多半是风控降级，等会儿再读。'
        : '帖子页没加载出来。',
    }
  }
  return { ok: true }
}

/**
 * 从当前详情页抽取正文 + 热评
 */
async function extractDetail(cdp, wantComments) {
  // String.raw 保住页面 JS 里的反斜杠（普通模板串会把 \\n 变成真换行，导致语法错误）
  return cdp.eval(String.raw`
    (() => {
      const title = (() => {
        const el = document.querySelector('.link-content__title, [class*="link-title"], h1')
        if (el && (el.innerText||'').trim()) return el.innerText.trim().slice(0, 80)
        return (document.title || '').replace(/\s*-\s*小黑盒.*$/, '').slice(0, 80)
      })()

      // 作者
      let author = ''
      const au = document.querySelector('.link-user__username, .info-box__username')
      if (au) author = (au.innerText || '').trim().slice(0, 20)

      // ── 标题 / 正文 / 话题 ──
      // 实测结构（2026-12-06 一次进帖查清，别猜）：
      //   .hb-bbs-link__content
      //     ├─ .hb-bbs-image-text              ← 帖子区（图片轮播 + 作者信息）
      //     │    ├─ .header-image__indicator     "1/4" 页码
      //     │    ├─ .link-user__username         作者名
      //     │    ├─ .link-data__time / __ip      时间、地区
      //     │    ├─ .link-user__follow-btn       "关注"
      //     │    ├─ .section-title__content    ← 标题
      //     │    ├─ .image-text__content       ← 正文（换行完整）
      //     │    └─ .content-tag-text            话题
      //     └─ .link-comment                   ← 评论区
      //
      // ⚠️ 绝不能取外层容器的 innerText：它会把作者名/时间/标题/正文全挤成一行
      //    （实测 "1/4Liloks Lv.12 11-17 浙江 关注…"），任何按行过滤都会失效。
      let body = ''
      let postTitle = ''
      let topic = ''

      const titleEl = document.querySelector('.section-title__content, [class*="section-title"]')
      if (titleEl) postTitle = (titleEl.innerText || '').trim().slice(0, 80)

      const bodyEl = document.querySelector('.image-text__content, [class*="image-text__content"]')
      if (bodyEl) body = (bodyEl.innerText || '').trim()

      const tagEl = document.querySelector('.content-tag-text, [class*="content-tag-text"]')
      if (tagEl) topic = (tagEl.innerText || '').trim().slice(0, 20)

      // 兜底：没有 .image-text__content 的老结构，从帖子区逐块收集
      if (!body) {
        const content = document.querySelector('${DETAIL_CONTENT}')
        if (content) {
          let postEl = null
          for (const kid of content.children) {
            if (/comment|reply/i.test(String(kid.className || ''))) continue
            postEl = kid
            break
          }
          if (postEl) {
            const clone = postEl.cloneNode(true)
            for (const rm of clone.querySelectorAll(
              '[class*="comment"], [class*="reply"], button, [class*="header-image"], ' +
              '[class*="link-user"], [class*="link-data"], [class*="section-title"], [class*="content-tag"]'
            )) rm.remove()
            body = (clone.innerText || '').trim()
          }
        }
      }
      // ⚠️ 绝不兜底抓整页 body.innerText（2026-12-06 踩过）：
      //    会把导航栏「首页 社区 小黑盒加速器…」和整片评论区全塞进正文。
      //    抓不到就承认抓不到，让上层当图片帖处理，比塞一堆垃圾强。
      //    （原来的「if (!body) body = document.body.innerText」已删除）

      // 正文里若还残留时间/地区/话题等噪音，逐行清掉
      const metaRe = [
        /^Lv\.\d+$/i,
        /^关注$/,
        /^编辑于\s/,
        /^\d{1,2}-\d{1,2}$/,
        /^(昨天|前天|\d+天前|\d+小时前|\d+分钟前)\s*\d{0,2}:?\d{0,2}$/,
        /^\d+\/\d+$/,
        /^·?\s*(北京|天津|上海|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|台湾|内蒙古|广西|西藏|宁夏|新疆|香港|澳门|海外)$/,
        /^(Steam|Epic|PSN|Xbox|Switch)$/,
        /^\[图片\]$/,
        /^作者$/,
      ]
      body = body
        .split('\n')
        .map(s => s.trim())
        .filter(s => s && !metaRe.some(re => re.test(s)))
        .join('\n')
        .trim()
      // 正文开头若重复了标题，去掉
      if (postTitle && body.startsWith(postTitle)) {
        body = body.slice(postTitle.length).trim()
      }
      // 标题没单独抓到就用正文首行
      if (!postTitle) postTitle = (body.split('\n')[0] || '').slice(0, 80)

      // 热评：.link-comment 里每条的文本 + 赞数
      const comments = []
      if (${wantComments ? 'true' : 'false'}) {
        const items = [...document.querySelectorAll('${DETAIL_COMMENT_LIST} ${DETAIL_COMMENT_LIST} > *, .link-comment__list > div')]
        const seen = new Set()
        for (const it of items) {
          const txt = (it.innerText || '').trim()
          if (txt.length < 8) continue
          const like = it.querySelector('.like-box__cnt, [class*="like"]')
          const up = like ? parseInt((like.innerText||'0').replace(/\D/g,''), 10) || 0 : 0
          // 作者名 + uid（2026-12-08 加 uid）：
          // 只给名字不够 —— xhh_comment 的楼中楼要的是 reply_to_uid（数字），
          // Agent手里只有昵称就只能瞎猜参数名（踩坑 §59.3 第 7 次）。
          // 名字链就是 a.info-box__username，href 里带 profile/UID，两个一起取。
          const user = it.querySelector('a.info-box__username, .info-box__username')
          const uname = user ? (user.innerText||'').trim().slice(0, 20) : ''
          const uHref = user ? String(user.getAttribute('href') || '') : ''
          const uMatch = uHref.match(/profile\/(\d+)/)
          const uid = uMatch ? uMatch[1] : ''
          const key = txt.slice(0, 40)
          if (seen.has(key)) continue
          seen.add(key)
          comments.push({ text: txt.replace(/\s+/g, ' ').slice(0, 200), up, user: uname, uid })
          if (comments.length >= 30) break
        }
      }

      // 配图：从帖子区（不含评论区）抓 <img src>
      // 实测（2026-12-06）：图在 .hb-bbs-image-text 里，轮播只渲染当前那张，
      // 所以要连轮播的缩略图 / 背景图一起收；评论区头像必须排除。
      const imageUrls = []
      {
        const scope = document.querySelector('.hb-bbs-image-text, [class*="hb-bbs-image-text"]')
          || document.querySelector('${DETAIL_CONTENT}')
        if (scope) {
          const seenImg = new Set()
          const pushUrl = (u) => {
            if (!u) return
            u = String(u).trim()
            if (!/^https?:\/\//i.test(u)) return
            // 只要小黑盒自己的图床，第三方头像/图标不要
            if (!/max-c\.com|xiaoheihe|heybox/i.test(u)) return
            // 头像、等级图标、表情小图按尺寸/命名排除
            if (/avatar|icon|emoji|badge|level/i.test(u)) return
            // 运营素材 / 站点图标 / 每日新闻配图，不是帖子正文的图（2026-12-06 实测）
            if (/\/oa\/|\/dailynews\/|\/web\/bbs\//i.test(u)) return
            // 帖子页面自身的链接不是图（实测会混进来，2026-12-06）
            if (/\/app\/bbs\/link\/|\/bbs\/link\//i.test(u)) return
            // 按后缀排除明显非图（允许带 query）
            const pathOnly = u.split('?')[0]
            if (!/\.(png|jpe?g|webp|gif|avif|bmp)$/i.test(pathOnly) && !/imageMogr2/i.test(u)) return
            if (seenImg.has(u)) return
            seenImg.add(u)
            imageUrls.push(u)
          }
          // ① 正常 <img>：按渲染尺寸过滤（比 URL 关键词可靠，2026-12-06 加）
          //    实测踩过：话题图标/徽章会被当成配图抓进来（6KB 像素小方块）
          for (const im of scope.querySelectorAll('img')) {
            // 评论区里的头像不要
            if (im.closest('.link-comment, [class*="link-comment"]')) continue
            // 渲染尺寸太小的一律当图标（帖子主图在手机版至少几百 px 宽）
            const w = im.naturalWidth || im.width || 0
            const h = im.naturalHeight || im.height || 0
            if (w > 0 && h > 0 && (w < 200 || h < 150)) continue
            pushUrl(im.currentSrc || im.src || im.getAttribute('data-src'))
          }
          // ② 轮播用背景图渲染的情况
          for (const el of scope.querySelectorAll('[style*="background"]')) {
            if (el.closest('.link-comment, [class*="link-comment"]')) continue
            const bg = (el.getAttribute('style') || '').match(/url\(["']?([^"')]+)["']?\)/)
            if (bg) pushUrl(bg[1])
          }
          // ③ 有的版本把原图放 data-original / data-src
          for (const el of scope.querySelectorAll('[data-original], [data-src]')) {
            if (el.closest('.link-comment, [class*="link-comment"]')) continue
            pushUrl(el.getAttribute('data-original') || el.getAttribute('data-src'))
          }
        }
      }

      return {
        title: postTitle || title,
        author,
        topic,
        body,
        comments,
        imageUrls: imageUrls.slice(0, 9),
        url: location.href,
      }
    })()
  `)
}

/**
 * 读帖主流程
 * @returns {{ok:boolean, data?:object, message?:string, captcha?:boolean}}
 */
export async function runReadFlow({ postId, wantComments, profileDir, log = () => {} }) {
  let h
  try {
    h = await ensureBrowser({ profileDir, log })
  } catch (e) {
    return { ok: false, message: '浏览器起不来：' + String(e.message || e).slice(0, 60) }
  }

  const { cdp } = h
  try {
    const opened = await openPostInSite(cdp, postId, log)
    if (!opened.ok) return opened

    h.openedAt = Date.now()
    h.postId = String(postId)

    const data = await extractDetail(cdp, wantComments)

    // 提取后再查一次验证码
    const st = await pageState(cdp)
    if (st.captcha) return holdForCaptcha(h, '读的时候撞验证码了。')

    if (!data.body || data.body.length < 20) {
      // 纯图片帖 / 视频帖的正文本来就是空的，这不算失败。
      // 只要有标题或话题，就当「只有图没字」正常返回，别报空壳。
      const hasAnchor = Boolean((data.title && data.title.length > 1) || (data.topic && data.topic.length > 0))
      if (hasAnchor) {
        data.body = '（这条是图片/视频帖，没有文字正文）'
        return { ok: true, data }
      }
      return { ok: false, message: '正文没抓到，可能是空壳页。' }
    }
    return { ok: true, data }
  } catch (e) {
    log('read flow error: ' + (e && e.message))
    return { ok: false, message: '读帖出错：' + String(e.message || e).slice(0, 80) }
  }
}

/**
 * 发评论主流程
 * @returns {{ok:boolean, message:string, captcha?:boolean}}
 */
export async function runCommentFlow({ postId, text, profileDir, log = () => {}, replyTo = null, myUid = '' }) {
  let h
  try {
    // 优先复用热窗口（刚读完那篇就是同一个页面）
    h = await ensureBrowser({ profileDir, log })
  } catch (e) {
    return { ok: false, message: '浏览器起不来：' + String(e.message || e).slice(0, 60) }
  }

  const { cdp } = h
  try {
    const opened = await openPostInSite(cdp, postId, log)
    if (!opened.ok) return opened

    h.openedAt = Date.now()
    h.postId = String(postId)

    // ── 楼中楼模式（2026-12-07 加）──
    //
    // replyTo 有值就表示「回某个人」，不是发一级评论。
    // 入口不是按钮（根本没有按钮），是**点子评论那一条**，见 lib/subcomment.mjs。
    //
    // 去重口径（用户定死）：(post_id, 对方用户ID)，同帖一人只回一条，且绝不回自己。
    let replyTargetInfo = null
    if (replyTo) {
      const sc = await import('./subcomment.mjs')

      // 先查：是不是回自己 / 这帖里是不是已经回过了
      //
      // 2026-12-07 改：去重也要看两级。
      //   原来只扫楼中楼，如果我已经用「一级评论」回过这个人，
      //   去重就查不到，会重复发第二条。
      const subs = await sc.listAllComments(cdp)
      const pickedForGate = sc.pickComment(subs, {
        commentId: replyTo.commentId,
        uid: replyTo.uid,
        textHint: replyTo.textHint,
      })
      const targetForGate = pickedForGate && pickedForGate.hit
      const targetParentId = targetForGate
        ? (targetForGate.level === 2 ? targetForGate.parentCommentId : targetForGate.commentId)
        : ''
      const gate = sc.checkReplyAllowed(subs, myUid, replyTo.uid || (targetForGate && targetForGate.uid) || '', targetParentId)
      if (gate.isSelf) {
        return { ok: false, message: '不能回自己的评论。' }
      }
      if (gate.alreadyReplied) {
        return {
          ok: false,
          message: `这条评论下面我已经回过 ${gate.myReplyCount} 条了，同一楼只回一条，不重复。`,
        }
      }

      const openedReply = await sc.openSubCommentReply(cdp, {
        commentId: replyTo.commentId,
        uid: replyTo.uid,
        textHint: replyTo.textHint,
        log,
      })
      if (!openedReply.ok) {
        if (openedReply.captcha) return { ok: false, captcha: true, message: openedReply.message }
        return openedReply
      }
      replyTargetInfo = openedReply.target
      log(`楼中楼已就位: ${replyTargetInfo.author}(${replyTargetInfo.uid})`)
    }

    // ── 发前查重（2026-12-06 加）──
    // 真机验证最大的风险是重复提交：点了没反应 → 她再叫一次 → 发两条。
    // 所以发之前先看页面上有没有这句话。有就是已经发过了，绝不重复。
    const dupe = await cdp.eval(`
      (() => {
        const t = (document.body && document.body.innerText) || ''
        return t.includes(${JSON.stringify(String(text).slice(0, 10))})
      })()
    `)
    if (dupe) {
      log('duplicate detected, skip send')
      return {
        ok: false,
        duplicate: true,
        message: '这篇帖子里已经有这句话了，我不重复发。',
      }
    }

    // ── 找评论框并聚焦（必须先 focus，实测不 focus 输入全无效）──
    const focusRes = await cdp.eval(`
      (() => {
        const el = document.querySelector('${REPLY_EDITOR}') || document.querySelector('.ProseMirror')
        if (!el) return { ok: false, why: 'no editor' }
        el.focus()
        return { ok: document.activeElement === el, cls: String(document.activeElement && document.activeElement.className || '') }
      })()
    `)
    log('focus: ' + JSON.stringify(focusRes))
    if (!focusRes.ok) return { ok: false, message: '点不到评论框。' }

    await sleep(500)

    // ── 输入（focus 后用 insertText 实测有效）──
    await cdp.send('Input.insertText', { text })
    await sleep(1200)

    const got = await cdp.eval(`
      (() => {
        const el = document.querySelector('${REPLY_EDITOR}') || document.querySelector('.ProseMirror')
        return el ? (el.innerText || '').trim() : ''
      })()
    `)
    if (!got || !got.includes(String(text).slice(0, 4))) {
      return { ok: false, message: '评论没填进去（编辑器没收到文字）。' }
    }
    log('filled: ' + got.slice(0, 30))

    // ── 找发送按钮（输入后才出现）──
    //
    // ⚠️ 2026-12-06 真机验证抓到的第二个 bug：
    //   旧代码取完坐标立刻点，但 ProseMirror 输入后 reply box 会**重排**
    //   （发送按钮从无到有出现、宽度变化），坐标是过渡态的。
    //   实测：代码取到 x:912，而按钮实际在 1008~1056 —— **点在按钮左边 96px 外**，
    //        事件发出去了但没落在按钮上，评论自然没提交。
    //
    //   修法三条，缺一不可：
    //     ① 等按钮位置稳定（连续两次采样坐标一致）
    //     ② 用 elementFromPoint 验证中心点真的命中按钮（不在就别点）
    //     ③ 不在视口内就先滚进来
    const pickSendBtn = `
      (() => {
        const b = document.querySelector('${REPLY_SEND_BTN}')
        if (!b || b.offsetParent === null) return { ok: false, why: 'no-button' }
        const r = b.getBoundingClientRect()
        const cx = Math.round(r.x + r.width / 2)
        const cy = Math.round(r.y + r.height / 2)
        const vh = window.innerHeight, vw = window.innerWidth
        const inView = cy > 0 && cy < vh && cx > 0 && cx < vw
        const hit = inView ? document.elementFromPoint(cx, cy) : null
        const onBtn = Boolean(hit) && (hit === b || b.contains(hit))
        return {
          ok: true, x: cx, y: cy, text: (b.innerText || '').trim(),
          inView, onBtn,
          hitTag: hit ? hit.tagName + '.' + String(hit.className).slice(0, 40) : null,
        }
      })()
    `

    // 找发送按钮前顺手清一下可能挡住点击的全屏加载遮罩
    await cdp.eval(`(() => {
      for (const el of document.querySelectorAll('.hb-loading-spinner, .hb-loading')) {
        const r = el.getBoundingClientRect()
        if (r.width > 500 && r.height > 500) {
          el.style.pointerEvents = 'none'
          el.style.visibility = 'hidden'
        }
      }
      return true
    })()`).catch(() => {})

    let sendBtn = null
    let lastKey = ''
    let stable = 0
    for (let i = 0; i < 12; i++) {
      const s = await cdp.eval(pickSendBtn)
      if (!s || !s.ok) {
        await sleep(300)
        continue
      }
      const key = `${s.x},${s.y}`
      // 坐标连续两次一致 = 布局稳了
      if (key === lastKey) stable += 1
      else {
        stable = 0
        lastKey = key
      }
      if (!s.inView) {
        // 滚进视口再重取
        await cdp.eval(`(() => {
          const b = document.querySelector('${REPLY_SEND_BTN}')
          if (b) b.scrollIntoView({ block: 'center' })
          return true
        })()`)
        await sleep(400)
        stable = 0
        continue
      }
      if (stable >= 1 && s.onBtn) {
        sendBtn = s
        break
      }
      await sleep(250)
    }

    if (sendBtn) {
      log('send btn: ' + JSON.stringify(sendBtn))
      // ── 点一次，绝不连点 ──
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sendBtn.x, y: sendBtn.y })
      await sleep(150)
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed', x: sendBtn.x, y: sendBtn.y,
        button: 'left', buttons: 1, clickCount: 1,
      })
      await sleep(100)
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x: sendBtn.x, y: sendBtn.y,
        button: 'left', buttons: 0, clickCount: 1,
      })
      log('send clicked ONCE')
    } else {
      // 坐标采样没过时，只要发送按钮在 DOM 里可见，用原生 click() 兜底点一次
      const clicked = await cdp.eval(`(() => {
        const b = document.querySelector('${REPLY_SEND_BTN}')
        if (!b || b.offsetParent === null) return false
        b.click()
        return true
      })()`)
      if (!clicked) {
        return { ok: false, message: '发送按钮没找到稳定的位置，这次先不发（免得点空）。' }
      }
      log('send clicked ONCE via DOM fallback')
    }
    await sleep(4000)

    // ── 确认发出 ──
    //
    // ⚠️ 2026-12-06 真机验证抓到的假成功（这条最坑）：
    //   旧判定是 `body.innerText.includes(text.slice(0,8))` —— 但**编辑器本身也在 body 里**，
    //   只要字还在编辑器里没发出去，就永远 appeared:true。
    //   实测：发送后 leftLen:13（「这游戏确实容易一玩就到半夜」正好 13 字，整句还在），
    //        appeared:true → 判定成功 → 但评论区 58 条里根本没有。
    //
    //   假成功比失败更危险：她以为发出去了，实际没发。
    //
    //   新判定按「编辑器有没有清空」为第一优先：
    //     · 编辑器清空 + 评论区出现这句话  → 真成功
    //     · 编辑器还留着字                → 没发出去（不管 body 里有没有，那是编辑器自己）
    //     · 编辑器清空但评论区没找到      → 可能发了但被折叠/翻页，算成功但标注不确定
    const st = await pageState(cdp)
    if (st.captcha) return holdForCaptcha(null, '点发送后撞验证码了。')

    const result = await cdp.eval(`
      (() => {
        const el = document.querySelector('${REPLY_EDITOR}') || document.querySelector('.ProseMirror')
        const left = el ? (el.innerText || '').trim() : ''
        // 关键：只看**评论区**，不看整个 body（body 里含编辑器，会误报）
        const listEl = document.querySelector('.link-comment__list')
        const inList = listEl ? (listEl.innerText || '') : ''
        const needle = ${JSON.stringify(String(text).slice(0, 10))}
        return {
          leftLen: left.length,
          leftText: left.slice(0, 20),
          inCommentList: inList.includes(needle),
          hasCommentList: Boolean(listEl),
        }
      })()
    `)
    log('after send: ' + JSON.stringify(result))

    // ① 编辑器还留着字 → 根本没发出去
    if (result.leftLen > 0) {
      return {
        ok: false,
        notSent: true,
        message: '点了发送但评论还在输入框里，没发出去。不重复点，免得发两条。',
      }
    }

    // ② 编辑器清空了，但评论区没找到 → 可能发了但没渲染出来
    if (result.hasCommentList && !result.inCommentList) {
      return {
        ok: true,
        uncertain: true,
        message: '输入框清空了，评论应该发出去了（评论区里没马上刷出来，可能要多等一会儿）。',
      }
    }

    return { ok: true, message: '评论发出去了。' }
  } catch (e) {
    log('comment flow error: ' + (e && e.stack))
    return { ok: false, message: '发评论中途出错：' + String(e.message || e).slice(0, 80) }
  }
}

/**
 * 从当前首页 DOM 抓卡片列表
 *
 * 为什么不用 /bbs/app/feeds：那个接口是**随机流**，每次返回的 10 条完全不同
 * （实测连调 3 次，两两重合 0/10）。网页首页也调它，但渲染的是自己那一次的结果，
 * 所以 API 拿到的 id 在页面上基本找不到（实测 0/10 重合）。
 * 从 DOM 抓就没有这个问题：抓到的 id 100% 在页面上，点帖必然找得到。
 */
async function scrapeCards(cdp, limit, selector = HOME_CARD_LINK) {
  const n = Math.max(1, Math.min(20, limit))
  // 用 String.raw 保住正则里的反斜杠；${} 只留 selector 和 n 两处插值
  const expr = String.raw`
    (() => {
      const out = []
      const seen = new Set()
      for (const a of document.querySelectorAll('${selector}')) {
        const m = (a.getAttribute('href') || '').match(/\/link\/(\d+)/)
        if (!m) continue
        const id = m[1]
        if (seen.has(id)) continue
        seen.add(id)

        const lines = (a.innerText || '').trim().split('\n').map(s => s.trim()).filter(Boolean)

        // 标题：最长的那行（排除等级/纯数字/时间）
        let title = ''
        for (const ln of lines) {
          if (/^Lv\.\d+$/i.test(ln)) continue
          if (/^\d+$/.test(ln)) continue
          if (/^(\d+天前|\d+小时前|\d+-\d+|\d+分钟前)$/.test(ln)) continue
          if (ln.length > title.length) title = ln
        }
        // 摘要：标题之后第一行够长的
        let desc = ''
        const ti = lines.indexOf(title)
        for (let k = ti + 1; k < lines.length; k++) {
          const ln = lines[k]
          if (/^\d+$/.test(ln)) break
          if (ln.length >= 12) { desc = ln; break }
        }
        // 话题：靠后的短行
        let topic = ''
        for (const ln of lines) {
          if (ln.length >= 2 && ln.length <= 10 && !/^Lv\./i.test(ln)
              && !/^\d+$/.test(ln) && ln !== title) topic = ln
        }
        // 赞/评：卡片尾部两个纯数字
        const nums = lines.filter(ln => /^\d+$/.test(ln)).map(Number)

        out.push({
          id,
          title: title.slice(0, 45),
          desc: desc.slice(0, 40),
          topic: topic.slice(0, 12),
          up: nums.length >= 2 ? nums[nums.length - 2] : (nums[0] || 0),
          comment: nums.length >= 1 ? nums[nums.length - 1] : 0,
        })
        if (out.length >= ${n}) break
      }
      return out
    })()
  `
  return cdp.eval(expr)
}

/**
 * 刷首页拿列表（xhh_feed 的实现）
 * @returns {{ok:boolean, cards?:Array, message?:string, captcha?:boolean}}
 */
export async function runFeedFlow({ limit, profileDir, log = () => {} }) {
  let h
  try {
    h = await ensureBrowser({ profileDir, log })
  } catch (e) {
    return { ok: false, message: '浏览器起不来：' + String(e.message || e).slice(0, 60) }
  }

  const { cdp } = h
  try {
    // 首次启动时页面可能还在 about:blank，等它真的到了小黑盒
    for (let k = 0; k < 20; k++) {
      const u = await cdp.eval('location.href')
      if (String(u || '').includes('xiaoheihe.cn')) break
      await sleep(700)
    }

    // 确保在首页（注意：location.href 可能是 about:blank，别直接赋值空串）
    const cur = await cdp.eval('location.href')
    const onHome = String(cur || '').includes('/app/bbs/home')
    if (!onHome) {
      const back = await cdp.eval(`
        (() => {
          const b = [...document.querySelectorAll('button,div,span,a')]
            .find(el => el.offsetParent && /^(返回|首页)$/.test((el.innerText || '').trim()))
          if (b) { b.click(); return 'back' }
          return 'none'
        })()
      `)
      if (back === 'none') {
        // 第④点：导航前防瞬跳 + 导航后落地缓冲
        await guardNavGap(navState, sleep, log)
        await cdp.send('Page.navigate', { url: HEYBOX_HOME })
        await settlePage(cdp, sleep, log, '回首页缓冲')
        navState.lastNavAt = Date.now()
      }
      await sleep(3500)
    }

    const st = await pageState(cdp)
    if (st.captcha) return holdForCaptcha(h, '一打开就撞验证码了。')
    if (st.loggedOut) return { ok: false, message: '小黑盒掉登录了，得让爸爸重新扫一次码。' }

    // SPA 渲染慢：等卡片真的出现，别一上来就判空壳
    let cards = []
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      cards = await scrapeCards(cdp, limit)
      if (cards.length > 0) break
      await sleep(800)
    }

    if (!cards.length) {
      const st2 = await pageState(cdp)
      if (st2.captcha) return holdForCaptcha(h, '刷首页时撞验证码了。')
      if (st2.textLen < MIN_PAGE_TEXT_LEN) return { ok: false, message: '首页没加载出来。' }
      return { ok: false, message: '首页这会儿没刷出帖子。' }
    }

    // 不够就滚一屏再抓（实测首页固定 10 条，滚动通常不加，但个别时候会补）
    if (cards.length < Math.min(limit, 10)) {
      await scrollScreen(cdp)
      await sleep(2200)
      const more = await scrapeCards(cdp, limit)
      if (more.length > cards.length) cards = more
      await cdp.eval('window.scrollTo(0,0)')
      await sleep(600)
    }

    if (!cards.length) return { ok: false, message: '首页这会儿没刷出帖子。' }

    // 刷新热窗口，让后面的 read/comment 复用这个页面
    h.openedAt = Date.now()
    h.postId = ''

    return { ok: true, cards }
  } catch (e) {
    log('feed flow error: ' + (e && e.message))
    return { ok: false, message: '刷首页出错：' + String(e.message || e).slice(0, 80) }
  }
}

/**
 * 按关键词搜帖子（xhh_search 的实现）
 *
 * ⚠️ 为什么走浏览器而不是纯 HTTP 打 /bbs/app/api/general/search/v1（2026-12-06 实测）：
 *
 *   同一个接口、同一个 cookie、同一时刻：
 *     Node 纯 HTTP  →  {"status":"show_captcha"}   （被拦）
 *     网页自己发     →  200 + 正常结果              （通的）
 *   而详情页 /bbs/app/link/tree 两边都通。
 *
 *   结论：不是风控、不是签名算法错，是 search/v1 对「Node 纯 HTTP 请求的指纹」卡得严
 *   （缺浏览器的一堆 header / TLS 指纹 / 客户端上报字段）。
 *   用户实测网页端手搜完全正常、不弹验证码，也印证了这点。
 *
 *   所以这里复用Agent本来就有的有头 Edge —— 让网页自己去发那个请求。
 *
 * 实现上刻意照抄 runFeedFlow 的结构（热窗口 / 验证码判断），
 * 不另起一套：同一类事只有一套做法，改的时候才不会漏。
 *
 * @returns {{ok:boolean, cards?:Array, message?:string, captcha?:boolean}}
 */
export async function runSearchFlow({ keyword, limit, profileDir, log = () => {} }) {
  const kw = String(keyword || '').trim().slice(0, 50)
  if (!kw) return { ok: false, message: '要搜什么？给我一个词。' }

  let h
  try {
    // ensureBrowser 自带热窗口复用：60 秒内刚用过就接着用，不重开
    h = await ensureBrowser({ profileDir, log })
  } catch (e) {
    return { ok: false, message: '浏览器起不来：' + String(e.message || e).slice(0, 60) }
  }

  const { cdp } = h
  try {
    // 首次启动时页面可能还在 about:blank，等它真的到了小黑盒
    for (let k = 0; k < 20; k++) {
      const u = await cdp.eval('location.href')
      if (String(u || '').includes('xiaoheihe.cn')) break
      await sleep(700)
    }

    // 导航到搜索页。已经在搜同一个词就不重导航
    // （重导航会重新请求，白白多一次，还可能把刚抓到的结果冲掉）
    const target = `${SEARCH_PAGE_URL}?q=${encodeURIComponent(kw)}`
    const cur = await cdp.eval('location.href')
    const already = String(cur || '').includes('/app/search/list') &&
      String(cur || '').includes('q=' + encodeURIComponent(kw))
    if (!already) {
      // 第④点：导航前防瞬跳 + 导航后落地缓冲
      await guardNavGap(navState, sleep, log)
      await cdp.send('Page.navigate', { url: target })
      await settlePage(cdp, sleep, log, '搜索页缓冲')
      navState.lastNavAt = Date.now()
      await sleep(1200)
    }

    const st = await pageState(cdp)
    if (st.captcha) {
      return holdForCaptcha(h, '一打开搜索页就撞验证码了。')
    }
    if (st.loggedOut) return { ok: false, message: '小黑盒掉登录了，得让爸爸重新扫一次码。' }

    // SPA 渲染慢：等卡片真的出现，别一上来就判空
    let cards = []
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      cards = await scrapeCards(cdp, limit, SEARCH_CARD_LINK)
      if (cards.length > 0) break
      await sleep(800)
    }

    if (!cards.length) {
      const st2 = await pageState(cdp)
      if (st2.captcha) {
        return holdForCaptcha(h, '搜索时撞验证码了。')
      }
      if (st2.textLen < MIN_PAGE_TEXT_LEN) return { ok: false, message: '搜索页没加载出来。' }
      // 页面正常但确实没结果 —— 这不是错误，是「真没有」
      return { ok: true, cards: [] }
    }

    // 刷新热窗口，让紧接着的 xhh_read 复用这个页面，不用关了重开
    h.openedAt = Date.now()
    h.postId = ''

    return { ok: true, cards }
  } catch (e) {
    log('search flow error: ' + (e && e.message))
    return { ok: false, message: '搜索出错：' + String(e.message || e).slice(0, 80) }
  }
}

/** 同步 cookie（登录态还在才写） */
export async function syncCookies(cdp, cookieFile) {
  try {
    const { cookies } = await cdp.send('Network.getCookies', {
      urls: ['https://www.xiaoheihe.cn', 'https://api.xiaoheihe.cn'],
    })
    const list = (cookies || []).filter((c) => /xiaoheihe|heybox|max-c/i.test(c.domain || ''))
    const names = new Set(list.map((c) => c.name))
    if (names.has('heybox_id') || names.has('pkey')) {
      fs.writeFileSync(cookieFile, list.map((c) => `${c.name}=${c.value}`).join('; '), 'utf8')
      return true
    }
  } catch {}
  return false
}

/** 从当前热浏览器同步 cookie（发完评论顺手刷新） */
export async function syncCookiesFromHot(cookieFile) {
  if (!hot) return false
  return syncCookies(hot.cdp, cookieFile)
}

/**
 * 调试专用：只进帖，不提取。
 * 进帖后可以在同一个页面上反复调各个 debug* 接口查结构，不用重新进。
 */
export async function openPostForDebug(postId, log = () => {}) {
  let h
  try {
    h = await ensureBrowser({ profileDir: PROFILE_DIR_FOR_DEBUG, log })
  } catch (e) {
    return { ok: false, message: '浏览器起不来：' + String(e.message || e).slice(0, 60) }
  }
  const opened = await openPostInSite(h.cdp, postId, log)
  if (!opened.ok) return opened
  h.openedAt = Date.now()
  h.postId = String(postId)
  return { ok: true }
}

/** 调试用的 profile 路径（跟随环境变量或默认 data/heybox/browser-profile） */
const PROFILE_DIR_FOR_DEBUG = process.env.HEYBOX_PROFILE_DIR || './data/heybox/browser-profile'

/** 调试用：深挖正文容器内部，找文字在哪一层 */
export async function debugDeepBody() {
  if (!hot) return null
  try {
    return await hot.cdp.eval(`
      (() => {
        const content = document.querySelector('${DETAIL_CONTENT}')
        if (!content) return { error: 'no content' }
        const first = [...content.children].find(k => !/comment|reply/i.test(String(k.className||'')))
        if (!first) return { error: 'no body child' }

        // 列出所有有文字的叶子节点
        const leaves = []
        const walk = (node, depth) => {
          for (const c of node.children) {
            const t = (c.innerText || '').trim()
            const ownText = [...c.childNodes]
              .filter(n => n.nodeType === 3)
              .map(n => n.textContent.trim())
              .filter(Boolean)
              .join(' ')
            if (ownText) {
              leaves.push({
                depth,
                tag: c.tagName,
                cls: String(c.className || '').slice(0, 50),
                own: ownText.slice(0, 120),
                all: t.slice(0, 80),
              })
            }
            if (depth < 6) walk(c, depth + 1)
          }
        }
        walk(first, 0)

        return {
          firstCls: String(first.className || ''),
          firstInnerText: (first.innerText || '').slice(0, 300),
          leafCount: leaves.length,
          leaves: leaves.slice(0, 25),
        }
      })()
    `)
  } catch (e) {
    return { error: String(e.message || e).slice(0, 300) }
  }
}

/** 调试用：看正文第一个孩子的真实 DOM 结构（不产生副作用） */
export async function debugBodyDom() {
  if (!hot) return null
  try {
    return await hot.cdp.eval(`
      (() => {
        const content = document.querySelector('${DETAIL_CONTENT}')
        if (!content) return { error: 'no content box' }
        const kids = [...content.children].map(k => ({
          tag: k.tagName,
          cls: String(k.className || '').slice(0, 60),
          htmlLen: k.innerHTML.length,
          html: k.innerHTML.slice(0, 900),
          innerTextLen: (k.innerText || '').length,
        }))
        return { kidCount: kids.length, kids }
      })()
    `)
  } catch (e) {
    return { error: String(e.message || e).slice(0, 200) }
  }
}

/** 调试用：看正文候选容器的真实内容（不产生副作用） */
export async function debugContentBoxes() {
  if (!hot) return null
  try {
    return await hot.cdp.eval(`
      (() => {
        const out = []
        const sels = [
          '.hb-bbs-link__content',
          '[class*="link-content"]',
          '[class*="content__body"]',
          '[class*="link-text"]',
          '[class*="content-body"]',
          'article',
        ]
        for (const s of sels) {
          const el = document.querySelector(s)
          if (!el) { out.push({ sel: s, found: false }); continue }
          out.push({
            sel: s,
            found: true,
            cls: String(el.className || '').slice(0, 80),
            textLen: (el.innerText || '').length,
            text: (el.innerText || '').slice(0, 220).replace(/\\n+/g, ' / '),
            kids: el.children.length,
            kidTags: [...el.children].slice(0, 6).map(k => k.tagName + '.' + String(k.className || '').slice(0, 30)),
          })
        }
        return out
      })()
    `)
  } catch (e) {
    return { error: String(e.message || e).slice(0, 200) }
  }
}

/** 调试用：看热浏览器当前页面的文本（不产生副作用） */
export async function debugPageText() {
  if (!hot) return null
  try {
    return await hot.cdp.eval('(document.body && document.body.innerText) || ""')
  } catch (e) {
    return 'ERROR: ' + String(e.message || e).slice(0, 120)
  }
}

/** 调试用：看热浏览器当前页面上的卡片 id（不产生副作用） */
export async function debugSnapshot() {
  if (!hot) return null
  try {
    const url = await hot.cdp.eval('location.href')
    const cards = await hot.cdp.eval(`
      (() => [...document.querySelectorAll('${HOME_CARD_LINK}')]
        .map(a => { const m = (a.getAttribute('href')||'').match(/\\/link\\/(\\d+)/); return m ? m[1] : '' })
        .filter(Boolean))()
    `)
    return { url, cards, hotAge: Date.now() - hot.openedAt }
  } catch (e) {
    return { error: String(e.message || e).slice(0, 120) }
  }
}
