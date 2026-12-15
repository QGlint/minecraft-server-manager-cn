const reserved = new Set([
  'EULA',
  'TYPE',
  'VERSION',
  'MEMORY',
  'ENABLE_RCON',
  'RCON_PASSWORD',
  'RCON_PORT',
  'SERVER_PORT',
  'QUERY_PORT',
  'UID',
  'GID',
  'ONLINE_MODE',
  'MSM_AUTH_MODE',
  'MSM_YGGDRASIL_URL',
  'LOAD_ENV_FROM_FILE',
  'LOAD_ENV_FROM_ARCHIVE',
  'LOAD_ENV_FROM_GENERIC_PACK',
  'REMOVE_OLD_MODS',
  '__proto__',
  'constructor',
  'prototype',
]);

export function parseExtra(text, blocked = []) {
  const env = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match) throw new Error('Use one KEY=value per line.');
    const [, key, value] = match;
    if (reserved.has(key) || blocked.includes(key)) throw new Error('This variable is managed separately: ' + key);
    if (Object.hasOwn(env, key)) throw new Error('Duplicate variable: ' + key);
    env[key] = value;
  }
  return env;
}

export function initExtraEnv(el, env, blocked) {
  if (!el) return () => false;
  const original = Object.entries(env).filter(
    ([key, value]) => !reserved.has(key) && !blocked.includes(key) && !/[\r\n]/.test(value)
  );
  const initial = original.map(([k, v]) => k + '=' + v).join('\n');
  el.value = initial;
  return (merged) => {
    if (el.value === initial) return false;
    const next = parseExtra(el.value, blocked);
    for (const [key] of original) delete merged[key];
    Object.assign(merged, next);
    return true;
  };
}
