/**
 * KOPYA — kaynak: ari-adisyon-backend/packages/types/src/offline.ts.
 * Elle değiştirme; `node scripts/sync-offline-protocol.mjs <backend yolu>` ile yenile.
 * Sözleşme `tests/offline-protocol.test.mjs` içindeki sabit vektörlerle kilitli.
 */
/**
 * İNTERNET KESİLİNCE ÇALIŞMA — ortak protokol.
 *
 * Dört taraf aynı dili konuşur: bulut API, kasa (POS), garson uygulaması ve
 * yerel merkez olan ajan (ayrı depo: `ari-adisyon-ajan`, bu dosyanın kopyası
 * `src/main/offline/protocol.ts`). Tasarım: `docs/CEVRIMDISI-CALISMA.md`.
 *
 * Bu dosyada kripto YOK — her tarafın kendi kütüphanesi var (Node `crypto`,
 * tarayıcı WebCrypto, mobilde `@noble`). Ortak olan baytların tarifi:
 *
 *   merkezAnahtarı = HMAC-SHA256(OFFLINE_HUB_SECRET, "hub:v1:{tenantId}:{branchId}:{keyVersion}")
 *   izin           = b64url(JSON(OfflineGrantClaims)) + "." + b64url(HMAC-SHA256(merkezAnahtarı, ilkParça))
 *   izinSırrı      = HMAC-SHA256(merkezAnahtarı, "grant-secret:" + claims.gid)        (32 bayt)
 *   işlemİmzası    = b64url(HMAC-SHA256(izinSırrı, canonicalJson(op)))
 *   zarf           = AES-256-GCM(izinSırrı, nonce 12 bayt, AAD = "{METHOD} {path} {t}")
 *
 * Kesintide PIN girişi (06.12.2026) — yalnız sunucu ve ajan hesaplar:
 *
 *   biletAnahtarı  = HMAC-SHA256(merkezAnahtarı, "device-ticket:v1")
 *   bilet          = izin gibi, biletAnahtarı ile imzalı (uid "", perms []); sırrı
 *                    HMAC-SHA256(biletAnahtarı, "grant-secret:" + gid). İzin
 *                    yerine geçmez: merkez anahtarıyla doğrulanmaz.
 *   pinAnahtarı    = HMAC-SHA256(merkezAnahtarı, "offline-pin:v1")
 *   pinDoğrulayıcı = b64url(HMAC-SHA256(pinAnahtarı, "{tenantId}:{branchId}:{pin}"))
 *
 * Sözleşmenin doğruluğu `offline.spec.ts`'teki sabit test vektörleriyle
 * kilitlidir; ajan ve mobil aynı vektörleri kendi testlerinde doğrular.
 *
 * Ajan bu dosyayı ve bağımlılıklarını (`portions.ts`, `product-options.ts`,
 * `set-menu.ts`, `offline-lines.ts`) kopyalar — bunlar başka dosya içe
 * aktarmaz; aktarırsa ajandaki kopya derlenmez.
 */
import type { PackageFeeSettings } from './package-fee';
import type { PortionSettings, ProductPortion } from './portions';
import type { ProductOptionGroupView } from './product-options';

/** Ajanın yerel merkez portu (`0.0.0.0`; kasa `127.0.0.1` üzerinden). */
export const OFFLINE_HUB_PORT = 47821;
export const OFFLINE_PROTOCOL_VERSION = 1;

/** İzin ömrü — 24 saat. Kesinti uzun sürerse işlemin yapıldığı an `exp`'ten önce olmalı. */
export const OFFLINE_GRANT_TTL_SECONDS = 24 * 60 * 60;
/**
 * Cihaz bileti (`OfflineGrantResponse.ticket`) süresi: oturumu kapalı cihaz
 * kesintide merkeze yalnız PIN girişi için bununla konuşur (06.12.2026).
 */
export const OFFLINE_TICKET_TTL_SECONDS = 30 * 24 * 60 * 60;
/**
 * Kesintide PIN girişi: merkez bilet başına bu kadar hatalı denemeden sonra
 * `OFFLINE_PIN_LOCK_SECONDS` kilitler; bütün biletlerde toplam
 * `OFFLINE_PIN_GLOBAL_MAX` hata / `OFFLINE_PIN_GLOBAL_WINDOW_SECONDS` aşılırsa
 * merkezin PIN girişi o süre kapanır (4 haneli PIN'i denemeyle bulmak günler sürsün).
 */
export const OFFLINE_PIN_MAX_FAILURES = 5;
export const OFFLINE_PIN_LOCK_SECONDS = 5 * 60;
export const OFFLINE_PIN_GLOBAL_MAX = 20;
export const OFFLINE_PIN_GLOBAL_WINDOW_SECONDS = 10 * 60;
/** Bir senkronizasyon partisi en fazla bu kadar işlem. */
export const OFFLINE_SYNC_BATCH_MAX = 100;
/** Bir `ADD_ITEMS` işleminde en fazla satır — çevrimiçi ucun sınırıyla aynı. */
export const OFFLINE_OP_ITEMS_MAX = 50;
/** `FIRE` tek seferde en çok bu kadar satır basar (set menü yemekleri ayrı satır). */
export const OFFLINE_FIRE_REFS_MAX = 200;
/** Merkezin kabul ettiği en büyük istek gövdesi. */
export const OFFLINE_ENVELOPE_MAX_BYTES = 256 * 1024;
/** İstek zaman damgası ve işlem zamanı için kabul edilen saat farkı. */
export const OFFLINE_CLOCK_SKEW_MS = 5 * 60 * 1000;
/** Fiyat listesi sunucuda bu kadar tutulur (Redis). */
export const OFFLINE_SNAPSHOT_TTL_SECONDS = 72 * 60 * 60;

/**
 * v2 YETENEKLERİ (05.12.2026, kullanıcı kararı: kesintide sipariş işlerinin
 * tamamı). Protokol sürümü (`v: 1`) DEĞİŞMEZ — eski uygulama ve eski ajan
 * bugünkü gibi çalışır. Yeni işlem ancak üç taraf da biliyorsa açılır:
 *
 *   1. Bulut anlık görüntüde `features` ile neyi aktarabildiğini söyler.
 *   2. Merkez kendi bildikleriyle kesişimini `GET /v1/ping` → `features`'ta
 *      yayınlar ve kesişimde olmayan işlemi REDDEDER.
 *   3. Ekran düğmeyi yalnız merkez yayınlıyorsa gösterir.
 *
 * Böylece yeni bir işlem onu tanımayan bir merkeze ya da buluta gidip orada
 * reddedilmez (kesintide yapılmış iş kaybolmaz).
 *
 *   ORDER_OPS — masa taşıma/birleştirme, ürün taşıma, servis edildi, kişi
 *               sayısı, hesap istendi, "sonra gelsin" + ateşle, ikramı geri al,
 *               bedelsiz kapat.
 *   CHOICES   — porsiyon/boy, ek seçenek, set menü; ayakta satışta al götür
 *               (kanal) fiyatı.
 *   PACKAGE_FEE — ayakta satışta paket/teslimat ücreti (05.12.2026, karar A):
 *               ayar anlık görüntüde (`packageFee`) gelir; merkez ve bulut ücreti
 *               AYNI saf kuralla (`packageFeeTarget`) hesaplar. Yalnız VARSAYILAN
 *               ücret (`defaults.counter`); kesintide seçme/kapatma/ucuzlatma yok.
 *               İşlem türü eklemez: yalnız ücret satırını yöneten kural.
 */
