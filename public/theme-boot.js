// Runs before first paint so the app never flashes the wrong theme. A file,
// not an inline script: the production CSP allows no inline scripts.
try {
  var raw = localStorage.getItem('arete')
  var saved = raw ? JSON.parse(raw) : null
  var theme =
    (saved && saved.state && saved.state.theme) ||
    (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  document.documentElement.dataset.theme = theme
} catch (e) {
  document.documentElement.dataset.theme = 'light'
}
