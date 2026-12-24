const assert = require('node:assert/strict');
const test = require('node:test');
const { checkForNewerWindowsRelease, isNewerVersion, parseVersion } = require('./update-check.cjs');

const releaseNotesUrl = 'https://github.com/example/tt-turnier/releases/latest';

function mockFetch(release, status = 200, headers = {}, checksumOptions = {}) {
  return async (url, options) => {
    if (url !== 'https://api.github.com/repos/example/tt-turnier/releases/latest') {
      const checksumAsset = release.assets?.find((asset) => asset.browser_download_url === url);
      assert.ok(checksumAsset, `unexpected release asset request: ${url}`);
      assert.equal(options.headers.Accept, 'text/plain');
      return {
        ok: checksumOptions.ok ?? true,
        text: async () => checksumOptions.text ?? `${'a'.repeat(64)}  ${checksumAsset.name.slice(0, -'.sha256'.length)}\n`,
      };
    }
    assert.equal(options.headers.Accept, 'application/vnd.github+json');
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(headers),
      json: async () => release,
    };
  };
}

test('parses stable and prerelease versions and compares them numerically', () => {
  assert.equal(parseVersion('v1.12.3').normalized, '1.12.3');
  assert.equal(isNewerVersion('1.10.0', '1.9.9'), true);
  assert.equal(isNewerVersion('1.2.3', '1.2.3-beta.1'), true);
  assert.equal(isNewerVersion('1.2.3-beta.2', '1.2.3-beta.1'), false);
  assert.equal(isNewerVersion('1.2.3', '1.2.3'), false);
});

test('reports a newer release only when its Windows installer is published', async () => {
  const result = await checkForNewerWindowsRelease({
    releaseNotesUrl,
    currentVersion: '1.2.3',
    fetchImpl: mockFetch({
      tag_name: 'v1.3.0',
      assets: [{
        name: 'Tischtennis-Turnier-1.3.0-x64-unsigned.exe',
        browser_download_url: 'https://github.com/example/tt-turnier/releases/download/v1.3.0/Tischtennis-Turnier-1.3.0-x64-unsigned.exe',
      }],
    }),
  });
  assert.deepEqual(result, {
    status: 'available',
    currentVersion: '1.2.3',
    latestVersion: '1.3.0',
    installerSigned: false,
    downloadUrl: 'https://github.com/example/tt-turnier/releases/download/v1.3.0/Tischtennis-Turnier-1.3.0-x64-unsigned.exe',
    checksumStatus: 'missing',
  });
});

test('prefers the signed installer when both matching builds are published', async () => {
  const signedUrl = 'https://github.com/example/tt-turnier/releases/download/v1.3.0/Tischtennis-Turnier-1.3.0-x64-signed.exe';
  const result = await checkForNewerWindowsRelease({
    releaseNotesUrl,
    currentVersion: '1.2.3',
    fetchImpl: mockFetch({
      tag_name: 'v1.3.0',
      assets: [
        {
          name: 'Tischtennis-Turnier-1.3.0-x64-unsigned.exe',
          browser_download_url: 'https://github.com/example/tt-turnier/releases/download/v1.3.0/Tischtennis-Turnier-1.3.0-x64-unsigned.exe',
        },
        {
          name: 'Tischtennis-Turnier-1.3.0-x64-signed.exe',
          browser_download_url: signedUrl,
        },
      ],
    }),
  });

  assert.equal(result.status, 'available');
  assert.equal(result.downloadUrl, signedUrl);
  assert.equal(result.installerSigned, true);
});

test('reports the installed version when there is no newer release', async () => {
  const result = await checkForNewerWindowsRelease({
    releaseNotesUrl,
    currentVersion: '1.3.0',
    fetchImpl: mockFetch({
      tag_name: 'v1.3.0',
      assets: [{
        name: 'Tischtennis-Turnier-1.3.0-x64-signed.exe',
        browser_download_url: 'https://github.com/example/tt-turnier/releases/download/v1.3.0/Tischtennis-Turnier-1.3.0-x64-signed.exe',
      }],
    }),
  });
  assert.deepEqual(result, {
    status: 'current',
    currentVersion: '1.3.0',
    latestVersion: '1.3.0',
    installerSigned: true,
    checksumStatus: 'missing',
  });
});

