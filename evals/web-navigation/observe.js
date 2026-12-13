JSON.stringify((() => {
  const form = document.querySelector('form')
  const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible'
  const query = form.querySelector('[role=combobox]')
  const text = selector => [...document.querySelectorAll(selector)].filter(visible)
    .map(node => node.innerText.replace(/\s+/g, ' ').trim())
  return {
    epoch: performance.timeOrigin,
    title: document.title,
    hash: location.hash,
    query: visible(query) ? query.value : null,
    closed: query.getAttribute('aria-expanded') === 'false' && !visible(document.querySelector('ul')),
    form: Object.fromEntries(new FormData(form)),
    selection: text('output'),
    days: text('td[aria-selected=true] button:enabled'),
    panel: text('section'),
    expanded: text('article button[aria-expanded=true]'),
    error: text('[role=alert]').join(''),
    events: window.timetableEvents
  }
})())
