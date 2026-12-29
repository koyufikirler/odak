/**
 * generate_rules.js — Builds the ad/tracker rulesets used by
 * declarativeNetRequest (rules/*.json) plus the metadata that powers the
 * control panel's Filters tab (rules/lists.json).
 *
 * Run after editing the lists below, or after refreshing the regional data:
 *   node generate_regional.js --refresh
 *   node generate_rules.js
 *
 * The generated files are committed. The browser compiles them natively, so
 * blocking costs no per-request JavaScript and no content-script work.
 */

const fs = require('fs');
const path = require('path');

const REGIONAL_SOURCES = require('./regional-sources.json');

// Requests that can carry ads. main_frame is deliberately excluded: clicking a
// link to an ad network should still navigate instead of dying on a blank page.
const RESOURCE_TYPES = [
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'media',
  'websocket',
  'other',
];

// Curated, high-confidence ad delivery and ad-serving hosts. One entry covers
// the whole domain tree (example.com also matches cdn.example.com).
const CORE_AD_HOSTS = [
  // Google, Microsoft, Amazon and social ad delivery
  'doubleclick.net',
  'googleadservices.com',
  'googlesyndication.com',
  'adservice.google.com',
  'googletagservices.com',
  '2mdn.net',
  'amazon-adsystem.com',
  'assoc-amazon.com',
  'ads.yahoo.com',
  'ads.linkedin.com',
  'ads.tiktok.com',
  'ads.twitter.com',
  'ads.pinterest.com',

  // Exchanges, SSPs and ad servers
  'adnxs.com',
  'adnxs-simple.com',
  'appnexus.com',
  'rubiconproject.com',
  'magnite.com',
  'pubmatic.com',
  'openx.net',
  'criteo.com',
  'criteo.net',
  'casalemedia.com',
  '33across.com',
  'sharethrough.com',
  'triplelift.com',
  'teads.tv',
  'smartadserver.com',
  'sascdn.com',
  'adform.net',
  'adition.com',
  'yieldmo.com',
  'sovrn.com',
  'lijit.com',
  'indexexchange.com',
  'contextweb.com',
  'districtm.io',
  'media.net',
  'mnet-ad.net',
  'advertising.com',
  'adap.tv',
  'amobee.com',
  'bidswitch.net',
  'gumgum.com',
  'undertone.com',
  'spotxchange.com',
  'spotx.tv',
  '1rx.io',
  'adroll.com',
  'adsrvr.org',
  'bidr.io',
  '360yield.com',
  'improvedigital.com',
  'yieldlab.net',
  'freewheel.tv',
  'fwmrm.net',
  'stickyadstv.com',
  'innovid.com',
  'tremorhub.com',
  'tremorvideo.com',
  'telaria.com',
  'springserve.com',
  'serving-sys.com',
  'flashtalking.com',
  'conversantmedia.com',
  'dotomi.com',
  'exponential.com',
  'tribalfusion.com',
  'valueclick.com',
  'fastclick.net',
  'adbutler.com',
  'servedbyadbutler.com',
  'admarketplace.com',
  'bidmachine.io',
  'smaato.com',
  'aniview.com',
  'adhese.com',
  'engageya.com',
  'kargo.com',
  'primis.tech',
  'connatix.com',
  'vidazoo.com',
  'adskeeper.com',
  'setupad.com',
  'adlightning.com',
  'blockthrough.com',
  'buysellads.com',
  'carbonads.com',
  'mediavine.com',
  'adthrive.com',
  'ezoic.net',
  'monumetric.com',

  // Native / sponsored content
  'taboola.com',
  'outbrain.com',
  'zemanta.com',
  'plista.com',
  'ligatus.com',
  'nativo.com',
  'mgid.com',
  'revcontent.com',
  'zergnet.com',
  'dianomi.com',
  'adsnative.com',
  'seedtag.com',
  'ogury.com',
  'loopme.me',
  'infolinks.com',
  'vibrantmedia.com',
  'intellitxt.com',

  // Turkish ad platforms (kept in the always-on core list so they stay
  // blocked even when the optional regional Turkish list is disabled).
  'adhood.com',
  'admatic.com.tr',
  'admost.com',
];

