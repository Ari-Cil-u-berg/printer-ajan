import type { LabelJob, PrintJob, PrinterConfig } from '../../shared/types';
import { log } from '../logger';
import { EscPosBuilder, renderTicket } from './escpos';
import { encodeLabel, encodeTsplCalibrate, toMono } from './label/encode';
import { calibrationBlock, serverStyleTestSlip, serverTicketBytes } from './server-escpos';
import { printOverNetwork, PrinterUnreachableError, probeNetworkPrinter } from './network-driver';
import type { NetworkTarget } from './relocator';
import { NotRetryablePrintError } from './print-errors';
import { printViaSpooler, probeSpoolerPrinter } from './spooler-driver';

export class PrinterNotConfiguredError extends Error {
  constructor(what: string) {
    super(`${what} için bu bilgisayarda yazıcı seçilmemiş`);
    this.name = 'PrinterNotConfiguredError';
  }
}

/**
 * Resolves the local printer for a job — by the pairing that delivered it, or
 * by station for a pairing migrated from ≤0.3.21 — and returns a label for the
 * error when there is none.
 */
export type PrinterResolver = (job: PrintJob) => { printer: PrinterConfig | undefined; label: string };

const TABLE_LABEL: Record<string, string> = {
  PC857_13: 'PC857 · 13',
  WPC1254_48: 'WPC1254 · 48',
  PC857_61: 'PC857 · 61',
  FS_WPC1254_91: 'Çince kapalı · WPC1254 · 91',
  FS_PC857_13: 'Çince kapalı · PC857 · 13',
  FS_WPC1254_48: 'Çince kapalı · WPC1254 · 48',
  RASTER: 'Görüntü olarak',
  ASCII: 'Türkçe harfsiz',
};

function textTableLabel(printer: PrinterConfig): string {
  return TABLE_LABEL[printer.textTable ?? ''] ?? 'Varsayılan (WPC1254 · 91)';
}

/**
 * Etiket çizici — Electron'da `print/label/render.ts`; testte sahtesi. Motor Electron'a
 * doğrudan bağlanmasın diye dışarıdan verilir.
 */
export interface LabelRenderer {
  bitmap(job: LabelJob): Promise<{ width: number; height: number; bgra: Buffer }>;
  printViaDriver(job: LabelJob, deviceName: string): Promise<void>;
}

/** Etikette kopya sınırı (fişte 5): bir çocuğa iki, bir pakete birkaç etiket. */
const MAX_LABEL_COPIES = 10;

/** Ağ yazıcısı için adres bulma kancaları (üretimde `PrinterRelocator`). */
export interface NetworkHooks {
  /** Başarılı baskıdan sonra (MAC öğrenmek için). Beklenmez, fırlatmamalı. */
  printed?(target: NetworkTarget): void;
  /** Ulaşılamayan hedefin yeni adresi; bulunamazsa null. */
  relocate?(target: NetworkTarget): Promise<string | null>;
  /**
   * Bağlandıktan sonra, yazmadan önce: adresteki cihaz bu yazıcı mı (MAC)?
   * Yalnız MAC'i bilinen hedefte çağrılır; `false` → fiş gönderilmez, aranır.
   */
  verify?(target: NetworkTarget): Promise<boolean>;
  /** Testte sahte ağ. */
  send?: typeof printOverNetwork;
}

export class PrintEngine {
  constructor(
    private readonly resolve: PrinterResolver,
    private readonly labels?: LabelRenderer,
    private readonly network: NetworkHooks = {},
  ) {}

  async print(job: PrintJob): Promise<void> {
    const { printer, label } = this.resolve(job);
    if (!printer) throw new PrinterNotConfiguredError(label);
    if (job.label) return this.printLabel(job, job.label, printer);

    const bytes = this.renderJob(job, printer);
    const copies = Math.max(1, Math.min(job.copies || 1, 5));
    for (let i = 0; i < copies; i++) {
      try {
        await this.send(printer, bytes);
      } catch (err) {
        // A retry repeats the whole job — the copies already on paper too.
        if (i === 0) throw err;
        const reason = err instanceof Error ? err.message : String(err);
        throw new NotRetryablePrintError(`${i}/${copies} kopya basıldı, kalanı basılamadı: ${reason}`);
      }
    }
    log.info('printed', { jobId: job.jobId, station: job.station, route: job.route, copies, bytes: bytes.length });
  }

