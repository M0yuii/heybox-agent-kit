/**
 * 小黑盒网页端 DOM 选择器（阶段 0 实测确认，2026-12-06）
 *
 * 每一条都来自真机核实，不是猜的。改这些值之前先跑 phase0-dom.mjs 重新确认。
 */

/** 首页卡片链接（点进帖子用） */
export const HOME_CARD_LINK = 'a[href*="/app/bbs/link/"]'

/**
 * 搜索结果页的帖子链接。
 * 实测和首页同一个结构，但单独命名 —— 以后两边 DOM 分道扬镳时各改各的，
 * 不会改一处把另一处改坏。
 */
export const SEARCH_CARD_LINK = 'a[href*="/app/bbs/link/"]'

/**
 * 搜索结果页路由。
 *
 * ⚠️ 为什么直接用 URL 而不是操作搜索框（2026-12-06 实测定的）：
 *   点搜索框那条路要 4 步——focus、设 value、dispatch input、点按钮，
 *   每步都能失败；而 /app/search/list?q= 直接导航就出结果，实测 8 条全在。
 *   少 4 个失败点，还省掉 SPA 输入框的 composition 事件坑。
 *
 * 注意不是 /search?q=（那个返回 "unknown static route"，是死路）。
 */
export const SEARCH_PAGE_URL = 'https://www.xiaoheihe.cn/app/search/list'

/** 卡片外层容器 */
export const HOME_CARD_BOX = '.bbs-home__content-item'

/** 详情页正文容器 */
export const DETAIL_CONTENT = '.hb-bbs-link__content'

/** 详情页评论列表 */
export const DETAIL_COMMENT_LIST = '.link-comment__list'

/** 单条评论 */
export const DETAIL_COMMENT_ITEM = '.link-comment'

/** 底部常驻评论栏外层 */
export const REPLY_MAIN_BOX = '.link-reply__main-box'

// ─────────────────── 楼中楼（2026-12-07 真机 + 人眼双确认）───────────────────

/**
 * 楼中楼回复入口 —— **就是子评论本身，不是按钮**。
 *
 * 2026-12-07 用户截图确认：鼠标移到子评论上，那一条会变深色，但**不出现「回复」按钮**；
 * 直接点那一条，底部主评论框就切成回复模式（长出 发送 / 取消）。
 *
 * 我先前找了七八轮「回复」按钮都是 0 个 —— 方向就错了，根本没有按钮。
 *
 * 结构（一条一级评论下挂 N 条）：
 *   .link-comment__comment-item[data-comment-id="父评论id"]
 *     └ .comment-children-item[data-comment-id="这条子评论id"]
 *         ├ a.children-item__comment-creator[href=/app/user/profile/<uid>]
 *         ├ span.children-item__reply-to   （一个冒号）
 *         └ p.children-item__comment-content
 */
export const SUBCOMMENT_ITEM = '.comment-children-item'
/** 子评论作者链接（从 href 里抠 uid） */
export const SUBCOMMENT_AUTHOR = '.children-item__comment-creator'
/** 子评论正文 */
export const SUBCOMMENT_CONTENT = '.children-item__comment-content'
/** 一级评论条目（用来找它下面挂了哪些子评论） */
export const COMMENT_ITEM = '.link-comment__comment-item'

/**
 * 回复模式容器 —— **这是判断「有没有真的进回复模式」的唯一可靠依据**。
 *
 * 2026-12-07 实测结构（点完子评论后长出这一坨）：
 *
 *   .hb-bbs-link__reply-target
 *     └ .link-reply.expand.link-comment__reply[data-reply_wrapper="true"]
 *         ├ .link-comment__target-box
 *         │   ├ .hb-cpt-avatar.link-comment__target--avatar  → img 头像
 *         │   └ p.link-comment__target--comment             → 被回复的内容摘要
 *         └ .link-reply__main-box                            → 输入框 + 发送/取消
 *
 * ⚠️ 主评论框自己的 placeholder 在回复模式下**完全不变**（还是「评论 (已有N条评论)」），
 *    编辑器也是空的、没有 data 属性。所以**光看 main-box 判断不出进没进回复模式** ——
 *    必须看这个 reply-target 在不在。我第一版探针就是只看 main-box，误判成「没切进去」。
 */
