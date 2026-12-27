/**
 * KOPYA — kaynak: ari-adisyon-backend/packages/types/src/package-fee.ts.
 * Elle değiştirme; `node scripts/sync-offline-protocol.mjs <backend yolu>` ile yenile.
 * Sözleşme `tests/offline-protocol.test.mjs` içindeki sabit vektörlerle kilitli.
 */
/**
 * PAKET ÜCRETİ — dışarıya giden siparişe eklenen ayrı satır ("Teslimat
 * ücreti ₺50").
 *
 * Ürün fiyatına gömülmez: adisyonda kendi satırı olarak durur
 * (`OrderItem.feeKind = PACKAGE`), böylece ciro, raporlar, hesap fişi ve
 * yazarkasa onu sıradan bir satır gibi toplar; ayın paket geliri ayrıca
 * okunur. Fişte ayrı satır olarak görünmesi bunun içindir.
 *
 * Ayar şube başına (`Branch.packageFee`, JSON). BİRDEN ÇOK SEÇENEK
 * (kullanıcı kararı 29.10.2026): "Dükkandan paket ₺20", "Kurye ≤20 km ₺50",
 * "Kurye 20 km+ ₺80" — kasiyer satışta birini seçer, adisyonda tek ücret
 * satırı olur. Yeni satışta hangisinin seçili geleceği kanala göre
 * (`defaults`). Sunucu satırı `packageFeeQty` ile hesaplar.
 */

/** Sipariş başına tek ücret mi, her ürün adedine mi. */
export type PackageFeeMode = 'ORDER' | 'ITEM'

/** Bir paket ücreti seçeneği. */
export interface PackageFeeOption {
  /**
   * Kısa, kalıcı kimlik — adisyon seçimini bununla tutar
   * (`Order.packageFeeOptionId`). Ad ya da tutar değişse de aynı kalır.
   */
  id: string
  /** Fişte ve adisyonda görünen satır adı. */
  label: string
  /** Birim ücret, ondalık metin ("50.00"). */
  amount: string
  /** KDV, yüz × 100 (%10 → 1000). `null` = işletmenin varsayılan oranı. */
  vatPercent: number | null
  mode: PackageFeeMode
  /** Ürün toplamı bu tutara ULAŞIRSA ücret alınmaz. `null` = eşik yok. */
  freeAbove: string | null
}

/**
 * Satışın türü — yeni satışta hangi seçeneğin seçili geleceğini belirler.
 * `counter`: ayakta satış ve telefonda gel-al; `delivery`: telefonda adrese teslim.
 */
export type PackageFeeKind = 'counter' | 'delivery'

/** Yeni satışta seçili gelen seçeneğin kimliği; `null` = ücret yok. */
export type PackageFeeDefaults = Record<PackageFeeKind, string | null>

export interface PackageFeeSettings {
  enabled: boolean
  options: PackageFeeOption[]
  defaults: PackageFeeDefaults
}

/**
 * Mağazadaki eski mobil sürümün okuduğu TEK ücret biçimi. Oturum profili
 * (`branches[].packageFee`) yeni alanların yanında bunu da taşır
 * (`toPackageFeeProfile`) — eski uygulama ayakta satışta ücreti doğru
 * önizlesin ve "açık" dediğinde sunucu aynı seçeneği yazsın.
 */
export interface LegacyPackageFee {
  label: string
  amount: string
  vatPercent: number | null
  mode: PackageFeeMode
  freeAbove: string | null
  /** Yeni ayakta satışta ücret seçili gelir. */
  autoOn: boolean
}

export type PackageFeeProfile = PackageFeeSettings & LegacyPackageFee

export const PACKAGE_FEE_LABEL_MAX = 40
export const PACKAGE_FEE_OPTIONS_MAX = 8
/**
 * Varsayılan satır adı. "Servis" geçmez (kullanıcı kararı 29.10.2026):
 * 30.01.2026'dan beri lokanta/kafede "servis, masa, kuver ve benzeri adlarla"
 * ek ücret yasak (Fiyat Etiketi Yönetmeliği 8/6). Eski ayarlarda kayıtlı ad
 * olduğu gibi kalır.
 */
