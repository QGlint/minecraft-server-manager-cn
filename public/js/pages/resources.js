import { t } from '../lib/i18n.js';
import { confirmDialog } from '../lib/confirm.js';
import { toast } from '../lib/toast.js';

const panel = document.getElementById('resource-panel');
const forms = [...panel.querySelectorAll('[data-resource]')];
const saveAll = panel.querySelector('[data-save-all]');
const editable = forms.filter((f) => !f.querySelector('fieldset').disabled);
const keys = ['cpus', 'heapMb', 'containerMemoryMb'];
const active = new Set(['running', 'starting', 'unhealthy', 'stalled', 'stopping']);
let host = JSON.parse(document.getElementById('resource-host').textContent);
let busy = false;
const text = (el, selector, value) => {
  el.querySelector(selector).textContent = value;
};
const gb = (mb) => (mb / 1024).toFixed(2) + ' GiB';
function meter(el, selector, used, limit) {
  const bar = el.querySelector(selector);
  if (bar) bar.style.width = (limit ? Math.max(0, Math.min(100, (used / limit) * 100)) : 0) + '%';
}
function summary(name, value, used, limit) {
  const el = panel.querySelector('[data-summary="' + name + '"]');
  text(el, '[data-value]', value);
  meter(el, '[data-bar]', used, limit);
}
function rate(bytes) {
  if (bytes == null) return '—';
  const unit = Math.min(3, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return (bytes / 1024 ** unit).toFixed(unit ? 1 : 0) + ' ' + ['B/s', 'KiB/s', 'MiB/s', 'GiB/s'][unit];
}
function render(data) {
  let down = 0,
    rx = 0,
    tx = 0,
    pending = false;
  host = data?.host || host;
  if (host) {
    summary('hostCpu', host.cpuPct == null ? '—' : host.cpuPct + '%', host.cpuPct, 100);
    summary('hostRam', gb(host.memUsedMb), host.memUsedMb, host.memTotalMb);
    text(panel, '[data-detail]', Math.round((host.memUsedMb / host.memTotalMb) * 100) + '% / ' + gb(host.memTotalMb));
  }
  let cpu = 0,
    mem = 0,
    players = 0;
  for (const form of forms) {
    const row = form.dataset;
    const live = data?.servers?.[row.resource];
    const status = live?.status || row.state;
    const up = active.has(status);
    const c = up ? (live ? live.cpuPct : Number(row.cpu)) : 0;
    const m = up ? (live ? live.memUsedMb : Number(row.memory)) : 0;
    if (live?.traffic) {
      const { download, network, sources } = live.traffic;
      const received = up ? network?.rx : 0;
      const sent = up ? network?.tx : 0;
      down += download;
      if (up && !network) pending = true;
      rx += received || 0;
      tx += sent || 0;
      text(form, '[data-download]', rate(download));
      text(form, '[data-network]', '↓ ' + rate(received) + '   ↑ ' + rate(sent));
      const source = form.querySelector('[data-sources]');
      source.classList.toggle('hidden', !sources.length);
      source.textContent = sources.join(' · ');
    }
    cpu += c ?? 0;
    mem += m ?? 0;
    players += up ? (live ? live.players?.online || 0 : Number(row.online) || 0) : 0;
    if (live) text(form, '[data-status]', t(status.charAt(0).toUpperCase() + status.slice(1)));
    text(form, '[data-current-cpu]', c == null ? '—' : Number(c).toFixed(1) + '%');
    text(form, '[data-current-ram]', m == null ? '—' : gb(m));
    meter(form, '[data-cpu-bar]', c, 100 * (Number(form.elements.cpus.defaultValue) || host?.cores || 1));
    meter(form, '[data-ram-bar]', m, Number(form.elements.containerMemoryMb.defaultValue));
  }
  summary('gameCpu', cpu.toFixed(1) + '%', cpu, (host?.cores || 1) * 100);
  summary('gameRam', gb(mem), mem, host?.memTotalMb);
  text(panel, '[data-players]', players);
  if (data) {
    text(panel, '[data-total-download]', rate(down));
    text(panel, '[data-total-rx]', '↓ ' + rate(pending && !rx ? null : rx));
    text(panel, '[data-total-tx]', '↑ ' + rate(pending && !tx ? null : tx));
  }
  if (data) text(panel, '[data-updated]', t('Updated') + ' ' + new Date().toLocaleTimeString());
}
function changed(form) {
  return keys.some((key) => form.elements[key].value !== form.elements[key].defaultValue);
}
function refresh() {
  const total = forms.reduce((n, f) => n + Number(f.elements.containerMemoryMb.value), 0);
  if (panel.querySelector('[data-planned]'))
    text(panel, '[data-planned]', gb(total) + (host ? ' / ' + gb(host.memTotalMb) : ''));
  panel.querySelector('[data-warning]')?.classList.toggle('hidden', !host || total <= host.memTotalMb);
  for (const form of editable) {
    form.querySelector('fieldset').disabled = busy;
    form.querySelector('[type=submit]').disabled = busy || !changed(form);
    const rebuild = form.querySelector('[data-rebuild]');
    if (rebuild) rebuild.disabled = busy || changed(form);
  }
  saveAll.disabled = busy || !editable.some(changed);
  saveAll.classList.toggle('hidden', !editable.length);
}
async function request(form, action, body) {
  const url = '/api/servers/' + encodeURIComponent(form.dataset.resource) + action;
  const res = await fetch(url, {
    method: action ? 'POST' : 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok || !data.ok) throw new Error(data.error || t('Failed to save changes.'));
  return data;
}
async function save(rows) {
  if (busy) return;
  for (const form of rows) {
    if (!form.reportValidity()) return;
    if (Number(form.elements.heapMb.value) >= Number(form.elements.containerMemoryMb.value)) {
      text(form, '[data-error]', t('Container memory limit must be higher than the Java heap.'));
      form.elements.containerMemoryMb.focus();
      return;
    }
  }
  busy = true;
  refresh();
  try {
    for (const form of rows) {
      text(form, '[data-error]', '');
      try {
        const read = (prop) => Object.fromEntries(keys.map((key) => [key, Number(form.elements[key][prop])]));
        const result = await request(form, '', { ...read('value'), previousResources: read('defaultValue') });
        for (const key of keys) form.elements[key].defaultValue = form.elements[key].value;
        if (result.needsRecreate) {
          form.querySelector('[data-pending]').classList.remove('hidden');
          form.querySelector('[data-rebuild]')?.classList.remove('hidden');
        }
        text(form, '[data-updated-row]', t('Saved'));
      } catch (err) {
        text(form, '[data-error]', err.message);
      }
    }
  } finally {
    busy = false;
    refresh();
  }
}
for (const form of editable) {
  form.addEventListener('input', () => {
    text(form, '[data-error]', '');
    text(form, '[data-updated-row]', '');
    refresh();
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (changed(form)) save([form]);
  });
  form.querySelector('[data-rebuild]')?.addEventListener('click', async () => {
    if (busy || changed(form)) return;
    if (
      !(await confirmDialog({
        title: 'Rebuild Container',
        message: 'This applies all pending changes and restarts a running server. Players will disconnect.',
        detail: form.querySelector('a').textContent,
        confirmLabel: 'Rebuild Container',
        danger: true,
      }))
    )
      return;
    busy = true;
    refresh();
    try {
      await request(form, '/recreate', {});
      form.querySelector('[data-pending]').classList.add('hidden');
      form.querySelector('[data-rebuild]').classList.add('hidden');
      toast('Container rebuilt.');
    } catch (err) {
      text(form, '[data-error]', err.message);
    } finally {
      busy = false;
      refresh();
    }
  });
}
saveAll.addEventListener('click', () => save(editable.filter(changed)));
document.addEventListener('msm:servers-live', (e) => render(e.detail));
render();
refresh();
