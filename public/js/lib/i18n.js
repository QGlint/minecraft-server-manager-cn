// English source strings double as fallback keys. Only translate application
// messages at their rendering sites, never walk the DOM or rewrite user data.
export function t(value) {
  const catalog = globalThis.MSM_MESSAGES;
  if (catalog && typeof value === 'string' && /^Preparing libraries \d+\/\d+…$/.test(value))
    return value.replace('Preparing libraries', catalog['Preparing libraries']);
  return typeof value === 'string' && catalog && Object.hasOwn(catalog, value) ? catalog[value] : value;
}
