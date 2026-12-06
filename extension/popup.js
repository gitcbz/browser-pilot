const $ = (id) => document.getElementById(id)

const STATE_TEXT = {
  connected: '已连接',
  connecting: '连接中',
  handshaking: '握手中',
  disconnected: '未连接'
}

async function refresh() {
  const response = await chrome.runtime.sendMessage({ type: 'pilot:ui', action: 'status' })
  if (!response?.ok) {
    $('error').textContent = response?.error || '无法读取状态'
    return
  }
  const client = response.client
  const state = client.state
  $('state').dataset.state = state
  $('state-text').textContent = STATE_TEXT[state] || state
  $('server').textContent = client.serverUrl
  $('overlay').value = client.overlayMode || 'auto'
  $('error').textContent = client.lastError || ''
  if (state !== 'connected') {
    $('hint').textContent = 'DSH 插件未启动或端口不一致：先确认 DSH 里安装了 dsh-browser-pilot，再点「重新连接」。'
  } else {
    $('hint').textContent = '在 DSH 里调用 pilot_status / pilot_read 开始操作这个浏览器。'
  }

  const tabsResponse = await chrome.runtime.sendMessage({ type: 'pilot:ui', action: 'tabs' })
  const tabs = tabsResponse?.tabs || []
  const box = $('tabs')
  box.innerHTML = ''
  if (!tabs.length) {
    const empty = document.createElement('div')
    empty.className = 'tab'
    empty.textContent = '没有可用的标签页'
    box.appendChild(empty)
    return
  }
  for (const tab of tabs.slice(0, 8)) {
    const row = document.createElement('div')
    row.className = 'tab'
    row.dataset.active = String(tab.active)
    const title = document.createElement('b')
    title.textContent = tab.title || '(无标题)'
    const url = document.createElement('span')
    url.textContent = tab.url || ''
    row.append(title, url)
    box.appendChild(row)
  }
}

$('reconnect').addEventListener('click', async () => {
  $('state-text').textContent = '连接中'
  $('state').dataset.state = 'connecting'
  await chrome.runtime.sendMessage({ type: 'pilot:ui', action: 'connect' })
  setTimeout(refresh, 400)
})

$('options').addEventListener('click', () => chrome.runtime.openOptionsPage())

$('overlay').addEventListener('change', async (event) => {
  const mode = event.target.value
  await chrome.runtime.sendMessage({ type: 'pilot:ui', action: 'overlay', mode })
  refresh()
})

refresh()
setInterval(refresh, 1500)