export const REPLY_TARGET = '.hb-bbs-link__reply-target'
/** 被回复的内容摘要（用来核对「回复的是不是想回的那条」） */
export const REPLY_TARGET_TEXT = '.link-comment__target--comment'
/** 被回复者的头像 */
export const REPLY_TARGET_AVATAR = '.link-comment__target--avatar'


/**
 * 全屏加载遮罩。
 *
 * ⚠️ 这个东西是「什么都点不到」的根因（2026-12-07 抓到）：
 *    尺寸 1032×9733、z-index 100、pointerEvents: auto，**等 20 秒也不消失**，
 *    视觉上看不出来，但 elementFromPoint 每次都命中它，所有坐标点击全被吃掉。
 *    表情按钮 onEl=false、点评论正文点不到，都是它干的。
 *
 * 处理：点之前把它 pointer-events 关掉（只改样式，不删 DOM，免得 Vue 报错）。
 */
export const LOADING_MASK = '.hb-loading-spinner'

/** 回复模式的判据：主框里出现「取消」按钮（正常态只有 赞/收藏/评论数） */
export const REPLY_CANCEL_IN_BOX = '.link-reply__menu-btn.hb-color__btn--cancel'


/** 评论输入框（ProseMirror 富文本） */
export const REPLY_EDITOR = '.link-reply__editor .ProseMirror'

/** 输入框占位文字（含评论总数） */
export const REPLY_PLACEHOLDER = '.link-reply__placeholder'

/**
 * 发送按钮。
 *
 * ⚠️ 关键：这个按钮只有在编辑器**被聚焦并输入内容之后**才会出现。
 * 直接查是查不到的 —— 必须先 el.focus()，再输入，它才会长出来。
 * 阶段 0 实测：不 focus 时三种输入方式全部无效，activeElement 一直是 none。
 */
export const REPLY_SEND_BTN = '.link-reply__menu-btn.hb-color__btn--confirm'

/** 取消按钮 */
export const REPLY_CANCEL_BTN = '.link-reply__menu-btn.hb-color__btn--cancel'

/** 验证码/限流文本特征 */
export const CAPTCHA_TEXT_RE = /验证码|安全验证|尝试太多|点击次数过多|操作过于频繁|请完成验证|滑动验证|人机验证/

/** 登录按钮特征 */
export const LOGIN_BTN_RE = /^\s*(登录|立即登录|扫码登录)\s*$/

/** 页面空壳判据（正文太少说明没加载出来） */
export const MIN_PAGE_TEXT_LEN = 800

/**
 * 判断详情页是不是真的加载出来了。
 *
 * ⚠️ 2026-12-07 用户报「我的出道帖打不开」——查出来是**纯字数门槛误杀**：
 *    198739799 那篇全文只有 591 字（正文短、评论 1 条），
 *    但 `.hb-bbs-link__content` 在、正文在、评论在，**页面完全是好的**。
 *    旧的 `textLen < 800` 判据把它当成空壳，报「打不开」。
 *
 * 所以判据改成**结构优先、字数兜底**：
 *   · 有正文容器 `.hb-bbs-link__content` → 正常（短帖也算正常）
 *   · 没有容器但有作者名 + 标题区 → 也算正常（个别页面结构变体）
 *   · 两者都没有，且字数很少 → 才是真空壳（风控降级时只有导航+页脚 277 字）
 *
 * 用法：把这个表达式拼进 cdp.eval 的页面 JS 里，返回 { ok, why }。
 */
