/**
 * KOPYA — kaynak: ari-adisyon-backend/packages/types/src/product-options.ts.
 * Elle değiştirme; `node scripts/sync-offline-protocol.mjs <backend yolu>` ile yenile.
 * Sözleşme `tests/offline-protocol.test.mjs` içindeki sabit vektörlerle kilitli.
 */
/**
 * EK SEÇENEKLER — ekstra shot, şurup, süt türü (kullanıcı kararları
 * 16.11.2026).
 *
 * Şube menüsünde PAYLAŞILAN gruplar ("Süt seçimi", "Şurup", "Ekstra") bir kez
 * tanımlanır ve ürünlere bağlanır (`TenantProduct.optionGroupIds`). Grup
 * en az / en çok seçimi söyler: 0–1 isteğe bağlı tek, 1–1 zorunlu tek, 0–3
 * çoklu. Seçeneğin fiyatı tek fiyat; isteyen işletme boy başına fiyat yazar
 * (`sizePrices`, Toast "size pricing" gibi) — yazılmayan boy tek fiyatı alır.
 *
 * STOK (isteğe bağlı): seçenek bir stok kalemini düşer (`stockItemId` +
 * `stockQty`, kalemin TEMEL biriminde, boy çarpanıyla). "Yerine" seçeneği
 * (`replacesStockItemId`) reçetedeki o malzemeyi düşmeyi bırakır — inek sütü
 * yerine yulaf sütü.
 *
 * Satış anında seçim satıra DONAR (`OrderItem.options`), ad ve fiyat da:
 * "Latte (Büyük) · Yulaf sütü, Ekstra shot", birim fiyat seçenekler dahil.
 * Kasa, garson, mobil, QR ve `OrdersService` aynı kuralı kullanır
 * (`resolveOptionChoices`): ekranın gösterdiği fiyat satılan fiyattır.
 */

export const OPTION_GROUPS_PER_BRANCH_MAX = 50;
export const OPTIONS_PER_GROUP_MAX = 20;
export const OPTION_GROUPS_PER_PRODUCT_MAX = 8;
export const OPTION_GROUP_NAME_MAX = 40;
export const OPTION_NAME_MAX = 40;
/** Seçenek kimliği: ekranın ürettiği kısa kod; grubun içinde tekil. */
export const OPTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,24}$/;

export interface ProductOption {
  id: string;
  name: string;
  /** Ürün fiyatına EKLENEN tutar, KDV dahil, 2 ondalık metin; '0.00' olabilir (ücretsiz seçim). */
  price: string;
  /** Boy kodu → fiyat (`SizeSettings` kodları). Yazılmayan boy `price`'ı alır. */
  sizePrices: Record<string, string>;
  /** Düşülecek stok kalemi (aynı şube); `null` = stok yok. */
  stockItemId: string | null;
  /** Kalemin temel biriminde miktar (ml, g, adet), 4 ondalığa kadar; `stockItemId` varsa zorunlu. */
  stockQty: string | null;
  /** Reçetede düşmeyi BIRAKILACAK malzeme ("yerine"); `null` = ek. */
  replacesStockItemId: string | null;
  enabled: boolean;
}

export interface ProductOptionGroupView {
  id: string;
  name: string;
  minSelect: number;
  maxSelect: number;
  options: ProductOption[];
  sort: number;
}

/** Sipariş isteğinde bir seçim. */
export interface OptionChoice {
  groupId: string;
  optionId: string;
}

/** Satıra donan seçim (`OrderItem.options`). */
export interface OrderItemOption {
  group: string;
  name: string;
  /** Bu satışta eklenen tutar (boy fiyatı uygulanmış). */
  price: string;
  stockItemId?: string | undefined;
  stockQty?: string | undefined;
  replacesStockItemId?: string | undefined;
}

const MONEY = /^\d{1,9}(\.\d{1,2})?$/;
const QTY = /^\d{1,10}(\.\d{1,4})?$/;
const CODE = /^[A-Z0-9_]{1,16}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanMoney(value: unknown): string | null {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!MONEY.test(text)) return null;
  return Number(text).toFixed(2);
}

/**
 * Saklanan/gelen seçenek listesi → temiz liste. Bozuk seçenek ATILIR (okuma);
 * yazmada servis "atılan var mı" diye uzunluğu karşılaştırır ve 400 verir.
 * Tekrarlanan kimlik, en çok 20.
 */
