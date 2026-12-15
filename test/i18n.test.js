'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const app = require('./helpers/app');
const db = require('../src/db');
const i18n = require('../src/i18n');
const { create } = require('express-handlebars');
const { handlebars } = create();

test('all translated templates compile, preserving technical content and attribute values', () => {
  const translate = (source) => i18n.localizeTemplate(source, handlebars.escapeExpression);
  for (const file of fs.globSync('views/**/*.hbs')) {
    const source = fs.readFileSync(file, 'utf8');
    const translated = translate(source);
    assert.doesNotThrow(() => handlebars.precompile(translated), file);
    const structural = (s) => s.match(/\s(?:value|id|href|class|name|data-catalog-key|src)="[^"]*"/g);
    assert.deepEqual(structural(translated), structural(source), file);
  }
  assert.equal(
    translate('<p>Servers</p><code>Servers</code><pre>Stop</pre>{{name}}'),
    '<p>服务器</p><code>Servers</code><pre>Stop</pre>{{name}}'
  );
});

test('language selection is per browser, includes auth, catalog and preserves user names', async (t) => {
  await app.start();
  t.after(() => app.stop());
  const login = await app.req('GET', '/setup', { cookie: 'msm-language=zh-CN' });
  assert.equal(login.status, 200);
  assert.match(login.text, /创建管理员账号/);
  const cookie = await app.adminCookie();
  app.seedServer();
  db.run("UPDATE servers SET display_name='Dashboard'");
  const cn = { cookie: cookie + '; msm-language=zh-CN' };
  const wizard = await app.req('GET', '/servers/new', cn);
  assert.match(wizard.text, /创建服务器/);
  assert.match(wizard.text, /玩家认证/);
  const result = await app.req('GET', '/servers/srv_test01/settings', cn);
  assert.equal(result.status, 200);
  assert.match(result.text, /lang="zh-CN"/);
  assert.match(result.text, /value="Dashboard"/);
  assert.match(result.text, /网络与端口/);
  assert.match(result.text, /额外 JVM 参数/);
  assert.match(result.text, /data-catalog-key="JVM_OPTS"/);
  assert.match(result.text, /自定义 Yggdrasil/);
  const en = await app.req('GET', '/servers/srv_test01/settings', { cookie: cookie + '; msm-language=en' });
  assert.match(en.text, /lang="en"/);
  assert.match(en.text, /Player authentication/);
  assert.doesNotMatch(en.text, /玩家认证/);
});

test('dynamic labels preserve version numbers, names, variable keys and English fallback', async () => {
  const source = fs.readFileSync('public/js/lib/i18n.js', 'utf8');
  const { t, message, buildLabel } = await import('data:text/javascript,' + encodeURIComponent(source));
  assert.equal(message('Creating {name}…', { name: 'Dashboard' }), 'Creating Dashboard…');
  globalThis.MSM_MESSAGES = require('../src/i18n/zh-CN.json');
  try {
    assert.equal(message('Creating {name}…', { name: 'Dashboard {name}' }), '正在创建 Dashboard {name}…');
    assert.equal(buildLabel('26.4.0.28-beta (beta)'), '26.4.0.28-beta (测试版)');
    assert.equal(t('Downloading image: 91%…'), '正在下载镜像 91%…');
    assert.equal(t('Duplicate variable: TEST_ENV'), '环境变量 TEST_ENV 重复。');
    assert.equal(
      t('Pulling image itzg/minecraft-server:latest (first time can take a few minutes)…'),
      '正在拉取镜像 itzg/minecraft-server:latest，首次拉取可能需要几分钟…'
    );
  } finally {
    delete globalThis.MSM_MESSAGES;
  }
});
