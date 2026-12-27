/**
 * KOPYA — kaynak: ari-adisyon-backend/packages/types/src/offline-lines.ts.
 * Elle değiştirme; `node scripts/sync-offline-protocol.mjs <backend yolu>` ile yenile.
 * Sözleşme `tests/offline-protocol.test.mjs` içindeki sabit vektörlerle kilitli.
 */
/**
 * ÇEVRİMDIŞI SATIR HESABI — tek kural (05.12.2026).
 *
 * Kesintide eklenen ürünün satıra nasıl döneceğini (ad, birim fiyat, porsiyon,
 * seçenekler, set menü bölüşümü, "sonra gelsin") bu fonksiyon söyler. Üç yer
 * AYNI fonksiyonu çağırır; biri ayrışırsa müşteriye söylenen fiyat kayda başka
 * yazılır:
 *
 *   - ekran (kasa, mobil): işleme konacak `unitPrice`'ı hesaplar (`quoted`),
 *   - merkez (ajan, bu dosyanın kopyası): satırı kurar ve fiyatı doğrular,
 *   - bulut (aktarım): anlık görüntünün verisiyle yeniden hesaplar, doğrular,
 *     satırı bu değerlerle yazar.
 *
 * Kural çevrimiçi `OrdersService.insertItems` ile aynıdır: porsiyon/boy
 * `saleOptions` + `defaultSaleCode`, ek seçenek `resolveOptionChoices`, set
 * menü `validateSetMenuChoices` + `allocateSetMenuPrice`, ayakta satışta al
 * götür fiyatı. Veri kesintiden önceki son anlık görüntünün (`pricing`).
 *
 * Bu dosya yalnız `offline`, `portions`, `product-options`, `set-menu`
 * dosyalarını içe aktarır — ajan bu beşini kopyalar.
 */
import type { OfflineOpItem, OfflinePricing, OfflineProduct, OfflineSnapshot, OfflineStation } from './protocol';
import { defaultPortionSettings, defaultSaleCode, saleOptions, type ProductPortion } from './portions';
import {
  nameWithOptions,
  optionChoiceErrorMessage,
  productOptionGroups,
  resolveOptionChoices,
  type OrderItemOption,
} from './product-options';
import { allocateSetMenuPrice, validateSetMenuChoices, type SetMenuConfig } from './set-menu';

/** Satıra dönüşmüş, yazılmaya hazır çevrimdışı satır. */
export interface OfflineBuiltLine {
  /** `local:` satır kimliği (set menüde yemeğin kendi kimliği). */
  itemRef: string;
  productId: string;
  /** Donan ad: "Latte (Büyük) · Yulaf sütü". */
  name: string;
  qty: number;
  /** Birim fiyat, 2 ondalık metin. */
  unitPrice: string;
  station: OfflineStation;
  prepStationId: string | null;
  vatPercent: number | null;
  note: string | null;
  /** "Sonra gelsin": mutfağa `FIRE` ile gider. */
  held: boolean;
  portion: string | null;
  /** Stok çarpanı (`OrderItem.portionFactor`); porsiyonsuz satırda `null`. */
  portionFactor: number | null;
  /** Donan seçimler (`OrderItem.options`); seçimsiz satırda boş. */
  options: OrderItemOption[];
  /** Set menü bağı: `id` menü satırının `itemRef`'i, ad ve ürün donar. */
  setMenu: { id: string; name: string; productId: string } | null;
}

export type OfflineLinesResult =
  | {
      ok: true;
      lines: OfflineBuiltLine[];
      /**
       * İşlemdeki her ürün satırının (`itemRef`) müşteriye uygulanan birim
       * fiyatı — ekranın işleme yazacağı `unitPrice`. Set menüde menünün fiyatı.
       */
      quoted: Record<string, string>;
      /** Eklenen brüt tutar, 2 ondalık metin. */
      total: string;
    }
  | { ok: false; code: OfflineLineErrorCode; message: string };

export type OfflineLineErrorCode =
  | 'PRODUCT_NOT_FOUND'
  | 'UNAVAILABLE'
  | 'PRICE_MISMATCH'
  | 'CHOICE_REQUIRED'
  | 'CHOICES_UNSUPPORTED';

export type OfflineLineProduct = Pick<
  OfflineProduct,
  'id' | 'name' | 'price' | 'station' | 'prepStationId' | 'vatPercent' | 'available' | 'choiceAvailable'
>;

