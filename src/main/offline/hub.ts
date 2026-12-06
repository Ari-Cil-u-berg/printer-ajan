import { EventEmitter } from 'node:events';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import os from 'node:os';

import type { PrintJob, Station, TicketModel } from '../../shared/types';
import { log } from '../logger';
import { grantSecret, pinKey, pinVerifier, signGrant, verifyOpMac } from './crypto';
import {
  acceptSnapshot,
  acknowledge,
  applyOp,
  autoBillAllowed,
  billTicket,
  clientView,
  emptyHubData,
  hubFeatures,
  type ApplyResult,
  type HubData,
  type HubMode,
  type TicketRequest,
} from './hub-state';
import { HubServer, type HubRoute } from './hub-server';
import { HubStore, type HubCipher } from './hub-store';
import {
  OFFLINE_GRANT_TTL_SECONDS,
  OFFLINE_HUB_PORT,
  OFFLINE_HUB_CAPS,
  OFFLINE_PIN_GLOBAL_MAX,
  OFFLINE_PIN_GLOBAL_WINDOW_SECONDS,
  OFFLINE_PIN_LOCK_SECONDS,
  OFFLINE_PIN_MAX_FAILURES,
  OFFLINE_PROTOCOL_VERSION,
  OFFLINE_SYNC_BATCH_MAX,
  type OfflineGrantClaims,
  type OfflineHubPing,
  type OfflineManualResponse,
  type OfflinePinLoginResult,
  type OfflineSnapshot,
  type OfflineSyncResult,
  type SignedOfflineOp,
} from './protocol';

/**
 * YEREL MERKEZ — kasa bilgisayarındaki ajanın internet kesintisindeki rolü.
 * Tasarım: ari-adisyon-backend/docs/CEVRIMDISI-CALISMA.md.
 *
 * İnternet varken: 5 dakikada bir (ve bulut "tazele" dürttüğünde) şubenin
 * anlık görüntüsünü alır, ağ ucu açık durur ve `ping`e "online" der —
 * istemciler buluta gider. Buluta 10 saniye ulaşılamazsa "offline" olur:
 * istemciler buraya yazar, fişleri bu basar. Bulut geri gelince "draining":
 * günlük sırayla aktarılır, sonra "online".
 *
 * Merkez olup olmadığına bulut karar verir (Yönetim → Donanım → İnternet
 * kesilince): bu bilgisayarın eşleşmelerinden biri seçiliyse merkezdir.
 * Seçim kalkınca yerel veri silinir.
 */

export interface HubPairing {
  deviceId: string;
  stations: Station[];
  /** Bu bilgisayarda bir yazıcıya bağlı mı (fiş basılabilir mi). */
  printable: boolean;
}

export interface HubDeps {
  apiBaseUrl: () => string;
  pairings: () => HubPairing[];
  token: (deviceId: string) => string | null;
  enqueue: (job: PrintJob) => void;
  posOrigin: () => Promise<string | null>;
  dataDir: string;
  cipher: HubCipher;
  /** Testte `127.0.0.1` ve 0 (rastgele port). */
  host?: string;
  port?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Testte kısaltılır. */
  timings?: Partial<typeof TIMINGS>;
}

export interface HubStatus {
  role: 'hub' | 'none';
  mode: HubMode;
  pending: number;
  rejected: number;
  snapshotAt: string | null;
  listening: boolean;
  addresses: string[];
  unprintable: number;
  /** Elle internetsiz kip (§17): açıksa başlangıç ve açanın kısa adı. */
  manual: { since: string; by: string | null } | null;
  /** Bu şubede açılabilir mi (modül + Sahip izni; bulutun görüntüsünden). */
  manualAllowed: boolean;
  /** Bulut şu an yanıt veriyor mu (elle kipte "Şimdi yükle" için). */
  cloudReachable: boolean;
  /** Elle kipte kendiliğinden yükleme aralığı (dk); 0 = kapalı (bugün hep 0). */
  autoUploadMinutes: number;
  lastUploadAt: string | null;
  /** Merkez rolü bırakılamadı çünkü aktarılmamış işlem var — sebep metni (yoksa null). */
  held: string | null;
}

/** Ajan penceresine dönen sonuç; hata metni `Error.message` ile (IPC `guard`). */
export interface ManualUploadResult {
  sent: number;
  left: number;
  rejected: number;
}

const TIMINGS = {
  refreshMs: 5 * 60_000,
  offlineAfterMs: 10_000,
  probeWhileOfflineMs: 20_000,
  nudgeDebounceMs: 1_500,
  busyRetryMs: 5_000,
  errorRetryMs: 10_000,
  pollMaxMs: 25_000,
  /** Saat koruması: boştayken de en ileri saati ilerlet (istek gelmese bile). */
  clockTickMs: 60_000,
  /** Elle kip açılınca bulutta yoldaki yazmalar bitsin, sonra adisyonlar alınır. */
  manualSettleMs: 2_000,
  /** Kullanıcının beklediği aktarım (Şimdi yükle, kip açma/kapama) en çok bu kadar bekler. */
  userDrainMs: 60_000,
  /** Merkez rolü bırakılırken bekleyen işlemler için tek sınırlı aktarım denemesi. */
  resignDrainMs: 15_000,
};

const API_PREFIX = '/api/v1';

/**
 * SAAT KORUMASI (v0.3.35, kullanıcı kararı 22.11.2026). Kesintide çalışma
 * 24 saatlik izinle sınırlı; izin süresini merkez kendi saatiyle denetler.
 * Bilgisayarın saati geri alınarak bu süre uzatılamasın diye merkez gördüğü
 * en ileri saati şifreli diskine yazar (`HubData.clockFloor`):
 *   - saat bunun 15 dakikadan fazla gerisindeyse → `clock-rollback`;
 *   - internet 72 saattir yoksa (son bulut bağlantısı `snapshotAt`) → `offline-too-long`.
 * Buluta ulaşınca, en ileri saat sunucunun saatinden ilerideyse (bilgisayarın
 * saati yanlışlıkla ileri kalmıştı) sunucu saatine çekilir.
 */
