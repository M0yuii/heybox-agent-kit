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
  ctx.tools.register({
    name: 'heybox',
    origin: { platform: '小黑盒', action: '浏览或互动小黑盒' },
    description: '小黑盒浏览器互动工具：支持 status（查冷却与状态）、feed（刷推荐）、search（搜帖子）、read（读帖与热评）、comment（发主评或回复楼中楼）、close（关闭热会话浏览器）。',
    schema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'feed', 'search', 'read', 'comment', 'close'],
          description: '要执行的操作',
        },
        keyword: { type: 'string', description: '搜索关键词（search 必填）' },
        limit: { type: 'number', description: '返回条数上限（feed / search 可选，默认 10）' },
        post_id: { type: 'string', description: '帖子 link_id（read / comment 必填）' },
        want_comments: { type: 'boolean', description: '读帖时是否读取热评（read 可选，默认 true）' },
        content: { type: 'string', description: '评论正文（comment 必填）' },
        reply_to_comment_id: { type: 'string', description: '可选：回复一级评论 ID' },
        reply_to_author: { type: 'string', description: '可选：被回复作者昵称' },
        reply_to_content: { type: 'string', description: '可选：被回复评论片段' },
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
      } else if (action === 'comment') {
        const replyTo = (args?.reply_to_comment_id || args?.reply_to_author || args?.reply_to_content)
          ? {
              commentId: args?.reply_to_comment_id ? String(args.reply_to_comment_id) : undefined,
              author: args?.reply_to_author ? String(args.reply_to_author) : undefined,
              content: args?.reply_to_content ? String(args.reply_to_content) : undefined,
            }
          : null
        result = await flow.runCommentFlow({
          postId: String(args?.post_id || ''),
          text: String(args?.content || ''),
          profileDir: state.PROFILE_DIR,
          replyTo,
        })
      } else if (action === 'close') {
        await flow.closeHot()
        result = { ok: true, message: '浏览器已安全关闭' }
      } else {
        result = { ok: false, error: `未知 action: ${action}` }
      }
      return JSON.stringify(result, null, 2)
    },
  })

  ctx.effect?.(() => () => {
    loadCore().then(({ flow }) => flow.closeHot?.()).catch(() => {})
  })
}
