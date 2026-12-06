import type { AddressReport, AgentConfig, PrinterConfig, PrinterPairing, PrinterTarget } from '../../shared/types';
import { log } from '../logger';
import { isPrivateIpv4 } from './arp';

export type NetworkTarget = Extract<PrinterTarget, { kind: 'network' }>;

/** Aynı MAC için en sık bu aralıkta ağ taranır. */
export const RELOCATE_MIN_INTERVAL_MS = 2 * 60 * 1000;
/** Aynı adres için MAC sorgusu en sık bu aralıkta. */
export const LEARN_MIN_INTERVAL_MS = 10 * 60 * 1000;

export interface RelocatorDeps {
  /** Yerel /24'te `port` açık olan adresler. */
  scan(port: number): Promise<string[]>;
  /** Bir adresin MAC'i (küçük harf iki haneli) ya da null. */
  lookupMac(host: string): Promise<string | null>;
  now(): number;
  config: { get(): AgentConfig; update(patch: Partial<AgentConfig>): AgentConfig };
  /** Bir eşleştirmenin yazıcı adresi değişti: buluta bildir. */
  report(deviceId: string, report: AddressReport): void;
  /** Pencere yenilensin. */
  changed(): void;
}

interface Rewrite {
  pairings: PrinterPairing[];
  printers: AgentConfig['printers'];
  /** Hedefi değişen eşleştirmeler (eski istasyon eşlemesi için eski eşleştirme). */
  touched: Set<string>;
  count: number;
}

/**
 * Yapılandırmadaki TÜM ağ hedeflerine (eşleştirmelerin `local`'i + eski istasyon
 * eşlemesi) `fn` uygular. `fn` aynı nesneyi döndürürse o kayıt değişmemiş sayılır.
 */
function rewriteTargets(cfg: AgentConfig, fn: (t: NetworkTarget) => NetworkTarget): Rewrite {
  const legacyId = cfg.pairings.find((p) => p.legacyStationMap)?.deviceId;
  const touched = new Set<string>();
  let count = 0;
  const mapPrinter = (printer: PrinterConfig | undefined): PrinterConfig | undefined => {
    if (!printer || printer.target.kind !== 'network') return printer;
    const next = fn(printer.target);
    if (next === printer.target) return printer;
    count++;
    return { ...printer, target: next };
  };
  const pairings = cfg.pairings.map((p) => {
    const local = mapPrinter(p.local);
    if (local === p.local) return p;
    touched.add(p.deviceId);
    return { ...p, local };
  });
  const printers: AgentConfig['printers'] = { ...cfg.printers };
  for (const station of Object.keys(printers) as (keyof typeof printers)[]) {
    const next = mapPrinter(printers[station]);
    if (next === printers[station]) continue;
    printers[station] = next;
    if (legacyId) touched.add(legacyId);
  }
  return { pairings, printers, touched, count };
}

/**
 * Yazıcıyı kendisi bulur: MAC'i öğrenir, IP değişince /24'ü tarayıp MAC'ten yeni
 * adresi bulur. Hiçbir şeyi fırlatmaz; baskıyı asla engellemez ya da bozmaz.
 */
export class PrinterRelocator {
  private readonly lastLearn = new Map<string, number>();
  private readonly lastRelocate = new Map<string, { at: number; host: string | null }>();
  private readonly inflight = new Map<string, Promise<string | null>>();

  constructor(private readonly deps: RelocatorDeps) {}

  /** Başarılı baskıdan sonra: MAC bilinmiyorsa ARP'tan öğren ve kaydet. Beklenmez. */
  learn(target: NetworkTarget): void {
    if (target.mac || !isPrivateIpv4(target.host)) return;
    const key = `${target.host}:${target.port}`;
    const now = this.deps.now();
    const last = this.lastLearn.get(key);
    if (last !== undefined && now - last < LEARN_MIN_INTERVAL_MS) return;
    this.lastLearn.set(key, now);
    void this.learnNow(target).catch((err) => log.debug('mac learn failed', err));
  }

