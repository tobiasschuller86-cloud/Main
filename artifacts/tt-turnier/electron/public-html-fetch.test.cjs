const assert = require('node:assert/strict');
const test = require('node:test');
const { fetchPublicHtml, isPublicAddress } = require('./public-html-fetch.cjs');

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

test('public URL importer only accepts HTTPS URLs without credentials', async () => {
  for (const url of [
    'http://example.com/table',
    'https://localhost/table',
    'https://printer.local/table',
    'https://user:pass@example.com/table',
  ]) {
    await assert.rejects(fetchPublicHtml(url), /HTTPS|Zugangsdaten/);
  }
});

test('public address validation blocks local, private, and reserved targets', () => {
  for (const address of [
    '0.0.0.0', '10.0.0.4', '100.64.0.1', '127.0.0.1', '169.254.1.2',
    '172.20.1.2', '192.168.1.1', '198.18.0.1', '203.0.113.4', '224.0.0.1',
    '::', '::1', 'fc00::1', 'fe80::1', 'ff02::1', '2001:db8::5',
  ]) assert.equal(isPublicAddress(address), false, `${address} should not be public`);
  for (const address of ['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111']) {
    assert.equal(isPublicAddress(address), true, `${address} should be public`);
  }
});

test('website redirects are revalidated before any redirected request', async () => {
  const requested = [];
  await assert.rejects(fetchPublicHtml('https://example.com/table', {
    lookup: publicLookup,
    request: async (url) => {
      requested.push(url.href);
      return { statusCode: 302, headers: { location: 'https://127.0.0.1/private' }, body: Buffer.alloc(0) };
    },
  }), /lokalen oder privaten/);
  assert.deepEqual(requested, ['https://example.com/table']);
});

test('website redirects cannot downgrade to HTTP and redirect loops are bounded', async () => {
  await assert.rejects(fetchPublicHtml('https://example.com/table', {
    lookup: publicLookup,
    request: async () => ({ statusCode: 301, headers: { location: 'http://example.com/insecure' }, body: Buffer.alloc(0) }),
  }), /HTTPS/);

  let requestCount = 0;
  await assert.rejects(fetchPublicHtml('https://example.com/table', {
    lookup: publicLookup,
    request: async () => {
      requestCount += 1;
      return { statusCode: 302, headers: { location: `/next-${requestCount}` }, body: Buffer.alloc(0) };
    },
  }), /zu viele/);
  assert.equal(requestCount, 4);
});

test('only successful bounded responses are returned to the renderer', async () => {
  const html = '<table><tr><td>Max<br>Mia</td></tr></table>';
  const result = await fetchPublicHtml('https://example.com/table', {
    lookup: publicLookup,
    request: async () => ({ statusCode: 200, headers: {}, body: Buffer.from(html) }),
  });
  assert.equal(result, html);

  await assert.rejects(fetchPublicHtml('https://example.com/table', {
    lookup: publicLookup,
    request: async () => ({ statusCode: 404, headers: {}, body: Buffer.alloc(0) }),
  }), /HTTP 404/);
  await assert.rejects(fetchPublicHtml('https://example.com/table', {
    lookup: publicLookup,
    request: async () => ({ statusCode: 200, headers: {}, body: Buffer.alloc(1_000_001) }),
  }), /überschreitet 1 MB/);
});

test('DNS results must all be public before the pinned request is made', async () => {
  let requested = false;
  await assert.rejects(fetchPublicHtml('https://mixed.example/table', {
    lookup: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '192.168.1.20', family: 4 },
    ],
    request: async () => {
      requested = true;
      return { statusCode: 200, headers: {}, body: Buffer.from('') };
    },
  }), /lokalen oder privaten/);
  assert.equal(requested, false);
});
