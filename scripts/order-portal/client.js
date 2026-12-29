const filters = document.querySelectorAll('[data-field]')
for (const button of filters) {
  button.addEventListener('click', () => {
    const selected = []
    for (const item of filters) {
      if (item.dataset.field === button.dataset.field) item.setAttribute('aria-pressed', String(item === button))
      if (item.getAttribute('aria-pressed') === 'true' && item.dataset.value) selected.push(item.dataset)
    }
    let count = 0
    for (const row of document.querySelectorAll('tbody tr')) {
      row.hidden = selected.some(({ field, value }) => row.dataset[field] !== value)
      if (!row.hidden) count++
    }
    document.querySelector('#matched').textContent = '共 ' + count + ' 笔'
    document.querySelector('#no-orders').hidden = count !== 0
  })
}
const carriers = document.querySelectorAll('[data-carrier]')
for (const button of carriers) {
  button.addEventListener('click', () => {
    for (const other of carriers) other.setAttribute('aria-pressed', String(other === button))
    document.querySelector('#chosen-carrier').value = button.dataset.carrier
    document.querySelector('#need-carrier').hidden = true
  })
}
document.querySelector('#review-form')?.addEventListener('submit', event => {
  if (!document.querySelector('#chosen-carrier').value) {
    event.preventDefault()
    document.querySelector('#need-carrier').hidden = false
  }
})
const dispatch = document.querySelector('#dispatch-form')
if (dispatch) {
  const warning = document.querySelector('#review-warning')
  dispatch.addEventListener('invalid', () => {
    const unchecked = [...dispatch.querySelectorAll('input:invalid')]
    warning.textContent = '复核未完成，请确认' + unchecked.map(e => e.labels[0].textContent.replace('已核对', '')).join('、')
    warning.hidden = false
  }, true)
  dispatch.addEventListener('change', () => { warning.hidden = true })
}
