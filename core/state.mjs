/**
 * Heybox Agent 状态管理：冷却 / 节流 / 进程锁
 *
 * 所有状态文件落在 HEYBOX_DATA_DIR（默认 ./data/heybox）下。
 * 时间口径：按本机自然日（Asia/Shanghai）统计。
 */
import fs from 'node:fs'
import path from 'node:path'

export const HEYBOX_DIR = path.resolve(process.env.HEYBOX_DATA_DIR || path.join(process.cwd(), 'data', 'heybox'))
export const COOKIE_FILE = path.join(HEYBOX_DIR, 'cookie.txt')
export const COOLDOWN_FILE = path.join(HEYBOX_DIR, 'cooldown.json')
export const QUOTA_FILE = path.join(HEYBOX_DIR, 'daily-quota.json')
export const PACING_FILE = path.join(HEYBOX_DIR, 'pacing.json')
export const LOCK_FILE = path.join(HEYBOX_DIR, 'browser.lock')
export const PROFILE_DIR = path.resolve(process.env.HEYBOX_PROFILE_DIR || path.join(HEYBOX_DIR, 'browser-profile'))

export const LIMITS = {
  // ─────────────────────────────────────────────────────────────
  // 2026-12-07 用户要求：每日额度全部去掉
  //
  // 原话：「把这个发帖额度去掉吧，没什么用」「其他额度也可以删了，她没有主动唤醒」
  //
  // 理由（用户的判断）：
  //   Agent不是自己定时醒来刷帖的，她是被用户叫去干活的。
  //   这种「每天最多读 8 篇」的机器自限，挡的是用户的正常使用，
  //   挡不住任何真正的风险 —— 真正的墙是小黑盒服务端风控，
  //   撞了会走下面的冷却（那套必须留着）。
  //
  // 删掉的是：READ_PER_DAY / COMMENT_PER_DAY / FEED_PER_DAY /
  //           SEARCH_PER_DAY / POST_PER_DAY
  //
  // 保留的是：
  //   ① 冷却（SOFT_COOLDOWN_SEC / RATELIMIT_COOLDOWN_SEC）—— 服务端真在拦
  //   ② 最小间隔（FEED_MIN_GAP_SEC / SEARCH_MIN_GAP_SEC）—— 防连点，
  //      是真人节奏的配套，不是额度
  //   ③ 轮次间隔（SESSION_GAP_SEC）—— 同上
  // ─────────────────────────────────────────────────────────────
  FEED_MIN_GAP_SEC: 60,
  // 搜索走有头浏览器打开网页搜索页（不是纯 HTTP 打 search/v1），
  // 和首页一样会真开浏览器。撞验证码是页面上能点掉的，别自己卡太死。
  SEARCH_MIN_GAP_SEC: 30,
  SESSION_GAP_SEC: 300, // 两轮独立逛帖的间隔
  SAME_SESSION_WINDOW_SEC: 120, // 2 分钟内的连贯链路算同一轮
  LOCK_STALE_SEC: 300, // 锁超过 5 分钟视为死锁可抢占
  // 2026-12-06 用户点醒：冷却不是「等它过去」，是「别连着重试把档位推高」。
  // 解冻靠用户手动刷帖子，刷完立刻就能读，不用等两小时。
  SOFT_COOLDOWN_SEC: 5 * 60, // 普通验证码：只停 5 分钟，防连点
  CAPTCHA_COOLDOWN_SEC: 5 * 60, // 保留旧名字，指向软停
  RATELIMIT_COOLDOWN_SEC: 12 * 3600, // 页面态惩罚档：只能等
}

/** 读 JSON，失败给默认值 */
function readJson(file, fallback) {
  try {
    const t = fs.readFileSync(file, 'utf8')
    const j = JSON.parse(t)
    return j && typeof j === 'object' ? j : fallback
  } catch {
    return fallback
  }
}

/** 原子写 JSON（先写临时文件再改名，避免半截文件） */
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

