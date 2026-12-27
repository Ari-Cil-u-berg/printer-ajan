import { offlineLines, type OfflineBuiltLine, type OfflineLineProduct } from './offline-lines';
import {
  defaultPackageFeeOption,
  moneyToMinor,
  packageFeeTarget,
  type PackageFeeOption,
  type PackageFeeSettings,
} from './package-fee';
import {
  OFFLINE_CLOCK_SKEW_MS,
  OFFLINE_FEATURES,
  offlineOpFeatures,
  validateOfflineOp,
  type OfflineFeature,
  type OfflineGrantClaims,
  type OfflineOp,
  type OfflineOpItem,
  type OfflineOrder,
  type OfflineOrderItem,
  type OfflinePermission,
  type OfflinePrinterRoute,
  type OfflineSnapshot,
  type OfflineStation,
  type SignedOfflineOp,
} from './protocol';

/**
 * YEREL MERKEZİN DURUMU — saf mantık, dosya/ağ yok.
 *
 * İnternet varken buradaki adisyonlar buluttan gelen anlık görüntünün
 * aynısıdır. Kesintide tek doğru kaynak burası: her işlem SIRAYLA uygulanır,
 * böylece iki garson aynı masaya yazsa da çakışma olmaz. Kurallar sunucudakiyle
 * aynı (yetki, fiyat, eşik üstü iptal, ödenmiş ürün, fazla tahsilat) — merkez
 * kabul ettiği bir işlemi sunucu da kabul etmeli; etmezse (kesintide yetkisi
 * alınmış gibi) işlem "işlenemeyen" olarak kalır ve sahibe bildirilir.
 *
 * Her işlem ÖNCE bütün kuralları denetler, SONRA yazar: reddedilen işlem
 * durumu yarım değiştirmiş olmaz.
 *
 * İNDİRİM. `discountTotal` ikram DIŞI indirimdir; ikram satırın `comped`
 * işaretiyle düşer (ekranlar kalanı böyle hesaplıyor: ikramsız brüt − indirim
 * − ödenen). İkram/geri alma `discountTotal`'a dokunmaz.
 *
 * Bulut indirimi satır satır tutar ve her hesapta `min(Σ indirim, toplam)` ile
 * kırpar (`sumOrder`); satır iptali/taşıma indirimi SİLMEZ — sepete ürün
 * eklenince indirim geri gelir. Merkez de `discountTotal`'ı ham tutar,
 * kırpmayı hesapta yapar (`discountKurus`). Kalıcı kırpma yalnız ödenmiş
 * adisyonda iptalde: bulutun `fitDiscountsToPaid`'i gibi.
 */

/** Sunucudaki `REQUIRED` ile aynı (apps/api/src/offline/offline-sync.service.ts). */
const REQUIRED: Record<OfflineOp['kind'], readonly OfflinePermission[]> = {
  OPEN_TABLE: ['order:create'],
  OPEN_TAKEAWAY: ['order:create'],
  ADD_ITEMS: ['order:create'],
  CANCEL_ITEM: ['order:cancel'],
  CANCEL_ORDER: ['order:cancel'],
  COMP_ITEM: ['order:update', 'order:comp'],
  PAY: ['payment:collect'],
  // v2 (`ORDER_OPS`) — çevrimiçi uçların yetkileri.
  TRANSFER: ['order:transfer'],
  MOVE_ITEMS: ['order:transfer'],
  SERVE_ITEMS: ['item:update-status'],
  SET_GUESTS: ['order:create'],
  REQUEST_BILL: ['order:request-bill'],
  FIRE: ['order:create'],
  UNCOMP_ITEM: ['order:comp'],
  // Bedelsiz kapat çevrimiçinde ödeme almakla aynı yetki (`payments.controller.ts` settle-zero).
  SETTLE_ZERO: ['payment:collect'],
};

/** `packages/types` → `COMP_REASONS`. */
const COMP_REASONS = ['CHEF', 'GUEST_SATISFACTION', 'WAIT_APOLOGY', 'LOYAL_GUEST', 'STAFF', 'OTHER'] as const;

const SENT: ReadonlySet<OfflineOrderItem['status']> = new Set(['PRINTED', 'READY', 'SERVED']);
/** Çevrimiçi `GUEST_COUNT_MAX`. */
const GUEST_COUNT_MAX = 99;
/** Kapanan adisyon bu kadar süre "son kapananlar"da görünür. */
const CLOSED_VISIBLE_MS = 3 * 60 * 60 * 1000;
/** Tekrar korumasında hatırlanan işlem sayısı (kesinti boyunca yeter). */
const SEEN_MAX = 10_000;
const REJECTED_MAX = 500;

export type HubMode = 'online' | 'offline' | 'draining';

export interface HubData {
  v: 1;
  branchId: string;
  /** Merkez anahtarı (b64url) ve sürümü — buluttan gelir. */
  hubKey: string;
  keyVersion: number;
  hubDeviceId: string;
  snapshot: OfflineSnapshot | null;
  snapshotAt: string | null;
  /** Açık (ve yakın zamanda kapanmış) adisyonlar — ekranların gördüğü. */
  orders: (OfflineOrder & { closedAt?: string })[];
  /** Buluta gönderilmeyi bekleyen işlemler, sırayla. */
  log: SignedOfflineOp[];
  /** Bulutun reddettiği işlemler — ajan ekranında ve sahibe bildirimde. */
  rejected: { op: SignedOfflineOp; code: string; message: string; at: string }[];
  seen: string[];
  seq: number;
  /** Ç-numarası: iş günü başına sıfırlanır. */
  offlineDay: string;
  offlineNo: number;
  mode: HubMode;
  /**
   * Saat koruması (v0.3.35): merkezin gördüğü en ileri saat (ms). Bilgisayarın
   * saati bunun gerisine alınırsa merkez işlem almaz — izinlerin 24 saatlik
   * süresi saat geri alınarak uzatılamasın. Eski dosyada yok (0 sayılır).
   */
  clockFloor?: number;
  /**
   * Elle internetsiz kip (06.12.2026, backend `docs/CEVRIMDISI-CALISMA.md` §17):
   * şube BİLEREK yerel çalışıyor — bulut yanıt verse de mod `offline` kalır,
   * görüntü tazelenir ama adisyonlar buluttan değiştirilmez. `by`: açanın kısa
   * adı (ajan penceresi). Eski dosyada yok (kip kapalı).
   */
  manual?: { since: string; by?: string };
}

export interface TicketRequest {
  kind: 'ORDER' | 'CANCELLATION' | 'BILL';
  station: OfflineStation;
  prepStationId: string | null;
  orderLabel: string;
  tableName?: string;
  waiterName?: string;
  at: string;
  items: { qty: number; name: string; note?: string; price?: string }[];
  totals?: { label: string; value: string }[];
  openDrawer?: boolean;
  /** v2: türün başlığı yerine ("*** TAŞINDI ***"). */
  heading?: string;
  /** v2: fişin alt satırı ("Önceki masa: Masa 4"). */
  footer?: string;
  /**
   * v2: yalnız bu ayarı kapalı OLMAYAN yazıcılara (çevrimiçi
   * `printItemMoves` / `printItemCancels`, varsayılan açık).
   */
  only?: 'printItemMoves' | 'printItemCancels';
  /**
   * Kapanışın kendiliğinden hesap fişi (FİŞ düğmesi değil): kasa yazıcısının
   * "ödeme alınınca hesap fişi" ayarı kapalıysa basılmaz (`autoBillAllowed`).
   */
  auto?: boolean;
}

export interface ApplyResult {
  status: 'applied' | 'duplicate' | 'rejected';
  code?: string;
  message?: string;
  orderId?: string;
  prints: TicketRequest[];
}