// Pop-under, push and low-quality ad networks. Kept in their own optional list
// because these are the hosts most likely to trip a false positive.
const RISKY_AD_HOSTS = [
  'adcash.com',
  'propellerads.com',
  'propellersads.com',
  'popads.net',
  'popcash.net',
  'adsterra.com',
  'hilltopads.net',
  'clickadu.com',
  'exoclick.com',
  'juicyads.com',
  'trafficjunky.net',
  'trafficstars.com',
  'tsyndicate.com',
  'evadav.com',
  'galaksion.com',
  'adspyglass.com',
  'ad-maven.com',
  'bidvertiser.com',
  'clicksor.com',
];

// In-app ad SDKs and mobile mediation networks.
const MOBILE_AD_HOSTS = [
  'applovin.com',
  'applvn.com',
  'unityads.unity3d.com',
  'ironsrc.com',
  'supersonicads.com',
  'vungle.com',
  'chartboost.com',
  'mintegral.com',
  'mopub.com',
  'inmobi.com',
  'startapp.com',
  'tapjoy.com',
  'adcolony.com',
  'fyber.com',
  'appodeal.com',
  'digitalturbine.com',
  'liftoff.io',
  'mobvista.com',
];

// Regional ad platforms move in through regional-sources.json; see
// generate_regional.js. They are off by default, like uBlock's language lists.

