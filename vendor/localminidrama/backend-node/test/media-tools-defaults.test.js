const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readUnderstandingDefaults } = require('../src/services/mediaToolsDefaults');

test('default profile requires comparison evidence and a currently valid operation', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'media-defaults-'));
  const file = path.join(root, 'understanding-defaults.json');
  const selections = [{id:'c1:text',operations:['understand-text']},{id:'c2:vision',operations:['understand-image']}];
  try {
    assert.deepEqual(readUnderstandingDefaults(root,selections),{});
    const profile = {schemaVersion:1,basis:'reference_answers',caseSetSha256:'a'.repeat(64),referenceAnswersSha256:'b'.repeat(64),selections:{'understand-text':'c1:text','understand-image':'c1:text','understand-video':'c9:missing','generate-text':'c1:text'}};
    fs.writeFileSync(file,JSON.stringify(profile));
    assert.deepEqual(readUnderstandingDefaults(root,selections),{'understand-text':'c1:text'});
    assert.deepEqual(readUnderstandingDefaults(root,[]),{});
    fs.writeFileSync(file,JSON.stringify({...profile,basis:'connectivity_only'}));
    assert.deepEqual(readUnderstandingDefaults(root,selections),{});
    fs.writeFileSync(file,'broken');assert.deepEqual(readUnderstandingDefaults(root,selections),{});
    fs.writeFileSync(file,' '.repeat(17000));assert.deepEqual(readUnderstandingDefaults(root,selections),{});
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});
