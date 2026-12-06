/**
 * KOPYA — kaynak: ari-adisyon-backend/packages/types/src/portions.ts.
 * Elle değiştirme; `node scripts/sync-offline-protocol.mjs <backend yolu>` ile yenile.
 * Sözleşme `tests/offline-protocol.test.mjs` içindeki sabit vektörlerle kilitli.
 */
/**
 * PORSİYON — işletmenin tanımladığı porsiyon türleri (kullanıcı kararları
 * 22.10.2026).
 *
 * Varsayılan dört tür: Yarım (×0,5), 1,5 porsiyon, 2 porsiyon, 2,5 porsiyon.
 * İşletme Ayarlar → Porsiyonlar'da tür EKLER/SİLER, adını ("Double") ve
 * çarpanını (stok + otomatik fiyat) değiştirir, açıp kapatır. "Tam" (×1) bir
 * tür değildir: ürünün normal fiyatı.
 *
 * Ürün, türün KODUNA fiyat yazar (`ProductPortion`). Sipariş alırken seçilen
 * türün adı, fiyatı ve ÇARPANI satıra donar (`OrderItem.productName`,
 * `unitPrice`, `portionFactor`): ayar sonradan değişse de satılmış satırın
 * fişi ve stok düşümü değişmez.
 */
export const PORTION_TYPES_MAX = 8;
/** Boy listesinin sınırı (temel boy dahil). */
export const SIZE_TYPES_MAX = 8;
/**
 * Ürünün saklayabileceği porsiyon/boy fiyatı sayısı: iki liste birden. Ürün
 * ya porsiyonlu ya boylu satılır; öteki listenin eski fiyatı saklı kalabilir.
 */
export const PRODUCT_PORTION_PRICES_MAX = PORTION_TYPES_MAX + SIZE_TYPES_MAX;
export const PORTION_LABEL_MAX = 24;
export const PORTION_FACTOR_MIN = 0.1;
export const PORTION_FACTOR_MAX = 10;
/** Tür kodu: varsayılanlar okunur ad (HALF…), eklenenler ekranın ürettiği kısa kod. */
export const PORTION_CODE_PATTERN = /^[A-Z0-9_]{1,16}$/;

export interface PortionType {
  code: string;
  label: string;
  /** Tam porsiyona göre kat (yarım = 0,5). Stok ve otomatik fiyat bunu kullanır. */
  factor: number;
  enabled: boolean;
}

/**
 * BOY ekleme davranışı (kullanıcı kararı 16.11.2026, işletme ayarı):
 * `BASE` — ürüne dokunmak temel boyu ekler, öteki boylar kısayolla;
 * `ASK` — dokununca boy sorulur.
 */
export const SIZE_ADD_MODES = ['BASE', 'ASK'] as const;
export type SizeAddMode = (typeof SIZE_ADD_MODES)[number];

/**
 * İÇECEK BOYLARI (kullanıcı kararları 16.11.2026) — Küçük / Orta / Büyük,
 * Short / Tall / Grande… Porsiyonla aynı altyapı (ürüne fiyat, satıra donan
 * ad/fiyat/çarpan, reçetede boya göre miktar), ama ayrı liste: ürün ya
 * porsiyonlu ya boylu satılır.
 *
 * Porsiyondan farkı: "Tam" yok, TEMEL BOY var (`base`, çarpanı 1). Temel boyun
 * fiyatı ürünün satış fiyatıdır; satırda o da kodla gider ("Latte (Orta)") —
 * barista boyu her fişte görür. Varsayılan KAPALI: restoran etkilenmez.
 */
export interface SizeSettings {
  enabled: boolean;
  addMode: SizeAddMode;
  /** Temel boyun kodu (`types` içinde, çarpanı 1, kapatılamaz). */
  base: string;
  /** Ekranda bu sırayla (kata göre artan). Temel boy dahil. */
  types: PortionType[];
}

export interface PortionSettings {
  /** Porsiyon satışı açık mı (kapalıyken her ürün tam eklenir). */
  enabled: boolean;
  /** Ekranda bu sırayla (kata göre artan önerilir). */
  types: PortionType[];
  /** İçecek boyları (Ayarlar → Boylar). */
  sizes: SizeSettings;
}

export interface ProductPortion {
  /** `PortionType.code`. */
  code: string;
  /** KDV dahil, 2 ondalık metin. */
  price: string;
}

