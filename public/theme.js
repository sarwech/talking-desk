// Runs in <head>, before first paint: applies the visitor's saved theme so the
// page never flashes the wrong one. A file, not inline, because the CSP only
// allows scripts from 'self'. Without a saved choice the CSS follows the system.
//
// It also notices when the page is a toy opened in place on the home page:
// framed there and asked for with ?embed. Then it is marked `embed` (no top
// bar, no background: the office shows through; see global.css) and dark,
// whatever the theme, because what lies behind it is.
(function () {
  var root = document.documentElement;
  root.classList.add('js');
  try {
    var theme = localStorage.getItem('theme');
    if (theme === 'light' || theme === 'dark') root.setAttribute('data-theme', theme);
  } catch (e) {
    // Storage blocked (privacy mode): stay on the system theme.
  }
  if (window.self !== window.top && /(^|[?&])embed(=|&|$)/.test(location.search)) {
    root.classList.add('embed');
    root.setAttribute('data-theme', 'dark');
  }
})();