test('returns only the checksum sidecar matching the selected installer and published version', async () => {
  const signedInstaller = 'Tischtennis-Turnier-1.3.0-x64-signed.exe';
  const signedChecksum = `${signedInstaller}.sha256`;
  const checksumUrl = `https://github.com/example/tt-turnier/releases/download/v1.3.0/${signedChecksum}`;
  const checksum = 'a'.repeat(64);
  const result = await checkForNewerWindowsRelease({
    releaseNotesUrl,
    currentVersion: '1.2.3',
    fetchImpl: mockFetch({
      tag_name: 'v1.3.0',
      assets: [
        {
          name: 'Tischtennis-Turnier-1.2.3-x64-signed.exe.sha256',
          browser_download_url: 'https://github.com/example/tt-turnier/releases/download/v1.3.0/Tischtennis-Turnier-1.2.3-x64-signed.exe.sha256',
        },
        {
          name: 'Tischtennis-Turnier-1.3.0-x64-unsigned.exe',
          browser_download_url: 'https://github.com/example/tt-turnier/releases/download/v1.3.0/Tischtennis-Turnier-1.3.0-x64-unsigned.exe',
        },
        {
          name: `${signedInstaller}.sha256`,
          browser_download_url: checksumUrl,
        },
        {
          name: 'Tischtennis-Turnier-1.3.0-x64-unsigned.exe.sha256',
          browser_download_url: 'https://github.com/example/tt-turnier/releases/download/v1.3.0/Tischtennis-Turnier-1.3.0-x64-unsigned.exe.sha256',
        },
        {
          name: signedInstaller,
          browser_download_url: `https://github.com/example/tt-turnier/releases/download/v1.3.0/${signedInstaller}`,
        },
      ],
    }),
  });

  assert.equal(result.status, 'available');
  assert.equal(result.downloadUrl, `https://github.com/example/tt-turnier/releases/download/v1.3.0/${signedInstaller}`);
  assert.equal(result.checksumStatus, 'available');
  assert.equal(result.checksumUrl, checksumUrl);
  assert.equal(result.checksum, checksum);
});

test('keeps the installer available and links the sidecar when its contents cannot be verified', async () => {
  const installerName = 'Tischtennis-Turnier-1.3.0-x64-unsigned.exe';
  const checksumName = `${installerName}.sha256`;
  const checksumUrl = `https://github.com/example/tt-turnier/releases/download/v1.3.0/${checksumName}`;
  const result = await checkForNewerWindowsRelease({
    releaseNotesUrl,
    currentVersion: '1.2.3',
    fetchImpl: mockFetch({
      tag_name: 'v1.3.0',
      assets: [
        {
          name: installerName,
          browser_download_url: `https://github.com/example/tt-turnier/releases/download/v1.3.0/${installerName}`,
        },
        {
          name: checksumName,
          browser_download_url: checksumUrl,
        },
      ],
    }, 200, {}, { text: `not a valid checksum for ${installerName}\n` }),
  });

  assert.equal(result.status, 'available');
  assert.equal(result.downloadUrl, `https://github.com/example/tt-turnier/releases/download/v1.3.0/${installerName}`);
  assert.equal(result.checksumStatus, 'unavailable');
  assert.equal(result.checksumUrl, checksumUrl);
  assert.equal(result.checksum, undefined);
});

test('does not report a newer release until a matching Windows installer exists', async () => {
  const result = await checkForNewerWindowsRelease({
    releaseNotesUrl,
    currentVersion: '1.2.3',
    fetchImpl: mockFetch({
      tag_name: 'v1.3.0',
      assets: [{
        name: 'Tischtennis-Turnier-1.2.3-x64-unsigned.exe',
        browser_download_url: 'https://github.com/example/tt-turnier/releases/download/v1.3.0/Tischtennis-Turnier-1.2.3-x64-unsigned.exe',
      }],
    }),
  });
  assert.deepEqual(result, { status: 'unavailable' });
});

test('rejects installer assets whose direct link is outside the configured release', async () => {
  const result = await checkForNewerWindowsRelease({
    releaseNotesUrl,
    currentVersion: '1.2.3',
    fetchImpl: mockFetch({
      tag_name: 'v1.3.0',
      assets: [{
        name: 'Tischtennis-Turnier-1.3.0-x64-unsigned.exe',
        browser_download_url: 'https://example.com/download/Tischtennis-Turnier-1.3.0-x64-unsigned.exe',
      }],
    }),
  });
  assert.deepEqual(result, { status: 'unavailable' });
});

test('rejects installer links that point to a different release tag', async () => {
  const result = await checkForNewerWindowsRelease({
    releaseNotesUrl,
    currentVersion: '1.2.3',
    fetchImpl: mockFetch({
      tag_name: 'v1.3.0',
      assets: [{
        name: 'Tischtennis-Turnier-1.3.0-x64-unsigned.exe',
        browser_download_url: 'https://github.com/example/tt-turnier/releases/download/v1.2.3/Tischtennis-Turnier-1.3.0-x64-unsigned.exe',
      }],
    }),
  });
  assert.deepEqual(result, { status: 'unavailable' });
});