export const DEFAULT_PORTION_TYPES: readonly PortionType[] = [
  { code: 'HALF', label: 'Yarım', factor: 0.5, enabled: true },
  { code: 'ONE_HALF', label: '1,5 porsiyon', factor: 1.5, enabled: true },
  { code: 'DOUBLE', label: '2 porsiyon', factor: 2, enabled: true },
  { code: 'TWO_HALF', label: '2,5 porsiyon', factor: 2.5, enabled: true },
];

/** Varsayılan boylar: kodlar porsiyon kodlarıyla çakışmaz (eklenen porsiyon `P…`, boy `S…`). */
export const DEFAULT_SIZE_TYPES: readonly PortionType[] = [
  { code: 'SMALL', label: 'Küçük', factor: 0.75, enabled: true },
  { code: 'MEDIUM', label: 'Orta', factor: 1, enabled: true },
  { code: 'LARGE', label: 'Büyük', factor: 1.25, enabled: true },
];
export const DEFAULT_SIZE_BASE = 'MEDIUM';

export function defaultSizeSettings(): SizeSettings {
  return {
    enabled: false,
    addMode: 'BASE',
    base: DEFAULT_SIZE_BASE,
    types: DEFAULT_SIZE_TYPES.map((type) => ({ ...type })),
  };
}

export function defaultPortionSettings(): PortionSettings {
  return {
    enabled: true,
    types: DEFAULT_PORTION_TYPES.map((type) => ({ ...type })),
    sizes: defaultSizeSettings(),
  };
}

export function isPortionCode(value: unknown): value is string {
  return typeof value === 'string' && PORTION_CODE_PATTERN.test(value);
}

function cleanFactor(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < PORTION_FACTOR_MIN || n > PORTION_FACTOR_MAX) return null;
  return Math.round(n * 100) / 100;
}

/**
 * Saklanan JSON → ayar. Kayıt yoksa varsayılan dört tür. Bozuk tür atılır;
 * kod tekrarı, en çok 8 tür. Eski biçim (`types` kod→ayar nesnesi) de okunur.
 */
export function parsePortionSettings(raw: unknown): PortionSettings {
  const settings = defaultPortionSettings();
  if (!raw || typeof raw !== 'object') return settings;
  const value = raw as { enabled?: unknown; types?: unknown; sizes?: unknown };
  if (typeof value.enabled === 'boolean') settings.enabled = value.enabled;

  if (Array.isArray(value.types)) {
    const seen = new Set<string>();
    settings.types = [];
    for (const entry of value.types) {
      if (!entry || typeof entry !== 'object' || settings.types.length >= PORTION_TYPES_MAX) continue;
      const { code, label, factor, enabled } = entry as Record<string, unknown>;
      const cleanLabel = typeof label === 'string' ? label.trim().slice(0, PORTION_LABEL_MAX) : '';
      const cleanedFactor = cleanFactor(factor);
      if (!isPortionCode(code) || seen.has(code) || !cleanLabel || cleanedFactor === null) continue;
      seen.add(code);
      settings.types.push({ code, label: cleanLabel, factor: cleanedFactor, enabled: enabled !== false });
    }
  } else if (value.types && typeof value.types === 'object') {
    // Eski biçim: { HALF: { enabled, label } } — varsayılan türlerin üstüne.
    for (const type of settings.types) {
      const entry = (value.types as Record<string, unknown>)[type.code];
      if (!entry || typeof entry !== 'object') continue;
      const { enabled, label } = entry as { enabled?: unknown; label?: unknown };
      if (typeof enabled === 'boolean') type.enabled = enabled;
      if (typeof label === 'string' && label.trim()) type.label = label.trim().slice(0, PORTION_LABEL_MAX);
    }
  }
  settings.sizes = parseSizeSettings(value.sizes, new Set(settings.types.map((type) => type.code)));
  return settings;
}

/**
 * Saklanan boy ayarı → temiz ayar. Kayıt yoksa varsayılan (kapalı). Porsiyon
 * koduyla çakışan boy atılır (satırdaki kod tek türü göstermeli). Temel boy
 * her zaman var, açık ve ×1: bulunamazsa ilk boy temel olur.
 */