const LISTS = [
  {
    id: 'ads',
    file: 'ads.json',
    category: 'ads',
    nameKey: 'filterAdsName',
    descKey: 'filterAdsDesc',
    hosts: CORE_AD_HOSTS,
    defaultEnabled: true,
    recommended: true,
  },
  {
    id: 'easylist',
    // The EasyList text is bundled as a local file inside the extension
    // (rules/easylist.txt) and served from there. The remote URL is only polled
    // to detect upstream changes; the local copy is what feeds the DNR engine.
    localFile: 'rules/easylist.txt',
    remoteUrl: 'https://easylist.to/easylist/easylist.txt',
    category: 'ads',
    nameKey: 'filterEasyListName',
    descKey: 'filterEasyListDesc',
    defaultEnabled: true,
    recommended: false,
    attribution: 'EasyList',
  },
  {
    id: 'privacy',
    // The EasyPrivacy text is bundled as a local file inside the extension
    // (rules/easyprivacy.txt) and served from there; the remote URL is only
    // polled for upstream changes.
    localFile: 'rules/easyprivacy.txt',
    remoteUrl: 'https://easylist.to/easylist/easyprivacy.txt',
    category: 'privacy',
    nameKey: 'filterEasyPrivacyName',
    descKey: 'filterEasyPrivacyDesc',
    defaultEnabled: true,
    recommended: true,
    attribution: 'EasyPrivacy',
  },
  {
    id: 'pgl',
    // Peter Lowe's blocklist ships as a local file inside the extension
    // (rules/pgl.txt); the remote URL is only polled for upstream changes.
    localFile: 'rules/pgl.txt',
    remoteUrl: 'https://pgl.yoyo.org/adservers/serverlist.php?hostformat=nohtml&showintro=0&mimetype=plaintext',
    category: 'privacy',
    nameKey: 'filterPeterLoweName',
    descKey: 'filterPeterLoweDesc',
    defaultEnabled: true,
    recommended: false,
    attribution: 'Peter Lowe',
  },
  {
    id: 'legitimate-url-shortener',
    // The Legitimate URL Shortener list (Dandelion Sprout's adfilt repo) ships
    // as a local file inside the extension (rules/legitimate-url-shortener.txt)
    // and is served from there; the remote URL is only polled for upstream
    // changes, so an up-to-date local copy is never re-downloaded.
    localFile: 'rules/legitimate-url-shortener.txt',
    remoteUrl: 'https://raw.githubusercontent.com/DandelionSprout/adfilt/master/LegitimateURLShortener.txt',
    category: 'privacy',
    nameKey: 'filterLegitimateUrlShortenerName',
    descKey: 'filterLegitimateUrlShortenerDesc',
    defaultEnabled: false,
    recommended: false,
    attribution: 'Dandelion Sprout',
  },
  {
    id: 'lan-block',
    // The Block Outsider Intrusion into LAN list (uBlock Origin's uAssets repo)
    // ships as a local file inside the extension (rules/lan-block.txt) and is
    // served from there; the remote URL is only polled for upstream changes, so
    // an up-to-date local copy is never re-downloaded.
    localFile: 'rules/lan-block.txt',
    remoteUrl: 'https://raw.githubusercontent.com/uBlockOrigin/uAssetsCDN/master/filters/lan-block.txt',
    category: 'privacy',
    nameKey: 'filterLanBlockName',
    descKey: 'filterLanBlockDesc',
    defaultEnabled: true,
    recommended: false,
    attribution: 'uBlock Origin',
  },
  {
    id: 'adguard-tracking-protection',
    // The AdGuard Tracking Protection filter list ships as a local file inside
    // the extension (rules/adguard-tracking-protection.txt) and is served from
    // there; the remote URL is only polled for upstream changes, so an
    // up-to-date local copy is never re-downloaded.
    localFile: 'rules/adguard-tracking-protection.txt',
    remoteUrl: 'https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_3_Spyware/filter.txt',
    category: 'privacy',
    nameKey: 'filterAdguardTrackingProtectionName',
    descKey: 'filterAdguardTrackingProtectionDesc',
    defaultEnabled: true,
    recommended: false,
    attribution: 'AdGuard',
  },
  {
    id: 'adguard-mail-tracking-protection',
    // The AdGuard Email Tracking Protection filter ships as a local file
    // (rules/adguard-mail-tracking-protection.txt) and is never polled in the
    // background: remote access happens only when the user presses Refresh.
    // A conditional request (If-None-Match) then avoids downloading an
    // unchanged list.
    localFile: 'rules/adguard-mail-tracking-protection.txt',
    remoteUrl: 'https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_25_Mail_Tracking_Protection/filter.txt',
    category: 'privacy',
    nameKey: 'filterAdguardMailTrackingProtectionName',
    descKey: 'filterAdguardMailTrackingProtectionDesc',
    defaultEnabled: false,
    recommended: false,
    attribution: 'AdGuard',
    manualUpdateOnly: true,
  },
  {
    id: 'url-tracking-filter',
    // The AdGuard URL Tracking filter list ships as a local file inside the
    // extension (rules/url-tracking-filter.txt) and is served from there; the
    // remote URL is only polled for upstream changes, so an up-to-date local
    // copy is never re-downloaded.
    localFile: 'rules/url-tracking-filter.txt',
    remoteUrl: 'https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_17_TrackParam/filter.txt',
    category: 'privacy',
    nameKey: 'filterUrlTrackingFilterName',
    descKey: 'filterUrlTrackingFilterDesc',
    defaultEnabled: false,
    recommended: false,
    attribution: 'AdGuard',
  },
  {
    id: 'fanboy-antifacebook',
    remoteUrl: 'https://secure.fanboy.co.nz/fanboy-antifacebook.txt',
    category: 'privacy',
    nameKey: 'filterFanboyAntiFacebookName',
    descKey: 'filterFanboyAntiFacebookDesc',
    defaultEnabled: false,
    recommended: false,
    attribution: 'Fanboy',
  },
  {
    id: 'fanboy-social',
    remoteUrl: 'https://easylist.to/easylist/fanboy-social.txt',
    category: 'social',
    nameKey: 'filterFanboySocialName',
    descKey: 'filterFanboySocialDesc',
    defaultEnabled: false,
    recommended: false,
    attribution: 'Fanboy',
  },
  {
    id: 'adguard-social-media',
    // The AdGuard Social Media filter ships as a local file inside the
    // extension (rules/adguard-social-media.txt) and is served from there. It is
    // manual-update-only: the remote source is contacted only when the user
    // presses Refresh, and a conditional request (If-None-Match) avoids
    // re-downloading an unchanged list.
    localFile: 'rules/adguard-social-media.txt',
    remoteUrl: 'https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_4_Social/filter.txt',
    category: 'social',
    nameKey: 'filterAdguardSocialName',
    descKey: 'filterAdguardSocialDesc',
    defaultEnabled: false,
    recommended: false,
    attribution: 'AdGuard',
    manualUpdateOnly: true,
  },
  {
    id: 'fanboy-antifonts',
    remoteUrl: 'https://secure.fanboy.co.nz/fanboy-antifonts.txt',
    category: 'other',
    nameKey: 'filterFanboyAntiFontsName',
    descKey: 'filterFanboyAntiFontsDesc',
    defaultEnabled: false,
    recommended: false,
    attribution: 'Fanboy',
  },
  {
    id: 'fanboy-annoyance',
    remoteUrl: 'https://secure.fanboy.co.nz/fanboy-annoyance.txt',
    category: 'visual',
    nameKey: 'filterFanboyAnnoyanceName',
    descKey: 'filterFanboyAnnoyanceDesc',
    defaultEnabled: false,
    recommended: false,
    attribution: 'Fanboy',
  },
  {
    id: 'fanboy-cookiemonster',
    remoteUrl: 'https://secure.fanboy.co.nz/fanboy-cookiemonster.txt',
    category: 'visual',
    nameKey: 'filterFanboyCookieMonsterName',
    descKey: 'filterFanboyCookieMonsterDesc',
    defaultEnabled: false,
    recommended: false,
    attribution: 'Fanboy',
  },
  {
    id: 'mobile',
    file: 'mobile.json',
    category: 'ads',
    nameKey: 'filterMobileName',
    descKey: 'filterMobileDesc',
    hosts: MOBILE_AD_HOSTS,
    defaultEnabled: false,
    recommended: true,
  },
  {
    id: 'risky',
    // The AdGuard Popups filter ships as a local file
    // (rules/risky-popups.txt) and is served from there, merged with the
    // curated risky ad hosts below. It is manual-update-only: the remote source
    // is contacted only when the user presses Refresh.
    localFile: 'rules/risky-popups.txt',
    remoteUrl: 'https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_19_Annoyances_Popups/filter.txt',
    category: 'visual',
    nameKey: 'filterRiskyName',
    descKey: 'filterRiskyDesc',
    extraHosts: RISKY_AD_HOSTS,
    defaultEnabled: false,
    recommended: false,
    attribution: 'AdGuard',
    manualUpdateOnly: true,
  },
  {
    id: 'urlhaus',
    remoteUrl: 'https://malware-filter.gitlab.io/malware-filter/urlhaus-filter-ag-online.txt',
    category: 'security',
    nameKey: 'filterUrlhausName',
    descKey: 'filterUrlhausDesc',
    defaultEnabled: false,
    recommended: false,
    attribution: 'URLhaus',
  },
  {
    id: 'phishing',
    // The Phishing URL Blocklist ships as a local file inside the extension
    // (rules/phishing.txt) and is served from there. It is manual-update-only:
    // the remote source is contacted only when the user presses Refresh, and a
    // conditional request (If-None-Match) avoids re-downloading an unchanged
    // list.
    localFile: 'rules/phishing.txt',
    remoteUrl: 'https://malware-filter.gitlab.io/malware-filter/phishing-filter.txt',
    category: 'security',
    nameKey: 'filterPhishingName',
    descKey: 'filterPhishingDesc',
    defaultEnabled: false,
    recommended: false,
    attribution: 'malware-filter',
    manualUpdateOnly: true,
  },
  {
    id: 'scam-blocklist',
    // The Scam Blocklist by DurableNapkin ships as a local file inside the
    // extension (rules/scam-blocklist.txt) and is served from there. It is
    // manual-update-only: the remote source is contacted only when the user
    // presses Refresh, and a conditional request (If-None-Match) avoids
    // re-downloading an unchanged list.
    localFile: 'rules/scam-blocklist.txt',
    remoteUrl: 'https://raw.githubusercontent.com/durablenapkin/scamblocklist/master/adguard.txt',
    category: 'security',
    nameKey: 'filterScamBlocklistName',
    descKey: 'filterScamBlocklistDesc',
    defaultEnabled: false,
    recommended: false,
    attribution: 'DurableNapkin',
    manualUpdateOnly: true,
  },
  {
    id: 'dandelion-anti-malware',
    // Dandelion Sprout's Anti-Malware List ships as a local file inside the
    // extension (rules/dandelion-anti-malware.txt) and is served from there. It
    // is manual-update-only: the remote source is contacted only when the user
    // presses Refresh, and a conditional request (If-None-Match) avoids
    // re-downloading an unchanged list.
    localFile: 'rules/dandelion-anti-malware.txt',
    remoteUrl: 'https://raw.githubusercontent.com/DandelionSprout/adfilt/master/Dandelion%20Sprout\'s%20Anti-Malware%20List.txt',
    category: 'security',
    nameKey: 'filterDandelionAntiMalwareName',
    descKey: 'filterDandelionAntiMalwareDesc',
    defaultEnabled: false,
    recommended: false,
    attribution: 'Dandelion Sprout',
    manualUpdateOnly: true,
  },
  {
    id: 'badware',
    // The uBlock Origin – Badware risks list ships as a local file inside the
    // extension (rules/badware.txt) and is served from there; the remote URL is
    // only polled (If-None-Match + content hash) to notice upstream changes.
    localFile: 'rules/badware.txt',
    remoteUrl: 'https://raw.githubusercontent.com/uBlockOrigin/uAssetsCDN/master/filters/badware.txt',
    category: 'security',
    nameKey: 'filterBadwareName',
    descKey: 'filterBadwareDesc',
    defaultEnabled: false,
    recommended: false,
    attribution: 'uBlock Origin',
  },
];