export const OFFLINE_FEATURES = ['ORDER_OPS', 'CHOICES', 'PACKAGE_FEE'] as const;
export type OfflineFeature = (typeof OFFLINE_FEATURES)[number];

/** Yeteneğe bağlı işlem türleri (v1 işlemleri hiçbir yetenek istemez). */
export const OFFLINE_OP_FEATURE: Readonly<Partial<Record<OfflineOpKind, OfflineFeature>>> = {
  TRANSFER: 'ORDER_OPS',
  MOVE_ITEMS: 'ORDER_OPS',
  SERVE_ITEMS: 'ORDER_OPS',
  SET_GUESTS: 'ORDER_OPS',
  REQUEST_BILL: 'ORDER_OPS',
  FIRE: 'ORDER_OPS',
  UNCOMP_ITEM: 'ORDER_OPS',
  SETTLE_ZERO: 'ORDER_OPS',
};

/**
 * İşlemin istediği yetenekler: türün kendisi + satırlarda seçim (`CHOICES`)
 * ya da "sonra gelsin" (`ORDER_OPS`). Merkez ve bulut aynı fonksiyonla bakar.
 */
export function offlineOpFeatures(op: OfflineOp): OfflineFeature[] {
  const out = new Set<OfflineFeature>();
  const own = OFFLINE_OP_FEATURE[op.kind];
  if (own) out.add(own);
  if (op.kind === 'ADD_ITEMS' || op.kind === 'OPEN_TAKEAWAY') {
    for (const item of op.items) {
      if (item.portion !== undefined || item.options !== undefined || item.setMenu !== undefined) out.add('CHOICES');
      if (item.hold !== undefined) out.add('ORDER_OPS');
    }
    if (op.kind === 'OPEN_TAKEAWAY' && op.packageFeeOptionId !== undefined) out.add('PACKAGE_FEE');
  }
  return [...out];
}

/**
 * Çevrimdışı işlemlerin baktığı yetkiler — izne yalnız bunların kişide olanları
 * yazılır. Onay gerektiren hiçbir şey (PIN, uzaktan onay) çevrimdışı yapılamaz:
 * kişinin kendi yetkisi yoksa işlem merkezde de sunucuda da reddedilir.
 */
export const OFFLINE_PERMISSIONS = [
  'order:read',
  'order:create',
  'order:update',
  'order:cancel',
  'order:comp',
  'item-void:approve',
  'payment:collect',
  // v2 (`ORDER_OPS`) — çevrimiçi uçların yetkileriyle aynı.
  'order:transfer',
  'item:update-status',
  'order:request-bill',
] as const;
export type OfflinePermission = (typeof OFFLINE_PERMISSIONS)[number];

/**
 * Kesintide PIN ile girişte ekran oturumuna giren, izinde OLMAYAN yetkiler:
 * hangi ekran açılır (kasa / garson / salon) ve ekranı çizen okuma yetkileri.
 * İşlem yetkisi değildir — işlemler izindeki `perms` ile, bulutta kişinin
 * güncel yetkisiyle yeniden denetlenir.
 */
export const OFFLINE_SESSION_PERMISSIONS = [
  'screen:kasa',
  'screen:waiter',
  'screen:salon',
  'menu:read.floor',
  'order:read.own',
  'payment:read',
  'branch:read',
] as const;
/** Kesintide açılabilen ekran yetkileri — biri yoksa PIN girişi listesine girmez. */
export const OFFLINE_SURFACE_PERMISSIONS = ['screen:kasa', 'screen:waiter', 'screen:salon'] as const;

/** İzin içeriği. İmzalı; `secret` ayrı gelir ve burada yoktur. */
export interface OfflineGrantClaims {
  v: 1;
  /** İzin kimliği (rastgele, 16 bayt hex). */
  gid: string;
  /** tenantId */
  tid: string;
  /** branchId */
  bid: string;
  /** userId */
  uid: string;
  /** Ekranda gösterilecek ad ("Ayşe Y."). */
  name: string;
  /** Kişinin çevrimdışı işlemlerdeki yetkileri. */
  perms: OfflinePermission[];
  /** Merkez anahtarının sürümü — merkez değişince artar, eski izinler düşer. */
  kv: number;
  /** Unix saniye */
  iat: number;
  exp: number;
}

/** `POST /offline/grant` cevabı. */
export interface OfflineGrantResponse {
  token: string;
  /** base64url, 32 bayt. Mobilde güvenli depoya, kasada IndexedDB'ye. */
  secret: string;
  expiresAt: string;
  /** Şubenin merkezi; seçilmemişse ya da 24 saattir sesi çıkmadıysa `null`. */
  hub: OfflineHubAddress | null;
  /**
   * Cihaz bileti (06.12.2026): oturum kapansa da cihazda KALIR; kesintide
   * merkeze yalnız `/v1/login` (PIN girişi) için bununla gidilir. Kişiye bağlı
   * değil (`uid` boş, yetki yok), ayrı anahtarla imzalı — işlem imzalayamaz,
   * görüntü okuyamaz. Eski sunucuda yok.
   */
  ticket?: OfflineTicket;
  /**
   * Şube elle internetsiz kipte (06.12.2026, §17): cihaz merkeze bakıp geçsin.
   * Yoksa kip kapalı (ya da eski sunucu).
   */
  manual?: true;
}

export interface OfflineTicket {
  token: string;
  /** base64url, 32 bayt — zarf anahtarı. */
  secret: string;
  expiresAt: string;
}

/**
 * Görüntüdeki PIN girişi satırı (06.12.2026, kullanıcı kararı "Ajanla PIN
 * girişi"). YALNIZ merkezde kalır (şifreli diskte); `/v1/state`'e girmez.
 * Yalnız etkin, şubeye erişimi ve kesintide açılan bir ekranı olan, PIN'i
 * şifreli kopyayla saklanan (`User.pinCipher`) personel.
 */
export interface OfflinePinLogin {
  uid: string;
  /** "Ayşe Y." — izindeki adla aynı. */
  name: string;
  /** İzne girecek işlem yetkileri. */
  perms: OfflinePermission[];
  /** Ekran ve okuma yetkileri (`OFFLINE_SESSION_PERMISSIONS` ile kesişim). */
  screens: string[];
  /** `b64url(HMAC-SHA256(pinKey, "{tid}:{bid}:{pin}"))`, `pinKey = HMAC(merkezAnahtarı, "offline-pin:v1")`. */
  pin: string;
}