  /**
   * Etiket: ESC/POS öneki EKLENMEZ (TSPL/ZPL/EPL yazıcısı onu çöp basar). Sürücü yolu yalnız
   * bu bilgisayarda kurulu yazıcıya gider; ağ adresi seçilmişse ham dillerden biri gerekir.
   */
  private async printLabel(job: PrintJob, labelJob: LabelJob, printer: PrinterConfig): Promise<void> {
    if (!this.labels) throw new NotRetryablePrintError('Bu ajan etiket çizemiyor');
    if (labelJob.calibrate === true) {
      // Doğrulama yalnız TSPL'e izin verir; ham bayt bir kez gider (kopya yok, çizim yok).
      await this.send(printer, encodeTsplCalibrate());
      log.info('label printer calibrated', { jobId: job.jobId, route: job.route });
      return;
    }
    const copies = Math.max(1, Math.min(job.copies || 1, MAX_LABEL_COPIES));
    let sendOnce: () => Promise<void>;
    if (labelJob.language === 'DRIVER') {
      if (printer.target.kind !== 'spooler') {
        throw new NotRetryablePrintError(
          'Sürücüyle etiket için bu bilgisayarda kurulu yazıcı seçilmeli; ağ yazıcısında TSPL, ZPL, EPL ya da ESC/POS seçin',
        );
      }
      const deviceName = printer.target.printerName;
      sendOnce = () => this.labels!.printViaDriver(labelJob, deviceName);
    } else {
      const bmp = await this.labels.bitmap(labelJob);
      const bytes = encodeLabel(labelJob, toMono(bmp.bgra, bmp.width, bmp.height));
      sendOnce = () => this.send(printer, bytes);
    }
    for (let i = 0; i < copies; i++) {
      try {
        await sendOnce();
      } catch (err) {
        if (i === 0) throw err;
        const reason = err instanceof Error ? err.message : String(err);
        throw new NotRetryablePrintError(`${i}/${copies} etiket basıldı, kalanı basılamadı: ${reason}`);
      }
    }
    log.info('label printed', { jobId: job.jobId, route: job.route, language: labelJob.language, copies });
  }

  private renderJob(job: PrintJob, printer: PrinterConfig): Buffer {
    if (job.escpos) {
      const payload = Buffer.from(job.escpos, 'base64');
      // A server-chosen code page keeps the old prefix-only path untouched.
      if (job.codepage !== undefined) return Buffer.concat([this.legacyPrefix(printer, job.codepage), payload]);
      return serverTicketBytes(payload, printer, this.legacyPrefix(printer));
    }
    if (job.content) return renderTicket(job.content, printer, job.codepage);
    throw new Error(`İş içeriği boş (${job.jobId})`);
  }

  /** `heading` is what the test slip says it is for — "MUTFAK YAZICI" — so it can be matched to the panel. */
  async testPrint(printer: PrinterConfig | undefined, heading: string): Promise<void> {
    if (!printer) throw new PrinterNotConfiguredError(heading);
    const slip = serverTicketBytes(serverStyleTestSlip(heading, textTableLabel(printer)), printer, this.legacyPrefix(printer));
    await this.send(printer, Buffer.concat([slip, calibrationBlock(printer.width, printer.cut)]));
  }

  /**
   * `ESC @` + the agent's `codepage`, sent in front of server bytes since
   * before `textTable` existed. The server's own `ESC @` / `ESC t 91` override it,
   * so it changes nothing on paper — kept so an untouched config sends the very
   * same bytes it always has.
   */
  private legacyPrefix(printer: PrinterConfig, codepage = printer.codepage): Buffer {
    return new EscPosBuilder(codepage, printer.width).init().build();
  }

  private async send(printer: PrinterConfig, bytes: Buffer): Promise<void> {
    if (printer.target.kind === 'network') {
      await this.sendNetwork(printer.target, bytes);
    } else {
      await printViaSpooler(printer.target.printerName, bytes);
    }
  }

  /**
   * Yalnız `PrinterUnreachableError` (bağlantı hiç kurulamadı → tek bayt gitmedi)
   * yazıcıyı MAC'iyle yeniden aramaya yol açar; bağlandıktan sonraki hata asla —
   * o zaman yeniden denemek fişi iki kez basardı. Bulursa TEK kez yeni adrese basar.
   *
   * MAC'i bilinen yazıcıda bağlantıdan sonra MAC karşılaştırılır: adreste başka
   * bir cihaz varsa (IP takası) fiş oraya gitmez, yazıcı MAC'iyle aranır.
   */
  private async sendNetwork(target: NetworkTarget, bytes: Buffer): Promise<void> {
    const net = this.network.send ?? printOverNetwork;
    const verify = this.network.verify;
    const check = (t: NetworkTarget) => (t.mac && verify ? () => verify(t) : undefined);
    try {
      await net(target.host, target.port, bytes, undefined, check(target));
    } catch (err) {
      if (!(err instanceof PrinterUnreachableError) || !target.mac || !this.network.relocate) throw err;
      let moved: string | null = null;
      try {
        moved = await this.network.relocate(target);
      } catch (e) {
        log.warn('printer relocation failed', e);
      }
      if (!moved) throw err;
      await net(moved, target.port, bytes, undefined, check({ ...target, host: moved }));
      this.network.printed?.({ ...target, host: moved });
      return;
    }
    this.network.printed?.(target);
  }

  async probe(printer: PrinterConfig | undefined): Promise<{ ok: boolean; error?: string }> {
    if (!printer) return { ok: false, error: 'Yazıcı seçilmemiş' };
    try {
      const ok =
        printer.target.kind === 'network'
          ? await probeNetworkPrinter(printer.target.host, printer.target.port)
          : await probeSpoolerPrinter(printer.target.printerName);
      return ok ? { ok } : { ok, error: 'Yazıcıya ulaşılamıyor' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
