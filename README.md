# ODAK

ODAK is a browser extension that helps you focus by allowing you to easily hide distracting elements on any web page.

## Support the Project

ODAK is free and ad-free. If it helped you focus, consider supporting its development:

[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-FFDD00?style=for-the-badge&labelColor=222222)](https://www.buymeacoffee.com/medyabumedk)
[![Patreon](https://img.shields.io/badge/Patreon-F96854?style=for-the-badge&logo=patreon&labelColor=052D49)](https://patreon.com/koyufikirler)
[![Open Collective](https://img.shields.io/badge/Open%20Collective-1F87FF?style=for-the-badge&logo=opencollective&labelColor=FFFFFF)](https://opencollective.com/koyufikirler)
[![GitHub Sponsors](https://img.shields.io/badge/GitHub%20Sponsors-111?style=for-the-badge&logo=githubsponsors&labelColor=111)](https://github.com/sponsors/bgr8)
[![WhyDonate](https://img.shields.io/badge/WhyDonate-Support%20my%20education-2BAE72?style=for-the-badge&labelColor=1E8A57)](https://whydonate.com/fundraising/support-me-in-completing-my-software-engineering-education)

## Features

- **Ad & Tracker Blocking:** Blocks ad networks and tracking beacons at the browser level, on by default. No filter subscriptions, no background scanning, and almost no CPU or memory cost. Includes 38 optional regional and language lists.
- **Pick Mode:** Activate Pick Mode to visually select and hide elements by simply hovering over them and clicking.
- **Hide Distractions:** Instantly remove banners, sidebars, or any other element that takes away from your focus.
- **Undo Last:** Made a mistake? Quickly undo your last hidden element.
- **Restore All:** Bring back all hidden elements on the current page with a single click.
- **Stats Tracking:** See lifetime totals, a daily chart of what you hid and what ODAK cleaned automatically, and the sites you clean up most — all stored on your device.

## Installation

### Chrome / Edge (Chromium)

1. Clone or download this repository to your local machine.
2. Open your browser and navigate to the Extensions page:
   - Chrome: `chrome://extensions/`
   - Edge: `edge://extensions/`
3. Enable **Developer mode** in the top right corner.
4. Click on **Load unpacked** and select the `odak` directory.

### Firefox

1. Open Firefox and navigate to `about:debugging#/runtime/this-firefox`.
2. Click on **Load Temporary Add-on...**
3. Select any file inside the `odak` directory (e.g., `manifest.json`).

## How to Use

1. Click on the **ODAK** icon in your browser's toolbar to open the popup.
2. Toggle **Pick Mode** on.
3. Move your mouse over the page. Elements will be highlighted as you hover over them.
4. Click on any highlighted element to hide it.
5. You can press `Esc` to exit Pick Mode at any time.
6. Use the **Undo Last** or **Restore All** buttons in the popup to revert your changes.

### Ad Blocking

Ad blocking is on out of the box. The popup shows one switch — no lists to choose,
no levels to tune. If a site misbehaves, open the popup and use **Pause on this site**;
everything returns to normal for that domain, the toolbar icon turns gray with a
pause glyph, and one click resumes blocking. Paused domains are kept in the
**Trusted Sites** list of the control panel.

The blocklist is compiled by the browser (`declarativeNetRequest`), so blocked
requests never reach a content script and cost effectively nothing per page.

### Control Panel

Open the popup and choose **Manage filters** (or use the extension's Options page)
to open the control panel:

- **General** — the main protection switch, active list and trusted site counts,
  and the automatic update schedule.
- **Trusted Sites** — every domain where ads and trackers are allowed, with a
  master switch that temporarily disables the whole list without losing it. Add
  a single site from the text field or paste a list into the text area, and
  remove a site (or resume all) at any time. Sites paused from the toolbar
  appear here automatically.
- **Statistics** — a private, on-device record of what you have removed:
  lifetime totals, a daily chart with 7/14/30-day ranges that separates what
  you hid from what ODAK cleaned automatically, a period-over-period
  comparison, and the sites you clean up most.
- **Filters** — filter lists grouped into Ads, Privacy, Security and Regional
  categories, with a switch, a rule count and a domain count for each list. The
  Regional group contains the 38 lists from uBlock Origin's regions collection;
  the lists matching your browser language are enabled and shown first, and a
  search box makes the rest easy to find.
- **About** — how blocking works, the version, and filter data attribution.

Everything is bundled with the extension. No accounts, no subscriptions, and no
filter downloads. Lists can be enabled or disabled instantly; the browser applies
the change to its native ruleset. Enable only the regions and languages you
browse: browsers cap the total number of active static rules, and the full set of
38 regional lists is larger than that cap.

### Building the filter data

The generated files in `rules/` are committed, so building the extension does not
need a network connection. To refresh the upstream lists:

```sh
node generate_regional.js --refresh   # download + convert the 38 regional lists
node generate_rules.js                # rebuild rules/*.json, lists.json, manifest.json
node generate_cosmetic_data.js        # rebuild rules/cosmetic-data.json (element hiding)
```

### Filter data

`rules/easyprivacy.json` is a declarativeNetRequest conversion of
[EasyPrivacy](https://easylist.to/), maintained by the EasyList authors and
dual-licensed under GPLv3 / CC BY-SA 3.0. The regional rulesets are conversions of
the lists in [uBlock Origin's regions collection](https://github.com/gorhill/uBlock).
Each list keeps its upstream license; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the full source list.

## Upstream filter updates (EasyList & EasyPrivacy)

The upstream ad-blocking lists are bundled as **local files** inside the
extension and served from there — the remote URLs are only polled to detect
upstream changes:

```
rules/easylist.txt      # EasyList        (https://easylist.to/easylist/easylist.txt)
rules/easyprivacy.txt   # EasyPrivacy     (https://easylist.to/easylist/easyprivacy.txt)
rules/pgl.txt            # Peter Lowe's Blocklist (https://pgl.yoyo.org/adservers/)
rules/badware.txt        # uBlock Origin – Badware risks (https://github.com/uBlockOrigin/uAssets)
rules/phishing.txt       # Phishing URL Blocklist (https://gitlab.com/malware-filter/phishing-filter)
rules/scam-blocklist.txt # Scam Blocklist by DurableNapkin (https://github.com/durablenapkin/scamblocklist)
rules/dandelion-anti-malware.txt  # Dandelion Sprout's Anti-Malware List (https://github.com/DandelionSprout/adfilt)
rules/legitimate-url-shortener.txt  # Legitimate URL Shortener (https://github.com/DandelionSprout/adfilt)
rules/lan-block.txt      # Block Outsider Intrusion into LAN (https://github.com/uBlockOrigin/uAssets)
rules/adguard-tracking-protection.txt  # AdGuard Tracking Protection (https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_3_Spyware/filter.txt)
rules/adguard-social-media.txt  # AdGuard Social Media (https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_4_Social/filter.txt)
rules/risky-popups.txt  # AdGuard Popups + risky ad hosts (https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_19_Annoyances_Popups/filter.txt)
rules/adguard-mail-tracking-protection.txt  # AdGuard Email Tracking Protection (https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_25_Mail_Tracking_Protection/filter.txt)
rules/url-tracking-filter.txt      # URL Tracking Filter (https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_17_TrackParam/filter.txt)
```

The background service worker serves ad-blocking rules from those local copies,
so no ad-blocking decision ever depends on a remote connection for content that
has already been downloaded.

- **Refresh** (Filters tab → list row): runs a conditional check against the
  remote source. If a new version is available, the new text replaces the local
  copy and the blocking rules are rebuilt. If the source is unchanged, the local
  copy is kept and the remote file is not downloaded again. The same holds for the
  uBlock Origin – Badware risks list: it is served from its bundled local copy
  (`rules/badware.txt`) and only re-downloaded when the remote source reports a
  newer version. The same holds for the Legitimate URL Shortener list: it is served
  from its bundled local copy (`rules/legitimate-url-shortener.txt`) and only
  re-downloaded when the remote source reports a newer version. The same holds
  for Block Outsider Intrusion into LAN: it is served from its bundled local
  copy (`rules/lan-block.txt`) and only re-downloaded when the remote source
  reports a newer version. The same holds for AdGuard Tracking Protection: it is
  served from its bundled local copy (`rules/adguard-tracking-protection.txt`)
  and only re-downloaded when the remote source reports a newer version. The same
  holds for URL Tracking Filter: it is served from its bundled local copy
  (`rules/url-tracking-filter.txt`) and only re-downloaded when the remote source
  reports a newer version. The same holds for the Phishing URL Blocklist: it is
  served from its bundled local copy (`rules/phishing.txt`) and only re-downloaded
  when the remote source reports a newer version. The same holds for the Scam
  Blocklist by DurableNapkin: it is served from its bundled local copy
  (`rules/scam-blocklist.txt`) and only re-downloaded when the remote source
  reports a newer version. The same holds for AdGuard Social Media: it is served
  from its bundled local copy (`rules/adguard-social-media.txt`) and only
  re-downloaded when the remote source reports a newer version. The same holds
  for the AdGuard Popups filter, which is merged with the curated risky ad hosts:
  it is served from its bundled local copy (`rules/risky-popups.txt`) and only
  re-downloaded when the remote source reports a newer version. AdGuard Email
  Tracking Protection is stricter: it is always served from its bundled local copy
  (`rules/adguard-mail-tracking-protection.txt`) and its remote source is never
  contacted in the background. The same holds for Dandelion Sprout's Anti-Malware
  List (`rules/dandelion-anti-malware.txt`): it is never polled automatically and
  only reaches the remote source when the user presses **Refresh**, downloading
  the file only if an upstream change is reported.
- **Check for updates** (Filters tab): runs the same update check on demand and
  reports the outcome. Lists marked as manual-update-only, such as AdGuard Email
  Tracking Protection, the Phishing URL Blocklist, the Scam Blocklist by
  DurableNapkin, Dandelion Sprout's Anti-Malware List, AdGuard Social Media and
  the AdGuard Popups filter are skipped here as well.
- **Automatic check**: the service worker polls enabled local-file lists every
  24 hours (matching the remote rules cache TTL) and applies lists that changed.
  Manual-update-only lists are never polled automatically.

The check uses conditional requests (`If-None-Match`), so an unchanged upstream
list answers with `304 Not Modified` and the filter body is never transferred.

### Legitimate URL Shortener

The Legitimate URL Shortener list is maintained in the
[Dandelion Sprout's adfilt repository](https://github.com/DandelionSprout/adfilt)
and ships as a local file (`rules/legitimate-url-shortener.txt`) inside the
extension. The remote URL is only polled to detect upstream changes; the local
copy is what feeds the blocking engine, and it is replaced only when the remote
source reports a newer version (via the conditional `If-None-Match` check behind
the **Refresh** button).

### Block Outsider Intrusion into LAN

The Block Outsider Intrusion into LAN list is maintained in the
[uBlock Origin uAssets repository](https://github.com/uBlockOrigin/uAssets) and
ships as a local file (`rules/lan-block.txt`) inside the extension. The remote
URL is only polled to detect upstream changes; the local copy is what feeds the
blocking engine, and it is replaced only when the remote source reports a newer
version (via the conditional `If-None-Match` check behind the **Refresh**
button).

### AdGuard Tracking Protection

The AdGuard Tracking Protection list is maintained in the
[AdGuard Filters Registry](https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_3_Spyware/filter.txt)
and ships as a local file (`rules/adguard-tracking-protection.txt`) inside the
extension. The remote URL is only polled to detect upstream changes; the local
copy is what feeds the blocking engine, and it is replaced only when the remote
source reports a newer version (via the conditional `If-None-Match` check behind
the **Refresh** button).

### AdGuard Popups (merged with risky ad hosts)

The AdGuard Popups filter is maintained in the
[AdGuard Filters Registry](https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_19_Annoyances_Popups/filter.txt)
and ships as a local file (`rules/risky-popups.txt`) inside the extension. It is
merged with the curated risky ad hosts, so the combined list covers both
pop-under/push networks and the broader AdGuard popup rules. It is always served
from that local copy and is never polled in the background. The remote source is
contacted only when the user presses **Refresh**; a conditional `If-None-Match`
request means an unchanged list answers `304 Not Modified` and no file body is
downloaded.

### AdGuard Social Media

The AdGuard Social Media filter is maintained in the
[AdGuard Filters Registry](https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_4_Social/filter.txt)
and ships as a local file (`rules/adguard-social-media.txt`) inside the
extension. It is always served from that local copy and is never polled in the
background. The remote source is contacted only when the user presses
**Refresh**; a conditional `If-None-Match` request means an unchanged list
answers `304 Not Modified` and no file body is downloaded.

### AdGuard Email Tracking Protection

The AdGuard Email Tracking Protection list is maintained in the
[AdGuard Filters Registry](https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_25_Mail_Tracking_Protection/filter.txt)
and ships as a local file (`rules/adguard-mail-tracking-protection.txt`) inside
the extension. It is always served from that local copy and is never polled in
the background. The remote source is contacted only when the user presses
**Refresh**; a conditional `If-None-Match` request means an unchanged list
answers `304 Not Modified` and no file body is downloaded.

Webmail services proxy message images, so the tracker host never reaches the
network layer. On Gmail and Outlook the content script therefore also inspects
image URLs in the message body (including the original URL that Gmail keeps in
the fragment) and neutralizes anything the list recognizes as a tracking pixel.

### URL Tracking Filter

The URL Tracking Filter list is maintained in the
[AdGuard Filters Registry](https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_17_TrackParam/filter.txt)
and ships as a local file (`rules/url-tracking-filter.txt`) inside the
extension. The remote URL is only polled to detect upstream changes; the local
copy is what feeds the blocking engine, and it is replaced only when the remote
source reports a newer version (via the conditional `If-None-Match` check behind
the **Refresh** button).

Its `$removeparam` rules are enforced even though Chrome has no native
`removeparam` action: they are converted into `declarativeNetRequest` redirect
rules that rewrite the query string (`queryTransform.removeParams`, regex
substitutions, and full query removal). Common parameters are merged into one
rule so overlapping rules cannot cancel each other, and the converted rules run
through the same engine on Firefox MV2 via `webRequest` redirects.

### Phishing URL Blocklist

The Phishing URL Blocklist is maintained in the
[malware-filter project](https://gitlab.com/malware-filter/phishing-filter) and
ships as a local file (`rules/phishing.txt`) inside the extension. It is always
served from that local copy and is never polled in the background. The remote
source is contacted only when the user presses **Refresh**; a conditional
`If-None-Match` request means an unchanged list answers `304 Not Modified` and
no file body is downloaded.

### Scam Blocklist by DurableNapkin

The Scam Blocklist by DurableNapkin is maintained in the
[scamblocklist repository](https://github.com/durablenapkin/scamblocklist) and
ships as a local file (`rules/scam-blocklist.txt`) inside the extension. It is
always served from that local copy and is never polled in the background. The
remote source is contacted only when the user presses **Refresh**; a conditional
`If-None-Match` request means an unchanged list answers `304 Not Modified` and
no file body is downloaded.

### Dandelion Sprout's Anti-Malware List

Dandelion Sprout's Anti-Malware List is maintained in the
[Dandelion Sprout's adfilt repository](https://github.com/DandelionSprout/adfilt)
and ships as a local file (`rules/dandelion-anti-malware.txt`) inside the
extension. It is always served from that local copy and is never polled in the
background. The remote source is contacted only when the user presses
**Refresh**; a conditional `If-None-Match` request means an unchanged list
answers `304 Not Modified` and no file body is downloaded. The local copy is
replaced only when an upstream update is found.
