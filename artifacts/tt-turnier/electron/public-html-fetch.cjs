const dns = require('node:dns/promises');
const https = require('node:https');
const net = require('node:net');

const MAX_RESPONSE_BYTES = 1_000_000;
const MAX_REDIRECTS = 3;
const REQUEST_TIMEOUT_MS = 8_000;
const TOTAL_TIMEOUT_MS = 12_000;

function ipv4IsPublic(address) {
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 0 && c === 2) || (b === 88 && c === 99))) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a === 255) return false;
  return true;
}

function ipv6Bytes(address) {
  const normalized = address.toLowerCase().split('%')[0];
  if (net.isIP(normalized) !== 6) return null;
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const parseHalf = (half) => half ? half.split(':').flatMap((segment) => {
    if (!segment.includes('.')) return [Number.parseInt(segment.slice(0, 4), 16)];
    const octets = segment.split('.').map(Number);
    return [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
  }) : [];
  const left = parseHalf(halves[0]);
  const right = parseHalf(halves[1] ?? '');
  const zeroCount = 8 - left.length - right.length;
  if ((halves.length === 1 && zeroCount !== 0) || zeroCount < 0) return null;
  return [...left, ...Array(zeroCount).fill(0), ...right]
    .flatMap((word) => [(word >> 8) & 255, word & 255]);
}

function ipv6IsPublic(address) {
  const bytes = ipv6Bytes(address);
  if (!bytes || bytes.length !== 16) return false;
  const prefix = (first, second) => bytes[0] === first && bytes[1] === second;
  const isMappedV4 = bytes.slice(0, 10).every((byte) => byte === 0)
    && bytes[10] === 255 && bytes[11] === 255;
  if (isMappedV4) return ipv4IsPublic(bytes.slice(12).join('.'));
  // Accept only global-unicast space (2000::/3), then reject documentation space.
  if ((bytes[0] & 0xe0) !== 0x20) return false;
  if (prefix(0x20, 0x01) && bytes[2] === 0x0d && bytes[3] === 0xb8) return false;
  if (prefix(0x20, 0x02)) return false;
  if (prefix(0x3f, 0xff)) return false;
  return true;
}

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return ipv4IsPublic(address);
  if (family === 6) return ipv6IsPublic(address);
  return false;
}

function validateHttpsUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Bitte eine gültige öffentliche HTTPS-Adresse eingeben.');
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (
    url.protocol !== 'https:'
    || url.username
    || url.password
    || !hostname
    || hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || hostname.endsWith('.local')
  ) {
    throw new Error('Nur öffentliche HTTPS-Adressen ohne Zugangsdaten sind erlaubt.');
  }
  return url;
}

async function resolvePublicAddresses(hostname, lookup) {
  const normalizedHostname = hostname.replace(/^\[|\]$/g, '');
  const literalFamily = net.isIP(normalizedHostname);
  const addresses = literalFamily
    ? [{ address: normalizedHostname, family: literalFamily }]
    : await lookup(normalizedHostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new Error('Die Adresse führt zu einem lokalen oder privaten Netzwerkziel und wurde blockiert.');
  }
  return addresses;
}

function requestPinnedHttps(url, address, signal) {
  return new Promise((resolve, reject) => {
    const family = net.isIP(address);
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const request = https.get(url, {
      headers: { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1', 'accept-encoding': 'identity' },
      lookup: (_hostname, options, callback) => {
        if (options?.all) callback(null, [{ address, family }]);
        else callback(null, address, family);
      },
      servername: net.isIP(hostname) ? undefined : hostname,
      timeout: REQUEST_TIMEOUT_MS,
      signal,
    }, (response) => {
      const statusCode = response.statusCode ?? 0;
      const headers = response.headers;
      response.on('error', reject);
      if ([301, 302, 303, 307, 308].includes(statusCode)) {
        response.resume();
        resolve({ statusCode, headers, body: Buffer.alloc(0) });
        return;
      }
      const declaredSize = Number(headers['content-length']);
      if (Number.isFinite(declaredSize) && declaredSize > MAX_RESPONSE_BYTES) {
        response.destroy(new Error('Die Website-Antwort überschreitet 1 MB.'));
        return;
      }
      if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') {
        response.destroy(new Error('Die Website-Antwort verwendet eine nicht unterstützte Komprimierung.'));
        return;
      }
      const chunks = [];
      let totalBytes = 0;
      response.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          response.destroy(new Error('Die Website-Antwort überschreitet 1 MB.'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({ statusCode, headers, body: Buffer.concat(chunks) }));
    });
    request.on('timeout', () => request.destroy(new Error('Der Abruf der Website dauerte zu lange.')));
    request.on('error', reject);
  });
}

async function fetchPublicHtml(value, dependencies = {}) {
  const lookup = dependencies.lookup ?? dns.lookup;
  const request = dependencies.request ?? requestPinnedHttps;
  let currentUrl = validateHttpsUrl(value);
  const deadline = Date.now() + TOTAL_TIMEOUT_MS;
  const controller = new AbortController();
  const withinDeadline = async (operation) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Der gesamte Seitenabruf dauerte zu lange.');
    let timer;
    try {
      return await Promise.race([
        operation,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error('Der gesamte Seitenabruf dauerte zu lange.'));
          }, remaining);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const addresses = await withinDeadline(resolvePublicAddresses(currentUrl.hostname, lookup));
    const response = await withinDeadline(request(currentUrl, addresses[0].address, controller.signal));
    if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
      const location = response.headers.location;
      if (!location || redirects === MAX_REDIRECTS) {
        throw new Error('Die Website hat zu viele oder ungültige Weiterleitungen gesendet.');
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new Error('Die Website hat eine ungültige Weiterleitung gesendet.');
      }
      currentUrl = validateHttpsUrl(nextUrl.href);
      continue;
    }
    if (response.statusCode !== 200) {
      throw new Error(`Die Website antwortete mit HTTP ${response.statusCode || 'unbekannt'}.`);
    }
    if (response.body.length > MAX_RESPONSE_BYTES) {
      throw new Error('Die Website-Antwort überschreitet 1 MB.');
    }
    return response.body.toString('utf8');
  }
  throw new Error('Die Website konnte nicht sicher abgerufen werden.');
}

module.exports = { fetchPublicHtml, isPublicAddress, validateHttpsUrl };