/** `/v1/login` gövdesi (bilet zarfıyla). */
export interface OfflinePinLoginRequest {
  pin: string;
}

/** `/v1/login` cevabı: merkezin imzaladığı izin + ekran oturumu. */
export type OfflinePinLoginResult =
  | {
      ok: true;
      grant: OfflineTicket;
      user: { id: string; name: string; permissions: string[] };
    }
  | { ok?: undefined; error: 'pin' | 'locked' | 'unavailable' | 'invalid' | 'expired'; retryAfterSec?: number };

export interface OfflineHubAddress {
  /** Ajanın bildirdiği özel (RFC 1918) IPv4 adresleri. */
  addresses: string[];
  port: number;
  /** Ajanın cihaz kimliği (eşleşme). */
  deviceId: string;
  seenAt: string;
}

// ── Anlık görüntü (bulut → merkez) ──────────────────────────────────────────

export type OfflineStation = 'BAR' | 'KITCHEN' | 'CASHIER';

export interface OfflineSnapshot {
  v: 1;
  snapshotId: string;
  generatedAt: string;
  branch: {
    id: string;
    name: string;
    /** "TRY" */
    currency: string;
    /** İş günü sınırı, yerel gece yarısından dakika. */
    businessDayStartMinute: number;
    timezone: string;
    /** Eşik üstü iptal onayı (inventory_advanced). */
    voidApproval: { enabled: boolean; threshold: string } | null;
  };
  sections: { id: string; name: string; sort: number }[];
  /**
   * `ownerTab`: patron masası (masaya bağlı kişi, modül açık) — kesintide
   * adisyon ya da ürün oraya taşınamaz (çevrimiçinde yetkili onayı ister).
   * `ownerTabPersonId`: bağlı patronun numarası (ad `ownerTabPeople`'da) — yalnız
   * kartta adı göstermek için; eski görüntüde yok.
   */
  tables: { id: string; name: string; sectionId: string | null; sort: number; ownerTab?: boolean; ownerTabPersonId?: string }[];
  categories: { id: string; name: string; sort: number }[];
  products: OfflineProduct[];
  /** Yalnız masa ve ayakta satış adisyonları; paket servis yok. */
  openOrders: OfflineOrder[];
  /** Ad ve rol — PIN, e-posta, telefon YOK. */
  staff: { id: string; name: string }[];
  /**
   * Sıra çevrimiçiyle aynı (`sort`, sonra oluşturulma) — "sonra gelsin" set
   * menüde hangi yemeğin bekleyeceği bu listeden çözülür (`onKitchenScreen`).
   */
  prepStations: { id: string; name: string; station: OfflineStation; onKitchenScreen?: boolean }[];
  /**
   * Şubenin ajan yazıcıları — merkez fişi sunucuyla AYNI kuralla yönlendirir:
   * yazıcının hazırlık istasyonu listesi istasyonu içeriyorsa, ya da liste boş
   * ve istasyon türü yazıcının istasyonlarındaysa. Merkez yalnız kendi
   * bilgisayarındaki eşleşmelere basabilir.
   */
  printers: OfflinePrinterRoute[];
  /** v2: bulutun aktarımda kabul ettiği yetenekler. Yoksa yalnız v1 işlemleri. */
  features?: OfflineFeature[];
  /** v2 (`CHOICES`): seçimli ürünlerin fiyat verisi. */
  pricing?: OfflinePricing;
  /**
   * v2 (`PACKAGE_FEE`): şubenin paket ücreti AYARI (etiket, tutar, KDV, mod,
   * eşik, kimlikler — kişisel veri yok). Yalnız işletmenin `package_fee` hakkı
   * varsa ve ayar açıksa yazılır; yoksa kesintide ücret eklenmez.
   */
  packageFee?: PackageFeeSettings;
  /**
   * Patron adları (`owner_tabs`, kullanıcı kararı 06.12.2026) — kesintide patron
   * masası kartı "Ödeme yok" yerine adı gösterebilsin. YALNIZ görüntüdeki bir
   * masaya bağlı ya da açık hesabı olan patronlar; yalnız numara + ad (en çok
   * 20 × 60, `Tenant.ownerTabPeople`). Adisyona kopyalanmaz. Modül kapalıysa ya
   * da kimse yoksa alan yok.
   */
  ownerTabPeople?: { id: string; name: string }[];
  /**
   * Kesintide PIN girişi (`PIN_LOGIN`, 06.12.2026). YALNIZ merkezde: ajan bunu
   * istemcilere vermez. Merkez anahtarına bağlı doğrulayıcı — anahtar sürümü
   * değişince geçersiz. Yoksa (eski sunucu, PIN'li personel yok) PIN girişi yok.
   */
  pinLogins?: OfflinePinLogin[];
  /**
   * Elle internetsiz kip (06.12.2026, §17). Bulut şubeyi elle kipte tutuyorsa
   * vardır; yoksa kip kapalı → merkez elle kipteyse dönüşü başlatır.
   */
  manual?: { since: string };
  /**
   * Elle kipte internet varken kendiliğinden yükleme aralığı (dakika). HAZIR
   * ama KAPALI (kullanıcı kararı 06.12.2026): bulut bugün göndermiyor.
   * Yoksa ya da 0'sa yalnız "Şimdi yükle" düğmesi.
   */
  manualAutoUploadMinutes?: number;
  /**
   * Bu şubede elle kip açılabilir (modül pakette + Sahip izni). Ajan
   * "İnternetsiz çalış" düğmesini yalnız bu varken gösterir (menü = paket
   * içeriği). Kip açıkken izin kalkarsa alan gider, `manual` da gider.
   */
  manualAllowed?: true;
}

export interface OfflinePrinterRoute {
  deviceId: string;
  name: string;
  stations: OfflineStation[];
  prepStationIds: string[];
  hasCashDrawer: boolean;
  autoPrintBill: boolean;
  /** v2: "TAŞINDI" fişi bu yazıcıya gider mi (`Printer.printItemMoves`, varsayılan açık). */
  printItemMoves?: boolean;
  /** v2: iptal fişi bu yazıcıya gider mi (`Printer.printItemCancels`, varsayılan açık). */
  printItemCancels?: boolean;
}

/**
 * v2 SEÇİMLİ ÜRÜN FİYATI — çevrimiçi kuralın (`OrdersService.insertItems`)
 * kesintideki karşılığı. Hesabı TEK fonksiyon yapar (`offline-lines.ts` →
 * `offlineLines`): merkez satırı onunla kurar, ekran fiyatı onunla gösterir,
 * bulut aktarımda onunla doğrular. Veri, kesintiden önceki son görüntünün.
 */
export interface OfflinePricing {
  /** İşletmenin porsiyon/boy ayarı (`parsePortionSettings` çıktısı). */
  portionSettings: PortionSettings;
  /** Yalnız seçim taşıyan (porsiyon, seçenek, set menü, al götür fiyatı) ürünler. */
  products: Record<string, OfflineProductPricing>;
  /** Ürünlere bağlı seçenek grupları (şubenin). */
  optionGroups: OfflineOptionGroup[];
}

