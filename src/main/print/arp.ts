import { execFile } from 'node:child_process';

/**
 * ARP tablosundan MAC okuma. Yazıcı IP'si DHCP ile değişebilir; MAC değişmez.
 * Kabuk YOK: `execFile` + argüman dizisi, IP önce sıkı bir kalıpla doğrulanır.
 */

const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4 = new RegExp(`^${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}$`);

/** Sıkı özel IPv4: baştaki sıfır yok, yalnız 10/8, 172.16/12, 192.168/16. */
export function isPrivateIpv4(host: unknown): host is string {
  if (typeof host !== 'string' || !IPV4.test(host)) return false;
  const [a, b] = host.split('.').map(Number) as [number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

const MAC_TOKEN = /(?<![0-9a-f:-])([0-9a-f]{1,2})([:-])([0-9a-f]{1,2})(?:\2([0-9a-f]{1,2})){4}(?![0-9a-f:-])/i;

/** `0:11:22:33:4:55` / `00-11-22-33-44-55` → `00:11:22:33:04:55`; kullanılamazsa null. */
export function normalizeMac(raw: string): string | null {
  const parts = raw.trim().split(/[:-]/);
  if (parts.length !== 6 || !parts.every((p) => /^[0-9a-f]{1,2}$/i.test(p))) return null;
  const mac = parts.map((p) => p.padStart(2, '0').toLowerCase()).join(':');
  if (mac === 'ff:ff:ff:ff:ff:ff' || mac === '00:00:00:00:00:00') return null;
  return mac;
}

/**
 * `arp` çıktısından `host` satırındaki MAC. Windows (`00-11-22-33-44-55`),
 * macOS (baştaki sıfırsız `0:11:22:33:4:55`) ve Linux çıktısını anlar;
 * "(incomplete)" ve yayın/sıfır adreslerini reddeder.
 */
export function parseArpMac(output: string, host: string): string | null {
  const escaped = host.replace(/\./g, '\\.');
  const hostRe = new RegExp(`(?<![\\d.])${escaped}(?![\\d.])`);
  for (const line of output.split(/\r?\n/)) {
    if (!hostRe.test(line) || /incomplete/i.test(line)) continue;
    const m = MAC_TOKEN.exec(line);
    if (!m) continue;
    const mac = normalizeMac(m[0]);
    if (mac) return mac;
  }
  return null;
}

export type ExecFn = (file: string, args: string[], timeoutMs: number) => Promise<string>;

const defaultExec: ExecFn = (file, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) =>
      err ? reject(err) : resolve(String(stdout)),
    );
  });

/** `arp`'ın tam yolu: PATH'e konan aynı adlı bir dosya araya giremesin. */
export function arpCommand(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === 'win32') return `${env.SystemRoot || 'C:\\Windows'}\\System32\\arp.exe`;
  if (platform === 'darwin') return '/usr/sbin/arp';
  return 'arp';
}

/** `host`'un MAC'i; adres özel IPv4 değilse hiç çalıştırmaz. Hata olursa null (asla fırlatmaz). */
export async function lookupMac(
  host: string,
  exec: ExecFn = defaultExec,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  if (!isPrivateIpv4(host)) return null;
  const args = platform === 'win32' ? ['-a', host] : ['-n', host];
  try {
    return parseArpMac(await exec(arpCommand(platform), args, 3000), host);
  } catch {
    return null;
  }
}
