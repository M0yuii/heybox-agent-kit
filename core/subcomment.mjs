/**
 * 楼中楼回复（2026-12-07 真机 + 人眼双确认后实现）
 *
 * ── 入口在哪（找了八轮才找对）──
 *
 * ❌ 错的方向：找「回复」按钮。评论里**根本没有**回复按钮，
 *    静态扫 34 个元素 0 个，hover 也不冒出来，全页只有「全部 N 条回复」这种展开文字。
 *
 * ✅ 对的入口：**点子评论那一条本身**。
 *    用户截图确认：鼠标移上去那条会变深色（但不出现按钮），点一下就进回复模式。
 *
 * ── 怎么判断「真的进去了」──
 *
 * ⚠️ 这里踩过一次：主评论框的 placeholder 在回复模式下**完全不变**
 *    （还是「评论 (已有267条评论)」），编辑器也空着，没有任何 data 属性。
 *    我第一版只看 main-box，误判成「没切进去」。
 *
 * ✅ 真判据：页面里长出 `.hb-bbs-link__reply-target`，
 *    里面有 `.link-comment__target--comment`（被回复内容摘要）+ 头像 + 发送/取消。
 *
 * ── 怎么知道「正在回复谁」──
 *
 * 主框 DOM 里拿不到 uid。但 `.link-comment__target--comment` 有**被回复的那句话**，
 * 头像 src 也有。所以做法是：点之前先记下目标子评论的 (commentId, uid, 正文, 头像)，
 * 点完用 target--comment 的文案去核对 —— **对上了才发**，对不上就取消并报错。
 *
 * 这比「相信点了就对」稳：点歪了宁可不发，也不要把话说给错的人。
 */

import { sleep } from './browser.mjs'
import {
  SUBCOMMENT_ITEM,
  SUBCOMMENT_AUTHOR,
  SUBCOMMENT_CONTENT,
  COMMENT_ITEM,
  REPLY_TARGET,
  REPLY_TARGET_TEXT,
  REPLY_TARGET_AVATAR,
  REPLY_EDITOR,
  REPLY_SEND_BTN,
  REPLY_CANCEL_IN_BOX,
  LOADING_MASK,
  CAPTCHA_TEXT_RE,
  DETAIL_LOADED_JS,
} from './selectors.mjs'
// 真人节奏（2026-12-07 用户要求）：点击前分步移动鼠标 + 停顿
import { humanClick } from './human-rhythm.mjs'

/**
 * 关掉那个吃掉所有点击的加载遮罩。
 *
 * 2026-12-07 抓到的根因：`.hb-loading-spinner` 尺寸 1032×9733、z-index 100、
 * pointerEvents: auto，**等 20 秒也不消失**，视觉上看不出来，但 elementFromPoint
 * 每次都命中它 —— 表情按钮 onEl=false、点评论正文点不到，全是它干的。
 *
 * 只改样式不删 DOM：删了 Vue 再渲染会报错，改 pointer-events 最轻。
 */
async function neutralizeMask(cdp) {
  try {
    const n = await cdp.eval(`
      (() => {
        let n = 0
        // ⚠️ 两层都要关（2026-12-07 踩过）：
        //   只关 .hb-loading-spinner 不够 —— 它的父级 .hb-loading 同样 pointerEvents:auto，
        //   而且 z-index 4 盖在评论正文（z-index 10）之上，
        //   elementsFromPoint 最顶层命中的就是 .hb-loading。
        //   第一版只关了 spinner，结果 elementFromPoint 还是命中遮罩，点不到。
        for (const el of document.querySelectorAll('.hb-loading-spinner, .hb-loading')) {
          const r = el.getBoundingClientRect()
          // 只处理「铺满页面」的那种，按钮里的小转圈别动
          if (r.width > 500 && r.height > 500) {
            el.style.pointerEvents = 'none'
            el.style.visibility = 'hidden'
            n++
          }
        }
        return n
      })()
    `)
    return n
  } catch {
    return 0
  }
}

/**
 * 列出这篇帖子里所有「可回复的子评论」。
 *
 * @returns {Promise<Array<{commentId:string, parentCommentId:string, uid:string,
 *                          author:string, text:string, avatar:string}>>}
 */
