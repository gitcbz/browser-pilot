# DSH Browser Pilot — 虚拟鼠标浏览器插件

让模型在**你自己已经打开的 Chrome / Edge** 里操作页面：一支独立的虚拟箭头会移动、点击、双击、拖动、滑动、输入文字，
屏幕四周亮起彩色流动光晕，顶部显示「**DSH正在操作你的浏览器**」。系统的真实鼠标完全不动，你仍可以同时用鼠标做别的事。

两半组成：

| 半边 | 位置 | 作用 |
| --- | --- | --- |
| DSH 端 | `dsh-plugin/` | 在 `127.0.0.1:39411` 起一个回环 WebSocket 服务，注册 15 个 `pilot_*` 工具 |
| 浏览器端 | `extension/` | MV3 扩展，连上 DSH，执行页面动作并绘制虚拟鼠标 / 流动光晕 / 横幅 |

```
DSH 模型
  │  pilot_* 工具
  ▼
dsh-plugin (Host)  ←── ws://127.0.0.1:39411/pilot ──→  extension service worker
                                                              │ chrome.tabs.sendMessage
                                                              ▼
                                                    content/pilot.js
                                                    虚拟箭头 · 流动光晕 · 横幅 · DOM 手势
```

## 现在就能用

DSH 端已经装好并处于活动状态（`pilot_*` 工具已经出现在会话里）。模型运行时应当**逐步调用这些 `pilot_*` 工具**完成浏览器操作；`mjs` 文件只用于开发者回归测试，不参与模型运行。只差浏览器端：

1. 打开 <chrome://extensions>（Edge 用 `edge://extensions`），右上角开启**开发者模式**；
2. 点「**加载已解压的扩展程序**」，选择本目录下的 `extension` 文件夹；
3. 扩展会自动连 `ws://127.0.0.1:39411/pilot`，图标出现绿色 `ON` 角标即成功；
4. 回到 DSH，调用一次 `pilot_status`，看到 `connected: yes` 就可以开始了。

> 想用独立配置试玩而不动主浏览器配置文件：`powershell -File scripts/load-test-browser.ps1`（会新开一个临时 Profile 并预加载扩展）。

## 常驻操作提示

调用 `start_pilot` 后，目标标签页顶部持续显示「DSH正在操作…」，空闲、刷新或跳转到普通网页都不会关闭提示。调用 `end_pilot` 解除常驻并恢复该标签页原先的光晕设置；它不会取消已经开始的动作。两者都支持 `tabId`，默认使用当前活动标签页。常驻期间截图保留提示；关闭标签页会清理状态。

## 工具一览

| 工具 | 作用 |
| --- | --- |
| `pilot_status` | 连接状态、浏览器版本、标签页、桥地址；出错时先看它 |
| `pilot_tabs` | 列出 / 新开 / 切换 / 关闭标签页 |
| `pilot_navigate` | 当前标签页 goto / back / forward / reload |
| `pilot_read` | `outline`（带 `e12` 引用的可交互元素）、`text`、`forms`、`element`、`html` |
| `pilot_screenshot` | 截视口存 PNG，返回绝对路径（交给 `read_image` 看），并给出 `devicePixelRatio` 换算 |
| `pilot_pointer` | 虚拟鼠标 move / click / dblclick / rightclick / drag；坐标可用 `selector` 或 `ref` |
| `pilot_type` | 往目标输入框（或当前焦点）打字，支持 `clear` / `submit` / 逐字延迟 |
| `pilot_key` | 单键 + 修饰键（Enter、Tab、Escape、方向键、组合键） |
| `pilot_select` | 原生 `<select>` 按 value / label / index 选择 |
| `pilot_scroll` | 滚轮或**滑动手势**（虚拟鼠标同步拖动），可先滚动元素进视野 |
| `pilot_wait` | 等 CSS 选择器出现，或纯粹等一段时间 |
| `pilot_overlay` | 流动光晕：`auto`（操作时显示）/`on`/`off`，可改横幅文字，`scope=all` 应用到所有标签页 |
| `pilot_eval` | 在页面主世界执行 JS（走 DevTools 协议，严格 CSP 页面也能跑），读取框架状态等 |
| `pilot_batch` | 顺序跑多步 `pilot_*`，返回每步结果；只用于重复步骤 |
| `pilot_fine` | **精细化操作**：`path` 多点拖动（随机抖动 + 每段延迟）、`clicks` 连续点击（次数 / 间隔 / 瞄点偏移）、`text` 逐字输入（含控制字符）、`cursor` 多 agent 光标 |

典型用法：