export interface OfflineProductPricing {
  /** Salon porsiyon/boy fiyatları (ürünün `portions`'ı). */
  portions?: ProductPortion[];
  optionGroupIds?: string[];
  setMenu?: OfflineSetMenu;
  /** Kanal fiyatı açık ve üründe al götür fiyatı varsa — ayakta satışta bu fiyat. */
  takeaway?: { price: string; portions?: ProductPortion[] };
}

export type OfflineOptionGroup = Pick<ProductOptionGroupView, 'id' | 'name' | 'minSelect' | 'maxSelect' | 'options'>;

/** Set menü: her grubun seçilebilecek yemekleri, satıra donacak değerleriyle. */
export interface OfflineSetMenu {
  groups: { name: string; pick: number; items: OfflineSetMenuPart[] }[];
}

export interface OfflineSetMenuPart {
  productId: string;
  name: string;
  /** Liste fiyatı (salon) — menü fiyatı bu oranla bölünür. */
  price: string;
  /** Al götür liste fiyatı (kanal fiyatı açıksa). */
  takeawayPrice?: string;
  station: OfflineStation;
  prepStationId: string | null;
  vatPercent: number | null;
}

export interface OfflineProduct {
  id: string;
  name: string;
  categoryId: string | null;
  /** Ondalık metin ("125.00") — kayan nokta yok. */
  price: string;
  vatPercent: number | null;
  station: OfflineStation;
  prepStationId: string | null;
  /**
   * Seçimsiz satılabilir mi (v1 anlamı). Seçim İSTEYEN ürün (zorunlu seçenek,
   * set menü) burada hep `false` — eski merkez ve eski uygulama onu seçimsiz
   * satıp aktarımda reddedilmesin.
   */
  available: boolean;
  /**
   * v2 (`CHOICES`): seçim isteyen ürün, seçimle satılabilir mi (stokta, açık).
   * Ekran: `available || (CHOICES && choiceAvailable)`.
   */
  choiceAvailable?: boolean;
  sort: number;
}

export type OfflineItemStatus = 'PENDING' | 'PRINTED' | 'READY' | 'SERVED' | 'CANCELLED';

export interface OfflineOrderItem {
  /** Bulut satırı ise sunucu kimliği; çevrimdışı eklenmişse `local:` önekli istemci kimliği. */
  id: string;
  productId: string | null;
  name: string;
  qty: number;
  unitPrice: string;
  station: OfflineStation;
  prepStationId: string | null;
  note: string | null;
  status: OfflineItemStatus;
  /** İkram edilmiş mi (fiyatı adisyona eklenmez). */
  comped: boolean;
  paidQty: number;
  /** Çevrimdışı yapıldı mı (merkezde üretildi). */
  offline?: boolean;
  /**
   * Satırın sipariş saati (ISO): bulut satırında `OrderItem.createdAt`, kesintide
   * eklenen satırda işlemin saati (`OfflineOp.at` — aktarımda bulut da bunu yazar).
   * Kasada kalem saati ve masanın bekleme sayacı bundan; eski görüntüde yok
   * (açılış saati kullanılır).
   */
  at?: string;
  /**
   * v2 (`PACKAGE_FEE`): paket ücreti satırı. Ürün DEĞİL: iptal, ikram, servis,
   * taşıma yok (`FEE_LINE`), adet ve tutarı kural belirler (`packageFeeTarget`).
   */
  fee?: 'PACKAGE';
  /** v2: "sonra gelsin" — PENDING ve ateşlenmeyi bekliyor. */
  held?: boolean;
  /** v2: porsiyon/boy kodu (ad zaten "Latte (Büyük)" diye donar). */
  portion?: string | null;
  /**
   * v2: set menü bağı. Aynı değeri taşıyan satırlar tek menüdür: birlikte
   * iptal edilir, birlikte taşınır (çevrimiçi `setMenuId` kuralı). Çevrimdışı
   * eklenen menüde değer menü satırının `itemRef`'i.
   */
  setMenuId?: string | null;
  setMenuName?: string | null;
}

export interface OfflineOrder {
  /** Bulut adisyonu ise sunucu kimliği; çevrimdışı açılmışsa `local:` önekli. */
  id: string;
  /** Bulut numarası; çevrimdışında `null`. */
  orderNo: number | null;
  /** Çevrimdışı geçici numara (Ç-12 → 12). */
  offlineNo: number | null;
  channel: 'DINE_IN' | 'TAKEAWAY';
  tableId: string | null;
  waiterId: string;
  waiterName: string;
  guestCount: number | null;
  openedAt: string;
  items: OfflineOrderItem[];
  /** Ödenen toplam (ondalık metin). */
  paidTotal: string;
  /** Uygulanmış indirim toplamı (bulutta kalan; çevrimdışında değişmez). */
  discountTotal: string;
  status: 'OPEN' | 'CLOSED' | 'CANCELLED';
  /** v2: hesap istendi işareti. */
  billRequested?: boolean;
  /** v2: patron hesabı — kesintide taşınmaz, birleştirilmez. */
  ownerTab?: boolean;
  /** Patron hesabının patronu (numara; ad `OfflineSnapshot.ownerTabPeople`'da). Yalnız kartta ad için. */
  ownerTabPersonId?: string;
  /** v2: masa taşımada başka adisyona katıldı (`status: 'CLOSED'`); katıldığı adisyon. */
  mergedInto?: string;
  /**
   * v2: mahsup edilmemiş kapora (ondalık metin, yoksa alan yok). Varken
   * "Bedelsiz kapat" internetsiz yapılmaz — bulut kaporayı ya düşer ya iade ister.
   */
  pendingDeposit?: string;
  /**
   * v2 (`PACKAGE_FEE`): adisyonun paket ücreti anahtarı açık (`Order.packageFee`).
   * `optionId`: seçilen seçenek; `null` = 29.10.2026 öncesi seçeneksiz adisyon
   * (`chosenPackageFeeOption` eski/ilk seçeneğe bağlar). Alan yoksa ücret yok.
   */
  packageFee?: { optionId: string | null };
  /**
   * Alınan ödemeler — YALNIZ ekrandaki liste için ("Eklenen ödemeler"); hesabın
   * toplamı her zaman `paidTotal`. Bulut görüntüsünde kesinti öncesi ödemeler,
   * merkez kesintide aldığını ekler. Eski merkez kesintidekileri yazmaz: ekran
   * `paidTotal` ile farkı tek satırda gösterir. Kişi verisi yok (cari, not, alan kişi).
   */
  payments?: OfflineOrderPayment[];
}

/** Adisyonun bir ödemesi — çevrimiçi `GET /orders/:id/payments` satırının kesintideki özü. */
export interface OfflineOrderPayment {
  /** Bulut ödeme kimliği ya da kesintide alınanın işlem kimliği (`opId`). */
  id: string;
  /** `PaymentMethod` (kesintide yalnız `CASH` / `CARD_POS`). */
  method: string;
  /** Ondalık metin, bahşiş hariç (çevrimiçi liste gibi). */
  amount: string;
  /** İade edilen (ondalık metin); yoksa alan yok. */
  refundedAmount?: string;
  /** ISO zaman. */
  at: string;
}

