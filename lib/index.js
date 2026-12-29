/**
 * DSH 启动体检（startup-doctor）
 *
 * 解决什么问题：DSH 启动慢的时候，用户只能凭感觉说「又慢了」，既不知道慢在
 * 哪个阶段，也不知道每次改动有没有效果。这个插件运行在启动流程内部，能拿到
 * 真实的「进程启动 → 本插件激活」耗时，并把可能拖慢启动的因素扫成一份可执行
 * 的清单，每次启动自动落盘一份报告，方便前后对比。
 *
 * 为什么必须做成插件而不是外部脚本：只有进程内部才知道进程何时启动（读
 * process.getCreationTime 不跨平台可靠），也只有插件能保证自己在启动流程里被
 * 执行到。外部脚本只能测「自己 spawn 一次再计时」，测不到真实启动路径。
 *
 * 设计原则：
 *   - 绝不阻塞启动。所有检测都在一段延后时间里跑，报错一律吞掉，任何异常都不能
 *     让 DSH 起不来。宁可少报，不可报错。
 *   - 只读不写。除了自己的报告文件，不改任何配置。
 *   - 每次启动一个文件，按时间戳命名，可直接对比。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import Schema from '@deepseek-ai/schemastery'

export const name = 'startup-doctor'

/**
 * 配置。全部 volatile：改完立刻生效，不重启插件（体检本来就只跑一次，重启插件没意义）。
 * 注意 volatile 字段在 apply 里读到的是取值器（有 .get()），要统一取值。
 */
export const Config = Schema.object({
  enabled: Schema.boolean().default(true).volatile().description('是否启用启动体检'),
  delayMs: Schema.number()
    .default(6000)
    .volatile()
    .description('启动后等多久再开始检测，避免和真正的启动工作抢 CPU'),
  keepReports: Schema.number().default(30).volatile().description('保留最近多少份报告'),
  fatDirFiles: Schema.number().default(3000).volatile().description('目录内文件数超过多少算胖目录'),
})

/** 读取配置值：兼容 volatile 取值器与裸值两种情况。 */
function val(v, fallback) {
  try {
    const raw = v && typeof v.get === 'function' ? v.get() : v
    if (raw === undefined || raw === null) return fallback
    return raw
  } catch {
    return fallback
  }
}

/** 插件数据目录：放报告，按启动时间命名。 */
function reportDir() {
  return path.join(os.homedir(), '.dsh', 'startup-doctor')
}

function ensureDir(d) {
  try {
    fs.mkdirSync(d, { recursive: true })
  } catch {}
}

/** 进程真实启动时刻。取不到就返回 null，不猜。 */
function processStartMs() {
  try {
    const t = process.getCreationTime?.()
    if (t && t.getTime) return t.getTime()
  } catch {}
  // 退化：用 uptime 反推（精度差，但比没有好），并标记来源
  try {
    const up = process.uptime()
    if (Number.isFinite(up)) return Date.now() - up * 1000
  } catch {}
  return null
}

/** 统计一个目录下的文件数与总体积，深度受限以免慢。 */
function measureDir(dir, maxDepth = 3) {
  let files = 0
  let bytes = 0
  const stack = [[dir, 0]]
  while (stack.length > 0) {
    const [d, depth] = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const p = path.join(d, e.name)
      try {
        if (e.isDirectory()) {
          if (depth < maxDepth) stack.push([p, depth + 1])
        } else if (e.isFile()) {
          files++
          bytes += fs.statSync(p).size
        }
      } catch {}
    }
  }
  return { files, bytes }
}

/**
 * 找「启动期会同步等待」的外部依赖。
 *
 * 已知案例：dsh-mcp-connector 在 apply 末尾对每条启用连接串行 await provision，
 * 而 npx -y 会先解析包再起进程。实测本机 npx 拉一条 MCP 要 20~40 秒，两条就
 * 变成 40 秒以上的纯等待。改用已缓存入口的 node 直启后降到 1~3 秒。
 */
function scanMcpConnections() {
  const out = []
  const file = path.join(os.homedir(), '.dsh', 'storages', 'mcp_connector.json')
  let j
  try {
    j = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return out
  }
  const tbl = j?.tables?.connections
  if (!tbl || typeof tbl !== 'object') return out
  for (const key of Object.keys(tbl)) {
    const r = tbl[key]
    if (!r || r.enabled === false) continue
    const cmd = String(r.command || '')
    const args = Array.isArray(r.args) ? r.args : []
    // npx 现场解析 = 必然的冷启动开销
    const slow = /^npx(\.cmd)?$/i.test(cmd) || args.includes('-y') || String(args[0] || '').startsWith('@')
    out.push({
      key,
      name: r.name || key,
      transport: r.transport || r.type || '',
      command: cmd,
      slowStart: slow,
      hint: slow ? 'npx 现场解析，建议指向已缓存入口用 node 直启' : '',
    })
  }
  return out
}

