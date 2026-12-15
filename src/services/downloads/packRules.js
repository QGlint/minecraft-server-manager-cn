'use strict';

// The rules are bundled by itzg and can differ by image tag. Read only this
// fixed image path. User-provided files/URLs stay entirely with the helper.
const DEFAULT_RULES = '/image/modrinth-exclude-include.json';

async function imageRules(serverId, env, log) {
  if ((env.MODRINTH_DEFAULT_EXCLUDE_INCLUDES ?? DEFAULT_RULES) !== DEFAULT_RULES) return {};
  try {
    const { stdout, exitCode } = await require('../../docker/containers').execCaptureChecked(
      serverId,
      ['head', '-c', '262145', DEFAULT_RULES],
      { timeoutMs: 5000 }
    );
    if (exitCode === 0 && Buffer.byteLength(stdout) <= 262144) return JSON.parse(stdout) || {};
  } catch {
    // The real helper is authoritative even when this optimization is unavailable.
  }
  log('Image file filters unavailable during prefetch. The installer will apply them.');
  return {};
}

function list(value) {
  return (value || '')
    .split(/[,\n]/)
    .map((s) => s.split('#', 1)[0].trim())
    .filter(Boolean);
}

// MultiMatcher uses case-insensitive substrings or Java regexes. Recognize
// the simple filename prefix used in itzg's rules. Never execute arbitrary
// Java regexes in Node. Unrecognized rules still reach the original helper.
function matches(rules, input) {
  const name = input.toLowerCase();
  return rules.some((rule) => {
    if (typeof rule !== 'string') return false;
    const pattern = rule.toLowerCase();
    if (pattern.length < 2 || !pattern.startsWith('/') || !pattern.endsWith('/')) return name.includes(pattern);
    const prefix = /^\/\(\^\|\/\)([\w-]+)\/$/.exec(pattern);
    return prefix && name.split('/').some((part) => part.startsWith(prefix[1]));
  });
}

function selector(rules, slug, env, excluded) {
  const pack = rules.modpacks?.[slug] || {};
  const values = (items) => (Array.isArray(items) ? items : []);
  const force = [
    ...list(env.MODRINTH_FORCE_INCLUDE_FILES),
    ...values(rules.globalForceIncludes),
    ...values(pack.forceIncludes),
  ];
  const skip = [...list(env.MODRINTH_EXCLUDE_FILES), ...values(rules.globalExcludes), ...values(pack.excludes)];
  const client = new Set(excluded.map((s) => s.toLowerCase()));
  return (file) =>
    matches(force, file.path) ||
    (file.env?.server !== 'unsupported' && !client.has(file.path.toLowerCase()) && !matches(skip, file.path));
}

module.exports = { imageRules, selector };