export const PACKAGE_FEE_DEFAULT_LABEL = 'Teslimat ücreti'
/** Kimlik biçimi: küçük harf + rakam, en fazla 16. */
export const PACKAGE_FEE_OPTION_ID = /^[a-z0-9]{1,16}$/
/**
 * Tek ücretli eski ayardan okunan seçeneğin kimliği. Seçenek kimliği
 * olmayan eski açık adisyon da bu seçeneğe bağlanır.
 */
export const LEGACY_PACKAGE_FEE_OPTION_ID = 'default'

export const PACKAGE_FEE_DEFAULTS: PackageFeeSettings = {
  enabled: false,
  options: [],
  defaults: { counter: null, delivery: null },
}

const MONEY = /^\d{1,9}(\.\d{1,2})?$/

/** "50" / "50.5" / "50.50" → kuruş. Geçersizse `null`. Kayan nokta yok. */
export function moneyToMinor(value: string): number | null {
  if (!MONEY.test(value)) return null
  const [whole = '0', fraction = ''] = value.split('.')
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
}

function record(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
}

/**
 * Tek seçenek — kimliği verilir (eski biçimde sabit). Tutarı olmayan seçenek
 * yok sayılır: sıfır liralık satır fişe basılmasın.
 */
function parseOption(source: Record<string, unknown>, id: string): PackageFeeOption | null {
  const amount = typeof source.amount === 'string' && moneyToMinor(source.amount) !== null ? source.amount : null
  if (amount === null || (moneyToMinor(amount) ?? 0) <= 0) return null
  const freeAbove =
    typeof source.freeAbove === 'string' && (moneyToMinor(source.freeAbove) ?? 0) > 0 ? source.freeAbove : null
  const label =
    typeof source.label === 'string' && source.label.trim()
      ? source.label.trim().slice(0, PACKAGE_FEE_LABEL_MAX)
      : PACKAGE_FEE_DEFAULT_LABEL
  const vat = source.vatPercent
  return {
    id,
    label,
    amount,
    vatPercent: typeof vat === 'number' && Number.isInteger(vat) && vat >= 0 && vat <= 10000 ? vat : null,
    mode: source.mode === 'ITEM' ? 'ITEM' : 'ORDER',
    freeAbove,
  }
}

/**
 * Veritabanındaki JSON'dan ayar — eksik ya da bozuk alan varsayılana düşer,
 * böylece eski bir kayıt ya da elle düzeltilmiş bir satır kasayı kırmaz.
 *
 * İKİ BİÇİM okunur: yeni (`options` + `defaults`) ve 29.10.2026 öncesinin
 * tek ücreti (`label`, `amount`, `autoOn`…). Eskisi tek seçenek olur
 * (`LEGACY_PACKAGE_FEE_OPTION_ID`): ayakta satışta `autoOn` kadar, adrese
 * teslimde hep seçili — eski davranışın aynısı.
 */
export function parsePackageFeeSettings(raw: unknown): PackageFeeSettings {
  const source = record(raw)
  if (!Array.isArray(source.options)) {
    const only = parseOption(source, LEGACY_PACKAGE_FEE_OPTION_ID)
    return {
      enabled: source.enabled === true && only !== null,
      options: only ? [only] : [],
      defaults: { counter: only && source.autoOn === true ? only.id : null, delivery: only?.id ?? null },
    }
  }

  const options: PackageFeeOption[] = []
  for (const entry of source.options) {
    if (options.length >= PACKAGE_FEE_OPTIONS_MAX) break
    const row = record(entry)
    const id = typeof row.id === 'string' && PACKAGE_FEE_OPTION_ID.test(row.id) ? row.id : null
    if (id === null || options.some((option) => option.id === id)) continue
    const option = parseOption(row, id)
    if (option) options.push(option)
  }
  const defaults = record(source.defaults)
  const pick = (value: unknown) =>
    typeof value === 'string' && options.some((option) => option.id === value) ? value : null
  return {
    enabled: source.enabled === true && options.length > 0,
    options,
    defaults: { counter: pick(defaults.counter), delivery: pick(defaults.delivery) },
  }
}

