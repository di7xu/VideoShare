'use strict';

const os = require('node:os');

const VIRTUAL_KEYWORDS = [
  'vethernet',
  'vmware',
  'virtualbox',
  'wsl',
  'hyper-v',
  'docker',
  'loopback',
  'tailscale',
  'zerotier',
  'hamachi',
  'nordlynx',
  'tun',
  'tap',
];

function isPrivateIpv4(ip) {
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(ip)) return 3;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) return 2;
  const m = ip.match(/^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return 2;
  return 0;
}

/**
 * Returns sorted LAN IPv4 interfaces with Wi-Fi / primary private LAN prioritized first.
 */
function getLanAddresses() {
  const nets = os.networkInterfaces();
  const candidates = [];

  for (const [ifaceName, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    const lowerName = ifaceName.toLowerCase();
    const isVirtual = VIRTUAL_KEYWORDS.some((kw) => lowerName.includes(kw));
    const isWifi = lowerName.includes('wi-fi') || lowerName.includes('wifi') || lowerName.includes('wlan');
    const isEthernet = lowerName.includes('ethernet') || lowerName.includes('eth');

    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue;

      let priority = isPrivateIpv4(addr.address) * 10;
      if (isWifi) priority += 25;
      else if (isEthernet) priority += 15;
      if (isVirtual) priority -= 50;

      candidates.push({
        name: ifaceName,
        address: addr.address,
        isVirtual,
        isWifi,
        priority,
      });
    }
  }

  candidates.sort((a, b) => b.priority - a.priority);
  return candidates;
}

function isLocalhostAddress(remoteAddress) {
  if (!remoteAddress) return false;
  return (
    remoteAddress === '127.0.0.1' ||
    remoteAddress === '::1' ||
    remoteAddress === '::ffff:127.0.0.1'
  );
}

module.exports = { getLanAddresses, isLocalhostAddress };