export function parseSizeSettings(raw: unknown, portionCodes: ReadonlySet<string> = new Set()): SizeSettings {
  const sizes = defaultSizeSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return sizes;
  const value = raw as { enabled?: unknown; addMode?: unknown; base?: unknown; types?: unknown };
  if (typeof value.enabled === 'boolean') sizes.enabled = value.enabled;
  if (typeof value.addMode === 'string' && (SIZE_ADD_MODES as readonly string[]).includes(value.addMode)) {
    sizes.addMode = value.addMode as SizeAddMode;
  }
  if (Array.isArray(value.types)) {
    const seen = new Set<string>();
    const types: PortionType[] = [];
    for (const entry of value.types) {
      if (!entry || typeof entry !== 'object' || types.length >= SIZE_TYPES_MAX) continue;
      const { code, label, factor, enabled } = entry as Record<string, unknown>;
      const cleanLabel = typeof label === 'string' ? label.trim().slice(0, PORTION_LABEL_MAX) : '';
      const cleanedFactor = cleanFactor(factor);
      if (!isPortionCode(code) || seen.has(code) || portionCodes.has(code) || !cleanLabel || cleanedFactor === null) {
        continue;
      }
      seen.add(code);
      types.push({ code, label: cleanLabel, factor: cleanedFactor, enabled: enabled !== false });
    }
    if (types.length > 0) sizes.types = types;
  }
  // Varsayılan boy kodu da porsiyon koduyla çakışmamalı (API'den yazılmış bir
  // "LARGE" porsiyonu). Hiç boy kalmazsa boy satışı kapalı.
  sizes.types = sizes.types.filter((type) => !portionCodes.has(type.code));
  if (sizes.types.length === 0) {
    sizes.enabled = false;
    return sizes;
  }
  const wanted = typeof value.base === 'string' ? value.base : sizes.base;
  const base = sizes.types.find((type) => type.code === wanted) ?? sizes.types[0];
  if (base) {
    sizes.base = base.code;
    base.factor = 1;
    base.enabled = true;
  }
  return sizes;
}

/** Bu kodun türü satışta mı: satış açık, tür var ve açık. Porsiyon ya da boy. */
export function offeredPortionType(settings: PortionSettings, code: string): PortionType | null {
  const portion = settings.enabled ? settings.types.find((row) => row.code === code) : undefined;
  if (portion) return portion.enabled ? portion : null;
  const size = settings.sizes.enabled ? settings.sizes.types.find((row) => row.code === code) : undefined;
  return size && size.enabled ? size : null;
}

/** Kodun türü (açık/kapalı fark etmez) — ad göstermek için; bilinmeyen kod `null`. */
export function portionTypeByCode(settings: PortionSettings, code: string): PortionType | null {
  return (
    settings.types.find((row) => row.code === code) ?? settings.sizes.types.find((row) => row.code === code) ?? null
  );
}

/** Bu kod bir BOY mu (porsiyon değil). */
export function isSizeCode(settings: PortionSettings, code: string): boolean {
  return settings.sizes.types.some((row) => row.code === code);
}

export type SaleOptionKind = 'full' | 'portion' | 'size';

/** Ürünün satıştaki bir seçeneği — porsiyon, tam ya da boy. */
export interface SaleOption {
  /** Satıra giden kod (`OrderItem.portion`); `null` = tam porsiyon. */
  code: string | null;
  label: string;
  /** KDV dahil, 2 ondalık metin. */
  price: string;
  /** Stok çarpanı (`OrderItem.portionFactor`). */
  factor: number;
  kind: SaleOptionKind;
}

function money(value: string | number): string {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(2) : String(value);
}

/**
 * ÜRÜNÜN SATIŞ SEÇENEKLERİ — tek kural: kasa, garson, mobil, QR menü ve API
 * (`OrdersService`) aynı listeyi kullanır; biri ayrışırsa ekranda görünen boy
 * satılamaz ya da fiyatı farklı yazılır.
 *
 *   - BOYLU ürün (boy satışı açık + temel dışında en az bir açık boyun fiyatı
 *     var): temel boy (ürün fiyatı) + fiyatlı açık boylar. "Tam" yok.
 *   - PORSİYONLU ürün (porsiyon satışı açık + fiyatlı açık porsiyon var):
 *     porsiyonlar + Tam (`code: null`, ürün fiyatı).
 *   - Hiçbiri: boş liste (ürün tek fiyatla satılır).
 *
 * Boy porsiyondan önce gelir: ürün iki listeden fiyat taşıyorsa (eski kayıt)
 * boylu sayılır. Sıra çarpana göre artan.
 */
