// English source strings double as fallback keys. Only translate application
// messages at their rendering sites, never walk the DOM or rewrite user data.
function lookup(value) {
  const catalog = globalThis.MSM_MESSAGES;
  return typeof value === 'string' && catalog && Object.hasOwn(catalog, value) ? catalog[value] : value;
}

export function t(value) {
  const catalog = globalThis.MSM_MESSAGES;
  if (catalog && typeof value === 'string') {
    const image = /^Pulling image (\S+) \(first time can take a few minutes\)…$/.exec(value);
    if (image) return message('Pulling image {image} (first time can take a few minutes)…', { image: image[1] });
    const percent = /^Downloading image: (\d+)%…$/.exec(value);
    if (percent) return message('Downloading image: {percent}%…', { percent: percent[1] });
    const variable = /^(Duplicate variable|This variable is managed separately): (\w+)$/.exec(value);
    if (variable) return message(variable[1] + ': {key}', { key: variable[2] });
  }
  if (catalog && typeof value === 'string' && /^Preparing libraries \d+\/\d+…$/.test(value))
    return value.replace('Preparing libraries', catalog['Preparing libraries']);
  return lookup(value);
}

// Interpolate once, after translation. Values are plain text, not message keys.
export function message(key, values) {
  return lookup(key).replace(/\{(\w+)\}/g, (token, name) =>
    Object.hasOwn(values, name) ? String(values[name]) : token
  );
}

export function buildLabel(label) {
  return t(label).replace(/ \((recommended|latest|beta|stable)\)$/, (_, tag) => ' (' + t(tag) + ')');
}
