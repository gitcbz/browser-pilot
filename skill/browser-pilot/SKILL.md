---
name: browser-pilot
description: 用 pilot_* 工具在用户已打开的 Chrome/Edge 里操作页面：读 DOM、点按钮、双击、拖动、滑动、填表单、下拉选择、截图；重复步骤可用 pilot_batch 或本机脚本批量跑。需要真机浏览器操作、页面自动化、端到端验证、或用户说「你点一下/帮我填一下/看看这个页面」时使用。
whenToUse: 用户要求在浏览器里点击/输入/滑动/截图/读取网页；需要验证某个网页功能；需要复现用户描述的界面操作；需要批量填写或遍历列表；或 pilot_status 显示已连接需要实际操作时。
---

# 浏览器虚拟鼠标操作

插件 `dsh-browser-pilot` 提供一支**虚拟箭头**：点击、双击、拖动、滑动、输入都在页面里合成，真实鼠标不动。
页面显示彩色流动光晕与「DSH正在操作你的浏览器」胶囊。

## 铁律（违反就会返工）

1. **一次一个动作 + 一次一次确认**：`观察 → 选目标 → 单个动作 → 用 eval 确认状态`。要判断的地方不许合并成 batch。
2. **工具返回 ≠ 成功**。`click at 79,187 -> e2 <button>` 只证明事件发出去了。业务是否生效，只能用 `pilot_eval` 读页面自有状态来证明（`document.title`、输出节点文本、`input.value`、`checked`、`style.left`、`classList`、页面暴露的 `window.__xxx`）。
3. **先 `pilot_status`**。`connected: no` 按下面「冷启动」处理一次；仍不行才让用户手动加载扩展，不要连点十次工具。
4. **坐标是视口 CSS 像素**。来自 `pilot_read` 的 box 或 `getBoundingClientRect()`；`pilot_screenshot` 的尺寸要除以返回的 `devicePixelRatio`（常见 1.25）。
5. **selector 优先，ref 只用于「刚 read 完马上点」**。ref（`e3`）在导航、重渲染、甚至一次 DOM 大改后就失效；长任务里写死稳定 `#id`。

## 冷启动 / 连接修复

`connected: no` 时按顺序做，别猜：

```
1. 桥端口是否在听：Get-NetTCPConnection -LocalPort 39411   → 有 Listen 说明 DSH 这端正常
2. 浏览器是否活着：Get-Process msedge,chrome               → 没有就自己起（见下）
3. 起了但没连：扩展没装进那个 profile → 用 --load-extension 起临时 profile
```

**自起浏览器（已验证可用，Edge 优先）**

最省事是直接跑脚本（已带寻址、临时 profile、等待与端口自检）：

```powershell
pwsh -NoProfile -File D:\Codes\dsh-workspace\browser-pilot\scripts\load-test-browser.ps1 `
     -Url http://TARGET/ -WaitSeconds 8
```

要手写则按下面这段：

```powershell
$browser = @('C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
             'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
             'C:\Program Files\Google\Chrome\Application\chrome.exe') |
           Where-Object { Test-Path $_ } | Select-Object -First 1