export function findPackageFeeOption(settings: PackageFeeSettings, id: string | null): PackageFeeOption | null {
  return id === null ? null : (settings.options.find((option) => option.id === id) ?? null)
}

/**
 * Adisyonun seçtiği seçenek (`Order.packageFeeOptionId`). Seçeneksiz açık
 * adisyon 29.10.2026 öncesinden: eski tek ücret
 * (`LEGACY_PACKAGE_FEE_OPTION_ID`), o da yoksa ilk seçenek. Seçenek ayardan
 * silindiyse ya da ayar kapalıysa `null`. Sunucu satırı, kasa seçiciyi bununla.
 */
export function chosenPackageFeeOption(settings: PackageFeeSettings, optionId: string | null): PackageFeeOption | null {
  if (!settings.enabled) return null
  if (optionId !== null) return findPackageFeeOption(settings, optionId)
  return findPackageFeeOption(settings, LEGACY_PACKAGE_FEE_OPTION_ID) ?? settings.options[0] ?? null
}

/** Bu tür satışta seçili gelen seçenek; varsayılanı "yok" ise `null`. */
export function defaultPackageFeeOption(settings: PackageFeeSettings, kind: PackageFeeKind): PackageFeeOption | null {
  return settings.enabled ? findPackageFeeOption(settings, settings.defaults[kind]) : null
}

/**
 * Seçenek söylemeden "ücret açık" diyen istemci (mağazadaki eski mobil sürüm):
 * türün varsayılanı, o "yok" ise ilk seçenek. Profildeki ayna da aynı
 * seçeneği gösterir (`toPackageFeeProfile`), önizleme ile satır tutar.
 */
export function fallbackPackageFeeOption(settings: PackageFeeSettings, kind: PackageFeeKind): PackageFeeOption | null {
  if (!settings.enabled) return null
  return defaultPackageFeeOption(settings, kind) ?? settings.options[0] ?? null
}

/** Oturum profili: yeni ayar + eski mobil sürümün okuduğu tek ücret aynası. */
export function toPackageFeeProfile(settings: PackageFeeSettings): PackageFeeProfile {
  const mirror = fallbackPackageFeeOption({ ...settings, enabled: true }, 'counter')
  return {
    ...settings,
    label: mirror?.label ?? PACKAGE_FEE_DEFAULT_LABEL,
    amount: mirror?.amount ?? '0.00',
    vatPercent: mirror?.vatPercent ?? null,
    mode: mirror?.mode ?? 'ORDER',
    freeAbove: mirror?.freeAbove ?? null,
    autoOn: settings.defaults.counter !== null,
  }
}

/** Ücretin hesaplandığı ürün satırı (ücret satırının kendisi DEĞİL, iptaller hariç). */
export interface PackageFeeLine {
  qty: number
  /** Birim fiyat, ondalık metin. */
  unitPrice: string
  /**
   * Set menü yemeği: aynı `setMenuId`'li satırlar TEK ürün sayılır — menü
   * kaç yemekli olursa olsun ücret menü başına bir (× menü adedi).
   */
  setMenuId?: string | null | undefined
}

/**
 * `ITEM` modunda ücretlendirilen adet: set menü dışı satırların adetleri +
 * her set menü için menü adedi (yemekleri ayrı sayılmaz). Kullanıcı kararı
 * 25.10.2026: "Menü başına bir" — 3 yemekli "3'lü Menü" ×2 → 2 adet.
 */
export function packageFeeUnits(lines: readonly PackageFeeLine[]): number {
  let units = 0
  const menus = new Map<string, number>()
  for (const line of lines) {
    if (line.setMenuId) {
      // Menünün bütün yemekleri menü adediyle yazılır; yine de en büyüğü alınır.
      menus.set(line.setMenuId, Math.max(menus.get(line.setMenuId) ?? 0, line.qty))
    } else {
      units += line.qty
    }
  }
  for (const qty of menus.values()) units += qty
  return units
}

