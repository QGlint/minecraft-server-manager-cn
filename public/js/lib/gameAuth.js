// Leave a legacy server's env untouched until the operator changes the selection.
export function initGameAuth(env = {}) {
  const mode = document.getElementById('game-auth-mode');
  const url = document.getElementById('game-auth-url');
  if (!mode) return () => ({});
  const initial = env.MSM_AUTH_MODE || (/^(false|0|no)$/i.test(env.ONLINE_MODE) ? 'offline' : 'official');
  mode.value = initial;
  url.value = env.MSM_YGGDRASIL_URL || '';
  function refresh() {
    url.classList.toggle('hidden', mode.value !== 'custom');
    document
      .getElementById('game-auth-external')
      .classList.toggle('hidden', !['custom', 'littleskin'].includes(mode.value));
    document.getElementById('game-auth-warning').classList.toggle('hidden', mode.value !== 'offline');
  }
  mode.addEventListener('change', refresh);
  refresh();
  return () => ({
    MSM_AUTH_MODE: mode.value,
    ONLINE_MODE: mode.value === 'offline' ? 'false' : 'true',
    MSM_YGGDRASIL_URL: mode.value === 'custom' ? url.value.trim() : '',
  });
}
