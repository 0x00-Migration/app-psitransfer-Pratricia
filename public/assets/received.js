/* Dopame in-app entry points: received list and link opener.
 * The upload/download pages themselves are the original Vue 2 apps. */
(function () {
  'use strict'

  var form = document.getElementById('acdeOpenForm')
  var input = document.getElementById('acdeOpenInput')
  var rows = document.getElementById('acdeRows')
  var table = document.getElementById('acdeTable')
  var empty = document.getElementById('acdeEmpty')
  var count = document.getElementById('acdeCount')

  function parseSid(value) {
    value = String(value || '').trim()
    if (!value) return null
    value = value.replace(/^psitransfer:\/\//i, '')
    try {
      if (/^https?:\/\//i.test(value)) {
        var parsed = new URL(value)
        value = parsed.pathname + parsed.search + parsed.hash
      }
    } catch (e) {}
    var match = value.match(/([a-z0-9]{6,32})/)
    return match ? match[1] : null
  }

  function openSid(sid) {
    if (!sid) return
    window.location.href = '/' + sid
  }

  if (form) {
    form.addEventListener('submit', function (event) {
      event.preventDefault()
      var sid = parseSid(input && input.value)
      if (sid) openSid(sid)
    })
  }

  function formatSize(bytes) {
    var units = ['B', 'KB', 'MB', 'GB']
    var value = Number(bytes) || 0
    var i = 0
    while (value >= 1024 && i < units.length - 1) {
      value = value / 1024
      i++
    }
    return (i === 0 ? value : value.toFixed(1)) + ' ' + units[i]
  }

  function formatDate(ms) {
    try {
      return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms))
    } catch (e) {
      return new Date(ms).toLocaleString()
    }
  }

  function badge(text, kind) {
    var span = document.createElement('span')
    span.className = 'label label-' + kind
    span.textContent = text
    span.style.marginRight = '4px'
    return span
  }

  function render(buckets) {
    if (!rows) return
    rows.textContent = ''
    count.textContent = String(buckets.length)
    if (!buckets.length) {
      empty.style.display = ''
      table.style.display = 'none'
      return
    }
    empty.style.display = 'none'
    table.style.display = ''
    buckets.forEach(function (bucket) {
      var tr = document.createElement('tr')

      var linkTd = document.createElement('td')
      var link = document.createElement('a')
      link.href = '/' + bucket.sid
      link.textContent = 'psitransfer://' + bucket.sid
      linkTd.appendChild(link)
      var date = document.createElement('div')
      date.className = 'text-muted'
      date.style.fontSize = '12px'
      date.textContent = formatDate(bucket.createdAt)
      linkTd.appendChild(date)
      tr.appendChild(linkTd)

      var filesTd = document.createElement('td')
      filesTd.textContent = String(bucket.fileCount)
      tr.appendChild(filesTd)

      var sizeTd = document.createElement('td')
      sizeTd.textContent = formatSize(bucket.totalSize)
      tr.appendChild(sizeTd)

      var statusTd = document.createElement('td')
      if (bucket.expired) {
        statusTd.appendChild(badge(bucket.expiredReason === 'downloaded' ? '已下载 / used' : '已过期 / expired', 'danger'))
      } else {
        statusTd.appendChild(badge('有效 / active', 'success'))
        if (bucket.oneTime) statusTd.appendChild(badge('一次性 / one-time', 'warning'))
        if (bucket.hasPassword) statusTd.appendChild(badge('密码 / password', 'info'))
      }
      tr.appendChild(statusTd)

      var actionTd = document.createElement('td')
      actionTd.style.textAlign = 'right'
      var open = document.createElement('a')
      open.className = 'btn btn-sm btn-default'
      open.href = '/' + bucket.sid
      open.textContent = '打开 / Open'
      actionTd.appendChild(open)
      tr.appendChild(actionTd)

      rows.appendChild(tr)
    })
  }

  function load() {
    fetch('/api/buckets', { cache: 'no-store' })
      .then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status)
        return response.json()
      })
      .then(function (data) {
        render(data.buckets || [])
      })
      .catch(function (error) {
        if (empty) {
          empty.style.display = ''
          empty.textContent = '记录加载失败 / Could not load records: ' + error.message
        }
        if (table) table.style.display = 'none'
      })
  }

  window.addEventListener('focus', load)
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) load()
  })
  load()
})()
