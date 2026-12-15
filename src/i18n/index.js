'use strict';

const zh = require('./zh-CN.json');
const settings = require('../services/settings');

function language(cookie = '') {
  const override = /(?:^|;\s*)msm-language=(zh-CN|en)(?:;|$)/.exec(cookie);
  if (override) return override[1];
  const fallback = process.env.MSM_LANGUAGE;
  if (['zh-CN', 'en'].includes(fallback)) return fallback;
  return settings.getCountry() === 'CN' ? 'zh-CN' : 'en';
}

function translate(value, lang) {
  if (lang !== 'zh-CN' || typeof value !== 'string') return value;
  const key = value.trim().replace(/\s+/g, ' ');
  return Object.hasOwn(zh, key) ? zh[key] : value;
}

// Translate only literal template text, before Handlebars inserts any server,
// player, command or log data. Attribute values used by application logic stay
// byte-for-byte identical. Keep isolated engine caches for the two languages.
function localizeTemplate(template, escape) {
  function literal(text) {
    const translated = translate(text, 'zh-CN');
    if (translated === text) return text;
    return text.match(/^\s*/)[0] + escape(translated) + text.match(/\s*$/)[0];
  }
  return template.replace(
    /<(script|style|textarea|code|pre)\b[^>]*>[\s\S]*?<\/\1>|\{\{\{?[\s\S]*?\}\}\}?|<(?:"[^"]*"|'[^']*'|[^'">])+>|[^<{]+|[<{]/gi,
    (token, protectedTag) => {
      if (protectedTag || token.startsWith('{')) return token;
      if (token.startsWith('<'))
        return token.replace(
          /(\s(?:aria-label|data-tip|data-label|title|placeholder)=")([^"{}]+)"/g,
          (_, start, text) => start + literal(text) + '"'
        );
      return literal(token);
    }
  );
}

function middleware(req, res, next) {
  const lang = language(req.headers.cookie);
  res.locals.uiLang = lang;
  res.locals.languageName = zh['Simplified Chinese'];
  res.locals.chinese = lang === 'zh-CN';
  res.locals.languagePreference =
    /(?:^|;\s*)msm-language=(zh-CN|en)(?:;|$)/.exec(req.headers.cookie || '')?.[1] || 'auto';
  next();
}

module.exports = { language, translate, localizeTemplate, middleware };