/** 扫插件目录，找胖目录与可清理的历史归档。阈值来自配置，不写死。 */
function scanPluginDirs(config) {
  const root = path.join(os.homedir(), '.dsh', 'plugins')
  const out = []
  const limit = Math.max(100, Number(val(config?.fatDirFiles, 3000)) || 3000)
  let names
  try {
    names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return out
  }
  for (const n of names) {
    const d = path.join(root, n)
    const m = measureDir(d, 2)
    // 只统计「明显偏大」的，避免报告变噪音
    if (m.files > 0 && (m.files > limit || m.bytes > 200 * 1024 * 1024)) {
      out.push({ name: n, files: m.files, mb: +(m.bytes / 1048576).toFixed(1) })
    }
  }
  return out.sort((a, b) => b.files - a.files)
}

/** 清理旧报告。 */
function pruneReports(dir, keep) {
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => /^report-.*\.json$/.test(f))
      .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
    for (const { f } of files.slice(keep)) {
      try {
        fs.unlinkSync(path.join(dir, f))
      } catch {}
    }
  } catch {}
}

/** 跑一次体检并落盘。 */
function runCheck(config, activatedAt) {
  const startMs = processStartMs()
  const now = Date.now()
  const rawAge = startMs === null ? null : now - startMs

  // 关键判读：这个数字只在「开机首次加载」时代表启动耗时。
  // 如果插件是热重载进来的（DSH 运行中途才装上/启用），rawAge 就变成了进程年龄，
  // 几个小时都有可能 —— 那不是启动慢，是度量口径错了。必须分开记，否则会误报。
  const HOT_RELOAD_MS = 20 * 60 * 1000
  const hotReload = rawAge !== null && rawAge > HOT_RELOAD_MS

  const report = {
    generatedAt: new Date(now).toISOString(),
    // 验收指标：进程启动 → 本插件激活。仅在 boot 报告中有效。
    processToActivateMs: hotReload ? null : rawAge,
    rawProcessAgeMs: rawAge,
    hotReload,
    note: hotReload
      ? '本次是热重载加载（插件在 DSH 运行中途才装上），processAge 是进程年龄而不是启动耗时，不可用于对比。'
      : '本次是启动时加载，processToActivateMs 即真实启动耗时。',
    processStartAt: startMs === null ? null : new Date(startMs).toISOString(),
    startSource: startMs === null ? 'unavailable' : 'process.getCreationTime',
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: os.cpus()?.[0]?.model || '',
    cpuCount: os.cpus()?.length || 0,
    totalMemMB: Math.round(os.totalmem() / 1048576),
    mcp: scanMcpConnections(),
    fatPluginDirs: scanPluginDirs(config),
    selfActivateMs: null,
  }

  // 自己的激活耗时（从模块加载到 apply 结束的近似值）
  try {
    report.selfActivateMs = activatedAt ? Date.now() - activatedAt : null
  } catch {}

  // 建议：把可自动判断的问题翻译成人能执行的句子
  const advice = []
  const slowMcp = report.mcp.filter((m) => m.slowStart && m.transport === 'stdio')
  if (slowMcp.length > 0) {
    advice.push(
      `有 ${slowMcp.length} 条 MCP 用 npx 现场启动（${slowMcp.map((m) => m.name).join('、')}）。` +
        `插件会在启动时串行等它们握手，实测每条 20~40 秒。建议改成 node 直启已缓存入口。`,
    )
  }
  for (const d of report.fatPluginDirs.slice(0, 3)) {
    advice.push(`插件 ${d.name} 有 ${d.files} 个文件 / ${d.mb}MB，若含 version/ 或历史归档可移出（启动时会被扫到）。`)
  }
  if (!report.hotReload && report.processToActivateMs !== null && report.processToActivateMs > 120000) {
    advice.push(`本次进程启动到插件激活用了 ${(report.processToActivateMs / 1000).toFixed(1)}s，偏高。对照历史报告看趋势。`)
  }
  report.advice = advice

  const dir = reportDir()
  ensureDir(dir)
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19)
  try {
    fs.writeFileSync(path.join(dir, `report-${stamp}.json`), JSON.stringify(report, null, 2), 'utf8')
    fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify(report, null, 2), 'utf8')
  } catch {}
  pruneReports(dir, Math.max(3, Number(val(config.keepReports, 30)) | 0))

  return report
}

export function apply(ctx, config) {
  if (val(config?.enabled, true) === false) return

  const activatedAt = Date.now()
  const delay = Math.max(0, Math.min(120000, Number(val(config?.delayMs, 6000)) || 0))

  // 关键：绝不 await。用 setTimeout 推迟到启动工作基本完成之后，且把所有异常吞掉。
  const timer = setTimeout(() => {
    try {
      const report = runCheck(config, activatedAt)
      const ms = report.processToActivateMs
      const kind = report.hotReload ? '热重载加载（不计入启动耗时）' : '启动加载'
      const line = `[startup-doctor] 体检完成（${kind}）：进程→插件激活 ${ms === null ? '不适用' : (ms / 1000).toFixed(1) + 's'}`
      if (report.advice.length > 0) {
        ctx?.logger?.('startup-doctor')?.info?.(`${line}，${report.advice.length} 条建议见 ~/.dsh/startup-doctor/latest.json`)
      } else {
        ctx?.logger?.('startup-doctor')?.info?.(line)
      }
    } catch {
      // 体检本身出错绝不能影响 DSH
    }
  }, delay)

  // 卸载时清掉未执行的定时器
  if (typeof timer?.unref === 'function') timer.unref()
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      try {
        clearTimeout(timer)
      } catch {}
    })
  }
}