// ── İşlemler (istemci → merkez → bulut) ─────────────────────────────────────

interface OpBase {
  /** İstemcide üretilen UUID — tekrar korumasının anahtarı. */
  opId: string;
  /** İşlemin yapıldığı an (ISO). Satır ve ödeme zamanı budur. */
  at: string;
  /** İzni veren kullanıcı (izindeki `uid` ile aynı olmalı). */
  by: string;
}

/** Masa açma. Masa bulutta da açılmışsa sunucuda mevcut adisyona bağlanır. */
export interface OpOpenTable extends OpBase {
  kind: 'OPEN_TABLE';
  orderRef: string;
  tableId: string;
  guestCount?: number;
}

/** Ayakta satış: adisyon ve satırlar tek işlemde. */
export interface OpOpenTakeaway extends OpBase {
  kind: 'OPEN_TAKEAWAY';
  orderRef: string;
  items: OfflineOpItem[];
  /**
   * v2: fiyatların geldiği anlık görüntü (`ADD_ITEMS` ile aynı). Varsa bulut
   * fiyatı o görüntüden doğrular; yoksa (v1 istemci) güncel menüden.
   */
  snapshotId?: string;
  /**
   * v2 `PACKAGE_FEE`: istemcinin görüntüde (`packageFee.defaults.counter`)
   * gördüğü VARSAYILAN ücret seçeneği. Yoksa ücretsiz satış. Merkez görüntüyle
   * karşılaştırır; ücret satırını kural kurar (tutar istemciden gelmez).
   */
  packageFeeOptionId?: string;
}

export interface OfflineOpItem {
  /** `local:` önekli istemci satır kimliği. */
  itemRef: string;
  productId: string;
  qty: number;
  note?: string;
  /**
   * Müşteriye uygulanan BİRİM fiyat — anlık görüntüden, sunucuda doğrulanır.
   * Seçimli satırda porsiyon + seçenekler dahil; set menüde menünün fiyatı
   * (yemeklere bölüşümü `offlineLines` yapar).
   */
  unitPrice: string;
  /** v2 `CHOICES`: porsiyon/boy kodu (`SaleOption.code`). */
  portion?: string;
  /** v2 `CHOICES`: ek seçenekler (çevrimiçi `AddItemsDto.options` ile aynı). */
  options?: { groupId: string; optionId: string }[];
  /**
   * v2 `CHOICES`: set menü seçimleri. Her yemek kendi satırı olur ve kendi
   * `itemRef`'ini taşır; menünün `itemRef`'i yemeklerin ortak `setMenuId`'si.
   */
  setMenu?: { groupIndex: number; productId: string; itemRef: string }[];
  /**
   * v2 `ORDER_OPS`: "sonra gelsin" — satır `FIRE` ile mutfağa gider. Yalnız
   * `true` gönderilir; hemen giden satırda alan hiç yazılmaz (doğrulayıcı
   * `false`u reddeder, eski merkez alanı tanımaz).
   */
  hold?: true;
}

export interface OpAddItems extends OpBase {
  kind: 'ADD_ITEMS';
  orderRef: string;
  items: OfflineOpItem[];
  /** Mutfağa/bara hemen gönderildi mi (merkez fişi bastı). */
  sent: boolean;
  /** Fiyatların geldiği anlık görüntü. */
  snapshotId: string;
}

export interface OpCancelItem extends OpBase {
  kind: 'CANCEL_ITEM';
  orderRef: string;
  itemRef: string;
  reason: string;
  /** Mutfağa gitmiş satır hazırlandı mı. */
  wasPrepared?: boolean;
}

export interface OpCompItem extends OpBase {
  kind: 'COMP_ITEM';
  orderRef: string;
  itemRef: string;
  /** `COMP_REASONS` anahtarı. */
  reason: string;
  note?: string;
}

export interface OpCancelOrder extends OpBase {
  kind: 'CANCEL_ORDER';
  orderRef: string;
  reason: string;
  wasPrepared?: boolean;
}

export interface OpPay extends OpBase {
  kind: 'PAY';
  orderRef: string;
  method: 'CASH' | 'CARD_POS';
  /** Ondalık metin. */
  amount: string;
}

// ── v2 işlemleri (`ORDER_OPS`) — çevrimiçi uçların kesintideki karşılığı ────

/**
 * Masa taşıma (`POST /orders/:id/transfer`). Hedef masada açık adisyon varsa
 * BİRLEŞTİRİR: hedefteki adisyon kalır, kaynağın satırları ve ödemesi ona
 * geçer, kaynak kapanır (`mergedInto`). Patron hesabı/masası kesintide yok.
 */
export interface OpTransfer extends OpBase {
  kind: 'TRANSFER';
  orderRef: string;
  tableId: string;
}

/**
 * Ürün taşıma (`POST /orders/:id/items/move`). Hedef boşsa yeni adisyon
 * `newOrderRef` ile açılır (Ç-numarası alır); doluysa satırlar oradaki
 * adisyona girer. Tam adet taşınan satır kimliğini korur; bölünen satırın
 * taşınan parçası `newItemRef` olur. Set menü tek parça taşınır (kardeşleri
 * otomatik eklenir, çevrimiçindeki gibi). Ödenmiş adet taşınmaz.
 */
export interface OpMoveItems extends OpBase {
  kind: 'MOVE_ITEMS';
  orderRef: string;
  tableId: string;
  newOrderRef: string;
  items: { itemRef: string; qty: number; newItemRef: string }[];
}

/** Servis edildi (`PATCH /orders/items/:id/status` → SERVED), birden çok satır. */
export interface OpServeItems extends OpBase {
  kind: 'SERVE_ITEMS';
  orderRef: string;
  itemRefs: string[];
}

/** Kişi sayısı (`PATCH /orders/:id/guests`). */
export interface OpSetGuests extends OpBase {
  kind: 'SET_GUESTS';
  orderRef: string;
  guestCount: number;
}

/** Hesap istendi işareti (`POST /orders/:id/request-bill`). */
export interface OpRequestBill extends OpBase {
  kind: 'REQUEST_BILL';
  orderRef: string;
  requested: boolean;
}

/**
 * Bekleyen satırları mutfağa gönder. İki düğme aynı işlem:
 * - "Ateşle" (`POST /orders/:id/fire`): bütün bekleyenler (sonra gelsin dahil);
 * - "Gönder" (`POST /orders/:id/send`): yalnız "Yaz" ile yazılanlar (sonra gelsin hariç).
 * `itemRefs` merkezin bastığı satırlardır; bulut YALNIZ bunları basılmış sayar
 * (kesintide başka cihazın buluta yazdığı, merkezin görmediği satır kuyrukta kalır).
 */