/**
 * 列出**两级评论**：一级评论 + 楼中楼（2026-12-07 加）
 *
 * 为什么加：原来只有 listSubComments，只扫 .comment-children-item（楼中楼）。
 * Agent想回复一条**一级评论**时，用内容定位必然找不到 —— 因为一级评论根本不在查找范围里。
 * 用户观察到的现象是「她没点开楼中楼」，正好印证她瞄的是一级评论。
 *
 * 每条都带 level：
 *   level: 1 → 一级评论 .link-comment__comment-item
 *   level: 2 → 楼中楼   .comment-children-item
 *
 * 点击入口两级不同，所以必须分清楚是哪一级。
 */
export async function listAllComments(cdp) {
  return cdp.eval(`
    (() => {
      const out = []

      // ── 一级评论 ──
      for (const el of document.querySelectorAll(${JSON.stringify(COMMENT_ITEM)})) {
        const hrefEl = el.querySelector('a[href*="/app/user/profile/"]')
        const href = hrefEl ? String(hrefEl.getAttribute('href') || '') : ''
        const m = href.match(/profile\\/(\\d+)/)
        // 正文容器：实测是 .comment-item__content，取不到就退回整块文本
        const c = el.querySelector('.comment-item__content')
        // 作者名：2026-12-07 真机查实 —— 一级评论里有**两个** profile 链接：
        //   ① 头像链 <a href=...profile/UID><div class="hb-cpt-avatar">…</div></a>  innerText 是空的
        //   ② 名字链 <a class="info-box__username" href=...>alo睡不醒</a>       ← 名字在这
        // 原来取第一个（头像链），所以作者名一直是空的。
        const nameEl = el.querySelector('a.info-box__username, .info-box__username')
        const author = nameEl ? (nameEl.innerText || '').trim() : ''
        out.push({
          level: 1,
          commentId: String(el.getAttribute('data-comment-id') || ''),
          parentCommentId: '',
          uid: m ? m[1] : '',
          author,
          text: c ? (c.innerText || '').trim() : '',
          avatar: '',
        })
      }

      // ── 楼中楼 ──
      for (const el of document.querySelectorAll(${JSON.stringify(SUBCOMMENT_ITEM)})) {
        const a = el.querySelector(${JSON.stringify(SUBCOMMENT_AUTHOR)})
        const c = el.querySelector(${JSON.stringify(SUBCOMMENT_CONTENT)})
        const img = el.querySelector('img')
        const parent = el.closest(${JSON.stringify(COMMENT_ITEM)})
        const href = a ? String(a.getAttribute('href') || '') : ''
        const m = href.match(/profile\\/(\\d+)/)
        out.push({
          level: 2,
          commentId: String(el.getAttribute('data-comment-id') || ''),
          parentCommentId: parent ? String(parent.getAttribute('data-comment-id') || '') : '',
          uid: m ? m[1] : '',
          author: a ? (a.innerText || '').trim() : '',
          text: c ? (c.innerText || '').trim() : '',
          avatar: img ? String(img.getAttribute('src') || '') : '',
        })
      }

      return out
    })()
  `)
}

/**
 * 按 commentId / uid / 内容定位一条评论，两级都找（2026-12-07 加）
 *
 * 匹配优先级：commentId（最准）→ uid → 内容。
 * 内容匹配三级退化，避免标点/空格/截断导致误判：
 *   ① 完全包含原文
 *   ② 去掉所有标点空格后包含
 *   ③ 前 8 字包含（最宽松）
 *
 * @returns {{ hit: object|null, all: Array, scanned: {lv1:number, lv2:number} }}
 */
