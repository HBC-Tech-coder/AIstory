'use strict';

const fs = require('node:fs');
const path = require('node:path');
const OPERATIONS = ['understand-text', 'understand-image', 'understand-video', 'understand-audio'];
const HASH = /^[a-f0-9]{64}$/;

// Only an independently reviewed comparison may populate this local profile.
// Candidate order and successful transport are not quality-ranking evidence.
function readUnderstandingDefaults(root, selections) {
  try {
    const file = path.join(root, 'understanding-defaults.json');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384) return {};
    const profile = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (profile?.schemaVersion !== 1 || profile.basis !== 'reference_answers'
      || !HASH.test(profile.caseSetSha256 ?? '') || !HASH.test(profile.referenceAnswersSha256 ?? '')
      || !profile.selections || typeof profile.selections !== 'object') return {};
    const defaults = {};
    for (const operation of OPERATIONS) {
      const id = profile.selections[operation];
      if (typeof id === 'string' && selections.some(item => item.id === id && item.operations.includes(operation))) defaults[operation] = id;
    }
    return defaults;
  } catch { return {}; }
}

module.exports = { readUnderstandingDefaults };
