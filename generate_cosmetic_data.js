/**
 * generate_cosmetic_data.js — extracts the element-hiding half of the bundled
 * filter lists into rules/cosmetic-data.json.
 *
 * The browser's declarativeNetRequest ruleset only stores network rules. The
 * background script reads this compact file to apply the cosmetic rules of the
 * enabled lists (`##`, `#@#`, `#?#`) as a per-site stylesheet.
 *
 * Run after refreshing or editing the bundled rules/*.txt lists:
 *   node generate_cosmetic_data.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseCosmeticFilterText, getBuiltinCosmeticRules } = require('./cosmetic_parser.js');

const rulesDir = path.join(__dirname, 'rules');
const listsPath = path.join(rulesDir, 'lists.json');
const outputPath = path.join(rulesDir, 'cosmetic-data.json');

const lists = {};
let totalRules = 0;

if (fs.existsSync(listsPath)) {
  const catalogue = JSON.parse(fs.readFileSync(listsPath, 'utf8'));
  for (const meta of catalogue.lists || []) {
    if (!meta || !meta.id || !meta.localFile) continue;
    const filePath = path.join(__dirname, meta.localFile);
    if (!fs.existsSync(filePath)) continue;

    const text = fs.readFileSync(filePath, 'utf8');
    const rules = parseCosmeticFilterText(text);
    const seen = new Set(rules.map(rule => `${rule[0]}\u0001${rule[1]}\u0001${rule[2]}`));
    for (const rule of getBuiltinCosmeticRules(meta.id)) {
      const key = `${rule[0]}\u0001${rule[1]}\u0001${rule[2]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rules.push(rule);
    }
    if (rules.length === 0) continue;

    const sha256 = crypto.createHash('sha256').update(text).digest('hex');
    lists[meta.id] = { sha256, rules };
    totalRules += rules.length;
    console.log(
      `${String(meta.id).padEnd(32)} ${String(rules.length).padStart(6)} cosmetic rules`
    );
  }
}

const output = { version: 1, lists };
fs.writeFileSync(outputPath, JSON.stringify(output) + '\n');
console.log(
  `\nrules/cosmetic-data.json written: ${Object.keys(lists).length} lists, ${totalRules} cosmetic rules.`
);