const CLOCK_ROLLBACK_TOLERANCE_MS = 15 * 60_000;
/** En ileri saat en çok bu kadar geride kalır; diske en çok bu sıklıkla yazılır. */
const CLOCK_FLOOR_STEP_MS = 10 * 60_000;
export const OFFLINE_MAX_MS = 72 * 60 * 60_000;
const MAX_OPS_PER_REQUEST = 20;
const MAX_WAITERS = 40;
const MANUAL_PIN = /^\d{4,8}$/;
/** Otomatik yükleme aralığı bu sınırların dışındaysa yok sayılır (bulut değeri). */
const AUTO_UPLOAD_MAX_MINUTES = 24 * 60;

export class OfflineHub extends EventEmitter {
  private data: HubData | null;
  private readonly store: HubStore;
  private readonly server: HubServer;
  private readonly timings: typeof TIMINGS;
  private refreshTimer: NodeJS.Timeout | null = null;
  private clockTimer: NodeJS.Timeout | null = null;
  private probeTimer: NodeJS.Timeout | null = null;
  private nudgeTimer: NodeJS.Timeout | null = null;
  private offlineTimer: NodeJS.Timeout | null = null;
  private cloudDownSince: number | null = null;
  private refreshing: Promise<void> | null = null;
  private drainRun: Promise<void> | null = null;
  /** Arka plan aktarımının son reddi (HTTP durumu); başarılı grupta ya da ağ hatasında silinir. */
  private drainRefusal: number | null = null;
  private readonly refusalWaiters = new Set<() => void>();
  /** Başarılı gruplarla günlükten çıkan / reddedilen işlem sayacı (`uploadNow` farkını buradan alır). */
  private ackedTotal = 0;
  private rejectedTotal = 0;
  /** Bekleyen işlem yüzünden merkez rolü bırakılamadıysa sebep (pencerede gösterilir). */
  private held: string | null = null;
  /**
   * Elle kip: açma/kapatma sayacı. Bulut isteği sürerken başlamış bir görüntü
   * çekimi eski durumu taşır — sayaç değiştiyse o görüntü uygulanmaz.
   */
  private manualEpoch = 0;
  private manualBusy = false;
  /** Sıradaki görüntü tam alınsın (`ifNoneMatch` yok) ve adisyonlar buluttan. */
  private forceFull = false;
  private lastUploadAt: number | null = null;
  private stopped = true;
  private unprintable = 0;
  private readonly waiters = new Set<() => void>();
  /** PIN girişi hataları — bilet başına (`gid`) ve merkez genelinde. Bellekte. */
  private readonly pinFailures = new Map<string, { count: number; until: number }>();
  private pinGlobal: number[] = [];
  private pinGlobalUntil = 0;

  constructor(private readonly deps: HubDeps) {
    super();
    this.timings = { ...TIMINGS, ...deps.timings };
    this.store = new HubStore(deps.dataDir, deps.cipher);
    this.data = this.store.load();
    this.server = new HubServer({
      port: deps.port ?? OFFLINE_HUB_PORT,
      host: deps.host ?? '0.0.0.0',
      ping: () => this.ping(),
      // Rol bırakılamadıysa (held: bulut artık merkez değil dedi, işlem bekliyor) cihazlara
      // kapalı: yalnız aktarır, yeni yazma almaz — iki merkez olmasın.
      key: () => (this.data && !this.held ? { key: Buffer.from(this.data.hubKey, 'base64url'), branchId: this.data.branchId } : null),
      posOrigin: deps.posOrigin,
      handle: (route, claims, body, signal) => this.handle(route, claims, body, signal),
      guard: () => this.clockGuard(),
      ...(deps.now ? { now: deps.now } : {}),
    });
  }

  /** Merkez şu an işlem alabilir mi — bkz. SAAT KORUMASI. */
  private clockGuard(): string | null {
    const data = this.data;
    if (!data) return null;
    const now = this.now();
    const floor = data.clockFloor ?? 0;
    if (now < floor - CLOCK_ROLLBACK_TOLERANCE_MS) {
      log.warn('offline hub clock moved back — refusing', { behindMs: floor - now });
      return 'clock-rollback';
    }
    this.advanceClockFloor(now);
    // Moda bakılmaz: açılışta kayıtlı mod "online" olabilir, kesinti henüz
    // algılanmamıştır. Başarılı her bulut bağlantısı `snapshotAt`'i tazeler.
    if (data.snapshotAt) {
      const since = Math.max(now, data.clockFloor ?? 0) - Date.parse(data.snapshotAt);
      if (since > OFFLINE_MAX_MS) return 'offline-too-long';
    }
    return null;
  }

