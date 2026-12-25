/**
 * background.js — Service Worker (Chrome/Edge) & Background Script (Firefox)
 * Handles storage operations for hidden elements, relayed from content scripts.
 */

const _browser = typeof browser !== 'undefined' ? browser : chrome;

// Chrome MV3 service worker loads the shared cosmetic parser with
// importScripts. Firefox MV2 lists cosmetic_parser.js before this file in
// manifest.firefox.json's background.scripts.
if (typeof importScripts === 'function' && typeof globalThis.ODAK_COSMETIC_PARSER === 'undefined') {
  try {
    importScripts('cosmetic_parser.js');
  } catch (e) {}
}

// ── Pick-mode state per tab ──────────────────────────────────────────────────
// Prefer storage.session (Chrome MV3 / Firefox 115+) — fallback to storage.local.
// Resolve through `_browser` rather than probing `chrome` first: in Firefox both
// namespaces exist, but `chrome.*` is callback-only, so `chrome.storage.session
// .get()` returns undefined and the promise chain below would throw. `_browser`
// points at the promise-based `browser` namespace on Firefox and at `chrome` on
// Chrome, where MV3 storage methods return promises.
const _sessionStorage = _browser.storage?.session || _browser.storage.local;

async function getPickMode(tabId) {
  const key = `pickMode_${tabId}`;
  try {
    const result = await _sessionStorage.get(key);
    return result?.[key] || false;
  } catch (e) {
    return false;
  }
}

async function setPickMode(tabId, active) {
  const key = `pickMode_${tabId}`;
  try {
    await _sessionStorage.set({ [key]: active });
  } catch (e) {}
}

// ── Ad blocking ─────────────────────────────────────────────────────────────
// The heavy lifting happens inside the browser's declarativeNetRequest engine.
// This worker only mirrors the setting into the enabled ruleset and maintains
// one allow rule per site the user has paused — nothing runs per request.
const ADBLOCK_KEY = 'dh_adBlocking';
const ADBLOCK_PAUSED_KEY = 'dh_adBlockSites';
const ADBLOCK_TRUSTED_KEY = 'dh_trustedSitesEnabled';
const ADBLOCK_FILTERS_KEY = 'dh_filterLists';
const ADBLOCK_REMOTE_META_KEY = 'dh_remoteFilterMeta';
const ADBLOCK_REMOTE_RULES_PREFIX = 'dh_remoteFilterRules_';
const ADBLOCK_REMOTE_TTL_MS = 24 * 60 * 60 * 1000;
// Bump when the remote-list parser learns new syntax so cached conversions are
// rebuilt instead of being reused for a full TTL.
const ADBLOCK_REMOTE_PARSER_VERSION = 4;
const ADBLOCK_ALLOW_RULE_BASE = 10000;
const ADBLOCK_MAX_PAUSED_SITES = 100;
const ADBLOCK_REMOTE_RULE_BASE = 20000;
// Toolbar artwork. The paused variant is the gray icon with a pause glyph; it
// is shown whenever ad blocking is off globally or this site is trusted.
const ACTION_ICON_ON = {
  16: 'icons/icon-16.png',
  48: 'icons/icon-48.png',
  128: 'icons/icon-128.png',
};
const ACTION_ICON_OFF = {
  16: 'icons/icon-paused-16.png',
  32: 'icons/icon-paused-32.png',
  48: 'icons/icon-paused-48.png',
  128: 'icons/icon-paused-128.png',
};
// Local filter copies. Lists that ship a local file treat that copy as the
// source of truth — the remote URL is only polled to notice upstream changes.
// The local copy is what actually feeds the DNR conversion, so no ad-blocking
// request ever depends on a remote connection for content that has already been
// downloaded.
const ADBLOCK_LOCAL_TEXT_PREFIX = 'dh_localFilterText_';
const ADBLOCK_COSMETIC_DATA_FILE = 'rules/cosmetic-data.json';
const ADBLOCK_COSMETIC_RULES_PREFIX = 'dh_cosmeticRules_';
const ADBLOCK_COSMETIC_RULES_INDEX_KEY = 'dh_cosmeticRulesIndex';
const COSMETIC_CSS_CACHE_LIMIT = 16;
const ADBLOCK_REMOTE_UPDATE_CHECK_KEY = 'dh_remoteUpdateCheckAt';
const ADBLOCK_AUTO_UPDATE_INTERVAL_KEY = 'dh_autoUpdateInterval';
const CONTEXT_MENU_KEY = 'dh_contextMenu';
const MAIL_TRACKING_LIST_ID = 'adguard-mail-tracking-protection';
// How often the automatic update check runs when the user has not refreshed
// manually. Matches the remote rules cache TTL.
const ADBLOCK_UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

// Used only when rules/lists.json cannot be read. The catalogue is the source
// of truth: it carries the core lists plus the 38 regional rulesets.
const ADBLOCK_FALLBACK_LISTS = [
  { id: 'ads', defaultEnabled: true, autoLangs: [], remoteUrl: null },
  { id: 'privacy', defaultEnabled: true, autoLangs: [], remoteUrl: 'https://easylist.to/easylist/easyprivacy.txt' },
  { id: 'mobile', defaultEnabled: true, autoLangs: [], remoteUrl: null },
];

const STATS_KEY = 'dh_stats';
const STATS_VERSION = 2;
const STATS_MAX_DAYS = 400;

let adBlockListsPromise = null;
let mailTrackerMatcherCache = null;

function loadAdBlockLists() {
  if (adBlockListsPromise) return adBlockListsPromise;

  adBlockListsPromise = (async () => {
    try {
      const response = await fetch(_browser.runtime.getURL('rules/lists.json'));
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (!Array.isArray(data.lists) || data.lists.length === 0) {
        throw new Error('Invalid list catalogue');
      }
      return data.lists
        .filter(list => list && typeof list.id === 'string')
        .map(list => ({
          id: list.id,
          defaultEnabled: list.defaultEnabled === true,
          autoLangs: Array.isArray(list.autoLangs) ? list.autoLangs : [],
          remoteUrl: typeof list.remoteUrl === 'string' && list.remoteUrl ? list.remoteUrl : null,
          // Lists that ship a bundled copy keep it as their local source; the
          // remote URL is only polled for changes. Dropping this field made the
          // whole local-copy path unreachable, so every check re-downloaded the
          // list while the update check skipped it entirely.
          localFile: typeof list.localFile === 'string' && list.localFile ? list.localFile : null,
          // Privacy-sensitive lists opt out of background polling entirely:
          // the bundled copy is used until the user presses Refresh.
          manualUpdateOnly: list.manualUpdateOnly === true,
          // Optional HTTP validator generated at build time so even the first
          // manual refresh can be a conditional request.
          seedEtag: typeof list.seedEtag === 'string' && list.seedEtag ? list.seedEtag : null,
          // Curated hosts merged into an upstream list (for example the risky
          // ad hosts combined with the AdGuard Popups filter).
          extraHosts: Array.isArray(list.extraHosts)
            ? list.extraHosts.filter(host => typeof host === 'string' && host)
            : [],
        }));
    } catch (e) {
      return ADBLOCK_FALLBACK_LISTS;
    }
  })();

  return adBlockListsPromise;
}

function getUiLanguage() {
  try {
    return String(_browser.i18n.getUILanguage() || '').toLowerCase().split(/[-_]/)[0];
  } catch (e) {
    return '';
  }
}

function normalizeHost(host) {
  return String(host || '').trim().toLowerCase().replace(/^www\./, '');
}

function normalizePausedSites(list) {
  if (!Array.isArray(list)) return [];
  const sites = [];
  for (const value of list) {
    const host = normalizeHost(value);
    if (!host || sites.includes(host)) continue;
    sites.push(host);
    if (sites.length >= ADBLOCK_MAX_PAUSED_SITES) break;
  }
  return sites;
}

function hostMatchesSite(host, site) {
  return host === site || host.endsWith(`.${site}`);
}

async function isProtectionOffForUrl(url) {
  const data = await _browser.storage.local
    .get([ADBLOCK_KEY, ADBLOCK_PAUSED_KEY, ADBLOCK_TRUSTED_KEY])
    .catch(() => ({}));
  if (data[ADBLOCK_KEY] === false) return true;
  if (data[ADBLOCK_TRUSTED_KEY] === false) return false;

  let host = '';
  try {
    host = normalizeHost(new URL(url).hostname);
  } catch (e) {
    host = '';
  }
  if (!host) return false;
  return normalizePausedSites(data[ADBLOCK_PAUSED_KEY])
    .some(site => hostMatchesSite(host, site));
}

// chrome.action.* failures (for example a tab that closes between a
// tabs.onUpdated event and the icon update) are reported through
// runtime.lastError instead of rejecting the returned promise, so an awaited
// try/catch does not silence them. Pass a callback that reads the error, and
// still handle the promise form used by Firefox.
function updateActionApi(method, details) {
  const actionApi = _browser.action || _browser.browserAction;
  const fn = actionApi && actionApi[method];
  if (typeof fn !== 'function') return Promise.resolve();

  return new Promise(resolve => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      const result = fn.call(actionApi, details, () => {
        void _browser.runtime.lastError;
        done();
      });
      if (result && typeof result.then === 'function') result.then(done, done);
    } catch (e) {
      done();
    }
  });
}

// Keeps the toolbar icon honest per tab: gray with a pause glyph while the
// site is trusted (or blocking is off), the normal purple icon otherwise.
async function refreshActionIcon(tabId, url) {
  if (!tabId) return;

  const off = await isProtectionOffForUrl(url);
  await updateActionApi('setIcon', { tabId, path: off ? ACTION_ICON_OFF : ACTION_ICON_ON });
  await updateActionApi('setBadgeBackgroundColor', { tabId, color: off ? '#8e8e93' : '#9333ea' });
}

async function refreshAllActionIcons() {
  const tabs = await _browser.tabs.query({}).catch(() => []);
  await Promise.all(
    tabs
      .filter(tab => tab && tab.id != null)
      .map(tab => refreshActionIcon(tab.id, tab.url))
  );
}

// ── Right-click menu ────────────────────────────────────────────────────────
// A small ODAK submenu mirrors the toolbar controls: pause the current site,
// start Pick Mode, or switch the global protection. Labels and item visibility
// follow the active tab and storage, so the menu is rebuilt whenever either
// changes. Rebuilding (instead of updating ids one by one) also keeps the
// per-site item hidden while global protection is paused.
const CONTEXT_MENU_ROOT_ID = 'odak-context-root';
const CONTEXT_MENU_SITE_ID = 'odak-context-site';
const CONTEXT_MENU_HIDE_ID = 'odak-context-hide';
const CONTEXT_MENU_PROTECTION_ID = 'odak-context-protection';
const CONTEXT_MENU_SEPARATOR_ID = 'odak-context-separator';
const CONTEXT_MENU_SETTINGS_ID = 'odak-context-settings';
const CONTEXT_MENU_CONTEXTS = ['page', 'selection', 'link', 'image', 'video', 'audio', 'editable', 'frame'];
// Firefox MV2 with the "menus" permission exposes browser.menus only, while
// Chrome/Edge MV3 with "contextMenus" expose chrome.contextMenus. Firefox does
// not alias the two namespaces, so resolve whichever one the build grants.
const _menus = _browser.menus || _browser.contextMenus;

let contextMenuRefreshQueue = Promise.resolve();

function contextMessage(key, fallback) {
  try {
    return _browser.i18n.getMessage(key) || fallback;
  } catch (e) {
    return fallback;
  }
}

function contextMenuHost(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return normalizeHost(parsed.hostname);
  } catch (e) {
    return '';
  }
}

// Right-click menus are a desktop-only affordance: touch browsers have no
// right-click, and Firefox for Android opens extension pages full-width.
// Resolve the platform once so every menu refresh can bail out cheaply.
let mobilePlatformPromise = null;
function isMobilePlatform() {
  if (!mobilePlatformPromise) {
    mobilePlatformPromise = (async () => {
      try {
        if (typeof _browser.runtime.getPlatformInfo === 'function') {
          const info = await _browser.runtime.getPlatformInfo();
          if (info && typeof info.os === 'string') return info.os === 'android';
        }
      } catch (e) {}
      try {
        return /Android/i.test(navigator.userAgent || '');
      } catch (e) {
        return false;
      }
    })();
  }
  return mobilePlatformPromise;
}

async function getActiveTab() {
  try {
    const tabs = await _browser.tabs.query({ active: true, currentWindow: true });
    return tabs && tabs[0] ? tabs[0] : null;
  } catch (e) {
    return null;
  }
}

function createContextMenuItem(props) {
  try {
    _menus.create(props, () => {
      // Reading lastError keeps Chrome from logging duplicate-id errors.
      void _browser.runtime.lastError;
    });
  } catch (e) {}
}

function removeAllContextMenus() {
  const api = _menus;
  if (!api || typeof api.removeAll !== 'function') return Promise.resolve();
  return new Promise(resolve => {
    try {
      const result = api.removeAll(() => {
        void _browser.runtime.lastError;
        resolve();
      });
      if (result && typeof result.then === 'function') result.then(resolve, resolve);
    } catch (e) {
      resolve();
    }
  });
}

async function refreshContextMenus() {
  if (!_menus || typeof _menus.create !== 'function') return;

  await removeAllContextMenus();
  if (await isMobilePlatform()) return;

  const [stored, tab] = await Promise.all([
    _browser.storage.local
      .get([CONTEXT_MENU_KEY, ADBLOCK_KEY, ADBLOCK_PAUSED_KEY, ADBLOCK_TRUSTED_KEY])
      .catch(() => ({})),
    getActiveTab(),
  ]);

  if (stored[CONTEXT_MENU_KEY] === false) return;

  const protectionEnabled = stored[ADBLOCK_KEY] !== false;
  const trustedEnabled = stored[ADBLOCK_TRUSTED_KEY] !== false;
  const host = contextMenuHost(tab && tab.url);
  const sitePaused = Boolean(host) && normalizePausedSites(stored[ADBLOCK_PAUSED_KEY])
    .some(site => hostMatchesSite(host, site));

  createContextMenuItem({
    id: CONTEXT_MENU_ROOT_ID,
    title: contextMessage('contextMenuRoot', 'ODAK'),
    contexts: CONTEXT_MENU_CONTEXTS,
  });

  // While the whole engine is paused a per-site toggle could not do anything,
  // so that entry is hidden and only the resume action is offered.
  if (protectionEnabled && host) {
    createContextMenuItem({
      id: CONTEXT_MENU_SITE_ID,
      parentId: CONTEXT_MENU_ROOT_ID,
      title: !trustedEnabled
        ? contextMessage('adblockTrustedEnable', 'Enable trusted sites')
        : sitePaused
          ? contextMessage('contextMenuResumeSite', 'Enable on this site')
          : contextMessage('contextMenuPauseSite', 'Pause on this site'),
      contexts: CONTEXT_MENU_CONTEXTS,
    });
  }

  createContextMenuItem({
    id: CONTEXT_MENU_HIDE_ID,
    parentId: CONTEXT_MENU_ROOT_ID,
    title: contextMessage('contextMenuHideAds', 'Hide ads manually'),
    contexts: CONTEXT_MENU_CONTEXTS,
  });

  createContextMenuItem({
    id: CONTEXT_MENU_PROTECTION_ID,
    parentId: CONTEXT_MENU_ROOT_ID,
    title: protectionEnabled
      ? contextMessage('contextMenuPauseProtection', 'Pause ODAK protection')
      : contextMessage('contextMenuResumeProtection', 'Resume ODAK protection'),
    contexts: CONTEXT_MENU_CONTEXTS,
  });

  createContextMenuItem({
    id: CONTEXT_MENU_SEPARATOR_ID,
    parentId: CONTEXT_MENU_ROOT_ID,
    type: 'separator',
    contexts: CONTEXT_MENU_CONTEXTS,
  });

  createContextMenuItem({
    id: CONTEXT_MENU_SETTINGS_ID,
    parentId: CONTEXT_MENU_ROOT_ID,
    title: contextMessage('contextMenuSettings', 'ODAK Settings'),
    contexts: CONTEXT_MENU_CONTEXTS,
  });
}