export interface OpFire extends OpBase {
  kind: 'FIRE';
  orderRef: string;
  itemRefs: string[];
}

/** İkramı geri al (`DELETE /orders/items/:id/comp`). */
export interface OpUncompItem extends OpBase {
  kind: 'UNCOMP_ITEM';
  orderRef: string;
  itemRef: string;
}

/**
 * Bedelsiz kapat (`POST /payments/:id/settle-zero`): ödenecek tutar 0 (tamamı
 * ikram / indirim), en az bir canlı satır var, kapora yok, patron hesabı değil.
 * Yetki ödeme almakla aynı (`payment:collect`).
 */
export interface OpSettleZero extends OpBase {
  kind: 'SETTLE_ZERO';
  orderRef: string;
}

export type OfflineOp =
  | OpOpenTable
  | OpOpenTakeaway
  | OpAddItems
  | OpCancelItem
  | OpCompItem
  | OpCancelOrder
  | OpPay
  | OpTransfer
  | OpMoveItems
  | OpServeItems
  | OpSetGuests
  | OpRequestBill
  | OpFire
  | OpUncompItem
  | OpSettleZero;

export type OfflineOpKind = OfflineOp['kind'];

/** Merkezin buluta gönderdiği zarf: işlem + kim imzaladı. */
export interface SignedOfflineOp {
  op: OfflineOp;
  /** İşlemi yapan cihazın izni. */
  grant: string;
  /** `b64url(HMAC-SHA256(izinSırrı, canonicalJson(op)))` */
  mac: string;
  /** Merkezin verdiği sıra numarası. */
  seq: number;
  /** Çevrimdışı geçici numara (yalnız açılış işlemlerinde). */
  offlineNo?: number;
  /**
   * `PACKAGE_FEE`: merkezin bu işlemde paket ücretini HANGİ görüntünün ayarıyla
   * hesapladığı (yalnız ayakta satışta ücreti yeniden hesaplayan işlemler:
   * `OPEN_TAKEAWAY`, `ADD_ITEMS`, `CANCEL_ITEM`). Bulut aynı görüntünün ayarıyla
   * hesaplar — iki taraf aynı rakamı bulur; arada şubenin ayarı değişmiş ya da
   * merkez yeni görüntü almış olsa da. Görüntüde ayar yoksa merkez ücrete
   * dokunmadı, bulut da dokunmaz. Yoksa (eski merkez) bulut eski davranışta.
   * `offlineNo` gibi merkezin ekidir, işlem imzasına girmez; biçimi
   * `isFeeSnapshotId` ile denetlenir.
   */
  feeSnapshotId?: string;
  /**
   * Ücretten söz etmeyen `OPEN_TAKEAWAY`'e merkez görüntünün VARSAYILAN ücretini
   * koydu (kullanıcı kararı 06.12.2026: sessiz istemciye türün varsayılanı,
   * çevrimiçiyle aynı). Damgayla birlikte gelir; bulut damganın görüntüsündeki
   * varsayılanı yazar. Yoksa (eski merkez) bulut sessiz satışa ücret EKLEMEZ —
   * müşteri ücretsiz ödedi. Merkezin ekidir, işlem imzasına girmez.
   */
  feeDefault?: true;
}

/** `SignedOfflineOp.feeSnapshotId` biçimi: görüntü kimliği (izin listesi). */
export function isFeeSnapshotId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value);
}

export type OfflineSyncStatus = 'applied' | 'duplicate' | 'rejected';

export interface OfflineSyncResult {
  opId: string;
  status: OfflineSyncStatus;
  /** Reddin makine kodu (`FORBIDDEN`, `PRICE_MISMATCH`, `ORDER_NOT_FOUND`…). */
  code?: string;
  message?: string;
  /** Açılış işleminde bulut adisyonunun kimliği ve numarası. */
  orderId?: string;
  orderNo?: number | null;
}

export interface OfflineSyncResponse {
  results: OfflineSyncResult[];
}

/** Merkezin bildirdiği durum (`GET /v1/ping`). Sır içermez. */
export interface OfflineHubPing {
  hub: true;
  v: typeof OFFLINE_PROTOCOL_VERSION;
  branchId: string;
  /** `online`: istemciler buluta gitsin. `offline`: merkeze yazsın. `draining`: aktarılıyor, merkeze yazmaya devam. */
  mode: 'online' | 'offline' | 'draining';
  pending: number;
  snapshotAt: string | null;
  /** v2: merkezin VE bulutun desteklediği yetenekler (kesişim). Yoksa yalnız v1. */
  features?: OfflineFeature[];
  /** Ajanın kendi yetenekleri (bulutun kabulünden bağımsız). Yoksa eski ajan. */
  hubCaps?: OfflineHubCap[];
  /**
   * Elle internetsiz kip (06.12.2026, §17): merkez BİLEREK `offline`. İstemci
   * bulut yanıt verse de merkeze geçer. Yoksa kendiliğinden kesinti/çevrimiçi.
   */
  manual?: true;
}

/**
 * Ajanın kendi yetenekleri (`OfflineHubPing.hubCaps`, 06.12.2026):
 *   - `PIN_LOGIN`: `/v1/login` — oturumu kapalı cihaz kesintide PIN ile girer
 *     (cihaz biletiyle; `OfflinePinLoginResult`).
 *   - `AUTO_BILL`: `/v1/bill` `auto: true` alır; kapanışın kendiliğinden fişi kasa
 *     yazıcısının "ödeme alınınca hesap fişi" ayarına uyar (`Printer.autoPrintBill`).
 *   - `MANUAL`: elle internetsiz kip (ajan penceresinden, §17); `ping.manual`.
 */
export type OfflineHubCap = 'AUTO_BILL' | 'PIN_LOGIN' | 'MANUAL';
export const OFFLINE_HUB_CAPS: readonly OfflineHubCap[] = ['AUTO_BILL', 'PIN_LOGIN', 'MANUAL'];

/**
 * Ajan → bulut: elle internetsiz kipi aç/kapat (`POST /agent/offline/manual`,
 * 06.12.2026, §17). PIN'i bulut doğrular (`offline:manual` yetkisi).
 */
export interface OfflineManualRequest {
  on: boolean;
  pin: string;
}

export interface OfflineManualResponse {
  /** Açıksa başlangıç zamanı; kapandıysa `null`. */
  since: string | null;
  /** Açan/kapatan kişinin kısa adı (ajan penceresinde gösterilir). */
  by: string;
}

// ── Doğrulama ve kararlı JSON ────────────────────────────────────────────────

/**
 * Anahtarları sıralı, boşluksuz JSON. İmza bunun üzerinden atılır: aynı işlem
 * her tarafta aynı baytlara dönüşmeli. `undefined` alanlar yazılmaz.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry ?? null)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL_REF = /^local:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONEY = /^\d{1,9}(\.\d{1,2})?$/;

export function isLocalRef(ref: string): boolean {
  return LOCAL_REF.test(ref);
}

/** Bir adisyona/satıra referans: bulut UUID'si ya da `local:` istemci kimliği. */
function isRef(value: unknown): value is string {
  return typeof value === 'string' && (UUID.test(value) || LOCAL_REF.test(value));
}