export function pickComment(all, { commentId, uid, textHint }) {
  const scanned = {
    lv1: all.filter((x) => x.level === 1).length,
    lv2: all.filter((x) => x.level === 2).length,
  }

  if (commentId) {
    const hit = all.find((s) => s.commentId === String(commentId))
    if (hit) return { hit, all, scanned }
  }
  if (uid) {
    const sameUid = all.filter((s) => s.uid === String(uid))
    if (sameUid.length) {
      // 同时传了 textHint 时，先在同 uid 的评论里按内容精准匹配，避免同人多条评论认串行
      if (textHint) {
        const raw = String(textHint).trim()
        const norm = (s) => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '')
        const nRaw = norm(raw)
        const head = raw.slice(0, 8)
        const byText =
          sameUid.find((s) => s.text.includes(raw)) ||
          (nRaw && sameUid.find((s) => norm(s.text).includes(nRaw))) ||
          (head && sameUid.find((s) => s.text.includes(head) || norm(s.text).includes(norm(head))))
        if (byText) return { hit: byText, all, scanned }
      }
      // 有多个同 uid 时优先楼中楼（回复楼中楼更自然），再退一级
      const hit = sameUid.find((s) => s.level === 2) || sameUid[0]
      if (hit) return { hit, all, scanned }
    }
  }
  if (textHint) {
    const raw = String(textHint).trim()
    const norm = (s) => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '')

    // ⓪ 作者名匹配（2026-12-08 加，§59.3 第 7 次）
    //
    // 她手里常常只有昵称，写成 reply_to: "门前书肆老掌柜"。
    // 那个值被当 textHint 传进来，但 textHint 原本只比正文 —— 昵称永远匹配不上，
    // 于是报「没找到」，她会以为楼中楼坏了。
    // 先比作者名：完全相等 → 包含。多个同名时优先楼中楼（和 uid 分支口径一致）。
    const nRawName = norm(raw)
    if (nRawName) {
      const byName = all.filter((s) => norm(s.author) === nRawName)
      if (byName.length) {
        const hit = byName.find((s) => s.level === 2) || byName[0]
        return { hit, all, scanned }
      }
      const byNamePart = all.filter((s) => norm(s.author).includes(nRawName))
      if (byNamePart.length) {
        const hit = byNamePart.find((s) => s.level === 2) || byNamePart[0]
        return { hit, all, scanned }
      }
    }

    // ① 完全包含
    let hit = all.find((s) => s.text.includes(raw))
    if (hit) return { hit, all, scanned }

    // ② 去标点空格后包含
    const nRaw = norm(raw)
    if (nRaw) {
      hit = all.find((s) => norm(s.text).includes(nRaw))
      if (hit) return { hit, all, scanned }
    }

    // ③ 前 8 字（原文可能被截断，或她只记得开头）
    const head = raw.slice(0, 8)
    if (head) {
      hit = all.find((s) => s.text.includes(head)) ||
            all.find((s) => norm(s.text).includes(norm(head)))
      if (hit) return { hit, all, scanned }
    }
  }
  return { hit: null, all, scanned }
}

export async function listSubComments(cdp) {
  return cdp.eval(`
    (() => {
      const out = []
      for (const el of document.querySelectorAll(${JSON.stringify(SUBCOMMENT_ITEM)})) {
        const a = el.querySelector(${JSON.stringify(SUBCOMMENT_AUTHOR)})
        const c = el.querySelector(${JSON.stringify(SUBCOMMENT_CONTENT)})
        const img = el.querySelector('img')
        const parent = el.closest(${JSON.stringify(COMMENT_ITEM)})
        const href = a ? String(a.getAttribute('href') || '') : ''
        const m = href.match(/profile\\/(\\d+)/)
        out.push({
          commentId: String(el.getAttribute('data-comment-id') || ''),
          parentCommentId: parent ? String(parent.getAttribute('data-comment-id') || '') : '',
          uid: m ? m[1] : '',
          author: a ? (a.innerText || '').trim() : '',
          text: c ? (c.innerText || '').trim() : '',
          avatar: img ? String(img.getAttribute('src') || '') : '',
        })
      }
      return out
    })()
  `)
}

/** 当前有没有进回复模式；进了就返回被回复的内容和头像 */
export async function readReplyTarget(cdp) {
  return cdp.eval(`
    (() => {
      const box = document.querySelector(${JSON.stringify(REPLY_TARGET)})
      if (!box) return { active: false }
      const t = box.querySelector(${JSON.stringify(REPLY_TARGET_TEXT)})
      const cancelBtn = box.querySelector(${JSON.stringify(REPLY_CANCEL_IN_BOX)})
      // .hb-bbs-link__reply-target 常驻页面，必须有预览文案或取消按钮才算真正进了回复模式
      if (!t && !cancelBtn) return { active: false }
      const targetText =
        (t && (t.innerText || t.textContent || '').trim()) ||
        ''
      const img = box.querySelector(${JSON.stringify(REPLY_TARGET_AVATAR)} + ' img')
      return {
        active: true,
        targetText,
        targetAvatar: img ? String(img.getAttribute('src') || '') : '',
      }
    })()
  `)
}

