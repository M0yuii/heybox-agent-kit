#!/usr/bin/env node
/**
 * heybox-agent-kit — 零依赖标准 stdio MCP Server
 * 适用于 Antigravity / Claude Desktop / Cursor / 任意支持 MCP 的 Agent
 */
import readline from 'node:readline'
import {
  runReadFlow,
  runCommentFlow,
  runFeedFlow,
  runSearchFlow,
  hotState,
  closeHot,
} from '../core/comment-flow.mjs'
import { getCooldown, HEYBOX_DIR, PROFILE_DIR } from '../core/state.mjs'

const TOOLS = [
  {
    name: 'heybox_status',
    description: '查看小黑盒本地浏览器热会话状态、冷却状态和数据目录配置。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'heybox_feed',
    description: '通过真实 Edge 浏览器刷取小黑盒首页推荐流帖子列表。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '返回条数上限（默认 10）' },
      },
    },
  },
  {
    name: 'heybox_search',
    description: '通过真实 Edge 浏览器按关键词搜索小黑盒帖子。',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '搜索关键词' },
        limit: { type: 'number', description: '返回条数上限（默认 10）' },
      },
      required: ['keyword'],
    },
  },
  {
    name: 'heybox_read',
    description: '通过真实 Edge 浏览器打开并读取指定小黑盒帖子正文与热评。',
    inputSchema: {
      type: 'object',
      properties: {
        post_id: { type: 'string', description: '帖子 link_id（纯数字字符串）' },
        want_comments: { type: 'boolean', description: '是否一并读取热评（默认 true）' },
      },
      required: ['post_id'],
    },
  },
  {
    name: 'heybox_comment',
    description: '通过真实 Edge 浏览器在小黑盒指定帖子下发表主评或回复楼中楼。',
    inputSchema: {
      type: 'object',
      properties: {
        post_id: { type: 'string', description: '帖子 link_id（纯数字字符串）' },
        content: { type: 'string', description: '评论正文内容' },
        reply_to_comment_id: { type: 'string', description: '可选：回复某条一级评论的 comment_id' },
        reply_to_author: { type: 'string', description: '可选：被回复作者昵称（用于楼中楼定位）' },
        reply_to_content: { type: 'string', description: '可选：被回复评论片段（用于楼中楼定位）' },
      },
      required: ['post_id', 'content'],
    },
  },
  {
    name: 'heybox_close_browser',
    description: '安全关闭当前 Agent 专属的有头 Edge 热会话窗口。',
    inputSchema: { type: 'object', properties: {} },
  },
]

function writeMsg(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

async function handleToolCall(name, args = {}) {
  if (name === 'heybox_status') {
    return {
      ok: true,
      dataDir: HEYBOX_DIR,
      profileDir: PROFILE_DIR,
      cooldown: getCooldown(),
      hot: hotState(),
    }
  }
  if (name === 'heybox_feed') {
    return await runFeedFlow({
      limit: Number(args.limit || 10),
      profileDir: PROFILE_DIR,
    })
  }
  if (name === 'heybox_search') {
    return await runSearchFlow({
      keyword: String(args.keyword || ''),
      limit: Number(args.limit || 10),
      profileDir: PROFILE_DIR,
    })
  }
  if (name === 'heybox_read') {
    return await runReadFlow({
      postId: String(args.post_id || ''),
      wantComments: args.want_comments !== false,
      profileDir: PROFILE_DIR,
    })
  }
  if (name === 'heybox_comment') {
    const replyTo = (args.reply_to_comment_id || args.reply_to_author || args.reply_to_content)
      ? {
          commentId: args.reply_to_comment_id ? String(args.reply_to_comment_id) : undefined,
          author: args.reply_to_author ? String(args.reply_to_author) : undefined,
          content: args.reply_to_content ? String(args.reply_to_content) : undefined,
        }
      : null
    return await runCommentFlow({
      postId: String(args.post_id || ''),
      text: String(args.content || ''),
      profileDir: PROFILE_DIR,
      replyTo,
    })
  }
  if (name === 'heybox_close_browser') {
    await closeHot()
    return { ok: true, message: '浏览器已安全关闭' }
  }
  throw new Error(`Unknown tool: ${name}`)
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', async (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let req
  try {
    req = JSON.parse(trimmed)
  } catch {
    return
  }
  const { id, method, params } = req
  if (method === 'initialize') {
    return writeMsg({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'heybox-agent-kit', version: '1.0.0' },
      },
    })
  }
  if (method === 'notifications/initialized') return
  if (method === 'tools/list') {
    return writeMsg({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
  }
  if (method === 'tools/call') {
    try {
      const result = await handleToolCall(params?.name, params?.arguments || {})
      return writeMsg({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] },
      })
    } catch (err) {
      return writeMsg({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: String(err?.message || err) }],
        },
      })
    }
  }
  if (id !== undefined) {
    writeMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
  }
})
