import { t } from './i18n.js';
import { toast } from './toast.js';

export function setupPlayerMods(serverId, serverPanel) {
  const el = (key) => document.getElementById('player-mods-' + key);
  const panel = el('panel');
  if (!panel) return;
  const serverTab = document.getElementById('server-mods-tab');
  const url = `/api/servers/${serverId}/mods/player-list`;
  const input = el('file');
  const list = el('list');
  const status = el('status');
  const save = el('save');
  const upload = el('upload');
  const clear = el('clear');
  let loaded = false;
  let busy = false;

  async function request(options) {
    const res = await fetch(url, options);
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || t('Could not load player mods.'));
    return data;
  }

  function render({ files, manual, hasExtra }) {
    list.replaceChildren();
    clear.classList.toggle('hidden', !hasExtra);
    for (const mod of files) {
      const label = document.createElement('label');
      label.className = 'flex items-center gap-2 rounded-md bg-raised px-3 py-2 text-sm';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.className = 'msm-check';
      box.value = mod.sha1;
      box.checked = mod.enabled;
      const name = document.createElement('span');
      name.className = 'min-w-0 flex-1 break-all';
      name.textContent = mod.name;
      const side = document.createElement('span');
      side.className = 'shrink-0 text-xs text-ink-soft';
      side.textContent = t(mod.clientOnly ? 'Client only' : 'Shared');
      label.append(box, name, side);
      list.append(label);
    }
    for (const name of manual) {
      const row = document.createElement('p');
      row.className = 'break-all px-3 py-1 text-xs text-warn';
      row.textContent = t('Manual download required') + ' · ' + name;
      list.append(row);
    }
    function count() {
      status.textContent =
        t('Player mods') + ' · ' + list.querySelectorAll('input:checked').length + ' / ' + files.length;
    }
    list.onchange = count;
    count();
    loaded = true;
  }

  async function update(body) {
    if (busy) return;
    busy = true;
    save.disabled = upload.disabled = clear.disabled = true;
    status.textContent = t('Loading…');
    try {
      if (body) {
        await request(
          body instanceof FormData
            ? { method: 'POST', body }
            : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        );
        toast(t('Player mods saved.'));
        loaded = false;
      }
      render(await request());
    } catch (err) {
      status.textContent = t(err.message) || t('Could not load player mods.');
    } finally {
      busy = false;
      upload.disabled = clear.disabled = false;
      save.disabled = !loaded;
    }
  }
  function select(players) {
    panel.classList.toggle('hidden', !players);
    serverPanel.classList.toggle('hidden', players);
    for (const [tab, active] of [
      [el('tab'), players],
      [serverTab, !players],
    ]) {
      tab.classList.toggle('btn-primary', active);
      tab.setAttribute('aria-pressed', String(active));
    }
    if (players && !loaded) update();
  }
  serverTab.onclick = () => select(false);
  el('tab').onclick = () => select(true);
  upload.onclick = () => input.click();
  input.onchange = () => {
    if (!input.files.length) return;
    const data = new FormData();
    data.append('file', input.files[0]);
    input.value = '';
    update(data);
  };
  clear.onclick = () => update({ clearExtra: true });
  save.onclick = () =>
    update({ disabled: Array.from(list.querySelectorAll('input:not(:checked)'), (box) => box.value) });
}