/**
 * Seçilen ücret satırının adedi; `0` = satır olmamalı.
 *
 * - Sepet boş → 0.
 * - Eşik: ürün toplamı (indirimden ÖNCE, ücret hariç) eşiğe ulaştıysa → 0.
 * - `ORDER` → 1, `ITEM` → ürün adetlerinin toplamı (set menü menü başına bir,
 *   `packageFeeUnits`).
 *
 * Ayarın açık olup olmadığına çağıran bakar (`defaultPackageFeeOption`,
 * `fallbackPackageFeeOption` kapalı ayarda `null` döner).
 */
export function packageFeeQty(option: PackageFeeOption, lines: readonly PackageFeeLine[]): number {
  const units = packageFeeUnits(lines)
  if (units <= 0) return 0
  if (option.freeAbove !== null) {
    const threshold = moneyToMinor(option.freeAbove) ?? 0
    const gross = lines.reduce((sum, line) => sum + (moneyToMinor(line.unitPrice) ?? 0) * line.qty, 0)
    if (threshold > 0 && gross >= threshold) return 0
  }
  return option.mode === 'ITEM' ? units : 1
}

/** Seçeneğin bu sepette tutacağı ücret, kuruş — kasa ucuz seçeneği bununla ayırır. */
export function packageFeeMinor(option: PackageFeeOption, lines: readonly PackageFeeLine[]): number {
  return packageFeeQty(option, lines) * (moneyToMinor(option.amount) ?? 0)
}

/**
 * `packageFeeTarget` girdisi: adisyonun bir satırı (ücret satırının kendisi
 * dahil). Hesabı API (`syncPackageFee`) ve yerel merkez (ajan) AYNI fonksiyonla
 * yapar — çevrimdışı satışın toplamı aktarımda buluttakiyle birebir tutsun.
 */
export interface PackageFeeTargetLine extends PackageFeeLine {
  /** Bu satır ücret satırı mı (`feeKind = PACKAGE`). */
  fee: boolean
  /** İptal edilmiş satır — hiç sayılmaz. */
  cancelled: boolean
  /**
   * İkram edilmiş satır. Ücreti ve eşik brütünü ETKİLEMEZ (ikram sayılır) —
   * alan yalnız bu kuralı çağıranın açıkça yazması ve testlerin göstermesi için.
   */
  comped?: boolean | undefined
}

export interface PackageFeeTarget {
  /** Hesapta kullanılan seçenek; ayar kapalı / anahtar kapalı / seçenek yoksa `null`. */
  option: PackageFeeOption | null
  /** Ücretin hesaba göre adedi (ödenmiş adet hariç). `0` = satır olmamalı. */
  wanted: number
  /** Satırın olması gereken adedi: `max(wanted, ödenmiş adet)` — ödenmiş adet geri alınmaz. */
  qty: number
}

/**
 * Adisyonun paket ücreti satırı olması gereken adet — `OrdersService.syncPackageFee`
 * ile ajanın `hub-state.ts` dosyasının TEK ortak kuralı.
 *
 * - `on`: adisyonun paket ücreti anahtarı açık VE kanalı ücretli kanal (çağıran bakar).
 * - Sayılan satırlar: iptal edilmemiş, ücret satırı olmayanlar. İKRAM EDİLMİŞ
 *   satır da sayılır (ikram ücreti düşürmez); eşik brütü indirimden önce, ücret hariç.
 * - Eşik `>=` (tam eşikte ücret yok), hesap kuruş (tam sayı).
 * - `paidQty`: ücret satırında yazarkasada ödenmiş adet — satır bunun altına inmez.
 */
export function packageFeeTarget(
  settings: PackageFeeSettings,
  on: boolean,
  optionId: string | null,
  lines: readonly PackageFeeTargetLine[],
  paidQty: number,
): PackageFeeTarget {
  const option = on ? chosenPackageFeeOption(settings, optionId) : null
  const products = lines.filter((line) => !line.cancelled && !line.fee)
  const wanted = option ? packageFeeQty(option, products) : 0
  return { option, wanted, qty: Math.max(wanted, paidQty) }
}