export function saleOptions(
  product: { price: string | number; portions?: unknown },
  settings: PortionSettings = defaultPortionSettings(),
  fullLabel = 'Tam',
): SaleOption[] {
  const priced = new Map(parsePortions(product.portions).map((row) => [row.code, row.price]));
  const byFactor = (a: SaleOption, b: SaleOption) => a.factor - b.factor;

  const sizes = settings.sizes;
  if (sizes.enabled) {
    const extra = sizes.types.filter((type) => type.enabled && type.code !== sizes.base && priced.has(type.code));
    if (extra.length > 0) {
      return sizes.types
        .filter((type) => type.enabled && (type.code === sizes.base || priced.has(type.code)))
        .map((type): SaleOption => ({
          code: type.code,
          label: type.label,
          price: type.code === sizes.base ? money(product.price) : (priced.get(type.code) as string),
          factor: type.code === sizes.base ? 1 : type.factor,
          kind: 'size',
        }))
        .sort(byFactor);
    }
  }

  if (!settings.enabled) return [];
  const offered = settings.types.flatMap((type): SaleOption[] => {
    const price = priced.get(type.code);
    return price && type.enabled ? [{ code: type.code, label: type.label, price, factor: type.factor, kind: 'portion' }] : [];
  });
  if (offered.length === 0) return [];
  return [...offered, { code: null, label: fullLabel, price: money(product.price), factor: 1, kind: 'full' as const }].sort(
    byFactor,
  );
}

/** Seçenekler boy mu (boylu üründe "Tam" yok, varsayılan temel boy). */
export function isSizedOptions(options: readonly SaleOption[]): boolean {
  return options.some((option) => option.kind === 'size');
}

/**
 * Ürüne DOKUNUNCA eklenecek seçenek: boylu üründe temel boy, öteki her üründe
 * tam (`null`). Boy sorulan işletmede (`addMode: 'ASK'`) ekran önce sorar.
 */
export function defaultSaleCode(options: readonly SaleOption[], settings: PortionSettings): string | null {
  if (!isSizedOptions(options)) return null;
  return options.find((option) => option.code === settings.sizes.base)?.code ?? options[0]?.code ?? null;
}

const MONEY = /^\d{1,9}(\.\d{1,2})?$/;

/**
 * Ürünün saklanan porsiyon fiyatları → temiz liste: bozuk kod/fiyat, sıfır ve
 * tekrar atılır, en çok 8. Hangisinin SATIŞTA olduğu işletmenin ayarına göre
 * (`offeredPortionType`); silinen türün fiyatı saklı kalır ama sorulmaz.
 */
export function parsePortions(raw: unknown): ProductPortion[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ProductPortion[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || out.length >= PRODUCT_PORTION_PRICES_MAX) continue;
    const { code, price } = entry as { code?: unknown; price?: unknown };
    if (!isPortionCode(code) || seen.has(code)) continue;
    if (typeof price !== 'string' || !MONEY.test(price) || !(Number(price) > 0)) continue;
    seen.add(code);
    out.push({ code, price: Number(price).toFixed(2) });
  }
  return out;
}

/** Reçete miktarı: `RecipeLine.quantity` ile aynı biçim (`Decimal(14, 4)`). */
const RECIPE_QTY = /^\d{1,10}(\.\d{1,4})?$/;

/**
 * REÇETEDE PORSİYON MİKTARI (kullanıcı kararı 12.11.2026): reçete satırı her
 * porsiyon için ayrı miktar taşıyabilir — "tam 300 g, 1,5 porsiyon 400 g".
 * Saklanan yalnız ELLE yazılan porsiyondur; yazılmayan porsiyon eskisi gibi
 * `miktar × porsiyon katı` düşer (`inventory/deduction/portion-quantity.ts`).
 *
 * Saklanan/gelen JSON → temiz nesne: geçersiz kod ya da miktar atılır, en çok
 * 16 anahtar (porsiyon + boy). Miktar 4 ondalığa kadar metin.
 *
 * SIFIR (kullanıcı kararı 16.11.2026): "bu boyda/porsiyonda kullanılmaz" —
 * küçük bardak yalnız Küçük'te, büyük bardak yalnız Büyük'te düşer. Düşüm ve
 * stok ayırma sıfır satırı atlar (boş hareket yazılmaz).
 */
export function parsePortionQuantities(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let count = 0;
  for (const [code, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= PRODUCT_PORTION_PRICES_MAX) break;
    if (!isPortionCode(code)) continue;
    if (typeof value !== 'string' || !RECIPE_QTY.test(value) || !(Number(value) >= 0)) continue;
    out[code] = value;
    count += 1;
  }
  return out;
}
