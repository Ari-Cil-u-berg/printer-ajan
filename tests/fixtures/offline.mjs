import { createHmac, randomUUID } from 'node:crypto';

import { canonicalJson } from '../../dist/main/offline/protocol.js';

/** Testte bulutun yaptığını yapar: şube anahtarıyla izin imzalar. */
export const HUB_KEY = createHmac('sha256', 'test-root').update('hub:v1:t1:b1:1').digest();
export const HUB_KEY_B64 = HUB_KEY.toString('base64url');

export const IDS = {
  t1: '0190a0b0-0000-7000-8000-000000000101',
  t2: '0190a0b0-0000-7000-8000-000000000102',
  latte: '0190a0b0-0000-7000-8000-000000000201',
  tost: '0190a0b0-0000-7000-8000-000000000202',
  barPrep: '0190a0b0-0000-7000-8000-000000000301',
  kitchenPrep: '0190a0b0-0000-7000-8000-000000000302',
  waiter: '0190a0b0-0000-7000-8000-000000000401',
  cashier: '0190a0b0-0000-7000-8000-000000000402',
  manager: '0190a0b0-0000-7000-8000-000000000403',
  cloudOrder: '0190a0b0-0000-7000-8000-000000000501',
  cloudItem: '0190a0b0-0000-7000-8000-000000000502',
  // v2
  t3: '0190a0b0-0000-7000-8000-000000000103',
  tOwner: '0190a0b0-0000-7000-8000-000000000104',
  filtre: '0190a0b0-0000-7000-8000-000000000203',
  flatWhite: '0190a0b0-0000-7000-8000-000000000204',
  corba: '0190a0b0-0000-7000-8000-000000000205',
  kebap: '0190a0b0-0000-7000-8000-000000000206',
  kunefe: '0190a0b0-0000-7000-8000-000000000207',
  kebapMenu: '0190a0b0-0000-7000-8000-000000000208',
  milkGroup: '0190a0b0-0000-7000-8000-000000000601',
  ownerOrder: '0190a0b0-0000-7000-8000-000000000503',
  ownerItem: '0190a0b0-0000-7000-8000-000000000504',
};