$ext  = 'D:\Codes\dsh-workspace\browser-pilot\extension'
$prof = Join-Path $env:TEMP ("pilot-profile-" + [guid]::NewGuid().ToString('N').Substring(0,8))
Start-Process $browser -ArgumentList @(
  "--user-data-dir=$prof", '--no-first-run', '--no-default-browser-check',
  '--disable-features=DisableLoadExtensionCommandLineSwitch',
  "--disable-extensions-except=$ext", "--load-extension=$ext",
  '--window-size=1280,900', 'http://TARGET/'
)
```

- 起完 **sleep 6–8 秒**再 `pilot_status`（service worker 注册 + 重连要时间）。
- `--window-size` 别省：没有真实窗口尺寸时截图会 readback 失败。
- `--remote-debugging-port` 与本插件无关，不用加。
- 用户自己的日常浏览器不要动；验证类任务一律用临时 profile，跑完可留着方便复测。

## 五步循环（单步版）

```
pilot_status                                   → connected / tabId
pilot_read { mode: "outline" }                 → e1..eN + box + 当前值
pilot_pointer { action:"click", ref:"e2" }     → 动作
pilot_eval { expression: "({...})" }           → 读页面自有状态，判对错
pilot_screenshot { keepOverlay:true } → read_image   （需要给人看时）
```

## 选哪个工具

| 目的 | 工具 |
| --- | --- |
| 连接、标签页 | `pilot_status` |
| 找元素、拿 ref、看结构/当前值 | `pilot_read` mode=`outline` |
| 页面文案 | `pilot_read` mode=`text` |
| 表单字段与值 | `pilot_read` mode=`forms` |
| 单元素属性/样式/box | `pilot_read` mode=`element` |
| 点击/双击/右键/拖动/悬停 | `pilot_pointer` |
| 输入（清空、回车提交） | `pilot_type` |
| Tab / Esc / 方向键 / 组合键 | `pilot_key` |
| 原生 `<select>` | `pilot_select`（先确认不是自定义下拉） |
| 滚动/滑动 | `pilot_scroll`（`gesture:"swipe"` 才有手势动画） |
| 等异步渲染 | `pilot_wait` |
| 换页/新标签 | `pilot_navigate` / `pilot_tabs` |
| 读状态、算尺寸、点不透的元素 | `pilot_eval` |
| 重复多行 | `pilot_batch` / `D:\Codes\dsh-workspace\browser-pilot\scripts\repeat-template.mjs` |
| 多点拖动 / 连点 N 次 / 逐字含控制键 / 多 agent 箭头 | `pilot_fine` |
| 截图 | `pilot_screenshot` → `read_image` |
| 演示常驻光晕 | `pilot_overlay { mode:"on" }` |

## 常用配方（都按「动作 + 证据」给）

**点按钮**
```
pilot_pointer { action:"click", selector:"#start" }
pilot_eval    { expression:"({txt: document.querySelector('#log').textContent})" }
```

**输入 / 按键**
```
pilot_type { selector:"#name", text:"张三", clear:true }
pilot_eval { expression:"({v: document.querySelector('#name').value, active: document.activeElement.id})" }
pilot_key  { key:"Tab" }
```
`clear:true` 一定要带，否则是追加。`pilot_key` 全局发键，页面 `document` 上监听 keydown 也能命中。

**原生下拉**：`pilot_select { selector:"#city", label:"上海" }`，`label`/`value`/`index` 三选一；
选完读页面回显节点，别读 `<select>` 本身（页面常常是 `change` 里另写一个输出节点）。

**拖动（三段式，别凭感觉给坐标）**
```
1) pilot_eval: 取源元素 center + 容器 rect
   {k:r=#knob, t=#track} → toX = t.x + t.w*0.8, toY = t.y + t.h/2
2) pilot_pointer { action:"drag", selector:"#knob", toX, toY }
3) pilot_eval: ({left: el.style.left, hint: document.querySelector('#knob-pos').textContent})
```
页面若在 `pointerup` 用「left/span 比例」判阈值，落点给到 **>70%** 位置，别贴右边界——贴边会被 clamp，算出来的比例反而过不了阈值。

**精细化操作 `pilot_fine`（要手感时才用）**

```
# 多点拖动：按下 → 途经点 → 松开；每段可单独时长/停顿/抖动
pilot_fine { action:"path",
  points:[{x:87,y:605},{x:220,y:596,durationMs:260},{x:380,y:618,jitter:7},{x:690,y:606,pauseMs:120}],
  jitter:4, stepMs:10, durationMs:200, pauseMs:60 }

# 连点 N 次（速度 + 瞄点抖动）
pilot_fine { action:"clicks", selector:"#add", count:6, intervalMs:80, jitter:3 }

# 逐字输入：\b 真的删字符、\t 真的切焦点、\n 提交/换行
pilot_fine { action:"text", selector:"#name", text:"错误\\b\\b正确", charDelayMs:60 }

