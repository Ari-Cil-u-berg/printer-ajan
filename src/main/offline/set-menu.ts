/**
 * KOPYA — kaynak: ari-adisyon-backend/packages/types/src/set-menu.ts.
 * Elle değiştirme; `node scripts/sync-offline-protocol.mjs <backend yolu>` ile yenile.
 * Sözleşme `tests/offline-protocol.test.mjs` içindeki sabit vektörlerle kilitli.
 */
/**
 * SET MENÜ — "3'lü Menü ₺200": sabit fiyatlı paket ürün, müşteri gruplardan
 * seçer (kullanıcı kararları 24.10.2026).
 *
 *  - Ürün bir set menüyse `TenantProduct.setMenu` grupları taşır: her grup bir
 *    ad ("Ana yemekler"), kaç seçileceği (`pick`) ve seçilebilecek ürünler.
 *    Hep aynı ürünler veriliyorsa her grupta tek ürün olur — "müşteri seçer"
 *    ile "sabit üçlü" aynı yapı.
 *  - Satışta set menü satırı YAZILMAZ: seçilen her yemek kendi satırı olur ve
 *    menünün fiyatı yemeklere liste fiyatları ORANINDA bölünür
 *    (`allocateSetMenuPrice`). Her yemek kendi KDV oranıyla fişe girer; mutfak,
 *    stok, ürün seçerek ödeme ve raporlar ek kod istemez. Satırlar ortak
 *    `setMenuId` ile bağlıdır, ekranlar "3'lü Menü ₺200" başlığıyla toplar.
 *
 * Saf; tutarlar KURUŞ, tam sayı.
 */

export const SET_MENU_MAX_GROUPS = 6
export const SET_MENU_MAX_PICK = 10
export const SET_MENU_MAX_PRODUCTS_PER_GROUP = 100
export const SET_MENU_GROUP_NAME_MAX = 40

export interface SetMenuGroup {
  /** Garsonun göreceği başlık: "Ana yemekler". */
  name: string
  /** Bu gruptan kaç yemek seçilir (aynı yemek birden çok kez seçilebilir). */
  pick: number
  /** Seçilebilecek ürünler (aynı şubenin `TenantProduct` id'leri). */
  productIds: string[]
}

export interface SetMenuConfig {
  groups: SetMenuGroup[]
}

/** Seçim: hangi gruptan hangi ürün. Aynı ürün iki kez seçilirse iki kayıt. */
export interface SetMenuChoice {
  groupIndex: number
  productId: string
}

/** Veritabanındaki JSON'dan ayar — bozuk alan atılır, boş grup çıkar. */
export function parseSetMenu(raw: unknown): SetMenuConfig {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const groups = Array.isArray(source.groups) ? source.groups : []
  const out: SetMenuGroup[] = []
  for (const entry of groups) {
    if (!entry || typeof entry !== 'object') continue
    const group = entry as Record<string, unknown>
    const name = typeof group.name === 'string' ? group.name.trim().slice(0, SET_MENU_GROUP_NAME_MAX) : ''
    const pick = typeof group.pick === 'number' && Number.isInteger(group.pick) ? group.pick : 0
    const productIds = Array.isArray(group.productIds)
      ? [...new Set(group.productIds.filter((id): id is string => typeof id === 'string' && id.length > 0))].slice(
          0,
          SET_MENU_MAX_PRODUCTS_PER_GROUP,
        )
      : []
    if (!name || pick < 1 || pick > SET_MENU_MAX_PICK || productIds.length === 0) continue
    out.push({ name, pick, productIds })
    if (out.length === SET_MENU_MAX_GROUPS) break
  }
  return { groups: out }
}

/** Ürün bir set menü mü. */
export function isSetMenu(config: SetMenuConfig | null | undefined): boolean {
  return (config?.groups.length ?? 0) > 0
}

/** Bir set menüde toplam kaç yemek seçilir. */
export function setMenuPickCount(config: SetMenuConfig): number {
  return config.groups.reduce((sum, group) => sum + group.pick, 0)
}