async function openOdakSettings() {
  try {
    if (typeof _browser.runtime.openOptionsPage === 'function') {
      await _browser.runtime.openOptionsPage();
      return;
    }
  } catch (e) {}
  try {
    await _browser.tabs.create({ url: _browser.runtime.getURL('panel/panel.html') });
  } catch (e) {}
}

function scheduleContextMenuRefresh() {
  contextMenuRefreshQueue = contextMenuRefreshQueue
    .then(refreshContextMenus)
    .catch(() => {});
  return contextMenuRefreshQueue;
}

async function toggleContextMenuSite(tab) {
  const host = contextMenuHost(tab && tab.url);
  if (!host) return;

  const stored = await _browser.storage.local
    .get([ADBLOCK_PAUSED_KEY, ADBLOCK_TRUSTED_KEY])
    .catch(() => ({}));

  // Same escape hatch as the popup: with trusted sites switched off the entry
  // turns them back on instead of silently doing nothing.
  if (stored[ADBLOCK_TRUSTED_KEY] === false) {
    await _browser.storage.local.set({ [ADBLOCK_TRUSTED_KEY]: true }).catch(() => {});
    return;
  }

  let pausedSites = normalizePausedSites(stored[ADBLOCK_PAUSED_KEY]);
  if (pausedSites.some(site => hostMatchesSite(host, site))) {
    pausedSites = pausedSites.filter(site => !hostMatchesSite(host, site));
  } else {
    pausedSites = [...pausedSites.filter(site => site !== host), host].slice(-ADBLOCK_MAX_PAUSED_SITES);
  }
  await _browser.storage.local.set({ [ADBLOCK_PAUSED_KEY]: pausedSites }).catch(() => {});
}

async function toggleContextMenuProtection() {
  const stored = await _browser.storage.local.get(ADBLOCK_KEY).catch(() => ({}));
  const next = stored[ADBLOCK_KEY] === false;
  await _browser.storage.local.set({ [ADBLOCK_KEY]: next }).catch(() => {});
}

async function startPickModeForTab(tab) {
  if (!tab || tab.id == null || !isInjectableTab(tab)) return;
  const ready = await ensureContentScript(tab.id);
  if (!ready) return;
  await setPickMode(tab.id, true);
  try {
    await _browser.tabs.sendMessage(tab.id, { action: 'setPickMode', active: true });
  } catch (e) {
    await delay(150);
    try {
      await _browser.tabs.sendMessage(tab.id, { action: 'setPickMode', active: true });
    } catch (e2) {}
  }
}

if (_menus && _menus.onClicked) {
  _menus.onClicked.addListener((info, tab) => {
    (async () => {
      const targetTab = tab && tab.url ? tab : await getActiveTab();
      if (info.menuItemId === CONTEXT_MENU_SITE_ID) {
        await toggleContextMenuSite(targetTab);
      } else if (info.menuItemId === CONTEXT_MENU_HIDE_ID) {
        await startPickModeForTab(targetTab);
      } else if (info.menuItemId === CONTEXT_MENU_PROTECTION_ID) {
        await toggleContextMenuProtection();
      } else if (info.menuItemId === CONTEXT_MENU_SETTINGS_ID) {
        await openOdakSettings();
      }
    })().catch(() => {});
  });
}

scheduleContextMenuRefresh();

async function resolveFilterLists(saved) {
  const lists = await loadAdBlockLists();
  const map = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  const language = getUiLanguage();
  const resolved = {};

  for (const list of lists) {
    if (typeof map[list.id] === 'boolean') {
      resolved[list.id] = map[list.id];
    } else {
      // Regional lists are off unless they match the browser's UI language;
      // an explicit choice in the panel always wins.
      resolved[list.id] = list.defaultEnabled ||
        (language !== '' && list.autoLangs.includes(language));
    }
  }

  return resolved;
}

async function getAdBlockState() {
  const data = await _browser.storage.local
    .get([ADBLOCK_KEY, ADBLOCK_PAUSED_KEY, ADBLOCK_TRUSTED_KEY, ADBLOCK_FILTERS_KEY])
    .catch(() => ({}));
  return {
    enabled: data[ADBLOCK_KEY] !== false,
    trustedEnabled: data[ADBLOCK_TRUSTED_KEY] !== false,
    pausedSites: normalizePausedSites(data[ADBLOCK_PAUSED_KEY]),
    filters: await resolveFilterLists(data[ADBLOCK_FILTERS_KEY]),
  };
}

// ── Remote ABP filter parser (EasyList) ─────────────────────────────────────
const REMOTE_ALL_TYPES = [
  'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'media', 'websocket', 'other',
];

// URL parameter cleanup runs on navigations too: the address bar, history and
// shared links are exactly where tracking parameters matter most. WebSocket
// handshakes are left alone because rewriting their URL breaks the upgrade.
const REMOTE_CLEANUP_TYPES = [
  'main_frame',
  ...REMOTE_ALL_TYPES.filter(type => type !== 'websocket'),
];

// The most common tracking parameters are copied into every exact cleanup
// rule. Whichever overlapping rule DNR picks, these are removed; scoped rules
// keep their own parameters as well.
const HOT_CLEANUP_PARAMS = [
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'utm_id', 'fbclid', 'gclid', 'gclsrc', 'dclid', 'msclkid', 'twclid',
  'ttclid', 'yclid', 'ysclid', '_ga', '_gl', 'mc_eid', 'mc_cid', 'mkt_tok',
  'irclickid', 'srsltid', 'wickedid', 'epik', 'sc_cid',
];

const REMOTE_TYPE_MAP = {
  image: 'image',
  media: 'media',
  script: 'script',
  stylesheet: 'stylesheet',
  css: 'stylesheet',
  object: 'object',
  'object-subrequest': 'object',
  xmlhttprequest: 'xmlhttprequest',
  xhr: 'xmlhttprequest',
  subdocument: 'sub_frame',
  frame: 'sub_frame',
  font: 'font',
  websocket: 'websocket',
  ping: 'ping',
  beacon: 'ping',
  other: 'other',
};

// `document` and `denyallow` are parsed explicitly: they matter for
// $removeparam rules (main-frame cleanup and per-domain exclusions). For
// ordinary blocking rules convertRemoteLine keeps the old behaviour of
// ignoring lines that use them.
const REMOTE_SKIP_OPTIONS = new Set([
  'redirect', 'redirect-rule', 'csp', 'replace', 'rewrite',
  'empty', 'mp4', 'inline-script', 'inline-font', 'webrtc', 'cookie',
  'permissions', 'urltransform', 'method', 'header', 'badfilter',
  'generichide', 'elemhide', 'specifichide', 'genericblock',
  'popup', 'popunder', 'match-case', 'sitekey', 'to',
  'from',
]);

const REMOTE_HOST_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;
const REMOTE_DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const REMOTE_ASCII_RE = /^[\x20-\x7e]+$/;
const REMOTE_DOMAINS_PER_RULE = 200;

function toAsciiHost(value) {
  const host = String(value || '').trim().toLowerCase();
  if (!host) return null;
  if (REMOTE_DOMAIN_RE.test(host)) return host;
  try {
    const ascii = new URL(`http://${host}`).hostname;
    if (ascii && REMOTE_DOMAIN_RE.test(ascii)) return ascii;
  } catch (e) {}
  return null;
}

function cleanRemoteDomains(values) {
  const result = [];
  for (const value of values) {
    const ascii = toAsciiHost(value.replace(/^\*\./, ''));
    if (ascii && !result.includes(ascii)) result.push(ascii);
  }
  return result;
}

