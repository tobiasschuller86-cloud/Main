const RELEASE_NOTES_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/releases\/latest\/?$/;
const WINDOWS_INSTALLER = /^Tischtennis-Turnier-(\d+\.\d+\.\d+)-x64-(?:signed|unsigned)\.exe$/;

function parseVersion(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
    normalized: `${Number(match[1])}.${Number(match[2])}.${Number(match[3])}`,
  };
}

function isNewerVersion(latest, current) {
  const latestVersion = parseVersion(latest);
  const currentVersion = parseVersion(current);
  if (!latestVersion || !currentVersion) return false;

  for (const field of ['major', 'minor', 'patch']) {
    if (latestVersion[field] !== currentVersion[field]) {
      return latestVersion[field] > currentVersion[field];
    }
  }

  return currentVersion.prerelease !== null && latestVersion.prerelease === null;
}

function isRateLimitResponse(response) {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  const headers = response.headers;
  return headers?.get?.('x-ratelimit-remaining') === '0'
    || headers?.get?.('retry-after') != null;
}

function parseRateLimitRetryAfter(response, now = Date.now()) {
  const headers = response.headers;
  const retryAfter = headers?.get?.('retry-after');
  if (typeof retryAfter === 'string' && retryAfter.trim()) {
    const value = retryAfter.trim();
    if (/^\d+$/.test(value)) {
      const seconds = Number(value);
      const delayMs = seconds * 1000;
      if (Number.isSafeInteger(seconds) && seconds > 0 && Number.isSafeInteger(delayMs)) return delayMs;
    } else {
      const retryAt = Date.parse(value);
      if (Number.isFinite(retryAt) && retryAt > now) return retryAt - now;
    }
  }

  const reset = headers?.get?.('x-ratelimit-reset');
  if (typeof reset === 'string' && /^\d+$/.test(reset)) {
    const resetAt = Number(reset) * 1000;
    if (Number.isSafeInteger(resetAt) && resetAt > now) return resetAt - now;
  }
  return undefined;
}

async function checkForNewerWindowsRelease({
  releaseNotesUrl,
  currentVersion,
  fetchImpl = globalThis.fetch,
}) {
  const urlMatch = typeof releaseNotesUrl === 'string' ? releaseNotesUrl.match(RELEASE_NOTES_URL) : null;
  if (!urlMatch || !parseVersion(currentVersion) || typeof fetchImpl !== 'function') {
    return { status: 'unavailable' };
  }

  const [, owner, repository] = urlMatch;
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${owner}/${repository}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Tischtennis-Turnier',
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      if (isRateLimitResponse(response)) {
        const retryAfterMs = parseRateLimitRetryAfter(response);
        return { status: 'rate-limited', ...(retryAfterMs ? { retryAfterMs } : {}) };
      }
      return { status: 'unavailable' };
    }

    const release = await response.json();
    const latestVersion = parseVersion(release?.tag_name);
    const matchingInstallers = latestVersion && Array.isArray(release?.assets)
      ? release.assets.filter((asset) => {
        const match = typeof asset?.name === 'string' ? asset.name.match(WINDOWS_INSTALLER) : null;
        if (!match || parseVersion(match[1])?.normalized !== latestVersion.normalized) return false;
        try {
          const downloadUrl = new URL(asset.browser_download_url);
          return downloadUrl.protocol === 'https:'
            && downloadUrl.hostname === 'github.com'
            && downloadUrl.pathname === `/${owner}/${repository}/releases/download/${encodeURIComponent(release.tag_name)}/${asset.name}`;
        } catch {
          return false;
        }
      })
      : [];
    const installer = matchingInstallers.find((asset) => asset.name.endsWith('-signed.exe'))
      ?? matchingInstallers[0];
    if (!latestVersion || !installer) return { status: 'unavailable' };

    const checksumAsset = Array.isArray(release.assets)
      ? release.assets.find((asset) => asset?.name === `${installer.name}.sha256`)
      : null;
    let checksumUrl;
    let checksum;
    let checksumStatus = 'missing';
    if (checksumAsset) {
      try {
        const parsedChecksumUrl = new URL(checksumAsset.browser_download_url);
        const expectedChecksumPath = `/${owner}/${repository}/releases/download/${encodeURIComponent(release.tag_name)}/${checksumAsset.name}`;
        if (
          parsedChecksumUrl.protocol === 'https:'
          && parsedChecksumUrl.hostname === 'github.com'
          && parsedChecksumUrl.pathname === expectedChecksumPath
        ) {
          checksumUrl = checksumAsset.browser_download_url;
          checksumStatus = 'unavailable';
          const checksumResponse = await fetchImpl(checksumUrl, {
            headers: {
              Accept: 'text/plain',
              'User-Agent': 'Tischtennis-Turnier',
            },
            signal: AbortSignal.timeout(10000),
          });
          if (checksumResponse.ok) {
            const checksumText = await checksumResponse.text();
            const checksumMatch = typeof checksumText === 'string'
              ? checksumText.match(/^([0-9a-fA-F]{64})  ([^\r\n]+)(?:\r?\n)?$/)
              : null;
            if (checksumMatch && checksumMatch[2] === installer.name) {
              checksum = checksumMatch[1].toLowerCase();
              checksumStatus = 'available';
            }
          }
        }
      } catch {
        // The installer remains available even if its optional checksum cannot be read.
      }
    }

    const updateAvailable = isNewerVersion(release.tag_name, currentVersion);
    return {
      status: updateAvailable ? 'available' : 'current',
      currentVersion,
      latestVersion: latestVersion.normalized,
      installerSigned: installer.name.endsWith('-signed.exe'),
      ...(updateAvailable ? { downloadUrl: installer.browser_download_url } : {}),
      checksumStatus,
      ...(checksumUrl ? { checksumUrl } : {}),
      ...(checksum ? { checksum } : {}),
    };
  } catch {
    return { status: 'unavailable' };
  }
}

module.exports = { checkForNewerWindowsRelease, isNewerVersion, parseVersion };
