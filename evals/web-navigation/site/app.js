(() => {
  const ports = { WN: 'Wisp North', WQ: 'Wisp Quay', SR: 'Saffron Reach' }
  const services = {
    M2: ['08:10', '09:05', 'Via Mossbell'],
    H7: ['08:40', '09:15', 'Direct'],
    M4: ['10:10', '11:05', 'Via Mossbell']
  }
  const $ = selector => document.querySelector(selector)
  const form = $('form')
  const query = $('#query')
  const list = $('#ports')
  const port = $('[name=port]')
  const date = $('[name=date]')
  const events = []
  Object.defineProperty(window, 'timetableEvents', { get: () => structuredClone(events) })

  let timer, active
  function close() {
    clearTimeout(timer)
    list.hidden = true
    list.replaceChildren()
    active = -1
    query.setAttribute('aria-expanded', 'false')
    query.removeAttribute('aria-activedescendant')
  }
  function suggest() {
    close()
    timer = setTimeout(() => {
      for (const [id, name] of Object.entries(ports)) {
        if (!name.toLowerCase().includes(query.value.trim().toLowerCase())) continue
        const item = document.createElement('li')
        item.id = id
        item.role = 'option'
        item.setAttribute('aria-selected', 'false')
        item.innerHTML = `<span>${name}</span> <small>${id}</small>`
        list.append(item)
      }
      list.hidden = !list.children.length
      query.setAttribute('aria-expanded', String(!list.hidden))
      $('#selection').textContent = list.hidden ? 'No matching ports' : ''
    }, 180)
  }
  function commit(item) {
    port.value = item.id
    query.value = ports[item.id]
    $('#selection').textContent = 'Selected · ' + item.id
    events.push(['port', item.id])
    close()
  }
  query.oninput = () => {
    port.value = ''
    $('#selection').textContent = ''
    suggest()
  }
  query.onblur = close
  list.onmousedown = event => event.preventDefault()
  list.onclick = event => {
    const item = event.target.closest('[role=option]')
    if (item) commit(item)
  }
  query.onkeydown = event => {
    if (event.key === 'Escape') return close()
    if (event.key === 'Enter' && !list.hidden) {
      event.preventDefault()
      if (active >= 0) commit(list.children[active])
    }
    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    if (list.hidden) return suggest()
    const n = list.children.length
    active = event.key === 'ArrowDown' ? (active + 1) % n : active <= 0 ? n - 1 : active - 1
    query.setAttribute('aria-activedescendant', list.children[active].id)
    Array.from(list.children).forEach((item, i) => item.setAttribute('aria-selected', String(i === active)))
  }

  const grid = $('tbody')
  for (let i = 0; i < 35; i++) {
    if (i % 7 === 0) grid.insertRow()
    const cell = grid.lastElementChild.insertCell()
    const day = i < 5 ? i + 27 : i - 4
    const month = i < 5 ? 'May' : 'June'
    cell.setAttribute('role', 'gridcell')
    if (i < 5) cell.setAttribute('aria-disabled', 'true')
    cell.innerHTML = `<button type="button" tabindex="-1" aria-label="${month} ${day}, 2030"
      ${i < 5 ? 'disabled' : ''}><span><time datetime="2030-${i < 5 ? '05' : '06'}-${String(day).padStart(2, '0')}">${day}</time></span></button>`
  }
  const days = [...grid.querySelectorAll('button:enabled')]
  function highlight(day) {
    days.forEach((button, index) => {
      button.tabIndex = index + 1 === (day || 1) ? 0 : -1
      button.parentElement.setAttribute('aria-selected', String(index + 1 === day))
    })
  }
  grid.onkeydown = event => {
    const delta = { ArrowUp: -7, ArrowDown: 7, ArrowLeft: -1, ArrowRight: 1 }[event.key]
    if (!delta || event.altKey || event.metaKey) return
    event.preventDefault()
    const next = days[days.indexOf(event.target) + delta]
    if (next) {
      event.target.tabIndex = -1
      next.tabIndex = 0
      next.focus()
    }
  }
  grid.onclick = event => {
    const day = days.indexOf(event.target.closest('button')) + 1
    if (!day) return
    highlight(day)
    date.value = '2030-06-' + String(day).padStart(2, '0')
    events.push(['date', date.value])
  }

  const panel = $('section')
  form.onsubmit = event => {
    event.preventDefault()
    const data = Object.fromEntries(new FormData(form))
    events.push(['search', data])
    if (!data.port || !data.date || query.value !== ports[data.port]) {
      $('[role=alert]').textContent = 'Select a suggested port and a sailing date.'
      return
    }
    location.hash = '/' + data.port + '/' + data.date
  }
  panel.onclick = event => {
    const button = event.target.closest('button')
    if (!button) return
    const id = button.closest('article').id
    if (button.hasAttribute('aria-controls')) {
      const note = button.closest('article').querySelector('p')
      note.hidden = !note.hidden
      button.setAttribute('aria-expanded', String(!note.hidden))
      events.push(['details', id, !note.hidden])
    } else {
      events.push(['choose', id])
      location.hash = panel.dataset.route + '/' + id
    }
  }
  function render() {
    const hash = location.hash
    const match = /^#\/(WN|WQ|SR)\/(2030-06-(?:0[1-9]|[12]\d|30))(?:\/(M2|H7|M4))?$/.exec(hash)
    const [, id = '', iso = '', service] = match || []
    events.push(['route', hash])
    panel.dataset.route = hash
    close()
    port.value = id
    query.value = ports[id] || ''
    $('#selection').textContent = id ? 'Selected · ' + id : ''
    $('[role=alert]').textContent = ''
    date.value = iso
    const day = Number(iso.slice(-2))
    highlight(day)
    if (!id) {
      panel.innerHTML = `<h2 id="heading">Across the sound</h2>
        <div class="sea"></div><p>Search for Wisp or Saffron to see daily sailings.</p>`
      return
    }
    const heading = `<h2 id="heading">To ${ports[id]}</h2><p>June ${day}, 2030 · Lumen Pier</p>`
    if (service) {
      const [start, end, via] = services[service]
      panel.innerHTML = heading + `<div class="sea"></div><h3>Service ${service}</h3>
        <p>${start} to ${end} · ${via}</p><a href="#/${id}/${iso}">All sailings</a>`
      return
    }
    panel.innerHTML = heading + Object.entries(services).map(([code, [start, end, via]]) =>
      `<article id="${code}">
        <div class="row">
          <div><strong>${start} → ${end}</strong><small>${code} · ${via}</small></div>
          <button aria-controls="via-${code}" aria-expanded="false" aria-label="Details for ${code}">Details</button>
          <button aria-label="Choose ${code} at ${start}"><span>Choose</span> ›</button>
        </div>
        <p id="via-${code}" hidden>${via} · ${via === 'Direct' ? '35 min · Upper deck' : '55 min · Lower deck'}</p>
      </article>`).join('')
  }
  window.onhashchange = render
  render()
})()