```
pilot_read { mode: "outline" }                     → 拿到 e1..eN 与坐标
pilot_pointer { action: "click", ref: "e3" }        → 箭头飞过去点它
pilot_type { selector: "#name", text: "张三", clear: true }
pilot_screenshot { keepOverlay: true }              → 顺便看一眼光晕长什么样
```

## 精细化操作 `pilot_fine`

一次调用完成需要"手感"的动作，避免模型拼十条命令：

```jsonc
// 1) 多点拖动：按下 → 依次滑过每个坐标 → 松开；每段可单独设时长/停顿/抖动
pilot_fine {
  action: "path",
  points: [
    { x: 87,  y: 605 },
    { x: 220, y: 596, durationMs: 260 },
    { x: 380, y: 618, jitter: 7 },
    { x: 690, y: 606, pauseMs: 120 }
  ],
  jitter: 4,            // 全局随机抖动 px，模拟手抖；0 = 直线
  stepMs: 10,           // 移动事件采样间隔
  durationMs: 200,      // 每段默认时长
  pauseMs: 60,          // 每段之后默认停顿
  holdBeforeMs: 80,     // 按下后按住多久再动
  holdAfterMs: 60,      // 松开前在终点按住多久
  clickOnRelease: true
}

// 2) 连续点击：次数 + 速度 + 瞄点抖动
pilot_fine { action: "clicks", selector: "#add", count: 6, intervalMs: 80, jitter: 3 }

// 3) 逐字输入：转义字符变成真正的控制键
pilot_fine { action: "text", selector: "#name", text: "错误\\b\\b正确\\t", charDelayMs: 60 }
//   \\n Enter · \\t Tab（真的切焦点）· \\b Backspace（真的删字）· \\u007f Delete · \\u001b Escape

// 4) 多 agent：每个 agent 一支自己的箭头
pilot_fine { action: "cursor", agent: "alpha", color: "#ec4899", label: "A" }
pilot_fine { action: "cursor", agent: "beta",  color: "#10b981", label: "B", x: 300, y: 620 }
pilot_fine { action: "cursor", mode: "list" }
pilot_fine { action: "cursor", agent: "beta", mode: "close" }
```

`pilot_pointer` / `pilot_type` 也接受 `agent`，所以两个 agent 可以各用各的箭头同时工作：
箭头按 id 分开存储位置与颜色，互不覆盖，`pilot_fine { action:"cursor", mode:"list" }` 随时读回全部坐标。

**多 agent 与 DSH subagent 绑定**：不需要手动 `cursor` 建箭头也能并行。插件按调用方 agent 的 session id 自动编号——
主 agent 是 `#1`，第一个 subagent 是 `#2`，依次递增；编号、颜色、标签作为 `color`/`label` 参数随每次调用下发，
页面按 id 各自渲染一支箭头。实测：主 agent 点击落在 `#1`（`#6366f1`），subagent 的一步 `pilot_pointer` 落在 `#2`（`#ec4899`），
两次调用互不干扰；`pilot_status` 里的 `agent pointers:` 行列出当前所有编号与 session 尾巴。

细节：

- 拖动按 `easeInOut` 插值 + 正弦横向摆动（越接近终点摆幅越小），每个采样点都派发 `pointermove`/`mousemove`，
  所以依赖移动轨迹的组件（滑块、画布、拖拽排序）能正常响应。
- `path` 的按下点在第一个坐标，松开点在最后一个坐标；`holdBeforeMs` / `holdAfterMs` 用来模拟"按住想一下"。
- 逐字输入的 `Backspace`/`Delete` 由脚本真正删字符（合成 keydown 不会触发浏览器默认行为），`Tab` 会移到下一个可聚焦元素，
  `Enter` 在文本框里换行、在其他输入框里提交表单。
- 光标颜色默认按创建顺序取调色板，`color` 可覆盖；`label` 显示在箭头旁。


## 交互细节

- **虚拟鼠标**：照参考图轮廓描出的箭头（宽刃短尾，指尖在左上）。轮廓由 `scripts/trace-cursor.mjs` 从参考位图逐行提取左右边界、
  Douglas-Peucker 简化成 18 点多边形，`scripts/compare-cursor.mjs` 再把渲染结果与参考逐行比对（当前平均偏差 1.6%、最大 5% 的包围盒尺寸）。
  填充是 `radialGradient`：中心提亮到白、中段是本 agent 的彩色、边缘压暗，底下再叠一层同形状 `blur(1.6px)` 的彩色内发光，
  所以箭头内部有彩色光晕，外轮廓仍是清晰的白色描边。位置用 `transform` 补间（`easeInOut`），按下有压缩动画和涟漪。
  动作本身通过 `PointerEvent` / `MouseEvent` 合成序列送达真实元素（`pointerover → pointerdown → mousedown → focus → pointerup → mouseup → click`），
  双击再补 `dblclick`，拖动是 `pointerdown + 多段 pointermove + pointerup`。