const CATEGORIES = [
  { id: 'ads', nameKey: 'categoryAds' },
  { id: 'privacy', nameKey: 'categoryPrivacy' },
  { id: 'social', nameKey: 'categorySocial' },
  { id: 'visual', nameKey: 'categoryVisual' },
  { id: 'security', nameKey: 'categorySecurity' },
  { id: 'other', nameKey: 'categoryOther' },
  { id: 'regional', nameKey: 'categoryRegional' },
];

const DOMAINS_PER_RULE = 200;

function chunk(list, size) {
  const chunks = [];
  for (let i = 0; i < list.length; i += size) chunks.push(list.slice(i, i + size));
  return chunks;
}

const DOMAIN_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

function normalizeHosts(hosts) {
  const seen = new Set();
  const result = [];
  for (const raw of hosts) {
    const host = String(raw).trim().toLowerCase();
    if (!DOMAIN_RE.test(host)) {
      throw new Error(`Invalid domain: ${raw}`);
    }
    if (seen.has(host)) continue;
    seen.add(host);
    result.push(host);
  }
  return result;
}

const outDir = path.join(__dirname, 'rules');
if (!fs.existsSync(outDir)) fs.mkdirSync(outDir);

const metadata = [];
const allHosts = new Set();

// The downloader stores the HTTP validator next to a bundled list. Seeding it
// means the first manual refresh can be conditional too: an unchanged list
// answers 304 and no body is transferred.
function readLocalSeedEtag(localFile) {
  if (!localFile) return null;
  const metaPath = path.join(__dirname, `${localFile.replace(/\.[^./]+$/, '')}.meta.json`);
  if (!fs.existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    return typeof meta.etag === 'string' && meta.etag ? meta.etag : null;
  } catch (e) {
    return null;
  }
}

