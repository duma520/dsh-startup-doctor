# dsh-startup-doctor —— DSH 启动体检插件

**一句话**：在 DSH 启动流程内部记录「进程启动 → 本插件激活」的真实耗时，扫描拖慢启动的 npx 冷启动 MCP 与偏大的插件目录，每次启动自动落盘一份可前后对比的 JSON 报告。

- **适合谁**：觉得 DSH 启动慢、想知道慢在哪一段、想知道某次优化到底有没有效果的用户与插件开发者。
- **解决什么问题**：以前只能凭感觉说「又慢了」，既没有数字也没有前后对比；外部脚本只能「自己 spawn 一次再计时」，测不到用户真实经历的启动路径。

---

## 目录

- [零基础入门](#零基础入门)
- [它测什么：报告字段逐个讲](#它测什么报告字段逐个讲)
- [报告在哪、叫什么、留多少份](#报告在哪叫什么留多少份)
- [配置项](#配置项)
- [三个以上完整使用场景](#三个以上完整使用场景)
- [工作原理（技术参考）](#工作原理技术参考)
- [排错手册](#排错手册)
- [FAQ](#faq)
- [已知限制与安全说明](#已知限制与安全说明)
- [目录结构与开发](#目录结构与开发)
- [版本更新简介](#版本更新简介)
- [许可](#许可)

---

## 零基础入门

### 这是什么

一个**没有界面、在后台自动运行**的 DSH 插件。DSH 启动时加载它，它先挂一个定时器（默认 6 秒后触发），等真正的启动工作基本做完，再在后台跑一次检测，把结果写成 JSON 文件。你不需要点任何按钮、也不需要输入任何命令。

### 装在哪

- 插件目录：`%USERPROFILE%\.dsh\plugins\dsh-startup-doctor`
- 注册位置：`%USERPROFILE%\.dsh\profiles\desktop\package.json` 的 `dsh.profile.bundles` 数组里包含 `@duma520/dsh-startup-doctor`（DSH 会从 `~/.dsh/plugins` 目录加载本地插件）。
- 报告目录：`%USERPROFILE%\.dsh\startup-doctor\`（首次生成报告时自动创建）。

### 怎么启动 / 第一次用点什么

1. 把插件目录放好，确认已加入 `dsh.profile.bundles`，**完全退出并重新打开 DSH**（不是新开会话，也不是刷新页面）。
2. **什么都不用点**。启动约 6 秒后插件自动体检并写报告，DSH 日志里会多出一行 `[startup-doctor] 体检完成……`。
3. 想看结果，用 PowerShell 读最近一份报告：

   ```powershell
   $r = Get-Content $env:USERPROFILE\.dsh\startup-doctor\latest.json -Raw | ConvertFrom-Json
   $r | Select-Object generatedAt, hotReload, processToActivateMs, processStartAt, node, cpu, totalMemMB
   ```

   如果 `processToActivateMs` 是一个数字（毫秒），这就是本次真实启动耗时；如果 `hotReload` 为 `true`，说明这次是热重载加载，数字不可用于对比，需要完全退出重启再测。

### 快速确认它真的跑了

```powershell
Get-Content $env:USERPROFILE\.dsh\startup-doctor\latest.json -Raw | ConvertFrom-Json |
  Select-Object generatedAt, hotReload, processToActivateMs
```

能看到 `generatedAt` 是刚才的时间就说明体检完成。

---

## 它测什么：报告字段逐个讲

报告是一个 JSON 对象，字段全部来自 `lib/index.js` 的真实实现：

| 字段 | 类型 | 含义 | 怎么用 |
| --- | --- | --- | --- |
| `generatedAt` | ISO 时间字符串 | 报告生成时刻 | 判断是不是本次启动的报告 |
| `processToActivateMs` | 数字毫秒 / `null` | 进程启动 → 本插件激活的耗时 | **验收主指标**；仅当 `hotReload: false` 且不为 `null` 时代表真实启动耗时 |
| `rawProcessAgeMs` | 数字毫秒 / `null` | 未处理时的原始进程年龄 | 排查用；热重载时会很大（例如几小时的进程年龄） |
| `hotReload` | 布尔 | 是否判定为运行中途的热重载加载 | `rawProcessAgeMs > 20 分钟` 即为 `true`；此时 `processToActivateMs` 置为 `null` |
| `note` | 字符串 | 人话解释本次结果为何有效/无效 | 直接读这句 |
| `processStartAt` | ISO 时间字符串 / `null` | 插件推测的进程启动时刻 | 取不到进程启动时间时为 `null` |
| `startSource` | 字符串 | 启动时刻来源标记 | 有值时为 `process.getCreationTime`；取不到任何来源时为 `unavailable` |
| `node` | 字符串 | 运行 DSH 的 Node 版本（`process.version`） | 环境记录 |
| `platform` | 字符串 | 运行平台（如 `win32`） | 环境记录 |
| `arch` | 字符串 | CPU 架构（如 `x64`） | 环境记录 |
| `cpu` | 字符串 | 第一颗 CPU 的型号（`os.cpus()[0].model`） | 环境记录 |
| `cpuCount` | 数字 | 逻辑 CPU 数 | 环境记录 |
| `totalMemMB` | 数字 | 机器总内存（四舍五入到 MB） | 环境记录 |
| `mcp` | 数组 | 从 `~/.dsh/storages/mcp_connector.json` 扫出的启用中 MCP 连接清单 | 见下表 |
| `fatPluginDirs` | 数组 | 判定为偏大的插件目录清单 | 见下表 |
| `selfActivateMs` | 数字毫秒 / `null` | 从 `apply()` 开始到生成报告时的近似耗时（**包含延迟等待**，不是纯插件自身代码耗时） | 只做参考 |
| `advice` | 字符串数组 | 把可判断的问题翻译成人能执行的建议 | 先看这个 |

### `mcp[]` 每一项

| 字段 | 含义 |
| --- | --- |
| `key` | `mcp_connector.json` 里 `tables.connections` 的键名 |
| `name` | 连接显示名（`name` 字段，缺省用 `key`） |
| `transport` | `transport` 或 `type` 字段，缺省为空串 |
| `command` | 启动命令字符串（**不记录 `args` 参数数组**） |
| `slowStart` | 是否命中慢启动特征：`command` 是 `npx`/`npx.cmd`，或 `args` 含 `-y`，或 `args[0]` 以 `@` 开头 |
| `hint` | 慢启动时为「npx 现场解析，建议指向已缓存入口用 node 直启」，否则为空串 |

> `enabled === false` 的连接会被跳过，不进入 `mcp[]`。

### `fatPluginDirs[]` 每一项

| 字段 | 含义 |
| --- | --- |
| `name` | `~/.dsh/plugins` 下的直接子目录名 |
| `files` | 往下最多 2 层的文件总数 |
| `mb` | 同一范围的总字节数换算成 MB（保留 1 位小数） |

只列出满足以下任一条件的非空目录（文件数阈值最小按 100 计）：`files > fatDirFiles`（默认 3000），或 `mb > 200MB`（体积阈值固定 200MB，不可配）。结果按 `files` 从多到少排序。

### `advice[]` 的生成规则

1. `mcp[]` 中 `slowStart === true` **且 `transport === 'stdio'`** 的连接，生成一条汇总建议（列出名称；文案里的「每条 20~40 秒」是经验值，不是本次实测值）。
2. `fatPluginDirs` 里文件数最多的前 3 个，各生成一条「若含 version/ 或历史归档可移出」的建议。
3. 非热重载且 `processToActivateMs > 120000`（120 秒）时，追加一条「本次启动偏高，对照历史报告看趋势」。

---

## 报告在哪、叫什么、留多少份

```
%USERPROFILE%\.dsh\startup-doctor\
  latest.json                           # 最近一次报告（永远是最新）
  report-2026-12-13T02-11-42.json       # 每次加一次启动一份（时间戳为报告生成时刻）
  report-2026-12-14T08-30-05.json
  ...
```

- 文件内容为 2 空格缩进的 UTF-8 JSON。
- 文件名时间戳取自 `generatedAt`，把 `:` 和 `.` 换成 `-` 后取前 19 个字符（形如 `2026-12-13T02-11-42`）。
- 每次写入 `latest.json` 和一份新的 `report-*.json`。
- 清理只针对 `report-*.json`：按修改时间从新到旧保留最近 `keepReports` 份，其余删除；`keepReports` 实际下限为 **3**（配置成 0/1/2 也只保留 3 份）。`latest.json` 不参与计数与清理。
- 如果启动时报告目录不可写，报告不会生成，但不会影响 DSH 启动（异常被吞掉）。

---

## 配置项

在 DSH 的 profile 配置文件里给本插件的 `config` 覆盖即可（插件自带的 `cordis.patch.yml` 提供了默认值）。四个字段都是 Schemastery 的 `volatile()`，设计意图是改完热生效；但注意 `delayMs` 在 `apply()` 时已用来预定本次定时器，修改后对已挂起的这次检测不生效，下次加载生效。

| 字段 | 类型 | 默认值 | 取值范围 / 实际行为 | 什么时候改 |
| --- | --- | --- | --- | --- |
| `enabled` | 布尔 | `true` | 设为 `false` 时 `apply()` 直接返回，不排定时器、不出报告 | 排障时临时停用 |
| `delayMs` | 数字（毫秒） | `6000` | 被夹紧到 `0 ~ 120000`；非法值按 `0` 处理。等这么久再开始检测，避开启动高峰 | 启动特别慢时可调大（如 15000），想让报告更快出现可调小 |
| `keepReports` | 数字 | `30` | 实际下限 `3`；按文件修改时间保留最近的 N 份 `report-*.json` | 想保留更长的优化历史时调大 |
| `fatDirFiles` | 数字 | `3000` | 实际下限 `100`；文件数超过它算胖目录（体积 > 200MB 也直接算） | 插件多、想更敏感或更宽松时调 |

示例（profile 的 `cordis.patch.yml` 中已有本插件时的覆盖片段，具体合并写法以你所装 DSH 版本的 patch 语法为准）：

```yaml
- id: startup-doctor
  name: '@duma520/dsh-startup-doctor'
  config:
    enabled: true
    delayMs: 8000
    keepReports: 60
    fatDirFiles: 4000
```

> 配置改错会怎样：`enabled` 写成 `false` 只停用体检；数值写成非法值时会回退到默认或下限，不会让 DSH 崩溃。

---

## 三个以上完整使用场景

### 场景 1：测一次真实启动耗时（最简用法）

1. **完全退出 DSH 主进程**（托盘退出/结束进程都行），确认没有残留进程。
2. 重新打开 DSH，等至少 `delayMs + 几秒`（默认约 10 秒足够）。
3. 在 PowerShell 里执行：

   ```powershell
   $r = Get-Content $env:USERPROFILE\.dsh\startup-doctor\latest.json -Raw | ConvertFrom-Json
   $r | Format-List generatedAt, hotReload, processToActivateMs, rawProcessAgeMs, note
   ```

4. 预期结果：`hotReload: False`，`processToActivateMs` 是一个毫秒数（除以 1000 为秒）。如果 `hotReload: True`，说明插件是运行中途加载的，必须完全退出再启动重测。

### 场景 2：优化前后对比

1. 优化前做一次场景 1，记下 `processToActivateMs`。
2. 做一项优化（例如把某个 `npx -y` 的 MCP 改成 node 直启已缓存入口，或把插件目录里的历史 `version/` 归档移走）。
3. **完全退出 DSH 再启动**，再读一次 `latest.json`。
4. 想看全部历史：

   ```powershell
   Get-ChildItem $env:USERPROFILE\.dsh\startup-doctor\report-*.json |
     Sort-Object LastWriteTime |
     ForEach-Object {
       $r = Get-Content $_.FullName -Raw | ConvertFrom-Json
       [pscustomobject]@{
         Time = $r.generatedAt
         Hot = $r.hotReload
         ProcessToActivateMs = $r.processToActivateMs
         Advice = $r.advice.Count
       }
     } | Format-Table -AutoSize
   ```

   注意：热重载报告（`Hot = True`）的 `ProcessToActivateMs` 为空，不参与对比。

### 场景 3：定位 npx 冷启动 MCP

```powershell
$r = Get-Content $env:USERPROFILE\.dsh\startup-doctor\latest.json -Raw | ConvertFrom-Json
$r.mcp | Where-Object { $_.slowStart } |
  Format-Table name, transport, command, hint -AutoSize
$r.advice | Where-Object { $_ -match 'MCP' }
```

若看到 `hint` 是「npx 现场解析，建议指向已缓存入口用 node 直启」，就按提示把该 MCP 的启动命令从 `npx -y …` 改成本地已缓存的 `node <入口文件>`（具体连接配置在 `%USERPROFILE%\.dsh\storages\mcp_connector.json` 对应的连接里改）。改完完全退出 DSH 再启动，对比 `processToActivateMs`。

> 注意：只有 `transport` 为 `stdio` 且 `slowStart` 为真的连接才会进入 `advice` 的 MCP 建议；非 `stdio` 但 `slowStart` 为真的连接仍会出现在 `mcp[]` 里，但不会生成那条建议。

### 场景 4：检查有没有偏大的插件目录

```powershell
$r = Get-Content $env:USERPROFILE\.dsh\startup-doctor\latest.json -Raw | ConvertFrom-Json
$r.fatPluginDirs | Format-Table name, files, mb -AutoSize
$r.advice | Where-Object { $_ -match '个文件' }
```

若某个插件目录文件数特别多、且其中包含历史归档（如 `version/`、旧日志），把归档移出插件目录后重启再测。

### 场景 5：临时停用体检

把 profile 配置里 `enabled` 改成 `false`（或从 `dsh.profile.bundles` 移除 `@duma520/dsh-startup-doctor`），完全退出重启。想重新开启改回 `true` 或恢复 bundles 项。

---

## 工作原理（技术参考）

```
DSH 启动
  └─ 加载插件模块 lib/index.js（导出 name / Config / apply）
       └─ apply(ctx, config)
            ├─ enabled === false ? 直接 return
            ├─ activatedAt = Date.now()
            ├─ delay = clamp(0, 120000, Number(delayMs) || 0)   // 默认 6000
            ├─ setTimeout(runCheck, delay) 并 unref()
            └─ ctx.effect(() => () => clearTimeout(timer))     // 卸载清理
                 └─ 到点后 runCheck(config, activatedAt)（外层 try/catch 全吞）
                      ├─ 取进程启动时刻：process.getCreationTime() → 退化 process.uptime()
                      ├─ rawAge = now - 启动时刻；rawAge > 20 分钟 ⇒ hotReload
                      ├─ scanMcpConnections()  // ~/.dsh/storages/mcp_connector.json
                      ├─ scanPluginDirs()      // ~/.dsh/plugins 直接子目录，深度 2
                      ├─ 生成 advice
                      ├─ 写 report-<时间戳>.json 与 latest.json 到 ~/.dsh/startup-doctor/
                      ├─ pruneReports(keep = max(3, keepReports))
                      └─ ctx.logger('startup-doctor').info(...) 打一行日志
```

关键设计约束（改代码时不要破坏）：

1. **绝不阻塞启动**：`apply()` 只挂定时器就返回，不 `await`；定时器调用 `unref()`，不会拖住进程退出。
2. **只读**：除了往 `~/.dsh/startup-doctor/` 写自己的报告，不修改任何配置或其它插件数据；MCP 配置只读不写。
3. **异常全部吞掉**：体检任何一步出错都不能让 DSH 起不来，宁可不出报告。
4. **深度受限**：`measureDir` 最多向下 3 层，扫描插件目录时实际只到 2 层，避免机械盘上扫成大开销。

日志行格式（`ctx.logger('startup-doctor').info`）：

```
[startup-doctor] 体检完成（启动加载）：进程→插件激活 12.3s
[startup-doctor] 体检完成（热重载加载（不计入启动耗时））：进程→插件激活 不适用
```

有建议时在行尾追加 `，N 条建议见 ~/.dsh/startup-doctor/latest.json`。

为什么必须是插件而不是 skill 或外部脚本：skill 是给模型的指令集，不参与进程启动；外部脚本只能测量自己 spawn 的那次启动，拿不到你实际经历的启动路径。

---

## 排错手册

### 症状：等了很久也没有 `latest.json`

按顺序查：

1. **插件是否加载**：profile `package.json` 的 `dsh.profile.bundles` 是否包含 `@duma520/dsh-startup-doctor`；插件目录是否位于 `%USERPROFILE%\.dsh\plugins\dsh-startup-doctor` 且包含 `package.json` 与 `lib/index.js`。
2. **总开关**：配置里 `enabled` 是否为 `false`。
3. **时间还没到**：`delayMs` 默认 6000ms，最多 120000ms，启动后等够时间。
4. **有没有日志**：在 DSH 日志里搜 `startup-doctor`，应能看到 `[startup-doctor] 体检完成……`。
5. **目录是否可写**：确认 `%USERPROFILE%\.dsh\startup-doctor` 有写入权限（首次会自动创建）。
6. 插件所有异常都被吞掉，所以**不会因为本插件报错而让 DSH 起不来**；没报告通常就是上述之一。

### 症状：`processToActivateMs` 是 `null`

- 看 `note` 与 `hotReload`：`hotReload: true` 表示插件是在 DSH 已运行超过 20 分钟后才加载的（中途启用/热重载），此时该指标故意置 `null`，不能用。**完全退出 DSH 进程再启动**再测。
- 若 `startSource: "unavailable"`，说明连 `process.uptime()` 都取不到启动时刻，`rawProcessAgeMs` 也是 `null`。

### 症状：数字看起来特别大（例如 10000 秒）

那是 `rawProcessAgeMs` 在热重载时的进程年龄，不是启动耗时；此时 `processToActivateMs` 应为 `null`。请确认读的是 `processToActivateMs` 而不是 `rawProcessAgeMs`，并确保是「完全退出再启动」的启动加载。

### 症状：报告里 `mcp` 或 `advice` 里的 MCP 建议缺失

- 读的是 `%USERPROFILE%\.dsh\storages\mcp_connector.json` 的 `tables.connections`；文件不存在、JSON 损坏或没有该表时 `mcp` 为空数组。
- 该连接 `enabled === false` 会被跳过。
- 慢启动判定：`command` 匹配 `^npx(\.cmd)?$`（不区分大小写），或 `args` 包含 `-y`，或 `args[0]` 以 `@` 开头。
- 只有 `transport === 'stdio'` 的慢启动连接才会生成 `advice` 里的那条 MCP 建议（注意代码读的是 `transport` 或回退 `type` 字段）。

### 症状：`fatPluginDirs` 没列出我预期的目录

- 只扫 `%USERPROFILE%\.dsh\plugins` 的**直接子目录**，且只往下数 2 层文件；隐藏层级更深的不计。
- 进入条件：`files > 0` 且（`files > fatDirFiles`（下限 100）或体积 > 200MB）。体积阈值 200MB 写死，不可配置。
- 结果按 `files` 降序。

### 症状：报告保留份数不是配置的数量

- `keepReports` 下限为 3；配置 0/1/2 仍保留 3 份。
- 只清理 `report-*.json`；`latest.json` 不计入、不删除。
- 清理依据是文件**修改时间**不是文件名。

### 症状：改了 `delayMs` 但本次没变

`delayMs` 在 `apply()` 时已用来预定本次定时器；volatile 读取只是取最新配置值，已挂起的定时器不会重排。下次插件加载（重启 DSH）生效。`enabled=false` 同理只影响之后的加载。`keepReports`、`fatDirFiles` 是在检测执行时读取的，改完等下一次检测生效。

### 症状：想手工删除报告

直接删除 `%USERPROFILE%\.dsh\startup-doctor\` 下的 `report-*.json` / `latest.json` 即可，不影响 DSH 运行，只丢失历史对比数据。

---

## FAQ

1. **需要点按钮或运行命令吗？** 不需要。插件加载后自动在延迟时间后体检；你只需要重启 DSH 并读 JSON 报告。
2. **它会让 DSH 启动更慢吗？** 设计上用 `setTimeout` 延后到启动工作基本完成之后，且 `unref()` 不阻止退出；扫描深度受限（插件目录 2 层）。不过它仍会在到点后消耗少量 IO（尤其磁盘上有大目录时）。
3. **会上传数据吗？** 不。代码只读本地文件、只写本地 `~/.dsh/startup-doctor/`，没有任何网络请求。
4. **报告里会有密钥或会话内容吗？** 不会读会话。会记录 MCP 的 `command` 字符串（不含 `args`）、MCP 名称/传输方式、插件目录名、CPU 型号、内存等环境信息；分享报告前仍建议看一眼 `command` 是否包含你不想公开的路径。
5. **为什么必须完全退出 DSH 重启？** 只有启动加载时的 `processToActivateMs` 才是真实启动耗时；热重载时得到的是进程年龄，被判定为 `hotReload: true` 并置空。
6. **热重载判定的 20 分钟阈值合理吗？** 它是经验阈值：超过 20 分钟一律当作运行中途加载。如果真实冷启动也超过 20 分钟，会被误判为热重载——这是已知限制，见下节。
7. **`keepReports` 设为 0 能关闭清理吗？** 不能，下限是 3。
8. **支持 Windows 以外的系统吗？** 代码用 `os.homedir()` + `.dsh` 的跨平台写法，但实测与发布验证在 Windows；macOS/Linux 上路径与 `process.getCreationTime()` 行为未保证一致。
9. **和 `dsh-startup-tuner` 有什么区别？** 本插件只做「测量与体检报告」（只读）；`dsh-startup-tuner` 负责启动加速优化，两者可以同时使用。
10. **advice 里的「每条 20~40 秒」是本次实测吗？** 不是。它是代码里的固定经验文案，依据是实测观察到的 npx MCP 启动开销；本次真实数字看 `processToActivateMs`。
11. **为什么报告里 `selfActivateMs` 很大？** 它等于从 `apply()` 开始到生成报告时的耗时，包含了 `delayMs` 的等待，不是纯插件代码耗时，只作参考。
12. **为什么 `startSource` 总是写 `process.getCreationTime`？** 代码只要取到启动时间就写这个固定字符串（即使实际走了 `process.uptime()` 退化分支也一样）。要看是否不可用只能看是否为 `unavailable`。
13. **卸载会怎样？** 从 `dsh.profile.bundles` 删掉包名或设 `enabled: false` 重启即可；卸载不会删除历史报告，需要的话手动删 `%USERPROFILE%\.dsh\startup-doctor`。
14. **报告只有 JSON，有没有图表？** 没有。本插件只输出 JSON 与一行日志；需要 P50/P95、历史趋势或 Markdown 报告可以用 `dsh-startup-tuner`，或用上面的 PowerShell 片段自己汇总。

---

## 已知限制与安全说明

- **仅测一个口径**：`processToActivateMs` = 进程启动 → 本插件激活；不细分各阶段耗时，也不测「打开窗口可交互」的时间。
- **热重载判定有边界**：`rawProcessAgeMs > 20 分钟` 就判为热重载并置空该指标；真实冷启动超过 20 分钟会被误判。
- **启动时刻来源退化**：优先 `process.getCreationTime()`；取不到才用 `Date.now() - process.uptime()*1000` 反推（精度较差）；`startSource` 字段无法区分是否走了退化。
- **`selfActivateMs` 含延迟**：不是纯插件代码耗时。
- **扫描有限**：只扫 `~/.dsh/plugins` 直接子目录、2 层深、200MB 体积阈值写死；MCP 只读 `~/.dsh/storages/mcp_connector.json` 的 `tables.connections`。
- **慢启动判定是启发式**：命令是 npx 或 args 含 `-y`/`@` 开头即标 `slowStart`；建议文案是经验值。
- **只读安全**：不联网、不改配置、不写其它插件数据；除报告文件外无副作用；体检异常全部吞掉，不影响 DSH 启动。报告文件写入失败时无提示（只能从没有新文件发现）。
- **隐私**：报告包含机器环境信息（CPU、内存、Node 版本）、插件目录名、MCP 命令与名称；不读会话/凭据，但 `command` 可能含本地路径，公开报告前请检查。

---

## 目录结构与开发

```
dsh-startup-doctor/
├── lib/
│   └── index.js              # 全部实现（约 280 行）：Config、apply、runCheck、扫描与清理
├── package.json              # 包元数据与 dsh.bundle 声明
├── cordis.patch.yml          # bundle patch：insert 挂载 startup-doctor，带默认配置
├── README.md                 # 本说明书
├── INSTALL.txt               # 三步安装与快速上手
├── 避坑指南.md               # 排错与限制提炼
├── LICENSE                   # MIT
└── 软件升级迭代记录.md       # 版本与验证记录
```

### 环境与依赖

- 运行在 DSH 进程内，ESM 模块（`"type": "module"`）。
- peerDependencies：`@deepseek-ai/cordis`（`~4.0.5 || ~4.1.0 || ~4.2.0`）、`@deepseek-ai/schemastery`（`~3.18.5 || ~3.19.0`），由 DSH 提供。

### 开发与验证命令

在插件目录执行：

```powershell
node --check lib\index.js
```

仓库不含自动化测试；语法检查必须通过。若在本机已装 DSH 的 profile 里加载成功，则启动后看 `%USERPROFILE%\.dsh\startup-doctor\latest.json` 是否生成即可验证。

### 贡献约定

- 改行为前先读 [工作原理](#工作原理技术参考) 的四条设计约束；任何阻塞启动或写配置的改动都不要合。
- 新增字段同步更新本 README 的字段表。
- 改了版本号同步 `package.json` 并在 `软件升级迭代记录.md` 追加一段。

---

## 版本更新简介

| 版本 | 日期 | 一句话变更 |
| --- | --- | --- |
| v1.0.0 | 2026-12-29 | 首次公开发布：测量启动耗时、扫描 npx 冷启动 MCP 与胖插件目录、输出 JSON 报告与可执行建议。 |

---

## 许可

MIT License，见 [LICENSE](LICENSE)。Copyright (c) 2026 duma520。