function text(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && value.trim().length >= min && value.length <= max;
}

/**
 * İşlemin şeklini doğrular (izin listesiyle; bilinmeyen alan reddedilir).
 * Merkez ve sunucu AYNI fonksiyonu çalıştırır — biri kabul edip diğeri
 * reddetmesin. Yetki ve iş kuralları burada değil.
 *
 * @returns hata mesajı, ya da geçerliyse `null`.
 */
export function validateOfflineOp(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'İşlem nesne olmalı';
  const op = raw as Record<string, unknown>;
  if (typeof op.opId !== 'string' || !UUID.test(op.opId)) return 'opId UUID olmalı';
  if (typeof op.at !== 'string' || Number.isNaN(Date.parse(op.at))) return 'at ISO tarih olmalı';
  if (typeof op.by !== 'string' || !UUID.test(op.by)) return 'by kullanıcı kimliği olmalı';

  const allowed: Record<OfflineOpKind, readonly string[]> = {
    OPEN_TABLE: ['orderRef', 'tableId', 'guestCount'],
    OPEN_TAKEAWAY: ['orderRef', 'items', 'snapshotId', 'packageFeeOptionId'],
    ADD_ITEMS: ['orderRef', 'items', 'sent', 'snapshotId'],
    CANCEL_ITEM: ['orderRef', 'itemRef', 'reason', 'wasPrepared'],
    COMP_ITEM: ['orderRef', 'itemRef', 'reason', 'note'],
    CANCEL_ORDER: ['orderRef', 'reason', 'wasPrepared'],
    PAY: ['orderRef', 'method', 'amount'],
    TRANSFER: ['orderRef', 'tableId'],
    MOVE_ITEMS: ['orderRef', 'tableId', 'newOrderRef', 'items'],
    SERVE_ITEMS: ['orderRef', 'itemRefs'],
    SET_GUESTS: ['orderRef', 'guestCount'],
    REQUEST_BILL: ['orderRef', 'requested'],
    FIRE: ['orderRef', 'itemRefs'],
    UNCOMP_ITEM: ['orderRef', 'itemRef'],
    SETTLE_ZERO: ['orderRef'],
  };
  const kind = op.kind as OfflineOpKind;
  const fields = allowed[kind];
  if (!fields) return 'Bilinmeyen işlem türü';
  for (const key of Object.keys(op)) {
    if (!['opId', 'at', 'by', 'kind', ...fields].includes(key)) return `Bilinmeyen alan: ${key}`;
  }
  if (!isRef(op.orderRef)) return 'orderRef geçersiz';

  switch (kind) {
    case 'OPEN_TABLE':
      if (!isLocalRef(op.orderRef as string)) return 'Açılan adisyon yerel kimlik taşımalı';
      if (typeof op.tableId !== 'string' || !UUID.test(op.tableId)) return 'tableId geçersiz';
      if (op.guestCount !== undefined && (!Number.isInteger(op.guestCount) || (op.guestCount as number) < 1 || (op.guestCount as number) > 99)) {
        return 'guestCount 1–99 olmalı';
      }
      return null;
    case 'OPEN_TAKEAWAY':
      if (!isLocalRef(op.orderRef as string)) return 'Açılan adisyon yerel kimlik taşımalı';
      if (op.snapshotId !== undefined && (typeof op.snapshotId !== 'string' || op.snapshotId.length < 8 || op.snapshotId.length > 64)) {
        return 'snapshotId geçersiz';
      }
      if (op.packageFeeOptionId !== undefined) {
        if (typeof op.packageFeeOptionId !== 'string' || !/^[a-z0-9]{1,16}$/.test(op.packageFeeOptionId)) {
          return 'packageFeeOptionId geçersiz';
        }
        if (op.snapshotId === undefined) return 'Paket ücreti için snapshotId gerekir';
      }
      {
        const itemsError = validateItems(op.items);
        if (itemsError) return itemsError;
        // Seçimli satırın fiyatı görüntüye bağlı (porsiyon, ek seçenek, set
        // menü): bulut aynı görüntüyle doğrulasın — `ADD_ITEMS` gibi.
        const choices = (op.items as OfflineOpItem[]).some(
          (item) => item.portion !== undefined || item.options !== undefined || item.setMenu !== undefined,
        );
        if (choices && op.snapshotId === undefined) return 'Seçimli ürün için snapshotId gerekir';
        return null;
      }
    case 'ADD_ITEMS':
      if (typeof op.sent !== 'boolean') return 'sent mantıksal olmalı';
      if (typeof op.snapshotId !== 'string' || op.snapshotId.length < 8 || op.snapshotId.length > 64) return 'snapshotId geçersiz';
      return validateItems(op.items);
    case 'CANCEL_ITEM':
    case 'COMP_ITEM':
      if (!isRef(op.itemRef)) return 'itemRef geçersiz';
      if (!text(op.reason, 2, 200)) return 'Gerekçe 2–200 karakter olmalı';
      if (op.note !== undefined && !text(op.note, 0, 200)) return 'Not en fazla 200 karakter';
      if (op.wasPrepared !== undefined && typeof op.wasPrepared !== 'boolean') return 'wasPrepared mantıksal olmalı';
      return null;
    case 'CANCEL_ORDER':
      if (!text(op.reason, 2, 200)) return 'Gerekçe 2–200 karakter olmalı';
      if (op.wasPrepared !== undefined && typeof op.wasPrepared !== 'boolean') return 'wasPrepared mantıksal olmalı';
      return null;
    case 'PAY':
      if (op.method !== 'CASH' && op.method !== 'CARD_POS') return 'Çevrimdışı yalnız nakit ve kart (elle)';
      if (typeof op.amount !== 'string' || !MONEY.test(op.amount) || Number(op.amount) <= 0) return 'Tutar geçersiz';
      return null;
    case 'TRANSFER':
      if (typeof op.tableId !== 'string' || !UUID.test(op.tableId)) return 'tableId geçersiz';
      return null;
    case 'MOVE_ITEMS': {
      if (typeof op.tableId !== 'string' || !UUID.test(op.tableId)) return 'tableId geçersiz';
      if (typeof op.newOrderRef !== 'string' || !isLocalRef(op.newOrderRef)) return 'newOrderRef yerel kimlik olmalı';
      if (op.newOrderRef === op.orderRef) return 'newOrderRef kaynak adisyondan farklı olmalı';
      if (!Array.isArray(op.items) || op.items.length === 0) return 'En az bir ürün';
      if (op.items.length > OFFLINE_OP_ITEMS_MAX) return `En fazla ${OFFLINE_OP_ITEMS_MAX} satır`;
      const seen = new Set<string>();
      for (const entry of op.items as unknown[]) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'Satır nesne olmalı';
        const line = entry as Record<string, unknown>;
        for (const key of Object.keys(line)) {
          if (!['itemRef', 'qty', 'newItemRef'].includes(key)) return `Bilinmeyen satır alanı: ${key}`;
        }
        if (!isRef(line.itemRef)) return 'itemRef geçersiz';
        if (typeof line.newItemRef !== 'string' || !isLocalRef(line.newItemRef)) return 'newItemRef yerel kimlik olmalı';
        if (!Number.isInteger(line.qty) || (line.qty as number) < 1 || (line.qty as number) > 999) return 'Adet 1–999 olmalı';
        if (seen.has(line.itemRef as string) || seen.has(line.newItemRef)) return 'Aynı satır iki kez seçilmiş';
        seen.add(line.itemRef as string);
        seen.add(line.newItemRef);
      }
      return null;
    }
    case 'SERVE_ITEMS': {
      if (!Array.isArray(op.itemRefs) || op.itemRefs.length === 0) return 'En az bir ürün';
      if (op.itemRefs.length > OFFLINE_OP_ITEMS_MAX) return `En fazla ${OFFLINE_OP_ITEMS_MAX} satır`;
      if (!op.itemRefs.every(isRef)) return 'itemRefs geçersiz';
      if (new Set(op.itemRefs).size !== op.itemRefs.length) return 'Aynı satır iki kez seçilmiş';
      return null;
    }
    case 'SET_GUESTS':
      if (!Number.isInteger(op.guestCount) || (op.guestCount as number) < 1 || (op.guestCount as number) > 99) {
        return 'guestCount 1–99 olmalı';
      }
      return null;
    case 'REQUEST_BILL':
      if (typeof op.requested !== 'boolean') return 'requested mantıksal olmalı';
      return null;
    case 'FIRE': {
      if (!Array.isArray(op.itemRefs) || op.itemRefs.length === 0) return 'En az bir ürün';
      if (op.itemRefs.length > OFFLINE_FIRE_REFS_MAX) return `En fazla ${OFFLINE_FIRE_REFS_MAX} satır`;
      if (!op.itemRefs.every(isRef)) return 'itemRefs geçersiz';
      if (new Set(op.itemRefs).size !== op.itemRefs.length) return 'Aynı satır iki kez seçilmiş';
      return null;
    }
    case 'UNCOMP_ITEM':
      if (!isRef(op.itemRef)) return 'itemRef geçersiz';
      return null;
    case 'SETTLE_ZERO':
      return null;
  }
}

