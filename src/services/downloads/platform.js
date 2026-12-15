'use strict';
const sources = require('./sources');
const MCIM = 'https://mod.mcimirror.top';

// Only public, digest-pinned CDN objects. Signed URLs and API keys stay at origin.
function mapped(url, policy = sources.policy()) {
  const u = URL.parse(url);
  if (!policy.domestic || !u || u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return null;
  if (u.host === 'mediafilez.forgecdn.net' && /^\/files\/\d+\/\d+\/[^/]+$/.test(u.pathname))
    return { url, mirrorPath: '', source: { ...policy, mirror: MCIM } };
  if (!(
    (u.host === 'cdn.modrinth.com' && /^\/data\/[\w-]+\/versions\/[\w-]+\/[^/]+$/.test(u.pathname)) ||
    (u.host === 'edge.forgecdn.net' && /^\/files\/\d+\/\d+\/[^/]+$/.test(u.pathname))
  ))
    return null;
  return { url, mirrorPath: u.pathname, source: { ...policy, mirror: MCIM } };
}
module.exports = { mapped, MCIM };