- **流动光晕**：四条边各铺一层横向 / 纵向流动的彩色渐变带（青 → 靛 → 紫 → 粉 → 琥珀 → 翠，`background-size: 260%` 循环平移），
  每条再用 `mask: linear-gradient(…)` 从边缘到页面内部渐隐到全透明——光是"从边框往里面越来越透明"的，不会糊住内容；
  额外一条 1.4px 的 `conic-gradient` 细描边保持边框在花哨页面上依然可辨。顶部横幅是渐变胶囊 + 呼吸圆点 + 右上角 LIVE。
  顶部横幅是渐变胶囊 + 呼吸圆点。
- **自动隐藏**：默认 `auto` 模式在最后一次动作后 3.5s 淡出；`on` 常驻；`off` 完全关闭（动作照常）。
- **截图不挡内容**：`pilot_screenshot` 会先让页面挂起 overlay（120ms）再截，截完恢复。
- **后台标签页 / 最小化窗口**：`requestAnimationFrame` 在隐藏标签页会冻结，所以动画改用定时器，并在
  `visibilityState=hidden` 时直接跳到终点、缩减拖动/滚动步数——动作不会因为窗口最小化而卡死。
- **焦点安全**：`pilot_type` 先点击再输入；`pilot_key` 派发到当前 `activeElement`；不会抢系统焦点。

## 配置

DSH 端的配置在 `~/.dsh/profiles/desktop/cordis.patch.yml` 的这一行（改完重启 DSH 生效）：

```yaml
- insert:
    - id: dsh-browser-pilot
      name: '@local/dsh-browser-pilot'
      config:
        host: 127.0.0.1
        port: 39411            # 和扩展里的 Bridge 地址保持一致
        token: ''              # 非空时扩展必须填同样的 token
        requestTimeoutMs: 20000
        idleHideMs: 3500       # 动作结束后多久淡出边框
        banner: DSH正在操作你的浏览器
        outputDir: ''          # 截图目录，空 = %TEMP%\dsh-browser-pilot
        maxOutlineElements: 300
```

扩展端设置页（工具栏图标 → 设置）可改 Bridge 地址、token、是否自动连接、边框显示时机和横幅文字；默认值已经对好，通常不用动。

## 安全边界

- 服务只监听 `127.0.0.1`，并校验 `Origin` 必须是 `chrome-extension://` / `edge-extension://` 等扩展来源；普通网页无法连入。
- `token` 可选，写进扩展设置即可形成第二道门。
- `pilot_eval` 需要 `debugger` 权限：只在这一次调用内 attach，取完值立即 detach；该标签页开着 DevTools 时会明确报错而不是悄悄失败。
- 扩展权限只有 `tabs / scripting / storage / alarms / debugger` 与 `<all_urls>`，没有后台联网行为。

## 测试

```bash
node --test test/server.test.mjs   # 协议层：握手、请求/应答、超时、Origin 拒绝、工具面
node test/e2e.mjs                  # 开发者回归测试：Edge + 扩展 + 插件，37 项断言；模型运行不走 mjs
node test/serve.mjs 39700          # 手动玩：测试页 http://127.0.0.1:39700/
```

测试页 `test/fixture/index.html` 自带任务面板：右侧显示计时器（页面加载即开始，全部完成时停在完成用时）、
目标说明、进度条与 10 项任务清单（点击 / 输入 / Tab 键 / 打招呼 / 勾选 / 下拉 / 双击 / 拖动 / 滚动 300px / 滚到页脚），
每完成一项清单打勾、进度条与 `N / 10` 同步增长，页面标题也变成 `N/10 · Pilot 测试页`；
全部完成后显示用时，`重新开始` 会清空进度并重设计时。这些状态可以通过 `pilot_eval` 读 `window.__demo` 直接核对。

`test/e2e.mjs` 会复制一份扩展、把默认端口改成随机空闲端口、用临时 Profile 启动 Edge/Chrome，
然后只用 `pilot_*` 工具完成：读页面 → 点击 → 输入 → 勾选 → 下拉 → 双击 → 拖动 → 滚动/滑动 → 等待 → eval →
带边框截图 → 跳转与后退 → 错误路径 → 标签页开关。截图落在 `test/artifacts/`。