test('returns unavailable for invalid release links and failed requests', async () => {
  assert.deepEqual(await checkForNewerWindowsRelease({
    releaseNotesUrl: 'https://example.com/releases/latest',
    currentVersion: '1.2.3',
    fetchImpl: mockFetch({}),
  }), { status: 'unavailable' });
  assert.deepEqual(await checkForNewerWindowsRelease({
    releaseNotesUrl,
    currentVersion: '1.2.3',
    fetchImpl: mockFetch({}, 503),
  }), { status: 'unavailable' });
});

test('returns generic unavailable for invalid JSON without exposing the response body', async () => {
  const rawResponse = '{"tag_name":"v1.3.0","message":"PRIVATE_GITHUB_RESPONSE"}';
  const result = await checkForNewerWindowsRelease({
    releaseNotesUrl,
    currentVersion: '1.2.3',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => { throw new SyntaxError(`Invalid JSON: ${rawResponse}`); },
    }),
  });

  assert.deepEqual(result, { status: 'unavailable' });
  assert.equal(JSON.stringify(result).includes('PRIVATE_GITHUB_RESPONSE'), false);
});

test('returns generic unavailable for incomplete release data without exposing payload details', async () => {
  const result = await checkForNewerWindowsRelease({
    releaseNotesUrl,
    currentVersion: '1.2.3',
    fetchImpl: mockFetch({
      tag_name: 'v1.3.0',
      assets: null,
      message: 'PRIVATE_INCOMPLETE_RELEASE_DETAILS',
    }),
  });

  assert.deepEqual(result, { status: 'unavailable' });
  assert.equal(JSON.stringify(result).includes('PRIVATE_INCOMPLETE_RELEASE_DETAILS'), false);
});

test('identifies GitHub primary and secondary rate limits without exposing response details', async () => {
  for (const [status, headers, expectedRetryAfterMs] of [
    [403, { 'x-ratelimit-remaining': '0' }, undefined],
    [403, { 'retry-after': '60' }, 60_000],
    [429, {}, undefined],
  ]) {
    const result = await checkForNewerWindowsRelease({
      releaseNotesUrl,
      currentVersion: '1.2.3',
      fetchImpl: mockFetch({ message: 'API rate limit exceeded' }, status, headers),
    });
    assert.equal(result.status, 'rate-limited');
    assert.equal(result.retryAfterMs, expectedRetryAfterMs);
  }
});

test('uses valid rate-limit delay headers and omits invalid timing', async () => {
  const now = Date.now();
  const cases = [
    [{ 'retry-after': '120' }, 120_000],
    [{ 'retry-after': new Date(now + 90_000).toUTCString() }, null],
    [{ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.ceil((now + 45_000) / 1000)) }, null],
  ];

  for (const [headers, expectedDelay] of cases) {
    const result = await checkForNewerWindowsRelease({
      releaseNotesUrl,
      currentVersion: '1.2.3',
      fetchImpl: mockFetch({ message: 'API rate limit exceeded' }, 403, headers),
    });
    assert.equal(result.status, 'rate-limited');
    assert.equal(typeof result.retryAfterMs, 'number');
    if (expectedDelay !== null) assert.equal(result.retryAfterMs, expectedDelay);
    else assert.ok(result.retryAfterMs > 0 && result.retryAfterMs <= 90_000);
  }
});

test('falls back when rate-limit timing is missing, malformed, or expired', async () => {
  const now = Date.now();
  for (const headers of [
    {},
    { 'retry-after': 'not-a-delay' },
    { 'retry-after': '0' },
    { 'retry-after': new Date(now - 10_000).toUTCString() },
    { 'x-ratelimit-reset': 'not-a-timestamp' },
    { 'x-ratelimit-reset': String(Math.floor((now - 10_000) / 1000)) },
  ]) {
    const result = await checkForNewerWindowsRelease({
      releaseNotesUrl,
      currentVersion: '1.2.3',
      fetchImpl: mockFetch({ message: 'API rate limit exceeded' }, 429, headers),
    });
    assert.deepEqual(result, { status: 'rate-limited' });
  }
});

test('keeps other forbidden responses as generic unavailable results', async () => {
  const result = await checkForNewerWindowsRelease({
    releaseNotesUrl,
    currentVersion: '1.2.3',
    fetchImpl: mockFetch({ message: 'Resource not accessible' }, 403),
  });
  assert.deepEqual(result, { status: 'unavailable' });
});