function readRegionalMetadata() {
  const result = [];
  const missing = [];

  for (const source of REGIONAL_SOURCES) {
    const filePath = path.join(outDir, `${source.id}.json`);
    if (!fs.existsSync(filePath)) {
      missing.push(source.id);
      continue;
    }

    const rules = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(rules)) {
      throw new Error(`Regional ruleset is not an array: ${source.id}.json`);
    }

    const domains = new Set();
    for (const rule of rules) {
      for (const domain of rule.condition?.requestDomains || []) {
        const value = String(domain).toLowerCase();
        domains.add(value);
        allHosts.add(value);
      }
    }

    result.push({
      id: source.id,
      file: `rules/${source.id}.json`,
      category: 'regional',
      name: source.name,
      descKey: 'filterRegionalDesc',
      defaultEnabled: false,
      recommended: false,
      ruleCount: rules.length,
      domainCount: domains.size,
      langs: source.langs,
      autoLangs: source.autoLangs || [],
      homepage: source.homepage,
    });

    console.log(
      `${source.id.padEnd(16)} → rules/${source.id}.json (${rules.length} rules, ${domains.size} domains)`
    );
  }

  if (missing.length > 0) {
    throw new Error(
      `Missing regional rulesets: ${missing.join(', ')}. Run "node generate_regional.js --refresh" first.`
    );
  }

  return result;
}