export function emptyHubData(input: { branchId: string; hubKey: string; keyVersion: number; hubDeviceId: string }): HubData {
  return {
    v: 1,
    ...input,
    snapshot: null,
    snapshotAt: null,
    orders: [],
    log: [],
    rejected: [],
    seen: [],
    seq: 0,
    offlineDay: '',
    offlineNo: 0,
    mode: 'online',
  };
}

/**
 * Mutfak notu: set menünün adı + kalemin notu ("3'lü Menü · az pişmiş").
 * Bulut `printing/kitchen-note.ts` ile aynı — istasyon fişi yemeğin hangi
 * menüden geldiğini gösterir (sipariş, iptal ve taşındı fişleri).
 */
export function kitchenNote(setMenuName: string | null | undefined, note: string | null | undefined): string | null {
  const parts = [setMenuName, note].filter((part): part is string => Boolean(part && part.trim()));
  return parts.length > 0 ? parts.join(' · ') : null;
}

// ── Para (kuruş, tam sayı — kayan nokta yok) ─────────────────────────────────

export function toKurus(value: string): number {
  const [whole = '0', frac = ''] = value.split('.');
  return Number(whole) * 100 + Number((frac + '00').slice(0, 2));
}

export function fromKurus(value: number): string {
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(Math.round(value));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** İptal ve ikram dışı satırların brütü (kuruş). */
function grossKurus(items: readonly OfflineOrderItem[]): number {
  return items
    .filter((item) => item.status !== 'CANCELLED' && !item.comped)
    .reduce((sum, item) => sum + toKurus(item.unitPrice) * item.qty, 0);
}

/** Geçerli indirim: ham indirim brütü aşamaz (bulut `sumOrder` → `min(Σ, toplam)`). */
export function discountKurus(order: Pick<OfflineOrder, 'items' | 'discountTotal'>): number {
  return Math.min(toKurus(order.discountTotal), Math.max(0, grossKurus(order.items)));
}

/** Ödenecek kalan: iptal ve ikram dışı satırlar − (kırpılmış) indirim − ödenen. */
export function remainingKurus(order: OfflineOrder): number {
  return grossKurus(order.items) - discountKurus(order) - toKurus(order.paidTotal);
}

/** Fişteki ad: bulut numarası ya da Ç-12. */
export function orderLabel(order: OfflineOrder): string {
  if (order.orderNo !== null) return String(order.orderNo);
  return order.offlineNo !== null ? `Ç-${order.offlineNo}` : 'Ç';
}

/**
 * Merkezin açtığı yetenekler: kendi bildikleri ∩ bulutun anlık görüntüde
 * söyledikleri. Görüntüde `features` yoksa (eski bulut) boş — yalnız v1.
 */
export function hubFeatures(snapshot: OfflineSnapshot | null): OfflineFeature[] {
  const cloud = snapshot?.features ?? [];
  return OFFLINE_FEATURES.filter((feature) => cloud.includes(feature));
}

// ── Paket ücreti (`PACKAGE_FEE`) ────────────────────────────────────────────
//
// Çevrimiçi `OrdersService.syncPackageFee` ile AYNI saf kural (`packageFeeTarget`,
// `package-fee.ts`): ücret satırı adisyonun ürünlerinden hesaplanır. Ürün eklenince
// ve iptal edilince yeniden bakılır; ikram tetiklemez. Ayar anlık görüntüde yoksa
// (ücret kapalı / paket hakkı yok / eski bulut) merkez ücrete HİÇ dokunmaz.

const isFeeLine = (item: Pick<OfflineOrderItem, 'fee'>): boolean => item.fee === 'PACKAGE';

/**
 * Merkezin açtığı ücret satırının kimliği: adisyon kimliğinden türer (rastgele
 * yok — saf mantık) ve geçerli bir `local:` kimliği biçimindedir (işlem şekli
 * doğrulaması "ücret satırı" hatasına varmadan önce takılmasın).
 */
export function feeLineId(orderRef: string): string {
  const uuid = orderRef.replace(/^local:/, '');
  return `local:fee00000${uuid.slice(8)}`;
}

interface FeePlan {
  /** Ücret satırı olması gereken adet (`0` = satır yok). */
  qty: number;
  /** Mevcut ücret satırı (iptal edilmemiş). */
  line: OfflineOrderItem | null;
  option: PackageFeeOption | null;
  /** Satırın birim ücreti, kuruş: mevcut satırda donmuş tutar, yeni satırda seçeneğinki. */
  unitKurus: number;
}

/** Ücret yeniden hesabının planı; yazmaz. `null` = ücret konusu yok / ayar yok. */
function planFee(order: OfflineOrder, items: readonly OfflineOrderItem[], settings: PackageFeeSettings | undefined): FeePlan | null {
  if (!settings) return null;
  const line = items.find((item) => isFeeLine(item) && item.status !== 'CANCELLED') ?? null;
  if (order.packageFee === undefined && !line) return null;
  const target = packageFeeTarget(
    settings,
    order.packageFee !== undefined && order.channel === 'TAKEAWAY',
    order.packageFee?.optionId ?? null,
    items.map((item) => ({
      qty: item.qty,
      unitPrice: item.unitPrice,
      setMenuId: item.setMenuId ?? null,
      fee: isFeeLine(item),
      cancelled: item.status === 'CANCELLED',
      comped: item.comped,
    })),
    line?.paidQty ?? 0,
  );
  // Çevrimiçi: satır yoksa yalnız seçenek VAR ve adet > 0 iken yaratılır.
  const create = line === null && target.option !== null && target.wanted > 0;
  return {
    qty: line !== null || create ? target.qty : 0,
    line,
    option: target.option,
    unitKurus: line ? toKurus(line.unitPrice) : target.option ? (moneyToMinor(target.option.amount) ?? 0) : 0,
  };
}

/** Planın sonunda adisyona eklediği ücret (kuruş). */
const feeKurusOf = (plan: FeePlan | null): number => (plan ? plan.qty * plan.unitKurus : 0);

/** Planı uygular: satırı yaratır (işlemin saatiyle), adedini günceller ya da kaldırır. */
function applyFee(order: OfflineOrder, plan: FeePlan | null, at: string): void {
  if (!plan) return;
  if (plan.line === null) {
    if (plan.qty > 0 && plan.option) {
      order.items.push({
        id: feeLineId(order.id),
        productId: null,
        name: plan.option.label,
        qty: plan.qty,
        unitPrice: fromKurus(plan.unitKurus),
        station: 'CASHIER',
        prepStationId: null,
        note: null,
        // SERVED doğar: mutfak/bar fişi ve ekranı yok (çevrimiçi `syncPackageFee`).
        status: 'SERVED',
        comped: false,
        paidQty: 0,
        offline: true,
        at,
        fee: 'PACKAGE',
      });
    }
    return;
  }
  if (plan.qty === plan.line.qty) return;
  if (plan.qty === 0) order.items = order.items.filter((item) => item !== plan.line);
  else plan.line.qty = plan.qty;
}

const FEE_LINE_MESSAGE = 'Paket ücreti satırı buradan değiştirilemez — ücret ürünlere göre kendiliğinden hesaplanır';

// ── Anlık görüntü ───────────────────────────────────────────────────────────

/**
 * Yeni anlık görüntü geldi. Bekleyen işlem YOKSA adisyonlar buluttakiyle
 * değiştirilir (bulut doğru). Bekleyen işlem varsa (kesinti ya da aktarım
 * sürüyor) yerel adisyonlara dokunulmaz — onlar buluttan daha yeni.
 */
/**
 * `keepOrders`: elle kipte adisyonların tek kaynağı merkez — görüntü (menü,
 * masalar, personel) tazelenir, adisyonlar yerinde kalır (bulut kipte o
 * şubenin masa/al götür adisyonuna yazmıyor; aktarılanlar zaten burada).
 */
export function acceptSnapshot(data: HubData, snapshot: OfflineSnapshot, now: Date, options: { keepOrders?: boolean } = {}): void {
  data.snapshot = snapshot;
  data.snapshotAt = now.toISOString();
  if (data.log.length === 0 && !options.keepOrders) {
    // Derin kopya: kesintideki satır ve ödeme eklemeleri görüntünün kendisini değiştirmesin.
    data.orders = snapshot.openOrders.map((order) => ({
      ...order,
      items: order.items.map((item) => ({ ...item })),
      ...(order.payments ? { payments: order.payments.map((payment) => ({ ...payment })) } : {}),
    }));
  }
  data.seq += 1;
}

// ── İşlem uygulama ──────────────────────────────────────────────────────────

/**
 * Satır hesabının (`offlineLines`) çıktısı → adisyon satırı. Durum çağıran yerde.
 * `at`: işlemin saati — kasada kalem saati ve bekleme sayacı; bulut da aktarımda
 * satırı bu saatle yazar (`OrderItem.createdAt`).
 */
function toOrderItem(line: OfflineBuiltLine, at: string): OfflineOrderItem {
  return {
    id: line.itemRef,
    productId: line.productId,
    name: line.name,
    qty: line.qty,
    unitPrice: line.unitPrice,
    station: line.station,
    prepStationId: line.prepStationId,
    note: line.note,
    status: 'PENDING',
    comped: false,
    paidQty: 0,
    offline: true,
    at,
    ...(line.held ? { held: true } : {}),
    ...(line.portion !== null ? { portion: line.portion } : {}),
    ...(line.setMenu ? { setMenuId: line.setMenu.id, setMenuName: line.setMenu.name } : {}),
  };
}

export function applyOp(data: HubData, signed: SignedOfflineOp, claims: OfflineGrantClaims, now: Date): ApplyResult {
  const reject = (code: string, message: string, orderId?: string): ApplyResult => ({
    status: 'rejected',
    code,
    message,
    prints: [],
    ...(orderId ? { orderId } : {}),
  });
  const duplicate = (orderId: string): ApplyResult => ({ status: 'duplicate', prints: [], orderId });

  const shape = validateOfflineOp(signed.op);
  if (shape) return reject('INVALID', shape);
  const op = signed.op;
  if (data.seen.includes(op.opId)) return { status: 'duplicate', prints: [] };
  if (!data.snapshot) return reject('NO_SNAPSHOT', 'Merkez henüz şubenin verisini almadı');
  if (op.by !== claims.uid) return reject('GRANT_MISMATCH', 'İşlemi yapan kişi izindeki kişi değil');
  // Bulutla aynı saat kuralı (`offline-sync.service.ts`): burada kabul edilip
  // aktarımda reddedilen iş kaybolmuş görünürdü.
  const atMs = Date.parse(op.at);
  if (atMs > now.getTime() + OFFLINE_CLOCK_SKEW_MS) return reject('CLOCK', 'İşlem zamanı gelecekte — cihazın saatini kontrol edin');
  if (atMs > claims.exp * 1000 || atMs < claims.iat * 1000 - OFFLINE_CLOCK_SKEW_MS) {
    return reject('GRANT_EXPIRED', 'İşlem iznin geçerli olduğu süre dışında yapılmış');
  }
  // v2: bulutun ya da bu merkezin tanımadığı işlem kesintide kabul edilmez —
  // kabul edilseydi aktarımda reddedilir, yapılan iş kaybolurdu.
  const active = hubFeatures(data.snapshot);
  if (offlineOpFeatures(op).some((feature) => !active.includes(feature))) {
    return reject('UNSUPPORTED', 'Bu işlem internet yokken yapılamıyor; bağlantı gelince tekrar deneyin');
  }
  for (const permission of REQUIRED[op.kind]) {
    if (!claims.perms.includes(permission)) return reject('FORBIDDEN', 'Bu işlem için yetkiniz yok');
  }
  const snapshot = data.snapshot;
  const at = op.at;
  const prints: TicketRequest[] = [];
  let offlineNo: number | undefined;
  /**
   * Ücret damgası (`SignedOfflineOp.feeSnapshotId`): ayakta satışta ücreti
   * yeniden hesaplayan işlem bu görüntünün ayarıyla hesapladı — bulut da onunla
   * hesaplar (aktarım sırasında yeni görüntü gelse ya da şube ayarı değişse de).
   */
  let feeSnapshotId: string | undefined;
  /** Sessiz ayakta satışa varsayılan ücret kondu (`SignedOfflineOp.feeDefault`). */
  let feeDefault = false;
  /** Sonucun gösterdiği adisyon (taşımada hedef). */
  let resultOrderId = 'orderRef' in op ? op.orderRef : undefined;

  const findOrder = (ref: string) => data.orders.find((order) => order.id === ref);
  const openAt = (tableId: string) => data.orders.find((order) => order.tableId === tableId && order.status === 'OPEN');
  const tableName = (tableId: string | null) => snapshot.tables.find((table) => table.id === tableId)?.name;
  const feeSettings = snapshot.packageFee;
  const productOf = (id: string) => snapshot.products.find((product) => product.id === id);
  const itemIdTaken = (id: string) => data.orders.some((order) => order.items.some((item) => item.id === id));

  let productMap: Map<string, OfflineLineProduct> | null = null;
  /** Satırları çevrimiçi kuralla kur (`offlineLines`: porsiyon, seçenek, set menü, kanal fiyatı). */
  const buildLines = (items: readonly OfflineOpItem[], channel: OfflineOrder['channel'], checkAvailable = true) => {
    productMap ??= new Map(snapshot.products.map((product) => [product.id, product]));
    const built = offlineLines({
      items,
      channel,
      products: productMap,
      pricing: snapshot.pricing,
      prepStations: snapshot.prepStations,
      checkPrice: true,
      checkAvailable,
    });
    if (!built.ok) return { error: reject(built.code, built.message), code: built.code } as const;
    const lines = built.lines.map((line) => toOrderItem(line, at));
    if (lines.some((line) => itemIdTaken(line.id))) {
      return { error: reject('INVALID', 'Satır kimliği zaten kullanılmış'), code: 'INVALID' } as const;
    }
    // Set menünün `itemRef`'i yemeklerin ortak `setMenuId`'si: daha önce kullanılmış
    // bir menü kimliği kabul edilmez — yoksa bir yemeğin iptali öbür menüyü de iptal eder.
    const menuIds = new Set(lines.flatMap((line) => (line.setMenuId ? [line.setMenuId] : [])));
    if (menuIds.size > 0 && data.orders.some((order) => order.items.some((item) => typeof item.setMenuId === 'string' && menuIds.has(item.setMenuId)))) {
      return { error: reject('INVALID', 'Set menü kimliği zaten kullanılmış'), code: 'INVALID' } as const;
    }
    return { lines } as const;
  };

  const ticketsFor = (
    order: OfflineOrder,
    kind: 'ORDER' | 'CANCELLATION',
    lines: readonly OfflineOrderItem[],
    extra: Pick<TicketRequest, 'heading' | 'footer' | 'only'> = {},
  ) => {
    const groups = new Map<string, TicketRequest>();
    const table = tableName(order.tableId);
    for (const line of lines) {
      const key = `${line.station}:${line.prepStationId ?? ''}`;
      const group =
        groups.get(key) ??
        ({
          kind,
          station: line.station,
          prepStationId: line.prepStationId,
          orderLabel: orderLabel(order),
          ...(table ? { tableName: table } : {}),
          waiterName: claims.name,
          at,
          items: [],
          ...extra,
        } satisfies TicketRequest);
      const note = kitchenNote(line.setMenuName, line.note);
      group.items.push({ qty: line.qty, name: line.name, ...(note ? { note } : {}) });
      groups.set(key, group);
    }
    prints.push(...groups.values());
  };

  /**
   * "TAŞINDI" fişi (`printing.queueMoveTickets`): yalnız mutfağa gitmiş ama
   * servis edilmemiş satırlar, yalnız `printItemMoves` kapalı olmayan yazıcılara.
   */
  const moveTickets = (target: OfflineOrder, lines: readonly OfflineOrderItem[], fromTable: string | null) => {
    const live = lines.filter((line) => line.status === 'PRINTED' || line.status === 'READY');
    if (live.length === 0) return;
    ticketsFor(target, 'ORDER', live, {
      heading: '*** TAŞINDI ***',
      footer: fromTable ? `Önceki masa: ${fromTable}` : 'Masa değişti',
      only: 'printItemMoves',
    });
  };

  const sentValueKurus = (lines: readonly OfflineOrderItem[]) =>
    lines.filter((line) => SENT.has(line.status)).reduce((sum, line) => sum + toKurus(line.unitPrice) * line.qty, 0);

  const needsVoidApproval = (lines: readonly OfflineOrderItem[]): boolean => {
    const rule = snapshot.branch.voidApproval;
    if (!rule?.enabled) return false;
    const value = sentValueKurus(lines);
    if (value <= 0 || value < toKurus(rule.threshold)) return false;
    return !claims.perms.includes('item-void:approve');
  };

  /** Masa taşıma kuralları (`OrdersService.transfer`) — yazmadan önce. */
  const transferBlocked = (source: OfflineOrder, tableId: string): ApplyResult | null => {
    if (source.status !== 'OPEN') return reject('ORDER_CLOSED', 'Yalnızca açık adisyonlar taşınabilir', source.id);
    if (source.channel !== 'DINE_IN') return reject('INVALID', 'Ayakta satış bir masaya taşınamaz', source.id);
    if (source.ownerTab) return reject('OWNER_TAB', 'Patron hesabı başka masaya taşınamaz', source.id);
    if (source.tableId === tableId) return reject('INVALID', 'Adisyon zaten bu masada', source.id);
    const table = snapshot.tables.find((row) => row.id === tableId);
    if (!table) return reject('TABLE_NOT_FOUND', 'Hedef masa bulunamadı', source.id);
    if (openAt(tableId)?.ownerTab || table.ownerTab) {
      return reject('OWNER_TAB', 'Patron hesabına adisyon taşınamaz — ürünleri tek tek patron hesabına alın', source.id);
    }
    // Kaporalı adisyon dolu masaya BİRLEŞTİRİLMEZ: kaynak kapanır, kapora onda
    // kalır ve hedef bedelsiz kapanabilir (`SETTLE_ZERO` yalnız kendi kaporasına
    // bakar). Kaporayı bulut düşer; internet gelince birleştirilir. Boş masaya
    // taşıma serbest — kapora adisyonla gider.
    if (openAt(tableId) && source.pendingDeposit !== undefined && toKurus(source.pendingDeposit) > 0) {
      return reject('DEPOSIT', 'Bu adisyonda kapora var — dolu masaya internet gelince birleştirin', source.id);
    }
    return null;
  };

  /**
   * Masa taşıma: hedef boşsa adisyon masasını değiştirir; doluysa BİRLEŞTİRİR —
   * hedefteki adisyon kalır, satırlar ve ödeme ona geçer, kaynak kapanır
   * (`mergedInto`). Kişi sayısı toplanır (en çok 99), "hesap istendi" korunur.
   */
  const transferOrder = (source: OfflineOrder & { closedAt?: string }, tableId: string): OfflineOrder => {
    const existing = openAt(tableId);
    if (!existing) {
      source.tableId = tableId;
      return source;
    }
    existing.items.push(...source.items);
    existing.paidTotal = fromKurus(toKurus(existing.paidTotal) + toKurus(source.paidTotal));
    // Ödeme satırları da hedefe geçer (bulutta da ödemeler birleşen adisyona taşınır).
    if (source.payments?.length) existing.payments = [...(existing.payments ?? []), ...source.payments];
    delete source.payments;
    // Ham toplam (bulutta indirim satırları hedefe geçer, `sumOrder` kırpar).
    // KAMPANYA farkı: bulut birleştirmede kampanya indirimini silip yeni sepete
    // göre yeniden hesaplar; görüntüde kampanya payı ayrı olmadığından merkez
    // bunu yapamaz. Fark aktarımda tahsilat fazlası (EXCESS) olarak görünür.
    existing.discountTotal = fromKurus(toKurus(existing.discountTotal) + toKurus(source.discountTotal));
    existing.guestCount =
      source.guestCount === null && existing.guestCount === null
        ? null
        : Math.min((source.guestCount ?? 0) + (existing.guestCount ?? 0), GUEST_COUNT_MAX);
    if (source.billRequested) existing.billRequested = true;
    source.items = [];
    source.paidTotal = '0.00';
    source.discountTotal = '0.00';
    delete source.billRequested;
    source.status = 'CLOSED';
    source.mergedInto = existing.id;
    source.closedAt = at;
    return existing;
  };

  switch (op.kind) {
    case 'OPEN_TABLE': {
      if (findOrder(op.orderRef)) return duplicate(op.orderRef);
      if (!snapshot.tables.some((table) => table.id === op.tableId)) return reject('TABLE_NOT_FOUND', 'Masa bulunamadı');
      const open = openAt(op.tableId);
      // Masa zaten açık: yeni adisyon AÇILMAZ, istemci mevcut adisyona yazar.
      if (open) return reject('TABLE_OPEN', 'Masa zaten açık', open.id);
      offlineNo = nextOfflineNo(data, now);
      data.orders.push({
        id: op.orderRef,
        orderNo: null,
        offlineNo,
        channel: 'DINE_IN',
        tableId: op.tableId,
        waiterId: claims.uid,
        waiterName: claims.name,
        guestCount: op.guestCount ?? null,
        openedAt: at,
        items: [],
        paidTotal: '0.00',
        discountTotal: '0.00',
        status: 'OPEN',
      });
      break;
    }
    case 'OPEN_TAKEAWAY': {
      if (findOrder(op.orderRef)) return duplicate(op.orderRef);
      if (op.snapshotId !== undefined && op.snapshotId !== snapshot.snapshotId) {
        // `ADD_ITEMS` ile aynı: fiyatlar başka bir görüntüden.
        const priced = buildLines(op.items, 'TAKEAWAY', false);
        if (priced.error && (priced.code === 'PRICE_MISMATCH' || priced.code === 'PRODUCT_NOT_FOUND')) {
          return reject('PRICE_MISMATCH', 'Menü güncellendi; ekranı yenileyin');
        }
      }
      const built = buildLines(op.items, 'TAKEAWAY');
      if (built.error) return built.error;
      // Ücret: yalnız VARSAYILAN seçenek (`defaults.counter`), görüntüdeki ayarla.
      // İstemci başka bir şey söylerse (ayar değişmiş, eski ekran) satış başlamaz.
      // Hiç söylemezse (ayarı bilmeyen ekran) yine varsayılan — çevrimiçiyle aynı
      // kural (kullanıcı kararı 06.12.2026); bulut bunu `feeDefault`'tan bilir.
      let feeOptionId: string | null = null;
      if (op.packageFeeOptionId !== undefined) {
        const fallback = feeSettings ? defaultPackageFeeOption(feeSettings, 'counter') : null;
        if (!fallback || fallback.id !== op.packageFeeOptionId) {
          return reject('PRICE_MISMATCH', 'Paket ücreti güncellendi; ekranı yenileyin');
        }
        feeOptionId = fallback.id;
      } else if (feeSettings) {
        const fallback = defaultPackageFeeOption(feeSettings, 'counter');
        if (fallback) {
          feeOptionId = fallback.id;
          feeDefault = true;
        }
      }
      offlineNo = nextOfflineNo(data, now);
      // "Sonra gelsin" satırı PENDING kalır, fişi `FIRE` ile çıkar.
      const lines = built.lines.map((line) => (line.held ? line : { ...line, status: 'PRINTED' as const }));
      const order: OfflineOrder = {
        id: op.orderRef,
        orderNo: null,
        offlineNo,
        channel: 'TAKEAWAY',
        tableId: null,
        waiterId: claims.uid,
        waiterName: claims.name,
        guestCount: null,
        openedAt: at,
        items: lines,
        paidTotal: '0.00',
        discountTotal: '0.00',
        status: 'OPEN',
        ...(feeOptionId !== null ? { packageFee: { optionId: feeOptionId } } : {}),
      };
      data.orders.push(order);
      ticketsFor(order, 'ORDER', lines.filter((line) => !line.held));
      applyFee(order, planFee(order, order.items, feeSettings), at);
      feeSnapshotId = snapshot.snapshotId;
      break;
    }
    case 'ADD_ITEMS': {
      const order = findOrder(op.orderRef);
      if (!order) return reject('ORDER_NOT_FOUND', 'Adisyon bulunamadı');
      if (order.status !== 'OPEN') return reject('ORDER_CLOSED', 'Adisyon kapanmış', order.id);
      if (op.snapshotId !== snapshot.snapshotId) {
        // Fiyatlar başka bir görüntüden: istemci eski menüyle çalışıyor.
        const priced = buildLines(op.items, order.channel, false);
        if (priced.error && (priced.code === 'PRICE_MISMATCH' || priced.code === 'PRODUCT_NOT_FOUND')) {
          return reject('PRICE_MISMATCH', 'Menü güncellendi; ekranı yenileyin');
        }
      }
      const built = buildLines(op.items, order.channel);
      if (built.error) return built.error;
      const lines = built.lines.map((line) => (op.sent && !line.held ? { ...line, status: 'PRINTED' as const } : line));
      order.items.push(...lines);
      if (op.sent) ticketsFor(order, 'ORDER', lines.filter((line) => !line.held));
      applyFee(order, planFee(order, order.items, feeSettings), at);
      if (order.channel === 'TAKEAWAY') feeSnapshotId = snapshot.snapshotId;
      break;
    }
    case 'CANCEL_ITEM': {
      const order = findOrder(op.orderRef);
      if (!order) return reject('ORDER_NOT_FOUND', 'Adisyon bulunamadı');
      if (order.status !== 'OPEN') return reject('ORDER_CLOSED', 'Adisyon kapanmış', order.id);
      const item = order.items.find((line) => line.id === op.itemRef);
      if (!item) return reject('ITEM_NOT_FOUND', 'Ürün bulunamadı', order.id);
      if (isFeeLine(item)) return reject('FEE_LINE', FEE_LINE_MESSAGE, order.id);
      if (item.status === 'CANCELLED') return duplicate(order.id);
      // Set menüde menünün bütün satırları birlikte (çevrimiçi `cancelItem`).
      const targets = item.setMenuId
        ? order.items.filter((line) => line.setMenuId === item.setMenuId && line.status !== 'CANCELLED')
        : [item];
      if (targets.some((line) => line.paidQty > 0)) return reject('PAID', 'Ödenmiş ürün iptal edilemez', order.id);
      // Ödenmiş adisyon (bulut `fitDiscountsToPaid` + `assertVoidKeepsPaidCovered`):
      // indirim, kalanı alınan paranın altına indirdiği kadar KALICI düşer; kalan
      // ürünler alınanı karşılamıyorsa iptal yok.
      const paid = toKurus(order.paidTotal);
      let trimmedDiscount: number | null = null;
      // Çevrimiçi sıra: iptal → ücret yeniden hesabı → "ödenen hâlâ karşılanıyor mu".
      // Kalan tutar ücretin yeni haliyle ölçülür (ödenen adet tabanı dahil).
      const remainingItems = order.items.filter((line) => !targets.includes(line));
      const feePlan = planFee(order, remainingItems, feeSettings);
      if (paid > 0) {
        // Ayar görüntüde yoksa ücret satırı olduğu gibi kalır (merkez dokunmaz).
        const after = feePlan
          ? grossKurus(remainingItems.filter((line) => !isFeeLine(line))) + feeKurusOf(feePlan)
          : grossKurus(remainingItems);
        if (after < paid) {
          return reject(
            'PAID',
            'Bu iptal ödenecek tutarı alınan ödemenin altına indirir. Ödenmemiş kısmı ikram ya da indirimle kapatın; ödenmiş ürünü iptal etmek için önce ödemeyi iade edin.',
            order.id,
          );
        }
        const discount = toKurus(order.discountTotal);
        if (discount > after - paid) trimmedDiscount = after - paid;
      }
      if (needsVoidApproval(targets)) return reject('APPROVAL_REQUIRED', 'Bu tutarda iptal için yetkili onayı gerekir', order.id);
      const sent = targets.filter((line) => SENT.has(line.status));
      for (const line of targets) {
        line.status = 'CANCELLED';
        // Çevrimiçinde ikram satırı iptalle silinir.
        line.comped = false;
      }
      applyFee(order, planFee(order, order.items, feeSettings), at);
      if (order.channel === 'TAKEAWAY') feeSnapshotId = snapshot.snapshotId;
      if (trimmedDiscount !== null) order.discountTotal = fromKurus(trimmedDiscount);
      if (sent.length > 0) ticketsFor(order, 'CANCELLATION', sent, { only: 'printItemCancels' });
      break;
    }
    case 'COMP_ITEM': {
      const order = findOrder(op.orderRef);
      if (!order) return reject('ORDER_NOT_FOUND', 'Adisyon bulunamadı');
      if (order.status !== 'OPEN') return reject('ORDER_CLOSED', 'Adisyon kapanmış', order.id);
      if (order.ownerTab) return reject('OWNER_TAB', 'Patron hesabında indirim, ikram ve kampanya olmaz — ciroya girmez', order.id);
      if (!(COMP_REASONS as readonly string[]).includes(op.reason)) return reject('INVALID', 'İkram sebebi geçersiz', order.id);
      if (op.reason === 'OTHER' && (op.note?.trim().length ?? 0) < 2) {
        return reject('INVALID', '"Diğer" ikramda kısa bir açıklama yazın', order.id);
      }
      const item = order.items.find((line) => line.id === op.itemRef);
      if (item && isFeeLine(item)) return reject('FEE_LINE', FEE_LINE_MESSAGE, order.id);
      if (!item || item.status === 'CANCELLED') return reject('ITEM_NOT_FOUND', 'Ürün bulunamadı', order.id);
      if (item.comped) return duplicate(order.id);
      if (item.paidQty > 0) return reject('PAID', 'Ödenmiş ürün ikram edilemez', order.id);
      const lineKurus = toKurus(item.unitPrice) * item.qty;
      if (lineKurus <= 0) return reject('INVALID', 'Bedelsiz ürün ikram edilemez', order.id);
      if (lineKurus > remainingKurus(order)) {
        return reject('PAID', 'Bu ikram ödenecek tutarı tahsil edilenin altına indirir — önce iade gerekir', order.id);
      }
      item.comped = true;
      break;
    }
    case 'CANCEL_ORDER': {
      const order = findOrder(op.orderRef);
      if (!order) return reject('ORDER_NOT_FOUND', 'Adisyon bulunamadı');
      if (order.status === 'CANCELLED') return duplicate(order.id);
      if (order.status !== 'OPEN') return reject('ORDER_CLOSED', 'Adisyon kapanmış', order.id);
      if (order.ownerTab) return reject('OWNER_TAB', 'Patron hesabı iptal edilmez — yanlış ürünü tek tek iptal edin', order.id);
      if (toKurus(order.paidTotal) > 0) return reject('PAID', 'Kısmen ödenmiş adisyon iptal edilemez; önce iade', order.id);
      const live = order.items.filter((line) => line.status !== 'CANCELLED');
      if (needsVoidApproval(live)) return reject('APPROVAL_REQUIRED', 'Bu tutarda iptal için yetkili onayı gerekir', order.id);
      const sent = live.filter((line) => SENT.has(line.status));
      for (const line of live) line.status = 'CANCELLED';
      order.status = 'CANCELLED';
      order.closedAt = at;
      // Adisyonun tamamının iptali çevrimiçinde de yazıcı ayarına bakmaz.
      // Ücret satırı mutfağa/bara gitmez: iptal fişinde yok.
      const sentProducts = sent.filter((line) => !isFeeLine(line));
      if (sentProducts.length > 0) ticketsFor(order, 'CANCELLATION', sentProducts);
      break;
    }
    case 'PAY': {
      const order = findOrder(op.orderRef);
      if (!order) return reject('ORDER_NOT_FOUND', 'Adisyon bulunamadı');
      if (order.status !== 'OPEN') return reject('ORDER_CLOSED', 'Adisyon kapanmış', order.id);
      if (order.ownerTab) return reject('OWNER_TAB', 'Patron hesabı — ödeme alınmaz, ciroya girmez', order.id);
      const amount = toKurus(op.amount);
      const remaining = remainingKurus(order);
      if (amount > remaining) return reject('OVERPAY', `Kalan ${fromKurus(remaining)}; fazlası para üstüdür`, order.id);
      order.paidTotal = fromKurus(toKurus(order.paidTotal) + amount);
      // Ekrandaki "Eklenen ödemeler" listesi için (toplam yine `paidTotal`).
      (order.payments ??= []).push({ id: op.opId, method: op.method, amount: fromKurus(amount), at });
      if (remainingKurus(order) <= 0) {
        order.status = 'CLOSED';
        order.closedAt = at;
      }
      break;
    }

    // ── v2 (`ORDER_OPS`) ────────────────────────────────────────────────────

    case 'TRANSFER': {
      const source = findOrder(op.orderRef);
      if (!source) return reject('ORDER_NOT_FOUND', 'Adisyon bulunamadı');
      const blocked = transferBlocked(source, op.tableId);
      if (blocked) return blocked;
      // Bütün adisyonun taşınması çevrimiçinde de fiş basmaz.
      resultOrderId = transferOrder(source, op.tableId).id;
      break;
    }
    case 'MOVE_ITEMS': {
      const source = findOrder(op.orderRef);
      if (!source) return reject('ORDER_NOT_FOUND', 'Adisyon bulunamadı');
      const table = snapshot.tables.find((row) => row.id === op.tableId);
      const existing = openAt(op.tableId);
      // Patron hesabına/hesabından taşıma çevrimiçinde yetkili onayı ister — kesintide yok.
      if (source.ownerTab || table?.ownerTab || existing?.ownerTab) {
        return reject('OWNER_TAB', 'Patron hesabına (ya da hesabından) taşıma internet yokken yapılamaz', source.id);
      }

      const wanted = new Map(op.items.map((line) => [line.itemRef, { qty: line.qty, newItemRef: line.newItemRef }]));
      const byId = new Map(source.items.map((item) => [item.id, item]));
      if (op.items.some((line) => byId.get(line.itemRef)?.fee)) return reject('FEE_LINE', FEE_LINE_MESSAGE, source.id);
      // SET MENÜ tek parça: seçilen set satırı tam adet olmalı, kardeşleri tam adetle eklenir.
      const setRows = op.items
        .map((line) => byId.get(line.itemRef))
        .filter((item): item is OfflineOrderItem => item !== undefined && !!item.setMenuId);
      if (setRows.some((item) => wanted.get(item.id)?.qty !== item.qty)) {
        return reject('INVALID', 'Set menü bölünemez — menünün tamamı taşınır', source.id);
      }
      const setIds = new Set(setRows.map((item) => item.setMenuId));
      for (const sibling of source.items) {
        if (sibling.setMenuId && setIds.has(sibling.setMenuId) && sibling.status !== 'CANCELLED' && !wanted.has(sibling.id)) {
          wanted.set(sibling.id, { qty: sibling.qty, newItemRef: '' });
        }
      }

      const live = source.items.filter((item) => item.status !== 'CANCELLED');
      const whole = live.length > 0 && live.length === wanted.size && live.every((item) => wanted.get(item.id)?.qty === item.qty);
      if (whole) {
        // Bütün adisyon: masa taşımayla aynı (birleştirme dahil) + "TAŞINDI" fişi.
        const blocked = transferBlocked(source, op.tableId);
        if (blocked) return blocked;
        const fromTable = tableName(source.tableId) ?? null;
        const moved = [...live];
        const target = transferOrder(source, op.tableId);
        moveTickets(target, moved, fromTable);
        resultOrderId = target.id;
        break;
      }

      if (source.status !== 'OPEN') return reject('ORDER_CLOSED', 'Yalnızca açık adisyondan ürün taşınabilir', source.id);
      if (source.channel !== 'DINE_IN') return reject('INVALID', 'Ayakta satış bir masaya taşınamaz', source.id);
      if (source.tableId === op.tableId) return reject('INVALID', 'Ürün zaten bu masada', source.id);
      if (!table) return reject('TABLE_NOT_FOUND', 'Hedef masa bulunamadı', source.id);
      const rows: { item: OfflineOrderItem; qty: number; newItemRef: string }[] = [];
      for (const [id, want] of wanted) {
        const item = byId.get(id);
        if (!item) return reject('ITEM_NOT_FOUND', 'Ürün bulunamadı', source.id);
        rows.push({ item, qty: want.qty, newItemRef: want.newItemRef });
      }
      for (const { item, qty } of rows) {
        if (item.status === 'CANCELLED') return reject('INVALID', 'İptal edilmiş ürün taşınamaz', source.id);
        if (item.paidQty > 0) return reject('PAID', 'Bu ürün ödendi — taşınamaz. Gerekirse önce ödemeyi iade edin.', source.id);
        if (qty > item.qty) return reject('INVALID', 'Taşınacak adet satırdakinden fazla', source.id);
        if (item.comped && qty < item.qty) return reject('INVALID', 'İkram edilmiş ürün bölünemez — tamamını taşıyın', source.id);
      }
      if (!existing && findOrder(op.newOrderRef)) return reject('INVALID', 'Yeni adisyon kimliği zaten kullanılmış', source.id);
      if (rows.some(({ item, qty, newItemRef }) => qty < item.qty && itemIdTaken(newItemRef))) {
        return reject('INVALID', 'Satır kimliği zaten kullanılmış', source.id);
      }
      // Kaynakta kalan, alınan ödemeyi karşılamalı (indirim tavanı kalan brüt).
      // KAMPANYA farkı: bulut kısmi taşımada iki sepetin kampanyasını silip
      // yeniden hesaplar; merkez kampanya payını ayrı bilmez (bkz. `transferOrder`).
      const movedKurus = rows.reduce((sum, { item, qty }) => sum + (item.comped ? 0 : toKurus(item.unitPrice) * qty), 0);
      const sourceGross = grossKurus(source.items) - movedKurus;
      const sourceDiscount = Math.min(toKurus(source.discountTotal), Math.max(0, sourceGross));
      if (sourceGross - sourceDiscount < toKurus(source.paidTotal)) {
        return reject(
          'PAID',
          'Bu adisyondan ödeme alınmış; taşımadan sonra kalan tutar alınan ödemenin altına düşüyor. Daha az ürün taşıyın ya da önce ödemeyi iade edin.',
          source.id,
        );
      }

      // ── yazma ──
      let target = existing;
      if (!target) {
        // Boş masa: yeni adisyon, garsonu kaynağınki (çevrimiçiyle aynı).
        offlineNo = nextOfflineNo(data, now);
        target = {
          id: op.newOrderRef,
          orderNo: null,
          offlineNo,
          channel: 'DINE_IN',
          tableId: op.tableId,
          waiterId: source.waiterId,
          waiterName: source.waiterName,
          guestCount: null,
          openedAt: at,
          items: [],
          paidTotal: '0.00',
          discountTotal: '0.00',
          status: 'OPEN',
        };
        data.orders.push(target);
      }
      const moved: OfflineOrderItem[] = [];
      for (const { item, qty, newItemRef } of rows) {
        if (qty === item.qty) {
          source.items = source.items.filter((row) => row !== item);
          target.items.push(item);
          moved.push(item);
        } else {
          item.qty -= qty;
          const copy: OfflineOrderItem = { ...item, id: newItemRef, qty };
          target.items.push(copy);
          moved.push(copy);
        }
      }
      // İndirim kaynakta HAM kalır (bulutta indirim satırları kaynakta durur,
      // `sumOrder` kırpar; kaynağa ürün eklenince geri gelir).
      moveTickets(target, moved, tableName(source.tableId) ?? null);
      resultOrderId = target.id;
      break;
    }
    case 'SERVE_ITEMS': {
      const order = findOrder(op.orderRef);
      if (!order) return reject('ORDER_NOT_FOUND', 'Adisyon bulunamadı');
      const rows: OfflineOrderItem[] = [];
      for (const ref of op.itemRefs) {
        const item = order.items.find((line) => line.id === ref);
        if (!item) return reject('ITEM_NOT_FOUND', 'Ürün bulunamadı', order.id);
        if (isFeeLine(item)) return reject('FEE_LINE', FEE_LINE_MESSAGE, order.id);
        rows.push(item);
      }
      // Çevrimiçi geçiş kuralı: yalnız PRINTED/READY → SERVED. Toplu dokunuşta
      // geçemeyen satır atlanır (mobil her satırı ayrı ister, hatayı yutar).
      const servable = rows.filter((item) => item.status === 'PRINTED' || item.status === 'READY');
      if (servable.length === 0) {
        if (rows.every((item) => item.status === 'SERVED')) return duplicate(order.id);
        const stuck = rows.find((item) => item.status !== 'SERVED');
        return reject('INVALID_STATUS', `Bu ürün ${stuck?.status ?? ''} durumundan SERVED durumuna geçemez`, order.id);
      }
      for (const item of servable) item.status = 'SERVED';
      break;
    }
    case 'SET_GUESTS': {
      const order = findOrder(op.orderRef);
      if (!order) return reject('ORDER_NOT_FOUND', 'Adisyon bulunamadı');
      if (order.status !== 'OPEN') return reject('ORDER_CLOSED', 'Kişi sayısı yalnızca açık adisyonda değiştirilebilir', order.id);
      if (order.guestCount === op.guestCount) return duplicate(order.id);
      order.guestCount = op.guestCount;
      break;
    }
    case 'REQUEST_BILL': {
      const order = findOrder(op.orderRef);
      if (!order) return reject('ORDER_NOT_FOUND', 'Adisyon bulunamadı');
      if (order.status !== 'OPEN') return reject('ORDER_CLOSED', 'Yalnızca açık adisyonlarda hesap istenebilir', order.id);
      if (op.requested) {
        if (order.ownerTab) return reject('OWNER_TAB', 'Patron hesabında hesap istenmez — ödeme alınmaz', order.id);
        // İkinci dokunuş bekleme süresini sıfırlamaz; bulut tekrarı doğrudan
        // "zaten" sayar (arada eklenen ürün servis bekliyor olsa da).
        if (order.billRequested) return duplicate(order.id);
        const live = order.items.filter((item) => item.status !== 'CANCELLED');
        if (live.length === 0) return reject('INVALID', 'Hesap istemek için adisyonda aktif kalem olmalı', order.id);
        if (live.some((item) => item.status !== 'SERVED')) {
          return reject('INVALID', 'Tüm kalemler servis edilmeden hesap istenemez', order.id);
        }
        order.billRequested = true;
      } else {
        if (!order.billRequested) return duplicate(order.id);
        delete order.billRequested;
      }
      break;
    }
    case 'FIRE': {
      const order = findOrder(op.orderRef);
      if (!order) return reject('ORDER_NOT_FOUND', 'Adisyon bulunamadı');
      if (order.status !== 'OPEN') return reject('ORDER_CLOSED', 'Adisyon kapanmış', order.id);
      // YALNIZ istemcinin listelediği bekleyen satırlar: "Ateşle" hepsini
      // (sonra gelsin dahil), "Gönder" yalnız "Yaz" ile yazılanları listeler.
      // Listede olup artık bekleyen olmayan (başka cihaz göndermiş) atlanır.
      const wanted = new Set(op.itemRefs);
      const lines = order.items.filter((item) => wanted.has(item.id) && item.status === 'PENDING');
      // Çift dokunuş: gönderilecek satır yok (çevrimiçi `{ fired: 0 }`).
      if (lines.length === 0) return duplicate(order.id);
      for (const item of lines) {
        delete item.held;
        // Bilerek PRINTED: bulut yarım saatten eski ateşlemede satırı SERVED
        // yazar (`OFFLINE_SERVED_AFTER_MS`); merkezde garson "servis edildi" der.
        item.status = 'PRINTED';
      }
      ticketsFor(order, 'ORDER', lines);
      break;
    }
    case 'UNCOMP_ITEM': {
      const order = findOrder(op.orderRef);
      if (!order) return reject('ORDER_NOT_FOUND', 'Adisyon bulunamadı');
      if (order.status !== 'OPEN') return reject('ORDER_CLOSED', 'Kapanmış adisyonun ikramı değiştirilemez', order.id);
      const item = order.items.find((line) => line.id === op.itemRef);
      if (item && isFeeLine(item)) return reject('FEE_LINE', FEE_LINE_MESSAGE, order.id);
      if (!item || !item.comped || item.status === 'CANCELLED') return reject('ITEM_NOT_FOUND', 'Bu üründe ikram yok', order.id);
      item.comped = false;
      break;
    }
    case 'SETTLE_ZERO': {
      // Çevrimiçi `settle-zero` (`payments.service.ts` → closeSettledWithin). Ödeme
      // gibi katılınan adisyonu izlemez: ekran kapanan adisyonu görmez.
      const order = findOrder(op.orderRef);
      if (!order) return reject('ORDER_NOT_FOUND', 'Adisyon bulunamadı');
      // Tekrar (başka işlem kimliğiyle çift dokunuş): ödenerek/bedelsiz kapanmış.
      if (order.status === 'CLOSED' && !order.mergedInto) return duplicate(order.id);
      if (order.status !== 'OPEN') return reject('ORDER_CLOSED', 'Adisyon zaten kapatılmış', order.id);
      if (order.ownerTab) return reject('OWNER_TAB', 'Patron hesabı gün dönümünde kendisi kapanır', order.id);
      const live = order.items.filter((item) => item.status !== 'CANCELLED');
      if (live.length === 0) return reject('INVALID', 'Adisyonda ürün yok — boş adisyon iptal edilir', order.id);
      if (remainingKurus(order) > 0) return reject('INVALID', 'Ödenecek tutar var — önce ödeme alın', order.id);
      // Kaporayı bulut düşer ya da iade ister; merkez bilmeden kapatmaz.
      if (order.pendingDeposit !== undefined && toKurus(order.pendingDeposit) > 0) {
        return reject('DEPOSIT', 'Bu adisyonda kapora var — internet gelince kapatın', order.id);
      }
      // Ödemeyle kapanış gibi: hesap fişi istemcinin `/v1/bill` isteğiyle basılır.
      order.status = 'CLOSED';
      order.closedAt = at;
      delete order.billRequested;
      break;
    }
  }

  data.seq += 1;
  data.log.push({
    ...signed,
    seq: data.seq,
    ...(offlineNo !== undefined ? { offlineNo } : {}),
    ...(feeSnapshotId !== undefined ? { feeSnapshotId } : {}),
    ...(feeDefault ? { feeDefault: true as const } : {}),
  });
  remember(data, op.opId);
  pruneClosed(data, now);
  return { status: 'applied', prints, ...(resultOrderId ? { orderId: resultOrderId } : {}) };
}

/** Hesap fişi (kasa yazıcısı) — durum değişmez, günlüğe girmez. */
export function billTicket(data: HubData, orderRef: string, waiterName: string, now: Date): TicketRequest | null {
  const order = data.orders.find((row) => row.id === orderRef);
  const snapshot = data.snapshot;
  if (!order || !snapshot) return null;
  const live = order.items.filter((item) => item.status !== 'CANCELLED');
  const gross = grossKurus(live);
  const money = (kurus: number) => `${fromKurus(kurus).replace('.', ',')} ${snapshot.branch.currency === 'TRY' ? 'TL' : snapshot.branch.currency}`;
  const totals = [{ label: 'TOPLAM', value: money(gross) }];
  const discount = discountKurus(order);
  if (discount > 0) totals.push({ label: 'İndirim', value: money(-discount) });
  if (toKurus(order.paidTotal) > 0) totals.push({ label: 'Ödenen', value: money(toKurus(order.paidTotal)) });
  totals.push({ label: 'KALAN', value: money(Math.max(0, remainingKurus(order))) });
  const table = snapshot.tables.find((row) => row.id === order.tableId)?.name;
  return {
    kind: 'BILL',
    station: 'CASHIER',
    prepStationId: null,
    orderLabel: orderLabel(order),
    ...(table ? { tableName: table } : {}),
    waiterName,
    at: now.toISOString(),
    items: live.map((item) => ({
      qty: item.qty,
      name: item.comped ? `${item.name} (ikram)` : item.name,
      price: item.comped ? '0,00' : fromKurus(toKurus(item.unitPrice) * item.qty).replace('.', ','),
    })),
    totals,
  };
}

/**
 * Otomatik hesap fişi basılsın mı — çevrimiçiyle aynı ayar (`Printer.autoPrintBill`,
 * sunucuda `PrintingService.skipAutomaticBill`). Şubenin kasa yazıcılarının
 * HEPSİNDE ayar kapalıysa kâğıt yok. Kasa yazıcısı hiç yoksa ayar da yok:
 * eskisi gibi son çare yerel eşleşmeye basılır.
 */
export function autoBillAllowed(printers: readonly OfflinePrinterRoute[]): boolean {
  const till = printers.filter((printer) => printer.stations.includes('CASHIER'));
  return till.length === 0 || till.some((printer) => printer.autoPrintBill);
}

/** Bulutun cevabını uygula: aktarılan işlemler günlükten çıkar, reddedilenler ayrı listeye. */
export function acknowledge(
  data: HubData,
  results: { opId: string; status: 'applied' | 'duplicate' | 'rejected'; code?: string; message?: string }[],
  now: Date,
): { removed: number; rejected: number } {
  const byId = new Map(results.map((row) => [row.opId, row]));
  let removed = 0;
  let rejected = 0;
  data.log = data.log.filter((entry) => {
    const result = byId.get(entry.op.opId);
    if (!result) return true;
    removed += 1;
    if (result.status === 'rejected') {
      rejected += 1;
      data.rejected.push({ op: entry, code: result.code ?? 'REJECTED', message: result.message ?? '', at: now.toISOString() });
    }
    return false;
  });
  if (data.rejected.length > REJECTED_MAX) data.rejected = data.rejected.slice(-REJECTED_MAX);
  return { removed, rejected };
}

/**
 * İstemcinin gördüğü durum. `known` aynı görüntüyse menü ve masalar gönderilmez.
 * v2: `features` (ekran yalnız bunlardaki düğmeleri gösterir) ve seçimli
 * ürünlerin fiyat verisi (`pricing`, ekran fiyatı `offlineLines` ile sorar).
 */
export function clientView(data: HubData, known: string | null) {
  const snapshot = data.snapshot;
  const same = snapshot !== null && known === snapshot.snapshotId;
  return {
    seq: data.seq,
    mode: data.mode,
    pending: data.log.length,
    snapshotId: snapshot?.snapshotId ?? null,
    orders: data.orders,
    ...(snapshot && !same
      ? {
          static: {
            branch: snapshot.branch,
            sections: snapshot.sections,
            tables: snapshot.tables,
            categories: snapshot.categories,
            products: snapshot.products,
            staff: snapshot.staff,
            prepStations: snapshot.prepStations,
            features: hubFeatures(snapshot),
            ...(snapshot.pricing ? { pricing: snapshot.pricing } : {}),
            ...(snapshot.packageFee ? { packageFee: snapshot.packageFee } : {}),
            // Kartta patron adı (yalnız görüntüdeki patronlar; numara + ad).
            ...(snapshot.ownerTabPeople ? { ownerTabPeople: snapshot.ownerTabPeople } : {}),
          },
        }
      : {}),
  };
}

function nextOfflineNo(data: HubData, now: Date): number {
  const day = businessDay(now, data.snapshot?.branch.timezone ?? 'Europe/Istanbul', data.snapshot?.branch.businessDayStartMinute ?? 240);
  if (data.offlineDay !== day) {
    data.offlineDay = day;
    data.offlineNo = 0;
  }
  data.offlineNo += 1;
  return data.offlineNo;
}

/** İş günü etiketi (YYYY-MM-DD): yerel saatten iş günü başlangıcı kadar geri. */
export function businessDay(now: Date, timezone: string, startMinute: number): string {
  const shifted = new Date(now.getTime() - startMinute * 60_000);
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(shifted);
  } catch {
    return shifted.toISOString().slice(0, 10);
  }
}

function remember(data: HubData, opId: string): void {
  data.seen.push(opId);
  if (data.seen.length > SEEN_MAX) data.seen = data.seen.slice(-SEEN_MAX);
}

function pruneClosed(data: HubData, now: Date): void {
  data.orders = data.orders.filter(
    (order) => order.status === 'OPEN' || !order.closedAt || now.getTime() - Date.parse(order.closedAt) < CLOSED_VISIBLE_MS,
  );
}
