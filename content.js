/**
 * content.js — Distraction Hider Content Script
 *
 * Responsibilities:
 *  1. Re-hide persisted elements on page load (silently)
 *  2. Toggle "Pick Mode" on/off when instructed by popup/background
 *  3. In Pick Mode: highlight hovered DOM elements with a glowing border
 *  4. On click: trigger Particle Dissolution effect, then hide element
 *  5. Notify background to persist the hidden element selector
 */

(() => {
  'use strict';

  const _browser = typeof browser !== 'undefined' ? browser : chrome;

  // ── Extension API helpers ─────────────────────────────────────────────────
  // After the extension is reloaded/updated, this content script keeps running in
  // the page while its extension context is gone — chrome.* calls then throw
  // *synchronously* ("Extension context invalidated"), so `.catch()` alone is not
  // enough. Every call goes through these guards and fails quietly instead.
  function safeCall(fn, fallback) {
    try {
      const result = fn();
      if (result && typeof result.then === 'function') return result.catch(() => fallback);
      return Promise.resolve(fallback);
    } catch (e) {
      return Promise.resolve(fallback);
    }
  }

  function sendToBackground(message) {
    return safeCall(() => _browser.runtime.sendMessage(message));
  }

  function storageGet(keys) {
    return safeCall(() => _browser.storage.local.get(keys), {});
  }

  function storageSet(items) {
    return safeCall(() => _browser.storage.local.set(items));
  }

  function storageRemove(keys) {
    return safeCall(() => _browser.storage.local.remove(keys));
  }

  function getMsg(key, fallback = '') {
    try {
      return _browser.i18n.getMessage(key) || fallback;
    } catch (e) {
      return fallback;
    }
  }

  // ── State ────────────────────────────────────────────────────────────────
  let pickModeActive = false;
  let hoveredEl = null;
  let isAnimating = false;
  let hiddenSelectors = [];
  let actionBarEl = null;
  let pickShieldEl = null;
  let mobileMenuEl = null;
  let mobileMenuEnabled = true;
  let mobileMenuOpenedAt = 0;
  let suppressLongPressClick = false;
  let scrollUnlockState = null;
  let domObserver = null;
  let rehideTimer = null;
  let lastSeenUrl = window.location.href;
  let currentSiteKey = null;
  let adBlockRequestId = 0;
  let adBlockApplied = false;
  let cosmeticIdleScheduled = false;
  let cosmeticDelayedTimer = null;
  let cosmeticCountedTotal = 0;
  let currentCosmeticHost = '';
  let adCleanupTimer = null;
  let cookieCleanupTimer = null;
  let cookieCleanupLastRun = 0;
  let mailTrackingEnabled = false;
  let mailPixelTimer = null;
  let mailPixelScanning = false;
  let mailPixelChecked = new WeakMap();
  const cosmeticPageToken = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const cosmeticSeen = new WeakSet();
  const COSMETIC_PAGE_CAP = 250;
  const SHORTCUT_STORAGE_KEY = 'dh_keyboardShortcuts';
  const ADBLOCK_STORAGE_KEY = 'dh_adBlocking';
  const ADBLOCK_PAUSED_KEY = 'dh_adBlockSites';
  const ADBLOCK_TRUSTED_KEY = 'dh_trustedSitesEnabled';
  const ADBLOCK_FILTERS_KEY = 'dh_filterLists';
  const ADBLOCK_OFF_CLASS = 'dh-adblock-off';
  const COSMETIC_HOST_ATTR = 'data-dh-cosmetic-host';
  const AD_COLLAPSED_CLASS = 'dh-ad-collapsed';
  const COOKIE_COLLAPSED_CLASS = 'dh-cookie-collapsed';
  const CONTEXT_MENU_KEY = 'dh_contextMenu';
  const IS_ANDROID = /Android/i.test(navigator.userAgent);
  const MAIL_TRACKING_FILTER_ID = 'adguard-mail-tracking-protection';
  const MAIL_PIXEL_PLACEHOLDER = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const MAIL_BODY_SELECTORS = [
    'div.a3s',
    '[role="main"]',
    '[aria-label*="Message body" i]',
    '[data-app-section="MessageBody"]',
    '.allowTextSelection',
  ];
  // Use the platform's conventional modifier for the primary shortcuts:
  //   macOS  -> Command (⌘ / Meta)
  //   Windows/Linux -> Control (Ctrl)
  const IS_MAC = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
  const PRIMARY_MODIFIER = IS_MAC ? 'Meta' : 'Control';

  // Shortcuts are stored as strings like "Control+Alt+Shift+Meta+K". Modifiers are
  // always listed in this order so recorded values and defaults compare equal.
  const MODIFIER_ORDER = ['Control', 'Alt', 'Shift', 'Meta'];
  function normalizeShortcut(shortcut) {
    if (!shortcut) return shortcut;
    const parts = shortcut.split('+');
    const modifiers = MODIFIER_ORDER.filter(mod => parts.includes(mod));
    const keys = parts.filter(part => !MODIFIER_ORDER.includes(part));
    return [...modifiers, ...keys].join('+');
  }
  function normalizeShortcutMap(map) {
    const out = {};
    for (const [id, value] of Object.entries(map || {})) {
      if (value) out[id] = normalizeShortcut(value);
    }
    return out;
  }

  const DEFAULT_SHORTCUTS = {
    togglePickMode: normalizeShortcut(`${PRIMARY_MODIFIER}+Shift+P`),
    exitPickMode: 'Escape',
    undoLast: normalizeShortcut(`${PRIMARY_MODIFIER}+Shift+Z`),
    restoreAll: normalizeShortcut(`${PRIMARY_MODIFIER}+Shift+R`),
  };
  let keyboardShortcuts = { ...DEFAULT_SHORTCUTS };

  // ── DOM references ────────────────────────────────────────────────────────
  const HIGHLIGHT_CLASS = 'dh-highlight';
  const CANVAS_CLASS = 'dh-particle-canvas';
  const CURSOR_CLASS = 'dh-cursor-pick';
  const BLOCKED_TAGS = new Set(['HTML', 'BODY', 'HEAD', 'SCRIPT', 'STYLE', 'META', 'LINK']);

  // Widgets such as consent banners (e.g. Hepsiburada's <efilli-layout-dynamic>)
  // render their UI inside a shadow root. content.css cannot reach into a shadow
  // tree, so the hover highlight is injected into that root on demand.
  const SHADOW_STYLE_ATTR = 'data-dh-shadow-style';
  const SHADOW_HIGHLIGHT_CSS = `
    .dh-highlight {
      outline: 2px solid rgba(147, 51, 234, 0.9) !important;
      outline-offset: 2px !important;
      box-shadow:
        0 0 0 2px rgba(147, 51, 234, 0.3),
        0 0 12px rgba(147, 51, 234, 0.5),
        0 0 24px rgba(56, 189, 248, 0.25) !important;
      border-radius: 4px !important;
      cursor: default !important;
      filter: blur(1.5px) !important;
    }
    .dh-highlight a,
    .dh-highlight a * {
      pointer-events: none !important;
    }
  `;
  const shadowStyleRoots = new Set();

  // ── Initialize: restore persisted hidden elements ─────────────────────────
  async function init() {
    try {
      // Cosmetic ad filtering and the user's own hidden elements both need to
      // land before the observer starts re-hiding things.
      await Promise.all([loadRulesForCurrentSite(), loadAdBlockState(), refreshCosmeticCss()]);
      startDomObserver();
      startNavigationWatchers();
      scheduleRehide();
      await loadKeyboardShortcuts();
    } catch (e) {
      // Storage not available (e.g. about: pages) — ignore
    }

    if (IS_ANDROID) initMobileLongPressMenu();

    // Sync pick-mode state from background (e.g. if page reloaded while active)
    try {
      const resp = await sendToBackground({ action: 'getPickMode' });
      if (resp?.active) enablePickMode();
    } catch (e) {}
  }

  async function loadKeyboardShortcuts() {
    const stored = await storageGet(SHORTCUT_STORAGE_KEY);
    keyboardShortcuts = { ...DEFAULT_SHORTCUTS, ...normalizeShortcutMap(stored[SHORTCUT_STORAGE_KEY]) };
  }

  try {
    _browser.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      if (changes[SHORTCUT_STORAGE_KEY]) {
        keyboardShortcuts = {
          ...DEFAULT_SHORTCUTS,
          ...normalizeShortcutMap(changes[SHORTCUT_STORAGE_KEY].newValue),
        };
        updateActionBarShortcutLabel();
      }
      if (changes[CONTEXT_MENU_KEY]) {
        mobileMenuEnabled = changes[CONTEXT_MENU_KEY].newValue !== false;
        if (!mobileMenuEnabled) hideMobileMenu();
      }
      if (changes[ADBLOCK_STORAGE_KEY] || changes[ADBLOCK_PAUSED_KEY] || changes[ADBLOCK_TRUSTED_KEY]) {
        loadAdBlockState();
        refreshMobileMenuItems();
      }
      if (changes[ADBLOCK_FILTERS_KEY]) {
        refreshCosmeticCss();
        loadAdBlockState();
      }
    });
  } catch (e) {}

  // Keyboard shortcuts are attached immediately and independently of the async
  // initialisation below: even if storage or the observer fails on a page, the
  // shortcut must keep working.
  document.addEventListener('keydown', onShortcutKeyDown, true);

  init();

  function getSiteKey(url) {
    try {
      const u = new URL(url);
      return `dh_site:${u.origin}`;
    } catch {
      return null;
    }
  }

  async function loadRulesForCurrentSite() {
    const siteKey = getSiteKey(window.location.href);
    if (!siteKey) return;
    currentSiteKey = siteKey;

    const legacyUrlKey = normalizeUrl(window.location.href);
    const data = await storageGet([siteKey, legacyUrlKey]);
    const siteSelectors = data[siteKey] || [];
    const legacySelectors = data[legacyUrlKey] || [];

    if (siteSelectors.length === 0 && legacySelectors.length > 0) {
      const merged = Array.from(new Set(legacySelectors));
      hiddenSelectors = merged;
      await storageSet({ [siteKey]: merged });
      await storageRemove(legacyUrlKey);
      return;
    }

    hiddenSelectors = [...siteSelectors];
  }

  // ── Ad blocking (cosmetic half) ───────────────────────────────────────────
  // Network blocking is declarative and handled by the browser. The only job
  // here is to switch the cosmetic stylesheet off when the feature is disabled
  // or the current site has been paused.
  function normalizeHost(host) {
    return String(host || '').trim().toLowerCase().replace(/^www\./, '');
  }

  function isCurrentSitePaused(pausedSites) {
    const host = normalizeHost(window.location.hostname);
    if (!host) return false;
    return pausedSites.some(site => host === site || host.endsWith(`.${site}`));
  }

  function applyAdBlockState(enabled, trustedEnabled, pausedSites) {
    let off = !enabled;
    if (!off && trustedEnabled) off = isCurrentSitePaused(pausedSites);
    const wasOff = !adBlockApplied;
    adBlockApplied = !off;
    try {
      document.documentElement?.classList.toggle(ADBLOCK_OFF_CLASS, off);
    } catch (e) {}
    // Turning protection on — or unpausing this site — reveals matches that
    // were never counted. Count them once the class has been applied.
    if (wasOff && !off) {
      scheduleCosmeticCount();
      scheduleAdCleanup();
      scheduleCookieCleanup();
    }
    return off;
  }

  function isWebmailPage() {
    const host = String(window.location.hostname || '').toLowerCase();
    return host === 'mail.google.com' ||
      host === 'outlook.com' ||
      host === 'www.outlook.com' ||
      host === 'mail.outlook.com' ||
      host === 'outlook.live.com' ||
      host === 'outlook.office.com' ||
      host === 'outlook.office365.com' ||
      host === 'outlook.office.de';
  }

  function getCosmeticHost() {
    try {
      return String(window.location.hostname || '').toLowerCase().replace(/\.$/, '');
    } catch (e) {
      return '';
    }
  }

  // Filter-list element hiding (`##` / `#@#` / `#?#`) is compiled per host in
  // background.js from the enabled lists and injected with insertCSS, which
  // also bypasses strict page CSP style-src policies. The host attribute on
  // <html> scopes the stylesheet so stale CSS from an SPA host change is inert.
  async function refreshCosmeticCss() {
    const host = getCosmeticHost();
    currentCosmeticHost = host;
    if (!host) return;
    try {
      document.documentElement?.setAttribute(COSMETIC_HOST_ATTR, host);
    } catch (e) {}
    const resp = await sendToBackground({
      action: 'refreshCosmeticCss',
      host,
      token: cosmeticPageToken,
      url: window.location.href,
    });
    if (resp?.ok) {
      scheduleCosmeticCount();
      scheduleAdCleanup();
    }
  }

  async function loadAdBlockState() {
    const requestId = ++adBlockRequestId;
    const data = await storageGet([
      ADBLOCK_STORAGE_KEY,
      ADBLOCK_PAUSED_KEY,
      ADBLOCK_TRUSTED_KEY,
      ADBLOCK_FILTERS_KEY,
    ]);
    // A newer toggle may have landed while this read was in flight.
    if (requestId !== adBlockRequestId) return;
    const enabled = data[ADBLOCK_STORAGE_KEY] !== false;
    const trustedEnabled = data[ADBLOCK_TRUSTED_KEY] !== false;
    const pausedSites = Array.isArray(data[ADBLOCK_PAUSED_KEY])
      ? data[ADBLOCK_PAUSED_KEY].map(normalizeHost).filter(Boolean)
      : [];
    const off = applyAdBlockState(enabled, trustedEnabled, pausedSites);

    const filters = data[ADBLOCK_FILTERS_KEY];
    const mailFilterOn = Boolean(filters && filters[MAIL_TRACKING_FILTER_ID] === true);
    mailTrackingEnabled = isWebmailPage() && !off && mailFilterOn;
    // A filter change may reveal new matches for images already inspected.
    mailPixelChecked = new WeakMap();
    if (mailTrackingEnabled) scheduleMailPixelScan();
  }

  // Count what the cosmetic sheet collapsed. Ads often arrive after load on
  // feed and video sites, so one idle pass runs at load and one delayed pass
  // catches late slots. Elements already counted are remembered, and each page
  // reports at most COSMETIC_PAGE_CAP so the numbers stay bounded.
  function runCosmeticPass() {
    countCosmeticMatches();
    collapseEmptyAdContainers();
    collapseCookieNotices();
  }

  function scheduleCosmeticCount() {
    if (!cosmeticIdleScheduled) {
      cosmeticIdleScheduled = true;
      const run = () => {
        cosmeticIdleScheduled = false;
        runCosmeticPass();
      };
      if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(run, { timeout: 2000 });
      } else {
        setTimeout(run, 500);
      }
    }
    if (!cosmeticDelayedTimer) {
      cosmeticDelayedTimer = setTimeout(() => {
        cosmeticDelayedTimer = null;
        runCosmeticPass();
      }, 3500);
    }
  }

  function scheduleAdCleanup() {
    if (adCleanupTimer) return;
    adCleanupTimer = setTimeout(() => {
      adCleanupTimer = null;
      collapseEmptyAdContainers();
    }, 300);
  }

  function scheduleCookieCleanup() {
    if (cookieCleanupTimer) return;
    const elapsed = Date.now() - cookieCleanupLastRun;
    const delay = elapsed >= 900 ? 180 : Math.max(60, 900 - elapsed);
    cookieCleanupTimer = setTimeout(() => {
      cookieCleanupTimer = null;
      collapseCookieNotices();
    }, delay);
  }

  function countCosmeticMatches() {
    try {
      if (document.documentElement?.classList.contains(ADBLOCK_OFF_CLASS)) return;
      if (cosmeticCountedTotal >= COSMETIC_PAGE_CAP) return;

      const selector = globalThis.ODAK_COSMETIC_SELECTOR;
      if (!selector) return;

      let count = 0;
      for (const el of document.querySelectorAll(selector)) {
        if (cosmeticSeen.has(el)) continue;
        // A manually hidden container is already counted by the hidden series.
        if (el.closest('[data-dh-hidden]')) continue;
        if (el.style.display === 'none') continue;
        // Skip nested slots: the outer container is the one that was cleaned.
        const parent = el.parentElement;
        if (parent && parent.closest(selector)) continue;
        cosmeticSeen.add(el);
        count++;
        if (cosmeticCountedTotal + count >= COSMETIC_PAGE_CAP) break;
      }

      if (count > 0) {
        cosmeticCountedTotal += count;
        sendToBackground({ action: 'recordCleanEvent', count });
      }
    } catch (e) {}
  }

  // Filter-list and hardcoded cosmetic rules hide the ad element itself, but
  // many publishers reserve the slot's height on a wrapper around it. Walk up
  // from hidden ad elements and collapse wrappers that reserve space while
  // containing nothing else visible. The class is inert while ad blocking is
  // paused/off because content.css scopes it to html:not(.dh-adblock-off).
  const AD_LIKE_RE =
    /(?:^|[\s_-])(?:ad|ads|adv|advert(?:is\w*)?|advertorial|sponsor(?:ed|s)?|reklam\w*|banner(?:ad\w*)?|gpt|dfp|adsense|adslot|adunit|adcontainer|adwrapper|adbanner|adplaceholder|adbox|adspace|taboola|outbrain|mgid|revcontent|zergnet)(?:$|[\s_-])|adsbygoogle|google_ads|div-gpt|admanager|ad-slot|ad-unit|ad-container|ad-wrapper|ad-banner|advert|reklam|sponsor/i;
  const COLLAPSE_SKIP_TAGS = new Set(['HTML', 'BODY', 'MAIN', 'ARTICLE', 'HEADER', 'FOOTER', 'NAV', 'FORM']);
  const COLLAPSE_SKIP_ROLES = new Set(['main', 'article', 'banner', 'contentinfo', 'navigation']);
  const COLLAPSE_EMPTY_TAGS = new Set([
    'SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'LINK', 'META', 'BR', 'WBR', 'SOURCE', 'TRACK', 'BASE', 'TITLE',
  ]);
  const COLLAPSE_MEDIA_TAGS = new Set([
    'IMG', 'VIDEO', 'CANVAS', 'IFRAME', 'EMBED', 'OBJECT', 'SVG', 'INPUT', 'BUTTON', 'SELECT', 'TEXTAREA',
    'PICTURE', 'AUDIO',
  ]);

  function hasAdLikeSignal(el) {
    try {
      const values = [
        el.id || '',
        typeof el.className === 'string' ? el.className : '',
        el.getAttribute('role') || '',
        el.getAttribute('aria-label') || '',
        el.getAttribute('data-testid') || '',
        el.getAttribute('data-test') || '',
        el.getAttribute('data-ad') || '',
        el.getAttribute('data-ad-slot') || '',
        el.getAttribute('data-google-query-id') || '',
      ];
      for (const value of values) {
        if (value && AD_LIKE_RE.test(value)) return true;
      }
    } catch (e) {}
    return false;
  }

  function isCollapseStructural(el) {
    const tag = String(el.tagName || '').toUpperCase();
    if (COLLAPSE_SKIP_TAGS.has(tag)) return true;
    const role = String(el.getAttribute && el.getAttribute('role') || '').toLowerCase();
    return COLLAPSE_SKIP_ROLES.has(role);
  }

  function isElementEffectivelyEmpty(node, depth = 0) {
    if (!node) return true;
    if (node.nodeType === 3) return !String(node.nodeValue || '').trim();
    if (node.nodeType !== 1) return true;
    if (depth > 12) return false;
    const el = node;
    const tag = String(el.tagName || '').toUpperCase();
    if (COLLAPSE_EMPTY_TAGS.has(tag)) return true;
    if (el.classList && el.classList.contains(AD_COLLAPSED_CLASS)) return true;
    if (el.hasAttribute && el.hasAttribute('data-dh-hidden')) return true;
    let cs;
    try {
      cs = getComputedStyle(el);
    } catch (e) {
      return false;
    }
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return true;

    const selector = globalThis.ODAK_COSMETIC_SELECTOR;
    if (selector) {
      try {
        if (el.matches(selector)) return true;
      } catch (e) {}
    }

    if (COLLAPSE_MEDIA_TAGS.has(tag)) {
      const rect = el.getBoundingClientRect();
      return !(rect.width > 2 && rect.height > 2);
    }

    for (const child of el.childNodes) {
      if (!isElementEffectivelyEmpty(child, depth + 1)) return false;
    }
    try {
      if (cs.backgroundImage && cs.backgroundImage !== 'none') {
        const rect = el.getBoundingClientRect();
        if (rect.width > 8 && rect.height > 8) return false;
      }
    } catch (e) {}
    return true;
  }

  function elementReservesSpace(el) {
    try {
      const rect = el.getBoundingClientRect();
      if (rect.height >= 32 && rect.width >= 16) return true;
      const cs = getComputedStyle(el);
      const mt = Math.max(0, Number.parseFloat(cs.marginTop) || 0);
      const mb = Math.max(0, Number.parseFloat(cs.marginBottom) || 0);
      return rect.height + mt + mb >= 48;
    } catch (e) {
      return false;
    }
  }

  function getAdSeedElements() {
    const selector = globalThis.ODAK_COSMETIC_SELECTOR || '';
    const extra = [
      '[id*="ad-slot" i]', '[id*="ad_slot" i]', '[id*="ad-container" i]', '[id*="ad-wrapper" i]', '[id*="ad-banner" i]',
      '[class*="ad-slot" i]', '[class*="ad_slot" i]', '[class*="ad-container" i]', '[class*="ad-wrapper" i]', '[class*="ad-banner" i]',
      '[class*="adsbox" i]', '[id*="google_ads" i]', '[data-ad-slot]', '[data-ad-unit]', '[data-google-query-id]',
      '[id="ad" i]', '[id="ads" i]', '[id^="ad-" i]', '[id^="ad_" i]', '[id^="ads-" i]', '[id^="ads_" i]',
      '[class~="ad" i]', '[class~="ads" i]', '[class~="adv" i]', '[class~="advert" i]',
      '[class^="ad-" i]', '[class^="ad_" i]', '[class*=" ad-" i]',
      '[class^="ads-" i]', '[class^="ads_" i]', '[class*=" ads-" i]',
      '[class*="advert" i]', '[id*="advert" i]',
      '[class*="reklam" i]', '[id*="reklam" i]',
      '[class*="sponsor" i]', '[id*="sponsor" i]',
      'iframe[src*="doubleclick.net"]', 'iframe[src*="googlesyndication.com"]', 'iframe[src*="googleadservices.com"]',
      'iframe[src*="amazon-adsystem.com"]', 'iframe[src*="taboola.com"]', 'iframe[src*="outbrain.com"]',
      'ins.adsbygoogle',
    ];
    const full = selector ? `${selector},${extra.join(',')}` : extra.join(',');
    try {
      return document.querySelectorAll(full);
    } catch (e) {
      try {
        return document.querySelectorAll(selector || extra.join(','));
      } catch (e2) {
        return [];
      }
    }
  }

  function collapseEmptyAdContainers() {
    try {
      if (document.documentElement?.classList.contains(ADBLOCK_OFF_CLASS)) return;
      const seeds = getAdSeedElements();
      if (seeds.length === 0) return;

      for (const seed of seeds) {
        if (!seed || !seed.isConnected) continue;
        if (seed.closest && seed.closest(`.${AD_COLLAPSED_CLASS}, .${COOKIE_COLLAPSED_CLASS}`)) continue;

        let cs;
        try {
          cs = getComputedStyle(seed);
        } catch (e) {
          continue;
        }
        const seedHidden =
          cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse';

        if (!seedHidden) {
          // An empty ad slot rendered directly (script blocked before injecting
          // its iframe) still reserves pixels. Only touch it when it really is
          // empty and carries an ad signal.
          if (!hasAdLikeSignal(seed)) continue;
          if (!isElementEffectivelyEmpty(seed) || !elementReservesSpace(seed)) continue;
          seed.classList.add(AD_COLLAPSED_CLASS);
        }

        let node = seed.parentElement;
        let level = 0;
        while (node && level < 5) {
          if (isCollapseStructural(node)) break;
          if (!isElementEffectivelyEmpty(node)) break;
          if (elementReservesSpace(node)) {
            if (!node.classList.contains(AD_COLLAPSED_CLASS)) {
              node.classList.add(AD_COLLAPSED_CLASS);
            }
          }
          node = node.parentElement;
          level++;
        }
      }
    } catch (e) {}
  }

  // Fixed bottom cookie/consent bars are often not covered by the ad lists on
  // smaller sites. Look only at viewport-bottom fixed/sticky overlays with
  // cookie/consent wording, a policy link or strong consent phrase, and a
  // button — never at ordinary page content. The class is inert while ad
  // blocking is paused/off because content.css scopes it like adblock.css.
  const COOKIE_CANDIDATE_SELECTOR = [
    '[class*="fixed" i]',
    '[class*="sticky" i]',
    '[style*="fixed" i]',
    '[style*="sticky" i]',
    '[class*="cookie" i]',
    '[id*="cookie" i]',
    '[class*="consent" i]',
    '[id*="consent" i]',
    '[class*="cerez" i]',
    '[id*="cerez" i]',
    '[class*="gdpr" i]',
    '[id*="gdpr" i]',
    '[class*="kvkk" i]',
    '[id*="kvkk" i]',
    '[role="dialog"]',
    '[role="alertdialog"]',
  ].join(',');
  const COOKIE_TERM_RE = /(?:çerez|cerez|\bcookies?\b|\bconsent\b|\bgdpr\b|\bkvkk\b)/i;
  const COOKIE_STRONG_PHRASE_RE = /(?:web sitemizdeki çerez|çerez(?:leri|ler)?[^.!?]{0,40}(?:kullan|kabul|reddet|ayar|politika|tercih|onay)|çerez kullan|çerez politikası|kullanıyoruz[^.!?]{0,60}çerez|we use cookies|uses cookies|use of cookies|cookie (?:policy|consent|settings|preferences|notice)|accept (?:all )?cookies|manage (?:cookies|consent)|consent to (?:the )?use|gdpr|kvkk)/i;
  const COOKIE_POLICY_HREF_RE = /(?:cerez|cerez|cookie|consent|privacy|gizlilik|kvkk|gdpr|datenschutz|confidentialite|privacidad|privacidade)/i;

  function cookieNoticeText(el) {
    try {
      const inner = typeof el.innerText === 'string' && el.innerText.trim() ? el.innerText : el.textContent;
      return String(inner || '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('tr');
    } catch (e) {
      return '';
    }
  }

  function isBottomOverlayBox(el) {
    try {
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth || 1;
      const vh = window.innerHeight || 1;
      if (rect.width < vw * 0.25 || rect.height < 24 || rect.height > vh * 0.45) return false;
      if (rect.bottom < vh * 0.75 || rect.top >= vh) return false;
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed' && cs.position !== 'sticky') return false;
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
      if (Number.parseFloat(cs.opacity) === 0) return false;
      return true;
    } catch (e) {
      return false;
    }
  }

  function looksLikeCookieNotice(el) {
    const text = cookieNoticeText(el);
    if (text.length < 10 || text.length > 2500) return false;
    if (!COOKIE_TERM_RE.test(text)) return false;

    let hasPolicyLink = false;
    try {
      for (const a of el.querySelectorAll('a[href]')) {
        const href = String(a.getAttribute('href') || '').toLocaleLowerCase('tr');
        if (COOKIE_POLICY_HREF_RE.test(href)) {
          hasPolicyLink = true;
          break;
        }
      }
    } catch (e) {}
    if (!hasPolicyLink && !COOKIE_STRONG_PHRASE_RE.test(text)) return false;

    try {
      return Boolean(el.querySelector('button, [role="button"], input[type="button"], input[type="submit"]'));
    } catch (e) {
      return false;
    }
  }

  function collapseCookieNotices() {
    cookieCleanupLastRun = Date.now();
    try {
      if (document.documentElement?.classList.contains(ADBLOCK_OFF_CLASS)) return;
      const candidates = document.querySelectorAll(COOKIE_CANDIDATE_SELECTOR);
      for (const candidate of candidates) {
        if (!candidate || !candidate.isConnected) continue;
        if (candidate.id === 'dh-action-bar' || candidate.id === 'dh-pick-shield') continue;
        if (candidate.classList.contains(COOKIE_COLLAPSED_CLASS)) continue;
        if (candidate.closest && candidate.closest('#dh-action-bar, #dh-pick-shield, [data-dh-hidden]')) continue;
        if (!isBottomOverlayBox(candidate)) continue;
        if (!looksLikeCookieNotice(candidate)) continue;

        let target = candidate;
        let ancestor = candidate.parentElement;
        for (let depth = 0; ancestor && ancestor !== document.body && depth < 8; depth++, ancestor = ancestor.parentElement) {
          if (isBottomOverlayBox(ancestor) && looksLikeCookieNotice(ancestor)) target = ancestor;
        }
        target.classList.add(COOKIE_COLLAPSED_CLASS);
      }
    } catch (e) {}
  }

  // ── Email tracking pixels (webmail) ──────────────────────────────────────
  // Gmail proxies images through googleusercontent.com and appends the real
  // tracker URL after "#", so network-level rules never see it. The background
  // matches candidate URLs against the Email Tracking Protection list.
  function isInMailBody(el) {
    for (const selector of MAIL_BODY_SELECTORS) {
      try {
        if (el.closest(selector)) return true;
      } catch (e) {}
    }
    return false;
  }

  function mailUrlFromFragment(src) {
    const hash = String(src || '').indexOf('#');
    if (hash === -1) return '';
    let fragment = src.slice(hash + 1);
    if (!fragment) return '';
    if (/%3a%2f%2f/i.test(fragment)) {
      try {
        fragment = decodeURIComponent(fragment);
      } catch (e) {}
    }
    return /^https?:\/\//i.test(fragment) ? fragment : '';
  }

  function looksLikeTrackingPixel(img) {
    const size = value => {
      const parsed = Number.parseInt(value, 10);
      return Number.isFinite(parsed) ? parsed : 0;
    };
    const width = size(img.getAttribute('width'));
    const height = size(img.getAttribute('height'));
    if (width > 0 && width <= 2 && height > 0 && height <= 2) return true;
    try {
      const rect = img.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && rect.width <= 2 && rect.height <= 2) return true;
    } catch (e) {}
    return false;
  }

  function neutralizeMailPixel(img) {
    if (!img || img.dataset.dhMailBlocked === 'true') return false;
    img.dataset.dhMailBlocked = 'true';
    try {
      img.removeAttribute('srcset');
      img.removeAttribute('data-src');
      img.removeAttribute('data-surl');
      img.src = MAIL_PIXEL_PLACEHOLDER;
      img.style.setProperty('display', 'none', 'important');
    } catch (e) {}
    return true;
  }

  function scheduleMailPixelScan() {
    if (!mailTrackingEnabled || mailPixelTimer) return;
    mailPixelTimer = setTimeout(() => {
      mailPixelTimer = null;
      scanMailTrackingPixels();
    }, 500);
  }

  async function scanMailTrackingPixels() {
    if (!mailTrackingEnabled || mailPixelScanning) return;
    mailPixelScanning = true;
    try {
      const pending = new Map();
      const immediate = [];

      for (const img of document.querySelectorAll('img')) {
        const src = img.getAttribute('src') || '';
        const candidates = new Set();
        let hasFragment = false;
        for (const value of [src, img.getAttribute('data-src') || '', img.getAttribute('data-surl') || '']) {
          if (/^https?:\/\//i.test(value)) {
            candidates.add(value);
            // Some webmail clients wrap the original URL in a query parameter.
            try {
              const parsed = new URL(value);
              for (const param of parsed.searchParams.values()) {
                if (/^https?:\/\//i.test(param)) candidates.add(param);
              }
            } catch (e) {}
          }
          const fromFragment = mailUrlFromFragment(value);
          if (fromFragment) {
            candidates.add(fromFragment);
            hasFragment = true;
          }
        }
        if (candidates.size === 0) continue;

        const key = [...candidates].join('\u0001');
        if (mailPixelChecked.get(img) === key) continue;
        mailPixelChecked.set(img, key);

        const inBody = isInMailBody(img);
        if (inBody && looksLikeTrackingPixel(img)) {
          immediate.push(img);
          continue;
        }
        // Outside the message body only a proxied URL (fragment) is trusted.
        if (!inBody && !hasFragment) continue;
        for (const url of candidates) {
          const list = pending.get(url) || [];
          list.push(img);
          pending.set(url, list);
        }
      }

      let cleaned = 0;
      for (const img of immediate) {
        if (neutralizeMailPixel(img)) cleaned++;
      }

      const allUrls = [...pending.keys()];
      for (let offset = 0; offset < allUrls.length; offset += 60) {
        const urls = allUrls.slice(offset, offset + 60);
        const response = await sendToBackground({ action: 'checkMailTrackers', urls });
        const matches = Array.isArray(response?.matches) ? response.matches : [];
        urls.forEach((url, index) => {
          if (!matches[index]) return;
          for (const img of pending.get(url) || []) {
            if (neutralizeMailPixel(img)) cleaned++;
          }
        });
      }

      if (cleaned > 0) {
        sendToBackground({ action: 'recordCleanEvent', count: cleaned });
      }
    } finally {
      mailPixelScanning = false;
    }
  }

  function scheduleRehide() {
    if (rehideTimer) return;
    rehideTimer = setTimeout(() => {
      rehideTimer = null;
      rehideAll();
    }, 60);
  }

  function rehideAll() {
    for (const selector of hiddenSelectors) {
      hideBySelector(selector);
    }
  }

  function startDomObserver() {
    if (domObserver) domObserver.disconnect();

    domObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        const t = m.target;
        if (
          t &&
          t.nodeType === 1 &&
          (t.id === 'dh-action-bar' ||
            t.id === 'dh-pick-shield' ||
            (t.closest && (t.closest('#dh-action-bar') || t.closest('#dh-pick-shield'))) ||
            (t.classList && (
              t.classList.contains(CANVAS_CLASS) ||
              t.classList.contains(AD_COLLAPSED_CLASS) ||
              t.classList.contains(COOKIE_COLLAPSED_CLASS)
            )))
        ) {
          continue;
        }
        scheduleRehide();
        scheduleAdCleanup();
        scheduleCookieCleanup();
        scheduleMailPixelScan();
        break;
      }
    });

    const root = document.documentElement || document.body;
    if (!root) return;
    domObserver.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'aria-hidden'],
    });
  }

  function startNavigationWatchers() {
    if (window.__dhNavPatched) return;
    window.__dhNavPatched = true;

    const _pushState = history.pushState;
    const _replaceState = history.replaceState;

    history.pushState = function (...args) {
      const ret = _pushState.apply(this, args);
      window.dispatchEvent(new Event('dh-locationchange'));
      return ret;
    };

    history.replaceState = function (...args) {
      const ret = _replaceState.apply(this, args);
      window.dispatchEvent(new Event('dh-locationchange'));
      return ret;
    };

    window.addEventListener('popstate', () => window.dispatchEvent(new Event('dh-locationchange')), true);
    window.addEventListener('hashchange', () => window.dispatchEvent(new Event('dh-locationchange')), true);

    window.addEventListener(
      'dh-locationchange',
      async () => {
        try {
          const url = window.location.href;
          if (url === lastSeenUrl) return;
          lastSeenUrl = url;

          const nextSiteKey = getSiteKey(url);
          if (nextSiteKey && nextSiteKey !== currentSiteKey) {
            await loadRulesForCurrentSite();
          }
          // Single-page navigation can also cross hosts (e.g. a web app that
          // switches subdomains without a reload). Await the state so a paused
          // site never gets counted before its class is applied.
          if (getCosmeticHost() !== currentCosmeticHost) {
            refreshCosmeticCss();
          }
          await loadAdBlockState();
          scheduleRehide();
          scheduleCosmeticCount();
          scheduleAdCleanup();
          scheduleCookieCleanup();
        } catch (e) {}
      },
      true
    );
  }

  // ── Message listener (from popup / background) ────────────────────────────
  try {
    _browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message.action === 'setPickMode') {
        message.active ? enablePickMode() : disablePickMode();
        sendResponse({ ok: true });
      } else if (message.action === 'undoLast') {
        undoLast();
        sendResponse({ ok: true });
      } else if (message.action === 'restoreAll') {
        restoreAll();
        sendResponse({ ok: true });
      } else if (message.action === 'siteDataCleared') {
        if (!message.origin || normalizeOrigin(window.location.href) === message.origin) {
          restoreAllLocalOnly();
        }
        sendResponse({ ok: true });
      } else if (message.action === 'allSitesCleared') {
        restoreAllLocalOnly();
        sendResponse({ ok: true });
      } else if (message.action === 'getStatus') {
        sendResponse({ pickMode: pickModeActive, count: hiddenSelectors.length });
      } else if (message.action === 'cosmeticCssChanged') {
        refreshCosmeticCss();
        sendResponse({ ok: true });
      }
      return true;
    });
  } catch (e) {}

  // ── Pick Mode ─────────────────────────────────────────────────────────────
  function enablePickMode() {
    if (pickModeActive) return;
    pickModeActive = true;
    clearStaleUi();
    createPickShield();
    createActionBar();
    document.body?.classList.add(CURSOR_CLASS);
    // Listen on `window` in the capture phase instead of only on the shield.
    // Page overlays with a huge z-index (cookie bars, sticky ads) can still end
    // up above the shield; capture-phase listeners see their events first, so
    // the overlay can be picked instead of triggering its own buttons.
    window.addEventListener('pointermove', onPickPointerMove, true);
    window.addEventListener('pointerdown', onPickPointerDown, true);
    window.addEventListener('pointerup', onPickPointerUp, true);
    window.addEventListener('click', onPickClick, true);
    window.addEventListener('pointerout', onPickPointerOut, true);
    window.addEventListener('blur', onPickWindowBlur);
  }

  function disablePickMode() {
    if (!pickModeActive) return;
    pickModeActive = false;
    clearHighlight();
    window.removeEventListener('pointermove', onPickPointerMove, true);
    window.removeEventListener('pointerdown', onPickPointerDown, true);
    window.removeEventListener('pointerup', onPickPointerUp, true);
    window.removeEventListener('click', onPickClick, true);
    window.removeEventListener('pointerout', onPickPointerOut, true);
    window.removeEventListener('blur', onPickWindowBlur);
    removeActionBar();
    removePickShield();
    removeShadowHighlightStyles();
    document.body?.classList.remove(CURSOR_CLASS);
  }

  // ── Event Handlers ────────────────────────────────────────────────────────
  // document.elementFromPoint() reports the *host* of a shadow tree, never the
  // element inside it. Consent widgets render inside a zero-size host, so the
  // host is useless for both highlighting and hit-testing; descend into open
  // shadow roots until the real element under the pointer is found.
  function deepElementAt(el, clientX, clientY) {
    let node = el;
    for (let depth = 0; node && node.shadowRoot && depth < 5; depth++) {
      const root = node.shadowRoot;
      let inner = null;
      try {
        for (const cand of root.elementsFromPoint(clientX, clientY)) {
          if (cand instanceof Element && cand.getRootNode() === root) {
            inner = cand;
            break;
          }
        }
      } catch (e) {
        break;
      }
      if (!inner || inner === node) break;
      node = inner;
    }
    return node;
  }

  function getElementUnderPointer(clientX, clientY) {
    const els = document.elementsFromPoint(clientX, clientY);
    for (const el of els) {
      if (el === pickShieldEl) continue;
      if (el.id === 'dh-action-bar' || (el.closest && el.closest('#dh-action-bar'))) continue;
      return deepElementAt(el, clientX, clientY);
    }
    return null;
  }

  function getEventTarget(e) {
    const target = e.target;
    if (
      target instanceof Element &&
      target !== pickShieldEl &&
      !(target.closest && target.closest('#dh-action-bar'))
    ) {
      return deepElementAt(target, e.clientX, e.clientY);
    }
    return getElementUnderPointer(e.clientX, e.clientY);
  }

  // Hiding an element that lives in a shadow tree would only last until the
  // next reload: a plain CSS selector cannot reach into shadow DOM, so nothing
  // would be re-hidden. When the shadow host itself is overlay-sized (consent
  // banners, chat widgets) hide the host instead — it is a normal light-DOM
  // element, so the stored selector keeps working.
  function getHideTarget(el) {
    let root = el.getRootNode();
    if (!(root instanceof ShadowRoot)) return el;

    let host = root.host;
    // Nested shadow roots: the outer host is the one that can be selected.
    for (let depth = 0; depth < 5; depth++) {
      const parentRoot = host.getRootNode();
      if (!(parentRoot instanceof ShadowRoot)) break;
      host = parentRoot.host;
    }

    const rect = host.getBoundingClientRect();
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    const overlayLike = rect.width <= vw * 0.5 || rect.height <= vh * 0.5;
    return overlayLike ? host : el;
  }

  function ensureShadowHighlightStyle(el) {
    const root = el.getRootNode();
    if (!(root instanceof ShadowRoot)) return;
    try {
      if (root.querySelector(`style[${SHADOW_STYLE_ATTR}]`)) return;
      const style = document.createElement('style');
      style.setAttribute(SHADOW_STYLE_ATTR, '');
      style.textContent = SHADOW_HIGHLIGHT_CSS;
      root.appendChild(style);
      shadowStyleRoots.add(root);
    } catch (e) {}
  }

  function removeShadowHighlightStyles() {
    for (const root of shadowStyleRoots) {
      try {
        root.querySelectorAll(`style[${SHADOW_STYLE_ATTR}]`).forEach(node => node.remove());
      } catch (e) {}
    }
    shadowStyleRoots.clear();
  }

  function isActionBarEvent(e) {
    const target = e.target;
    return target instanceof Element && Boolean(target.closest('#dh-action-bar'));
  }

  function onPickPointerMove(e) {
    if (isActionBarEvent(e)) {
      clearHighlight();
      return;
    }
    const raw = getEventTarget(e);
    const target = getValidTarget(raw);
    if (!target || target === hoveredEl) return;
    clearHighlight();
    hoveredEl = target;
    ensureShadowHighlightStyle(target);
    target.classList.add(HIGHLIGHT_CLASS);
  }

  function onPickPointerDown(e) {
    if (isActionBarEvent(e)) return;
    if (e.pointerType !== 'touch') e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  function onPickPointerUp(e) {
    if (isActionBarEvent(e)) return;
    e.stopPropagation();
    e.stopImmediatePropagation();
  }

  function onPickPointerOut(e) {
    // relatedTarget is null when the pointer leaves the window entirely.
    if (!e.relatedTarget) clearHighlight();
  }

  function onPickWindowBlur() {
    clearHighlight();
  }

  function onPickClick(e) {
    if (isActionBarEvent(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    const raw = getEventTarget(e);
    const target = getValidTarget(raw);
    if (!target || isAnimating) return;

    clearHighlight();
    dissolveElement(target);
  }

  // Derive the key label from a KeyboardEvent. For letter/digit keys the
  // physical `event.code` is preferred: it is layout-independent and, on macOS,
  // is not affected by the accented character Option produces (e.g. ⌥K -> "˚").
  function keyLabelFromEvent(event) {
    if (event.code) {
      if (event.code.startsWith('Key')) return event.code.slice(3);
      if (event.code.startsWith('Digit')) return event.code.slice(5);
    }
    if (event.key === ' ') return 'Space';
    return event.key.length === 1 ? event.key.toUpperCase() : event.key;
  }

  function modifierPartsFromEvent(event) {
    const parts = [];
    if (event.ctrlKey) parts.push('Control');
    if (event.altKey) parts.push('Alt');
    if (event.shiftKey) parts.push('Shift');
    if (event.metaKey) parts.push('Meta');
    return parts;
  }

  function shortcutFromEvent(event) {
    return [...modifierPartsFromEvent(event), keyLabelFromEvent(event)].join('+');
  }

  // Matching accepts both the code-based label and the raw `event.key` label so
  // shortcuts recorded by older versions (which used event.key, e.g. "Alt+˚")
  // keep working.
  function shortcutCandidates(event) {
    const primary = shortcutFromEvent(event);
    let raw = event.key;
    if (raw === ' ') raw = 'Space';
    else if (raw.length === 1) raw = raw.toUpperCase();
    const legacy = [...modifierPartsFromEvent(event), raw].join('+');
    return primary === legacy ? [primary] : [primary, legacy];
  }

  function isTypingTarget(target) {
    return target instanceof Element && (
      target.matches('input, textarea, select, [contenteditable="true"]') ||
      Boolean(target.closest('[contenteditable="true"]'))
    );
  }

  function onShortcutKeyDown(event) {
    if (isTypingTarget(event.target)) return;
    const modifierKeys = new Set(['Control', 'Alt', 'Shift', 'Meta']);
    if (modifierKeys.has(event.key)) return; // ignore modifier-only presses
    const candidates = shortcutCandidates(event);
    const action = Object.entries(keyboardShortcuts).find(([, shortcut]) => candidates.includes(shortcut))?.[0];
    if (!action) return;

    event.preventDefault();
    event.stopPropagation();
    // If the content script was injected twice (e.g. by the popup), the same
    // shortcut would otherwise toggle twice and appear to do nothing.
    event.stopImmediatePropagation();

    if (action === 'togglePickMode') {
      setPickModeFromShortcut(!pickModeActive);
    } else if (action === 'exitPickMode' && pickModeActive) {
      setPickModeFromShortcut(false);
    } else if (action === 'undoLast') {
      undoLast();
    } else if (action === 'restoreAll') {
      restoreAll();
    }
  }

  function setPickModeFromShortcut(active) {
    active ? enablePickMode() : disablePickMode();
    sendToBackground({ action: 'setPickMode', active });
  }

  function formatShortcut(shortcut) {
    return shortcut
      .split('+')
      .map(part => (IS_MAC
        ? { Control: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' }[part]
        : { Control: 'Ctrl' }[part]) || part)
      .join(' + ');
  }

  function updateActionBarShortcutLabel() {
    const cancelBtn = document.getElementById('dh-cancel-btn');
    if (!cancelBtn) return;
    const done = getMsg('btnDonePlain', 'Done');
    cancelBtn.textContent = `${done} (${formatShortcut(keyboardShortcuts.exitPickMode)})`;
  }

  // ── Helpers ───────────────────────────────────────────────────────────────
  function pauseMediaInside(el) {
    try {
      if (el.tagName === 'VIDEO' || el.tagName === 'AUDIO') {
        el.pause();
      }
      el.querySelectorAll('video, audio').forEach(m => m.pause());
      
      const pauseMsg = JSON.stringify({ event: 'command', func: 'pauseVideo', args: '' });
      if (el.tagName === 'IFRAME') {
        el.contentWindow.postMessage(pauseMsg, '*');
      }
      el.querySelectorAll('iframe').forEach(ifr => {
        ifr.contentWindow.postMessage(pauseMsg, '*');
      });
    } catch (e) {}
  }

  function getValidTarget(el) {
    if (!el || !(el instanceof Element)) return null;
    if (el.closest && el.closest('#dh-action-bar')) return null; // Ignore our action bar

    // Try to capture entire video players (e.g. YouTube) so buttons aren't left behind and layout collapses
    const ytPlayer = el.closest('ytd-player');
    if (ytPlayer) {
      // Find the outermost player wrapper to collapse the reserved space
      return ytPlayer.closest('#player-full-bleed-container, #player-container-outer, #player') || ytPlayer;
    }
    const playerContainer = el.closest('.html5-video-player, .video-js, .plyr');
    if (playerContainer) return playerContainer;

    // Cookie bars, sticky ads and floating widgets are often a fixed wrapper
    // around an iframe or a few inner nodes. Picking the inner node leaves the
    // wrapper's fixed box behind — invisible, but still covering the page and
    // swallowing clicks — so pick the nearest fixed ancestor instead.
    let fixedNode = el;
    let fixedDepth = 0;
    while (
      fixedNode &&
      fixedNode !== document.body &&
      fixedNode !== document.documentElement &&
      fixedDepth < 10
    ) {
      if (getComputedStyle(fixedNode).position === 'fixed') {
        const rect = fixedNode.getBoundingClientRect();
        const vw = window.innerWidth || 1;
        const vh = window.innerHeight || 1;
        // Only climb into bar/sidebar-sized overlays. Full-viewport fixed
        // wrappers are usually app roots; selecting those would hide the whole
        // page instead of the overlay the user clicked.
        const overlayLike = rect.height <= vh * 0.5 || rect.width <= vw * 0.5;
        if (el.tagName === 'IFRAME' || overlayLike) return fixedNode;
      }
      fixedNode = fixedNode.parentElement;
      fixedDepth++;
    }

    // Shadow-DOM widgets (consent banners rendered by component frameworks, in
    // `<efilli-layout-dynamic>` for Hepsiburada, and similar) render into a
    // shadow root whose host is usually `display: inline` with a 0×0 box. The
    // hover lands on the host, and the block walk below would climb to <body>
    // and give up — which is exactly why such banners could never be picked.
    const tagLower = el.tagName.toLowerCase();
    const isShadowHost = Boolean(el.shadowRoot) || tagLower.includes('-');
    if (isShadowHost) {
      const hostRect = el.getBoundingClientRect();
      const vw = window.innerWidth || 1;
      const vh = window.innerHeight || 1;
      const overlayLike = hostRect.width <= vw * 0.5 || hostRect.height <= vh * 0.5;
      if (overlayLike) return el;
    }

    // Walk up to find a block-level or meaningful element
    let node = el;
    while (node && node !== document.documentElement) {
      if (BLOCKED_TAGS.has(node.tagName)) return null;
      const style = getComputedStyle(node);
      const isBlock = ['block', 'flex', 'grid', 'inline-block', 'table', 'list-item'].includes(style.display);
      if (isBlock && node.tagName !== 'BODY') return node;
      node = node.parentElement;
    }
    return el instanceof Element && !BLOCKED_TAGS.has(el.tagName) ? el : null;
  }

  function clearHighlight() {
    if (hoveredEl) {
      hoveredEl.classList.remove(HIGHLIGHT_CLASS);
      hoveredEl = null;
    }
    document.querySelectorAll(`.${HIGHLIGHT_CLASS}`).forEach(el => el.classList.remove(HIGHLIGHT_CLASS));
  }

  // A content script from an older version of the extension survives an
  // extension reload as an orphan: its chrome.* calls are dead, but its DOM and
  // event listeners are not. A leftover full-screen shield or action bar would
  // sit on top of the page and swallow every click, which looks exactly like
  // "this element cannot be selected". Drop anything this instance did not
  // create before building our own UI.
  function clearStaleUi() {
    document.querySelectorAll('#dh-pick-shield').forEach(node => {
      if (node === pickShieldEl) return;
      try {
        if (node.matches(':popover-open')) node.hidePopover();
      } catch (e) {}
      node.remove();
    });
    document.querySelectorAll('#dh-action-bar').forEach(node => {
      if (node === actionBarEl) return;
      node.remove();
    });
    document.querySelectorAll(`.${CANVAS_CLASS}`).forEach(node => node.remove());
    document.querySelectorAll(`.${HIGHLIGHT_CLASS}`).forEach(node => node.classList.remove(HIGHLIGHT_CLASS));
  }

  function createPickShield() {
    if (pickShieldEl) return;
    pickShieldEl = document.createElement('div');
    pickShieldEl.id = 'dh-pick-shield';
    (document.documentElement || document.body).appendChild(pickShieldEl);

    // Put the shield in the browser's top layer. A plain z-index cannot beat
    // the 2147483647 that cookie bars and sticky ads commonly use, and those
    // overlays would then receive the clicks themselves. Popovers paint above
    // every z-index; fall back to the CSS z-index when the API is unavailable.
    if (typeof pickShieldEl.showPopover === 'function') {
      pickShieldEl.setAttribute('popover', 'manual');
      try {
        pickShieldEl.showPopover();
      } catch (e) {
        pickShieldEl.removeAttribute('popover');
      }
    }
  }

  function removePickShield() {
    if (!pickShieldEl) return;
    try {
      if (pickShieldEl.matches(':popover-open')) pickShieldEl.hidePopover();
    } catch (e) {}
    pickShieldEl.remove();
    pickShieldEl = null;
  }

  function captureInlineStyle(el, prop) {
    return {
      value: el.style.getPropertyValue(prop),
      priority: el.style.getPropertyPriority(prop),
    };
  }

  function restoreInlineStyle(el, prop, snap) {
    if (!snap) return;
    if (snap.value) {
      el.style.setProperty(prop, snap.value, snap.priority);
    } else {
      el.style.removeProperty(prop);
    }
  }

  function isScrollLocked() {
    if (!document.body) return false;
    const html = document.documentElement;
    const body = document.body;
    const htmlCs = getComputedStyle(html);
    const bodyCs = getComputedStyle(body);
    const overflowLocked =
      ['hidden', 'clip'].includes(htmlCs.overflow) ||
      ['hidden', 'clip'].includes(htmlCs.overflowY) ||
      ['hidden', 'clip'].includes(bodyCs.overflow) ||
      ['hidden', 'clip'].includes(bodyCs.overflowY);

    const fixedLocked = bodyCs.position === 'fixed';
    const scrollable = Math.max(html.scrollHeight, body.scrollHeight) > window.innerHeight + 2;
    return scrollable && (overflowLocked || fixedLocked);
  }

  function shouldAttemptScrollUnlock(el) {
    if (!el || !(el instanceof Element) || !document.body) return false;
    const cs = getComputedStyle(el);
    const pos = cs.position;
    if (!['fixed', 'absolute', 'sticky'].includes(pos)) return false;

    const rect = el.getBoundingClientRect();
    const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
    const areaRatio = (Math.max(0, rect.width) * Math.max(0, rect.height)) / viewportArea;

    const z = Number.parseInt(cs.zIndex, 10);
    const highZ = Number.isFinite(z) && z >= 1000;

    const role = (el.getAttribute('role') || '').toLowerCase();
    const modalish = el.getAttribute('aria-modal') === 'true' || role === 'dialog' || role === 'alertdialog';

    return areaRatio > 0.2 || highZ || modalish;
  }

  function applyScrollUnlock() {
    if (scrollUnlockState || !document.body) return;

    const html = document.documentElement;
    const body = document.body;
    const bodyCs = getComputedStyle(body);

    let restoreY = null;
    if (bodyCs.position === 'fixed') {
      const topStr = bodyCs.top || '';
      const m = topStr.match(/-?\d+(\.\d+)?/);
      if (m) {
        const top = Number.parseFloat(m[0]);
        if (Number.isFinite(top)) restoreY = -top;
      }
    }

    scrollUnlockState = {
      html: {
        overflow: captureInlineStyle(html, 'overflow'),
        overflowY: captureInlineStyle(html, 'overflow-y'),
      },
      body: {
        overflow: captureInlineStyle(body, 'overflow'),
        overflowY: captureInlineStyle(body, 'overflow-y'),
        position: captureInlineStyle(body, 'position'),
        top: captureInlineStyle(body, 'top'),
        left: captureInlineStyle(body, 'left'),
        right: captureInlineStyle(body, 'right'),
        width: captureInlineStyle(body, 'width'),
      },
      restoreY,
    };

    html.style.setProperty('overflow', 'auto', 'important');
    html.style.setProperty('overflow-y', 'auto', 'important');
    body.style.setProperty('overflow', 'auto', 'important');
    body.style.setProperty('overflow-y', 'auto', 'important');

    if (bodyCs.position === 'fixed') {
      body.style.setProperty('position', 'static', 'important');
      body.style.setProperty('top', 'auto', 'important');
      body.style.setProperty('left', 'auto', 'important');
      body.style.setProperty('right', 'auto', 'important');
      body.style.setProperty('width', 'auto', 'important');
    }

    if (scrollUnlockState.restoreY !== null && Number.isFinite(scrollUnlockState.restoreY)) {
      requestAnimationFrame(() => {
        window.scrollTo({ top: scrollUnlockState.restoreY, left: 0, behavior: 'auto' });
      });
    }
  }

  function restoreScrollUnlock() {
    if (!scrollUnlockState || !document.body) return;
    const html = document.documentElement;
    const body = document.body;

    restoreInlineStyle(html, 'overflow', scrollUnlockState.html.overflow);
    restoreInlineStyle(html, 'overflow-y', scrollUnlockState.html.overflowY);

    restoreInlineStyle(body, 'overflow', scrollUnlockState.body.overflow);
    restoreInlineStyle(body, 'overflow-y', scrollUnlockState.body.overflowY);
    restoreInlineStyle(body, 'position', scrollUnlockState.body.position);
    restoreInlineStyle(body, 'top', scrollUnlockState.body.top);
    restoreInlineStyle(body, 'left', scrollUnlockState.body.left);
    restoreInlineStyle(body, 'right', scrollUnlockState.body.right);
    restoreInlineStyle(body, 'width', scrollUnlockState.body.width);

    scrollUnlockState = null;
  }

  function maybeUnlockScrollAfterHiding(el) {
    if (!isScrollLocked()) return;
    if (!shouldAttemptScrollUnlock(el)) return;
    applyScrollUnlock();
  }

  function hideBySelector(selector) {
    try {
      document.querySelectorAll(selector).forEach(el => {
        pauseMediaInside(el);
        maybeUnlockScrollAfterHiding(el);
        el.style.setProperty('display', 'none', 'important');
        el.dataset.dhHidden = 'true';
      });
    } catch (e) {}
  }

  function normalizeUrl(url) {
    try {
      const u = new URL(url);
      return `${u.origin}${u.pathname}${u.search}`;
    } catch {
      return url;
    }
  }

  function normalizeOrigin(url) {
    try {
      return new URL(url).origin;
    } catch {
      return '';
    }
  }

  // ── CSS Selector Generation ───────────────────────────────────────────────
  function generateSelector(el) {
    const isReasonableMatch = (sel) => {
      try {
        const n = document.querySelectorAll(sel).length;
        return n >= 1 && n <= 5;
      } catch {
        return false;
      }
    };

    // Try ID first. Escape it so ids containing characters like "/" (common
    // in ad slots, e.g. "gpt_unit_/1024435/...") still produce a valid
    // selector instead of being skipped. UUID-like ids are skipped: consent
    // banners and component frameworks generate a new one on every render.
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (
      el.id &&
      !/\s/.test(el.id) &&
      el.id.length <= 100 &&
      !isUuid.test(el.id) &&
      typeof CSS !== 'undefined' &&
      CSS.escape
    ) {
      const idSelector = `#${CSS.escape(el.id)}`;
      if (isReasonableMatch(idSelector)) return idSelector;
    }

    const stableAttrs = [
      'data-testid',
      'data-test',
      'data-cy',
      'data-qa',
      'data-automation-id',
      'data-name',
      'aria-label',
      'role',
      'name',
    ];

    for (const attr of stableAttrs) {
      const raw = el.getAttribute && el.getAttribute(attr);
      if (!raw) continue;
      const value = raw.trim();
      if (!value || value.length > 80) continue;
      if (/\s/.test(value) && attr !== 'aria-label') continue;

      const candidate = `[${attr}="${CSS.escape(value)}"]`;
      if (isReasonableMatch(candidate)) return candidate;

      const tagCandidate = `${el.tagName.toLowerCase()}${candidate}`;
      if (isReasonableMatch(tagCandidate)) return tagCandidate;
    }

    const parts = [];
    let node = el;

    while (node && node !== document.documentElement && node.tagName !== 'BODY') {
      const tag = node.tagName.toLowerCase();
      const parent = node.parentElement;

      if (!parent) break;

      // Count same-tag siblings
      const siblings = Array.from(parent.children).filter(s => s.tagName === node.tagName);
      let part = tag;

      // Add up to 2 stable class names as hints
      const stableClasses = Array.from(node.classList)
        .filter(c => !/\b(dh-|js-|is-|has-)\b/.test(c) && c.length < 30)
        .slice(0, 2);
      if (stableClasses.length > 0) {
        part += '.' + stableClasses.map(c => CSS.escape(c)).join('.');
      } else if (siblings.length > 1) {
        const idx = siblings.indexOf(node) + 1;
        part += `:nth-of-type(${idx})`;
      }

      parts.unshift(part);

      // Stop if we have a unique match already
      if (document.querySelectorAll(parts.join(' > ')).length === 1) break;

      node = parent;
    }

    const path = parts.join(' > ');
    if (path) return path;

    try {
      const tag = el.tagName.toLowerCase();
      const parent = el.parentElement;
      if (!parent) return tag;
      const siblings = Array.from(parent.children).filter(s => s.tagName === el.tagName);
      if (siblings.length <= 1) return tag;
      const idx = siblings.indexOf(el) + 1;
      return `${tag}:nth-of-type(${idx})`;
    } catch {
      return el.tagName.toLowerCase();
    }
  }

  // ── Particle Dissolution ──────────────────────────────────────────────────

  /**
   * Parse "rgb(r, g, b)" or "rgba(r, g, b, a)" → {r, g, b}
   * Returns null if not parseable.
   */
  function parseRgb(colorStr) {
    const m = colorStr.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (!m) return null;
    return { r: +m[1], g: +m[2], b: +m[3] };
  }

  /**
   * Walk up the DOM tree to find the first non-transparent background color.
   */
  function getEffectiveBgColor(el) {
    let node = el;
    while (node && node !== document.documentElement) {
      const bg = getComputedStyle(node).backgroundColor;
      const rgb = parseRgb(bg);
      if (rgb && !(rgb.r === 0 && rgb.g === 0 && rgb.b === 0 && bg.includes('0)'))) {
        // Skip transparent
        if (!bg.includes('rgba') || !bg.endsWith(', 0)')) return rgb;
      }
      node = node.parentElement;
    }
    return { r: 20, g: 20, b: 40 }; // Deep navy fallback
  }

  /**
   * Main dissolution: capture element visuals as particles, animate, then hide.
   */
  function dissolveElement(el) {
    if (isAnimating) return;
    isAnimating = true;
    pauseMediaInside(el);

    // Every exit path goes through finish() so the element is always hidden and
    // `isAnimating` is always released. Previously a throttled/stalled
    // requestAnimationFrame (background tab, reduced motion, canvas failure)
    // left `isAnimating` true forever and pick mode silently ignored every
    // later click.
    let finished = false;
    let animId = null;
    let safetyId = null;
    let canvas = null;
    const hideEl = getHideTarget(el);

    const onVisibilityChange = () => {
      if (document.hidden) finish();
    };

    function finish() {
      if (finished) return;
      finished = true;
      if (animId !== null) cancelAnimationFrame(animId);
      if (safetyId !== null) clearTimeout(safetyId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (canvas) canvas.remove();
      finallyHide(hideEl, el);
    }

    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      finish();
      return;
    }

    // ── Sample colors from the element ──────────────────────────────────────
    const elStyle = getComputedStyle(el);
    const bgRgb = getEffectiveBgColor(el) || { r: 80, g: 40, b: 160 };
    const fgRgb = parseRgb(elStyle.color) || { r: 220, g: 220, b: 255 };

    // Build a palette of 4–6 colors to give particles variety
    const palette = buildPalette(bgRgb, fgRgb);

    // ── Create canvas ────────────────────────────────────────────────────────
    canvas = document.createElement('canvas');
    canvas.className = CANVAS_CLASS;
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    (document.documentElement || document.body).appendChild(canvas);
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      finish();
      return;
    }

    // ── Create particles ─────────────────────────────────────────────────────
    const area = rect.width * rect.height;
    const PARTICLE_COUNT = Math.min(Math.max(Math.floor(area / 18), 80), 1200);

    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    const particles = [];
    for (let i = 0; i < PARTICLE_COUNT; i++) {
      const x = rect.left + Math.random() * rect.width;
      const y = rect.top + Math.random() * rect.height;

      // Angle radiates from center with slight spread
      const angle = Math.atan2(y - cy, x - cx) + (Math.random() - 0.5) * 1.2;
      const dist = Math.hypot(x - cx, y - cy);
      const speed = 0.8 + Math.random() * 3.5 + dist * 0.005;

      const color = palette[Math.floor(Math.random() * palette.length)];

      particles.push({
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - (Math.random() * 0.5), // slight upward bias
        alpha: 0.85 + Math.random() * 0.15,
        size: 1.2 + Math.random() * 2.8,
        color,
        decay: 0.008 + Math.random() * 0.016,
        twinkle: Math.random() < 0.15, // some particles twinkle
        twinklePhase: Math.random() * Math.PI * 2,
      });
    }

    // ── Add glowing sparkles on top ──────────────────────────────────────────
    const SPARKLE_COUNT = Math.min(Math.floor(PARTICLE_COUNT / 6), 50);
    for (let i = 0; i < SPARKLE_COUNT; i++) {
      const x = rect.left + Math.random() * rect.width;
      const y = rect.top + Math.random() * rect.height;
      particles.push({
        x,
        y,
        vx: (Math.random() - 0.5) * 2,
        vy: -1 - Math.random() * 2,
        alpha: 1,
        size: 3 + Math.random() * 3,
        color: { r: 200, g: 160, b: 255 }, // bright violet sparkle
        decay: 0.02 + Math.random() * 0.02,
        twinkle: true,
        twinklePhase: Math.random() * Math.PI * 2,
        sparkle: true,
      });
    }

    // ── Hide element immediately (canvas covers its area) ────────────────────
    el.style.setProperty('visibility', 'hidden', 'important');

    // ── Animation loop ───────────────────────────────────────────────────────
    let frame = 0;

    function animate() {
      if (finished) return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      let anyAlive = false;
      frame++;

      for (const p of particles) {
        if (p.alpha <= 0) continue;
        anyAlive = true;

        // Physics
        p.x += p.vx;
        p.y += p.vy;
        p.vy += 0.04; // gravity
        p.vx *= 0.985; // horizontal drag
        p.vy *= 0.985; // vertical drag
        p.alpha -= p.decay;

        let renderAlpha = Math.max(0, p.alpha);

        if (p.twinkle) {
          p.twinklePhase += 0.15;
          renderAlpha *= 0.7 + 0.3 * Math.sin(p.twinklePhase);
        }

        if (p.sparkle) {
          // Draw a 4-point star
          drawStar(ctx, p.x, p.y, p.size, renderAlpha, p.color);
        } else {
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(${p.color.r}, ${p.color.g}, ${p.color.b}, ${renderAlpha})`;
          ctx.fill();
        }
      }

      if (anyAlive) {
        animId = requestAnimationFrame(animate);
      } else {
        // Animation done — fully hide element
        finish();
      }
    }

    // Background tabs throttle (and may stop) requestAnimationFrame. The timer
    // guarantees the element still gets hidden and pick mode stays usable.
    safetyId = setTimeout(finish, 2600);
    document.addEventListener('visibilitychange', onVisibilityChange);

    animId = requestAnimationFrame(animate);
  }

  function drawStar(ctx, x, y, size, alpha, color) {
    const spikes = 4;
    const outerR = size;
    const innerR = size * 0.38;
    ctx.save();
    ctx.beginPath();
    ctx.translate(x, y);
    for (let i = 0; i < spikes * 2; i++) {
      const r = i % 2 === 0 ? outerR : innerR;
      const angle = (i / (spikes * 2)) * Math.PI * 2 - Math.PI / 2;
      const px = Math.cos(angle) * r;
      const py = Math.sin(angle) * r;
      i === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py);
    }
    ctx.closePath();

    // Glow
    ctx.shadowColor = `rgba(${color.r}, ${color.g}, ${color.b}, ${alpha})`;
    ctx.shadowBlur = size * 3;
    ctx.fillStyle = `rgba(${color.r}, ${color.g}, ${color.b}, ${alpha})`;
    ctx.fill();
    ctx.restore();
  }

  function buildPalette(bg, fg) {
    // Mix between bg and fg at various stops, plus purple/cyan accent
    const accent1 = { r: 147, g: 51, b: 234 };  // vivid purple
    const accent2 = { r: 56, g: 189, b: 248 };   // sky blue
    const accent3 = { r: 192, g: 132, b: 252 };  // lavender
    return [
      bg,
      fg,
      lerp(bg, fg, 0.4),
      lerp(bg, fg, 0.7),
      accent1,
      accent2,
      accent3,
      lerp(accent1, accent2, 0.5),
    ];
  }

  function lerp(a, b, t) {
    return {
      r: Math.round(a.r + (b.r - a.r) * t),
      g: Math.round(a.g + (b.g - a.g) * t),
      b: Math.round(a.b + (b.b - a.b) * t),
    };
  }

  // ── Persist & finalize ────────────────────────────────────────────────────
  async function finallyHide(el, visualEl) {
    isAnimating = false;
    if (visualEl && visualEl !== el) visualEl.style.removeProperty('visibility');
    el.style.removeProperty('visibility');
    pauseMediaInside(el);
    maybeUnlockScrollAfterHiding(el);
    el.style.setProperty('display', 'none', 'important');
    el.dataset.dhHidden = 'true';

    const selector = generateSelector(el);
    // Two content-script instances (or a double click) can resolve the same
    // element twice; keep the stored list free of duplicates.
    if (selector && !hiddenSelectors.includes(selector)) hiddenSelectors.push(selector);

    updateActionBarCount();

    try {
      await sendToBackground({
        action: 'addHiddenElement',
        url: window.location.href,
        selector,
      });
    } catch (e) {}
  }

  // ── Undo / Restore ────────────────────────────────────────────────────────
  async function undoLast() {
    try {
      const resp = await sendToBackground({ action: 'undoLast' });
      if (resp?.removed) {
        const selector = resp.removed;
        hiddenSelectors = hiddenSelectors.filter(s => s !== selector);
        document.querySelectorAll(selector).forEach(el => {
          el.style.removeProperty('display');
          delete el.dataset.dhHidden;
        });
        updateActionBarCount();
        if (hiddenSelectors.length === 0) restoreScrollUnlock();
      }
    } catch (e) {}
  }

  async function restoreAll() {
    try {
      await sendToBackground({ action: 'restoreAll' });
      restoreAllLocalOnly();
    } catch (e) {}
  }

  function restoreAllLocalOnly() {
    document.querySelectorAll('[data-dh-hidden]').forEach(el => {
      el.style.removeProperty('display');
      delete el.dataset.dhHidden;
    });
    hiddenSelectors = [];
    updateActionBarCount();
    restoreScrollUnlock();
  }

  // ── Floating Action Bar ───────────────────────────────────────────────────
  function createActionBar() {
    if (actionBarEl) return;
    
    // Fetch localized strings (fallback to English if not available)
    const strHidden = getMsg('barHidden', 'Hidden:');
    const strUndo = getMsg('btnUndo', 'Undo Last');
    const strRestore = getMsg('btnRestore', 'Restore All');
    const strDone = getMsg('btnDone', 'Done (Esc)');

    actionBarEl = document.createElement('div');
    actionBarEl.id = 'dh-action-bar';

    // Count badge
    const countBadge = document.createElement('span');
    countBadge.className = 'dh-count-badge';
    const countLabel = document.createTextNode(strHidden + ' ');
    const countSpan = document.createElement('span');
    countSpan.id = 'dh-hidden-count';
    countSpan.textContent = String(hiddenSelectors.length);
    countBadge.appendChild(countLabel);
    countBadge.appendChild(countSpan);

    // Undo button
    const undoBtn = document.createElement('button');
    undoBtn.id = 'dh-undo-btn';
    undoBtn.textContent = strUndo;
    if (hiddenSelectors.length === 0) undoBtn.disabled = true;

    // Restore button
    const restoreBtn = document.createElement('button');
    restoreBtn.id = 'dh-restore-btn';
    restoreBtn.textContent = strRestore;
    if (hiddenSelectors.length === 0) restoreBtn.disabled = true;

    // Done / cancel button
    const cancelBtn = document.createElement('button');
    cancelBtn.id = 'dh-cancel-btn';
    cancelBtn.className = 'dh-cancel-btn';
    cancelBtn.textContent = strDone;

    actionBarEl.appendChild(countBadge);
    actionBarEl.appendChild(undoBtn);
    actionBarEl.appendChild(restoreBtn);
    actionBarEl.appendChild(cancelBtn);
    // Keep the bar inside the shield: the shield lives in the top layer, so a
    // sibling bar would be painted underneath it and become unclickable.
    (pickShieldEl || document.documentElement || document.body).appendChild(actionBarEl);

    document.getElementById('dh-undo-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      undoLast();
    });
    document.getElementById('dh-restore-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      restoreAll();
    });
    document.getElementById('dh-cancel-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      disablePickMode();
      sendToBackground({ action: 'setPickMode', active: false });
    });
  }

  function removeActionBar() {
    if (actionBarEl) {
      actionBarEl.remove();
      actionBarEl = null;
    }
  }

  function updateActionBarCount() {
    if (!actionBarEl) return;
    const countEl = document.getElementById('dh-hidden-count');
    if (countEl) countEl.textContent = hiddenSelectors.length;
    
    const undoBtn = document.getElementById('dh-undo-btn');
    const restoreBtn = document.getElementById('dh-restore-btn');
    if (undoBtn) undoBtn.disabled = hiddenSelectors.length === 0;
    if (restoreBtn) restoreBtn.disabled = hiddenSelectors.length === 0;
  }

  // ── Android long-press floating ODAK button ───────────────────────────────
  // Firefox for Android and Edge for Android have no right-click menu. A long
  // press fires `contextmenu` there, so we replace the native menu on empty
  // page areas with a floating ODAK button that reveals the same quick actions
  // as the desktop right-click submenu. Text, links, images, editable fields
  // and active selections keep their native browser selection/menu untouched.
  const MOBILE_MENU_EXCLUDE = 'a, button, input, textarea, select, [contenteditable], img, video, audio, iframe, [role="button"], [role="link"]';

  function mobileMenuHost(url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      return normalizeHost(parsed.hostname);
    } catch (e) {
      return '';
    }
  }

  async function initMobileLongPressMenu() {
    const stored = await storageGet(CONTEXT_MENU_KEY);
    mobileMenuEnabled = stored[CONTEXT_MENU_KEY] !== false;

    window.addEventListener('contextmenu', onMobileContextMenu, { capture: true, passive: false });
    window.addEventListener('pointerdown', onMobileMenuOutsidePointerDown, true);
    window.addEventListener('click', onMobileLongPressClick, true);
    window.addEventListener('keydown', onMobileMenuKeyDown, true);
    document.addEventListener('selectionchange', onMobileMenuSelectionChange);
  }

  function allowsTextSelection(el) {
    try {
      const style = getComputedStyle(el);
      return style.userSelect !== 'none' && style.webkitUserSelect !== 'none';
    } catch (e) {
      return true;
    }
  }

  function hasDirectText(el) {
    for (const node of el.childNodes) {
      if (node.nodeType === 3 && /\S/.test(node.data || '')) return true;
    }
    return false;
  }

  // On Android the native contextmenu event fires at the start of a long press,
  // usually before a selection exists yet, so `getSelection()` alone is not
  // enough to tell text apart from blank space. Check the hit element's own text
  // and (when available) the caret/range position at the exact press point.
  function isTextLongPress(event) {
    const target = event.target;
    if (target && target.nodeType === 3) return /\S/.test(target.data || '');
    if (!(target instanceof Element)) return false;
    if (target.closest(MOBILE_MENU_EXCLUDE)) return true;
    if (!allowsTextSelection(target)) return false;
    if (hasDirectText(target)) return true;

    const x = event.clientX;
    const y = event.clientY;
    // Firefox exposes the text range under the pointer on the event itself;
    // Chromium/Edge use caretRangeFromPoint, Firefox also caretPositionFromPoint.
    let caretNode = event.rangeParent?.nodeType === 3 ? event.rangeParent : null;
    let caretOffset = caretNode ? (event.rangeOffset || 0) : 0;
    let caretRect = null;
    try {
      if (typeof document.caretRangeFromPoint === 'function') {
        const range = document.caretRangeFromPoint(x, y);
        if (range && range.startContainer) {
          caretNode = range.startContainer;
          caretOffset = range.startOffset;
          caretRect = range.getBoundingClientRect?.() || null;
        }
      } else if (!caretNode && typeof document.caretPositionFromPoint === 'function') {
        const pos = document.caretPositionFromPoint(x, y);
        if (pos && pos.offsetNode) {
          caretNode = pos.offsetNode;
          caretOffset = pos.offset || 0;
        }
      }
      if (caretNode && caretNode.nodeType === 3 && !caretRect) {
        const range = document.createRange();
        range.setStart(caretNode, Math.min(caretOffset, caretNode.data?.length || 0));
        range.collapse(true);
        caretRect = range.getBoundingClientRect();
      }
    } catch (e) {}
    if (!caretNode || caretNode.nodeType !== 3) return false;

    const text = caretNode.data || '';
    const ch = text[caretOffset] ?? text[caretOffset - 1] ?? '';
    if (!/\S/.test(ch)) return false;
    // Only count as a text press when the caret is right next to the touch
    // point — caret APIs snap to the nearest line and would otherwise treat
    // blank margins as text.
    if (caretRect) {
      const dx = Math.max(0, caretRect.left - x, x - caretRect.right);
      const dy = Math.max(0, caretRect.top - y, y - caretRect.bottom);
      return dx <= 12 && dy <= 12;
    }
    return true;
  }

  function onMobileContextMenu(event) {
    // While picking an element, suppress the native menu too — a long press
    // should not interrupt Pick Mode.
    if (pickModeActive) {
      event.preventDefault();
      return;
    }
    if (!mobileMenuEnabled) return;
    if (mobileMenuEl && mobileMenuEl.contains(event.target)) return;
    const selection = window.getSelection?.();
    if (selection && String(selection).trim()) return;
    if (isTextLongPress(event)) return;

    event.preventDefault();
    event.stopPropagation();
    suppressLongPressClick = true;
    setTimeout(() => { suppressLongPressClick = false; }, 400);
    showMobileMenu();
  }

  function onMobileMenuSelectionChange() {
    if (!mobileMenuEl) return;
    const selection = window.getSelection?.();
    if (selection && String(selection).trim()) hideMobileMenu();
  }

  function onMobileLongPressClick(event) {
    if (!suppressLongPressClick) return;
    if (mobileMenuEl && mobileMenuEl.contains(event.target)) {
      if (Date.now() - mobileMenuOpenedAt < 350) {
        // The click synthesized at the end of the long press must not hit the
        // freshly opened button or one of its items.
        event.preventDefault();
        event.stopPropagation();
      }
      suppressLongPressClick = false;
      return;
    }
    suppressLongPressClick = false;
    event.preventDefault();
    event.stopPropagation();
  }

  function onMobileMenuOutsidePointerDown(event) {
    if (!mobileMenuEl) return;
    if (mobileMenuEl.contains(event.target)) return;
    if (Date.now() - mobileMenuOpenedAt < 350) return;
    hideMobileMenu();
  }

  function onMobileMenuKeyDown(event) {
    if (event.key === 'Escape') hideMobileMenu();
  }

  function showMobileMenu() {
    if (mobileMenuEl) {
      refreshMobileMenuItems();
      return;
    }

    const title = getMsg('contextMenuRoot', 'ODAK');
    const container = document.createElement('div');
    container.id = 'dh-mobile-menu';
    container.setAttribute('role', 'dialog');
    container.setAttribute('aria-label', title);

    const card = document.createElement('div');
    card.id = 'dh-mobile-menu-card';
    const header = document.createElement('div');
    header.className = 'dh-mobile-menu-title';
    header.appendChild(createOdakHeaderIcon());
    const headerText = document.createElement('span');
    headerText.textContent = title;
    header.appendChild(headerText);
    const list = document.createElement('div');
    list.id = 'dh-mobile-menu-items';
    card.appendChild(header);
    card.appendChild(list);

    const fab = document.createElement('button');
    fab.id = 'dh-mobile-fab';
    fab.type = 'button';
    fab.setAttribute('aria-label', title);
    fab.setAttribute('aria-expanded', 'true');
    fab.textContent = 'ODAK';
    fab.addEventListener('click', (event) => {
      event.stopPropagation();
      const collapsed = card.classList.toggle('dh-mobile-menu-collapsed');
      fab.setAttribute('aria-expanded', String(!collapsed));
    });

    container.appendChild(card);
    container.appendChild(fab);
    (document.documentElement || document.body).appendChild(container);

    // Top layer keeps the button above cookie bars and sticky ads that use a
    // maximal z-index; fall back to CSS z-index when popover is unavailable.
    if (typeof container.showPopover === 'function') {
      container.setAttribute('popover', 'manual');
      try {
        container.showPopover();
      } catch (e) {
        container.removeAttribute('popover');
      }
    }

    mobileMenuEl = container;
    mobileMenuOpenedAt = Date.now();
    refreshMobileMenuItems();
  }

  // Inline SVG of the ODAK eye-with-slash mark, built with createElementNS so
  // strict page CSPs cannot block it and no extension resource allowlist is
  // needed.
  function createOdakHeaderIcon() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('dh-mobile-menu-icon');

    const defs = document.createElementNS(ns, 'defs');
    const grad = document.createElementNS(ns, 'linearGradient');
    grad.setAttribute('id', 'dh-odak-header-grad');
    grad.setAttribute('x1', '2');
    grad.setAttribute('y1', '20');
    grad.setAttribute('x2', '22');
    grad.setAttribute('y2', '4');
    grad.setAttribute('gradientUnits', 'userSpaceOnUse');
    const stopPurple = document.createElementNS(ns, 'stop');
    stopPurple.setAttribute('offset', '0%');
    stopPurple.setAttribute('stop-color', '#a855f7');
    const stopCyan = document.createElementNS(ns, 'stop');
    stopCyan.setAttribute('offset', '100%');
    stopCyan.setAttribute('stop-color', '#38bdf8');
    grad.appendChild(stopPurple);
    grad.appendChild(stopCyan);
    defs.appendChild(grad);
    svg.appendChild(defs);

    const eye = document.createElementNS(ns, 'path');
    eye.setAttribute('d', 'M2.2 12S5.8 6 12 6s9.8 6 9.8 6-3.6 6-9.8 6-9.8-6-9.8-6z');
    eye.setAttribute('stroke', 'url(#dh-odak-header-grad)');
    eye.setAttribute('stroke-width', '1.8');
    eye.setAttribute('stroke-linecap', 'round');
    eye.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(eye);

    const pupil = document.createElementNS(ns, 'circle');
    pupil.setAttribute('cx', '12');
    pupil.setAttribute('cy', '12');
    pupil.setAttribute('r', '2.6');
    pupil.setAttribute('stroke', 'url(#dh-odak-header-grad)');
    pupil.setAttribute('stroke-width', '1.8');
    svg.appendChild(pupil);

    const slash = document.createElementNS(ns, 'path');
    slash.setAttribute('d', 'M4 20L20 4');
    slash.setAttribute('stroke', 'url(#dh-odak-header-grad)');
    slash.setAttribute('stroke-width', '2');
    slash.setAttribute('stroke-linecap', 'round');
    svg.appendChild(slash);

    return svg;
  }

  function hideMobileMenu() {
    if (!mobileMenuEl) return;
    try {
      if (mobileMenuEl.matches(':popover-open')) mobileMenuEl.hidePopover();
    } catch (e) {}
    mobileMenuEl.remove();
    mobileMenuEl = null;
  }

  function refreshMobileMenuItems() {
    if (!mobileMenuEl) return;
    const list = mobileMenuEl.querySelector('#dh-mobile-menu-items');
    if (!list) return;
    list.textContent = '';

    storageGet([ADBLOCK_STORAGE_KEY, ADBLOCK_PAUSED_KEY, ADBLOCK_TRUSTED_KEY]).then(data => {
      if (!mobileMenuEl || mobileMenuEl.querySelector('#dh-mobile-menu-items') !== list) return;
      const protectionEnabled = data[ADBLOCK_STORAGE_KEY] !== false;
      const trustedEnabled = data[ADBLOCK_TRUSTED_KEY] !== false;
      const host = mobileMenuHost(window.location.href);
      const pausedSites = Array.isArray(data[ADBLOCK_PAUSED_KEY])
        ? data[ADBLOCK_PAUSED_KEY].map(normalizeHost).filter(Boolean)
        : [];
      const sitePaused = Boolean(host) && pausedSites.some(site => host === site || host.endsWith(`.${site}`));

      // While global protection is paused ("Resume ODAK protection" is shown),
      // the per-site pause/resume action has no effect, so hide it.
      if (protectionEnabled && host) {
        const label = !trustedEnabled
          ? getMsg('adblockTrustedEnable', 'Enable trusted sites')
          : sitePaused
            ? getMsg('contextMenuResumeSite', 'Enable on this site')
            : getMsg('contextMenuPauseSite', 'Pause on this site');
        list.appendChild(createMobileMenuItem(label, 'site'));
      }

      list.appendChild(createMobileMenuItem(getMsg('contextMenuHideAds', 'Hide ads manually'), 'hide'));
      list.appendChild(createMobileMenuItem(
        protectionEnabled
          ? getMsg('contextMenuPauseProtection', 'Pause ODAK protection')
          : getMsg('contextMenuResumeProtection', 'Resume ODAK protection'),
        'protection'
      ));
      list.appendChild(createMobileMenuItem(getMsg('contextMenuSettings', 'ODAK Settings'), 'settings', true));
    });
  }

  function createMobileMenuItem(label, action, separated = false) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = separated ? 'dh-mobile-menu-item dh-mobile-menu-settings' : 'dh-mobile-menu-item';
    btn.dataset.dhMobileAction = action;
    btn.textContent = label;
    btn.addEventListener('click', async (event) => {
      event.stopPropagation();
      suppressLongPressClick = false;
      hideMobileMenu();
      if (action === 'site') {
        await sendToBackground({ action: 'mobileMenuToggleSite', url: window.location.href });
      } else if (action === 'hide') {
        enablePickMode();
        await sendToBackground({ action: 'setPickMode', active: true });
      } else if (action === 'protection') {
        await sendToBackground({ action: 'mobileMenuToggleProtection' });
      } else if (action === 'settings') {
        await sendToBackground({ action: 'mobileMenuOpenSettings' });
      }
    });
    return btn;
  }
})();