export function parseOptionList(raw: unknown): ProductOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ProductOption[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || out.length >= OPTIONS_PER_GROUP_MAX) continue;
    const value = entry as Record<string, unknown>;
    const id = typeof value.id === 'string' ? value.id : '';
    const name = typeof value.name === 'string' ? value.name.trim().slice(0, OPTION_NAME_MAX) : '';
    const price = cleanMoney(value.price ?? '0');
    if (!OPTION_ID_PATTERN.test(id) || seen.has(id) || !name || price === null) continue;

    const sizePrices: Record<string, string> = {};
    if (value.sizePrices && typeof value.sizePrices === 'object' && !Array.isArray(value.sizePrices)) {
      for (const [code, amount] of Object.entries(value.sizePrices as Record<string, unknown>).slice(0, 8)) {
        const clean = cleanMoney(amount);
        if (CODE.test(code) && clean !== null) sizePrices[code] = clean;
      }
    }
    const stockItemId = typeof value.stockItemId === 'string' && UUID.test(value.stockItemId) ? value.stockItemId : null;
    const qtyText = typeof value.stockQty === 'string' ? value.stockQty.trim() : typeof value.stockQty === 'number' ? String(value.stockQty) : '';
    const stockQty = stockItemId && QTY.test(qtyText) && Number(qtyText) > 0 ? qtyText : null;
    const replaces =
      typeof value.replacesStockItemId === 'string' && UUID.test(value.replacesStockItemId) ? value.replacesStockItemId : null;
    seen.add(id);
    out.push({
      id,
      name,
      price,
      sizePrices,
      stockItemId: stockQty ? stockItemId : null,
      stockQty,
      replacesStockItemId: replaces,
      enabled: value.enabled !== false,
    });
  }
  return out;
}

/**
 * Grubun seçim sınırları temiz mi: 0 ≤ en az ≤ en çok, en çok ≥ 1, en az ≤ seçenek
 * sayısı, en çok ≤ `OPTIONS_PER_GROUP_MAX`. En çok, seçenek sayısını AŞABİLİR
 * (ör. "en çok 3", 2 seçenek) — fazlası seçilemez, zararsız; menü ayarlarında
 * bugün kayıtlı gruplar böyle olabilir.
 */
export function validSelectRange(minSelect: number, maxSelect: number, optionCount: number): boolean {
  return (
    Number.isInteger(minSelect) &&
    Number.isInteger(maxSelect) &&
    minSelect >= 0 &&
    maxSelect >= 1 &&
    minSelect <= maxSelect &&
    maxSelect <= OPTIONS_PER_GROUP_MAX &&
    minSelect <= optionCount
  );
}

/** Seçeneğin bu boydaki fiyatı (boy fiyatı yazılmadıysa tek fiyat). */
export function optionPrice(option: Pick<ProductOption, 'price' | 'sizePrices'>, sizeCode: string | null | undefined): string {
  return (sizeCode ? option.sizePrices[sizeCode] : undefined) ?? option.price;
}

/** Grup zorunlu mu (en az bir seçim). */
export function isRequiredGroup(group: Pick<ProductOptionGroupView, 'minSelect'>): boolean {
  return group.minSelect > 0;
}

/** Ürünün bağlı ve var olan grupları, ürünün sırasıyla (silinen grup atlanır). */
export function productOptionGroups<G extends { id: string }>(
  optionGroupIds: readonly string[] | undefined,
  groups: readonly G[],
): G[] {
  if (!optionGroupIds || optionGroupIds.length === 0) return [];
  const byId = new Map(groups.map((group) => [group.id, group]));
  return optionGroupIds.flatMap((id) => {
    const group = byId.get(id);
    return group ? [group] : [];
  });
}

/** Grubun satıştaki seçenekleri (kapatılan düşer). */
export function enabledOptions(group: Pick<ProductOptionGroupView, 'options'>): ProductOption[] {
  return group.options.filter((option) => option.enabled);
}

export type OptionChoiceError =
  | { code: 'UNKNOWN_OPTION'; group: string | null }
  | { code: 'DUPLICATE'; group: string }
  | { code: 'TOO_FEW'; group: string; min: number }
  | { code: 'TOO_MANY'; group: string; max: number };

export type OptionChoiceResult =
  | {
      ok: true;
      /** Gruba ve gruptaki seçenek sırasına göre — fiş her seferinde aynı yazar. */
      picked: OrderItemOption[];
      /** Seçeneklerin toplamı, 2 ondalık metin. */
      extra: string;
    }
  | { ok: false; error: OptionChoiceError };

/**
 * SEÇİMİ DOĞRULA VE FİYATLA — tek kural. Seçim yalnız ürünün bağlı gruplarından
 * ve açık seçeneklerden; aynı seçenek iki kez seçilmez; her grubun en az/en
 * çok sınırı. Boy verilirse seçenek fiyatı o boyun fiyatı. Kuruş hesabı tam
 * sayıyla (kayan nokta yok).
 */
