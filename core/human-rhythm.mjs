/**
 * 真人节奏（2026-12-07 用户观察后要求加的）
 *
 * ─────────────────────────────────────────────────────────────
 * 为什么要有这个文件
 *
 * 用户观察到的现象：
 *   「脚本进小黑盒之后跳转得太快了，几乎是刚开首页就瞬间跳走，
 *     这非常像机器人行为。」
 *
 * 他说得对。原来的代码是：
 *   ① ensureBrowser 导航到首页 → **零停顿**
 *   ② openPostInSite 立刻 Page.navigate 到帖子 → 又是瞬跳
 *
 * 两次导航之间一个 await sleep 都没有，浏览器里看到的就是
 * 「首页闪一下 → 直接落到帖子页」，人类手指点不出这种速度。
 *
 * ─────────────────────────────────────────────────────────────
 * 四条规矩（对应用户的四点要求）
 *
 * ① 落地缓冲：进首页/个人主页后，先停 2.0~3.5 秒，顺带轻微滚轮
 * ② 点击前停顿：定位到卡片 → 分步移动鼠标 → 停 0.5~1.0 秒 → 才按下
 * ③ 进帖别秒读：跳进详情页后等 1.5~2.5 秒再读 DOM
 * ④ 不要瞬间二次跳转：两次 Page.navigate 之间必须隔足缓冲
 *
 * ─────────────────────────────────────────────────────────────
 * 设计原则
 *
 * · 全部用随机区间，不用固定值 —— 固定值本身就是一种指纹
 * · 停顿不打断功能：都是「先等再干」，不改任何判据
 * · 统一在这里改，别散在各处各写一个 sleep
 */

/** 生成 [min, max] 之间的随机整数毫秒 */
export function jitter(min, max) {
  const a = Math.max(0, Math.min(min, max))
  const b = Math.max(min, max)
  return Math.floor(a + Math.random() * (b - a + 1))
}

/** 等一个随机区间（毫秒） */
export async function humanPause(sleep, min, max, log, label) {
  const ms = jitter(min, max)
  if (log) log(`[节奏] ${label || '停顿'} ${ms}ms`)
  await sleep(ms)
  return ms
}

/**
 * ① 落地缓冲：页面加载完后先停 2.0~3.5 秒，顺带做一次轻微随机滚轮。
 *
 * 为什么顺带滚动：人类打开一个页面，视线会先扫一下，
 * 通常会轻微上下滚一点。一个「开了页面绝对不动」的浏览器也很可疑。
 * 滚动幅度故意做小（60~180px），像人在看，不像在刷。
 *
 * ⚠ 2026-12-07 用户指出：「你这一点进网页就开始往下滑，点得到上传图片才是有鬼了」
 *
 *   滚动只对**浏览类页面**（首页、帖子详情）成立。发帖页是**表单**，
 *   顶上还有一条固定的「图文 / 视频」切换标签条（.slide-tab__tab-item）。
 *   一进去就滚 60~180px，上传区正好被顶到标签条底下 ——
 *   元素在视口内、可见、offsetParent 正常，但 elementFromPoint 命中的是标签条，
 *   于是「找不到图片上传区」，怎么重试都点不到。
 *
 *   修法：加 `scroll: false` 选项。表单页只等，不滚。
 *   之前我用「先传图再写文案」去绕，那是绕症状 —— 根子是这一下滚轮。
 *
 * @param {object} cdp
 * @param {Function} sleep
 * @param {Function} [log]
 * @param {string} [label]
 * @param {{scroll?: boolean}} [opts] scroll=false 时只停顿不滚动（表单页用）
 */
export async function settlePage(cdp, sleep, log, label = '落地缓冲', opts = {}) {
  const scroll = opts.scroll !== false
  const ms = jitter(2000, 3500)
  if (log) log(`[节奏] ${label} ${ms}ms`)
  await sleep(ms)

  if (!scroll) {
    if (log) log(`[节奏] ${label} 是表单页，不滚动（避免遮住上传区）`)
    return ms
  }

  // 顺带一次轻微滚动（只做一次，别做成机器式来回扫）
  try {
    const dy = jitter(60, 180)
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: jitter(400, 900),
      y: jitter(300, 600),
      deltaX: 0,
      deltaY: dy,
      pointerType: 'mouse',
    })
    if (log) log(`[节奏] 轻微滚动 ${dy}px`)
    await sleep(jitter(300, 700))
  } catch (e) {
    // 滚动失败不影响主流程（比如页面还没准备好）
    if (log) log(`[节奏] 滚动跳过：${(e && e.message) || e}`)
  }
  return ms
}