  private async learnNow(target: NetworkTarget): Promise<void> {
    const mac = await this.deps.lookupMac(target.host);
    if (!mac) return;
    const cfg = this.deps.config.get();
    const next = rewriteTargets(cfg, (t) =>
      t.host === target.host && t.port === target.port && !t.mac ? { ...t, mac } : t,
    );
    if (next.count === 0) return;
    this.deps.config.update({ pairings: next.pairings, printers: next.printers });
    log.info('printer mac learned', { host: target.host });
  }

  /**
   * Bağlandıktan sonra, fiş yazılmadan önce: adresteki cihaz bu yazıcı mı?
   * Yalnız ARP başka bir MAC GÖSTERİRSE `false`; bilinmiyorsa (ARP boş/hata)
   * baskı engellenmez. Bağlantı yeni kurulduğu için ARP kaydı tazedir.
   */
  async verify(target: NetworkTarget): Promise<boolean> {
    if (!target.mac || !isPrivateIpv4(target.host)) return true;
    const seen = await this.deps.lookupMac(target.host).catch(() => null);
    if (!seen || seen === target.mac) return true;
    log.warn('printer mac mismatch: another device at this address', { host: target.host });
    return false;
  }

  /**
   * Ulaşılamayan yazıcının yeni adresi; bulunamazsa null. MAC başına 2 dakikada
   * bir tarar, eşzamanlı çağıranlar aynı taramayı bekler.
   */
  async relocate(target: NetworkTarget): Promise<string | null> {
    const mac = target.mac;
    if (!mac) return null;
    const pending = this.inflight.get(mac);
    if (pending) return this.afterShared(pending, target);

    const last = this.lastRelocate.get(mac);
    if (last && this.deps.now() - last.at < RELOCATE_MIN_INTERVAL_MS) {
      // Yeni taramaya gerek yok; son sonuç yeni bir adres bulduysa onu söyle.
      return last.host && last.host !== target.host ? last.host : null;
    }

    const run = this.scanFor(target, mac).finally(() => this.inflight.delete(mac));
    this.inflight.set(mac, run);
    return this.afterShared(run, target);
  }

  private async afterShared(run: Promise<string | null>, target: NetworkTarget): Promise<string | null> {
    const found = await run;
    return found && found !== target.host ? found : null;
  }

  private async scanFor(target: NetworkTarget, mac: string): Promise<string | null> {
    this.lastRelocate.set(mac, { at: this.deps.now(), host: null });
    let hosts: string[];
    try {
      hosts = (await this.deps.scan(target.port)).filter((h) => isPrivateIpv4(h));
    } catch (err) {
      log.warn('printer relocation: scan failed', err);
      return null;
    }
    // Hepsine bakılır: aynı MAC birden çok adreste görünüyorsa (MAC çeviren Wi-Fi
    // tekrarlayıcısının arkasındaki cihazlar) hangisinin yazıcı olduğu bilinemez —
    // yanlış cihaza basmaktansa taşımayız.
    const matches: string[] = [];
    const queue = [...hosts];
    const worker = async () => {
      for (let h = queue.shift(); h !== undefined; h = queue.shift()) {
        if ((await this.deps.lookupMac(h)) === mac) matches.push(h);
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    if (matches.length > 1) {
      log.warn('printer relocation: same mac at several addresses, not moving', { count: matches.length });
      return null;
    }
    const found = matches[0];
    if (!found) return null;
    this.lastRelocate.set(mac, { at: this.deps.now(), host: found });
    if (found !== target.host) this.apply(target, found, mac);
    return found;
  }

  /** Eski host+port+mac taşıyan her kaydı yeni adrese çevirir ve buluta bildirir. */
  private apply(target: NetworkTarget, newHost: string, mac: string): void {
    const cfg = this.deps.config.get();
    const next = rewriteTargets(cfg, (t) =>
      t.host === target.host && t.port === target.port && t.mac === mac ? { ...t, host: newHost } : t,
    );
    if (next.count === 0) return;
    const at = new Date(this.deps.now()).toISOString();
    const pairings = next.pairings.map((p) =>
      next.touched.has(p.deviceId) ? { ...p, relocation: { from: target.host, to: newHost, at } } : p,
    );
    this.deps.config.update({ pairings, printers: next.printers });
    log.info('printer relocated', { from: target.host, to: newHost });
    for (const deviceId of next.touched) {
      this.deps.report(deviceId, { host: newHost, port: target.port, mac, from: target.host, at });
    }
    this.deps.changed();
  }
}
