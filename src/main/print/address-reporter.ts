import type { AddressReport, AgentConfig } from '../../shared/types';
import { log } from '../logger';

export interface AddressReporterDeps {
  apiBaseUrl(): string;
  token(deviceId: string): string | null;
  config: { get(): AgentConfig; update(patch: Partial<AgentConfig>): AgentConfig };
  fetch?: typeof fetch;
}

/** Yeniden denemenin anlamsız olduğu yanıtlar: rapor atılır. */
const DROP_STATUSES = new Set([400, 401, 403, 404]);

/**
 * Yazıcının yeni adresini buluta bildirir (`POST /agent/printer-address`, 204).
 * Ulaşılamazsa son rapor eşleştirmede saklanır ve sonraki bağlantıda/nabızda gider.
 */
export class AddressReporter {
  private readonly busy = new Set<string>();

  constructor(private readonly deps: AddressReporterDeps) {}

  /** Yeni rapor: eskisinin yerine geçer (yalnız sonuncusu anlamlı). */
  async report(deviceId: string, report: AddressReport): Promise<void> {
    this.store(deviceId, report);
    await this.flush(deviceId);
  }

  /** Bekleyen rapor varsa gönder. Asla fırlatmaz. */
  async flush(deviceId: string): Promise<void> {
    if (this.busy.has(deviceId)) return;
    const pairing = this.deps.config.get().pairings.find((p) => p.deviceId === deviceId);
    const report = pairing?.addressReport;
    const token = this.deps.token(deviceId);
    if (!report || !token) return;
    this.busy.add(deviceId);
    try {
      const url = `${this.deps.apiBaseUrl().replace(/\/+$/, '')}/api/v1/agent/printer-address`;
      const res = await (this.deps.fetch ?? fetch)(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ host: report.host, port: report.port, mac: report.mac, from: report.from }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        this.clear(deviceId, report);
      } else if (DROP_STATUSES.has(res.status)) {
        log.warn('printer address report rejected — dropped', { status: res.status });
        this.clear(deviceId, report);
      } else {
        log.warn('printer address report failed — will retry', { status: res.status });
      }
    } catch (err) {
      log.warn('printer address report failed — will retry', err);
    } finally {
      this.busy.delete(deviceId);
    }
  }

  /** Bekleyen raporu olan her eşleştirmeyi dener. */
  async flushAll(): Promise<void> {
    for (const p of this.deps.config.get().pairings) if (p.addressReport) await this.flush(p.deviceId);
  }

  private store(deviceId: string, report: AddressReport): void {
    const pairings = this.deps.config.get().pairings.map((p) =>
      p.deviceId === deviceId ? { ...p, addressReport: report } : p,
    );
    this.deps.config.update({ pairings });
  }

  /** Yalnız gönderilen rapor hâlâ en güncelse siler (araya yenisi girmiş olabilir). */
  private clear(deviceId: string, sent: AddressReport): void {
    const pairings = this.deps.config.get().pairings.map((p) => {
      if (p.deviceId !== deviceId || p.addressReport !== sent) return p;
      const { addressReport: _sent, ...rest } = p;
      return rest;
    });
    this.deps.config.update({ pairings });
  }
}