/** 退出回复模式（点取消） */
export async function cancelReply(cdp) {
  try {
    await cdp.eval(`
      (() => {
        const box = document.querySelector(${JSON.stringify(REPLY_TARGET)})
        if (!box) return false
        const c = box.querySelector(${JSON.stringify(REPLY_CANCEL_IN_BOX)})
        if (c) { c.click(); return true }
        return false
      })()
    `)
    await sleep(600)
    return true
  } catch {
    return false
  }
}

/**
 * 点开某条子评论的回复框。
 *
 * @param {object} cdp
 * @param {object} opts
 * @param {string} [opts.commentId]  目标子评论的 data-comment-id（优先按它找）
 * @param {string} [opts.uid]        目标作者 uid（没给 commentId 时按它找）
 * @param {string} [opts.textHint]   目标正文片段（再兜一层）
 * @param {Function} [opts.log]
 * @returns {Promise<{ok:boolean, message?:string, target?:object, captcha?:boolean}>}
 */
export async function openSubCommentReply(cdp, { commentId, uid, textHint, log = () => {} } = {}) {
  // 页面得是正常的详情页
  //
  // ⚠️ 2026-12-07 修（用户第⑤条：能用结构判断的别用字数门槛）：
  //   原来这里用 `textLen < MIN_PAGE_TEXT_LEN(800)` 判空壳，
  //   结果那篇 322 字的短帖被误判成「风控降级」——
  //   页面明明有正文容器、有评论，只是帖子本身短。
  //   现在改用结构判据 DETAIL_LOADED_JS（和 comment-flow 的 openPostInSite 一致）。
  const st = await cdp.eval(`
    (() => {
      const t = (document.body.innerText || '')
      return {
        textLen: t.length,
        captcha: ${CAPTCHA_TEXT_RE}.test(t),
        subs: document.querySelectorAll(${JSON.stringify(SUBCOMMENT_ITEM)}).length,
        lv1: document.querySelectorAll(${JSON.stringify(COMMENT_ITEM)}).length,
      }
    })()
  `)
  if (st.captcha) return { ok: false, captcha: true, message: '页面上有验证码，先让爸妈点掉。' }

  const loaded = await cdp.eval(DETAIL_LOADED_JS)
  if (!loaded || !loaded.ok) {
    return {
      ok: false,
      rateLimitedShell: Boolean(loaded && loaded.why === 'shell'),
      message:
        loaded && loaded.why === 'shell'
          ? `帖子页是空壳（只有导航栏，${st.textLen} 字），多半是风控降级，等会儿再试。`
          : `帖子页没加载出来（判据 ${loaded ? loaded.why : '无返回'}，${st.textLen} 字）。`,
    }
  }

  // 两级评论一条都没有 = 这帖真没评论，别硬找
  if (!st.subs && !st.lv1) {
    return { ok: false, message: '这篇帖子一条评论都没有，没得回。' }
  }

  await neutralizeMask(cdp)

  // 已经在回复模式：先退出来，免得点错对象
  const pre = await readReplyTarget(cdp)
  if (pre.active) {
    log('已经在回复模式，先取消')
    await cancelReply(cdp)
  }

  // ── 定位目标评论（两级都找，2026-12-07 扩）──
  //
  // 原来只扫楼中楼，导致「回一条一级评论」永远找不到目标。
  // 现在两级一起扫，按 commentId → uid → 内容 定位。
  const all = await listAllComments(cdp)
  const lv1 = all.filter((x) => x.level === 1).length
  const lv2 = all.filter((x) => x.level === 2).length
  log(`评论区共 ${all.length} 条（一级 ${lv1} / 楼中楼 ${lv2}）`)

  const picked = pickComment(all, { commentId, uid, textHint })
  const target = picked.hit

  if (!target) {
    // 第④条：报错说人话 —— 告诉她实际扫了多少条、都什么层级，别只说「没找到楼中楼」
    const hint = textHint ? `「${String(textHint).slice(0, 20)}」` : '（没给内容）'
    return {
      ok: false,
      notFound: true,
      message:
        `没找到要回复的那条评论。这帖扫了 ${lv1} 条一级评论、${lv2} 条楼中楼，` +
        `没有一条对上 ${hint}。` +
        '可能是被删了、内容记错了，或者还折叠在「全部 N 条回复」里没展开。',
    }
  }

  // 按同层级算下标：all 里混了一级评论和楼中楼，而下面 querySelectorAll(ITEM_SEL) 只选同层级
  const sameLevel = all.filter((x) => x.level === target.level)
  const idx = sameLevel.indexOf(target)
  log(
    `目标: [${target.commentId}] L${target.level} ${target.author}(${target.uid}) ` +
      `${String(target.text).slice(0, 30)}`,
  )

  // 一级评论和楼中楼用的是不同选择器，点击流程一样，只是取元素时换选择器
  const ITEM_SEL = target.level === 2 ? SUBCOMMENT_ITEM : COMMENT_ITEM

  // ── 滚进视口 + 再关一次遮罩（滚动可能让它重新出现）──
  await cdp.eval(`
    (() => {
      const els = document.querySelectorAll(${JSON.stringify(ITEM_SEL)})
      const el = els[${idx}]
      if (el) el.scrollIntoView({ block: 'center' })
      return true
    })()
  `)
  await sleep(700)
  await neutralizeMask(cdp)

  // ── 取坐标 + elementFromPoint 验证命中 ──
  //
  // 踩过的坑（§59.6）：取完坐标立刻点，中间布局会变，点在空处。
  // 所以等两次采样坐标一致再点。
  let pos = null
  let lastKey = ''
  let stable = 0
  for (let i = 0; i < 12; i++) {
    const s = await cdp.eval(`
      (() => {
        const els = document.querySelectorAll(${JSON.stringify(ITEM_SEL)})
        const el = els[${idx}]
        if (!el || el.offsetParent === null) return { ok: false, why: 'no-el' }
        // 优先瞄准评论正文元素本身去点（点整个大框容易点到空白区不触发回复模式）
        const contentSel = ${target.level === 2 ? JSON.stringify(SUBCOMMENT_CONTENT) : JSON.stringify('.comment-item__content')}
        const contentEl = el.querySelector(contentSel)
        const clickTarget = (contentEl && contentEl.offsetParent !== null) ? contentEl : el
        const r = clickTarget.getBoundingClientRect()

        // 如果退回到整块一级评论容器，把点击点收进「正文区」（容器顶 → 第一条楼中楼的顶）
        let clickBottom = r.bottom
        if (clickTarget === el && ${target.level === 1 ? 'true' : 'false'}) {
          const kids = el.querySelector(${JSON.stringify(SUBCOMMENT_ITEM)})
          if (kids) {
            const kr = kids.getBoundingClientRect()
            if (kr.top > r.top + 8) clickBottom = kr.top
          }
        }
        const cx = Math.round(r.x + r.width * 0.5)
        const cy = Math.round((r.top + clickBottom) / 2)

        const vw = window.innerWidth, vh = window.innerHeight
        const inView = cx > 0 && cx < vw && cy > 0 && cy < vh
        const hit = inView ? document.elementFromPoint(cx, cy) : null

        // 仅在回复一级评论时，命中的元素不能落进下面的楼中楼（回复楼中楼本身时不算误触）
        const inChild = ${target.level === 1 ? 'true' : 'false'} && Boolean(hit && hit.closest && hit.closest(${JSON.stringify(SUBCOMMENT_ITEM)}))

        return {
          ok: true, x: cx, y: cy, inView,
          onEl: Boolean(hit) && (hit === el || el.contains(hit)) && !inChild,
          inChild,
          hitCls: hit ? String(hit.className || '').slice(0, 60) : '',
        }
      })()
    `)
    if (!s || !s.ok) { await sleep(300); continue }
    if (!s.inView) {
      await cdp.eval(`
        (() => {
          const els = document.querySelectorAll(${JSON.stringify(ITEM_SEL)})
          const el = els[${idx}]
          if (el) el.scrollIntoView({ block: 'center' })
          return true
        })()
      `)
      await sleep(500)
      await neutralizeMask(cdp)
      stable = 0
      continue
    }
    const key = s.x + ',' + s.y
    if (key === lastKey && s.onEl) stable += 1
    else stable = 0
    lastKey = key
    if (stable >= 1) { pos = s; break }
    if (s.onEl && !pos) pos = s
    await sleep(280)
  }

  if (!pos || !pos.onEl) {
    return {
      ok: false,
      message:
        (pos && pos.inChild
          ? `那条${target.level === 2 ? '楼中楼' : '一级评论'}的点击点落在它下面的楼中楼上了，挪不开。`
          : `那条${target.level === 2 ? '楼中楼' : '一级评论'}点不到（被别的层挡住了）。`) +
        (pos ? `命中到 ${pos.hitCls || '未知元素'}。` : ''),
    }
  }

  log(`点: x=${pos.x} y=${pos.y} onEl=${pos.onEl}`)

  // ── 真人点击（2026-12-07 用户要求第②点）──
  // 原来只发一次 mouseMoved、隔 150ms 就按，等于「鼠标瞬间出现在目标上」。
  // 改成：分步移动轨迹 → 到达后停 0.5~1.0 秒 → 按下抬起。仍然只点一次，绝不连点。
  await humanClick(cdp, sleep, { x: pos.x, y: pos.y }, log)
  await sleep(1800)

  // ── 核对：真的进回复模式了吗？回的是不是这一条？──
  let after = await readReplyTarget(cdp)
  if (!after.active) {
    // 坐标点完没切进回复模式时，用正文元素原生 click() 兜底再试一次
    log('坐标点击未进回复模式，尝试正文元素 click() 兜底')
    await cdp.eval(`
      (() => {
        const els = document.querySelectorAll(${JSON.stringify(ITEM_SEL)})
        const el = els[${idx}]
        if (!el) return false
        const contentSel = ${target.level === 2 ? JSON.stringify(SUBCOMMENT_CONTENT) : JSON.stringify('.comment-item__content')}
        const targetEl = el.querySelector(contentSel) || el
        targetEl.click()
        return true
      })()
    `)
    await sleep(1500)
    after = await readReplyTarget(cdp)
  }
  if (!after.active) {
    return {
      ok: false,
      message: '点了那条评论，但没进回复模式（页面没反应）。这次先不发，免得发成一级评论。',
    }
  }

  // 用被回复文案核对目标（忽略空格、换行和标点差异）
  const norm = (s) => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '')
  const want = String(target.text || '').trim().slice(0, 10)
  const got = String(after.targetText || '').trim()
  const nWant = norm(want).slice(0, 8)
  const nGot = norm(got)
  const matched = !want
    ? true
    : got.includes(want) || (nWant.length >= 2 && nGot.includes(nWant))

  if (!matched) {
    log(`⚠ 目标对不上！想回「${want}」，预览是「${got.slice(0, 20)}」，取消`)
    await cancelReply(cdp)
    return {
      ok: false,
      mismatch: true,
      message: `点开的回复框不是那条评论（想回「${want}」，预览是「${got.slice(0, 20) || '空'}」），已经取消了，这次不发。`,
    }
  }

  log(`✓ 回复模式已进，目标核对通过（预览: ${got.slice(0, 20)}）`)
  return { ok: true, target, preview: after }
}

