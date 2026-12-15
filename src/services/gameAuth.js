'use strict';

const cache = require('./downloads/cache');
const httpError = require('../utils/httpError');
const { isBlockedIp } = require('../utils/urlGuard');
const net = require('node:net');

const LITTLE_SKIN = 'https://littleskin.cn/api/yggdrasil';
const AGENT_PATH = '/msm/authlib-injector.jar';
// https://authlib-injector.yushi.moe/artifact/56.json
const AGENT = {
  url: 'https://authlib-injector.yushi.moe/artifact/56/authlib-injector-1.2.8.jar',
  mirrorPath: '/mirrors/authlib-injector/artifact/56/authlib-injector-1.2.8.jar',
  digest: '9c7f4343e6c82034958ffb48c14a2cb0c85928be7283103ce17da00c6d5a7b10',
  limit: 2 * 1024 * 1024,
};

function customApi(raw) {
  const url = URL.parse(raw);
  if (
    !url ||
    !/^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[a-z0-9._~/-]*)?$/i.test(raw) ||
    url.hostname === 'localhost' ||
    (net.isIP(url.hostname) && isBlockedIp(url.hostname))
  ) {
    throw httpError(400, 'Enter a public HTTPS Yggdrasil API URL without credentials or parameters.');
  }
  return url.href.replace(/\/$/, '');
}

function endpoint(env) {
  const mode = env.MSM_AUTH_MODE;
  if (!mode) return null; // Existing instances keep their manual configuration.
  if (!['official', 'offline', 'littleskin', 'custom'].includes(mode))
    throw httpError(400, 'Unknown authentication mode');
  if (
    ['JVM_OPTS', 'JAVA_AGENTS', 'JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', 'JVM_XX_OPTS', '_JAVA_OPTIONS'].some((key) =>
      /authlib[-_]injector/i.test(env[key] || '')
    )
  )
    throw httpError(400, 'Remove the manually configured authlib-injector before selecting authentication.');
  if (/^(false|no|0)$/i.test(env.OVERRIDE_SERVER_PROPERTIES) || /^(true|yes|1)$/i.test(env.SKIP_SERVER_PROPERTIES))
    throw httpError(400, 'Managed authentication requires writable server properties.');
  if (mode === 'custom') return customApi(env.MSM_YGGDRASIL_URL);
  return mode === 'littleskin' ? LITTLE_SKIN : null;
}

function validateEnv(env) {
  for (const [key, value] of Object.entries(env)) {
    if (
      !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) ||
      ['__proto__', 'constructor', 'prototype'].includes(key) ||
      typeof value !== 'string' ||
      value.includes('\0')
    )
      throw httpError(400, 'Invalid environment variable name or value.');
  }
  endpoint(env);
}

function apply(env) {
  const api = endpoint(env);
  if (env.MSM_AUTH_MODE) env.ONLINE_MODE = env.MSM_AUTH_MODE === 'offline' ? 'false' : 'true';
  delete env.MSM_AUTH_MODE;
  delete env.MSM_YGGDRASIL_URL;
  if (api) env.JVM_OPTS = [env.JVM_OPTS, '-javaagent:' + AGENT_PATH + '=' + api].filter(Boolean).join(' ');
  return env;
}

async function prepare(env) {
  if (!endpoint(env)) return [];
  return [cache.bind(await cache.artifact(AGENT), AGENT_PATH)];
}

module.exports = { validateEnv, apply, prepare, endpoint };
