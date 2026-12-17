/**
 * cosmetic_parser.js — shared parser/compiler for element-hiding rules.
 *
 * Filter lists mix network rules with cosmetic rules (`##`, `#@#`, `#?#`).
 * The browser's declarativeNetRequest engine only understands the network
 * half, so background.js uses this module to turn the element-hiding half of
 * the enabled lists into one scoped stylesheet per site.
 *
 * It has no browser dependencies and is shared by background.js and the
 * build-time generator (generate_cosmetic_data.js).
 */
(function (root) {
  'use strict';

  // Pseudo-classes and syntax that only AdGuard/uBlock's extended CSS engine
  // understands. A regular stylesheet would either ignore them or, worse,
  // reject the surrounding selector list, so those rules are dropped here.
  const UNSUPPORTED_SELECTOR_RE =
    /:(?:-abp-|contains(?:-v2)?|has-text|upward|xpath|nth-ancestor|matches-|style\b|remove(?:-attr|-class)?\b|watch-attr|min-text-length|others\b|if\b|if-not\b|shadow\b|properties\b|property\b|spath\b|videos\b|volume\b|misc\b|select\b)|\[-ext-|::content\b/i;

  // A few common social controls and consent bars are missing generic
  // element-hiding rules from the upstream lists. They are attached to the
  // list that owns that category, so they follow the same enable/disable
  // toggle as the upstream rules.
  const BUILTIN_COSMETIC_RULES = {
    // EasyList is on by default. NTV renders its bottom cookie bar with
    // Tailwind utility classes and reveals it client-side; target the fixed
    // wrapper through the stable inner class so no empty bar is left behind.
    'easylist': [
      ['ntv.com.tr', 0, 'div.fixed.bottom-0:has(.bar-inner)'],
      ['ntv.com.tr', 0, 'div.dyg-class:has(.bar-inner)'],
    ],
    'adguard-social-media': [
      ['', 0, 'a[href*="x.com/intent/follow"]'],
      ['', 0, 'a[href*="twitter.com/intent/follow"]'],
      ['', 0, '.twitter-follow-button'],
      ['', 0, 'iframe[src*="platform.twitter.com/widgets/follow"]'],
    ],
  };

  const domainCache = new Map();
  const wildcardCache = new Map();

  function hasBalancedSelector(selector) {
    let paren = 0;
    let bracket = 0;
    let quote = '';
    for (let i = 0; i < selector.length; i++) {
      const ch = selector[i];
      if (ch === '\\') {
        i++;
        if (i >= selector.length) return false;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '(') paren++;
      else if (ch === ')') {
        paren--;
        if (paren < 0) return false;
      } else if (ch === '[') bracket++;
      else if (ch === ']') {
        bracket--;
        if (bracket < 0) return false;
      }
    }
    return paren === 0 && bracket === 0 && quote === '';
  }

  function sanitizeCosmeticSelector(value) {
    const selector = String(value || '').trim();
    if (!selector) return '';
    if (selector.length > 2000) return '';
    if (/[\r\n\0{};]/.test(selector)) return '';
    if (/\/\*|\*\//.test(selector)) return '';
    if (selector[0] === '+' || selector[0] === '^' || selector[0] === '>' || selector[0] === '|') return '';
    if (selector.includes('::')) return '';
    if (/@(?:import|charset|media|supports|keyframes)\b/i.test(selector)) return '';
    if (UNSUPPORTED_SELECTOR_RE.test(selector)) return '';
    if (!hasBalancedSelector(selector)) return '';
    return selector;
  }

  // Kinds: 0 = hide, 1 = exception.
  // AdGuard `#$#` CSS injection rules are intentionally ignored: they could
  // not be scoped to the ad-blocking on/off toggle and are mostly anti-adblock
  // workarounds rather than element hiding.
  function parseCosmeticFilterText(text) {
    const rules = [];
    const seen = new Set();
    const lines = String(text || '').split(/\r?\n/);

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line[0] === '!' || line[0] === '[') continue;
      if (line.indexOf('#') === -1) continue;

      const match = line.match(/^([^#]*?)(#@\?#|#@#|#\?#|##)(.*)$/);
      if (!match) continue;

      const domains = match[1].trim();
      const separator = match[2];
      const body = match[3];
      // Cosmetic domain lists never contain whitespace or paths. A line that
      // does is some other extended syntax that happens to contain '#'.
      if (domains && /[\s/]/.test(domains)) continue;

      const selector = sanitizeCosmeticSelector(body);
      if (!selector) continue;

      const kind = separator === '#@#' || separator === '#@?#' ? 1 : 0;
      const rule = [domains, kind, selector];
      const key = `${rule[0]}\u0001${rule[1]}\u0001${rule[2]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rules.push(rule);
    }

    return rules;
  }

  function normalizeCosmeticHost(value) {
    return String(value || '').trim().toLowerCase().replace(/\.$/, '');
  }

  function toAsciiDomain(value) {
    const token = String(value || '').trim().toLowerCase().replace(/^\./, '');
    if (!token) return '';
    if (domainCache.has(token)) return domainCache.get(token);
    let ascii = token;
    try {
      ascii = new URL(`http://${token}`).hostname.toLowerCase();
    } catch (e) {
      ascii = token;
    }
    if (domainCache.size < 20000) domainCache.set(token, ascii);
    return ascii;
  }

  function cosmeticDomainTokenMatches(token, host) {
    if (!token) return false;
    if (token === '*') return true;

    if (!token.includes('*')) {
      const normalized = toAsciiDomain(token);
      return host === normalized || host.endsWith(`.${normalized}`);
    }

    // Wildcards such as `example.*` or `*.example.com`. Check the host and
    // each parent suffix so `example.*` also covers `www.example.com`.
    let pattern = wildcardCache.get(token);
    if (!pattern) {
      const escaped = token
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '[^.]*');
      try {
        pattern = new RegExp(`^${escaped}$`);
      } catch (e) {
        return false;
      }
      if (wildcardCache.size < 10000) wildcardCache.set(token, pattern);
    }
    let candidate = host;
    while (candidate) {
      if (pattern.test(candidate)) return true;
      const dot = candidate.indexOf('.');
      if (dot === -1) break;
      candidate = candidate.slice(dot + 1);
    }
    return false;
  }

  function cosmeticDomainsMatch(rawDomains, rawHost) {
    const host = normalizeCosmeticHost(rawHost);
    if (!host) return false;
    const domainList = String(rawDomains || '').trim();
    if (!domainList) return true;

    let positiveCount = 0;
    let positiveMatched = false;
    for (const rawToken of domainList.split(',')) {
      let token = rawToken.trim().toLowerCase();
      if (!token) continue;
      const negated = token[0] === '~' || token[0] === '!';
      if (negated) token = token.slice(1);
      if (!token) continue;
      const matches = cosmeticDomainTokenMatches(token, host);
      if (negated) {
        if (matches) return false;
      } else {
        positiveCount++;
        if (matches) positiveMatched = true;
      }
    }
    if (positiveCount === 0) return true;
    return positiveMatched;
  }

  const CHUNK_MAX_SELECTORS = 400;
  const CHUNK_MAX_CHARS = 32000;

  /**
   * Compile the cosmetic rules of all active lists for one hostname.
   * `ruleSets` is an array of rule arrays, as returned by parseCosmeticFilterText.
   * `scopeSelector` prefixes every rule; background.js passes a host-scoped
   * selector so stale stylesheets from an SPA navigation stay inert.
   */
  function compileCosmeticCss(ruleSets, rawHost, scopeSelector) {
    const host = normalizeCosmeticHost(rawHost);
    const scope = scopeSelector || 'html:not(.dh-adblock-off)';
    const hideSet = new Set();
    const exceptSet = new Set();

    if (host && Array.isArray(ruleSets)) {
      for (const rules of ruleSets) {
        if (!Array.isArray(rules)) continue;
        for (let i = 0; i < rules.length; i++) {
          const rule = rules[i];
          if (!rule || rule.length < 3) continue;
          const domains = rule[0];
          if (domains && !cosmeticDomainsMatch(domains, host)) continue;
          const kind = rule[1];
          const body = rule[2];
          if (kind === 0) hideSet.add(body);
          else if (kind === 1) exceptSet.add(body);
        }
      }
    }

    for (const selector of exceptSet) hideSet.delete(selector);

    let css = '';
    const selectors = Array.from(hideSet);
    let chunk = [];
    let chars = 0;
    const flush = () => {
      if (chunk.length === 0) return;
      css += `${scope} :is(${chunk.join(',')}){display:none !important}\n`;
      chunk = [];
      chars = 0;
    };
    for (const selector of selectors) {
      if (!selector || selector.length > CHUNK_MAX_CHARS) continue;
      if (chunk.length >= CHUNK_MAX_SELECTORS || chars + selector.length + 1 > CHUNK_MAX_CHARS) {
        flush();
      }
      chunk.push(selector);
      chars += selector.length + 1;
    }
    flush();

    return { css, selectorCount: selectors.length };
  }

  function getBuiltinCosmeticRules(listId) {
    const rules = BUILTIN_COSMETIC_RULES[String(listId || '')];
    return Array.isArray(rules) ? rules : [];
  }

  const api = {
    parseCosmeticFilterText,
    getBuiltinCosmeticRules,
    cosmeticDomainsMatch,
    compileCosmeticCss,
    sanitizeCosmeticSelector,
    hasBalancedSelector,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ODAK_COSMETIC_PARSER = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