export type SetMenuChoiceError =
  | { code: 'NOT_A_SET_MENU' }
  | { code: 'UNKNOWN_GROUP'; groupIndex: number }
  | { code: 'NOT_IN_GROUP'; groupIndex: number; productId: string }
  | { code: 'WRONG_COUNT'; groupIndex: number; expected: number; got: number }

/** Seçim set menüye uyuyor mu: her gruptan tam `pick` kadar, yalnız grubun ürünleri. */
export function validateSetMenuChoices(
  config: SetMenuConfig,
  choices: readonly SetMenuChoice[],
): { ok: true } | { ok: false; error: SetMenuChoiceError } {
  if (!isSetMenu(config)) return { ok: false, error: { code: 'NOT_A_SET_MENU' } }
  const counts = config.groups.map(() => 0)
  for (const choice of choices) {
    const group = config.groups[choice.groupIndex]
    if (!group) return { ok: false, error: { code: 'UNKNOWN_GROUP', groupIndex: choice.groupIndex } }
    if (!group.productIds.includes(choice.productId)) {
      return { ok: false, error: { code: 'NOT_IN_GROUP', groupIndex: choice.groupIndex, productId: choice.productId } }
    }
    counts[choice.groupIndex] = (counts[choice.groupIndex] ?? 0) + 1
  }
  for (const [index, group] of config.groups.entries()) {
    const got = counts[index] ?? 0
    if (got !== group.pick) {
      return { ok: false, error: { code: 'WRONG_COUNT', groupIndex: index, expected: group.pick, got } }
    }
  }
  return { ok: true }
}

/**
 * Menü fiyatını yemeklere liste fiyatları ORANINDA böler; parçaların toplamı
 * tam `totalMinor`. Kuruş artığı en büyük kesirli paydan başlayarak dağıtılır
 * (en büyük kalan yöntemi). Liste fiyatlarının hepsi sıfırsa eşit bölünür.
 * Hiçbir yemek ₺0 almaz (en az 1 kuruş) — yazarkasa sıfır kalemi reddeder.
 *
 *   ₺200; çorba 60, kebap 150, künefe 90 → 40, 100, 60
 */
export function allocateSetMenuPrice(totalMinor: number, listPricesMinor: readonly number[]): number[] {
  const count = listPricesMinor.length
  if (count === 0) return []
  const total = Math.max(Math.round(totalMinor), 0)
  const weights = listPricesMinor.map((price) => Math.max(price, 0))
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0)
  const exact = weightSum > 0 ? weights.map((weight) => (total * weight) / weightSum) : weights.map(() => total / count)
  const floors = exact.map((value) => Math.floor(value))
  let rest = total - floors.reduce((sum, value) => sum + value, 0)
  const order = exact
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index)
  for (const { index } of order) {
    if (rest <= 0) break
    floors[index] = (floors[index] ?? 0) + 1
    rest -= 1
  }
  /*
   * ₺0 PAY OLMAZ: yazarkasa (Hugin) sıfır fiyatlı kalemi reddeder ve fiş hiç
   * kesilmez. Liste fiyatı ₺0 olan yemek ("ekmek dahil") en az 1 kuruş alır;
   * kuruş o an en büyük paydan düşülür, toplam değişmez. Menü fiyatı yemek
   * sayısından azsa (kuruş olarak) yapılacak bir şey yok, olduğu gibi kalır.
   */
  if (total >= count) {
    for (let index = 0; index < count; index += 1) {
      if ((floors[index] ?? 0) > 0) continue
      let largest = 0
      for (let other = 1; other < count; other += 1) {
        if ((floors[other] ?? 0) > (floors[largest] ?? 0)) largest = other
      }
      floors[largest] = (floors[largest] ?? 0) - 1
      floors[index] = 1
    }
  }
  return floors
}

/**
 * İŞLETMENİN SET MENÜ AYARI — Ayarlar → Satış → "Set menüler" (kullanıcı
 * kararı 25.10.2026). Varsayılan KAPALI: kullanmayan kafe ürün ekranında
 * fazladan bölüm görmez. Kapalıyken set ürünleri satış ekranlarında görünmez
 * (silinmez, açınca geri gelir), API yeni set satışını ve kurulumunu reddeder.
 */
export interface SetMenuSettings {
  enabled: boolean
}

export const DEFAULT_SET_MENU_SETTINGS: SetMenuSettings = { enabled: false }