  private advanceClockFloor(at: number): void {
    const data = this.data;
    if (!data || at <= (data.clockFloor ?? 0) + CLOCK_FLOOR_STEP_MS) return;
    data.clockFloor = at;
    this.store.save(data);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    await this.server.start();
    void this.refresh();
    this.refreshTimer = setInterval(() => void this.refresh(), this.timings.refreshMs);
    this.refreshTimer.unref?.();
    // Saat koruması: istek gelmese de geçen zaman kaydedilir — kesintide merkez
    // saatlerce boşta kalıp sonra saat geri alınırsa da yakalansın. Geri alınmış
    // saat en ileri saati düşürmez (yalnız ileri gider).
    this.clockTimer = setInterval(() => {
      this.advanceClockFloor(this.now());
      this.autoUpload();
    }, this.timings.clockTickMs);
    this.clockTimer.unref?.();
    // Ajan kesinti ortasında yeniden başladıysa kaldığı yerden devam: bekleyen
    // işlem varsa önce buluta ulaşılıp ulaşılamadığı anlaşılsın. Elle kip
    // yeniden başlatmada sürer.
    if (this.data && (this.data.manual || this.data.log.length > 0) && this.data.mode === 'online') this.data.mode = 'offline';
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of [this.refreshTimer, this.probeTimer, this.nudgeTimer, this.offlineTimer, this.clockTimer]) {
      if (timer) clearTimeout(timer);
    }
    this.refreshTimer = this.probeTimer = this.nudgeTimer = this.offlineTimer = this.clockTimer = null;
    for (const wake of this.waiters) wake();
    this.waiters.clear();
    this.store.flush();
    await this.server.stop();
  }

  /** Bulut "şubede bir şey değişti" dedi. */
  nudge(): void {
    if (this.nudgeTimer || this.stopped) return;
    this.nudgeTimer = setTimeout(() => {
      this.nudgeTimer = null;
      void this.refresh();
    }, this.timings.nudgeDebounceMs);
    this.nudgeTimer.unref?.();
  }

  /** Ajanın bulut soketinin durumu — kesintinin en hızlı işareti. */
  setCloudConnected(connected: boolean): void {
    if (connected) this.cloudOk();
    else this.cloudFail();
  }

  status(): HubStatus {
    return {
      role: this.data ? 'hub' : 'none',
      mode: this.data?.mode ?? 'online',
      pending: this.data?.log.length ?? 0,
      rejected: this.data?.rejected.length ?? 0,
      snapshotAt: this.data?.snapshotAt ?? null,
      listening: this.server.listening,
      addresses: localAddresses(),
      unprintable: this.unprintable,
      manual: this.data?.manual ? { since: this.data.manual.since, by: this.data.manual.by ?? null } : null,
      manualAllowed: this.data?.snapshot?.manualAllowed === true,
      cloudReachable: this.cloudDownSince === null,
      autoUploadMinutes: this.autoUploadMinutes(),
      lastUploadAt: this.lastUploadAt === null ? null : new Date(this.lastUploadAt).toISOString(),
      held: this.held,
    };
  }

  /** Test ve teşhis için: dinlenen port. */
  port(): number | null {
    return this.server.address();
  }

  // ── Bulut ─────────────────────────────────────────────────────────────────

  private ping(): OfflineHubPing | null {
    if (!this.data || this.held) return null;
    // v2: merkezin VE bulutun bildiği yetenekler; boşsa alan yok (eski ekran bugünkü gibi).
    const features = hubFeatures(this.data.snapshot);
    return {
      hub: true,
      v: OFFLINE_PROTOCOL_VERSION,
      branchId: this.data.branchId,
      mode: this.data.mode,
      pending: this.data.log.length,
      snapshotAt: this.data.snapshotAt,
      ...(features.length > 0 ? { features } : {}),
      hubCaps: [...OFFLINE_HUB_CAPS],
      ...(this.data.manual ? { manual: true as const } : {}),
    };
  }

  /** Anlık görüntüyü al (ya da değişmediğini öğren). Aynı anda tek çağrı. */
  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.doRefresh().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async doRefresh(): Promise<void> {
    const pairings = this.deps.pairings();
    if (pairings.length === 0) return this.resign('eşleşme yok');
    // Önce bilinen merkez eşleşmesi, sonra diğerleri (ilk kurulum, merkez değişimi).
    const ordered = this.data
      ? [...pairings.filter((p) => p.deviceId === this.data?.hubDeviceId), ...pairings.filter((p) => p.deviceId !== this.data?.hubDeviceId)]
      : pairings;
    let anyAnswer = false;
    const epoch = this.manualEpoch;
    for (const pairing of ordered) {
      const token = this.deps.token(pairing.deviceId);
      if (!token) continue;
      const result = await this.call<{
        hub: boolean;
        notModified?: boolean;
        snapshot?: OfflineSnapshot;
        snapshotId?: string;
        hubKey?: string;
        keyVersion?: number;
      }>(token, '/agent/offline/snapshot', {
        addresses: localAddresses(),
        port: this.server.address() ?? OFFLINE_HUB_PORT,
        // Elle kipte adisyonlar buluttan alınmaz: bekleyen iş olsa da görüntü değişmediyse indirilmez.
        ifNoneMatch:
          !this.forceFull && this.data?.hubDeviceId === pairing.deviceId && (this.data.log.length === 0 || this.data.manual)
            ? this.data.snapshot?.snapshotId
            : undefined,
      });
      if (epoch !== this.manualEpoch) {
        // Elle kip bu çekim sürerken açıldı/kapandı: cevap eski durumu taşıyor.
        this.nudge();
        return;
      }
      if (result.kind === 'network') {
        this.cloudFail();
        return;
      }
      anyAnswer = true;
      // Elle kip görüntüyle uzlaştırılmadan önce: kip değişirse `cloudOk` yanlış moda geçirmesin.
      if (result.kind === 'ok' && result.body.snapshot && this.data && this.data.hubDeviceId === pairing.deviceId) {
        this.reconcileManual(result.body.snapshot);
      }
      this.cloudOk();
      if (result.kind !== 'ok' || !result.body.hub || !result.body.hubKey || result.body.keyVersion === undefined) continue;

      const body = result.body;
      const snapshot = body.snapshot;
      const branchId = snapshot?.branch.id ?? this.data?.branchId;
      if (!branchId) continue;
      if (!this.data || this.data.branchId !== branchId || this.data.hubDeviceId !== pairing.deviceId) {
        // Eski merkezin aktarılmamış işlemleri varsa üzerine yazılmaz: önce sınırlı
        // aktarım, yine kalırsa eski veri olduğu gibi durur (işlem asla silinmez).
        if (this.data && this.data.log.length > 0 && !(await this.flushBeforeDrop('merkez değişti'))) continue;
        this.data = emptyHubData({ branchId, hubKey: body.hubKey!, keyVersion: body.keyVersion!, hubDeviceId: pairing.deviceId });
      }
      this.held = null;
      this.data.hubKey = body.hubKey!;
      this.data.keyVersion = body.keyVersion!;
      if (snapshot) {
        acceptSnapshot(this.data, snapshot, new Date(this.now()), { keepOrders: !!this.data.manual && !this.forceFull });
        this.forceFull = false;
      } else this.data.snapshotAt = new Date(this.now()).toISOString();
      // Saat koruması: bilgisayarın saati ileri kalmış ve sonra düzeltilmişse
      // en ileri saat sunucu saatine çekilir (yoksa kesintide yanlışlıkla
      // "saat geri alındı" denirdi); sonra yerel saatle ilerler.
      if (result.serverAt !== null && (this.data.clockFloor ?? 0) > result.serverAt + CLOCK_ROLLBACK_TOLERANCE_MS) {
        this.data.clockFloor = result.serverAt;
      }
      this.advanceClockFloor(this.now());
      this.persist();
      return;
    }
    if (anyAnswer) await this.resign('bulut bu bilgisayarı merkez olarak seçmemiş');
  }

  /** Merkez değiliz (ya da artık değiliz): yerel veri gider (KVKK). */
  private async resign(reason: string): Promise<void> {
    if (!this.data) return;
    // Elle kipte saatlerce aktarılmamış satış olması olağandır; eşleşme kalkınca ya da
    // merkez başka bilgisayara geçince sessizce silmek satış kaybettirir. Önce eldeki
    // belirteçle tek sınırlı aktarım; yine de işlem kalırsa dosya SİLİNMEZ, rol
    // olduğu gibi tutulur ve pencerede "bekleyen işlemler var" görünür. Sonraki her
    // tazelemede yeniden denenir; aktarılınca ya da bulut yine merkez seçince biter.
    if (this.data.log.length > 0 && !(await this.flushBeforeDrop(reason))) return;
    if (!this.data) return;
    log.info('offline hub role dropped', { reason, pending: this.data.log.length });
    this.held = null;
    this.data = null;
    this.store.wipe();
    this.wake();
    this.emit('changed');
  }

  /** Aktarılmamış işlem varken veri silinecekse: tek sınırlı deneme. true = günlük boş, silinebilir. */
  private async flushBeforeDrop(reason: string): Promise<boolean> {
    try {
      await this.drainBounded(this.timings.resignDrainMs);
    } catch {
      // Aşağıda günlük kontrol edilir.
    }
    const pending = this.data?.log.length ?? 0;
    if (pending === 0) return true;
    this.held = `${pending} bekleyen işlem var — bu bilgisayarda saklanıyor (${reason}); aktarılana kadar silinmez`;
    log.warn('offline hub drop blocked by pending ops', { reason, pending });
    this.emit('changed');
    return false;
  }

  private cloudOk(): void {
    this.cloudDownSince = null;
    if (this.offlineTimer) clearTimeout(this.offlineTimer);
    this.offlineTimer = null;
    if (this.probeTimer) clearInterval(this.probeTimer);
    this.probeTimer = null;
    if (!this.data) return;
    // Elle kip: bulut yanıt verse de yerel çalışma sürer; aktarım yalnız düğmeyle
    // (ya da açılırsa otomatik yüklemeyle).
    if (this.data.manual) {
      this.setMode('offline');
      return;
    }
    if (this.data.mode === 'offline' || (this.data.mode === 'online' && this.data.log.length > 0)) {
      this.setMode(this.data.log.length > 0 ? 'draining' : 'online');
    }
    if (this.data.mode === 'draining') void this.drain();
  }

  private cloudFail(): void {
    if (this.cloudDownSince === null) this.cloudDownSince = this.now();
    if (!this.data || this.data.mode === 'offline' || this.offlineTimer) return;
    this.offlineTimer = setTimeout(() => {
      this.offlineTimer = null;
      if (this.cloudDownSince === null || !this.data) return;
      this.setMode('offline');
      // Kesintide bulutu ara ara yokla: geri gelince aktarım başlasın.
      if (!this.probeTimer) {
        this.probeTimer = setInterval(() => void this.refresh(), this.timings.probeWhileOfflineMs);
        this.probeTimer.unref?.();
      }
    }, this.timings.offlineAfterMs);
    this.offlineTimer.unref?.();
  }

  private setMode(mode: HubMode): void {
    if (!this.data || this.data.mode === mode) return;
    log.info('offline hub mode', { from: this.data.mode, to: mode, pending: this.data.log.length });
    this.data.mode = mode;
    this.data.seq += 1;
    this.persist();
  }

  /** Günlüğü sırayla aktar; yeni işlem gelirse kuyruğun sonuna eklenir. Aynı anda tek aktarım. */
  private drain(): Promise<void> {
    if (this.drainRun) return this.drainRun;
    if (!this.data) return Promise.resolve();
    this.drainRun = this.doDrain().finally(() => {
      this.drainRun = null;
    });
    return this.drainRun;
  }

  /**
   * Kullanıcının beklediği aktarım: ortak `drainRun` sözüne yarış açılır (ikinci
   * aktarım başlatılmaz). Süre dolarsa ya da bulut açıkça reddederse hata fırlatır;
   * arka plan aktarımı denemeye devam edebilir, yalnız bekleyen eylem döner.
   */
  private async drainBounded(maxMs: number): Promise<void> {
    if (!this.data || this.data.log.length === 0) return;
    this.drainRefusal = null;
    let timer: NodeJS.Timeout | undefined;
    let wake: (() => void) | undefined;
    const outcome = new Promise<'timeout' | 'refused'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), maxMs);
      wake = () => resolve('refused');
      this.refusalWaiters.add(wake);
    });
    try {
      const result = await Promise.race([this.drain().then(() => 'done' as const), outcome]);
      if (result === 'timeout') throw new Error(`Bulut ${Math.round(maxMs / 1000)} sn içinde yanıt vermedi — işlemler bu bilgisayarda duruyor`);
      if (result === 'refused') {
        throw new Error(`Bulut yüklemeyi kabul etmedi (HTTP ${this.drainRefusal ?? '?'}) — işlemler bu bilgisayarda duruyor, sonra yine deneyin`);
      }
    } finally {
      if (timer) clearTimeout(timer);
      if (wake) this.refusalWaiters.delete(wake);
    }
  }

  private async doDrain(): Promise<void> {
    while (this.data && this.data.log.length > 0 && !this.stopped) {
      const data = this.data;
      const token = this.deps.token(data.hubDeviceId);
      if (!token) return;
      const batch = data.log.slice(0, OFFLINE_SYNC_BATCH_MAX);
      const final = data.log.length <= OFFLINE_SYNC_BATCH_MAX;
      this.store.flush();
      const result = await this.call<{ results: OfflineSyncResult[] }>(token, '/agent/offline/sync', {
        // Ücret: her işlem kendi damgasını taşır (`feeSnapshotId`), bulut onunla hesaplar.
        ops: batch,
        final,
      });
      if (result.kind === 'network') {
        this.drainRefusal = null;
        this.cloudFail();
        return;
      }
      if (result.kind === 'busy') {
        // Bulut meşgul: arka planda dener; bekleyen eylem süre sınırıyla döner.
        await delay(this.timings.busyRetryMs);
        continue;
      }
      if (result.kind !== 'ok') {
        log.warn('offline sync refused', { status: result.status });
        this.drainRefusal = result.status;
        for (const wake of [...this.refusalWaiters]) wake();
        // 403: bu ajan artık merkez değil — beklemeden görüntüyü sor (dönüşte
        // `resign` bu aktarımı beklerse çıkmaz sarmal olmasın diye `await` yok).
        if (result.status === 403) return void this.refresh();
        await delay(this.timings.errorRetryMs);
        continue;
      }
      this.drainRefusal = null;
      // Bulut yanıt verdi: eski "ulaşılamıyor" bayrağı otomatik yüklemeyi / Şimdi yükle'yi bloklamasın.
      this.cloudDownSince = null;
      const outcome = acknowledge(data, result.body.results, new Date(this.now()));
      this.ackedTotal += outcome.removed;
      this.rejectedTotal += outcome.rejected;
      log.info('offline sync batch', { sent: batch.length, ...outcome, left: data.log.length });
      data.seq += 1;
      this.lastUploadAt = this.now();
      this.persist({ durable: true });
    }
    // Elle kipte aktarım kipi bitirmez: adisyonlar merkezde kalır (§17.3).
    if (this.data && this.data.log.length === 0 && !this.data.manual) {
      this.setMode('online');
      // Bulut artık doğru: adisyonları oradan tazele.
      await this.refresh();
    }
  }

  // ── Elle internetsiz kip (§17) ────────────────────────────────────────────

  /**
   * Görüntüdeki kip bilgisiyle merkezin durumunu eşitle (`cloudOk`tan ÖNCE):
   *   - merkez kipte, bulut değil → Sahip buluttan kapattı / izin kalktı / modül
   *     düştü: bugünkü kesinti dönüşü (bekleyen varsa aktar, sonra buluta);
   *   - bulut kipte, merkez değil → ajan yeniden kuruldu ya da açılış anı:
   *     kipi benimse, adisyonlar bu görüntüden (bekleyen yoksa).
   */
  private reconcileManual(snapshot: OfflineSnapshot): void {
    const data = this.data;
    if (!data) return;
    const cloud = snapshot.manual && typeof snapshot.manual.since === 'string' ? snapshot.manual : null;
    if (data.manual && !cloud) {
      log.info('offline manual mode ended by cloud', { pending: data.log.length });
      delete data.manual;
      this.forceFull = true;
      // `cloudOk` dönüşü yapar: bekleyen varsa `draining`, yoksa `online`.
      return;
    }
    if (!data.manual && cloud) {
      log.info('offline manual mode adopted from cloud');
      data.manual = { since: cloud.since };
      this.forceFull = true;
      this.setMode('offline');
    }
  }

  private autoUploadMinutes(): number {
    const raw = this.data?.snapshot?.manualAutoUploadMinutes;
    return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 && raw <= AUTO_UPLOAD_MAX_MINUTES ? raw : 0;
  }

  /**
   * HAZIR ama KAPALI (kullanıcı kararı 06.12.2026): bulut görüntüde
   * `manualAutoUploadMinutes` gönderirse elle kipte, internet varken o aralıkla
   * bekleyenleri yükler. Bugün bulut göndermiyor → yalnız "Şimdi yükle".
   */
  private autoUpload(): void {
    const data = this.data;
    const minutes = this.autoUploadMinutes();
    if (!data?.manual || minutes === 0 || data.log.length === 0 || this.cloudDownSince !== null || this.drainRun) return;
    const last = this.lastUploadAt ?? Date.parse(data.manual.since);
    if (Number.isFinite(last) && this.now() - last < minutes * 60_000) return;
    log.info('offline manual auto upload', { pending: data.log.length });
    void this.drain();
  }

  /**
   * "İnternetsiz çalış" (Sahip/Müdür PIN'i). PIN'i ve paketi bulut denetler.
   * Bulut işaretleyince yoldaki yazmalar biter, adisyonların son hâli alınır
   * ve merkez `offline`a geçer — cihazlar `ping.manual` görüp buraya gelir.
   */
  async manualOn(pin: string): Promise<OfflineManualResponse> {
    if (!this.data) throw new Error('Bu bilgisayar şubenin kesinti merkezi değil');
    if (this.data.manual) return { since: this.data.manual.since, by: this.data.manual.by ?? '' };
    return this.manualTask(async () => {
      if (this.data && this.data.log.length > 0) {
        // Önceki kesintiden kalan iş önce buluta: adisyonlar buluttan doğru gelsin.
        await this.drainBounded(this.timings.userDrainMs);
        if (this.data && this.data.log.length > 0) {
          throw new Error(`${this.data.log.length} bekleyen işlem henüz aktarılamadı — internet gelince tekrar deneyin`);
        }
      }
      this.manualEpoch += 1;
      await this.refreshing;
      const answer = await this.manualRequest(true, pin);
      this.manualEpoch += 1;
      if (!answer.since) throw new Error('Bulut kipi açmadı — tekrar deneyin');
      log.info('offline manual mode on', { since: answer.since });
      await delay(this.timings.manualSettleMs);
      await this.refreshing;
      this.forceFull = true;
      await this.refresh();
      const data = this.data as HubData | null;
      if (!data) throw new Error('Bu bilgisayar şubenin kesinti merkezi değil');
      if (!data.manual) {
        // Görüntü alınamadı: bulut kipte, merkez birazdan benimser (ya da kesinti kipine geçer).
        this.nudge();
        throw new Error('Kip açıldı ama şubenin verisi henüz alınamadı — birkaç saniye içinde kendiliğinden geçer');
      }
      data.manual.by = answer.by;
      this.persist({ durable: true });
      return answer;
    });
  }

  /**
   * "İnternete dön" (PIN). Bulut kipi kaldırır; bekleyen iş varsa bugünkü dönüş
   * (`draining` → aktarım → `online`), yoksa hemen `online` ve adisyonlar buluttan.
   */
  async manualOff(pin: string): Promise<OfflineManualResponse> {
    if (!this.data) throw new Error('Bu bilgisayar şubenin kesinti merkezi değil');
    return this.manualTask(async () => {
      this.manualEpoch += 1;
      await this.refreshing;
      const answer = await this.manualRequest(false, pin);
      this.manualEpoch += 1;
      const data = this.data as HubData | null;
      if (!data) return answer;
      log.info('offline manual mode off', { pending: data.log.length });
      delete data.manual;
      this.forceFull = true;
      this.setMode(data.log.length > 0 ? 'draining' : 'online');
      this.persist({ durable: true });
      if (data.log.length > 0) void this.drain();
      else void this.refresh();
      return answer;
    });
  }

  /** "Şimdi yükle": bekleyen her şey buluta; elle kip sürer. */
  async uploadNow(): Promise<ManualUploadResult> {
    const data = this.data;
    if (!data) throw new Error('Bu bilgisayar şubenin kesinti merkezi değil');
    if (data.log.length === 0) return { sent: 0, left: 0, rejected: 0 };
    // Sayım gerçek aktarım sonuçlarından: yükleme sırasında gelen yeni işlemler `sent`i bozmaz.
    const ackedBefore = this.ackedTotal;
    const rejectedBefore = this.rejectedTotal;
    await this.drainBounded(this.timings.userDrainMs);
    const left = this.data?.log.length ?? 0;
    if (left > 0 && this.cloudDownSince !== null) {
      throw new Error(`Buluta ulaşılamadı — ${left} işlem bekliyor, internet gelince tekrar deneyin`);
    }
    return { sent: Math.max(0, this.ackedTotal - ackedBefore), left, rejected: this.rejectedTotal - rejectedBefore };
  }

  private async manualTask<T>(task: () => Promise<T>): Promise<T> {
    if (this.manualBusy) throw new Error('Önceki işlem sürüyor — birazdan tekrar deneyin');
    this.manualBusy = true;
    try {
      return await task();
    } finally {
      this.manualBusy = false;
      this.emit('changed');
    }
  }

  /** `POST /agent/offline/manual`. Hata metni bulutun Türkçe iletisi (kısaltılmış). */
  private async manualRequest(on: boolean, pin: string): Promise<OfflineManualResponse> {
    if (typeof pin !== 'string' || !MANUAL_PIN.test(pin)) throw new Error('PIN 4–8 rakam olmalı');
    const data = this.data;
    if (!data) throw new Error('Bu bilgisayar şubenin kesinti merkezi değil');
    const token = this.deps.token(data.hubDeviceId);
    if (!token) throw new Error('Merkez eşleşmesi bulunamadı — ajanı yeniden eşleştirin');
    const fetchImpl = this.deps.fetchImpl ?? fetch;
    let res: Response;
    try {
      res = await fetchImpl(`${this.deps.apiBaseUrl().replace(/\/$/, '')}${API_PREFIX}/agent/offline/manual`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ on, pin }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      // İstek bulutta işlenmiş olabilir (yanıt kaybolduysa): görüntü hemen uzlaşsın.
      this.nudge();
      throw new Error('Buluta ulaşılamadı — durum belirsiz, birkaç saniye sonra pencereye bakın');
    }
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    if (res.ok) {
      const body = ((json as { data?: unknown } | null)?.data ?? json) as Partial<OfflineManualResponse> | null;
      return {
        since: typeof body?.since === 'string' ? body.since : null,
        by: typeof body?.by === 'string' ? body.by.slice(0, 60) : '',
      };
    }
    const message = (json as { error?: { message?: unknown } } | null)?.error?.message;
    const text = typeof message === 'string' && message.length > 0 ? message.slice(0, 200) : null;
    if (res.status === 402) throw new Error('Elle internetsiz kip paketinizde yok (Yönetim → Abonelik)');
    if (res.status >= 500) throw new Error('Bulut şu an yanıt veremedi — birazdan tekrar deneyin');
    throw new Error(text ?? `İstek reddedildi (HTTP ${res.status})`);
  }

  private async call<T>(
    token: string,
    path: string,
    body: unknown,
  ): Promise<{ kind: 'ok'; body: T; serverAt: number | null } | { kind: 'busy' } | { kind: 'network' } | { kind: 'error'; status: number }> {
    const fetchImpl = this.deps.fetchImpl ?? fetch;
    try {
      const res = await fetchImpl(`${this.deps.apiBaseUrl().replace(/\/$/, '')}${API_PREFIX}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
      if (res.status >= 500) return { kind: 'network' };
      if (res.status === 409) return { kind: 'busy' };
      if (!res.ok) return { kind: 'error', status: res.status };
      const json = (await res.json()) as { data?: T } & T;
      // Sunucunun saati (HTTP `Date`) — saat korumasının düzeltmesi için.
      const date = (res.headers as Headers | undefined)?.get?.('date');
      const serverAt = date ? Date.parse(date) : NaN;
      return { kind: 'ok', body: (json.data ?? json) as T, serverAt: Number.isFinite(serverAt) ? serverAt : null };
    } catch {
      return { kind: 'network' };
    }
  }

  // ── İstemciler ────────────────────────────────────────────────────────────

  private async handle(route: HubRoute, claims: OfflineGrantClaims, body: unknown, signal: AbortSignal): Promise<unknown> {
    const data = this.data;
    if (!data) return { error: 'not-hub' };
    const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    switch (route) {
      case '/v1/state':
        return clientView(data, typeof input.known === 'string' ? input.known : null);
      case '/v1/poll':
        return this.poll(typeof input.since === 'number' ? input.since : -1, signal);
      case '/v1/bill': {
        if (typeof input.orderRef !== 'string') return { error: 'invalid' };
        const ticket = billTicket(data, input.orderRef, claims.name, new Date(this.now()));
        if (!ticket) return { error: 'not-found' };
        // Kapanışın kendiliğinden fişi; eski istemci alanı göndermez (kendisi süzer).
        if (input.auto === true) ticket.auto = true;
        this.print(ticket);
        return { ok: true };
      }
      case '/v1/ops':
        return this.acceptOps(claims, input.ops);
      case '/v1/login':
        return this.pinLogin(claims, input.pin);
    }
  }

  /**
   * KESİNTİDE PIN GİRİŞİ (kullanıcı kararı 06.12.2026, "Ajanla PIN girişi").
   * Oturumu kapalı cihaz biletiyle gelir (`claims` = bilet; kişi yok). PIN
   * görüntüdeki doğrulayıcılarla karşılaştırılır; doğruysa merkez o kişiye
   * izin İMZALAR — bulutun verdiği izinle aynı biçim, süre ve yetki (görüntüde
   * bulutun hesapladığı `perms`). Bulut aktarımda kişinin etkinliğini, şube
   * erişimini ve güncel yetkisini yine kendisi denetler.
   *
   * Deneme sınırı: bilet başına `OFFLINE_PIN_MAX_FAILURES` hata → kilit; merkez
   * genelinde pencere başına `OFFLINE_PIN_GLOBAL_MAX` hata → PIN girişi kapanır.
   * Yalnız bellekte (yeniden başlatma sıfırlar; ajan kendini sık yeniden başlatmaz).
   */
  private pinLogin(ticket: OfflineGrantClaims, raw: unknown): OfflinePinLoginResult {
    const data = this.data;
    const logins = data?.snapshot?.pinLogins ?? [];
    if (!data || logins.length === 0) return { error: 'unavailable' };
    if (typeof raw !== 'string' || !/^\d{4,8}$/.test(raw)) return { error: 'invalid' };
    const now = this.now();
    // 24 saat kuralı PIN girişiyle uzamaz: merkez buluta son ulaştığı andan
    // (`snapshotAt`) 24 saat sonra izin vermez; verdiği izin de o ana kadar.
    const contactAt = data.snapshotAt ? Date.parse(data.snapshotAt) : Number.NaN;
    const offlineUntil = contactAt + OFFLINE_GRANT_TTL_SECONDS * 1000;
    if (!Number.isFinite(offlineUntil) || offlineUntil <= now) return { error: 'expired' };
    const wait = Math.max(this.pinGlobalUntil, this.pinFailures.get(ticket.gid)?.until ?? 0) - now;
    if (wait > 0) return { error: 'locked', retryAfterSec: Math.ceil(wait / 1000) };

    const key = Buffer.from(data.hubKey, 'base64url');
    const verifier = Buffer.from(pinVerifier(pinKey(key), ticket.tid, ticket.bid, raw), 'utf8');
    const match = logins.find((row) => {
      const stored = Buffer.from(row.pin, 'utf8');
      return stored.length === verifier.length && timingSafeEqual(stored, verifier);
    });
    if (!match) return this.pinFailed(ticket.gid, now);
    this.pinFailures.delete(ticket.gid);

    const iat = Math.floor(now / 1000);
    const claims: OfflineGrantClaims = {
      v: 1,
      gid: randomBytes(16).toString('hex'),
      tid: ticket.tid,
      bid: ticket.bid,
      uid: match.uid,
      name: match.name,
      perms: match.perms,
      kv: ticket.kv,
      iat,
      exp: Math.min(iat + OFFLINE_GRANT_TTL_SECONDS, Math.floor(offlineUntil / 1000)),
    };
    log.info('offline pin login', { gid: claims.gid });
    return {
      ok: true,
      grant: {
        token: signGrant(key, claims),
        secret: grantSecret(key, claims.gid).toString('base64url'),
        expiresAt: new Date(claims.exp * 1000).toISOString(),
      },
      user: { id: match.uid, name: match.name, permissions: [...new Set([...match.perms, ...match.screens])] },
    };
  }

  private pinFailed(gid: string, now: number): OfflinePinLoginResult {
    const entry = this.pinFailures.get(gid);
    // Süresi dolmuş kilit sayacı sıfırlar; kilitsiz hatalar birikir.
    const expired = entry !== undefined && entry.until > 0 && entry.until <= now;
    const count = (expired ? 0 : (entry?.count ?? 0)) + 1;
    const locked = count >= OFFLINE_PIN_MAX_FAILURES;
    this.pinFailures.set(gid, { count: locked ? 0 : count, until: locked ? now + OFFLINE_PIN_LOCK_SECONDS * 1000 : 0 });
    if (this.pinFailures.size > 1000) this.pinFailures.clear();
    const window = OFFLINE_PIN_GLOBAL_WINDOW_SECONDS * 1000;
    this.pinGlobal = [...this.pinGlobal.filter((at) => now - at < window), now];
    if (this.pinGlobal.length >= OFFLINE_PIN_GLOBAL_MAX) {
      this.pinGlobalUntil = now + window;
      this.pinGlobal = [];
      log.warn('offline pin login paused: too many failures');
    }
    const wait = Math.max(this.pinGlobalUntil, this.pinFailures.get(gid)?.until ?? 0) - now;
    return wait > 0 ? { error: 'locked', retryAfterSec: Math.ceil(wait / 1000) } : { error: 'pin' };
  }

  private acceptOps(claims: OfflineGrantClaims, raw: unknown): { results: (ApplyResult & { opId: string })[]; seq: number } {
    const data = this.data;
    if (!data) return { results: [], seq: -1 };
    const ops = Array.isArray(raw) ? raw.slice(0, MAX_OPS_PER_REQUEST) : [];
    const key = Buffer.from(data.hubKey, 'base64url');
    const secret = grantSecret(key, claims.gid);
    const now = new Date(this.now());
    const results: (ApplyResult & { opId: string })[] = [];
    try {
      for (const entry of ops) {
        const signed = (entry && typeof entry === 'object' ? entry : null) as SignedOfflineOp | null;
        const op = signed?.op && typeof signed.op === 'object' && !Array.isArray(signed.op) ? signed.op : null;
        const opId = typeof op?.opId === 'string' ? op.opId : 'unknown';
        try {
          // İşlem, zarfı açan izinle imzalanmış olmalı — başka birinin iznini
          // taşıyan işlem kabul edilmez. Bozuk zarf (işlem/imza yok) da imzasız sayılır.
          if (!signed || !op || signed.grant === undefined || typeof signed.mac !== 'string' || !verifyOpMac(secret, op, signed.mac)) {
            results.push({ opId, status: 'rejected', code: 'MAC_INVALID', message: 'İşlem imzası geçersiz', prints: [] });
            continue;
          }
          const result = applyOp(data, { op, grant: signed.grant, mac: signed.mac, seq: 0 }, claims, now);
          // Kişi verisi yok: yalnız işlem türü, sonuç, ret kodu ve fiş sayısı.
          // Ret ve tekrar günlükte görünür ("fiş neden çıkmadı" sorusunun cevabı).
          const outcome = { kind: op.kind, status: result.status, prints: result.prints.length, ...(result.code ? { code: result.code } : {}) };
          if (result.status === 'applied') log.debug('offline op', outcome);
          else log.info('offline op', outcome);
          // Sonuç fişten ÖNCE: durum zaten değişti, fiş kuyruğu yazamasa da işlem
          // "uygulandı" döner ve diske yazılır (aşağıda `finally`). Bir fişin
          // hatası öbür fişleri de durdurmaz.
          results.push({ ...result, opId, prints: [] });
          for (const ticket of result.prints) {
            try {
              this.print(ticket);
            } catch (error) {
              this.unprintable += 1;
              log.warn('offline ticket not queued', {
                station: ticket.station,
                kind: ticket.kind,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        } catch (error) {
          // Tek bozuk kayıt partiyi yarıda bırakmaz: önceki işlemler uygulandı,
          // fişleri basıldı — onlar diske yazılmadan cevap dönmemeli.
          log.warn('offline op failed', { opId, error: error instanceof Error ? error.message : String(error) });
          results.push({ opId, status: 'rejected', code: 'INVALID', message: 'İşlem okunamadı', prints: [] });
        }
      }
    } finally {
      if (results.some((row) => row.status === 'applied')) {
        // Cevaptan ÖNCE diske: garsona "tamam" dediğimiz ve fişi basılan işlem,
        // hemen ardından elektrik gitse de kaybolmamalı.
        this.persist({ durable: true });
        // İnternet varken bir istemci merkeze yazdıysa (kendi bağlantısı kopmuş
        // olabilir) bekletmeden aktar.
        if (data.mode === 'online') this.setMode('draining');
        if (data.mode === 'draining') void this.drain();
      }
    }
    return { results, seq: data.seq };
  }

  private poll(since: number, signal: AbortSignal): Promise<{ seq: number; mode: HubMode; pending: number }> {
    const answer = () => ({ seq: this.data?.seq ?? -1, mode: this.data?.mode ?? 'online', pending: this.data?.log.length ?? 0 });
    if (!this.data || this.data.seq !== since || this.waiters.size >= MAX_WAITERS) return Promise.resolve(answer());
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve(answer());
      };
      const timer = setTimeout(done, this.timings.pollMaxMs);
      timer.unref?.();
      signal.addEventListener('abort', done, { once: true });
      this.waiters.add(done);
    });
  }

  private wake(): void {
    for (const done of [...this.waiters]) done();
  }

  private persist(options: { durable?: boolean } = {}): void {
    if (this.data) {
      this.store.save(this.data);
      if (options.durable) this.store.flush();
    }
    this.wake();
    this.emit('changed');
  }

  // ── Fiş ───────────────────────────────────────────────────────────────────

  /**
   * Sunucuyla aynı yönlendirme (`printing.service.ts` → `printersFor`):
   * yazıcının hazırlık istasyonları bu istasyonu içeriyorsa, ya da liste boş
   * ve istasyon türü uyuyorsa. Yalnızca BU bilgisayardaki eşleşmelere basılır.
   */
  private print(ticket: TicketRequest): void {
    const snapshot = this.data?.snapshot;
    const local = this.deps.pairings().filter((pairing) => pairing.printable);
    const localIds = new Set(local.map((pairing) => pairing.deviceId));
    const prepId =
      ticket.prepStationId ?? snapshot?.prepStations.find((row) => row.station === ticket.station)?.id ?? null;
    let targets = (snapshot?.printers ?? []).filter(
      (printer) =>
        localIds.has(printer.deviceId) &&
        ((prepId !== null && printer.prepStationIds.includes(prepId)) ||
          (printer.prepStationIds.length === 0 && printer.stations.includes(ticket.station))),
    );
    if (ticket.kind === 'BILL') {
      targets = (snapshot?.printers ?? []).filter((printer) => localIds.has(printer.deviceId) && printer.stations.includes('CASHIER'));
      if (ticket.auto) {
        // "Ödeme alınınca hesap fişi" kapalı: şubede hiçbir kasa yazıcısı
        // açık değilse kâğıt yok; bu bilgisayardakilerden yalnız açık olanlar.
        if (!autoBillAllowed(snapshot?.printers ?? [])) return;
        if (targets.length > 0) {
          targets = targets.filter((printer) => printer.autoPrintBill);
          if (targets.length === 0) return;
        }
      }
    }
    const flag = ticket.only;
    if (flag) {
      // "TAŞINDI" / tek ürün iptal fişi: ayarı kapalı yazıcıya gitmez. İstasyonun
      // (bu bilgisayarda olsun olmasın) bütün yazıcılarında ayar kapalıysa kâğıt
      // yok, son çareye de düşmez — çevrimiçinde de basılmaz.
      const stationPrinters = (snapshot?.printers ?? []).filter(
        (printer) =>
          (prepId !== null && printer.prepStationIds.includes(prepId)) ||
          (printer.prepStationIds.length === 0 && printer.stations.includes(ticket.station)),
      );
      if (stationPrinters.length > 0 && stationPrinters.every((printer) => printer[flag] === false)) return;
      if (targets.length > 0) {
        targets = targets.filter((printer) => printer[flag] !== false);
        if (targets.length === 0) return;
      }
    }
    let routes = targets.map((printer) => printer.deviceId);
    if (routes.length === 0) {
      // Son çare: istasyonu taşıyan herhangi bir yerel eşleşme.
      routes = local.filter((pairing) => pairing.stations.includes(ticket.station)).map((pairing) => pairing.deviceId).slice(0, 1);
    }
    if (routes.length === 0) {
      this.unprintable += 1;
      log.warn('offline ticket has no local printer', { station: ticket.station, kind: ticket.kind });
      this.emit('changed');
      return;
    }
    const content: TicketModel = {
      kind: ticket.kind,
      station: ticket.station,
      orderNo: ticket.orderLabel,
      ...(ticket.tableName ? { tableName: ticket.tableName } : {}),
      ...(ticket.waiterName ? { waiterName: ticket.waiterName } : {}),
      createdAt: ticket.at,
      items: ticket.items,
      ...(ticket.totals ? { totals: ticket.totals } : {}),
      ...(ticket.heading ? { heading: ticket.heading } : {}),
      footer: ticket.footer ? `${ticket.footer} · ÇEVRİMDIŞI — internet gelince aktarılır` : 'ÇEVRİMDIŞI — internet gelince aktarılır',
    };
    for (const route of routes) {
      this.deps.enqueue({ jobId: `offline:${randomUUID()}`, station: ticket.station, copies: 1, content, route });
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}

/** Bu bilgisayarın özel IPv4 adresleri — garson telefonları buraya bağlanır. */
export function localAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const entry of list ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const [a, b] = entry.address.split('.').map(Number) as [number, number];
      if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) out.push(entry.address);
    }
  }
  return out.slice(0, 4);
}
