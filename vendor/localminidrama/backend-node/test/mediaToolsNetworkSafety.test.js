'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { _internals } = require('../src/services/mediaToolsGeneration');
const {
  isPublicAddress,
  parseSafeUrl,
  resolveSafeTarget,
  safeDownload,
  createPinnedLookup,
} = _internals;

test('multicast and reserved IPv4 ranges are not public', () => {
  for (const address of ['224.0.0.1', '225.0.0.1', '231.1.2.3', '239.255.255.250', '240.0.0.1', '255.255.255.255']) {
    assert.equal(isPublicAddress(address), false, address + ' must not be public');
  }
  assert.equal(isPublicAddress('223.255.255.254'), true);
  assert.equal(isPublicAddress('8.8.8.8'), true);
});

test('IPv6 accepts only public global unicast and public embedded IPv4 mappings', () => {
  assert.equal(isPublicAddress('2001:4860:4860::8888'), true);
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
  assert.equal(isPublicAddress('::ffff:8.8.8.8'), true);
  assert.equal(isPublicAddress('::ffff:808:808'), true);

  const rejected = [
    '::',
    '::1',
    '::8.8.8.8',
    '::808:808',
    '::ffff:10.0.0.1',
    '::ffff:192.168.1.1',
    '::ffff:0:8.8.8.8',
    '64:ff9b::808:808',
    '100::1',
    'fec0::1',
    'fe80::1',
    'fc00::1',
    'ff02::1',
    '2001:db8::1',
    '2001:0:4136:e378:8000:63bf:3fff:fdd2',
    '2001:2::1',
    '2002::1',
    '3ffe::1',
    '3fff::1',
    '4000::1',
  ];
  for (const address of rejected) {
    assert.equal(isPublicAddress(address), false, address + ' must not be public');
  }
});

test('pinned lookup supports both Node {all:true} and legacy callback shapes', () => {
  const lookup = createPinnedLookup('93.184.216.34', 4);

  let allReply;
  lookup('cdn.example.com', { all: true }, (err, addresses) => {
    assert.equal(err, null);
    allReply = addresses;
  });
  assert.deepEqual(allReply, [{ address: '93.184.216.34', family: 4 }]);

  let legacyAddress;
  let legacyFamily;
  lookup('cdn.example.com', { family: 4 }, (err, address, family) => {
    assert.equal(err, null);
    legacyAddress = address;
    legacyFamily = family;
  });
  assert.equal(legacyAddress, '93.184.216.34');
  assert.equal(legacyFamily, 4);

  let defaultsAddress;
  lookup('cdn.example.com', (err, address) => {
    assert.equal(err, null);
    defaultsAddress = address;
  });
  assert.equal(defaultsAddress, '93.184.216.34');

  const v6Lookup = createPinnedLookup('2001:4860:4860::8888');
  let v6Reply;
  v6Lookup('cdn.example.com', { all: true }, (err, addresses) => { v6Reply = addresses; });
  assert.deepEqual(v6Reply, [{ address: '2001:4860:4860::8888', family: 6 }]);
});

test('public CDN resolves to a pinned public address', async () => {
  const target = await resolveSafeTarget('https://cdn.example.com/media/v.mp4', {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(target.address, '93.184.216.34');
  assert.equal(target.family, 4);

  await assert.rejects(
    resolveSafeTarget('https://cdn.example.com/media/v.mp4', {
      lookup: async () => [{ address: '225.1.2.3', family: 4 }],
    }),
    (err) => err.code === 'unsafe_url',
  );
});

test('redirects are followed per hop over HTTPS public addresses without authorization', async () => {
  const seen = [];
  const result = await safeDownload({ url: 'https://cdn1.example.com/a.mp4', maxBytes: 1024, timeoutMs: 5000 }, {
    lookup: async (hostname) => (hostname === 'cdn2.example.com'
      ? [{ address: '1.1.1.1', family: 4 }]
      : [{ address: '93.184.216.34', family: 4 }]),
    lowLevelRequest: async (opts) => {
      seen.push(opts);
      if (seen.length === 1) {
        return { status: 302, headers: { location: 'https://cdn2.example.com/b.mp4' }, body: Buffer.alloc(0) };
      }
      return { status: 200, headers: {}, body: Buffer.from('redirected-bytes') };
    },
  });

  assert.equal(result.toString(), 'redirected-bytes');
  assert.equal(seen.length, 2);
  assert.equal(seen[0].address, '93.184.216.34');
  assert.equal(seen[1].address, '1.1.1.1');
  for (const request of seen) {
    assert.equal(request.method, 'GET');
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers.Authorization, undefined);
  }
});

test('a redirect to a private, local or non-HTTPS target is refused per hop', async () => {
  const makeLowLevel = (location) => {
    const seen = [];
    const fn = async (opts) => {
      seen.push(opts);
      return { status: 302, headers: { location }, body: Buffer.alloc(0) };
    };
    fn.seen = seen;
    return fn;
  };

  for (const location of [
    'https://private.example.net/secret.mp4',
    'http://cdn2.example.com/plain.mp4',
    'https://127.0.0.1/private.mp4',
    'https://[::1]/private.mp4',
    'https://localhost/private.mp4',
  ]) {
    const lowLevelRequest = makeLowLevel(location);
    await assert.rejects(
      safeDownload({ url: 'https://cdn1.example.com/a.mp4', maxBytes: 1024, timeoutMs: 5000 }, {
        lookup: async (hostname) => (hostname === 'cdn1.example.com'
          ? [{ address: '93.184.216.34', family: 4 }]
          : [{ address: '10.0.0.7', family: 4 }]),
        lowLevelRequest,
      }),
      (err) => err.code === 'unsafe_url',
      'redirect must be refused: ' + location,
    );
    assert.equal(lowLevelRequest.seen.length, 1);
    assert.equal(lowLevelRequest.seen[0].headers.authorization, undefined);
  }
});

test('unsafe direct URLs still fail closed', () => {
  for (const url of [
    'http://cdn.example.com/v.mp4',
    'https://user:pass@cdn.example.com/v.mp4',
    'https://127.0.0.1/v.mp4',
    'https://225.1.2.3/v.mp4',
    'https://[::1]/v.mp4',
    'https://localhost/v.mp4',
    'https://cdn.example.com:8443/v.mp4',
  ]) {
    assert.throws(() => parseSafeUrl(url), (err) => err.code === 'unsafe_url', url);
  }
});