/**
 * ② 点击前停顿：分步移动鼠标 → 停 0.5~1.0 秒 → 按下/抬起。
 *
 * 人类点击是「移过去 → 顿一下 → 点」，不是「瞬间出现在目标上点掉」。
 * 这里用 3~5 个中间点模拟移动轨迹，最后停在目标上等一下再点。
 *
 * @param {object} cdp
 * @param {Function} sleep
 * @param {{x:number, y:number}} target 目标中心点
 * @param {Function} [log]
 */
export async function humanClick(cdp, sleep, target, log) {
  const { x, y } = target
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error('humanClick 拿不到有效坐标')
  }

  // 起点：随便一个「鼠标大概在的位置」，别每次都从 (0,0) 出发
  const fromX = jitter(200, 1000)
  const fromY = jitter(200, 600)

  // 3~5 个中间点
  const steps = jitter(3, 5)
  for (let i = 1; i <= steps; i++) {
    const t = i / (steps + 1)
    const px = Math.round(fromX + (x - fromX) * t + jitter(-8, 8))
    const py = Math.round(fromY + (y - fromY) * t + jitter(-8, 8))
    await cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: px,
      y: py,
      buttons: 0,
      pointerType: 'mouse',
    })
    await sleep(jitter(35, 90))
  }

  // 到达目标（再补两个微调，像手在找位置）
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x, y, buttons: 0, pointerType: 'mouse',
  })
  await sleep(jitter(30, 80))
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: x + jitter(-3, 3), y: y + jitter(-3, 3), buttons: 0, pointerType: 'mouse',
  })

  // ★ 关键：到达后停 0.5~1.0 秒才按
  const pause = jitter(500, 1000)
  if (log) log(`[节奏] 点击前停顿 ${pause}ms`)
  await sleep(pause)

  // 按下 → 抬起（中间留 60~140ms，像真实按键时长）
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1, pointerType: 'mouse',
  })
  await sleep(jitter(60, 140))
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x, y, button: 'left', clickCount: 1, buttons: 0, pointerType: 'mouse',
  })
  return { x, y, pause }
}

/**
 * ③ 进详情页后别秒读：等 1.5~2.5 秒让页面自然渲染稳定。
 *
 * @param {Function} sleep
 * @param {Function} [log]
 * @param {string} [label]
 */
export async function settleDetail(sleep, log, label = '进帖缓冲') {
  const ms = jitter(1500, 2500)
  if (log) log(`[节奏] ${label} ${ms}ms`)
  await sleep(ms)
  return ms
}

/**
 * ④ 防「瞬间二次跳转」：确保两次 Page.navigate 之间隔够时间。
 *
 * 背景：ensureBrowser 导航到首页后零停顿，openPostInSite 立刻又导航到帖子，
 * 浏览器里看到的就是「首页闪一下 → 落到帖子」，这是最明显的机器特征。
 *
 * 用法：每次 Page.navigate 之前调它，它会看距上次导航过了多久，
 * 不够就补足。
 *
 * @param {object} state 一个可变的 { lastNavAt: number } 对象
 * @param {Function} sleep
 * @param {Function} [log]
 * @param {number} [minGapMs] 最小间隔，默认 2500~4000 随机
 */
export async function guardNavGap(state, sleep, log, minGapMs) {
  const need = minGapMs || jitter(2500, 4000)
  const last = Number(state && state.lastNavAt) || 0
  const since = Date.now() - last
  if (last > 0 && since < need) {
    const wait = need - since
    if (log) log(`[节奏] 距上次跳转只过了 ${since}ms，补 ${wait}ms 防瞬跳`)
    await sleep(wait)
  }
  if (state) state.lastNavAt = Date.now()
  return need
}
