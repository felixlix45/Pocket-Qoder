import os from 'node:os';

export type NetworkInterfacesLike = Record<string, os.NetworkInterfaceInfo[] | undefined>;

export interface AdvertisedHostInfo {
  host: string;
  kind: 'override' | 'lan' | 'tailscale' | 'loopback-fallback';
  interfaceName?: string;
  warning?: string;
}

const SAFE_HOST_PATTERN = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:]+\]|[0-9A-Fa-f:]+)$/;
const VIRTUAL_NAME_PATTERN =
  /docker|vethernet|hyper-v|default switch|wsl|vmware|vmnet|virtualbox|vboxnet|virbr|veth|br-[0-9a-f]|npcap|loopback|tap[-_]|tun[-_]|zerotier|hamachi|openvpn/i;

export function validateAdvertisedHost(raw: string): string {
  const host = raw.trim();
  if (!host || host.length > 253 || !SAFE_HOST_PATTERN.test(host) || host.includes('..')) {
    throw new Error(`Invalid --host value "${raw}". Expected an IP address or hostname without URL delimiters.`);
  }
  return host;
}

function isIpv4Family(family: string | number): boolean {
  return family === 'IPv4' || family === 4;
}

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => {
    if (!/^\d{1,3}$/.test(p)) return NaN;
    return Number.parseInt(p, 10);
  });
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

export function isTailscaleIpv4(ip: string): boolean {
  const octets = parseIpv4(ip);
  return octets !== null && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

function isTailscaleName(name: string): boolean {
  return /tailscale/i.test(name);
}

function isVirtualInterface(name: string): boolean {
  if (isTailscaleName(name)) return false;
  return VIRTUAL_NAME_PATTERN.test(name);
}

function isPhysicalLanName(name: string): boolean {
  return /wi-?fi|wlan|wireless|ethernet|eth\d|en\d|以太网|局域网/i.test(name) && !isVirtualInterface(name);
}

export function resolveAdvertisedHost(
  options: { overrideHost?: string; interfaces?: NetworkInterfacesLike } = {},
): AdvertisedHostInfo {
  if (options.overrideHost !== undefined && options.overrideHost.trim() !== '') {
    return { host: validateAdvertisedHost(options.overrideHost), kind: 'override' };
  }

  const interfaces = options.interfaces ?? os.networkInterfaces();
  let best: { score: number; host: string; kind: 'lan' | 'tailscale'; interfaceName: string } | undefined;

  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    const virtual = isVirtualInterface(name);
    const tailscaleName = isTailscaleName(name);
    for (const entry of entries) {
      if (!entry || entry.internal || !isIpv4Family(entry.family)) continue;
      const octets = parseIpv4(entry.address);
      if (!octets) continue;
      if (octets[0] === 127 || octets[0] === 0 || (octets[0] === 169 && octets[1] === 254)) continue;

      const tailscaleIp = isTailscaleIpv4(entry.address);
      if (tailscaleIp || tailscaleName) {
        if (!tailscaleIp) continue;
        const score = 110;
        if (!best || score > best.score) {
          best = { score, host: entry.address, kind: 'tailscale', interfaceName: name };
        }
        continue;
      }

      if (virtual) continue;

      let score = 0;
      let kind: 'lan' = 'lan';
      if (octets[0] === 192 && octets[1] === 168) {
        score = isPhysicalLanName(name) ? 130 : 120;
      } else if (octets[0] === 10) {
        score = isPhysicalLanName(name) ? 115 : 105;
      } else if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) {
        score = 70;
      } else {
        continue;
      }

      if (!best || score > best.score) {
        best = { score, host: entry.address, kind, interfaceName: name };
      }
    }
  }

  if (best) {
    return { host: best.host, kind: best.kind, interfaceName: best.interfaceName };
  }

  return {
    host: '127.0.0.1',
    kind: 'loopback-fallback',
    warning:
      'No RFC1918 (192.168.x.x / 10.x.x.x) or Tailscale (100.64.x.x) LAN interface was found (virtual Docker/WSL adapters filtered). ' +
      'Falling back to 127.0.0.1: pair via Android emulator loopback, `adb reverse tcp:<wsPort> tcp:<wsPort>`, or pass --host <reachable-ip>.',
  };
}

export function selectAdvertisedHost(
  overrideHost?: string,
  interfaces?: NetworkInterfacesLike,
): string {
  return resolveAdvertisedHost({ overrideHost, interfaces }).host;
}

export function formatHostForUrl(host: string): string {
  if (host.includes(':') && !host.startsWith('[')) {
    return `[${host}]`;
  }
  return host;
}

export function buildWebSocketUrl(host: string, port: number): string {
  return `ws://${formatHostForUrl(host)}:${port}`;
}

export function buildPairingUri(host: string, port: number, token: string): string {
  const wsUrl = buildWebSocketUrl(host, port);
  return `pocketqoder://pair?url=${wsUrl}&token=${token}`;
}