## 重复步骤：脚本与批量

单个动作（点一下、填一个框）直接用 `pilot_*` 工具，每步都能看到结果。**只有同一串步骤需要重复很多次**时才换别的路径：

| 场景 | 用法 |
| --- | --- |
| 循环 3–20 次、需要看每步结果 | `pilot_batch { steps: [{ tool: "pilot_type", args: {…} }, …], intervalMs: 60 }` |
| 几十上百行、要读 CSV/JSON 生成步骤 | 写脚本调用本机 HTTP 接口（见下），或复制 `scripts/repeat-template.mjs` 改 `plan.json` |
| 页面内纯数据循环（取值、点列表项） | `pilot_eval` 在页面里一次跑完，不用来回通信 |

本机接口（只在 127.0.0.1，随插件一起起）：

```bash
# 单次调用
curl -s -X POST http://127.0.0.1:39411/call \
  -H 'content-type: application/json' \
  -d '{"method":"input.pointer","params":{"action":"click","selector":"#next"}}'

# 顺序批量，返回每步结果
curl -s -X POST http://127.0.0.1:39411/batch \
  -H 'content-type: application/json' \
  -d '{"steps":[{"method":"input.type","params":{"selector":"#q","text":"键盘"}},{"method":"input.key","params":{"key":"Enter"}}],"intervalMs":80}'
```

配置了 `token` 时加请求头 `x-pilot-token`。脚本约束：放在工作区、只做重复步骤、先手工跑通一步再批量、不写入账号密码、
跑完保留输出日志；不要用脚本代替需要逐步判断的交互。

## 模型调用约束

模型侧只使用已注册的 `pilot_*` 工具，并按「读取 → 选择目标 → 单步动作 → 再读取确认」循环执行。
重复步骤可以走 `pilot_batch` 或本机 HTTP 接口（见上一节），但单步交互仍应一次一个工具调用。
配套 skill `browser-pilot` 把这些约束写成可发现的指令（工具选择表、五步循环、常用配方、错误处置）：

- 仓库源文件：`skill/browser-pilot/SKILL.md`
- 部署位置：`%USERPROFILE%\.dsh\skills\browser-pilot\SKILL.md`
- 重新部署：`powershell -File scripts/install-skill.ps1`

## 已知限制

- 合成事件是 `isTrusted=false`，极少数做了事件可信度校验的站点会忽略它们；这类页面请用 `pilot_eval` 直接调页面 API。
- 只在顶层文档工作（不注入 iframe）；`chrome://`、`edge://`、扩展商店、PDF 阅读器无法被扩展操作。
- 截图只截当前视口（不拼接整页），窗口被最小化时浏览器会拒绝 `captureVisibleTab`。
- 一次只服务一个扩展连接；后连上的会替换先连上的。
- 目标站点若自己监听 `pointermove` 做了防自动化，可能识别出坐标是合成事件——这属于站点侧策略，不做绕过。

## 文件

| 文件 | 说明 |
| --- | --- |
| `dsh-plugin/index.js` | Host 入口：启动桥、注册工具、接收事件 |
| `dsh-plugin/src/server.js` | 回环 HTTP + WebSocket 服务、请求路由、状态 |
| `dsh-plugin/src/wss.js` | 零依赖的 RFC6455 服务端实现 |
| `dsh-plugin/src/tools/` | `meta`（状态/标签页/导航/光晕/等待/批量）、`read`（读页/截图/eval）、`act`（指针/输入/按键/下拉/滚动）、`fine`（多点拖动/连点/逐字输入/多 agent 光标） |
| `extension/background.js` | service worker：连接、路由、截图、CDP eval、标签页事件 |
| `extension/content/pilot.js` | 页面代理：虚拟鼠标、流动光晕、DOM 手势、快照 |
| `extension/lib/` | `wire`（WS 客户端）、`protocol`、`tabs`、`config`、`cdp` |
| `extension/options.*`、`popup.*` | 设置页与工具栏弹窗 |
| `extension/scripts/gen-icons.mjs` | 纯 Node 生成 4 个尺寸的 PNG 图标 |
| `test/` | 协议单测、真机 E2E、测试页、静态服务 |
| `PROTOCOL.md` | 桥协议与页面方法契约 |

## 卸载

删掉 `~/.dsh/profiles/desktop/cordis.patch.yml` 里那段 `dsh-browser-pilot` 的 insert 行，
再删 `~/.dsh/profiles/desktop/node_modules/@local/dsh-browser-pilot` 这个 junction，
重启 DSH；浏览器里到扩展页移除扩展即可。