/**
 * 在同一篇帖子里查「我是不是已经回过这个人」。
 *
 * 去重口径（用户定死）：(post_id, 对方用户ID)，同帖一人只回一条，且绝不回自己。
 *
 * @param {Array} subComments  listSubComments 的结果
 * @param {string} myUid       我自己的 uid（从 cookie 里取）
 * @param {string} targetUid   要回的人
 * @returns {{alreadyReplied:boolean, isSelf:boolean, evidence?:object}}
 */
export function checkReplyAllowed(subComments, myUid, targetUid, targetParentId = '') {
  const mine = String(myUid || '').trim()
  const tgt = String(targetUid || '').trim()
  const parentId = String(targetParentId || '').trim()

  if (!tgt && !parentId) return { alreadyReplied: false, isSelf: false, unknownTarget: true }
  if (mine && tgt && tgt === mine) return { alreadyReplied: false, isSelf: true }

  // ⚠️ 2026-12-07 注意：去重**只看楼中楼**（level 2），不看一级评论。
  const myReplies = (subComments || []).filter(
    (s) => String(s.uid) === mine && (s.level === undefined || s.level === 2),
  )

  // 按楼层（parentCommentId）判重：同一条一级评论下只回一条，不同网友的楼层各自可回一条
  const sameThreadReplies = parentId
    ? myReplies.filter((s) => String(s.parentCommentId || '') === parentId)
    : myReplies

  return {
    alreadyReplied: sameThreadReplies.length > 0,
    isSelf: false,
    myReplyCount: sameThreadReplies.length,
    evidence: sameThreadReplies[0] || null,
    precise: Boolean(parentId),
  }
}