export interface OfflineLinesInput {
  items: readonly OfflineOpItem[];
  /** Adisyonun kanalı — ayakta satışta al götür fiyatı. */
  channel: 'DINE_IN' | 'TAKEAWAY';
  /** Anlık görüntünün ürünleri (kimliğe göre). */
  products: ReadonlyMap<string, OfflineLineProduct>;
  /** v2 fiyat verisi; yoksa (eski bulut) yalnız seçimsiz, salon fiyatıyla satış. */
  pricing: OfflinePricing | undefined;
  prepStations: OfflineSnapshot['prepStations'];
  /**
   * `unitPrice` doğrulansın mı. Merkez ve bulut: EVET. Ekran fiyat sorarken:
   * hayır (işlemdeki fiyat yok sayılır, `quoted` okunur).
   */
  checkPrice: boolean;
  /**
   * Satılabilirlik bakılsın mı (`available` / `choiceAvailable`). Merkez: EVET.
   * Bulut aktarımda: hayır — ürün çoktan servis edildi, o arada tükendi diye
   * kayıt düşmez.
   */
  checkAvailable: boolean;
}

const MONEY_TEXT = /^-?\d+(\.\d+)?$/;

/** Kuruş, tam sayı — kayan nokta toplamı yok. */
function minor(value: string): number {
  if (!MONEY_TEXT.test(value)) return Number.NaN;
  return Math.round(Number(value) * 100);
}