/** DB'deki JSONB (`Tenant.setMenuSettings`, varsayılan `{}`) → ayar. */
export function parseSetMenuSettings(raw: unknown): SetMenuSettings {
  if (raw && typeof raw === 'object' && typeof (raw as { enabled?: unknown }).enabled === 'boolean') {
    return { enabled: (raw as { enabled: boolean }).enabled }
  }
  return { ...DEFAULT_SET_MENU_SETTINGS }
}

/**
 * SABİT SEÇİM (kullanıcı kararı 25.10.2026): grupta tek ürün varsa seçilecek
 * bir şey yok — o ürün `pick` kez, kendiliğinden işaretli gelir. Ürün
 * seçilemiyorsa (`canPick` false: "tükendi" diye kapatılmış ya da menüde yok)
 * grup boş kalır, kasiyer pencerede durumu görür.
 *
 * Dönüş: grup başına seçilen ürün kimlikleri — seçim penceresinin ilk hâli.
 */
export function prefilledSetMenuPicks(
  config: SetMenuConfig,
  canPick: (productId: string) => boolean,
): string[][] {
  return config.groups.map((group) => {
    const only = group.productIds.length === 1 ? group.productIds[0] : undefined
    return only !== undefined && canPick(only) ? Array.from({ length: group.pick }, () => only) : []
  })
}

/**
 * Bütün gruplar sabitse ("Sufle + Kahve": her grupta tek ürün) seçim penceresi
 * hiç açılmaz — dokununca menü doğrudan sepete girer. Bir grup seçim
 * istiyorsa ya da sabit ürün seçilemiyorsa `null`: pencere açılır.
 */
export function fixedSetMenuChoices(
  config: SetMenuConfig,
  canPick: (productId: string) => boolean,
): SetMenuChoice[] | null {
  if (!isSetMenu(config)) return null
  const picks = prefilledSetMenuPicks(config, canPick)
  const choices: SetMenuChoice[] = []
  for (const [groupIndex, group] of config.groups.entries()) {
    const row = picks[groupIndex] ?? []
    if (row.length !== group.pick) return null
    for (const productId of row) choices.push({ groupIndex, productId })
  }
  return choices
}

/** Adisyon satırının set menü için okunan alanları. */
export interface SetMenuLineLike {
  id: string
  qty: number
  unitPrice: string
  status: string
  setMenuId?: string | null | undefined
  setMenuName?: string | null | undefined
}

export type SetMenuBlock<T> =
  | { kind: 'item'; item: T }
  | {
      kind: 'set'
      setMenuId: string
      name: string | null
      /** Menünün adisyondaki tutarı — iptal edilmemiş yemeklerin paylarının toplamı. */
      totalMinor: number
      /** Menünün bütün yemekleri iptal edildi. */
      cancelled: boolean
      items: T[]
    }

/**
 * ADİSYON LİSTESİNDE SET MENÜ BLOKLARI (kullanıcı kararı 25.10.2026: menü
 * "tek ürün gibi" çerçeveli görünsün). Aynı `setMenuId`'li satırlar, ilki
 * nerede görünüyorsa orada TEK blokta toplanır — araya başka satır girse de
 * menü bölünmez. Diğer satırlar sıralarını korur.
 */
export function groupSetMenuLines<T extends SetMenuLineLike>(items: readonly T[]): SetMenuBlock<T>[] {
  const blocks: SetMenuBlock<T>[] = []
  const sets = new Map<string, Extract<SetMenuBlock<T>, { kind: 'set' }>>()
  for (const item of items) {
    if (!item.setMenuId) {
      blocks.push({ kind: 'item', item })
      continue
    }
    let block = sets.get(item.setMenuId)
    if (!block) {
      block = { kind: 'set', setMenuId: item.setMenuId, name: item.setMenuName ?? null, totalMinor: 0, cancelled: true, items: [] }
      sets.set(item.setMenuId, block)
      blocks.push(block)
    }
    block.items.push(item)
    if (item.status !== 'CANCELLED') {
      block.cancelled = false
      block.totalMinor += Math.round(Number(item.unitPrice) * 100) * item.qty
    }
  }
  return blocks
}