export function grant(userId, name, perms, { key = HUB_KEY, bid = 'b1', exp } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const claims = { v: 1, gid: randomUUID().replace(/-/g, ''), tid: 't1', bid, uid: userId, name, perms, kv: 1, iat: now - 60, exp: exp ?? now + 86400 };
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const token = `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
  const secret = createHmac('sha256', key).update(`grant-secret:${claims.gid}`).digest();
  return { token, secret, claims };
}

/** Cihaz bileti (PIN girişi): kişi yok, yetki yok, bilet anahtarıyla imzalı. */
export const TICKET_KEY = createHmac('sha256', HUB_KEY).update('device-ticket:v1').digest();
export function ticket({ key = TICKET_KEY, bid = 'b1', exp } = {}) {
  return grant('', '', [], { key, bid, exp });
}

/** Görüntüdeki PIN girişi satırı — sunucunun `pinVerifier`'ıyla aynı tarif. */
export function pinLogin(uid, name, pin, perms, screens = ['screen:kasa']) {
  const pinKey = createHmac('sha256', HUB_KEY).update('offline-pin:v1').digest();
  return { uid, name, perms, screens, pin: createHmac('sha256', pinKey).update(`t1:b1:${pin}`).digest('base64url') };
}

export const WAITER_PERMS = ['order:read', 'order:create'];
export const CASHIER_PERMS = ['order:read', 'order:create', 'order:update', 'order:cancel', 'order:comp', 'payment:collect'];
export const MANAGER_PERMS = [...CASHIER_PERMS, 'item-void:approve'];
/** v2 (`ORDER_OPS`) yetkileri. */
export const ORDER_OPS_PERMS = ['order:transfer', 'item:update-status', 'order:request-bill'];

export function sign(g, op) {
  return { op, grant: g.token, mac: createHmac('sha256', g.secret).update(canonicalJson(op)).digest('base64url'), seq: 0 };
}

export const local = () => `local:${randomUUID()}`;
export const base = (by, at = new Date()) => ({ opId: randomUUID(), at: at.toISOString(), by });

export function snapshot(overrides = {}) {
  return {
    v: 1,
    snapshotId: overrides.snapshotId ?? 'snap-0001-abcdef',
    generatedAt: new Date().toISOString(),
    branch: {
      id: 'b1',
      name: 'Kadıköy',
      currency: 'TRY',
      businessDayStartMinute: 240,
      timezone: 'Europe/Istanbul',
      voidApproval: { enabled: true, threshold: '500.00' },
    },
    sections: [{ id: 's1', name: 'Salon', sort: 0 }],
    tables: [
      { id: IDS.t1, name: 'Masa 1', sectionId: 's1', sort: 1 },
      { id: IDS.t2, name: 'Masa 2', sectionId: 's1', sort: 2 },
    ],
    categories: [{ id: 'c1', name: 'Menü', sort: 0 }],
    products: [
      { id: IDS.latte, name: 'Latte', categoryId: 'c1', price: overrides.lattePrice ?? '100.00', vatPercent: 10, station: 'BAR', prepStationId: null, available: true, sort: 0 },
      { id: IDS.tost, name: 'Tost', categoryId: 'c1', price: '150.00', vatPercent: 10, station: 'KITCHEN', prepStationId: null, available: true, sort: 1 },
    ],
    openOrders: overrides.openOrders ?? [
      {
        id: IDS.cloudOrder,
        orderNo: 41,
        offlineNo: null,
        channel: 'DINE_IN',
        tableId: IDS.t2,
        waiterId: IDS.waiter,
        waiterName: 'Zeynep K.',
        guestCount: 2,
        openedAt: new Date(Date.now() - 600_000).toISOString(),
        items: [
          { id: IDS.cloudItem, productId: IDS.latte, name: 'Latte', qty: 2, unitPrice: '100.00', station: 'BAR', prepStationId: null, note: null, status: 'PRINTED', comped: false, paidQty: 0 },
        ],
        paidTotal: '0.00',
        discountTotal: '0.00',
        status: 'OPEN',
      },
    ],
    staff: [{ id: IDS.waiter, name: 'Zeynep Kaya' }],
    prepStations: [
      { id: IDS.barPrep, name: 'Bar', station: 'BAR' },
      { id: IDS.kitchenPrep, name: 'Mutfak', station: 'KITCHEN' },
    ],
    printers: [
      { deviceId: 'dev-bar', name: 'Bar', stations: ['BAR'], prepStationIds: [IDS.barPrep], hasCashDrawer: false, autoPrintBill: false },
      { deviceId: 'dev-kitchen', name: 'Mutfak', stations: ['KITCHEN'], prepStationIds: [IDS.kitchenPrep], hasCashDrawer: false, autoPrintBill: false },
      { deviceId: 'dev-kasa', name: 'Kasa', stations: ['CASHIER'], prepStationIds: [], hasCashDrawer: true, autoPrintBill: true },
    ],
  };
}

const opt = (id, name, price, sizePrices = {}) => ({
  id,
  name,
  price,
  sizePrices,
  stockItemId: null,
  stockQty: null,
  replacesStockItemId: null,
  enabled: true,
});
const part = (productId, name, price) => ({ productId, name, price, station: 'KITCHEN', prepStationId: IDS.kitchenPrep, vatPercent: 10 });

/**
 * v2 anlık görüntü (`features` + `pricing`): boylu filtre kahve, zorunlu süt
 * seçimli flat white, yarım porsiyonlu kebap, set menü (çorba + kebap + künefe
 * = ₺200), al götür fiyatlı tost, patron masası ve patron hesabı. Bar
 * yazıcısında "TAŞINDI" ve tek ürün iptal fişi KAPALI.
 */
export function snapshotV2(overrides = {}) {
  const s = snapshot(overrides);
  s.snapshotId = overrides.snapshotId ?? 'snap-v2-0001';
  s.features = overrides.features ?? ['ORDER_OPS', 'CHOICES'];
  s.tables.push(
    { id: IDS.t3, name: 'Masa 3', sectionId: 's1', sort: 3 },
    { id: IDS.tOwner, name: 'Patron', sectionId: 's1', sort: 4, ownerTab: true },
  );
  const p = (id, name, price, station, prepStationId, extra = {}) => ({
    id, name, categoryId: 'c1', price, vatPercent: 10, station, prepStationId, available: true, sort: 9, ...extra,
  });
  s.products.push(
    p(IDS.filtre, 'Filtre', '90.00', 'BAR', IDS.barPrep),
    p(IDS.flatWhite, 'Flat White', '110.00', 'BAR', IDS.barPrep, { available: false, choiceAvailable: true }),
    p(IDS.corba, 'Çorba', '60.00', 'KITCHEN', IDS.kitchenPrep),
    p(IDS.kebap, 'Kebap', '150.00', 'KITCHEN', IDS.kitchenPrep),
    p(IDS.kunefe, 'Künefe', '90.00', 'KITCHEN', IDS.kitchenPrep),
    p(IDS.kebapMenu, 'Kebap Menü', '200.00', 'KITCHEN', IDS.kitchenPrep, { available: false, choiceAvailable: true }),
  );
  if (overrides.pricing !== null) {
    s.pricing = {
      portionSettings: {
        enabled: true,
        types: [{ code: 'HALF', label: 'Yarım', factor: 0.5, enabled: true }],
        sizes: {
          enabled: true,
          addMode: 'BASE',
          base: 'MEDIUM',
          types: [
            { code: 'SMALL', label: 'Küçük', factor: 0.75, enabled: true },
            { code: 'MEDIUM', label: 'Orta', factor: 1, enabled: true },
            { code: 'LARGE', label: 'Büyük', factor: 1.25, enabled: true },
          ],
        },
      },
      products: {
        [IDS.filtre]: { portions: [{ code: 'LARGE', price: '110.00' }] },
        [IDS.flatWhite]: { optionGroupIds: [IDS.milkGroup] },
        [IDS.kebap]: { portions: [{ code: 'HALF', price: '90.00' }] },
        [IDS.kebapMenu]: {
          setMenu: {
            groups: [
              { name: 'Çorba', pick: 1, items: [part(IDS.corba, 'Çorba', '60.00')] },
              { name: 'Ana yemek', pick: 1, items: [part(IDS.kebap, 'Kebap', '150.00')] },
              { name: 'Tatlı', pick: 1, items: [part(IDS.kunefe, 'Künefe', '90.00')] },
            ],
          },
        },
        [IDS.tost]: { takeaway: { price: '140.00' } },
      },
      optionGroups: [
        { id: IDS.milkGroup, name: 'Süt', minSelect: 1, maxSelect: 1, options: [opt('oat', 'Yulaf sütü', '15.00'), opt('cow', 'İnek sütü', '0.00')] },
      ],
    };
  }
  // v2 `PACKAGE_FEE`: paket ücreti ayarı (`overrides.packageFee`) ve yeteneği.
  if (overrides.packageFee) {
    s.packageFee = overrides.packageFee;
    s.features = [...s.features, 'PACKAGE_FEE'];
  }
  s.prepStations = s.prepStations.map((row) => ({ ...row, onKitchenScreen: row.station === 'KITCHEN' }));
  s.printers = s.printers.map((row) =>
    row.deviceId === 'dev-bar' ? { ...row, printItemMoves: false, printItemCancels: false } : { ...row, printItemMoves: true, printItemCancels: true },
  );
  if (!overrides.openOrders) {
    s.openOrders.push({
      id: IDS.ownerOrder,
      orderNo: 42,
      offlineNo: null,
      channel: 'DINE_IN',
      tableId: IDS.tOwner,
      waiterId: IDS.waiter,
      waiterName: 'Zeynep K.',
      guestCount: null,
      openedAt: new Date(Date.now() - 600_000).toISOString(),
      items: [
        { id: IDS.ownerItem, productId: IDS.latte, name: 'Latte', qty: 1, unitPrice: '100.00', station: 'BAR', prepStationId: null, note: null, status: 'SERVED', comped: false, paidQty: 0 },
      ],
      paidTotal: '0.00',
      discountTotal: '0.00',
      status: 'OPEN',
      ownerTab: true,
    });
  }
  return s;
}

/** Sahte işletim sistemi şifreleyicisi (gerçeği `safeStorage`). */
export const fakeCipher = {
  available: () => true,
  encrypt: (plain) => Buffer.from(`ENC:${Buffer.from(plain).toString('base64')}`),
  decrypt: (data) => Buffer.from(data.toString().slice(4), 'base64').toString(),
};

const feeOption = (id, mode, amount, freeAbove = null) => ({ id, label: 'Teslimat ücreti', amount, vatPercent: 1000, mode, freeAbove });

/** Paket ücreti ayarı: `pkt` sipariş başına ₺20 (₺400 ve üstü ücretsiz), `adet` ürün başına ₺5. */
export function packageFeeSettings(defaultOption = 'pkt') {
  return {
    enabled: true,
    options: [feeOption('pkt', 'ORDER', '20.00', '400.00'), feeOption('adet', 'ITEM', '5.00')],
    defaults: { counter: defaultOption, delivery: null },
  };
}