/** 今天的日期串（本地时区） */
export function todayKey(d = new Date()) {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

const nowSec = () => Math.floor(Date.now() / 1000)

// ───────────────────────── 冷却 ─────────────────────────

/** 读Agent自己的冷却状态 */
export function getCooldown() {
  const j = readJson(COOLDOWN_FILE, {})
  const until = Number(j.until || 0)
  const left = until - nowSec()
  return {
    active: left > 0,
    until,
    leftSec: Math.max(0, left),
    reason: j.reason || '',
    kind: j.kind || '',
  }
}

/** 写冷却（秒） */
export function setCooldown(seconds, reason, kind = 'captcha') {
  const until = nowSec() + Math.max(1, Math.floor(seconds))
  writeJson(COOLDOWN_FILE, { until, reason, kind, setAt: nowSec() })
  return { until, reason, kind }
}

/**
 * 冷却该给多长时间。
 *
 * 2026-12-06 用户点醒的一件事：
 *   「黑盒风控冷却没什么用吧，手动刷帖就解了」
 *
 * 他说得对——**冷却真正的作用不是「等它过去」，是「别连续重试把档位推高」**。
 * 踩坑 §24.2 写得很清楚：重试是把 2 小时档升到 12 小时档的唯一原因。
 * 而解冻的真办法是用户手动刷几个帖子，刷完立刻就能读，不用等。
 *
 * 所以：撞了先停 5 分钟（够防止 Agent 一口气重试十次），
 * 然后告诉用户「刷几个帖子就能解」——而不是干等两小时。
 *
 * 只有一种情况给长档：页面态（正文全空、只剩导航和下载按钮），
 * 那是平台明确惩罚，短停没用，只能等或者让账号歇着。
 */
export function captchaCooldownSec(kind = 'captcha') {
  if (kind === 'ratelimit' || kind === 'page_state') {
    return LIMITS.RATELIMIT_COOLDOWN_SEC // 12h：页面态惩罚档
  }
  return LIMITS.SOFT_COOLDOWN_SEC // 5min：只是「先别连着重试」
}

/** 清冷却 */
export function clearCooldown() {
  try {
    fs.unlinkSync(COOLDOWN_FILE)
    return true
  } catch {
    return false
  }
}

// ───────────────────────── 每日额度 ─────────────────────────

function freshQuota() {
  return {
    date: todayKey(),
    read: 0,
    comment: 0,
    feed: 0,
    feedLastAt: 0,
    search: 0,
    searchLastAt: 0,
    post: 0,
    postLastAt: 0,
  }
}

export function getQuota() {
  const j = readJson(QUOTA_FILE, null)
  const today = todayKey()
  if (!j || j.date !== today) return freshQuota()
  return {
    date: j.date,
    read: Number(j.read || 0),
    comment: Number(j.comment || 0),
    feed: Number(j.feed || 0),
    feedLastAt: Number(j.feedLastAt || 0),
    // 兼容旧 daily-quota.json（没有这两个字段时按 0 算，不报错）
    search: Number(j.search || 0),
    searchLastAt: Number(j.searchLastAt || 0),
    post: Number(j.post || 0),
    postLastAt: Number(j.postLastAt || 0),
  }
}

/** 改额度：kind = 'read' | 'comment' | 'feed' | 'search' | 'post' */
export function bumpQuota(kind, delta = 1) {
  const q = getQuota()
  if (kind === 'read') q.read += delta
  else if (kind === 'comment') q.comment += delta
  else if (kind === 'feed') {
    q.feed += delta
    q.feedLastAt = nowSec()
  } else if (kind === 'search') {
    q.search += delta
    q.searchLastAt = nowSec()
  } else if (kind === 'post') {
    q.post += delta
    q.postLastAt = nowSec()
  }
  writeJson(QUOTA_FILE, q)
  return q
}

export function quotaSummary() {
  const q = getQuota()
  // 2026-12-07：每日额度全部去掉（用户要求），这里只剩「今天干了多少」的计数，
  // 不再有 left。留着是因为计数本身还有用（诊断、日志、看看今天忙了啥）。
  return {
    readToday: q.read,
    commentToday: q.comment,
    feedToday: q.feed,
    searchToday: q.search,
    postToday: q.post,
  }
}

// ───────────────────────── 节流（pacing） ─────────────────────────

export function getPacing() {
  const j = readJson(PACING_FILE, {})
  return {
    lastSessionAt: Number(j.lastSessionAt || 0),
    lastActionAt: Number(j.lastActionAt || 0),
  }
}

/**
 * 判断这次动作能不能放行。
 *
 * 关键规则（需求 一.3）：同一轮连贯链路（2 分钟内的 feed → read → comment）不能自拦。
 * 所以只在「距上一次动作超过 2 分钟」时，才检查 5 分钟的轮次间隔。
 */
export function pacingCheck() {
  const p = getPacing()
  const now = nowSec()
  const sinceLastAction = now - p.lastActionAt

  // 仍在同一轮里 → 直接放行
  if (p.lastActionAt > 0 && sinceLastAction < LIMITS.SAME_SESSION_WINDOW_SEC) {
    return { allowed: true, sameSession: true }
  }

  // 新一轮：要求距上轮开始至少 5 分钟
  const sinceSession = now - p.lastSessionAt
  if (p.lastSessionAt > 0 && sinceSession < LIMITS.SESSION_GAP_SEC) {
    return {
      allowed: false,
      waitSec: LIMITS.SESSION_GAP_SEC - sinceSession,
      reason: 'pace',
    }
  }
  return { allowed: true, sameSession: false }
}

/** 记一次动作；newSession=true 时同时刷新轮次起点 */
export function touchPacing(newSession = false) {
  const p = getPacing()
  const now = nowSec()
  const next = { lastActionAt: now, lastSessionAt: p.lastSessionAt }
  if (newSession) next.lastSessionAt = now
  writeJson(PACING_FILE, next)
  return next
}

// ───────────────────────── 自用锁 ─────────────────────────

/**
 * 抢浏览器锁。返回 { ok, holder?, stale? }
 * 超 5 分钟视为死锁，可抢占。
 */
export function acquireLock(holder = 'xhh_comment') {
  const now = nowSec()
  const cur = readJson(LOCK_FILE, null)
  if (cur && Number(cur.at || 0) > 0) {
    const age = now - Number(cur.at)
    if (age < LIMITS.LOCK_STALE_SEC) {
      return { ok: false, holder: cur.holder || 'unknown', ageSec: age }
    }
  }
  writeJson(LOCK_FILE, { holder, at: now, pid: process.pid })
  return { ok: true }
}

export function releaseLock() {
  try {
    fs.unlinkSync(LOCK_FILE)
    return true
  } catch {
    return false
  }
}

export function readLock() {
  return readJson(LOCK_FILE, null)
}
