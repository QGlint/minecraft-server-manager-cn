import { openModal } from './modal.js';
import { runTask } from './progress.js';
import { toast } from './toast.js';
import { t, message } from './i18n.js';

export function chooseSingleModeStart(name, running) {
  const content = document.createElement('div');
  content.className = 'space-y-3 text-sm';
  const current = running.map((s) => s.name).join(', ');
  const lines = [
    message('{current} is active. How do you want to start {target}?', { current, target: name }),
    t(
      'Multi-server mode saves and restarts the current server on its original port, then starts both with their saved limits.'
    ),
    t('Staying in single-server mode stops the current server and starts the selected one on port 25565.'),
  ];
  if (running.some((s) => s.status !== 'running'))
    lines.push(t('Stopping a server that is starting may interrupt its download.'));
  for (const line of lines) {
    const p = document.createElement('p');
    p.textContent = line;
    p.className = content.childElementCount ? 'text-ink-soft' : 'font-semibold break-words';
    content.appendChild(p);
  }
  return new Promise((resolve) => {
    openModal({
      title: 'Single-server mode is active',
      content,
      actions: [
        { label: 'Cancel', kind: 'ghost' },
        { label: 'Switch to multi and start', kind: 'default', onClick: ({ close }) => close('multi') },
        { label: 'Save, stop and switch', kind: 'primary', onClick: ({ close }) => close('replace') },
      ],
      onClose: (action) => resolve(action ? { singleMode: { action, confirmed: running.map((s) => s.id) } } : null),
    });
  });
}

export function setupServerMode(api) {
  const button = document.querySelector('[data-server-mode]');
  if (!button || button.disabled) return;
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      const result = await api('/api/settings/server-mode');
      if (!result.ok) return;
      const { enabled, running, heapMb, memoryMb } = result.data;
      if (enabled !== (button.getAttribute('aria-pressed') === 'true')) {
        location.reload();
        return;
      }
      const apply = async (keep) => {
        try {
          button.disabled = true;
          button.textContent = '…';
          await runTask({
            inline: true,
            title: 'Switching server mode…',
            start: async () => {
              const response = await api('/api/settings/server-mode', 'POST', {
                enabled: !enabled,
                confirmed: running.map((s) => s.id),
                keep,
              });
              if (!response.ok) throw Object.assign(new Error(), { notified: true });
              return response.data;
            },
          });
          location.reload();
        } catch (e) {
          button.disabled = false;
          button.textContent = t(enabled ? 'Single' : 'Multi');
          if (!e.dismissed && !e.notified) toast(e.message, { kind: 'error' });
        }
      };
      if (running.length < 2) return await apply(running[0]?.id);
      const content = document.createElement('div');
      content.className = 'space-y-3 text-sm';
      const help = document.createElement('p');
      help.textContent = t(
        'Other servers will save their worlds and stop. The selected server will save and restart on port 25565.'
      );
      content.appendChild(help);
      const limits = document.createElement('p');
      limits.className = 'text-xs text-ink-soft';
      limits.textContent = t('Heap (MiB)') + ' ' + heapMb + ' · ' + t('Limit (MiB)') + ' ' + memoryMb;
      content.appendChild(limits);
      let selected;
      const cards = running.map((server) => {
        const card = document.createElement('button');
        card.type = 'button';
        card.className =
          'flex w-full items-center justify-between gap-3 rounded-lg border-2 border-line p-3 text-left hover:border-grass-500 aria-pressed:border-grass-500 aria-pressed:bg-grass-500/10';
        card.setAttribute('aria-pressed', 'false');
        const name = document.createElement('span');
        name.className = 'min-w-0 break-words font-semibold';
        name.textContent = server.name;
        const label = document.createElement('span');
        label.className = 'shrink-0 text-xs text-ok';
        label.textContent = t('Keep running');
        label.hidden = true;
        card.append(name, label);
        content.appendChild(card);
        card.addEventListener('click', () => {
          selected = server.id;
          for (const c of cards) {
            c.setAttribute('aria-pressed', String(c === card));
            c.lastElementChild.hidden = c !== card;
          }
          submit.disabled = false;
        });
        return card;
      });
      const modal = openModal({
        title: 'Choose a server to keep running.',
        content,
        actions: [
          { label: 'Cancel', kind: 'ghost' },
          {
            label: 'Save and switch',
            kind: 'primary',
            onClick: ({ close }) => {
              if (!selected) return false;
              close();
              void apply(selected);
            },
          },
        ],
      });
      const submit = modal.el.querySelector('.btn-primary');
      submit.disabled = true;
    } finally {
      button.disabled = false;
    }
  });
}
