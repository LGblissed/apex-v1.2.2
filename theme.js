(() => {
  const storageKey = 'apex_theme_mode_v1';
  const root = document.documentElement;
  const colorScheme = window.matchMedia('(prefers-color-scheme: dark)');
  let preference;
  let toggle;

  try {
    const saved = window.localStorage.getItem(storageKey);
    if (saved === 'dark' || saved === 'light') preference = saved;
  } catch {
    // A storage restriction does not prevent switching themes in this session.
  }

  const systemTheme = () => colorScheme.matches ? 'dark' : 'light';
  root.dataset.theme = preference ?? systemTheme();

  function updateToggle() {
    if (toggle) toggle.textContent = root.dataset.theme === 'dark' ? '☀ Light mode' : '☾ Dark mode';
  }

  function applyTheme(theme) {
    if (root.dataset.theme === theme) return;
    root.dataset.theme = theme;
    updateToggle();
    window.dispatchEvent(new CustomEvent('apex-lab:redraw', { detail: { theme } }));
  }

  colorScheme.addEventListener('change', () => {
    if (!preference) applyTheme(systemTheme());
  });

  document.addEventListener('DOMContentLoaded', () => {
    toggle = document.getElementById('apex-theme-toggle');
    if (!toggle) return;
    updateToggle();
    toggle.hidden = false;
    toggle.addEventListener('click', () => {
      preference = root.dataset.theme === 'dark' ? 'light' : 'dark';
      try {
        window.localStorage.setItem(storageKey, preference);
      } catch {
        // Keep the explicit choice in memory when the page cannot persist it.
      }
      applyTheme(preference);
    });
  }, { once: true });
})();