function money(minorValue: number): string {
  const sign = minorValue < 0 ? '-' : '';
  const abs = Math.abs(Math.round(minorValue));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

const hasPriceList = (portions: readonly ProductPortion[] | undefined): boolean => (portions?.length ?? 0) > 0;

/** "Sonra gelsin" bu istasyonda anlamlı mı — `catalog.ts` → `stationOnKitchenScreen` ile aynı kural. */
function onKitchenScreen(
  stations: OfflineSnapshot['prepStations'],
  prepStationId: string | null,
  station: OfflineStation,
): boolean {
  const found =
    (prepStationId ? stations.find((row) => row.id === prepStationId) : undefined) ??
    stations.find((row) => row.station === station) ??
    stations[0];
  if (!found) return station === 'KITCHEN';
  return found.onKitchenScreen ?? found.station === 'KITCHEN';
}

/**
 * İşlemdeki satırları kurar. Hata varsa ilk hata döner (merkez ve bulut aynı
 * kodla reddeder).
 */
export function offlineLines(input: OfflineLinesInput): OfflineLinesResult {
  const { pricing, channel } = input;
  const lines: OfflineBuiltLine[] = [];
  const quoted: Record<string, string> = {};
  let totalMinor = 0;
  const fail = (code: OfflineLineErrorCode, message: string): OfflineLinesResult => ({ ok: false, code, message });

  for (const item of input.items) {
    const product = input.products.get(item.productId);
    if (!product) return fail('PRODUCT_NOT_FOUND', 'Ürün menüde yok');
    const choices = item.portion !== undefined || item.options !== undefined || item.setMenu !== undefined;
    if (choices && !pricing) return fail('CHOICES_UNSUPPORTED', `${product.name}: seçim bu merkezde yapılamıyor`);
    const extra = pricing?.products[item.productId];

    // ── SET MENÜ ──────────────────────────────────────────────────────────
    if (extra?.setMenu || item.setMenu) {
      const setMenu = extra?.setMenu;
      if (!setMenu || !item.setMenu) return fail('CHOICE_REQUIRED', `${product.name}: set menü seçimi gerekli`);
      if (input.checkAvailable && !product.choiceAvailable) return fail('UNAVAILABLE', `${product.name} şu an satışta değil`);
      const config: SetMenuConfig = {
        groups: setMenu.groups.map((group) => ({
          name: group.name,
          pick: group.pick,
          productIds: group.items.map((part) => part.productId),
        })),
      };
      const checked = validateSetMenuChoices(config, item.setMenu);
      if (!checked.ok) {
        const group = 'groupIndex' in checked.error ? config.groups[checked.error.groupIndex] : undefined;
        return fail(
          'CHOICE_REQUIRED',
          checked.error.code === 'WRONG_COUNT' && group
            ? `${product.name}: “${group.name}” grubundan ${group.pick} seçim yapın`
            : `${product.name}: seçim set menüye uymuyor`,
        );
      }
      const parts = item.setMenu.map((choice) => {
        const group = setMenu.groups[choice.groupIndex];
        // `validateSetMenuChoices` grubu ve ürünü doğruladı.
        const part = group?.items.find((row) => row.productId === choice.productId);
        return { choice, part: part as NonNullable<typeof part> };
      });
      const setPrice = channel === 'TAKEAWAY' && extra.takeaway ? extra.takeaway.price : product.price;
      const setMinor = minor(setPrice);
      if (input.checkPrice && minor(item.unitPrice) !== setMinor) {
        return fail('PRICE_MISMATCH', `${product.name} fiyatı değişmiş; ekranı yenileyin`);
      }
      const shares = allocateSetMenuPrice(
        setMinor,
        parts.map(({ part }) => minor(channel === 'TAKEAWAY' && part.takeawayPrice ? part.takeawayPrice : part.price)),
      );
      quoted[item.itemRef] = money(setMinor);
      totalMinor += setMinor * item.qty;
      parts.forEach(({ choice, part }, index) => {
        lines.push({
          itemRef: choice.itemRef,
          productId: part.productId,
          name: part.name,
          qty: item.qty,
          unitPrice: money(shares[index] ?? 0),
          station: part.station,
          prepStationId: part.prepStationId,
          vatPercent: part.vatPercent,
          note: item.note ?? null,
          held: item.hold === true && onKitchenScreen(input.prepStations, part.prepStationId, part.station),
          portion: null,
          portionFactor: null,
          options: [],
          setMenu: { id: item.itemRef, name: product.name, productId: product.id },
        });
      });
      continue;
    }

    // ── TEK ÜRÜN (porsiyon/boy + ek seçenek) ──────────────────────────────
    const groups = pricing ? productOptionGroups(extra?.optionGroupIds, pricing.optionGroups) : [];
    const needsChoice = groups.some((group) => group.minSelect > 0);
    if (input.checkAvailable) {
      const sellable = needsChoice || !product.available ? product.choiceAvailable === true : true;
      if (!sellable) return fail('UNAVAILABLE', `${product.name} şu an satışta değil`);
    }

    const salon = { price: product.price, portions: extra?.portions };
    const priced = channel === 'TAKEAWAY' && extra?.takeaway ? extra.takeaway : salon;
    let unitMinor = minor(priced.price);
    let name = product.name;
    let portion: string | null = item.portion ?? null;
    let portionFactor: number | null = null;

    const settings = pricing?.portionSettings ?? defaultPortionSettings();
    const sale = pricing && (portion !== null || hasPriceList(priced.portions)) ? saleOptions(priced, settings) : [];
    if (portion === null && pricing && sale.length > 0) portion = defaultSaleCode(sale, settings);
    if (portion !== null) {
      const option = sale.find((row) => row.code === portion);
      if (!option) return fail('CHOICE_REQUIRED', `${product.name} için bu porsiyon satışta değil`);
      unitMinor = minor(option.price);
      name = `${name} (${option.label})`;
      portionFactor = option.factor;
    }

    let picked: OrderItemOption[] = [];
    if (groups.length > 0 || (item.options?.length ?? 0) > 0) {
      const resolved = resolveOptionChoices(groups, item.options ?? [], portion);
      if (!resolved.ok) return fail('CHOICE_REQUIRED', `${name}: ${optionChoiceErrorMessage(resolved.error)}`);
      picked = resolved.picked;
      if (picked.length > 0) {
        unitMinor += minor(resolved.extra);
        name = nameWithOptions(name, picked);
      }
    }

    if (input.checkPrice && minor(item.unitPrice) !== unitMinor) {
      // Eski kasa ayakta satışı salon fiyatıyla yazar (v1): seçimsiz satırda
      // salon fiyatı da geçerli bir menü fiyatıdır, kabul edilir.
      const legacySalon = channel === 'TAKEAWAY' && !choices && minor(item.unitPrice) === minor(product.price) && sale.length === 0;
      if (!legacySalon) return fail('PRICE_MISMATCH', `${product.name} fiyatı değişmiş; ekranı yenileyin`);
      unitMinor = minor(product.price);
    }

    quoted[item.itemRef] = money(unitMinor);
    totalMinor += unitMinor * item.qty;
    lines.push({
      itemRef: item.itemRef,
      productId: product.id,
      name,
      qty: item.qty,
      unitPrice: money(unitMinor),
      station: product.station,
      prepStationId: product.prepStationId,
      vatPercent: product.vatPercent,
      note: item.note ?? null,
      held: item.hold === true,
      portion,
      portionFactor,
      options: picked,
      setMenu: null,
    });
  }

  return { ok: true, lines, quoted, total: money(totalMinor) };
}