// ABP escapes commas inside option values (`\,`), so a plain split(',') cuts
// regex-based $removeparam values in half.
function splitRemoteOptions(raw) {
  const parts = [];
  let current = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === ',' && raw[i - 1] !== '\\') {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

function parseRemoveParamValue(value) {
  const raw = String(value || '');
  if (!raw) return { kind: 'all' };
  if (raw.startsWith('~') && raw.length > 1) {
    return { kind: 'except', spec: parseRemoveParamValue(raw.slice(1)) };
  }
  if (raw.length > 2 && raw.startsWith('/') && raw.endsWith('/')) {
    return { kind: 'regex', source: raw.slice(1, -1) };
  }
  return { kind: 'exact', name: raw };
}

function parseRemoteOptions(raw) {
  const opts = {
    types: [],
    negTypes: [],
    initiators: [],
    excludedInitiators: [],
    denyallow: [],
    removeParams: [],
    thirdParty: false,
    firstParty: false,
    important: false,
    document: false,
  };
  if (!raw) return opts;

  for (const piece of splitRemoteOptions(raw)) {
    if (!piece) return null;
    let name = piece;
    let neg = false;
    if (name.startsWith('~')) {
      neg = true;
      name = name.slice(1);
    }
    const eq = name.indexOf('=');
    const key = (eq === -1 ? name : name.slice(0, eq)).toLowerCase();
    const value = eq === -1 ? '' : name.slice(eq + 1);

    if (key === 'third-party' || key === '3p') {
      if (neg) opts.firstParty = true;
      else opts.thirdParty = true;
      continue;
    }
    if (key === 'first-party' || key === '1p') {
      if (neg) opts.thirdParty = true;
      else opts.firstParty = true;
      continue;
    }
    if (key === 'domain') {
      for (const domain of value.split('|')) {
        if (!domain) continue;
        if (domain.startsWith('~')) opts.excludedInitiators.push(domain.slice(1));
        else opts.initiators.push(domain);
      }
      continue;
    }
    if (key === 'important') {
      opts.important = true;
      continue;
    }
    // AdGuard's `$all` simply means "every resource type". Leaving
    // `resourceTypes` unset gives the same behaviour in DNR, so it is a no-op
    // rather than an unsupported option.
    if (key === 'all') {
      if (neg) return null;
      continue;
    }
    // $removeparam is a modifier: the rule rewrites the URL instead of
    // blocking it. Keep every spec so the DNR/MV2 builders can turn exact
    // names into queryTransform rules and regex values into regex redirects.
    if (key === 'removeparam') {
      if (!neg) opts.removeParams.push(parseRemoveParamValue(value));
      continue;
    }
    // denyallow excludes requests to the listed domains from the rule. It is
    // the MV3-friendly replacement for `@@...$removeparam` exceptions.
    if (key === 'denyallow') {
      for (const domain of value.split('|')) {
        if (domain) opts.denyallow.push(domain);
      }
      continue;
    }
    if (key === 'document' || key === 'doc') {
      if (!neg) opts.document = true;
      continue;
    }
    if (REMOTE_SKIP_OPTIONS.has(key)) return null;
    if (REMOTE_TYPE_MAP[key]) {
      if (neg) opts.negTypes.push(REMOTE_TYPE_MAP[key]);
      else opts.types.push(REMOTE_TYPE_MAP[key]);
      continue;
    }
    return null;
  }

  return opts;
}

function remoteConditionForPattern(pattern, bareHost, cleanup) {
  const condition = {};
  const bareHostPattern = cleanup && !bareHost && REMOTE_HOST_RE.test(pattern) && pattern.includes('.');
  const effectivePattern = bareHost || bareHostPattern ? `||${pattern}^` : pattern;

  const exactHost = effectivePattern.match(/^\|\|([^/*|^]+)\^$/);
  if (exactHost) {
    const ascii = toAsciiHost(exactHost[1]);
    if (ascii) condition.requestDomains = [ascii];
  }

  if (!condition.requestDomains) {
    if (!effectivePattern) {
      // A generic cleanup rule still needs a matcher for the MV2 engine;
      // DNR treats "*" as "every URL" and ignores no-op redirects.
      if (cleanup) condition.urlFilter = '*';
    } else if (effectivePattern === '*') {
      // A bare "*" pattern would match every request - skip ordinary block
      // rules for safety, but it is the normal form of a generic cleanup rule.
      if (!cleanup) return null;
      condition.urlFilter = '*';
    } else {
      if (!REMOTE_ASCII_RE.test(effectivePattern)) return null;
      if (effectivePattern.startsWith('||*')) return null;
      if (effectivePattern.indexOf('||', 2) !== -1) return null;
      if (effectivePattern.length > 200) return null;
      condition.urlFilter = effectivePattern;
    }
  }

  return { condition, effectivePattern };
}

function convertRemoteLine(line, isException, bareHost) {
  let body = isException ? line.slice(2) : line;
  body = body.trim();
  if (!body) return null;
  if (body.startsWith('/') && body.endsWith('/')) return null;
  if (body.includes('##') || body.includes('#@#') || body.includes('#$#') || body.includes('#%#') || body.includes('#?#')) return null;

  let pattern = body;
  let optionsRaw = '';
  const dollar = body.lastIndexOf('$');
  if (dollar !== -1) {
    pattern = body.slice(0, dollar);
    optionsRaw = body.slice(dollar + 1);
  }
  if (/[\s\x00-\x1f]/.test(pattern)) return null;

  const opts = parseRemoteOptions(optionsRaw);
  if (!opts) return null;
  const hasRemoveParam = opts.removeParams.length > 0;

  // Blocking rules keep their previous behaviour: document/denyallow-scoped
  // lines were skipped before and are still skipped. Cleanup rules handle both.
  if (!hasRemoveParam && (opts.document || opts.denyallow.length > 0)) return null;
  if (!pattern && !hasRemoveParam) return null;

  const built = remoteConditionForPattern(pattern, bareHost, hasRemoveParam);
  if (!built) return null;
  const { condition, effectivePattern } = built;

  if (opts.thirdParty && !opts.firstParty) condition.domainType = 'thirdParty';
  if (opts.firstParty && !opts.thirdParty) condition.domainType = 'firstParty';

  const initiators = cleanRemoteDomains(opts.initiators);
  const excluded = cleanRemoteDomains(opts.excludedInitiators);
  if (initiators.length) condition.initiatorDomains = initiators;
  if (excluded.length) condition.excludedInitiatorDomains = excluded;
  if (opts.initiators.length && initiators.length === 0) return null;
  if (opts.excludedInitiators.length && excluded.length === 0) return null;

  if (hasRemoveParam) {
    const denied = cleanRemoteDomains(opts.denyallow);
    if (denied.length) condition.excludedRequestDomains = denied;

    const types = new Set(opts.types);
    if (opts.document) types.add('main_frame');
    if (types.size) {
      condition.resourceTypes = [...types];
    } else if (opts.negTypes.length) {
      condition.resourceTypes = REMOTE_CLEANUP_TYPES.filter(type => !opts.negTypes.includes(type));
    } else {
      condition.resourceTypes = [...REMOTE_CLEANUP_TYPES];
    }
    if (condition.resourceTypes.length === 0) return null;

    return {
      kind: isException ? 'removeparam-exception' : 'removeparam',
      condition,
      removeParams: opts.removeParams,
      pattern: effectivePattern,
    };
  }

  if (opts.types.length) {
    condition.resourceTypes = [...new Set(opts.types)];
  } else if (opts.negTypes.length) {
    condition.resourceTypes = REMOTE_ALL_TYPES.filter(type => !opts.negTypes.includes(type));
    if (condition.resourceTypes.length === 0) return null;
  }

  return {
    kind: 'network',
    priority: isException ? 3 : opts.important ? 4 : 1,
    action: { type: isException ? 'allow' : 'block' },
    condition,
  };
}

// AdGuard filter lists carry a tiny preprocessor syntax (!#if / !#else /
// !#endif). The raw URL Tracking filter relies on it to swap plain
// $removeparam rules for $denyallow-scoped ones on extensions. Our engine
// supports denyallow and DNR-style redirects, so it is treated like a modern
// extension build on every browser.
function filterDirectiveContext() {
  const isFirefox = typeof _browser.runtime?.getBrowserInfo === 'function';
  return {
    adguard_ext_chromium_mv3: true,
    ext_ublock: true,
    adguard_ext_chromium: !isFirefox,
    adguard_ext_firefox: isFirefox,
    adguard_ext_opera: false,
    adguard: false,
    ext_ubol: false,
    env_chromium: !isFirefox,
    env_firefox: isFirefox,
    env_mobile: false,
    env_safari: false,
    cap_html_filtering: false,
    cap_ipaddress: false,
    adguard_app_windows: false,
    adguard_app_mac: false,
    adguard_app_android: false,
    adguard_app_cli: false,
  };
}

function evaluateFilterCondition(expr, vars) {
  const tokens = String(expr || '').match(/[A-Za-z_][A-Za-z0-9_]*|&&|\|\||!|\(|\)/g) || [];
  let pos = 0;
  const peek = () => tokens[pos];
  const parseUnary = () => {
    if (peek() === '!') {
      pos++;
      return !parseUnary();
    }
    if (peek() === '(') {
      pos++;
      const value = parseOr();
      if (peek() === ')') pos++;
      return value;
    }
    const token = tokens[pos++];
    return Boolean(vars[token]);
  };
  const parseAnd = () => {
    let value = parseUnary();
    while (peek() === '&&') {
      pos++;
      const right = parseUnary();
      value = value && right;
    }
    return value;
  };
  const parseOr = () => {
    let value = parseAnd();
    while (peek() === '||') {
      pos++;
      const right = parseAnd();
      value = value || right;
    }
    return value;
  };
  try {
    return parseOr();
  } catch (e) {
    return true;
  }
}

function resolveFilterDirectives(text) {
  const vars = filterDirectiveContext();
  const stack = [];
  const output = [];
  let active = true;

  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim();
    if (/^!#if\b/.test(line)) {
      const parentActive = active;
      const value = parentActive
        ? evaluateFilterCondition(line.slice(4).trim(), vars)
        : false;
      stack.push({ parentActive, taken: value });
      active = parentActive && value;
      continue;
    }
    if (/^!#else\b/.test(line)) {
      const top = stack[stack.length - 1];
      if (top) {
        active = top.parentActive && !top.taken;
        top.taken = true;
      }
      continue;
    }
    if (/^!#endif\b/.test(line)) {
      const top = stack.pop();
      if (top) active = top.parentActive;
      continue;
    }
    if (active) output.push(rawLine);
  }

  return output.join('\n');
}

function hostFromRemotePattern(pattern) {
  let body = String(pattern || '').replace(/^\|\|?/, '');
  if (!body) return null;
  const cut = body.search(/[/^?*:]/);
  if (cut !== -1) body = body.slice(0, cut);
  if (!body.includes('.')) return null;
  return toAsciiHost(body);
}

function safeRegexTest(value, source) {
  try {
    return new RegExp(source).test(value);
  } catch (e) {
    return false;
  }
}

// RE2 has no backreferences, and our substitution uses \1..\4, so every
// capturing group inside the filter's regex becomes non-capturing.
function regexSourceToDnr(source) {
  const input = String(source || '');
  if (!input) return null;
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '\\') {
      const next = input[i + 1] || '';
      out += next === ',' ? ',' : ch + next;
      i++;
      continue;
    }
    if (ch === '(') {
      if (input[i + 1] === '?') {
        const third = input[i + 2];
        if (third === '<' || third === 'P') return null;
        out += '(?';
        i++;
        continue;
      }
      out += '(?:';
      continue;
    }
    out += ch;
  }
  if (!/^[\x20-\x7e]+$/.test(out) || out.length > 1200) return null;
  return out;
}

function withRemoveParamExclusions(condition, exclusions) {
  const next = { ...condition };
  if (!exclusions) return next;
  const request = new Set([...(next.excludedRequestDomains || []), ...(exclusions.request || [])]);
  const initiator = new Set([...(next.excludedInitiatorDomains || []), ...(exclusions.initiator || [])]);
  if (request.size) next.excludedRequestDomains = [...request];
  if (initiator.size) next.excludedInitiatorDomains = [...initiator];
  return next;
}

function removeParamSpecsOverlap(exceptionSpec, spec) {
  if (!exceptionSpec || !spec) return false;
  if (exceptionSpec.kind === 'all') return true;
  if (exceptionSpec.kind === 'exact') {
    if (spec.kind === 'exact') return exceptionSpec.name === spec.name;
    if (spec.kind === 'regex') return safeRegexTest(exceptionSpec.name, spec.source);
    return true;
  }
  if (exceptionSpec.kind === 'regex') {
    if (spec.kind === 'exact') return safeRegexTest(spec.name, exceptionSpec.source);
    return true;
  }
  // "remove everything except X" overlaps almost everything.
  return true;
}

function removeParamExclusionsFor(spec, exceptions) {
  const request = new Set();
  const initiator = new Set();
  for (const exception of exceptions) {
    if (!exception.removeParams.some(item => removeParamSpecsOverlap(item, spec))) continue;
    for (const domain of exception.condition.requestDomains || []) request.add(domain);
    for (const domain of exception.condition.initiatorDomains || []) initiator.add(domain);
  }
  return { request: [...request], initiator: [...initiator] };
}

function removeParamExactRules(condition, names, exclusions, priority = 1) {
  if (names.length === 0) return [];
  const next = withRemoveParamExclusions(condition, exclusions);
  if (!next.urlFilter && !next.requestDomains && !next.regexFilter) next.urlFilter = '*';
  return [{
    priority,
    action: {
      type: 'redirect',
      redirect: { transform: { queryTransform: { removeParams: names } } },
    },
    condition: next,
  }];
}

function removeParamAllRules(condition, exclusions, priority = 1) {
  const next = withRemoveParamExclusions(condition, exclusions);
  if (!next.urlFilter && !next.requestDomains && !next.regexFilter) next.urlFilter = '*';
  return [{
    priority,
    action: { type: 'redirect', redirect: { transform: { query: '' } } },
    condition: next,
  }];
}

function removeParamRegexRules(condition, source, exclusions, priority = 1) {
  let raw = String(source || '');
  // The filter's ^ / $ anchor the parameter pair, not the whole URL. The
  // generated regex already pins the pair between "?/&" and "&/#/end".
  if (raw.startsWith('^')) raw = raw.slice(1);
  if (raw.endsWith('$') && !raw.endsWith('\\$')) raw = raw.slice(0, -1);

  const body = regexSourceToDnr(raw);
  if (!body) return [];
  const next = withRemoveParamExclusions(condition, exclusions);
  delete next.urlFilter;
  next.isUrlFilterCaseSensitive = true;

  // R may match only the key (^utm_) or the whole key=value pair
  // (referrer=...), so the rest of the pair is consumed after it.
  const patterns = [
    [`^([^#]*?)([?&])(?:${body})[^&#]*&([^#]*)(#.*)?$`, '\\1\\2\\3\\4'],
    [`^([^#]*?)[?&](?:${body})[^&#]*(#.*)?$`, '\\1\\2'],
  ];

  return patterns.map(([regexFilter, regexSubstitution]) => ({
    priority,
    action: { type: 'redirect', redirect: { regexSubstitution } },
    condition: { ...next, regexFilter },
  }));
}

// A rule whose scope is "every request": no URL pattern, no domain/party
// restriction and every cleanup resource type. Only these parameters are
// merged into the one global cleanup rule.
function isGenericCleanupCondition(condition) {
  if (!condition) return false;
  if (condition.requestDomains || condition.initiatorDomains || condition.domainType) return false;
  if (condition.regexFilter) return false;
  if (condition.urlFilter && condition.urlFilter !== '*') return false;
  const types = condition.resourceTypes;
  return Array.isArray(types) && types.length === REMOTE_CLEANUP_TYPES.length;
}

function buildRemoveParamDnrRules(cleanupRules, exceptionRules, maxRules) {
  if (maxRules <= 0 || cleanupRules.length === 0) return [];

  const exceptions = exceptionRules.map(rule => {
    const condition = { ...rule.condition };
    if (!condition.requestDomains) {
      const host = hostFromRemotePattern(rule.pattern);
      if (host) condition.requestDomains = [host];
    }
    return { condition, removeParams: rule.removeParams };
  });

  // DNR applies one redirect per request, so overlapping exact rules would
  // otherwise no-op each other (Chrome picks one candidate). Every generic
  // parameter therefore lives in a single rule: whichever exact rule is
  // chosen, utm_source/fbclid/gclid are removed together.
  const genericNames = new Set();
  for (const rule of cleanupRules) {
    if (!isGenericCleanupCondition(rule.condition)) continue;
    for (const spec of rule.removeParams) {
      if (spec.kind === 'exact') genericNames.add(spec.name);
    }
  }

  const allParamExceptions = exceptions.filter(exception =>
    exception.removeParams.some(spec => spec.kind === 'all')
  );

  const groups = new Map();
  const singles = [];

  for (const rule of cleanupRules) {
    const generic = isGenericCleanupCondition(rule.condition);
    if (rule.removeParams.some(spec => spec.kind === 'all')) {
      singles.push(
        ...removeParamAllRules(rule.condition, removeParamExclusionsFor({ kind: 'all' }, exceptions))
      );
      continue;
    }
    for (const spec of rule.removeParams) {
      if (spec.kind === 'exact') {
        if (generic) continue;
        const exclusions = removeParamExclusionsFor(spec, exceptions);
        const key = JSON.stringify([rule.condition, exclusions]);
        let group = groups.get(key);
        if (!group) {
          group = { condition: rule.condition, exclusions, names: new Set() };
          groups.set(key, group);
        }
        group.names.add(spec.name);
      } else if (spec.kind === 'regex') {
        singles.push(
          ...removeParamRegexRules(rule.condition, spec.source, removeParamExclusionsFor(spec, exceptions))
        );
      }
      // "remove all except X" has no queryTransform equivalent; the MV2 path
      // shares this conversion, so it is skipped on both engines.
    }
  }

  const candidates = [];
  if (genericNames.size > 0) {
    candidates.push(
      ...removeParamExactRules(
        { urlFilter: '*', resourceTypes: [...REMOTE_CLEANUP_TYPES] },
        [...genericNames],
        removeParamExclusionsFor({ kind: 'all' }, allParamExceptions),
        1
      )
    );
  }
  const hotGenericParams = HOT_CLEANUP_PARAMS.filter(name => genericNames.has(name));
  for (const group of groups.values()) {
    const names = hotGenericParams.length > 0
      ? [...new Set([...group.names, ...hotGenericParams])]
      : [...group.names];
    candidates.push(...removeParamExactRules(group.condition, names, group.exclusions));
  }
  candidates.push(...singles);

  const seen = new Set();
  const rules = [];
  for (const rule of candidates) {
    if (rules.length >= maxRules) break;
    const key = JSON.stringify(rule);
    if (seen.has(key)) continue;
    seen.add(key);
    rules.push(rule);
  }
  return rules;
}

function buildRemoteDnrRules(text, maxRules) {
  const groups = new Map();
  const urlRules = [];
  const seenUrl = new Set();
  const cleanupRules = [];
  const cleanupExceptions = [];

  for (const rawLine of resolveFilterDirectives(text).split('\n')) {
    let line = rawLine.trim();
    if (!line || line.startsWith('!') || line.startsWith('[') || line.startsWith('#')) continue;

    const isException = line.startsWith('@@');
    if (isException) line = line.slice(2).trim();

    const bareHost = !isException && !line.startsWith('|') && !line.startsWith('.') && REMOTE_HOST_RE.test(line) && line.includes('.');
    const rule = convertRemoteLine(isException ? `@@${line}` : line, isException, bareHost);
    if (!rule) continue;

    if (rule.kind === 'removeparam') {
      cleanupRules.push(rule);
      continue;
    }
    if (rule.kind === 'removeparam-exception') {
      cleanupExceptions.push(rule);
      continue;
    }

    const { kind, ...networkRule } = rule;
    if (networkRule.condition.requestDomains) {
      const { requestDomains, ...rest } = networkRule.condition;
      const key = JSON.stringify([networkRule.priority, networkRule.action.type, rest]);
      if (!groups.has(key)) groups.set(key, { rule: networkRule, domains: new Set() });
      for (const domain of requestDomains) groups.get(key).domains.add(domain);
    } else {
      const key = JSON.stringify(networkRule);
      if (seenUrl.has(key)) continue;
      seenUrl.add(key);
      urlRules.push(networkRule);
    }
  }

  const rules = [];
  for (const { rule, domains } of groups.values()) {
    const list = [...domains].sort();
    for (let i = 0; i < list.length; i += REMOTE_DOMAINS_PER_RULE) {
      if (rules.length >= maxRules) break;
      const chunk = list.slice(i, i + REMOTE_DOMAINS_PER_RULE);
      rules.push({
        priority: rule.priority,
        action: rule.action,
        condition: { ...rule.condition, requestDomains: chunk },
      });
    }
    if (rules.length >= maxRules) break;
  }

  for (const rule of urlRules) {
    if (rules.length >= maxRules) break;
    rules.push(rule);
  }

  const cleanupBudget = Math.max(0, maxRules - rules.length);
  rules.push(...buildRemoveParamDnrRules(cleanupRules, cleanupExceptions, cleanupBudget));

  const uniqueDomains = new Set();
  for (const rule of rules) {
    for (const domain of rule.condition?.requestDomains || []) {
      uniqueDomains.add(domain);
    }
  }

  return { rules, domainCount: uniqueDomains.size };
}

// ── Email tracking pixels ──────────────────────────────────────────────────
// Gmail proxies images through googleusercontent.com and keeps the real
// tracker URL in the fragment, so the network-level DNR rules never see it.
// content.js sends candidate URLs (including that fragment URL) here and gets
// a yes/no answer per URL from the bundled Email Tracking Protection list.
function compileMailTrackerMatchers(text) {
  const includes = [];
  const excludes = [];

  const add = (pattern, target) => {
    const regex = mv2CompileUrlFilter(pattern);
    if (!regex) return;
    const literals = pattern
      .split(/[*^|]+/)
      .filter(part => part.length >= 4)
      .sort((a, b) => b.length - a.length);
    target.push({ regex, hint: (literals[0] || '').toLowerCase() });
  };

  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('!') || line.startsWith('[') || line.startsWith('#')) continue;
    if (line.includes('##') || line.includes('#@#') || line.includes('#$#') || line.includes('#%#') || line.includes('#?#')) continue;

    const isException = line.startsWith('@@');
    let body = isException ? line.slice(2) : line;
    const dollar = body.lastIndexOf('$');
    if (dollar !== -1) body = body.slice(0, dollar);
    body = body.trim();
    if (!body || (body.startsWith('/') && body.endsWith('/'))) continue;
    add(body, isException ? excludes : includes);
  }

  return { includes, excludes };
}

async function getMailTrackerMatchers() {
  const lists = await loadAdBlockLists();
  const list = lists.find(item => item.id === MAIL_TRACKING_LIST_ID);
  if (!list) return null;
  const local = await getLocalFilterText(list);
  const sha = local.sha256 || '';
  if (mailTrackerMatcherCache && mailTrackerMatcherCache.sha === sha) return mailTrackerMatcherCache;
  mailTrackerMatcherCache = { sha, ...compileMailTrackerMatchers(resolveFilterDirectives(local.text)) };
  return mailTrackerMatcherCache;
}

async function matchMailTrackerUrls(urls) {
  const matchers = await getMailTrackerMatchers();
  if (!matchers) return urls.map(() => false);
  return urls.map(rawUrl => {
    const url = String(rawUrl || '');
    if (!url) return false;
    const lower = url.toLowerCase();
    const matches = matcher => (!matcher.hint || lower.includes(matcher.hint)) && matcher.regex.test(url);
    if (matchers.excludes.some(matches)) return false;
    return matchers.includes.some(matches);
  });
}

function remoteOriginPattern(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.hostname}/*`;
  } catch (e) {
    return null;
  }
}

// Remote lists are fetched from the background context. Firefox and Chrome
// only lift the cross-origin restriction when the extension actually holds
// host access for the list's origin, and Firefox lets users revoke that access
// after installation. Servers that send CORS headers keep working without it,
// so a missing grant looks like a random network error on the others.
async function hasRemoteHostAccess(url) {
  const pattern = remoteOriginPattern(url);
  if (!pattern) return true;
  const permissions = _browser.permissions;
  if (!permissions || typeof permissions.contains !== 'function') return true;
  try {
    return await permissions.contains({ origins: [pattern] });
  } catch (e) {
    return true;
  }
}

async function setRemoteMetaEntry(listId, entry) {
  const stored = await _browser.storage.local.get(ADBLOCK_REMOTE_META_KEY).catch(() => ({}));
  const current = stored[ADBLOCK_REMOTE_META_KEY] && typeof stored[ADBLOCK_REMOTE_META_KEY] === 'object'
    ? stored[ADBLOCK_REMOTE_META_KEY]
    : {};
  const next = { ...current, [listId]: entry };
  await _browser.storage.local.set({ [ADBLOCK_REMOTE_META_KEY]: next }).catch(() => {});
}

// ── Local filter text & update checks ────────────────────────────────────────

function localTextStorageKey(listId) {
  return `${ADBLOCK_LOCAL_TEXT_PREFIX}${listId}`;
}

function localFileForList(list) {
  if (list && typeof list.localFile === 'string' && list.localFile) return list.localFile;
  return `rules/${(list && list.id) || ''}.txt`;
}

async function hashFilterText(text) {
  const data = new TextEncoder().encode(String(text || ''));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

// Some lists combine an upstream filter with a curated set of hosts. The extra
// hosts are part of the stored local copy and its hash, so refreshing the
// upstream body keeps them.
function withExtraHosts(list, text) {
  const hosts = Array.isArray(list?.extraHosts) ? list.extraHosts : [];
  if (hosts.length === 0) return String(text || '');
  const base = String(text || '').replace(/\s*$/, '');
  const extra = hosts.map(host => `||${host}^`).join('\n');
  return `${base}\n${extra}\n`;
}

// Returns the local copy of a list's text, seeding it from the file bundled in
// the extension on first use. The stored entry is the "local file" content.
async function getLocalFilterText(list) {
  const key = localTextStorageKey(list.id);
  const stored = await _browser.storage.local.get(key).catch(() => ({}));
  const entry = stored[key];
  if (entry && typeof entry.text === 'string') {
    return { ...entry };
  }
  const localFile = localFileForList(list);
  const response = await fetch(_browser.runtime.getURL(localFile)).catch(() => null);
  const text = withExtraHosts(list, response && response.ok ? await response.text() : '');
  const seeded = {
    text,
    sha256: await hashFilterText(text),
    updatedAt: Date.now(),
    sourceUrl: list.remoteUrl,
    etag: list.seedEtag || null,
  };
  await _browser.storage.local.set({ [key]: seeded }).catch(() => {});
  return seeded;
}

async function storeLocalFilterText(list, entry) {
  await _browser.storage.local.set({ [localTextStorageKey(list.id)]: entry }).catch(() => {});
}

// ── Cosmetic filtering (element hiding from filter lists) ───────────────────
// rules/cosmetic-data.json carries the element-hiding half (`##` / `#@#` /
// `#?#`) of the bundled filter lists. For each page hostname the active lists
// are merged into one stylesheet scoped to that host; background.js injects
// it into the tab with insertCSS so page CSP style-src rules cannot block it.
// Content.js marks <html data-dh-cosmetic-host="...">, which keeps stale
// stylesheets inert after an SPA navigation changes the hostname.
let bundledCosmeticDataPromise = null;
let cosmeticOverrideIndex = null;
const cosmeticRuntimeOverrides = new Map();
const cosmeticCssCache = new Map();
const cosmeticTabCss = new Map();
const cosmeticTabQueues = new Map();

function getCosmeticParser() {
  if (globalThis.ODAK_COSMETIC_PARSER) return globalThis.ODAK_COSMETIC_PARSER;
  if (typeof importScripts === 'function') {
    try {
      importScripts('cosmetic_parser.js');
    } catch (e) {}
  }
  return globalThis.ODAK_COSMETIC_PARSER || null;
}

function withBuiltinCosmeticRules(listId, rules) {
  const parser = getCosmeticParser();
  if (!parser || typeof parser.getBuiltinCosmeticRules !== 'function') return rules;
  const extras = parser.getBuiltinCosmeticRules(listId);
  if (!Array.isArray(extras) || extras.length === 0) return rules;
  const list = Array.isArray(rules) ? rules : [];
  const present = new Set(list.map(rule => `${rule[0]}\u0001${rule[1]}\u0001${rule[2]}`));
  const missing = extras.filter(rule => !present.has(`${rule[0]}\u0001${rule[1]}\u0001${rule[2]}`));
  if (missing.length === 0) return list;
  return list.length === 0 ? missing.slice() : list.concat(missing);
}

function loadBundledCosmeticData() {
  if (!bundledCosmeticDataPromise) {
    bundledCosmeticDataPromise = (async () => {
      try {
        const response = await fetch(_browser.runtime.getURL(ADBLOCK_COSMETIC_DATA_FILE));
        if (!response.ok) return null;
        const data = await response.json();
        return data && data.lists && typeof data.lists === 'object' ? data : null;
      } catch (e) {
        return null;
      }
    })();
  }
  return bundledCosmeticDataPromise;
}

async function getCosmeticOverrideIndex() {
  if (cosmeticOverrideIndex) return cosmeticOverrideIndex;
  const stored = await _browser.storage.local.get(ADBLOCK_COSMETIC_RULES_INDEX_KEY).catch(() => ({}));
  const raw = stored[ADBLOCK_COSMETIC_RULES_INDEX_KEY];
  const index = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [id, sha] of Object.entries(raw)) {
      if (typeof sha === 'string' && sha) index[id] = sha;
    }
  }
  cosmeticOverrideIndex = index;
  return index;
}

async function loadStoredCosmeticOverride(listId, sha256) {
  const memory = cosmeticRuntimeOverrides.get(listId);
  if (memory && memory.sha256 === sha256 && Array.isArray(memory.rules)) return memory.rules;
  const key = `${ADBLOCK_COSMETIC_RULES_PREFIX}${listId}`;
  const stored = await _browser.storage.local.get(key).catch(() => ({}));
  const entry = stored[key];
  if (entry && entry.sha256 === sha256 && Array.isArray(entry.rules)) {
    cosmeticRuntimeOverrides.set(listId, { sha256, rules: entry.rules });
    return entry.rules;
  }
  return null;
}

async function updateCosmeticRulesOverride(list, text, sha256) {
  if (!list || !list.id || !sha256) return;
  const bundled = await loadBundledCosmeticData();
  const bundledSha = bundled?.lists?.[list.id]?.sha256 || null;
  const index = await getCosmeticOverrideIndex();
  const key = `${ADBLOCK_COSMETIC_RULES_PREFIX}${list.id}`;
  let changed = false;

  if (bundledSha && sha256 === bundledSha) {
    if (cosmeticRuntimeOverrides.delete(list.id)) changed = true;
    if (index[list.id]) {
      delete index[list.id];
      await _browser.storage.local.set({ [ADBLOCK_COSMETIC_RULES_INDEX_KEY]: index }).catch(() => {});
      await _browser.storage.local.remove(key).catch(() => {});
      changed = true;
    }
    if (changed) {
      cosmeticCssCache.clear();
      notifyTabsCosmeticCssRefresh();
    }
    return;
  }

  const existing = cosmeticRuntimeOverrides.get(list.id);
  if (index[list.id] === sha256 && existing?.sha256 === sha256) return;

  const parser = getCosmeticParser();
  const parsedRules = parser && typeof text === 'string' && text.indexOf('#') !== -1
    ? parser.parseCosmeticFilterText(text)
    : [];
  const rules = withBuiltinCosmeticRules(list.id, parsedRules);

  // Even an empty rule list is stored as an override: falling back to the
  // bundled copy would keep hiding elements the upstream list has dropped.
  cosmeticRuntimeOverrides.set(list.id, { sha256, rules });
  const nextIndex = { ...index, [list.id]: sha256 };
  try {
    await _browser.storage.local.set({
      [key]: { sha256, rules },
      [ADBLOCK_COSMETIC_RULES_INDEX_KEY]: nextIndex,
    });
    Object.assign(index, nextIndex);
    cosmeticOverrideIndex = index;
  } catch (e) {}
  changed = true;

  if (changed) {
    cosmeticCssCache.clear();
    notifyTabsCosmeticCssRefresh();
  }
}

function notifyTabsCosmeticCssRefresh() {
  Promise.resolve().then(async () => {
    const tabs = await _browser.tabs.query({}).catch(() => []);
    for (const tab of tabs) {
      if (!tab?.id || !isInjectableTab(tab)) continue;
      try {
        await _browser.tabs.sendMessage(tab.id, { action: 'cosmeticCssChanged' });
      } catch (e) {}
    }
  }).catch(() => {});
}

function cosmeticHostAttrValue(host) {
  return String(host || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

async function getCosmeticCssForHost(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase().replace(/\.$/, '');
  if (!host) return { css: '', selectorCount: 0 };
  const parser = getCosmeticParser();
  if (!parser) return { css: '', selectorCount: 0 };

  const state = await getAdBlockState();
  const activeIds = Object.keys(state.filters).filter(id => state.filters[id]).sort();
  if (activeIds.length === 0) return { css: '', selectorCount: 0 };

  const bundled = await loadBundledCosmeticData();
  const index = await getCosmeticOverrideIndex();
  const resolved = [];
  for (const id of activeIds) {
    const memory = cosmeticRuntimeOverrides.get(id);
    if (memory && Array.isArray(memory.rules)) {
      resolved.push({ id, sha256: memory.sha256 || '', rules: withBuiltinCosmeticRules(id, memory.rules) });
      continue;
    }
    if (index[id]) {
      const storedRules = await loadStoredCosmeticOverride(id, index[id]);
      if (Array.isArray(storedRules)) {
        resolved.push({ id, sha256: index[id], rules: withBuiltinCosmeticRules(id, storedRules) });
        continue;
      }
    }
    const bundledEntry = bundled?.lists?.[id];
    if (bundledEntry && Array.isArray(bundledEntry.rules)) {
      resolved.push({
        id,
        sha256: bundledEntry.sha256 || `bundled-${bundledEntry.rules.length}`,
        rules: withBuiltinCosmeticRules(id, bundledEntry.rules),
      });
    }
  }
  if (resolved.length === 0) return { css: '', selectorCount: 0 };

  const signature = resolved.map(item => `${item.id}:${item.sha256}`).join('|');
  const cacheKey = `${host}\u0001${signature}`;
  const cached = cosmeticCssCache.get(cacheKey);
  if (cached) {
    cosmeticCssCache.delete(cacheKey);
    cosmeticCssCache.set(cacheKey, cached);
    return cached;
  }

  const scope = `html:not(.dh-adblock-off)[data-dh-cosmetic-host="${cosmeticHostAttrValue(host)}"]`;
  const compiled = parser.compileCosmeticCss(resolved.map(item => item.rules), host, scope);
  while (cosmeticCssCache.size >= COSMETIC_CSS_CACHE_LIMIT) {
    const firstKey = cosmeticCssCache.keys().next().value;
    cosmeticCssCache.delete(firstKey);
  }
  cosmeticCssCache.set(cacheKey, compiled);
  return compiled;
}

async function insertTabCss(tabId, css) {
  let firstError = null;
  if (_browser.scripting && typeof _browser.scripting.insertCSS === 'function') {
    try {
      await _browser.scripting.insertCSS({ target: { tabId }, css });
      return;
    } catch (e) {
      firstError = e;
    }
  }
  if (_browser.tabs && typeof _browser.tabs.insertCSS === 'function') {
    await _browser.tabs.insertCSS(tabId, { code: css });
    return;
  }
  throw firstError || new Error('insertCSS unavailable');
}

async function removeTabCss(tabId, css) {
  let firstError = null;
  if (_browser.scripting && typeof _browser.scripting.removeCSS === 'function') {
    try {
      await _browser.scripting.removeCSS({ target: { tabId }, css });
      return;
    } catch (e) {
      firstError = e;
    }
  }
  if (_browser.tabs && typeof _browser.tabs.removeCSS === 'function') {
    await _browser.tabs.removeCSS(tabId, { code: css });
    return;
  }
  throw firstError || new Error('removeCSS unavailable');
}

function enqueueCosmeticTabUpdate(tabId, task) {
  const prev = cosmeticTabQueues.get(tabId) || Promise.resolve();
  const run = prev.then(task, task);
  const guard = run.catch(() => {});
  cosmeticTabQueues.set(tabId, guard);
  guard.then(() => {
    if (cosmeticTabQueues.get(tabId) === guard) cosmeticTabQueues.delete(tabId);
  });
  return run;
}

async function refreshCosmeticCssForTab(tabId, host, token) {
  const compiled = await getCosmeticCssForHost(host);
  const css = compiled.css || '';
  const prev = cosmeticTabCss.get(tabId);
  if (prev && token && prev.token === token && prev.css === css) {
    return { compiled, restricted: false };
  }
  // A tab that navigated to chrome://, about:, an extension page, etc. after
  // the content script sent its refresh cannot receive scripting.insertCSS.
  // Treat it as a normal skipped tab instead of an error.
  if (!(await isTabInjectable(tabId))) {
    cosmeticTabCss.delete(tabId);
    return { compiled, restricted: true };
  }
  if (prev && prev.css) {
    try {
      await removeTabCss(tabId, prev.css);
    } catch (e) {}
  }
  if (css) {
    try {
      await insertTabCss(tabId, css);
    } catch (e) {
      cosmeticTabCss.delete(tabId);
      // The tab can navigate to a restricted page between tabs.get and
      // insertCSS; if that happened, skip quietly. Real errors still surface.
      if (!(await isTabInjectable(tabId))) {
        return { compiled, restricted: true };
      }
      throw e;
    }
    cosmeticTabCss.set(tabId, { css, token: token || '' });
  } else {
    cosmeticTabCss.delete(tabId);
  }
  return { compiled, restricted: false };
}

// Conditional fetch: an unchanged upstream list answers 304 and the body is
// never transferred, so an up-to-date local file is not re-downloaded.
async function fetchRemoteFilterText(list, etag) {
  const headers = {};
  const normalizedEtag = typeof etag === 'string' ? etag : '';
  if (normalizedEtag) headers['If-None-Match'] = normalizedEtag;
  const response = await fetch(list.remoteUrl, { cache: 'no-cache', headers });
  if (response.status === 304) {
    return { status: 304, text: null, etag: normalizedEtag };
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = await response.text();
  const nextEtag = response.headers.get('etag') || normalizedEtag || null;
  return { status: 200, text, etag: nextEtag };
}

// Compares the local filter copy against the remote source. Returns whether an
// upstream update was found; when it was, the new text replaces the local copy.
async function checkRemoteFilterUpdate(list, local) {
  const entry = local || await getLocalFilterText(list);
  const result = await fetchRemoteFilterText(list, entry.etag);
  if (result.status === 304) {
    return { updated: false, noUpdate: true, text: entry.text, etag: entry.etag || null, sha256: entry.sha256, updatedAt: entry.updatedAt };
  }
  const text = withExtraHosts(list, result.text);
  const sha256 = await hashFilterText(text);
  const nextEtag = result.etag;
  const updated = sha256 !== (entry.sha256 || '');
  await storeLocalFilterText(list, { text, sha256, updatedAt: updated ? Date.now() : entry.updatedAt, sourceUrl: list.remoteUrl, etag: nextEtag });
  if (updated) {
    await updateCosmeticRulesOverride(list, text, sha256).catch(() => {});
  }
  return { updated, noUpdate: !updated, text, etag: nextEtag, sha256, updatedAt: updated ? Date.now() : entry.updatedAt };
}

async function syncRemoteFilters(api, { enabled, filters, lists, existingDynamicRules, forceIds = new Set() }) {
  const remoteLists = lists.filter(list => Boolean(list.remoteUrl));
  if (remoteLists.length === 0) return;

  const existingRemoteIds = existingDynamicRules
    .filter(rule => rule.id >= ADBLOCK_REMOTE_RULE_BASE)
    .map(rule => rule.id);

  const activeLists = enabled ? remoteLists.filter(list => filters[list.id]) : [];
  if (activeLists.length === 0) {
    if (existingRemoteIds.length > 0) {
      await api.updateDynamicRules({ removeRuleIds: existingRemoteIds, addRules: [] });
    }
    return;
  }

  // Redirect rules (URL parameter cleanup) are "unsafe" in Chrome and live in a
  // smaller quota than plain block/allow rules. Keep both limits in view.
  const maxDynamic = api.MAX_NUMBER_OF_DYNAMIC_RULES || api.MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES || 5000;
  const maxUnsafe = api.MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES || 5000;
  const budget = Math.max(0, maxDynamic - ADBLOCK_MAX_PAUSED_SITES);
  const perListBudget = Math.floor(budget / activeLists.length);
  const metaStored = await _browser.storage.local.get(ADBLOCK_REMOTE_META_KEY).catch(() => ({}));
  const metaMap = metaStored[ADBLOCK_REMOTE_META_KEY] && typeof metaStored[ADBLOCK_REMOTE_META_KEY] === 'object'
    ? metaStored[ADBLOCK_REMOTE_META_KEY]
    : {};

  const collected = [];
  const activeSignatureParts = [];
  let needsDnrUpdate = existingRemoteIds.length === 0 || forceIds.size > 0;

  for (const list of activeLists) {
    const cacheKey = `${ADBLOCK_REMOTE_RULES_PREFIX}${list.id}`;
    const cachedStored = await _browser.storage.local.get(cacheKey).catch(() => ({}));
    const cached = cachedStored[cacheKey];
    const isFresh =
      cached &&
      cached.url === list.remoteUrl &&
      cached.parserVersion === ADBLOCK_REMOTE_PARSER_VERSION &&
      Array.isArray(cached.rules) &&
      cached.rules.length > 0 &&
      typeof cached.updatedAt === 'number' &&
      Date.now() - cached.updatedAt < ADBLOCK_REMOTE_TTL_MS &&
      !forceIds.has(list.id);

    if (isFresh) {
      collected.push({ id: list.id, rules: cached.rules, updatedAt: cached.updatedAt });
      activeSignatureParts.push(`${list.id}:${cached.updatedAt}`);
      continue;
    }

    needsDnrUpdate = true;
    const prevMeta = metaMap[list.id] || {};
    await setRemoteMetaEntry(list.id, {
      ...prevMeta,
      url: list.remoteUrl,
      status: 'loading',
      error: null,
    });

    try {
      let text = null;
      let etag = null;
      let updatedAt = 0;
      if (list.localFile) {
        // Local-file lists serve from the bundled copy. Lists marked
        // manualUpdateOnly never touch the network here: only the user's
        // Refresh action performs the conditional remote check.
        const local = await getLocalFilterText(list);
        if (list.manualUpdateOnly) {
          text = local.text;
          etag = local.etag;
          updatedAt = local.updatedAt;
        } else {
          const check = await checkRemoteFilterUpdate(list, local);
          if (check.updated) {
            text = check.text;
            etag = check.etag;
            updatedAt = check.updatedAt;
          } else {
            // Up to date: keep serving the local copy, no download happened.
            text = local.text;
            etag = local.etag;
            updatedAt = local.updatedAt;
          }
        }
      } else {
        const response = await fetch(list.remoteUrl, { cache: 'no-cache' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        text = await response.text();
        etag = response.headers.get('etag') || null;
        updatedAt = Date.now();
      }

      let { rules, domainCount } = buildRemoteDnrRules(text, perListBudget);

      // One unsupported regex rejects the whole updateDynamicRules batch, so
      // drop regex rules the engine refuses before they reach the browser.
      if (api.isRegexSupported && rules.some(rule => rule.condition?.regexFilter)) {
        const checked = [];
        for (const rule of rules) {
          if (!rule.condition?.regexFilter) {
            checked.push(rule);
            continue;
          }
          try {
            const result = await api.isRegexSupported({ regex: rule.condition.regexFilter });
            if (result?.isSupported) checked.push(rule);
          } catch (e) {}
        }
        rules = checked;
      }

      const resolvedUpdatedAt = updatedAt || Date.now();

      await _browser.storage.local.set({
        [cacheKey]: {
          url: list.remoteUrl,
          updatedAt: resolvedUpdatedAt,
          rules,
          parserVersion: ADBLOCK_REMOTE_PARSER_VERSION,
        },
      }).catch(() => {});

      await setRemoteMetaEntry(list.id, {
        url: list.remoteUrl,
        updatedAt: resolvedUpdatedAt,
        ruleCount: rules.length,
        domainCount,
        status: 'ready',
        error: null,
      });

      collected.push({ id: list.id, rules, updatedAt: resolvedUpdatedAt });
      activeSignatureParts.push(`${list.id}:${resolvedUpdatedAt}`);
    } catch (err) {
      // Servers without CORS headers only work while the extension holds host
      // access for their origin. Say so, instead of surfacing Firefox's opaque
      // "NetworkError" and leaving the user with no way to fix it.
      const missingAccess = !(await hasRemoteHostAccess(list.remoteUrl));
      await setRemoteMetaEntry(list.id, {
        ...prevMeta,
        url: list.remoteUrl,
        status: 'error',
        errorCode: missingAccess ? 'permission' : 'network',
        error: missingAccess ? null : (err?.message || 'Failed to fetch list'),
      });

      if (cached && Array.isArray(cached.rules)) {
        collected.push({ id: list.id, rules: cached.rules, updatedAt: cached.updatedAt || 0 });
        activeSignatureParts.push(`${list.id}:${cached.updatedAt || 0}`);
      }
    }
  }

  // Share the dynamic-rule budget fairly. A large list may have been cached
  // while it was the only active one, and would otherwise push cheaper lists
  // (Peter Lowe's is 18 rules for ~3,500 domains) past the cap.
  let totalRules = collected.reduce((sum, item) => sum + item.rules.length, 0);
  while (totalRules > budget) {
    let largest = null;
    for (const item of collected) {
      if (item.rules.length > 1 && (!largest || item.rules.length > largest.rules.length)) {
        largest = item;
      }
    }
    if (!largest) break;
    const drop = Math.min(totalRules - budget, largest.rules.length - 1);
    largest.rules = largest.rules.slice(0, largest.rules.length - drop);
    totalRules -= drop;
  }

  // Unsafe (redirect) rules have their own quota. Trim from the tail so the
  // generic cleanup rules - which are emitted first - survive.
  let redirectTotal = collected.reduce(
    (sum, item) => sum + item.rules.filter(rule => rule.action?.type === 'redirect').length,
    0
  );
  if (redirectTotal > maxUnsafe) {
    let excess = redirectTotal - maxUnsafe;
    for (let i = collected.length - 1; i >= 0 && excess > 0; i--) {
      const kept = [];
      for (const rule of collected[i].rules) {
        if (excess > 0 && rule.action?.type === 'redirect') {
          excess--;
          continue;
        }
        kept.push(rule);
      }
      collected[i].rules = kept;
    }
  }

  const combinedRules = collected.flatMap(item => item.rules);
  const targetCount = Math.min(combinedRules.length, budget);
  const signatureKey = 'dh_remoteAppliedSignature';
  const nextSignature = activeSignatureParts.join('|');
  const sigStored = await _browser.storage.local.get(signatureKey).catch(() => ({}));
  if (!needsDnrUpdate && existingRemoteIds.length === targetCount && sigStored[signatureKey] === nextSignature) {
    return;
  }

  const addRules = combinedRules.slice(0, budget).map((rule, index) => ({
    ...rule,
    id: ADBLOCK_REMOTE_RULE_BASE + index,
  }));

  try {
    await api.updateDynamicRules({
      removeRuleIds: existingRemoteIds,
      addRules,
    });
    await _browser.storage.local.set({ [signatureKey]: nextSignature }).catch(() => {});
  } catch (err) {
    // A single invalid redirect rule rejects the whole batch. Blocking rules
    // are the important half, so retry without the URL-cleanup rules instead
    // of losing ad blocking entirely.
    const blockingRules = addRules.filter(rule => rule.action?.type !== 'redirect');
    if (blockingRules.length !== addRules.length) {
      try {
        await api.updateDynamicRules({
          removeRuleIds: existingRemoteIds,
          addRules: blockingRules,
        });
        await _browser.storage.local.set({ [signatureKey]: nextSignature }).catch(() => {});
        console.warn('[DistractionHider] URL cleanup rules rejected; blocking rules applied.', err);
        return;
      } catch (retryErr) {
        // Fall through and report the original failure.
      }
    }
    for (const list of activeLists) {
      const prevMeta = metaMap[list.id] || {};
      await setRemoteMetaEntry(list.id, {
        ...prevMeta,
        url: list.remoteUrl,
        status: 'error',
        errorCode: 'apply',
        error: err?.message || 'Failed to apply rules',
      });
    }
  }
}

// ── MV2 webRequest blocking fallback (Firefox MV2) ──────────────────────────
// Firefox MV2 uses webRequestBlocking instead of declarativeNetRequest so that
// <all_urls> is a required install-time permission rather than an optional one.
const MV2_RESOURCE_TYPE_MAP = {
  beacon: 'ping',
  imageset: 'image',
  object_subrequest: 'object',
  speculative: 'other',
  xslt: 'other',
  web_manifest: 'other',
};

function mv2UrlHost(url) {
  if (!url) return '';
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function mv2SiteBase(host) {
  if (!host) return '';
  const parts = host.split('.');
  if (parts.length <= 2) return host;
  return parts.slice(-2).join('.');
}

function mv2HostMatches(host, domainSet) {
  let cur = host;
  while (cur) {
    if (domainSet.has(cur)) return true;
    const dot = cur.indexOf('.');
    if (dot === -1) break;
    cur = cur.slice(dot + 1);
  }
  return false;
}

function mv2CompileUrlFilter(filter) {
  if (!filter || typeof filter !== 'string') return null;
  let body = filter;
  let prefix = '';
  let suffix = '';
  if (body.startsWith('||')) {
    prefix = '^[a-zA-Z][a-zA-Z0-9+.-]*://(?:[^/]+\\.)?';
    body = body.slice(2);
  } else if (body.startsWith('|')) {
    prefix = '^';
    body = body.slice(1);
  }
  if (body.endsWith('|')) {
    suffix = '$';
    body = body.slice(0, -1);
  }
  const escaped = body
    .replace(/[.+?${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\^/g, '(?:[^\\w.%-]|$)');
  try {
    return new RegExp(`${prefix}${escaped}${suffix}`, 'i');
  } catch {
    return null;
  }
}

function mv2CompileRule(rule) {
  if (!rule || !rule.action || !rule.condition) return null;
  const type = rule.action.type;
  if (type !== 'block' && type !== 'allow' && type !== 'redirect') return null;
  const cond = rule.condition;
  let urlRegex = null;
  if (cond.regexFilter) {
    try {
      urlRegex = new RegExp(cond.regexFilter, cond.isUrlFilterCaseSensitive ? '' : 'i');
    } catch (e) {
      return null;
    }
  } else if (cond.urlFilter) {
    urlRegex = mv2CompileUrlFilter(cond.urlFilter);
  }
  const compiled = {
    priority: Number(rule.priority) || 1,
    actionType: type,
    resourceTypes: Array.isArray(cond.resourceTypes) && cond.resourceTypes.length > 0 ? new Set(cond.resourceTypes) : null,
    domainType: cond.domainType || null,
    initiatorDomains: Array.isArray(cond.initiatorDomains) && cond.initiatorDomains.length > 0 ? new Set(cond.initiatorDomains) : null,
    excludedInitiatorDomains: Array.isArray(cond.excludedInitiatorDomains) && cond.excludedInitiatorDomains.length > 0 ? new Set(cond.excludedInitiatorDomains) : null,
    excludedRequestDomains: Array.isArray(cond.excludedRequestDomains) && cond.excludedRequestDomains.length > 0 ? new Set(cond.excludedRequestDomains) : null,
    urlRegex,
    requestDomains: Array.isArray(cond.requestDomains) && cond.requestDomains.length > 0 ? cond.requestDomains : null,
    redirectTransform: type === 'redirect' ? rule.action.redirect?.transform || null : null,
    regexSubstitution: type === 'redirect' && typeof rule.action.redirect?.regexSubstitution === 'string'
      ? rule.action.redirect.regexSubstitution
      : null,
  };
  if (cond.urlFilter && !compiled.urlRegex) return null;
  if (cond.regexFilter && !compiled.urlRegex) return null;
  if (!compiled.requestDomains && !compiled.urlRegex) return null;
  if (type === 'redirect' && !compiled.redirectTransform && !compiled.regexSubstitution) return null;
  return compiled;
}

function mv2RuleMatches(rule, url, reqHost, initHost, resourceType, isThirdParty) {
  if (rule.resourceTypes && !rule.resourceTypes.has(resourceType)) return false;
  if (rule.domainType === 'thirdParty' && !isThirdParty) return false;
  if (rule.domainType === 'firstParty' && isThirdParty) return false;
  if (rule.initiatorDomains && (!initHost || !mv2HostMatches(initHost, rule.initiatorDomains))) return false;
  if (rule.excludedInitiatorDomains && initHost && mv2HostMatches(initHost, rule.excludedInitiatorDomains)) return false;
  if (rule.excludedRequestDomains && mv2HostMatches(reqHost, rule.excludedRequestDomains)) return false;
  if (rule.urlRegex && !rule.urlRegex.test(url)) return false;
  return true;
}

function mv2ExpandSubstitution(substitution, match) {
  return String(substitution || '').replace(/\\([0-9])/g, (_, index) => match[Number(index)] || '');
}

function mv2ApplyRedirect(rule, url) {
  try {
    if (rule.regexSubstitution) {
      if (!rule.urlRegex) return null;
      const match = url.match(rule.urlRegex);
      if (!match) return null;
      return mv2ExpandSubstitution(rule.regexSubstitution, match);
    }

    const parsed = new URL(url);
    const transform = rule.redirectTransform || {};
    if (typeof transform.query === 'string') {
      parsed.search = transform.query;
    }
    if (transform.queryTransform) {
      const removeParams = new Set(transform.queryTransform.removeParams || []);
      if (removeParams.size > 0 && parsed.search) {
        const parts = parsed.search.slice(1).split('&');
        const kept = parts.filter(part => {
          if (!part) return false;
          const eq = part.indexOf('=');
          const rawKey = eq === -1 ? part : part.slice(0, eq);
          let key = rawKey;
          try {
            key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
          } catch (e) {}
          return !removeParams.has(key);
        });
        parsed.search = kept.length ? `?${kept.join('&')}` : '';
      }
      for (const item of transform.queryTransform.addOrReplaceParams || []) {
        if (parsed.searchParams.has(item.key)) parsed.searchParams.set(item.key, item.value);
        else if (!item.replaceOnly) parsed.searchParams.append(item.key, item.value);
      }
    }
    return parsed.href;
  } catch (e) {
    return null;
  }
}

const mv2Engine = {
  enabled: false,
  pausedSites: new Set(),
  domainRules: new Map(),
  urlRules: [],
  staticCache: new Map(),
  dynamicRules: [],
  listenerAttached: false,

  setRules(staticRuleArrays, dynamicRuleArray, enabled, pausedList) {
    this.enabled = Boolean(enabled);
    this.pausedSites = new Set(Array.isArray(pausedList) ? pausedList : []);
    this.domainRules = new Map();
    this.urlRules = [];
    if (!this.enabled) return;

    const addCompiled = (rawRule) => {
      const compiled = mv2CompileRule(rawRule);
      if (!compiled) return;
      if (compiled.requestDomains) {
        for (const domain of compiled.requestDomains) {
          let list = this.domainRules.get(domain);
          if (!list) {
            list = [];
            this.domainRules.set(domain, list);
          }
          list.push(compiled);
        }
      } else {
        this.urlRules.push(compiled);
      }
    };

    for (const arr of staticRuleArrays) {
      if (!Array.isArray(arr)) continue;
      for (const rule of arr) addCompiled(rule);
    }
    for (const rule of dynamicRuleArray) {
      addCompiled(rule);
    }
  },

  handleRequest(details) {
    if (!this.enabled || !details || !details.url) return {};
    if (!details.url.startsWith('http://') && !details.url.startsWith('https://')) return {};

    const reqHost = mv2UrlHost(details.url);
    if (!reqHost) return {};

    const initUrl = details.documentUrl || details.originUrl || '';
    const initHost = mv2UrlHost(initUrl);

    if (this.pausedSites.size > 0) {
      if (details.type === 'main_frame' && mv2HostMatches(reqHost, this.pausedSites)) return {};
      if (initHost && mv2HostMatches(initHost, this.pausedSites)) return {};
    }

    const resourceType = MV2_RESOURCE_TYPE_MAP[details.type] || details.type || 'other';
    const isThirdParty = Boolean(initHost && mv2SiteBase(initHost) !== mv2SiteBase(reqHost));

    let bestPriority = -1;
    let bestAction = null;
    let bestRule = null;
    // Same ordering as DNR: at equal priority allow beats block, and block
    // beats redirect. A lower-priority allow must not cancel a block.
    const ACTION_RANK = { allow: 3, block: 2, upgradeScheme: 1, redirect: 0 };

    const consider = (rule) => {
      if (!mv2RuleMatches(rule, details.url, reqHost, initHost, resourceType, isThirdParty)) return;
      const rank = ACTION_RANK[rule.actionType] ?? 0;
      const bestRank = bestAction ? ACTION_RANK[bestAction] ?? 0 : -1;
      if (rule.priority < bestPriority) return;
      if (rule.priority === bestPriority && rank <= bestRank) return;
      bestPriority = rule.priority;
      bestAction = rule.actionType;
      bestRule = rule;
    };

    let cur = reqHost;
    while (cur) {
      const bucket = this.domainRules.get(cur);
      if (bucket) {
        for (let i = 0; i < bucket.length; i++) consider(bucket[i]);
      }
      const dot = cur.indexOf('.');
      if (dot === -1) break;
      cur = cur.slice(dot + 1);
    }

    for (let i = 0; i < this.urlRules.length; i++) {
      consider(this.urlRules[i]);
    }

    if (bestAction === 'block') return { cancel: true };
    if (bestAction === 'redirect' && bestRule) {
      const target = mv2ApplyRedirect(bestRule, details.url);
      if (target && target !== details.url && /^https?:/i.test(target)) {
        return { redirectUrl: target };
      }
    }
    return {};
  },

  ensureListener() {
    if (this.listenerAttached || !_browser.webRequest || !_browser.webRequest.onBeforeRequest) return;
    _browser.webRequest.onBeforeRequest.addListener(
      (details) => this.handleRequest(details),
      { urls: ['<all_urls>'] },
      ['blocking']
    );
    this.listenerAttached = true;
  },
};

function createMv2DnrAdapter() {
  return {
    MAX_NUMBER_OF_DYNAMIC_RULES: 50000,
    MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES: 50000,
    async getDynamicRules() {
      return mv2Engine.dynamicRules;
    },
    async updateDynamicRules({ removeRuleIds = [], addRules = [] } = {}) {
      const removeSet = new Set(removeRuleIds);
      mv2Engine.dynamicRules = mv2Engine.dynamicRules
        .filter(rule => !removeSet.has(rule.id))
        .concat(addRules);
    },
  };
}

async function loadMv2StaticRules(list) {
  if (!list || !list.file) return [];
  if (mv2Engine.staticCache.has(list.id)) return mv2Engine.staticCache.get(list.id);
  try {
    const response = await fetch(_browser.runtime.getURL(list.file));
    if (!response.ok) return [];
    const rules = await response.json();
    if (Array.isArray(rules)) {
      mv2Engine.staticCache.set(list.id, rules);
      return rules;
    }
  } catch (e) {}
  return [];
}

async function syncMv2AdBlockState(options = {}) {
  mv2Engine.ensureListener();
  const { enabled, trustedEnabled, pausedSites, filters } = await getAdBlockState();
  const lists = await loadAdBlockLists();
  const staticLists = lists.filter(list => !list.remoteUrl);
  const mv2Api = createMv2DnrAdapter();

  const staticRuleArrays = [];
  if (enabled) {
    for (const list of staticLists) {
      if (filters[list.id]) {
        staticRuleArrays.push(await loadMv2StaticRules(list));
      }
    }
  }

  try {
    await syncRemoteFilters(mv2Api, {
      enabled,
      filters,
      lists,
      existingDynamicRules: mv2Engine.dynamicRules,
      forceIds: options.forceRemoteIds instanceof Set ? options.forceRemoteIds : new Set(),
    });
  } catch (e) {}

  mv2Engine.setRules(staticRuleArrays, mv2Engine.dynamicRules, enabled, trustedEnabled ? pausedSites : []);
}

async function syncAdBlockState(options = {}) {
  const api = _browser.declarativeNetRequest;
  if (!api) {
    if (_browser.webRequest && _browser.webRequest.onBeforeRequest) {
      await syncMv2AdBlockState(options);
    }
    return;
  }
  const { enabled, trustedEnabled, pausedSites, filters } = await getAdBlockState();
  const lists = await loadAdBlockLists();
  const staticLists = lists.filter(list => !list.remoteUrl);
  const validStaticIds = new Set(staticLists.map(list => list.id));

  const enableRulesetIds = new Set();
  const disableRulesetIds = new Set();

  for (const list of staticLists) {
    if (enabled && filters[list.id]) enableRulesetIds.add(list.id);
    else disableRulesetIds.add(list.id);
  }

  // Retire rulesets that disappeared from the catalogue (for example the old
  // single "turkiye" list) so they cannot linger enabled.
  try {
    const current = await api.getEnabledRulesets();
    for (const id of current) {
      if (!validStaticIds.has(id)) disableRulesetIds.add(id);
    }
  } catch (e) {}

  for (const id of enableRulesetIds) disableRulesetIds.delete(id);

  try {
    await api.updateEnabledRulesets({
      enableRulesetIds: [...enableRulesetIds],
      disableRulesetIds: [...disableRulesetIds],
    });
  } catch (e) {}

  let existingDynamicRules = [];
  try {
    existingDynamicRules = await api.getDynamicRules();
    // `allowAllRequests` on the main frame covers every subresource in the
    // page, so one low-maintenance rule per paused site is enough.
    const removeRuleIds = existingDynamicRules
      .filter(rule => rule.id >= ADBLOCK_ALLOW_RULE_BASE && rule.id < ADBLOCK_REMOTE_RULE_BASE)
      .map(rule => rule.id);
    const addRules = (enabled && trustedEnabled ? pausedSites : []).map((domain, index) => ({
      id: ADBLOCK_ALLOW_RULE_BASE + index,
      priority: 100,
      action: { type: 'allowAllRequests' },
      condition: {
        requestDomains: [domain],
        resourceTypes: ['main_frame', 'sub_frame'],
      },
    }));
    if (removeRuleIds.length > 0 || addRules.length > 0) {
      await api.updateDynamicRules({ removeRuleIds, addRules });
    }
  } catch (e) {}

  try {
    await syncRemoteFilters(api, {
      enabled,
      filters,
      lists,
      existingDynamicRules,
      forceIds: options.forceRemoteIds instanceof Set ? options.forceRemoteIds : new Set(),
    });
  } catch (e) {}
}

// Rapid toggle clicks could otherwise finish out of order; serialise them.
let adBlockSyncQueue = Promise.resolve();
function scheduleAdBlockSync(options = {}) {
  adBlockSyncQueue = adBlockSyncQueue.then(() => syncAdBlockState(options)).catch(() => {});
  return adBlockSyncQueue;
}

_browser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (changes[ADBLOCK_KEY] || changes[ADBLOCK_PAUSED_KEY] || changes[ADBLOCK_TRUSTED_KEY] || changes[ADBLOCK_FILTERS_KEY]) {
    scheduleAdBlockSync();
  }
  if (changes[ADBLOCK_KEY] || changes[ADBLOCK_PAUSED_KEY] || changes[ADBLOCK_TRUSTED_KEY]) {
    refreshAllActionIcons();
  }
  if (changes[CONTEXT_MENU_KEY] || changes[ADBLOCK_KEY] || changes[ADBLOCK_PAUSED_KEY] || changes[ADBLOCK_TRUSTED_KEY]) {
    scheduleContextMenuRefresh();
  }
});


// ── Automatic remote update checks ──────────────────────────────────────────
// Periodically poll the local-file lists for upstream changes. The check is
// conditional (If-None-Match), so an unchanged source answers 304 and nothing
// is re-downloaded. Manual refreshes reuse the same code path via
// `refreshRemoteFilter`.
let remoteUpdateCheckPromise = null;
let remoteUpdateTimer = null;

// Shared by the automatic timer and the panel's "check for updates" button.
// Only lists with a bundled local copy can be checked cheaply: the remote
// source answers 304 (If-None-Match) when nothing changed upstream, so an
// up-to-date list costs one conditional request and no download.
async function checkRemoteFilterUpdates(requestedListId = '') {
  const state = await getAdBlockState();
  const lists = await loadAdBlockLists();
  const results = [];
  const changedIds = new Set();

  for (const list of lists) {
    if (!list.remoteUrl || !list.localFile) continue;
    // Manual-only lists are deliberately left alone by background/global
    // checks; their remote source is contacted only via refreshRemoteFilter.
    if (list.manualUpdateOnly) continue;
    if (requestedListId && list.id !== requestedListId) continue;
    if (!state.enabled || !state.filters[list.id]) continue;
    try {
      const check = await checkRemoteFilterUpdate(list);
      results.push({ listId: list.id, updated: check.updated, noUpdate: check.noUpdate });
      if (check.updated) changedIds.add(list.id);
    } catch (err) {
      results.push({ listId: list.id, updated: false, noUpdate: false, error: err?.message || 'Failed to check' });
    }
  }

  await _browser.storage.local.set({ [ADBLOCK_REMOTE_UPDATE_CHECK_KEY]: Date.now() }).catch(() => {});
  if (changedIds.size > 0) {
    await scheduleAdBlockSync({ forceRemoteIds: changedIds });
  }
  return results;
}

async function runRemoteUpdateCheck() {
  if (remoteUpdateCheckPromise) return remoteUpdateCheckPromise;

  remoteUpdateCheckPromise = (async () => {
    try {
      return await checkRemoteFilterUpdates();
    } catch (err) {
      return [];
    } finally {
      remoteUpdateCheckPromise = null;
    }
  })();

  return remoteUpdateCheckPromise;
}

function startRemoteUpdateSchedule(intervalMs = ADBLOCK_UPDATE_CHECK_INTERVAL_MS) {
  if (remoteUpdateTimer) clearInterval(remoteUpdateTimer);
  remoteUpdateTimer = setInterval(() => {
    runRemoteUpdateCheck().catch(() => {});
  }, intervalMs);
}


// ── Statistics ──────────────────────────────────────────────────────────────
// Hidden-element activity is aggregated per local calendar day. The chart is
// based on real events; on first use, elements already hidden at that moment
// are recorded as a one-day baseline so the first chart is not misleadingly
// empty.

function localDayKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function normalizeDayMap(value) {
  const daily = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return daily;
  for (const [key, count] of Object.entries(value)) {
    const amount = Number(count);
    if (/^\d{4}-\d{2}-\d{2}$/.test(key) && Number.isFinite(amount) && amount > 0) {
      daily[key] = Math.round(amount);
    }
  }
  return daily;
}

function normalizeStats(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

  const daily = normalizeDayMap(value.daily);
  // Cosmetic filtering was added after the first statistics release. Older
  // records simply have no cleaned series yet.
  const cleanedDaily = normalizeDayMap(value.cleanedDaily);

  const sum = Object.values(daily).reduce((total, amount) => total + amount, 0);
  const cleanedSum = Object.values(cleanedDaily).reduce((total, amount) => total + amount, 0);
  const storedTotal = Number(value.totalHidden);
  const storedCleaned = Number(value.totalCleaned);
  return {
    version: STATS_VERSION,
    since: /^\d{4}-\d{2}-\d{2}$/.test(value.since) ? value.since : localDayKey(),
    updated: /^\d{4}-\d{2}-\d{2}$/.test(value.updated) ? value.updated : localDayKey(),
    baseline: Number.isFinite(Number(value.baseline))
      ? Math.max(0, Math.round(Number(value.baseline)))
      : 0,
    totalHidden: Number.isFinite(storedTotal)
      ? Math.max(0, Math.round(storedTotal), sum)
      : sum,
    totalCleaned: Number.isFinite(storedCleaned)
      ? Math.max(0, Math.round(storedCleaned), cleanedSum)
      : cleanedSum,
    daily,
    cleanedDaily,
  };
}

function pruneDayMap(daily) {
  const keys = Object.keys(daily).sort();
  if (keys.length <= STATS_MAX_DAYS) return;
  const keep = new Set(keys.slice(-STATS_MAX_DAYS));
  for (const key of keys) {
    if (!keep.has(key)) delete daily[key];
  }
}

function pruneStats(stats) {
  pruneDayMap(stats.daily);
  pruneDayMap(stats.cleanedDaily);
  return stats;
}

// Reads the current per-origin selector lists, migrating legacy per-URL keys
// on the way. Shared by the Sites view and by statistics initialization.
async function readHiddenSites() {
  const all = await _browser.storage.local.get(null).catch(() => ({}));
  const selectorsByOrigin = new Map();
  const legacyKeysToRemove = [];

  for (const [key, value] of Object.entries(all)) {
    if (!Array.isArray(value) || value.length === 0) continue;

    if (key.startsWith('dh_site:')) {
      const origin = key.replace('dh_site:', '');
      const set = selectorsByOrigin.get(origin) || new Set();
      for (const selector of value) set.add(selector);
      selectorsByOrigin.set(origin, set);
      continue;
    }

    if (key.startsWith('http://') || key.startsWith('https://')) {
      try {
        const origin = new URL(key).origin;
        const set = selectorsByOrigin.get(origin) || new Set();
        for (const selector of value) set.add(selector);
        selectorsByOrigin.set(origin, set);
        legacyKeysToRemove.push(key);
      } catch (e) {}
    }
  }

  // Only write when legacy per-URL keys actually need migrating. Re-writing
  // every dh_site: key on each read would fire storage.onChanged in a loop.
  if (legacyKeysToRemove.length > 0) {
    const write = {};
    for (const [origin, set] of selectorsByOrigin.entries()) {
      write[`dh_site:${origin}`] = Array.from(set);
    }
    await _browser.storage.local.set(write).catch(() => {});
    await _browser.storage.local.remove(legacyKeysToRemove).catch(() => {});
  }

  const sites = [];
  let totalHidden = 0;
  for (const [origin, set] of selectorsByOrigin.entries()) {
    const count = set.size;
    if (count === 0) continue;
    sites.push({ origin, count });
    totalHidden += count;
  }

  sites.sort((a, b) => b.count - a.count || a.origin.localeCompare(b.origin));
  return { sites, totalHidden };
}

let statsInitPromise = null;
function ensureStatsInitialized() {
  if (statsInitPromise) return statsInitPromise;

  const task = (async () => {
    const data = await _browser.storage.local.get(STATS_KEY).catch(() => ({}));
    const existing = normalizeStats(data[STATS_KEY]);
    if (existing) return existing;

    const { totalHidden } = await readHiddenSites();
    const today = localDayKey();
    const stats = {
      version: STATS_VERSION,
      since: today,
      updated: today,
      baseline: totalHidden,
      totalHidden,
      totalCleaned: 0,
      daily: totalHidden > 0 ? { [today]: totalHidden } : {},
      cleanedDaily: {},
    };

    await _browser.storage.local.set({ [STATS_KEY]: stats }).catch(() => {});
    return stats;
  })();

  statsInitPromise = task.finally(() => {
    statsInitPromise = null;
  });
  return statsInitPromise;
}

// Serialise increments so two hidden elements in quick succession cannot
// overwrite each other's counter update.
let statsWriteQueue = Promise.resolve();
function recordHiddenEvent(count = 1) {
  const amount = Math.max(0, Math.round(Number(count) || 0));
  if (!amount) return statsWriteQueue;

  statsWriteQueue = statsWriteQueue.then(async () => {
    const stats = await ensureStatsInitialized();
    const today = localDayKey();
    stats.daily[today] = (stats.daily[today] || 0) + amount;
    stats.totalHidden += amount;
    stats.updated = today;
    pruneStats(stats);
    await _browser.storage.local.set({ [STATS_KEY]: stats }).catch(() => {});
  }).catch(() => {});

  return statsWriteQueue;
}

// Cosmetic counts arrive on page load, so they are buffered for a few seconds
// instead of writing storage on every navigation. getStatistics flushes the
// buffer first, so the panel never shows a stale number.
const CLEAN_FLUSH_DELAY = 6000;
const CLEAN_PER_PAGE_CAP = 250;
let pendingClean = new Map();
let cleanFlushTimer = null;

function recordCleanEvent(count = 1) {
  const amount = Math.min(
    CLEAN_PER_PAGE_CAP,
    Math.max(0, Math.round(Number(count) || 0))
  );
  if (!amount) return;

  const today = localDayKey();
  pendingClean.set(today, (pendingClean.get(today) || 0) + amount);

  if (!cleanFlushTimer) {
    cleanFlushTimer = setTimeout(() => {
      cleanFlushTimer = null;
      flushCleanEvents();
    }, CLEAN_FLUSH_DELAY);
  }
}

function flushCleanEvents() {
  if (pendingClean.size === 0) return statsWriteQueue;

  const batch = pendingClean;
  pendingClean = new Map();
  if (cleanFlushTimer) {
    clearTimeout(cleanFlushTimer);
    cleanFlushTimer = null;
  }

  statsWriteQueue = statsWriteQueue.then(async () => {
    const stats = await ensureStatsInitialized();
    for (const [day, amount] of batch) {
      stats.cleanedDaily[day] = (stats.cleanedDaily[day] || 0) + amount;
      stats.totalCleaned += amount;
    }
    stats.updated = localDayKey();
    pruneStats(stats);
    await _browser.storage.local.set({ [STATS_KEY]: stats }).catch(() => {});
  }).catch(() => {});

  return statsWriteQueue;
}

// Resets all counters without touching the hidden elements themselves. Buffered
// cosmetic counts are dropped so they cannot repopulate the new statistics.
async function clearStatistics() {
  pendingClean = new Map();
  if (cleanFlushTimer) {
    clearTimeout(cleanFlushTimer);
    cleanFlushTimer = null;
  }

  if (statsInitPromise) await statsInitPromise.catch(() => {});

  const today = localDayKey();
  const fresh = {
    version: STATS_VERSION,
    since: today,
    updated: today,
    baseline: 0,
    totalHidden: 0,
    totalCleaned: 0,
    daily: {},
    cleanedDaily: {},
  };

  statsWriteQueue = statsWriteQueue.then(async () => {
    await _browser.storage.local.set({ [STATS_KEY]: fresh }).catch(() => {});
  }).catch(() => {});

  await statsWriteQueue;
  return fresh;
}


// ── Message handler ──────────────────────────────────────────────────────────
_browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      const tabId = sender.tab?.id;

      if (message.action === 'getPickMode' && tabId != null) {
        const active = await getPickMode(tabId);
        sendResponse({ active });

      } else if (message.action === 'setPickMode' && tabId != null) {
        await setPickMode(tabId, message.active);
        sendResponse({ ok: true });

      } else if (message.action === 'getHiddenElements') {
        // Popup asking for count on active tab
        const [tab] = await _browser.tabs.query({ active: true, currentWindow: true });
        if (!tab?.url || !isInjectableTab(tab)) {
          // Restricted page (chrome://, about:, etc.) — return empty state
          sendResponse({ elements: [], count: 0, pickMode: false, url: '', restricted: true });
          return;
        }
        const url = normalizeUrl(tab.url);
        const siteKey = getSiteKey(tab.url);
        const data = await _browser.storage.local.get([siteKey, url]).catch(() => ({}));
        let elements = (siteKey && data[siteKey]) || [];

        if (siteKey && elements.length === 0 && (data[url] || []).length > 0) {
          elements = Array.from(new Set(data[url]));
          await _browser.storage.local.set({ [siteKey]: elements }).catch(() => {});
          await _browser.storage.local.remove(url).catch(() => {});
        }

        const pickMode = tab.id != null ? await getPickMode(tab.id) : false;
        sendResponse({ elements, count: elements.length, pickMode, url });

      } else if (message.action === 'addHiddenElement') {
        const url = normalizeUrl(message.url);
        const siteKey = getSiteKey(message.url);
        if (!siteKey) {
          sendResponse({ count: 0 });
          return;
        }
        const data = await _browser.storage.local.get(siteKey).catch(() => ({}));
        const elements = data[siteKey] || [];
        if (!elements.includes(message.selector)) {
          // Make sure an existing hidden total is captured before this new
          // element is written, otherwise the baseline would double-count it.
          await ensureStatsInitialized();
          elements.push(message.selector);
          await _browser.storage.local.set({ [siteKey]: elements });
          await recordHiddenEvent(1);
        }
        await updateBadge(tabId, elements.length);
        sendResponse({ count: elements.length });

      } else if (message.action === 'undoLast') {
        const [tab] = await _browser.tabs.query({ active: true, currentWindow: true });
        const siteKey = getSiteKey(tab.url);
        const data = await _browser.storage.local.get(siteKey).catch(() => ({}));
        let elements = (siteKey && data[siteKey]) || [];
        const removed = elements.pop();
        if (siteKey) await _browser.storage.local.set({ [siteKey]: elements });
        if (tab?.id) await updateBadge(tab.id, elements.length);
        sendResponse({ removed, count: elements.length });

      } else if (message.action === 'restoreAll') {
        const [tab] = await _browser.tabs.query({ active: true, currentWindow: true });
        const origin = normalizeOrigin(tab.url);
        const siteKey = getSiteKey(tab.url);

        const removeKeys = [];
        if (siteKey) removeKeys.push(siteKey);
        if (origin) {
          const all = await _browser.storage.local.get(null).catch(() => ({}));
          for (const k of Object.keys(all)) {
            if (k.startsWith(origin)) removeKeys.push(k);
          }
        }
        if (removeKeys.length > 0) await _browser.storage.local.remove(removeKeys).catch(() => {});

        if (tab?.id) await updateBadge(tab.id, 0);
        sendResponse({ ok: true });

      } else if (message.action === 'togglePickModeFromPopup') {
        const [tab] = await _browser.tabs.query({ active: true, currentWindow: true });
        if (!tab?.id || !isInjectableTab(tab)) {
          sendResponse({ ok: false, restricted: true });
          return;
        }
        const current = await getPickMode(tab.id);
        const next = !current;
        await setPickMode(tab.id, next);
        // Ensure content script is loaded, then forward the command
        const ready = await ensureContentScript(tab.id);
        if (!ready) {
          await setPickMode(tab.id, false);
          sendResponse({ ok: false, restricted: true });
          return;
        }
        try {
          await _browser.tabs.sendMessage(tab.id, { action: 'setPickMode', active: next });
        } catch (msgErr) {
          // Content script injected but not yet ready — give it a tick
          await delay(150);
          await _browser.tabs.sendMessage(tab.id, { action: 'setPickMode', active: next });
        }
        sendResponse({ active: next });

      } else if (message.action === 'mobileMenuToggleSite') {
        await toggleContextMenuSite({ url: message.url || sender.tab?.url });
        sendResponse({ ok: true });

      } else if (message.action === 'mobileMenuToggleProtection') {
        await toggleContextMenuProtection();
        sendResponse({ ok: true });

      } else if (message.action === 'mobileMenuOpenSettings') {
        await openOdakSettings();
        sendResponse({ ok: true });

      } else if (message.action === 'getAllSitesData') {
        const { sites, totalHidden } = await readHiddenSites();
        sendResponse({ sites, totalHidden });

      } else if (message.action === 'refreshCosmeticCss' && tabId != null) {
        // Sent by content.js on load, SPA host changes and filter changes.
        let host = typeof message.host === 'string'
          ? message.host.trim().toLowerCase().replace(/\.$/, '')
          : '';
        if (!host && sender.tab?.url) {
          try {
            host = new URL(sender.tab.url).hostname.toLowerCase().replace(/\.$/, '');
          } catch (e) {}
        }
        if (!host) {
          sendResponse({ ok: false, error: 'Missing host' });
          return;
        }
        const token = typeof message.token === 'string' ? message.token : '';
        const result = await enqueueCosmeticTabUpdate(tabId, () =>
          refreshCosmeticCssForTab(tabId, host, token)
        );
        if (result.restricted) {
          sendResponse({ ok: false, restricted: true, selectorCount: result.compiled.selectorCount });
          return;
        }
        sendResponse({ ok: true, selectorCount: result.compiled.selectorCount });

      } else if (message.action === 'recordCleanEvent' && tabId != null) {
        // Reported by content.js as cosmetic slots are counted on the page.
        recordCleanEvent(message.count);
        sendResponse({ ok: true });

      } else if (message.action === 'checkMailTrackers') {
        // Webmail pages ask which candidate image URLs belong to known email
        // tracking pixels (Gmail hides the real URL in the fragment).
        const urls = Array.isArray(message.urls)
          ? message.urls.filter(url => typeof url === 'string' && url).slice(0, 60)
          : [];
        const state = await getAdBlockState();
        let active = state.enabled && state.filters[MAIL_TRACKING_LIST_ID] === true;
        if (active && sender.tab?.url) {
          active = !(await isProtectionOffForUrl(sender.tab.url));
        }
        const matches = active && urls.length
          ? await matchMailTrackerUrls(urls)
          : urls.map(() => false);
        sendResponse({ matches });

      } else if (message.action === 'getStatistics') {
        await flushCleanEvents();
        const stats = await ensureStatsInitialized();
        const { sites, totalHidden } = await readHiddenSites();
        sendResponse({ stats, current: { sites, totalHidden } });

      } else if (message.action === 'clearStatistics') {
        const stats = await clearStatistics();
        sendResponse({ ok: true, stats });

      } else if (message.action === 'refreshRemoteFilter') {
        const listId = typeof message.listId === 'string' ? message.listId : '';
        if (!listId) {
          sendResponse({ ok: false, error: 'Missing listId' });
          return;
        }
        const lists = await loadAdBlockLists();
        const list = lists.find(item => item.id === listId);
        if (!list) {
          sendResponse({ ok: false, error: 'Unknown list' });
          return;
        }

        if (!list.localFile) {
          // Lists without a bundled local copy simply re-fetch from their source.
          await scheduleAdBlockSync({ forceRemoteIds: new Set([listId]) });
          sendResponse({ ok: true, updated: true });
          return;
        }

        const check = await checkRemoteFilterUpdate(list);
        if (check.noUpdate) {
          // Upstream is unchanged: the local file stays as it is and the remote
          // content is not downloaded at all.
          sendResponse({ ok: true, updated: false });
          return;
        }

        await scheduleAdBlockSync({ forceRemoteIds: new Set([listId]) });
        sendResponse({ ok: true, updated: true });

      } else if (message.action === 'checkRemoteUpdates') {
        const requestedListId = typeof message.listId === 'string' ? message.listId : '';
        const results = await checkRemoteFilterUpdates(requestedListId);
        sendResponse({ ok: true, results });

      } else if (message.action === 'setAutoUpdateInterval') {
        const intervalMs = Number(message.intervalMs);
        const nextMs = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 0;
        await _browser.storage.local.set({ [ADBLOCK_AUTO_UPDATE_INTERVAL_KEY]: nextMs }).catch(() => {});
        if (nextMs > 0) startRemoteUpdateSchedule(nextMs);
        else if (remoteUpdateTimer) {
          clearInterval(remoteUpdateTimer);
          remoteUpdateTimer = null;
        }
        sendResponse({ ok: true, intervalMs: nextMs });

      } else if (message.action === 'clearAllSites') {
        // Remove all hidden element data across all sites
        const all = await _browser.storage.local.get(null).catch(() => ({}));
        const removeKeys = Object.keys(all).filter(
          k => k.startsWith('dh_site:') || k.startsWith('http://') || k.startsWith('https://')
        );
        if (removeKeys.length > 0) {
          await _browser.storage.local.remove(removeKeys).catch(() => {});
        }
        await notifyTabsAllSitesCleared();
        sendResponse({ ok: true });

      } else if (message.action === 'clearSiteData') {
        // Remove hidden element data for a specific site origin
        const origin = message.origin;
        const siteKey = `dh_site:${origin}`;
        const all = await _browser.storage.local.get(null).catch(() => ({}));
        const removeKeys = [siteKey];
        for (const k of Object.keys(all)) {
          if (
            (k.startsWith('http://') || k.startsWith('https://')) &&
            k.startsWith(origin) &&
            Array.isArray(all[k])
          ) {
            removeKeys.push(k);
          }
        }
        await _browser.storage.local.remove(removeKeys).catch(() => {});
        await notifyTabsSiteCleared(origin);
        sendResponse({ ok: true });

      } else {
        sendResponse({ ok: false, error: 'Unknown action' });
      }
    } catch (err) {
      console.error('[DistractionHider] background error:', err);
      sendResponse({ ok: false, error: err.message });
    }
  })();
  return true; // Keep message channel open for async response
});

// ── Tab cleanup & badge sync ─────────────────────────────────────────────────
_browser.tabs.onRemoved.addListener(async (tabId) => {
  const key = `pickMode_${tabId}`;
  await _sessionStorage.remove(key).catch(() => {});
  cosmeticTabCss.delete(tabId);
  cosmeticTabQueues.delete(tabId);
});

// Tabs that were already open when the extension was installed/updated keep
// running without content scripts (browsers only inject them on page load), so
// keyboard shortcuts would silently do nothing there until the page is
// reloaded or the popup is opened. Inject into those tabs right away.
async function injectContentScriptIntoOpenTabs() {
  const tabs = await _browser.tabs.query({}).catch(() => []);
  for (const tab of tabs) {
    if (!tab?.id || !isInjectableTab(tab)) continue;
    try {
      await ensureContentScript(tab.id);
    } catch (e) {}
  }
}

_browser.runtime.onInstalled.addListener(() => {
  injectContentScriptIntoOpenTabs();
  scheduleAdBlockSync();
  refreshAllActionIcons();
  ensureStatsInitialized().catch(() => {});
  (async () => {
    const stored = await _browser.storage.local.get(ADBLOCK_AUTO_UPDATE_INTERVAL_KEY).catch(() => ({}));
    const ms = Number(stored[ADBLOCK_AUTO_UPDATE_INTERVAL_KEY]);
    startRemoteUpdateSchedule(Number.isFinite(ms) && ms > 0 ? ms : ADBLOCK_UPDATE_CHECK_INTERVAL_MS);
  })().catch(() => {});
  runRemoteUpdateCheck().catch(() => {});
});

_browser.runtime.onStartup.addListener(() => {
  scheduleAdBlockSync();
  refreshAllActionIcons();
  ensureStatsInitialized().catch(() => {});
  (async () => {
    const stored = await _browser.storage.local.get(ADBLOCK_AUTO_UPDATE_INTERVAL_KEY).catch(() => ({}));
    const ms = Number(stored[ADBLOCK_AUTO_UPDATE_INTERVAL_KEY]);
    startRemoteUpdateSchedule(Number.isFinite(ms) && ms > 0 ? ms : ADBLOCK_UPDATE_CHECK_INTERVAL_MS);
  })().catch(() => {});
  runRemoteUpdateCheck().catch(() => {});
});

async function syncBadgeForTab(tabId) {
  try {
    const tab = await _browser.tabs.get(tabId);
    if (!tab?.url) return;
    await refreshActionIcon(tabId, tab.url);
    if (!isInjectableTab(tab)) {
      await updateBadge(tabId, 0);
      return;
    }
    const url = normalizeUrl(tab.url);
    const siteKey = getSiteKey(tab.url);
    const data = await _browser.storage.local.get([siteKey, url]).catch(() => ({}));
    let elements = (siteKey && data[siteKey]) || [];
    if (siteKey && elements.length === 0 && (data[url] || []).length > 0) {
      elements = Array.from(new Set(data[url]));
      await _browser.storage.local.set({ [siteKey]: elements }).catch(() => {});
      await _browser.storage.local.remove(url).catch(() => {});
    }
    await updateBadge(tabId, elements.length);
  } catch (e) {}
}

async function notifyTabsSiteCleared(origin) {
  try {
    const tabs = await _browser.tabs.query({}).catch(() => []);
    for (const tab of tabs) {
      if (!tab?.id || !tab?.url || !isInjectableTab(tab)) continue;
      const tabOrigin = normalizeOrigin(tab.url);
      if (tabOrigin !== origin) continue;
      await updateBadge(tab.id, 0);
      try {
        await _browser.tabs.sendMessage(tab.id, { action: 'siteDataCleared', origin });
      } catch (e) {}
    }
  } catch (e) {}
}

async function notifyTabsAllSitesCleared() {
  try {
    const tabs = await _browser.tabs.query({}).catch(() => []);
    for (const tab of tabs) {
      if (!tab?.id || !tab?.url || !isInjectableTab(tab)) continue;
      await updateBadge(tab.id, 0);
      try {
        await _browser.tabs.sendMessage(tab.id, { action: 'allSitesCleared' });
      } catch (e) {}
    }
  } catch (e) {}
}

_browser.tabs.onActivated.addListener((activeInfo) => {
  syncBadgeForTab(activeInfo.tabId);
  scheduleContextMenuRefresh();
});

_browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete') {
    syncBadgeForTab(tabId);
    scheduleContextMenuRefresh();
  } else if (changeInfo.url) {
    refreshActionIcon(tabId, changeInfo.url);
    scheduleContextMenuRefresh();
  }
});

if (_browser.windows && _browser.windows.onFocusChanged) {
  _browser.windows.onFocusChanged.addListener(() => {
    scheduleContextMenuRefresh();
  });
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Returns true if we are allowed to inject content scripts into this tab.
 * Blocked: chrome://, edge://, about:, moz-extension://, chrome-extension://, data:, etc.
 */
function isInjectableTab(tab) {
  const url = tab?.url;
  if (!url) return false;
  const blocked = [
    'chrome://', 'chrome-extension://', 'chrome-search://',
    'chrome-untrusted://', 'edge://', 'devtools://',
    'moz-extension://', 'about:', 'view-source:',
    'data:', 'javascript:', 'blob:',
    'file://',   // file:// requires extra permission
  ];
  return !blocked.some(prefix => url.startsWith(prefix));
}

async function isTabInjectable(tabId) {
  if (tabId == null || !_browser.tabs || typeof _browser.tabs.get !== 'function') return false;
  try {
    const tab = await _browser.tabs.get(tabId);
    return Boolean(tab && isInjectableTab(tab));
  } catch (e) {
    return false;
  }
}

/**
 * Ensures the content script is running in `tabId`.
 * If `tabs.sendMessage` fails with 'Receiving end does not exist', the script
 * is injected programmatically via scripting.executeScript.
 */
async function ensureContentScript(tabId) {
  try {
    // Ping the content script — if it's alive it will respond.
    await _browser.tabs.sendMessage(tabId, { action: 'getStatus' });
    return true;
  } catch {
    if (!(await isTabInjectable(tabId))) return false;
    // Not loaded yet — inject now
    try {
      if (_browser.scripting) {
        await _browser.scripting.executeScript({
          target: { tabId },
          files: ['cosmetic.js', 'content.js'],
        });
        await _browser.scripting.insertCSS({
          target: { tabId },
          files: ['adblock.css', 'content.css'],
        });
      } else {
        for (const file of ['cosmetic.js', 'content.js']) {
          await _browser.tabs.executeScript(tabId, { file });
        }
        for (const file of ['adblock.css', 'content.css']) {
          await _browser.tabs.insertCSS(tabId, { file });
        }
      }
      return true;
    } catch (e) {
      // Navigating to a restricted page between the check and injection is
      // expected; let callers treat it like any other non-injectable tab.
      if (!(await isTabInjectable(tabId))) return false;
      throw e;
    }
  }
}

const delay = (ms) => new Promise(r => setTimeout(r, ms));

function normalizeUrl(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    // Strip hash for storage key — hash changes don't load new elements
    return `${u.origin}${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

function normalizeOrigin(url) {
  if (!url) return '';
  try {
    const u = new URL(url);
    return u.origin;
  } catch {
    return '';
  }
}

function getSiteKey(url) {
  const origin = normalizeOrigin(url);
  return origin ? `dh_site:${origin}` : '';
}

async function updateBadge(tabId, count) {
  if (!tabId) return;
  const text = count > 0 ? count.toString() : '';
  await updateActionApi('setBadgeText', { tabId, text });
}