for (const list of LISTS) {
  if (list.remoteUrl) {
    const seedEtag = readLocalSeedEtag(list.localFile);
    metadata.push({
      id: list.id,
      remoteUrl: list.remoteUrl,
      localFile: list.localFile || null,
      category: list.category,
      nameKey: list.nameKey,
      descKey: list.descKey,
      defaultEnabled: list.defaultEnabled,
      recommended: list.recommended,
      attribution: list.attribution,
      ...(list.manualUpdateOnly === true ? { manualUpdateOnly: true } : {}),
      ...(Array.isArray(list.extraHosts) && list.extraHosts.length > 0 ? { extraHosts: list.extraHosts } : {}),
      ...(seedEtag ? { seedEtag } : {}),
    });

    console.log(
      `${list.id.padEnd(8)} → ${list.remoteUrl} (remote${list.localFile ? ', local ' + list.localFile : ''})`
    );
    continue;
  }

  if (list.external) {
    const filePath = path.join(outDir, list.file);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing external ruleset: ${list.file}`);
    }
    const rules = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(rules)) {
      throw new Error(`External ruleset is not an array: ${list.file}`);
    }

    const domains = new Set();
    let allowCount = 0;
    for (const rule of rules) {
      if (rule.action?.type === 'allow') allowCount++;
      for (const domain of rule.condition?.requestDomains || []) {
        domains.add(String(domain).toLowerCase());
      }
    }

    metadata.push({
      id: list.id,
      file: `rules/${list.file}`,
      category: list.category,
      nameKey: list.nameKey,
      descKey: list.descKey,
      defaultEnabled: list.defaultEnabled,
      recommended: list.recommended,
      ruleCount: rules.length,
      domainCount: domains.size,
      allowRuleCount: allowCount,
      attribution: list.attribution,
    });

    console.log(
      `${list.id.padEnd(8)} → rules/${list.file} (external, ${rules.length} rules, ${domains.size} domains)`
    );
    continue;
  }

  const hosts = normalizeHosts(list.hosts);
  const rules = [];
  let nextId = 1;

  const blockRule = (condition) => {
    rules.push({
      id: nextId++,
      priority: 1,
      action: { type: 'block' },
      condition,
    });
  };

  for (const group of chunk(hosts, DOMAINS_PER_RULE)) {
    blockRule({ requestDomains: group, resourceTypes: RESOURCE_TYPES });
  }

  for (const rule of list.pathRules || []) {
    blockRule({ urlFilter: rule.urlFilter, resourceTypes: rule.resourceTypes });
  }

  for (const host of hosts) allHosts.add(host);

  fs.writeFileSync(path.join(outDir, list.file), JSON.stringify(rules, null, 2) + '\n');

  metadata.push({
    id: list.id,
    file: `rules/${list.file}`,
    category: list.category,
    nameKey: list.nameKey,
    descKey: list.descKey,
    defaultEnabled: list.defaultEnabled,
    recommended: list.recommended,
    ruleCount: rules.length,
    domainCount: hosts.length,
  });

  console.log(
    `${list.id.padEnd(8)} → rules/${list.file} (${rules.length} rules, ${hosts.length} domains)`
  );
}

const regional = readRegionalMetadata();
metadata.push(...regional);

const manifestOut = {
  updatedAt: new Date().toISOString(),
  categories: CATEGORIES,
  lists: metadata,
};

fs.writeFileSync(
  path.join(outDir, 'lists.json'),
  JSON.stringify(manifestOut, null, 2) + '\n'
);

// Keep manifest rule_resources in lockstep with the catalogue. The browser
// needs every static ruleset declared up front; enablement is then toggled at
// runtime through declarativeNetRequest.updateEnabledRulesets().
const manifestPath = path.join(__dirname, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
manifest.declarative_net_request = {
  rule_resources: metadata
    .filter(list => !list.remoteUrl)
    .map(list => ({
      id: list.id,
      enabled: list.defaultEnabled === true,
      path: list.file,
    })),
};
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

const totalRules = metadata.reduce((sum, list) => sum + (list.ruleCount || 0), 0);
console.log(
  `\nGenerated ${metadata.length} rulesets ` +
  `(${LISTS.length} core + ${regional.length} regional) — ` +
  `${totalRules} rules, ${allHosts.size} unique domains.`
);
console.log(`Updated manifest.json with ${metadata.length} rule_resources.`);
