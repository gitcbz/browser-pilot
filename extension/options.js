const $ = (id) => document.getElementById(id)

function setStatus(text, tone) {
  const el = $('status')
  el.textContent = text
  el.dataset.tone = tone || ''
}

async function load() {
  const response = await chrome.runtime.sendMessage({ type: 'pilot:ui', action: 'status' })
  if (!response?.ok) {
    setStatus(response?.error || '无法读取设置', 'bad')
    return
  }
  const { config, client } = response
  $('serverUrl').value = config.serverUrl
  $('token').value = config.token || ''
  $('autoConnect').checked = Boolean(config.autoConnect)
  $('overlayMode').value = config.overlayMode
  $('banner').value = config.banner
  setStatus(client.state === 'connected' ? '当前已连接' : `当前未连接（${client.lastError || '等待 DSH'}）`, client.state === 'connected' ? 'ok' : 'bad')
}

$('save').addEventListener('click', async () => {
  const patch = {
    serverUrl: $('serverUrl').value.trim() || 'ws://127.0.0.1:39411/pilot',
    token: $('token').value.trim(),
    autoConnect: $('autoConnect').checked,
    overlayMode: $('overlayMode').value,
    banner: $('banner').value.trim()
  }
  setStatus('保存中…')
  const response = await chrome.runtime.sendMessage({ type: 'pilot:ui', action: 'save', patch })
  if (!response?.ok) {
    setStatus(response?.error || '保存失败', 'bad')
    return
  }
  setStatus('已保存，正在重连…')
  setTimeout(async () => {
    const status = await chrome.runtime.sendMessage({ type: 'pilot:ui', action: 'status' })
    setStatus(status?.client?.state === 'connected' ? '已保存并连接成功' : '已保存；DSH 未运行时会自动重试', status?.client?.state === 'connected' ? 'ok' : '')
  }, 700)
})

$('reset').addEventListener('click', async () => {
  const response = await chrome.runtime.sendMessage({
    type: 'pilot:ui',
    action: 'save',
    patch: {
      serverUrl: 'ws://127.0.0.1:39411/pilot',
      token: '',
      autoConnect: true,
      overlayMode: 'auto',
      banner: 'DSH正在操作你的浏览器'
    }
  })
  if (response?.ok) {
    setStatus('已恢复默认', 'ok')
    load()
  } else {
    setStatus(response?.error || '恢复失败', 'bad')
  }
})

load()
