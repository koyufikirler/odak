# Third-party notices

## EasyPrivacy

`rules/easyprivacy.json` is a declarativeNetRequest conversion of the
[EasyPrivacy](https://easylist.to/) filter list, maintained by the EasyList
authors.

EasyPrivacy is dual-licensed under:

- GNU General Public License v3.0 — <https://www.gnu.org/licenses/gpl-3.0.html>
- Creative Commons Attribution-ShareAlike 3.0 Unported — <https://creativecommons.org/licenses/by-sa/3.0/>

The list is bundled as data; it is not downloaded at runtime.

## Legitimate URL Shortener

`rules/legitimate-url-shortener.txt` is the bundled local copy of the
[Legitimate URL Shortener](https://github.com/DandelionSprout/adfilt) filter
list, maintained by Dandelion Sprout.

The list is served from its bundled local copy; the remote URL is only polled to
detect upstream changes, and the local copy is replaced only when a newer
version is reported.

## Block Outsider Intrusion into LAN

`rules/lan-block.txt` is the bundled local copy of the
[Block Outsider Intrusion into LAN](https://github.com/uBlockOrigin/uAssets/blob/master/filters/lan-block.txt)
filter list, maintained in the
[uBlock Origin uAssets repository](https://github.com/uBlockOrigin/uAssets) and
licensed under GPLv3.

The list is served from its bundled local copy; the remote URL is only polled to
detect upstream changes, and the local copy is replaced only when a newer
version is reported.

## AdGuard Tracking Protection

`rules/adguard-tracking-protection.txt` is the bundled local copy of the
[AdGuard Tracking Protection](https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_3_Spyware/filter.txt)
filter list, maintained in the
[AdGuard Filters Registry](https://github.com/AdguardTeam/AdguardFilters) and
licensed under GPLv3.

The list is served from its bundled local copy; the remote URL is only polled to
detect upstream changes, and the local copy is replaced only when a newer
version is reported.

## AdGuard Email Tracking Protection

`rules/adguard-mail-tracking-protection.txt` is the bundled local copy of the
[AdGuard Email Tracking Protection](https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_25_Mail_Tracking_Protection/filter.txt)
filter list, maintained in the
[AdGuard Filters Registry](https://github.com/AdguardTeam/AdguardFilters) and
licensed under GPLv3.

The list is always served from its bundled local copy. The remote source is not
contacted in the background; it is checked only when the user presses Refresh,
and the local copy is replaced only when an upstream change is reported.

## URL Tracking Filter

`rules/url-tracking-filter.txt` is the bundled local copy of the
[URL Tracking Filter](https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_17_TrackParam/filter.txt)
filter list, maintained in the
[AdGuard Filters Registry](https://github.com/AdguardTeam/AdguardFilters) and
licensed under GPLv3.

The list is served from its bundled local copy; the remote URL is only polled to
detect upstream changes, and the local copy is replaced only when a newer
version is reported.

## Phishing URL Blocklist

`rules/phishing.txt` is the bundled local copy of the
[Phishing URL Blocklist](https://gitlab.com/malware-filter/phishing-filter)
maintained by the malware-filter project. The filter data is licensed under
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/); it aggregates
data from OpenPhish, IPThreat and PhishTank, each under its own terms.

The list is always served from its bundled local copy. The remote source is not
contacted in the background; it is checked only when the user presses Refresh,
and the local copy is replaced only when an upstream change is reported.

## Scam Blocklist by DurableNapkin

`rules/scam-blocklist.txt` is the bundled local copy of the
[Scam Blocklist by DurableNapkin](https://github.com/durablenapkin/scamblocklist),
maintained by DurableNapkin and licensed under the
[MIT License](https://mit-license.org/).

The list is always served from its bundled local copy. The remote source is not
contacted in the background; it is checked only when the user presses Refresh,
and the local copy is replaced only when an upstream change is reported.

## Dandelion Sprout's Anti-Malware List

`rules/dandelion-anti-malware.txt` is the bundled local copy of
[Dandelion Sprout's Anti-Malware List](https://github.com/DandelionSprout/adfilt),
maintained by Dandelion Sprout and licensed under the
[Dandelicence](https://github.com/DandelionSprout/adfilt/blob/master/LICENSE.md).

The list is always served from its bundled local copy. The remote source is not
contacted in the background; it is checked only when the user presses Refresh,
and the local copy is replaced only when an upstream change is reported.

## AdGuard Social Media

`rules/adguard-social-media.txt` is the bundled local copy of the
[AdGuard Social Media](https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_4_Social/filter.txt)
filter list, maintained in the
[AdGuard Filters Registry](https://github.com/AdguardTeam/AdguardFilters) and
licensed under GPLv3.

The list is always served from its bundled local copy. The remote source is not
contacted in the background; it is checked only when the user presses Refresh,
and the local copy is replaced only when an upstream change is reported.

## AdGuard Popups

`rules/risky-popups.txt` is the bundled local copy of the
[AdGuard Popups](https://raw.githubusercontent.com/AdguardTeam/FiltersRegistry/master/filters/filter_19_Annoyances_Popups/filter.txt)
filter list, maintained in the
[AdGuard Filters Registry](https://github.com/AdguardTeam/AdguardFilters) and
licensed under GPLv3. At runtime it is merged with a curated set of risky ad
hosts.

The list is always served from its bundled local copy. The remote source is not
contacted in the background; it is checked only when the user presses Refresh,
and the local copy is replaced only when an upstream change is reported.

## Regional filter lists

The regional rulesets in `rules/reg_*.json` are declarativeNetRequest conversions
of the lists in [uBlock Origin's regions collection](https://github.com/gorhill/uBlock).
Each list remains the work of its upstream maintainers and keeps its original
license. Only rules that the browser's declarativeNetRequest engine can express
are converted; cosmetic and unsupported rule types are omitted.

| Ruleset | List | Upstream |
| --- | --- | --- |
| `reg_alb_0` | Adblock List for Albania | https://github.com/AnXh3L0/blocklist |
| `reg_ara_0` | Liste AR | https://forums.lanik.us/viewforum.php?f=98 |
| `reg_bgr_0` | Bulgarian Adblock list | https://stanev.org/abp/ |
| `reg_chn_0` | AdGuard Chinese (中文) | https://github.com/AdguardTeam/AdguardFilters#adguard-filters |
| `reg_cze_0` | EasyList Czech and Slovak | https://github.com/tomasko126/easylistczechandslovak |
| `reg_deu_0` | EasyList Germany | https://forums.lanik.us/viewforum.php?f=90 |
| `reg_est_0` | Eesti saitidele kohandatud filter | https://github.com/sander85/uBO-et |
| `reg_fin_0` | Adblock List for Finland | https://github.com/finnish-easylist-addition/finnish-easylist-addition |
| `reg_fra_0` | AdGuard Français | https://github.com/AdguardTeam/AdguardFilters#adguard-filters |
| `reg_grc_0` | Greek AdBlock Filter | https://github.com/kargig/greek-adblockplus-filter |
| `reg_hrv_0` | Dandelion Sprout's Serbo-Croatian filters | https://github.com/DandelionSprout/adfilt#readme |
| `reg_hun_0` | hufilter | https://github.com/hufilter/hufilter |
| `reg_idn_0` | ABPindo | https://github.com/ABPindo/indonesianadblockrules |
| `reg_ind_0` | IndianList | https://github.com/mediumkreation/IndianList |
| `reg_irn_0` | فارسی (Persian) | https://github.com/PersianBlocker/PersianBlocker |
| `reg_isl_0` | Icelandic ABP List | https://github.com/brave/adblock-lists/issues |
| `reg_isr_0` | EasyList Hebrew | https://github.com/easylist/EasyListHebrew |
| `reg_ita_0` | EasyList Italy | https://forums.lanik.us/viewforum.php?f=96 |
| `reg_jpn_1` | AdGuard Japanese | https://github.com/AdguardTeam/AdguardFilters#adguard-filters |
| `reg_kor_1` | 한국어 (Korean) | https://github.com/FilteringDev/filterslists-KO#filteringdevfilterslists-ko |
| `reg_ltu_0` | EasyList Lithuania | https://github.com/EasyList-Lithuania/easylist_lithuania |
| `reg_lva_0` | Latvian List | https://github.com/Latvian-List/adblock-latvian |
| `reg_mkd_0` | Macedonian adBlock Filters | https://github.com/DeepSpaceHarbor/Macedonian-adBlock-Filters |
| `reg_nld_0` | AdGuard Dutch | https://github.com/AdguardTeam/AdguardFilters#adguard-filters |
| `reg_nor_0` | Dandelion Sprouts nordiske filtre | https://github.com/DandelionSprout/adfilt |
| `reg_pol_0` | Oficjalne Polskie Filtry do uBlocka Origin | https://github.com/MajkiIT/polish-ads-filter |
| `reg_pol_3` | CERT.PL's Warning List | https://cert.pl/lista-ostrzezen/ |
| `reg_rou_1` | Romanian Ad (ROad) Block List Light | https://github.com/tcptomato/ROad-Block |
| `reg_rus_0` | RU AdList | https://forums.lanik.us/viewforum.php?f=102 |
| `reg_rus_1` | RU AdList: Counters | https://forums.lanik.us/viewforum.php?f=102 |
| `reg_spa_0` | EasyList Spanish | https://forums.lanik.us/viewforum.php?f=103 |
| `reg_spa_1` | AdGuard Spanish/Portuguese | https://github.com/AdguardTeam/AdguardFilters#adguard-filters |
| `reg_svn_0` | Slovenian List | https://github.com/betterwebleon/slovenian-list |
| `reg_swe_1` | Frellwit's Swedish Filter | https://github.com/lassekongo83/Frellwits-filter-lists |
| `reg_tha_0` | EasyList Thailand | https://github.com/easylist-thailand/easylist-thailand |
| `reg_tur_0` | AdGuard Turkish | https://github.com/AdguardTeam/AdguardFilters#adguard-filters |
| `reg_ukr_0` | AdGuard Ukrainian | https://github.com/AdguardTeam/AdguardFilters#adguard-filters |
| `reg_vie_1` | ABPVN List | https://abpvn.com/ |