/** Seçim kodları çevrimiçi DTO'larla aynı biçimde (porsiyon kodu, seçenek kimliği). */
const PORTION_CODE = /^[A-Z0-9_]{1,16}$/;
const OPTION_ID = /^[A-Za-z0-9_-]{1,24}$/;
/** Çevrimiçi sınırlar: ürün başına en çok 8 grup × 20 seçenek; set menü 6 grup × 10 seçim. */
const OPTION_CHOICES_MAX = 8 * 20;
const SET_MENU_CHOICES_MAX = 6 * 10;

function validateItems(raw: unknown): string | null {
  if (!Array.isArray(raw) || raw.length === 0) return 'En az bir ürün';
  if (raw.length > OFFLINE_OP_ITEMS_MAX) return `En fazla ${OFFLINE_OP_ITEMS_MAX} satır`;
  const refs = new Set<string>();
  const claim = (ref: string): boolean => {
    if (refs.has(ref)) return false;
    refs.add(ref);
    return true;
  };
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'Satır nesne olmalı';
    const item = entry as Record<string, unknown>;
    for (const key of Object.keys(item)) {
      if (!['itemRef', 'productId', 'qty', 'note', 'unitPrice', 'portion', 'options', 'setMenu', 'hold'].includes(key)) {
        return `Bilinmeyen satır alanı: ${key}`;
      }
    }
    if (typeof item.itemRef !== 'string' || !LOCAL_REF.test(item.itemRef)) return 'itemRef yerel kimlik olmalı';
    if (!claim(item.itemRef)) return 'Aynı satır kimliği iki kez gönderilmiş';
    if (typeof item.productId !== 'string' || !UUID.test(item.productId)) return 'productId geçersiz';
    if (!Number.isInteger(item.qty) || (item.qty as number) < 1 || (item.qty as number) > 99) return 'Adet 1–99 olmalı';
    if (item.note !== undefined && !text(item.note, 1, 200)) return 'Not 1–200 karakter';
    if (typeof item.unitPrice !== 'string' || !MONEY.test(item.unitPrice)) return 'Birim fiyat geçersiz';
    if (item.portion !== undefined && (typeof item.portion !== 'string' || !PORTION_CODE.test(item.portion))) {
      return 'Porsiyon kodu geçersiz';
    }
    if (item.hold !== undefined && item.hold !== true) return 'hold yalnız true olabilir';
    if (item.options !== undefined) {
      if (!Array.isArray(item.options) || item.options.length === 0 || item.options.length > OPTION_CHOICES_MAX) {
        return 'Seçenek listesi geçersiz';
      }
      for (const choice of item.options as unknown[]) {
        const row = choice as Record<string, unknown> | null;
        if (!row || typeof row !== 'object' || Array.isArray(row)) return 'Seçenek nesne olmalı';
        for (const key of Object.keys(row)) if (!['groupId', 'optionId'].includes(key)) return `Bilinmeyen seçenek alanı: ${key}`;
        if (typeof row.groupId !== 'string' || !UUID.test(row.groupId)) return 'Seçenek grubu geçersiz';
        if (typeof row.optionId !== 'string' || !OPTION_ID.test(row.optionId)) return 'Seçenek kimliği geçersiz';
      }
    }
    if (item.setMenu !== undefined) {
      if (item.portion !== undefined || item.options !== undefined) return 'Set menüde porsiyon ya da seçenek seçilmez';
      if (!Array.isArray(item.setMenu) || item.setMenu.length === 0 || item.setMenu.length > SET_MENU_CHOICES_MAX) {
        return 'Set menü seçimi geçersiz';
      }
      for (const choice of item.setMenu as unknown[]) {
        const row = choice as Record<string, unknown> | null;
        if (!row || typeof row !== 'object' || Array.isArray(row)) return 'Set menü seçimi nesne olmalı';
        for (const key of Object.keys(row)) {
          if (!['groupIndex', 'productId', 'itemRef'].includes(key)) return `Bilinmeyen set menü alanı: ${key}`;
        }
        if (!Number.isInteger(row.groupIndex) || (row.groupIndex as number) < 0 || (row.groupIndex as number) > 5) {
          return 'Set menü grubu geçersiz';
        }
        if (typeof row.productId !== 'string' || !UUID.test(row.productId)) return 'Set menü ürünü geçersiz';
        if (typeof row.itemRef !== 'string' || !LOCAL_REF.test(row.itemRef)) return 'Set menü satırı yerel kimlik olmalı';
        if (!claim(row.itemRef)) return 'Aynı satır kimliği iki kez gönderilmiş';
      }
    }
  }
  return null;
}