export const DETAIL_LOADED_JS = `
  (() => {
    const t = (document.body.innerText || '')
    const captcha = /验证码|安全验证|人机验证|滑动验证/.test(t)
    if (captcha) return { ok: false, why: 'captcha' }
    // 详情页：正文容器
    if (document.querySelector('.hb-bbs-link__content')) return { ok: true, why: 'content' }
    // 发帖页：编辑器（⚠️ 2026-12-07 补。发帖页正常只有 575 字，纯字数门槛永远卡住它，
    //   所以解冻判定也必须认编辑器，否则发帖页的验证码点完了也解不了冻）
    if (document.querySelector('.ProseMirror')) return { ok: true, why: 'editor' }
    const hasAuthor = Boolean(document.querySelector('.hb-bbs-link__header, .page-header__username, [class*="link-content__author"]'))
    const hasTitle = Boolean(document.querySelector('.link-content__title, [class*="link-title"]'))
    if (hasAuthor && hasTitle) return { ok: true, why: 'author+title' }
    if (hasAuthor && t.length >= 300) return { ok: true, why: 'author+len' }
    if (t.length >= ${MIN_PAGE_TEXT_LEN}) return { ok: true, why: 'len-only' }
    return { ok: false, why: 'shell', textLen: t.length }
  })()
`


// ─────────────────────── 发帖页（2026-12-06 阶段 0 实测）───────────────────────

/**
 * 发帖页 URL。
 *
 * ⚠️ /creator/editor 是**空壳**（只有导航栏，没有编辑器）。
 *    必须带 draft 上下文才渲染，实测自己拼也能用：
 *    /creator/editor/draft/image_text/local_<ts>_<rand>?draft_session_id=draft_session_<ts>_<rand>
 *    （Gemini 拍板：先试自己拼，认了就不用点「发布内容」绕一圈）
 */
export const POST_EDITOR_URL = 'https://www.xiaoheihe.cn/creator/editor/draft/image_text'

/** 标题编辑器（上限 30 字） */
export const POST_TITLE_EDITOR = '.editor-title__container .ProseMirror'

/** 正文编辑器（上限 1000 字） */
export const POST_BODY_EDITOR = '.image-text__edit-content--inner .ProseMirror'

/**
 * 图片上传区（102×102 的 + 号）。
 *
 * ⚠️ 必须用**真实鼠标事件**点它。实测 JS 的 .click() 不触发 fileChooserOpened。
 * ⚠️ 可能被 .hb-loading.is-fullscreen 或 .t-mask 全屏遮罩盖住，
 *    点之前必须用 elementFromPoint 验证中心点真的命中它。
 */
export const POST_UPLOAD_BOX = '.editor-image-wrapper__box.upload'

/** 上传成功后图片所在的容器（class 会从 upload 变成 draggable first） */
export const POST_UPLOADED_IMG = '.editor-image-wrapper__box-image img.hb-cpt__image-elem'

/** 保存草稿按钮（512,968）—— 真的会存到服务端草稿箱 */
export const POST_SAVE_DRAFT_BTN = '.editor-publish__save-draft'

/** 草稿箱按钮（920,960）—— ⚠️ 只是跳到草稿列表页，不是保存！别混 */
export const POST_DRAFT_LIST_BTN = '.editor-publish__btn.sub-btn'

/** 发布按钮（1036,960）—— 严格只点一次 */
export const POST_PUBLISH_BTN = '.editor-publish__btn.main-btn'

/** 权限下拉：当前值 / 选项（选项的 innerText 是空的，要用 textContent 读） */
export const POST_VIEW_SELECTOR_ACTIVE = '.selector__active'
export const POST_VIEW_SELECTOR_ITEM = '.selector__pull-list-item'

/** 全屏遮罩（任一存在都不能点任何东西） */
export const POST_MASK_SPINNER = '.hb-loading.is-fullscreen'
export const POST_MASK_TMASK = '.t-mask'

/**
 * 腾讯验证码 iframe。
 * 验证通过后会被移到 left: -9999 / top: -9999（这是最可靠的解冻信号）。
 */
export const POST_CAPTCHA_IFRAME = '#tcaptcha_iframe_dy'

/** 发帖页的「内容为空」判据（比详情页低，因为编辑区本身字少） */
export const POST_MIN_TEXT_LEN = 300

