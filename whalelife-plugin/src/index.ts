/*!
 * heybox-agent-kit — 通用 WhaleLife 插件入口
 * 零硬编码路径，数据目录通过环境变量 HEYBOX_DATA_DIR / HEYBOX_PROFILE_DIR 控制。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const bundledCoreDir = path.resolve(__dirname, '..', 'core')
const repoCoreDir = path.resolve(__dirname, '..', '..', 'core')
const coreDir = fs.existsSync(bundledCoreDir) ? bundledCoreDir : repoCoreDir

async function loadCore() {
  const flow = await import(pathToFileURL(path.join(coreDir, 'comment-flow.mjs')).href)
  const state = await import(pathToFileURL(path.join(coreDir, 'state.mjs')).href)
  return { flow, state }
}

export async function apply(ctx: any) {
  // 1. 只读与会话管理工具（与公开发言拆分，便于只读用户单独授权）
  ctx.tools.register({
    name: 'heybox_read',
    origin: { platform: '小黑盒', action: '浏览小黑盒或管理本实例会话' },
    description: '小黑盒只读与会话管理工具：支持 status（查冷却与状态）、feed（刷推荐）、search（搜帖子）、read（读帖与热评）、close（关闭本实例热会话浏览器）。不包含公开发言权限。',
    schema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'feed', 'search', 'read', 'close'],
          description: '要执行的只读或关闭操作',
        },
        keyword: { type: 'string', description: '搜索关键词（search 必填）' },
        limit: { type: 'number', description: '返回条数上限（feed / search 可选，默认 10）' },
        post_id: { type: 'string', description: '帖子 link_id（read 必填）' },
        want_comments: { type: 'boolean', description: '读帖时是否读取热评（read 可选，默认 true）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async run(args: any) {
      const { flow, state } = await loadCore()
      const action = String(args?.action || 'status')
      let result: any
      if (action === 'status') {
        result = {
          ok: true,
          dataDir: state.HEYBOX_DIR,
          profileDir: state.PROFILE_DIR,
          cooldown: state.getCooldown(),
          hot: flow.hotState(),
        }
      } else if (action === 'feed') {
        result = await flow.runFeedFlow({
          limit: Number(args?.limit || 10),
          profileDir: state.PROFILE_DIR,
        })
      } else if (action === 'search') {
        result = await flow.runSearchFlow({
          keyword: String(args?.keyword || ''),
          limit: Number(args?.limit || 10),
          profileDir: state.PROFILE_DIR,
        })
      } else if (action === 'read') {
        result = await flow.runReadFlow({
          postId: String(args?.post_id || ''),
          wantComments: args?.want_comments !== false,
          profileDir: state.PROFILE_DIR,
        })
      } else if (action === 'close') {
        const res = await flow.closeHot()
        result = {
          ok: Boolean(res.ok),
          closed: Boolean(res.closed),
          unverified: Boolean(res.unverified),
          method: res.method,
          message: res.ok
            ? (res.closed ? '本实例浏览器已关闭' : (res.message || '当前没有由本实例打开的浏览器'))
            : `尚未确认关闭，可重试（${res.error || '未知错误'}）`,
          error: res.error || null,
        }
      } else {
        result = { ok: false, error: `未知 action: ${action}` }
      }
      return JSON.stringify(result, null, 2)
    },
  })

  // 2. 公开发言工具（独立授权）
  ctx.tools.register({
    name: 'heybox_comment',
    origin: { platform: '小黑盒', action: '在小黑盒公开发表评论或回复' },
    description: '小黑盒公开发言工具：对指定帖子发表主评论，或回复楼中楼评论。需单独授权。',
    schema: {
      type: 'object',
      properties: {
        post_id: { type: 'string', description: '帖子 link_id（必填）' },
        content: { type: 'string', description: '评论正文（必填）' },
        reply_to_comment_id: { type: 'string', description: '可选：回复一级评论 ID' },
        reply_to_author: { type: 'string', description: '可选：被回复作者昵称' },
        reply_to_content: { type: 'string', description: '可选：被回复评论片段' },
      },
      required: ['post_id', 'content'],
      additionalProperties: false,
    },
    async run(args: any) {
      const { flow, state } = await loadCore()
      const replyTo = (args?.reply_to_comment_id || args?.reply_to_author || args?.reply_to_content)
        ? {
            commentId: args?.reply_to_comment_id ? String(args.reply_to_comment_id) : undefined,
            author: args?.reply_to_author ? String(args.reply_to_author) : undefined,
            content: args?.reply_to_content ? String(args.reply_to_content) : undefined,
          }
        : null
      const result = await flow.runCommentFlow({
        postId: String(args?.post_id || ''),
        text: String(args?.content || ''),
        profileDir: state.PROFILE_DIR,
        replyTo,
      })
      return JSON.stringify(result, null, 2)
    },
  })

  // 停用/卸载时等待异步清理真正完成；失败或无法核实归属时记录告警，不静默吞掉
  ctx.effect?.(() => async () => {
    const { flow } = await loadCore()
    const res = await flow.closeHot()
    if (!res.ok) {
      const msg = `[heybox] 停用清理尚未确认关闭热浏览器：${res.error || '未知错误'}`
      if (typeof ctx.logger?.warn === 'function') ctx.logger.warn(msg)
      else console.warn(msg)
    }
  })
}