export function resolveOptionChoices(
  groups: readonly Pick<ProductOptionGroupView, 'id' | 'name' | 'minSelect' | 'maxSelect' | 'options'>[],
  choices: readonly OptionChoice[],
  sizeCode: string | null | undefined,
): OptionChoiceResult {
  const byGroup = new Map<string, Set<string>>();
  for (const choice of choices) {
    const group = groups.find((row) => row.id === choice.groupId);
    const option = group?.options.find((row) => row.id === choice.optionId && row.enabled);
    if (!group || !option) return { ok: false, error: { code: 'UNKNOWN_OPTION', group: group?.name ?? null } };
    const set = byGroup.get(group.id) ?? new Set<string>();
    if (set.has(option.id)) return { ok: false, error: { code: 'DUPLICATE', group: group.name } };
    set.add(option.id);
    byGroup.set(group.id, set);
  }
  const picked: OrderItemOption[] = [];
  let extraMinor = 0;
  for (const group of groups) {
    const chosen = byGroup.get(group.id) ?? new Set<string>();
    // Bütün seçenekleri kapatılmış zorunlu grup ürünü satılamaz yapmasın: en az, açık seçenek sayısını geçmez.
    const min = Math.min(group.minSelect, group.options.filter((option) => option.enabled).length);
    if (chosen.size < min) return { ok: false, error: { code: 'TOO_FEW', group: group.name, min } };
    if (chosen.size > group.maxSelect) return { ok: false, error: { code: 'TOO_MANY', group: group.name, max: group.maxSelect } };
    for (const option of group.options) {
      if (!chosen.has(option.id)) continue;
      const price = optionPrice(option, sizeCode);
      extraMinor += Math.round(Number(price) * 100);
      picked.push({
        group: group.name,
        name: option.name,
        price,
        ...(option.stockItemId && option.stockQty ? { stockItemId: option.stockItemId, stockQty: option.stockQty } : {}),
        ...(option.replacesStockItemId ? { replacesStockItemId: option.replacesStockItemId } : {}),
      });
    }
  }
  return { ok: true, picked, extra: (extraMinor / 100).toFixed(2) };
}

/** Satır adına eklenen kısım: "Yulaf sütü, Ekstra shot". Boşsa `''`. */
export function optionsLabel(picked: readonly Pick<OrderItemOption, 'name'>[]): string {
  return picked.map((option) => option.name).join(', ');
}

/**
 * Satıra donan adın sınırı: 8 grup × 20 seçim × 40 karakter KB'larca ad üretebiliyordu — mutfak fişi, adisyon ve
 * ÖKC satırı taşar. Seçimin tamamı satırda yapılı (`OrderItem.options`) durur; ad yalnız okunur özet
 * (yayın öncesi denetim 17.11.2026).
 */
export const ORDER_LINE_NAME_MAX = 120;

/** Ürün adı + seçenekler: "Latte (Büyük) · Yulaf sütü, Ekstra shot" (en çok `ORDER_LINE_NAME_MAX`, fazlası "…"). */
export function nameWithOptions(name: string, picked: readonly Pick<OrderItemOption, 'name'>[]): string {
  const label = optionsLabel(picked);
  if (!label) return name;
  const full = `${name} · ${label}`;
  if (full.length <= ORDER_LINE_NAME_MAX) return full;
  const room = ORDER_LINE_NAME_MAX - name.length - 4; // " · " + "…"
  return room > 0 ? `${name} · ${label.slice(0, room).trimEnd()}…` : name;
}

/** İki tutarı kuruşla topla (fiyat + seçenekler). */
export function addMoney(a: string, b: string): string {
  return ((Math.round(Number(a) * 100) + Math.round(Number(b) * 100)) / 100).toFixed(2);
}

/** Satırın donmuş seçimi (`OrderItem.options`) → temiz liste; bozuk kayıt boş. */
export function parseOrderItemOptions(raw: unknown): OrderItemOption[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): OrderItemOption[] => {
    if (!entry || typeof entry !== 'object') return [];
    const value = entry as Record<string, unknown>;
    if (typeof value.group !== 'string' || typeof value.name !== 'string' || typeof value.price !== 'string') return [];
    return [
      {
        group: value.group,
        name: value.name,
        price: value.price,
        ...(typeof value.stockItemId === 'string' && typeof value.stockQty === 'string' && QTY.test(value.stockQty)
          ? { stockItemId: value.stockItemId, stockQty: value.stockQty }
          : {}),
        ...(typeof value.replacesStockItemId === 'string' ? { replacesStockItemId: value.replacesStockItemId } : {}),
      },
    ];
  });
}

/** Seçim anahtarı — sepet satırı kimliği için, sıradan bağımsız. */
export function optionChoicesKey(choices: readonly OptionChoice[] | undefined): string {
  if (!choices || choices.length === 0) return '';
  return choices
    .map((choice) => `${choice.groupId}.${choice.optionId}`)
    .sort()
    .join(',');
}

/** Hata → Türkçe mesaj (sunucu 400 ve ekran aynı metni yazar). */
export function optionChoiceErrorMessage(error: OptionChoiceError): string {
  switch (error.code) {
    case 'UNKNOWN_OPTION':
      return error.group ? `${error.group}: seçenek satışta değil` : 'Seçenek satışta değil';
    case 'DUPLICATE':
      return `${error.group}: aynı seçenek iki kez seçilemez`;
    case 'TOO_FEW':
      return error.min === 1 ? `${error.group}: bir seçim yapın` : `${error.group}: en az ${error.min} seçim yapın`;
    case 'TOO_MANY':
      return error.max === 1 ? `${error.group}: yalnız bir seçim` : `${error.group}: en çok ${error.max} seçim`;
  }
}