# 多 agent：编号自动跟着调用方走，不用手工建箭头
#   主 agent = #1，第一个 subagent = #2 …… 各自一支箭头、各自一种颜色
pilot_pointer { action:"click", selector:"#submit" }              // 用自己那支
pilot_pointer { action:"click", agent:"beta", selector:"#ok" }    // 需要时才显式指定
pilot_fine { action:"cursor", mode:"list" }                       // 查当前所有编号/坐标
```
- `path` 第一个点按下、最后一个点松开；`jitter` 是按段摆动，越大越像手抖。
- `text` 里的控制键由脚本真正执行（合成 keydown 不会触发浏览器默认行为）。
- 单次点击/一次输入不要用 `pilot_fine`，`pilot_pointer` / `pilot_type` 更直接。
- 派 subagent 做浏览器动作时，**不用告诉它编号**：它自己调用就是下一个编号，箭头颜色自动区分。

**滚动**
```
pilot_scroll { dy: 400, gesture:"swipe" }
pilot_eval   { expression:"({y: Math.round(scrollY), max: document.documentElement.scrollHeight - innerHeight})" }
```
看返回的增量与 `scrollY/max` 一起判断是否到边界；**到边界后同方向再滚只会返回几像素且不再产生新的 scroll 事件**，需要再触发一次滚动逻辑时，先反向滚一点再滚回来。

**自定义下拉**：点开 → `pilot_read outline` 读新出现的选项 → 点选项 → eval 验回显。

**批量扫一排（重复步骤）**
```
pilot_batch {
  intervalMs: 150,
  steps: [
    { tool:"pilot_type",   args:{ selector:"#name", text:"第 1 行", clear:true } },
    { tool:"pilot_pointer",args:{ action:"click", selector:"#add" } }
  ]
}
```
- 批量前**先手工跑通一条**并确认 selector；batch 里只放不需要判断的动作。
- `intervalMs` 用 120–150：默认 60 在 `scroll`/`drag` 之后紧接 `dblclick`、`click` 这类组合里容易抢跑。
- 批完**一次 eval 汇总**（不要逐步 read）：拿到 `count / done[] / title` 之类终态，和 batch 的逐条 `ok` 行对齐才算过。

**看效果**
```
pilot_screenshot { keepOverlay:true, name:"step-02" }  →  read_image <返回的 path>
```
截图前窗口必须可见（见「报错」表的 readback 行）；要等动画落定就加 `settle_ms`。

## 报错怎么处理

| 现象 | 真正原因 | 处理 |
| --- | --- | --- |
| `NOT_CONNECTED` | 扩展没连上 / 端口不一致 | 走「冷启动」自查一遍；仍不行再让用户加载扩展，别重试十次 |
| `NOT_FOUND`（含 `no element matches e1`） | ref 已过期（导航/重渲染） | 重新 `pilot_read`；长任务改 selector |
| `pilot_pointer` 回显 `at x,y -> ?` | ref 已丢，退化成坐标点击 | 能生效但不稳；换 selector 重做一次 |
| `Failed to capture tab: image readback failed` | 窗口失焦/最小化 | `ShowWindow($h,9)` + `SetForegroundWindow($h)` 拉前台，再截图 |
| `PAGE_ERROR` + `cannot be automated` | `chrome://`、`edge://`、扩展商店、PDF 查看器禁止注入 | 换普通 http(s)/file 页面 |
| `PAGE_ERROR` 但页面看着正常 | 目标在 iframe 内 | 本插件只注入顶层文档；换独立页面或让页面自己的 API 出手 |
| `TIMEOUT` | 窗口最小化 / 页面卡死 | 恢复窗口；或改用 `pilot_eval` 直接调页面方法 |
| `pilot_eval` 报 DevTools 占用 | 该标签开着 DevTools | 关掉 DevTools |
| `pilot_navigate back` 后 title 还是旧页 | 同类导航的同步滞后 | 用 `goto` + `waitMs` 显式导航，导航后必须重新 read |

**`pilot_eval` 的坑**：结果是 JSON 化的 `{type, value}`，`Set` / `Map` / DOM 节点 / `undefined` 会变 `{}` 或消失。
表达式里就地转成基本值：`{n: s.size, list: [...s], v: el.value, ok: !!el}`。报 `x is not iterable` 基本就是这类类型错位。

## 一次任务的验收清单（Definition of Done）

- [ ] 每一步动作都有**页面自有状态**作证据（不是工具返回的 "focus: ..."）
- [ ] 交互类任务覆盖：click / type / key / select / dblclick / drag / scroll（页面有就都走到）
- [ ] 至少 1 张截图（完成态），需要给人看时 `keepOverlay:true`
- [ ] 交付时给「步骤 → 工具 → 动作 → 证据」四列表，证据写 eval 读到的真实值
- [ ] 失败/超时的尝试写清原因，不要静默重试后只报成功

## 边界

- 合成事件 `isTrusted=false`，个别做可信度校验的站点会忽略点击；这类站点用 `pilot_eval` 调页面自己的方法。
- 只注入顶层文档，不进 iframe。
- 一次只服务一个浏览器连接，后连上的替换先连上的。
- 截图只截视口，不拼整页。
- 脚本只用于重复步骤，放工作区、跑完留日志、不写账号密码；遇到需要用户本人确认的动作（登录、支付、权限），停下来问用户。
