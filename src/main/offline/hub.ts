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
  private draining = false;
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
      key: () => (this.data ? { key: Buffer.from(this.data.hubKey, 'base64url'), branchId: this.data.branchId } : null),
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
    this.clockTimer = setInterval(() => this.advanceClockFloor(this.now()), this.timings.clockTickMs);
    this.clockTimer.unref?.();
    // Ajan kesinti ortasında yeniden başladıysa kaldığı yerden devam: bekleyen
    // işlem varsa önce buluta ulaşılıp ulaşılamadığı anlaşılsın.
    if (this.data && this.data.log.length > 0 && this.data.mode === 'online') this.data.mode = 'offline';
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
    };
  }

  /** Test ve teşhis için: dinlenen port. */
  port(): number | null {
    return this.server.address();
  }

  // ── Bulut ─────────────────────────────────────────────────────────────────

  private ping(): OfflineHubPing | null {
    if (!this.data) return null;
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
        ifNoneMatch: this.data?.hubDeviceId === pairing.deviceId && this.data.log.length === 0 ? this.data.snapshot?.snapshotId : undefined,
      });
      if (result.kind === 'network') {
        this.cloudFail();
        return;
      }
      anyAnswer = true;
      this.cloudOk();
      if (result.kind !== 'ok' || !result.body.hub || !result.body.hubKey || result.body.keyVersion === undefined) continue;

      const body = result.body;
      const snapshot = body.snapshot;
      const branchId = snapshot?.branch.id ?? this.data?.branchId;
      if (!branchId) continue;
      if (!this.data || this.data.branchId !== branchId || this.data.hubDeviceId !== pairing.deviceId) {
        if (this.data && this.data.log.length > 0) log.warn('offline hub changed with pending ops', { pending: this.data.log.length });
        this.data = emptyHubData({ branchId, hubKey: body.hubKey!, keyVersion: body.keyVersion!, hubDeviceId: pairing.deviceId });
      }
      this.data.hubKey = body.hubKey!;
      this.data.keyVersion = body.keyVersion!;
      if (snapshot) acceptSnapshot(this.data, snapshot, new Date(this.now()));
      else this.data.snapshotAt = new Date(this.now()).toISOString();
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
    log.info('offline hub role dropped', { reason, pending: this.data.log.length });
    this.data = null;
    this.store.wipe();
    this.wake();
    this.emit('changed');
  }

  private cloudOk(): void {
    this.cloudDownSince = null;
    if (this.offlineTimer) clearTimeout(this.offlineTimer);
    this.offlineTimer = null;
    if (this.probeTimer) clearInterval(this.probeTimer);
    this.probeTimer = null;
    if (!this.data) return;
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

  /** Günlüğü sırayla aktar; yeni işlem gelirse kuyruğun sonuna eklenir. */
  private async drain(): Promise<void> {
    if (this.draining || !this.data) return;
    this.draining = true;
    try {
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
          this.cloudFail();
          return;
        }
        if (result.kind === 'busy') {
          await delay(this.timings.busyRetryMs);
          continue;
        }
        if (result.kind !== 'ok') {
          log.warn('offline sync refused', { status: result.status });
          await delay(this.timings.errorRetryMs);
          if (result.status === 403) return void (await this.refresh());
          continue;
        }
        const outcome = acknowledge(data, result.body.results, new Date(this.now()));
        log.info('offline sync batch', { sent: batch.length, ...outcome, left: data.log.length });
        data.seq += 1;
        this.persist({ durable: true });
      }
      if (this.data && this.data.log.length === 0) {
        this.setMode('online');
        // Bulut artık doğru: adisyonları oradan tazele.
        await this.refresh();
      }
    } finally {
      this.draining = false;
    }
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
