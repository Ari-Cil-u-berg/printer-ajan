import assert from 'node:assert/strict';
import test from 'node:test';

import { validateOfflineOp } from '../dist/main/offline/protocol.js';
import {
  acceptSnapshot,
  acknowledge,
  applyOp,
  autoBillAllowed,
  billTicket,
  businessDay,
  clientView,
  emptyHubData,
  hubFeatures,
  remainingKurus,
} from '../dist/main/offline/hub-state.js';
import {
  base,
  CASHIER_PERMS,
  grant,
  IDS,
  local,
  MANAGER_PERMS,
  ORDER_OPS_PERMS,
  packageFeeSettings,
  sign,
  snapshot,
  snapshotV2,
  WAITER_PERMS,
} from './fixtures/offline.mjs';

const now = new Date();
function fresh(overrides) {
  const data = emptyHubData({ branchId: 'b1', hubKey: 'k', keyVersion: 1, hubDeviceId: 'dev-bar' });
  acceptSnapshot(data, snapshot(overrides), now);
  data.mode = 'offline';
  return data;
}
const waiter = grant(IDS.waiter, 'Zeynep K.', WAITER_PERMS);
const cashier = grant(IDS.cashier, 'Can Ö.', CASHIER_PERMS);
const manager = grant(IDS.manager, 'Mehmet D.', MANAGER_PERMS);
const apply = (data, g, op) => applyOp(data, sign(g, op), g.claims, now);
const item = (productId, qty, unitPrice, note) => ({ itemRef: local(), productId, qty, unitPrice, ...(note ? { note } : {}) });

test('S2: masa açılır, mutfak ve bar ayrı fişe, Ç-numarası verilir', () => {
  const data = fresh();
  const orderRef = local();
  assert.equal(apply(data, waiter, { ...base(IDS.waiter), kind: 'OPEN_TABLE', orderRef, tableId: IDS.t1, guestCount: 2 }).status, 'applied');
  const added = apply(data, waiter, {
    ...base(IDS.waiter),
    kind: 'ADD_ITEMS',
    orderRef,
    sent: true,
    snapshotId: data.snapshot.snapshotId,
    items: [item(IDS.latte, 2, '100.00'), item(IDS.tost, 1, '150.00', 'az pişmiş')],
  });
  assert.equal(added.status, 'applied');
  assert.deepEqual(added.prints.map((p) => [p.station, p.orderLabel, p.tableName]).sort(), [
    ['BAR', 'Ç-1', 'Masa 1'],
    ['KITCHEN', 'Ç-1', 'Masa 1'],
  ]);
  assert.equal(added.prints.find((p) => p.station === 'KITCHEN').items[0].note, 'az pişmiş');
  const order = data.orders.find((o) => o.id === orderRef);
  assert.equal(order.offlineNo, 1);
  assert.equal(remainingKurus(order), 35000);
  assert.equal(data.log.length, 2);
  assert.equal(data.log[0].offlineNo, 1);
});

test('S3: iki garson aynı boş masayı açar → ikincisi mevcut adisyona yönlenir; ikisinin ürünü tek adisyonda', () => {
  const data = fresh();
  const first = local();
  const second = local();
  apply(data, waiter, { ...base(IDS.waiter), kind: 'OPEN_TABLE', orderRef: first, tableId: IDS.t1 });
  const race = apply(data, cashier, { ...base(IDS.cashier), kind: 'OPEN_TABLE', orderRef: second, tableId: IDS.t1 });
  assert.equal(race.status, 'rejected');
  assert.equal(race.code, 'TABLE_OPEN');
  assert.equal(race.orderId, first);
  for (const g of [waiter, cashier]) {
    const r = apply(data, g, { ...base(g.claims.uid), kind: 'ADD_ITEMS', orderRef: first, sent: false, snapshotId: data.snapshot.snapshotId, items: [item(IDS.latte, 1, '100.00')] });
    assert.equal(r.status, 'applied');
  }
  assert.equal(data.orders.filter((o) => o.tableId === IDS.t1 && o.status === 'OPEN').length, 1);
  assert.equal(data.orders.find((o) => o.id === first).items.length, 2);
  // Reddedilen açılış günlüğe girmez (buluta gitmez).
  assert.equal(data.log.filter((e) => e.op.kind === 'OPEN_TABLE').length, 1);
});

test('bulut adisyonuna (anlık görüntüden) çevrimdışı ürün eklenir; aynı işlem iki kez gelirse tek uygulanır', () => {
  const data = fresh();
  const op = { ...base(IDS.waiter), kind: 'ADD_ITEMS', orderRef: IDS.cloudOrder, sent: true, snapshotId: data.snapshot.snapshotId, items: [item(IDS.tost, 1, '150.00')] };
  assert.equal(apply(data, waiter, op).status, 'applied');
  assert.equal(apply(data, waiter, op).status, 'duplicate');
  const order = data.orders.find((o) => o.id === IDS.cloudOrder);
  assert.equal(order.items.length, 2);
  assert.equal(remainingKurus(order), 35000);
});

test('kalem saati: görüntüdeki satırın saati korunur; kesintide eklenen satır işlemin saatini alır (bulut da öyle yazar)', () => {
  const cloud = snapshot();
  const cloudAt = '2026-12-06T09:15:00.000Z';
  cloud.openOrders.find((o) => o.id === IDS.cloudOrder).items[0].at = cloudAt;
  const data = emptyHubData({ branchId: 'b1', hubKey: 'k', keyVersion: 1, hubDeviceId: 'dev-bar' });
  acceptSnapshot(data, cloud, now);
  data.mode = 'offline';
  const add = { ...base(IDS.waiter), kind: 'ADD_ITEMS', orderRef: IDS.cloudOrder, sent: true, snapshotId: data.snapshot.snapshotId, items: [item(IDS.tost, 1, '150.00')] };
  assert.equal(apply(data, waiter, add).status, 'applied');
  const order = data.orders.find((o) => o.id === IDS.cloudOrder);
  assert.deepEqual(order.items.map((row) => row.at), [cloudAt, add.at]);
  // Kasa saati görünümle alır; görüntünün kendisi değişmez (derin kopya).
  assert.deepEqual(clientView(data, null).orders.find((o) => o.id === IDS.cloudOrder).items.map((row) => row.at), [cloudAt, add.at]);
  assert.equal(cloud.openOrders.find((o) => o.id === IDS.cloudOrder).items.length, 1);
});

test('S6: iptal ve ikram yalnız yetkiliye; eşik üstü iptal onay yetkisi ister; gönderilmiş ürünün iptal fişi basılır', () => {
  const data = fresh();
  const orderRef = local();
  apply(data, cashier, { ...base(IDS.cashier), kind: 'OPEN_TABLE', orderRef, tableId: IDS.t1 });
  const latte = item(IDS.latte, 1, '100.00');
  const big = item(IDS.tost, 4, '150.00');
  apply(data, cashier, { ...base(IDS.cashier), kind: 'ADD_ITEMS', orderRef, sent: true, snapshotId: data.snapshot.snapshotId, items: [latte, big] });

  assert.equal(apply(data, waiter, { ...base(IDS.waiter), kind: 'CANCEL_ITEM', orderRef, itemRef: latte.itemRef, reason: 'vazgeçti' }).code, 'FORBIDDEN');
  assert.equal(apply(data, waiter, { ...base(IDS.waiter), kind: 'COMP_ITEM', orderRef, itemRef: latte.itemRef, reason: 'CHEF' }).code, 'FORBIDDEN');

  const cancel = apply(data, cashier, { ...base(IDS.cashier), kind: 'CANCEL_ITEM', orderRef, itemRef: latte.itemRef, reason: 'vazgeçti' });
  assert.equal(cancel.status, 'applied');
  assert.equal(cancel.prints[0].kind, 'CANCELLATION');
  assert.equal(cancel.prints[0].station, 'BAR');

  // 4 × 150 = 600 ≥ 500 eşik: kasiyer onay yetkisi olmadan iptal edemez, müdür eder.
  assert.equal(apply(data, cashier, { ...base(IDS.cashier), kind: 'CANCEL_ITEM', orderRef, itemRef: big.itemRef, reason: 'yanık' }).code, 'APPROVAL_REQUIRED');
  assert.equal(apply(data, manager, { ...base(IDS.manager), kind: 'CANCEL_ITEM', orderRef, itemRef: big.itemRef, reason: 'yanık' }).status, 'applied');

  const order2 = local();
  apply(data, cashier, { ...base(IDS.cashier), kind: 'OPEN_TABLE', orderRef: order2, tableId: IDS.t1 });
});

test('ikram: sebep listesi, "Diğer" açıklama ister, ikram edilen ödemeden düşer', () => {
  const data = fresh();
  const orderRef = local();
  apply(data, cashier, { ...base(IDS.cashier), kind: 'OPEN_TABLE', orderRef, tableId: IDS.t1 });
  const latte = item(IDS.latte, 1, '100.00');
  apply(data, cashier, { ...base(IDS.cashier), kind: 'ADD_ITEMS', orderRef, sent: false, snapshotId: data.snapshot.snapshotId, items: [latte] });
  assert.equal(apply(data, cashier, { ...base(IDS.cashier), kind: 'COMP_ITEM', orderRef, itemRef: latte.itemRef, reason: 'OTHER' }).code, 'INVALID');
  assert.equal(apply(data, cashier, { ...base(IDS.cashier), kind: 'COMP_ITEM', orderRef, itemRef: latte.itemRef, reason: 'WAIT_APOLOGY' }).status, 'applied');
  assert.equal(remainingKurus(data.orders.find((o) => o.id === orderRef)), 0);
});

test('S4/S5: ayakta satış + kısmi nakit + kart; fazla tahsilat reddedilir; kapanınca yeni ödeme alınmaz', () => {
  const data = fresh();
  const orderRef = local();
  const open = apply(data, cashier, { ...base(IDS.cashier), kind: 'OPEN_TAKEAWAY', orderRef, items: [item(IDS.tost, 2, '150.00')] });
  assert.equal(open.status, 'applied');
  assert.equal(open.prints[0].station, 'KITCHEN');
  assert.equal(apply(data, cashier, { ...base(IDS.cashier), kind: 'PAY', orderRef, method: 'CASH', amount: '100.00' }).status, 'applied');
  assert.equal(apply(data, cashier, { ...base(IDS.cashier), kind: 'PAY', orderRef, method: 'CARD_POS', amount: '250.00' }).code, 'OVERPAY');
  assert.equal(apply(data, cashier, { ...base(IDS.cashier), kind: 'PAY', orderRef, method: 'CARD_POS', amount: '200.00' }).status, 'applied');
  const order = data.orders.find((o) => o.id === orderRef);
  assert.equal(order.status, 'CLOSED');
  assert.equal(apply(data, cashier, { ...base(IDS.cashier), kind: 'PAY', orderRef, method: 'CASH', amount: '1.00' }).code, 'ORDER_CLOSED');
  assert.equal(apply(data, waiter, { ...base(IDS.waiter), kind: 'PAY', orderRef, method: 'CASH', amount: '1.00' }).code, 'FORBIDDEN');
});

test('kısmen ödenmiş adisyon iptal edilemez; ödenmiş ürün iptal/ikram edilemez', () => {
  const data = fresh();
  const orderRef = local();
  apply(data, cashier, { ...base(IDS.cashier), kind: 'OPEN_TAKEAWAY', orderRef, items: [item(IDS.latte, 1, '100.00')] });
  apply(data, cashier, { ...base(IDS.cashier), kind: 'PAY', orderRef, method: 'CASH', amount: '50.00' });
  assert.equal(apply(data, cashier, { ...base(IDS.cashier), kind: 'CANCEL_ORDER', orderRef, reason: 'hata' }).code, 'PAID');
});

test('S11: fiyat oynanmışsa ya da menü değişmişse reddedilir; işlemi başkası adına yapma reddedilir', () => {
  const data = fresh();
  const orderRef = local();
  apply(data, waiter, { ...base(IDS.waiter), kind: 'OPEN_TABLE', orderRef, tableId: IDS.t1 });
  const cheap = apply(data, waiter, { ...base(IDS.waiter), kind: 'ADD_ITEMS', orderRef, sent: true, snapshotId: data.snapshot.snapshotId, items: [item(IDS.latte, 1, '1.00')] });
  assert.equal(cheap.code, 'PRICE_MISMATCH');
  const impostor = apply(data, waiter, { ...base(IDS.cashier), kind: 'OPEN_TABLE', orderRef: local(), tableId: IDS.t1 });
  assert.equal(impostor.code, 'GRANT_MISMATCH');
  assert.equal(apply(data, waiter, { ...base(IDS.waiter), kind: 'OPEN_TABLE', orderRef: local(), tableId: '0190a0b0-0000-7000-8000-00000000ffff' }).code, 'TABLE_NOT_FOUND');
});

test('anlık görüntü: bekleyen işlem varken adisyonlar ezilmez; yokken buluttaki alınır', () => {
  const data = fresh();
  const orderRef = local();
  apply(data, waiter, { ...base(IDS.waiter), kind: 'OPEN_TABLE', orderRef, tableId: IDS.t1 });
  acceptSnapshot(data, snapshot({ snapshotId: 'snap-0002-abcdef' }), now);
  assert.ok(data.orders.some((o) => o.id === orderRef));
  acknowledge(data, data.log.map((e) => ({ opId: e.op.opId, status: 'applied' })), now);
  assert.equal(data.log.length, 0);
  acceptSnapshot(data, snapshot({ snapshotId: 'snap-0003-abcdef' }), now);
  assert.ok(!data.orders.some((o) => o.id === orderRef));
});

test('bulutun reddettiği işlem ayrı listeye alınır; görünüm menüyü yalnız değişince gönderir', () => {
  const data = fresh();
  const orderRef = local();
  apply(data, waiter, { ...base(IDS.waiter), kind: 'OPEN_TABLE', orderRef, tableId: IDS.t1 });
  const r = acknowledge(data, [{ opId: data.log[0].op.opId, status: 'rejected', code: 'FORBIDDEN', message: 'x' }], now);
  assert.deepEqual(r, { removed: 1, rejected: 1 });
  assert.equal(data.rejected[0].code, 'FORBIDDEN');
  assert.ok(clientView(data, null).static);
  assert.equal(clientView(data, data.snapshot.snapshotId).static, undefined);
});

test('patron adları görünümle kasaya gider; masanın ve hesabın patron numarası korunur', () => {
  const base = snapshot();
  const people = [{ id: 'patron-1', name: 'Ortak 1' }];
  const data = emptyHubData({ branchId: 'b1', hubKey: 'k', keyVersion: 1, hubDeviceId: 'dev-bar' });
  acceptSnapshot(
    data,
    {
      ...base,
      tables: base.tables.map((t) => (t.id === IDS.t1 ? { ...t, ownerTab: true, ownerTabPersonId: 'patron-1' } : t)),
      openOrders: base.openOrders.map((o) => ({ ...o, ownerTab: true, ownerTabPersonId: 'patron-1' })),
      ownerTabPeople: people,
    },
    now,
  );
  const view = clientView(data, null);
  assert.deepEqual(view.static.ownerTabPeople, people);
  assert.equal(view.static.tables.find((t) => t.id === IDS.t1).ownerTabPersonId, 'patron-1');
  assert.equal(view.orders[0].ownerTabPersonId, 'patron-1');
  // Eski bulut alanı göndermez: görünümde de yok.
  assert.equal(clientView(fresh(), null).static.ownerTabPeople, undefined);
});

test('hesap fişi: ikram sıfır, kalan doğru; Ç-numarası iş gününe göre sıfırlanır', () => {
  const data = fresh();
  const orderRef = local();
  apply(data, cashier, { ...base(IDS.cashier), kind: 'OPEN_TAKEAWAY', orderRef, items: [item(IDS.latte, 2, '100.00')] });
  const bill = billTicket(data, orderRef, 'Can Ö.', now);
  assert.equal(bill.kind, 'BILL');
  assert.deepEqual(bill.totals.at(-1), { label: 'KALAN', value: '200,00 TL' });
  // 03:59 hâlâ dünün iş günü (sınır 04:00).
  assert.equal(businessDay(new Date('2026-10-14T00:59:00Z'), 'Europe/Istanbul', 240), '2026-10-13');
  assert.equal(businessDay(new Date('2026-10-14T01:01:00Z'), 'Europe/Istanbul', 240), '2026-10-14');
});

// ── v2: yetenekler, seçimli satırlar, sipariş işleri ────────────────────────

function freshV2(overrides) {
  const data = emptyHubData({ branchId: 'b1', hubKey: 'k', keyVersion: 1, hubDeviceId: 'dev-bar' });
  acceptSnapshot(data, snapshotV2(overrides), now);
  data.mode = 'offline';
  return data;
}
const waiter2 = grant(IDS.waiter, 'Zeynep K.', [...WAITER_PERMS, ...ORDER_OPS_PERMS]);
const cashier2 = grant(IDS.cashier, 'Can Ö.', [...CASHIER_PERMS, ...ORDER_OPS_PERMS]);
const manager2 = grant(IDS.manager, 'Mehmet D.', [...MANAGER_PERMS, ...ORDER_OPS_PERMS]);
const orderOf = (data, ref) => data.orders.find((o) => o.id === ref);
const op = (g, body) => ({ ...base(g.claims.uid), ...body });

/** Masa aç + ürün ekle (gönderilmiş). Dönen: adisyon kimliği ve satır kimlikleri. */
function openWith(data, g, tableId, items, { sent = true } = {}) {
  const orderRef = local();
  assert.equal(apply(data, g, op(g, { kind: 'OPEN_TABLE', orderRef, tableId })).status, 'applied');
  const added = apply(data, g, op(g, { kind: 'ADD_ITEMS', orderRef, sent, snapshotId: data.snapshot.snapshotId, items }));
  assert.equal(added.status, 'applied', added.message);
  return { orderRef, added, refs: items.map((row) => row.itemRef) };
}
const setMenuItem = (qty = 1, extra = {}) => ({
  itemRef: local(),
  productId: IDS.kebapMenu,
  qty,
  unitPrice: '200.00',
  setMenu: [
    { groupIndex: 0, productId: IDS.corba, itemRef: local() },
    { groupIndex: 1, productId: IDS.kebap, itemRef: local() },
    { groupIndex: 2, productId: IDS.kunefe, itemRef: local() },
  ],
  ...extra,
});

test('v2 yetenek kapısı: eski görüntüde (features yok) v2 işlemleri ve seçimli/bekletilen satır reddedilir', () => {
  const data = fresh();
  assert.deepEqual(hubFeatures(data.snapshot), []);
  assert.deepEqual(hubFeatures(null), []);
  assert.deepEqual(clientView(data, null).static.features, []);
  assert.equal(clientView(data, null).static.pricing, undefined);
  const g = grant(IDS.manager, 'Mehmet D.', [...MANAGER_PERMS, ...ORDER_OPS_PERMS]);
  const { orderRef, refs } = openWith(data, g, IDS.t1, [item(IDS.latte, 1, '100.00')]);
  const v2ops = [
    { kind: 'TRANSFER', orderRef, tableId: IDS.t2 },
    { kind: 'MOVE_ITEMS', orderRef, tableId: IDS.t2, newOrderRef: local(), items: [{ itemRef: refs[0], qty: 1, newItemRef: local() }] },
    { kind: 'SERVE_ITEMS', orderRef, itemRefs: refs },
    { kind: 'SET_GUESTS', orderRef, guestCount: 4 },
    { kind: 'REQUEST_BILL', orderRef, requested: true },
    { kind: 'FIRE', orderRef, itemRefs: refs },
    { kind: 'UNCOMP_ITEM', orderRef, itemRef: refs[0] },
    { kind: 'SETTLE_ZERO', orderRef },
    { kind: 'ADD_ITEMS', orderRef, sent: true, snapshotId: data.snapshot.snapshotId, items: [{ ...item(IDS.latte, 1, '100.00'), hold: true }] },
    { kind: 'ADD_ITEMS', orderRef, sent: true, snapshotId: data.snapshot.snapshotId, items: [{ ...item(IDS.latte, 1, '100.00'), portion: 'LARGE' }] },
    { kind: 'OPEN_TAKEAWAY', orderRef: local(), snapshotId: data.snapshot.snapshotId, items: [{ ...item(IDS.latte, 1, '115.00'), options: [{ groupId: IDS.milkGroup, optionId: 'oat' }] }] },
  ];
  for (const body of v2ops) {
    const res = apply(data, g, op(g, body));
    assert.equal(res.code, 'UNSUPPORTED', body.kind);
  }
  assert.equal(data.log.length, 2, 'reddedilen işlem günlüğe girmez');
});

test('v2 yetenek kapısı: bulut yalnız ORDER_OPS diyorsa seçim reddedilir, taşıma çalışır; bilinmeyen yetenek yok sayılır', () => {
  const data = freshV2({ features: ['ORDER_OPS', 'FUTURE_THING'] });
  assert.deepEqual(hubFeatures(data.snapshot), ['ORDER_OPS']);
  const { orderRef } = openWith(data, manager2, IDS.t1, [item(IDS.latte, 1, '100.00')]);
  const portion = apply(data, manager2, op(manager2, {
    kind: 'ADD_ITEMS', orderRef, sent: true, snapshotId: data.snapshot.snapshotId, items: [{ ...item(IDS.kebap, 1, '90.00'), portion: 'HALF' }],
  }));
  assert.equal(portion.code, 'UNSUPPORTED');
  assert.equal(apply(data, manager2, op(manager2, { kind: 'TRANSFER', orderRef, tableId: IDS.t3 })).status, 'applied');
});

test('v2 görünüm: features ve pricing ekranlara gider', () => {
  const data = freshV2();
  const view = clientView(data, null);
  assert.deepEqual(view.static.features, ['ORDER_OPS', 'CHOICES']);
  assert.ok(view.static.pricing.products[IDS.kebapMenu].setMenu);
  assert.equal(view.static.tables.find((t) => t.id === IDS.tOwner).ownerTab, true);
});

test('v2 seçimli satır: porsiyon, temel boy, zorunlu seçenek, fiyat doğrulaması', () => {
  const data = freshV2();
  const half = { ...item(IDS.kebap, 2, '90.00'), portion: 'HALF' };
  const plainSized = item(IDS.filtre, 1, '90.00');
  const large = { ...item(IDS.filtre, 1, '110.00'), portion: 'LARGE' };
  const oat = { ...item(IDS.flatWhite, 1, '125.00'), options: [{ groupId: IDS.milkGroup, optionId: 'oat' }] };
  const { orderRef, added } = openWith(data, waiter2, IDS.t1, [half, plainSized, large, oat]);
  const order = orderOf(data, orderRef);
  const byId = (ref) => order.items.find((row) => row.id === ref);
  assert.deepEqual([byId(half.itemRef).name, byId(half.itemRef).unitPrice, byId(half.itemRef).portion], ['Kebap (Yarım)', '90.00', 'HALF']);
  // Boylu ürün seçimsiz eklenince temel boy (çevrimiçi `defaultSaleCode`).
  assert.deepEqual([byId(plainSized.itemRef).name, byId(plainSized.itemRef).portion], ['Filtre (Orta)', 'MEDIUM']);
  assert.equal(byId(large.itemRef).name, 'Filtre (Büyük)');
  assert.deepEqual([byId(oat.itemRef).name, byId(oat.itemRef).unitPrice], ['Flat White · Yulaf sütü', '125.00']);
  assert.equal(remainingKurus(order), 2 * 9000 + 9000 + 11000 + 12500);
  assert.deepEqual(added.prints.find((p) => p.station === 'KITCHEN').items.map((i) => i.name), ['Kebap (Yarım)']);

  const add = (items) => apply(data, waiter2, op(waiter2, { kind: 'ADD_ITEMS', orderRef, sent: true, snapshotId: data.snapshot.snapshotId, items }));
  assert.equal(add([item(IDS.flatWhite, 1, '110.00')]).code, 'CHOICE_REQUIRED', 'zorunlu süt seçimi');
  assert.equal(add([{ ...item(IDS.flatWhite, 1, '110.00'), options: [{ groupId: IDS.milkGroup, optionId: 'oat' }] }]).code, 'PRICE_MISMATCH');
  assert.equal(add([{ ...item(IDS.latte, 1, '100.00'), portion: 'LARGE' }]).code, 'CHOICE_REQUIRED', 'boyu olmayan ürün');
  assert.equal(add([item(IDS.kebapMenu, 1, '200.00')]).code, 'CHOICE_REQUIRED', 'set menü seçimsiz');
  assert.equal(order.items.length, 4);
});

test('v2 CHOICES açık ama görüntüde pricing yok → seçim reddedilir (CHOICES_UNSUPPORTED)', () => {
  const data = freshV2({ pricing: null });
  const { orderRef } = openWith(data, waiter2, IDS.t1, [item(IDS.latte, 1, '100.00')]);
  const res = apply(data, waiter2, op(waiter2, {
    kind: 'ADD_ITEMS', orderRef, sent: true, snapshotId: data.snapshot.snapshotId, items: [{ ...item(IDS.kebap, 1, '90.00'), portion: 'HALF' }],
  }));
  assert.equal(res.code, 'CHOICES_UNSUPPORTED');
});

test('v2 ayakta satış: al götür fiyatı; eski kasanın salon fiyatı da kabul (seçimsiz satır)', () => {
  const data = freshV2();
  const takeaway = local();
  const res = apply(data, cashier2, op(cashier2, { kind: 'OPEN_TAKEAWAY', orderRef: takeaway, items: [item(IDS.tost, 1, '140.00')] }));
  assert.equal(res.status, 'applied');
  assert.equal(orderOf(data, takeaway).items[0].unitPrice, '140.00');
  const legacy = local();
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'OPEN_TAKEAWAY', orderRef: legacy, items: [item(IDS.tost, 1, '150.00')] })).status, 'applied');
  assert.equal(orderOf(data, legacy).items[0].unitPrice, '150.00');
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'OPEN_TAKEAWAY', orderRef: local(), items: [item(IDS.tost, 1, '120.00')] })).code, 'PRICE_MISMATCH');
});

test('v2 set menü: yemeklere bölünür (₺200 → 40/100/60), ortak setMenuId; tek yemeğin iptali menünün tamamını iptal eder', () => {
  const data = freshV2();
  const menu = setMenuItem(1);
  const { orderRef, added } = openWith(data, cashier2, IDS.t1, [menu]);
  const order = orderOf(data, orderRef);
  assert.deepEqual(
    order.items.map((row) => [row.id, row.name, row.unitPrice, row.setMenuId, row.setMenuName]),
    menu.setMenu.map((choice, index) => [choice.itemRef, ['Çorba', 'Kebap', 'Künefe'][index], ['40.00', '100.00', '60.00'][index], menu.itemRef, 'Kebap Menü']),
  );
  assert.equal(remainingKurus(order), 20000);
  assert.deepEqual(added.prints.map((p) => p.items.length), [3]);

  const wrong = setMenuItem(1);
  wrong.setMenu[1] = { groupIndex: 1, productId: IDS.kunefe, itemRef: local() };
  const bad = apply(data, cashier2, op(cashier2, { kind: 'ADD_ITEMS', orderRef, sent: true, snapshotId: data.snapshot.snapshotId, items: [wrong] }));
  assert.equal(bad.code, 'CHOICE_REQUIRED');

  const cancel = apply(data, cashier2, op(cashier2, { kind: 'CANCEL_ITEM', orderRef, itemRef: menu.setMenu[1].itemRef, reason: 'yanlış', wasPrepared: false }));
  assert.equal(cancel.status, 'applied');
  assert.ok(order.items.every((row) => row.status === 'CANCELLED'));
  assert.equal(remainingKurus(order), 0);
  assert.equal(cancel.prints.length, 1);
  assert.equal(cancel.prints[0].kind, 'CANCELLATION');
  assert.equal(cancel.prints[0].only, 'printItemCancels');
  assert.equal(cancel.prints[0].items.length, 3);
});

test('v2 set menü: kullanılmış menü kimliği yeni eklemede reddedilir (iptal öbür menüyü iptal etmesin)', () => {
  const data = freshV2();
  const menu = setMenuItem(1);
  const { orderRef } = openWith(data, cashier2, IDS.t1, [menu]);
  const order = orderOf(data, orderRef);
  const before = order.items.length;
  // Aynı menü kimliği, yeni yemek kimlikleri — aynı adisyonda da başka adisyonda da kabul edilmez.
  const reused = setMenuItem(1, { itemRef: menu.itemRef });
  const again = apply(data, cashier2, op(cashier2, { kind: 'ADD_ITEMS', orderRef, sent: true, snapshotId: data.snapshot.snapshotId, items: [reused] }));
  assert.equal(again.code, 'INVALID');
  assert.equal(again.message, 'Set menü kimliği zaten kullanılmış');
  assert.equal(order.items.length, before, 'hiçbir satır yazılmadı');
  const other = local();
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'OPEN_TABLE', orderRef: other, tableId: IDS.t3 })).status, 'applied');
  const elsewhere = apply(data, cashier2, op(cashier2, { kind: 'ADD_ITEMS', orderRef: other, sent: true, snapshotId: data.snapshot.snapshotId, items: [setMenuItem(1, { itemRef: menu.itemRef })] }));
  assert.equal(elsewhere.code, 'INVALID');
  // Yeni menü kimliği geçer.
  const fresh = apply(data, cashier2, op(cashier2, { kind: 'ADD_ITEMS', orderRef, sent: true, snapshotId: data.snapshot.snapshotId, items: [setMenuItem(1)] }));
  assert.equal(fresh.status, 'applied', fresh.message);
});

test('v2 set menü iptali: onay eşiği menünün TAMAMINA bakar; ödenmiş tutarın altına inen iptal reddedilir', () => {
  const data = freshV2();
  const menu = setMenuItem(3); // 3 × ₺200 = ₺600 ≥ ₺500 eşik
  const { orderRef } = openWith(data, cashier2, IDS.t1, [menu, item(IDS.latte, 1, '100.00')]);
  const cancel = (g) => apply(data, g, op(g, { kind: 'CANCEL_ITEM', orderRef, itemRef: menu.setMenu[0].itemRef, reason: 'yanlış sipariş', wasPrepared: false }));
  assert.equal(cancel(cashier2).code, 'APPROVAL_REQUIRED');
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '650.00' })).status, 'applied');
  assert.equal(cancel(manager2).code, 'PAID', 'kalan ₺100 < alınan ₺650');
  assert.ok(orderOf(data, orderRef).items.every((row) => row.status === 'PRINTED'), 'reddedilen iptal hiçbir satırı değiştirmez');
});

test('v2 "sonra gelsin" + gönder/ateşle: FIRE yalnız listelenen bekleyenleri basar; "Gönder" sonra gelsini bırakır; çift FIRE tekrar', () => {
  const data = freshV2();
  const now1 = item(IDS.latte, 1, '100.00');
  const later = { ...item(IDS.tost, 1, '150.00'), hold: true };
  const heldMenu = setMenuItem(1, { hold: true });
  const { orderRef, added } = openWith(data, waiter2, IDS.t1, [now1, later, heldMenu]);
  const order = orderOf(data, orderRef);
  assert.deepEqual(added.prints.map((p) => p.station), ['BAR']);
  assert.equal(order.items.find((r) => r.id === later.itemRef).status, 'PENDING');
  assert.equal(order.items.find((r) => r.id === later.itemRef).held, true);
  // Set menüde bekleme yalnız mutfak ekranındaki istasyonlarda — üçü de mutfak.
  assert.ok(order.items.filter((r) => r.setMenuId).every((r) => r.held === true && r.status === 'PENDING'));

  // "Yaz" ile yazılan (sent:false) satır.
  const unsent = item(IDS.kebap, 1, '150.00');
  apply(data, waiter2, op(waiter2, { kind: 'ADD_ITEMS', orderRef, sent: false, snapshotId: data.snapshot.snapshotId, items: [unsent] }));
  const fire = (itemRefs) => apply(data, waiter2, op(waiter2, { kind: 'FIRE', orderRef, itemRefs }));
  const names = (res) => res.prints.flatMap((p) => p.items.map((i) => i.name)).sort();

  // "Gönder": yalnız "Yaz" ile yazılan — sonra gelsin satırları bekler, fişleri çıkmaz.
  const send = fire([unsent.itemRef]);
  assert.equal(send.status, 'applied');
  assert.deepEqual(names(send), ['Kebap']);
  assert.equal(order.items.find((r) => r.id === unsent.itemRef).status, 'PRINTED');
  assert.equal(order.items.find((r) => r.id === later.itemRef).held, true);
  assert.equal(order.items.find((r) => r.id === later.itemRef).status, 'PENDING');
  assert.ok(order.items.filter((r) => r.setMenuId).every((r) => r.held === true && r.status === 'PENDING'));

  // Listede olup artık bekleyen olmayan (zaten basılmış) ve bilinmeyen satır atlanır.
  assert.equal(fire([unsent.itemRef, local()]).status, 'duplicate');

  // "Ateşle": bütün bekleyenler (sonra gelsin + set menü).
  const pending = order.items.filter((r) => r.status === 'PENDING').map((r) => r.id);
  const all = fire([...pending, unsent.itemRef]);
  assert.equal(all.status, 'applied');
  // Mutfak fişleri istasyona göre (tostun hazırlık istasyonu yok, öbürleri "Mutfak").
  assert.ok(all.prints.every((p) => p.station === 'KITCHEN' && p.kind === 'ORDER'));
  assert.deepEqual(names(all), ['Kebap', 'Künefe', 'Tost', 'Çorba'].sort());
  assert.ok(order.items.every((r) => r.status === 'PRINTED' && r.held === undefined));
  assert.equal(fire(pending).status, 'duplicate');
});

test('v2 servis edildi + hesap istendi: yalnız PRINTED/READY servis edilir; hepsi servis edilmeden hesap istenmez', () => {
  const data = freshV2();
  const a = item(IDS.latte, 1, '100.00');
  const b = { ...item(IDS.tost, 1, '150.00'), hold: true };
  const { orderRef } = openWith(data, waiter2, IDS.t1, [a, b]);
  const order = orderOf(data, orderRef);
  const serve = (itemRefs, g = waiter2) => apply(data, g, op(g, { kind: 'SERVE_ITEMS', orderRef, itemRefs }));
  const bill = (requested, g = waiter2) => apply(data, g, op(g, { kind: 'REQUEST_BILL', orderRef, requested }));

  assert.equal(serve([b.itemRef]).code, 'INVALID_STATUS', 'PENDING servis edilemez');
  assert.equal(serve([local()]).code, 'ITEM_NOT_FOUND');
  assert.equal(apply(data, waiter, op(waiter, { kind: 'SERVE_ITEMS', orderRef, itemRefs: [a.itemRef] })).code, 'FORBIDDEN');
  assert.equal(serve([a.itemRef, b.itemRef]).status, 'applied', 'karışık: geçemeyen atlanır');
  assert.deepEqual(order.items.map((r) => r.status), ['SERVED', 'PENDING']);
  assert.equal(serve([a.itemRef]).status, 'duplicate');

  assert.equal(bill(true).message, 'Tüm kalemler servis edilmeden hesap istenemez');
  apply(data, waiter2, op(waiter2, { kind: 'FIRE', orderRef, itemRefs: [b.itemRef] }));
  serve([b.itemRef]);
  assert.equal(bill(true).status, 'applied');
  assert.equal(order.billRequested, true);
  assert.equal(bill(true).status, 'duplicate');
  assert.equal(bill(false).status, 'applied');
  assert.equal(order.billRequested, undefined);
  assert.equal(bill(false).status, 'duplicate');

  const owner = apply(data, waiter2, op(waiter2, { kind: 'REQUEST_BILL', orderRef: IDS.ownerOrder, requested: true }));
  assert.equal(owner.code, 'OWNER_TAB');
});

test('v2 kişi sayısı: değişir; aynı sayı tekrar; kapalı adisyonda reddedilir', () => {
  const data = freshV2();
  const { orderRef } = openWith(data, waiter2, IDS.t1, [item(IDS.latte, 1, '100.00')]);
  const guests = (n) => apply(data, waiter2, op(waiter2, { kind: 'SET_GUESTS', orderRef, guestCount: n }));
  assert.equal(guests(4).status, 'applied');
  assert.equal(orderOf(data, orderRef).guestCount, 4);
  assert.equal(guests(4).status, 'duplicate');
  apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '100.00' }));
  assert.equal(guests(5).code, 'ORDER_CLOSED');
});

test('v2 ikram + geri al: ikram ödenecek tutarı tahsil edilenin altına indiremez; patron hesabında ikram yok', () => {
  const data = freshV2();
  const a = item(IDS.latte, 1, '100.00');
  const b = item(IDS.tost, 1, '150.00');
  const { orderRef } = openWith(data, cashier2, IDS.t1, [a, b]);
  const order = orderOf(data, orderRef);
  const comp = (itemRef) => apply(data, cashier2, op(cashier2, { kind: 'COMP_ITEM', orderRef, itemRef, reason: 'CHEF' }));
  const uncomp = (itemRef) => apply(data, cashier2, op(cashier2, { kind: 'UNCOMP_ITEM', orderRef, itemRef }));

  assert.equal(uncomp(a.itemRef).message, 'Bu üründe ikram yok');
  assert.equal(comp(a.itemRef).status, 'applied');
  assert.equal(remainingKurus(order), 15000);
  assert.equal(uncomp(a.itemRef).status, 'applied');
  assert.equal(order.items[0].comped, false);
  assert.equal(remainingKurus(order), 25000);

  apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '120.00' }));
  assert.equal(comp(b.itemRef).message, 'Bu ikram ödenecek tutarı tahsil edilenin altına indirir — önce iade gerekir', 'kalan ₺130 < tost ₺150');
  assert.equal(comp(a.itemRef).status, 'applied', 'latte ₺100 ≤ kalan ₺130');
  assert.equal(remainingKurus(order), 3000);

  const owner = apply(data, cashier2, op(cashier2, { kind: 'COMP_ITEM', orderRef: IDS.ownerOrder, itemRef: IDS.ownerItem, reason: 'CHEF' }));
  assert.equal(owner.code, 'OWNER_TAB');
});

test('v2 bedelsiz kapat: kalan varsa red; tamamı ikram → kapanır (fiş istemcinin isteğiyle); yetki ödeme alma; tekrar; patron hesabı', () => {
  const data = freshV2();
  const a = item(IDS.latte, 1, '100.00');
  const b = item(IDS.tost, 1, '150.00');
  const { orderRef } = openWith(data, cashier2, IDS.t1, [a, b]);
  const order = orderOf(data, orderRef);
  const settle = (g) => apply(data, g, op(g, { kind: 'SETTLE_ZERO', orderRef }));

  const owed = settle(cashier2);
  assert.equal(owed.code, 'INVALID');
  assert.equal(owed.message, 'Ödenecek tutar var — önce ödeme alın');
  for (const itemRef of [a.itemRef, b.itemRef]) {
    assert.equal(apply(data, cashier2, op(cashier2, { kind: 'COMP_ITEM', orderRef, itemRef, reason: 'CHEF' })).status, 'applied');
  }
  assert.equal(remainingKurus(order), 0);
  assert.equal(settle(waiter2).code, 'FORBIDDEN', 'garsonda payment:collect yok');

  const logBefore = data.log.length;
  const signed = sign(cashier2, op(cashier2, { kind: 'SETTLE_ZERO', orderRef }));
  const closed = applyOp(data, signed, cashier2.claims, now);
  assert.equal(closed.status, 'applied', closed.message);
  assert.deepEqual(closed.prints, [], 'ödemeyle kapanış gibi: hesap fişi /v1/bill ile');
  assert.equal(order.status, 'CLOSED');
  assert.equal(order.closedAt, signed.op.at);
  assert.equal(data.log.length, logBefore + 1);
  assert.equal(data.log.at(-1).op.kind, 'SETTLE_ZERO');
  const bill = billTicket(data, orderRef, 'Can Ö.', now);
  assert.equal(bill.totals.at(-1).value, '0,00 TL');

  assert.equal(applyOp(data, signed, cashier2.claims, now).status, 'duplicate', 'aynı işlem');
  assert.equal(settle(cashier2).status, 'duplicate', 'çift dokunuş (yeni işlem kimliği)');
  assert.equal(data.log.length, logBefore + 1);
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '1.00' })).code, 'ORDER_CLOSED');

  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'SETTLE_ZERO', orderRef: IDS.ownerOrder })).code, 'OWNER_TAB');
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'SETTLE_ZERO', orderRef: local() })).code, 'ORDER_NOT_FOUND');
});

test('v2 masa taşıma: kaporalı adisyon dolu masaya birleştirilmez; boş masaya taşınır, kaporasız adisyon kaporalıya katılır', () => {
  const s = snapshotV2();
  const cloud = s.openOrders.find((o) => o.id === IDS.cloudOrder);
  cloud.pendingDeposit = '50.00';
  const data = emptyHubData({ branchId: 'b1', hubKey: 'k', keyVersion: 1, hubDeviceId: 'dev-bar' });
  acceptSnapshot(data, s, now);
  data.mode = 'offline';
  const deposit = orderOf(data, IDS.cloudOrder);
  const { orderRef: busy } = openWith(data, cashier2, IDS.t1, [item(IDS.latte, 1, '100.00')]);
  const busyOrder = orderOf(data, busy);

  // Dolu masaya: masa taşıma da bütün adisyonu ürün taşıma da reddedilir, hiçbir şey değişmez.
  const transfer = apply(data, manager2, op(manager2, { kind: 'TRANSFER', orderRef: IDS.cloudOrder, tableId: IDS.t1 }));
  assert.equal(transfer.code, 'DEPOSIT');
  assert.equal(transfer.message, 'Bu adisyonda kapora var — dolu masaya internet gelince birleştirin');
  const whole = apply(data, manager2, op(manager2, {
    kind: 'MOVE_ITEMS',
    orderRef: IDS.cloudOrder,
    tableId: IDS.t1,
    newOrderRef: local(),
    items: [{ itemRef: IDS.cloudItem, qty: 2, newItemRef: local() }],
  }));
  assert.equal(whole.code, 'DEPOSIT');
  assert.equal(deposit.status, 'OPEN');
  assert.equal(deposit.tableId, IDS.t2);
  assert.equal(deposit.items.length, 1);
  assert.equal(busyOrder.items.length, 1);

  // Kaporasız adisyon kaporalının masasına katılır: kapora hedefte kalır.
  assert.equal(apply(data, manager2, op(manager2, { kind: 'TRANSFER', orderRef: busy, tableId: IDS.t2 })).status, 'applied');
  assert.equal(deposit.pendingDeposit, '50.00');
  assert.equal(deposit.items.length, 2);

  // Boş masaya taşıma serbest; kapora adisyonla gider.
  assert.equal(apply(data, manager2, op(manager2, { kind: 'TRANSFER', orderRef: IDS.cloudOrder, tableId: IDS.t3 })).status, 'applied');
  assert.equal(deposit.tableId, IDS.t3);
  assert.equal(deposit.pendingDeposit, '50.00');
});

test('ödeme satırları: görüntüdekiler kopyalanır, kesintide alınan eklenir, birleştirmede hedefe geçer', () => {
  const s = snapshotV2();
  const cloud = s.openOrders.find((o) => o.id === IDS.cloudOrder);
  cloud.paidTotal = '50.00';
  cloud.payments = [{ id: 'pay-bulut-1', method: 'CARD_POS', amount: '50.00', at: '2026-12-06T09:00:00.000Z' }];
  const data = emptyHubData({ branchId: 'b1', hubKey: 'k', keyVersion: 1, hubDeviceId: 'dev-bar' });
  acceptSnapshot(data, s, now);
  data.mode = 'offline';
  const order = orderOf(data, IDS.cloudOrder);

  const pay = op(cashier2, { kind: 'PAY', orderRef: IDS.cloudOrder, method: 'CASH', amount: '30.00' });
  assert.equal(apply(data, cashier2, pay).status, 'applied');
  assert.deepEqual(order.payments, [
    { id: 'pay-bulut-1', method: 'CARD_POS', amount: '50.00', at: '2026-12-06T09:00:00.000Z' },
    { id: pay.opId, method: 'CASH', amount: '30.00', at: pay.at },
  ]);
  assert.equal(order.paidTotal, '80.00');
  assert.equal(data.snapshot.openOrders.find((o) => o.id === IDS.cloudOrder).payments.length, 1, 'görüntü değişmedi');

  // Reddedilen ödeme satır eklemez.
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef: IDS.cloudOrder, method: 'CASH', amount: '999.00' })).code, 'OVERPAY');
  assert.equal(order.payments.length, 2);

  // Birleştirme: kaynağın ödemeleri hedefe geçer, kaynakta kalmaz.
  const { orderRef: other } = openWith(data, cashier2, IDS.t1, [item(IDS.latte, 1, '100.00')]);
  const otherPay = op(cashier2, { kind: 'PAY', orderRef: other, method: 'CARD_POS', amount: '20.00' });
  assert.equal(apply(data, cashier2, otherPay).status, 'applied');
  assert.equal(apply(data, manager2, op(manager2, { kind: 'TRANSFER', orderRef: other, tableId: IDS.t2 })).status, 'applied');
  assert.deepEqual(order.payments.map((p) => [p.id, p.amount]), [
    ['pay-bulut-1', '50.00'],
    [pay.opId, '30.00'],
    [otherPay.opId, '20.00'],
  ]);
  assert.equal(order.paidTotal, '100.00');
  assert.equal(orderOf(data, other).payments, undefined);
});

test('v2 bedelsiz kapat: görüntüdeki kapora merkeze taşınır ve kapanışı engeller; boş adisyon kapanmaz', () => {
  const s = snapshotV2();
  const cloud = s.openOrders.find((o) => o.id === IDS.cloudOrder);
  cloud.discountTotal = '200.00'; // tamamı indirimli
  cloud.pendingDeposit = '50.00';
  const data = emptyHubData({ branchId: 'b1', hubKey: 'k', keyVersion: 1, hubDeviceId: 'dev-bar' });
  acceptSnapshot(data, s, now);
  data.mode = 'offline';
  const order = orderOf(data, IDS.cloudOrder);
  assert.equal(order.pendingDeposit, '50.00', 'görüntüden merkeze');
  assert.equal(remainingKurus(order), 0);
  const res = apply(data, cashier2, op(cashier2, { kind: 'SETTLE_ZERO', orderRef: IDS.cloudOrder }));
  assert.equal(res.code, 'DEPOSIT');
  assert.equal(res.message, 'Bu adisyonda kapora var — internet gelince kapatın');
  assert.equal(order.status, 'OPEN');
  order.pendingDeposit = '0.00';
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'SETTLE_ZERO', orderRef: IDS.cloudOrder })).status, 'applied', 'sıfır kapora engel değil');

  const empty = local();
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'OPEN_TABLE', orderRef: empty, tableId: IDS.t1 })).status, 'applied');
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'SETTLE_ZERO', orderRef: empty })).message, 'Adisyonda ürün yok — boş adisyon iptal edilir');
});

test('v2 patron hesabı: ödeme ve adisyon iptali kesintide de reddedilir', () => {
  const data = freshV2();
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef: IDS.ownerOrder, method: 'CASH', amount: '100.00' })).code, 'OWNER_TAB');
  assert.equal(
    apply(data, manager2, op(manager2, { kind: 'CANCEL_ORDER', orderRef: IDS.ownerOrder, reason: 'yanlış sipariş', wasPrepared: false })).code,
    'OWNER_TAB',
  );
});

test('v2 masa taşıma: boş masaya taşınır (fiş yok); dolu masada birleşir — hedef kalır, ödeme ve kişi toplanır, kaynak kapanır', () => {
  const data = freshV2();
  const { orderRef } = openWith(data, waiter2, IDS.t1, [item(IDS.tost, 1, '150.00')]);
  const order = orderOf(data, orderRef);
  const transfer = (tableId, ref = orderRef, g = waiter2) => apply(data, g, op(g, { kind: 'TRANSFER', orderRef: ref, tableId }));

  assert.equal(apply(data, waiter, op(waiter, { kind: 'TRANSFER', orderRef, tableId: IDS.t3 })).code, 'FORBIDDEN');
  assert.equal(transfer(IDS.t1).message, 'Adisyon zaten bu masada');
  assert.equal(transfer(IDS.tOwner).code, 'OWNER_TAB');
  assert.equal(transfer(IDS.t3, IDS.ownerOrder).code, 'OWNER_TAB');
  assert.equal(transfer('0190a0b0-0000-7000-8000-000000000199').code, 'TABLE_NOT_FOUND');
  const moved = transfer(IDS.t3);
  assert.equal(moved.status, 'applied');
  assert.deepEqual(moved.prints, []);
  assert.equal(order.tableId, IDS.t3);
  // Eski masa boşaldı: yeniden açılabilir.
  assert.equal(apply(data, waiter2, op(waiter2, { kind: 'OPEN_TABLE', orderRef: local(), tableId: IDS.t1 })).status, 'applied');

  apply(data, waiter2, op(waiter2, { kind: 'SET_GUESTS', orderRef, guestCount: 3 }));
  apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '50.00' }));
  const cloud = orderOf(data, IDS.cloudOrder); // Masa 2: latte ×2, 2 kişi
  cloud.billRequested = true;
  const merged = transfer(IDS.t2);
  assert.equal(merged.status, 'applied');
  assert.equal(merged.orderId, IDS.cloudOrder);
  assert.deepEqual(merged.prints, [], 'bütün adisyon taşıması fiş basmaz');
  assert.equal(order.status, 'CLOSED');
  assert.equal(order.mergedInto, IDS.cloudOrder);
  assert.deepEqual([order.items.length, order.paidTotal], [0, '0.00']);
  assert.deepEqual(
    [cloud.items.length, cloud.paidTotal, cloud.guestCount, cloud.billRequested, remainingKurus(cloud)],
    [2, '50.00', 5, true, 20000 + 15000 - 5000],
  );
  assert.equal(transfer(IDS.t3).code, 'ORDER_CLOSED');

  const takeaway = local();
  apply(data, cashier2, op(cashier2, { kind: 'OPEN_TAKEAWAY', orderRef: takeaway, items: [item(IDS.latte, 1, '100.00')] }));
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'TRANSFER', orderRef: takeaway, tableId: IDS.t3 })).message, 'Ayakta satış bir masaya taşınamaz');
});

test('v2 masa taşıma: birleşince kişi sayısı en çok 99, ikisi de bilinmiyorsa bilinmiyor', () => {
  const data = freshV2();
  const a = openWith(data, waiter2, IDS.t1, [item(IDS.latte, 1, '100.00')]);
  const b = openWith(data, waiter2, IDS.t3, [item(IDS.latte, 1, '100.00')]);
  apply(data, waiter2, op(waiter2, { kind: 'TRANSFER', orderRef: a.orderRef, tableId: IDS.t3 }));
  assert.equal(orderOf(data, b.orderRef).guestCount, null);
  const c = openWith(data, waiter2, IDS.t1, [item(IDS.latte, 1, '100.00')]);
  apply(data, waiter2, op(waiter2, { kind: 'SET_GUESTS', orderRef: c.orderRef, guestCount: 60 }));
  apply(data, waiter2, op(waiter2, { kind: 'SET_GUESTS', orderRef: b.orderRef, guestCount: 50 }));
  apply(data, waiter2, op(waiter2, { kind: 'TRANSFER', orderRef: c.orderRef, tableId: IDS.t3 }));
  assert.equal(orderOf(data, b.orderRef).guestCount, 99);
});

test('v2 ürün taşıma: boş masaya bölünen satır yeni adisyona (Ç-numarası); "TAŞINDI" yalnız basılmış ve servis edilmemiş satıra', () => {
  const data = freshV2();
  const latte = item(IDS.latte, 3, '100.00');
  const tost = item(IDS.tost, 1, '150.00');
  const kebap = item(IDS.kebap, 1, '150.00');
  const { orderRef } = openWith(data, waiter2, IDS.t1, [latte, tost]);
  apply(data, waiter2, op(waiter2, { kind: 'ADD_ITEMS', orderRef, sent: false, snapshotId: data.snapshot.snapshotId, items: [kebap] }));
  apply(data, waiter2, op(waiter2, { kind: 'SERVE_ITEMS', orderRef, itemRefs: [tost.itemRef] }));
  const source = orderOf(data, orderRef);
  const newOrderRef = local();
  const split = local();
  const res = apply(data, cashier2, op(cashier2, {
    kind: 'MOVE_ITEMS',
    orderRef,
    tableId: IDS.t3,
    newOrderRef,
    items: [
      { itemRef: latte.itemRef, qty: 1, newItemRef: split },
      { itemRef: tost.itemRef, qty: 1, newItemRef: local() },
      { itemRef: kebap.itemRef, qty: 1, newItemRef: local() },
    ],
  }));
  assert.equal(res.status, 'applied', res.message);
  assert.equal(res.orderId, newOrderRef);
  const target = orderOf(data, newOrderRef);
  assert.deepEqual([target.tableId, target.offlineNo, target.waiterId, target.status], [IDS.t3, 2, IDS.waiter, 'OPEN']);
  assert.equal(data.log.at(-1).offlineNo, 2);
  assert.deepEqual(target.items.map((r) => [r.id, r.qty, r.status]), [
    [split, 1, 'PRINTED'],
    [tost.itemRef, 1, 'SERVED'],
    [kebap.itemRef, 1, 'PENDING'],
  ]);
  assert.deepEqual(source.items.map((r) => [r.id, r.qty]), [[latte.itemRef, 2]]);
  assert.equal(source.status, 'OPEN');
  // Yalnız bölünen latte basılmıştı ve servis edilmemişti.
  assert.equal(res.prints.length, 1);
  assert.deepEqual(
    [res.prints[0].station, res.prints[0].heading, res.prints[0].footer, res.prints[0].only, res.prints[0].tableName, res.prints[0].orderLabel],
    ['BAR', '*** TAŞINDI ***', 'Önceki masa: Masa 1', 'printItemMoves', 'Masa 3', 'Ç-2'],
  );
  assert.deepEqual(res.prints[0].items, [{ qty: 1, name: 'Latte' }]);

  // Artık dolu olan masaya: bölünen parça var olan adisyona girer (yeni adisyon açılmaz).
  const full = apply(data, cashier2, op(cashier2, {
    kind: 'MOVE_ITEMS', orderRef, tableId: IDS.t3, newOrderRef: local(), items: [{ itemRef: latte.itemRef, qty: 1, newItemRef: local() }],
  }));
  assert.equal(full.orderId, newOrderRef);
  assert.equal(target.items.length, 4);
  assert.equal(source.items[0].qty, 1);
  assert.equal(data.log.at(-1).offlineNo, undefined);
});

test('v2 ürün taşıma: bütün satırlar tam adetle → masa taşıma (birleştirme dahil) + TAŞINDI fişi', () => {
  const data = freshV2();
  const latte = item(IDS.latte, 1, '100.00');
  const tost = item(IDS.tost, 2, '150.00');
  const { orderRef } = openWith(data, waiter2, IDS.t1, [latte, tost]);
  apply(data, waiter2, op(waiter2, { kind: 'SERVE_ITEMS', orderRef, itemRefs: [latte.itemRef] }));
  apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '30.00' }));
  const res = apply(data, cashier2, op(cashier2, {
    kind: 'MOVE_ITEMS',
    orderRef,
    tableId: IDS.t2,
    newOrderRef: local(),
    items: [
      { itemRef: latte.itemRef, qty: 1, newItemRef: local() },
      { itemRef: tost.itemRef, qty: 2, newItemRef: local() },
    ],
  }));
  assert.equal(res.status, 'applied', res.message);
  assert.equal(res.orderId, IDS.cloudOrder);
  const source = orderOf(data, orderRef);
  assert.deepEqual([source.status, source.mergedInto], ['CLOSED', IDS.cloudOrder]);
  assert.equal(orderOf(data, IDS.cloudOrder).paidTotal, '30.00', 'ödeme hedefe katılır (tam taşıma ödenmiş satıra da izin verir)');
  assert.deepEqual(res.prints.map((p) => [p.station, p.orderLabel, p.tableName, p.items.map((i) => i.name)]), [['KITCHEN', '41', 'Masa 2', ['Tost']]]);
  assert.equal(data.log.at(-1).offlineNo, undefined, 'yeni adisyon açılmadı');
});

test('v2 ürün taşıma kuralları: set menü bölünmez ama tek yemek bütün menüyü taşır; ödenmiş/ikram/iptal/fazla adet/patron/ödeme tabanı', () => {
  const data = freshV2();
  const menu = setMenuItem(2);
  const latte = item(IDS.latte, 2, '100.00');
  const tost = item(IDS.tost, 1, '150.00');
  const { orderRef } = openWith(data, cashier2, IDS.t1, [menu, latte, tost]);
  const source = orderOf(data, orderRef);
  const move = (items, extra = {}) =>
    apply(data, cashier2, op(cashier2, { kind: 'MOVE_ITEMS', orderRef, tableId: IDS.t3, newOrderRef: local(), items, ...extra }));
  const line = (itemRef, qty) => ({ itemRef, qty, newItemRef: local() });

  assert.equal(move([line(menu.setMenu[0].itemRef, 1)]).message, 'Set menü bölünemez — menünün tamamı taşınır');
  assert.equal(move([line(latte.itemRef, 3)]).message, 'Taşınacak adet satırdakinden fazla');
  assert.equal(move([line(local(), 1)]).code, 'ITEM_NOT_FOUND');
  assert.equal(move([line(latte.itemRef, 1)], { tableId: IDS.t1 }).message, 'Ürün zaten bu masada');
  assert.equal(move([line(latte.itemRef, 1)], { tableId: IDS.tOwner }).code, 'OWNER_TAB');
  assert.equal(move([line(latte.itemRef, 1)], { newOrderRef: orderRef }).message, 'newOrderRef kaynak adisyondan farklı olmalı');
  const takeawayRef = local();
  assert.equal(
    apply(data, cashier2, op(cashier2, { kind: 'OPEN_TAKEAWAY', orderRef: takeawayRef, items: [item(IDS.latte, 1, '100.00')] })).status,
    'applied',
  );
  assert.equal(move([line(latte.itemRef, 1)], { newOrderRef: takeawayRef }).message, 'Yeni adisyon kimliği zaten kullanılmış');
  apply(data, cashier2, op(cashier2, { kind: 'COMP_ITEM', orderRef, itemRef: latte.itemRef, reason: 'CHEF' }));
  assert.equal(move([line(latte.itemRef, 1)]).message, 'İkram edilmiş ürün bölünemez — tamamını taşıyın');
  apply(data, cashier2, op(cashier2, { kind: 'UNCOMP_ITEM', orderRef, itemRef: latte.itemRef }));
  apply(data, manager2, op(manager2, { kind: 'CANCEL_ITEM', orderRef, itemRef: tost.itemRef, reason: 'yanlış sipariş', wasPrepared: false }));
  assert.equal(move([line(tost.itemRef, 1)]).message, 'İptal edilmiş ürün taşınamaz');
  source.items.find((r) => r.id === latte.itemRef).paidQty = 1;
  assert.equal(move([line(latte.itemRef, 1)]).message, 'Bu ürün ödendi — taşınamaz. Gerekirse önce ödemeyi iade edin.');
  source.items.find((r) => r.id === latte.itemRef).paidQty = 0;

  // ₺500 alındı: menüyü (₺400) taşımak kaynağı ₺200'e düşürür → reddedilir.
  apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '500.00' }));
  const before = JSON.stringify(data.orders);
  assert.equal(
    move([line(menu.setMenu[2].itemRef, 2)]).message,
    'Bu adisyondan ödeme alınmış; taşımadan sonra kalan tutar alınan ödemenin altına düşüyor. Daha az ürün taşıyın ya da önce ödemeyi iade edin.',
  );
  assert.equal(JSON.stringify(data.orders), before, 'reddedilen taşıma hiçbir şeyi değiştirmez');
  // Sınırda: ₺100 latte taşınınca kalan ₺500 = alınan ₺500 → izin var.
  assert.equal(move([line(latte.itemRef, 1)]).status, 'applied');

  // Ödemeyi karşılayacak kadar latte kalınca menü (tek yemekle seçildi) bütünüyle taşınır.
  const data2 = freshV2();
  const menu2 = setMenuItem(1);
  const o2 = openWith(data2, cashier2, IDS.t1, [menu2, item(IDS.latte, 1, '100.00')]);
  const res = apply(data2, cashier2, op(cashier2, {
    kind: 'MOVE_ITEMS', orderRef: o2.orderRef, tableId: IDS.t3, newOrderRef: local(), items: [line(menu2.setMenu[1].itemRef, 1)],
  }));
  assert.equal(res.status, 'applied', res.message);
  assert.deepEqual(orderOf(data2, res.orderId).items.map((r) => r.setMenuId), [menu2.itemRef, menu2.itemRef, menu2.itemRef]);
  assert.equal(orderOf(data2, o2.orderRef).items.length, 1);
  assert.equal(res.prints[0].items.length, 3);
});

test('v2 ürün taşıma = masa taşıma: bütün satırlar boş masaya → adisyonun KENDİSİ taşınır (newOrderRef kullanılmaz, Ç-numarası yok)', () => {
  const data = freshV2();
  const latte = item(IDS.latte, 2, '100.00');
  const { orderRef } = openWith(data, waiter2, IDS.t1, [latte]);
  const source = orderOf(data, orderRef);
  const offlineNoBefore = data.offlineNo;
  apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '50.00' }));
  const newOrderRef = local();
  const res = apply(data, cashier2, op(cashier2, {
    kind: 'MOVE_ITEMS', orderRef, tableId: IDS.t3, newOrderRef, items: [{ itemRef: latte.itemRef, qty: 2, newItemRef: local() }],
  }));
  assert.equal(res.status, 'applied', res.message);
  assert.equal(res.orderId, orderRef, 'hedefte duran adisyon = kaynağın kendisi');
  assert.equal(orderOf(data, newOrderRef), undefined);
  assert.deepEqual([source.tableId, source.status, source.items[0].id, source.items[0].qty, source.paidTotal], [IDS.t3, 'OPEN', latte.itemRef, 2, '50.00']);
  assert.equal(data.offlineNo, offlineNoBefore);
  assert.equal(data.log.at(-1).offlineNo, undefined);
  assert.equal(res.prints[0].heading, '*** TAŞINDI ***');
  // Sonraki işlemler kaynağın kimliğiyle yürür; newOrderRef'e yazılan reddedilir.
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '150.00' })).status, 'applied');
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef: newOrderRef, method: 'CASH', amount: '1.00' })).code, 'ORDER_NOT_FOUND');

  // İptal satırı "bütün" sayımına girmez; ödenmiş satır bütün taşımada engel değil (ödeme de gider).
  const data2 = freshV2();
  const a = item(IDS.latte, 1, '100.00');
  const b = item(IDS.tost, 1, '150.00');
  const o2 = openWith(data2, cashier2, IDS.t1, [a, b]);
  apply(data2, manager2, op(manager2, { kind: 'CANCEL_ITEM', orderRef: o2.orderRef, itemRef: b.itemRef, reason: 'yanlış sipariş', wasPrepared: false }));
  orderOf(data2, o2.orderRef).items[0].paidQty = 1;
  const whole = apply(data2, cashier2, op(cashier2, {
    kind: 'MOVE_ITEMS', orderRef: o2.orderRef, tableId: IDS.t3, newOrderRef: local(), items: [{ itemRef: a.itemRef, qty: 1, newItemRef: local() }],
  }));
  assert.equal(whole.status, 'applied', whole.message);
  assert.equal(whole.orderId, o2.orderRef);
  assert.equal(orderOf(data2, o2.orderRef).tableId, IDS.t3);
});

// ── İnceleme düzeltmeleri (05.12.2026) ─────────────────────────────────────

test('indirim brütü aşınca kalan eksiye düşmez (bulut min(Σ, toplam)); ham indirim kalır, ürün eklenince geri gelir', () => {
  const data = freshV2();
  const a = item(IDS.latte, 1, '100.00');
  const b = item(IDS.tost, 1, '150.00');
  const { orderRef } = openWith(data, manager2, IDS.t1, [a, b]);
  const order = orderOf(data, orderRef);
  order.discountTotal = '200.00'; // buluttan gelen elle indirim
  assert.equal(remainingKurus(order), 5000);

  const cancel = apply(data, manager2, op(manager2, { kind: 'CANCEL_ITEM', orderRef, itemRef: a.itemRef, reason: 'yanlış sipariş', wasPrepared: false }));
  assert.equal(cancel.status, 'applied', cancel.message);
  assert.equal(remainingKurus(order), 0, 'brüt ₺150, indirim ₺150 ile kırpılır — eksi değil');
  assert.equal(order.discountTotal, '200.00', 'ödeme yokken indirim silinmez');
  const bill = billTicket(data, orderRef, 'Can Ö.', now);
  assert.deepEqual(
    bill.totals.map((row) => [row.label, row.value]),
    [['TOPLAM', '150,00 TL'], ['İndirim', '-150,00 TL'], ['KALAN', '0,00 TL']],
  );

  // Ürün eklenince indirim (bulutta olduğu gibi) yeniden ₺200: kalan ₺100, ödeme kapatır.
  const added = apply(data, manager2, op(manager2, { kind: 'ADD_ITEMS', orderRef, sent: true, snapshotId: data.snapshot.snapshotId, items: [item(IDS.kebap, 1, '150.00')] }));
  assert.equal(added.status, 'applied', added.message);
  assert.equal(remainingKurus(order), 10000);
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '100.00' })).status, 'applied');
  assert.equal(order.status, 'CLOSED');
});

test('ödenmiş adisyonda iptal: bulut fitDiscountsToPaid gibi indirim kırpılır; kalan ürünler alınanı karşılamazsa red', () => {
  const cancelIn = (data, orderRef, itemRef) =>
    apply(data, manager2, op(manager2, { kind: 'CANCEL_ITEM', orderRef, itemRef, reason: 'yanlış sipariş', wasPrepared: false }));

  // ₺250, ₺50 indirim, ₺150 alındı → latte (₺100) iptali: kalan ₺150 = alınan; indirim ₺0'a iner.
  {
    const data = freshV2();
    const a = item(IDS.latte, 1, '100.00');
    const b = item(IDS.tost, 1, '150.00');
    const { orderRef } = openWith(data, manager2, IDS.t1, [a, b]);
    const order = orderOf(data, orderRef);
    order.discountTotal = '50.00';
    assert.equal(apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '150.00' })).status, 'applied');
    const res = cancelIn(data, orderRef, a.itemRef);
    assert.equal(res.status, 'applied', 'eski kural (brüt − indirim < ödenen) reddederdi');
    assert.equal(order.discountTotal, '0.00');
    assert.equal(remainingKurus(order), 0);
  }
  // İndirim zaten sığıyorsa dokunulmaz.
  {
    const data = freshV2();
    const a = item(IDS.latte, 1, '100.00');
    const b = item(IDS.tost, 1, '150.00');
    const { orderRef } = openWith(data, manager2, IDS.t1, [a, b]);
    const order = orderOf(data, orderRef);
    order.discountTotal = '50.00';
    apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '100.00' }));
    assert.equal(cancelIn(data, orderRef, a.itemRef).status, 'applied');
    assert.equal(order.discountTotal, '50.00');
    assert.equal(remainingKurus(order), 0);
  }
  // Kalan ürünler (₺100) alınanı (₺200) karşılamıyor → red, hiçbir şey değişmez.
  {
    const data = freshV2();
    const a = item(IDS.latte, 1, '100.00');
    const b = item(IDS.tost, 1, '150.00');
    const { orderRef } = openWith(data, manager2, IDS.t1, [a, b]);
    const order = orderOf(data, orderRef);
    apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '200.00' }));
    assert.equal(cancelIn(data, orderRef, b.itemRef).code, 'PAID');
    assert.ok(order.items.every((row) => row.status !== 'CANCELLED'));
    assert.equal(order.discountTotal, '0.00');
  }
});

test('kısmi ürün taşıma kaynağın indirimini kalıcı kırpmaz (bulut indirim satırları kaynakta kalır)', () => {
  const data = freshV2();
  const a = item(IDS.latte, 1, '100.00');
  const b = item(IDS.tost, 1, '150.00');
  const { orderRef } = openWith(data, cashier2, IDS.t1, [a, b]);
  const source = orderOf(data, orderRef);
  source.discountTotal = '120.00';
  const res = apply(data, cashier2, op(cashier2, {
    kind: 'MOVE_ITEMS', orderRef, tableId: IDS.t3, newOrderRef: local(), items: [{ itemRef: b.itemRef, qty: 1, newItemRef: local() }],
  }));
  assert.equal(res.status, 'applied', res.message);
  assert.equal(source.discountTotal, '120.00');
  assert.equal(remainingKurus(source), 0, 'brüt ₺100 → indirim ₺100 ile kırpılır');
});

test('saat kuralı bulutla aynı: gelecekteki ya da iznin süresi dışındaki işlem merkezde de reddedilir', () => {
  const data = freshV2();
  const at = (ms) => new Date(now.getTime() + ms);
  const run = (g, when) => applyOp(data, sign(g, { ...base(g.claims.uid, when), kind: 'OPEN_TABLE', orderRef: local(), tableId: IDS.t3 }), g.claims, now);

  assert.equal(run(waiter2, at(10 * 60_000)).code, 'CLOCK');
  // İzin 1 dk önce verildi (fixture `iat`); 5 dk payın da öncesi → izin dışı.
  assert.equal(run(waiter2, at(-8 * 60_000)).code, 'GRANT_EXPIRED', 'izin verilmeden 5 dk+ önce');
  const expired = grant(IDS.waiter, 'Zeynep K.', [...WAITER_PERMS, ...ORDER_OPS_PERMS], { exp: Math.floor(now.getTime() / 1000) - 60 });
  assert.equal(run(expired, now).code, 'GRANT_EXPIRED', 'iznin süresi dolduktan sonra');
  assert.equal(data.log.length, 0);
  assert.equal(run(waiter2, at(2 * 60_000)).status, 'applied', '5 dk içindeki saat farkı kabul');
});

test('hesap istendi tekrarı: arada ürün eklendiyse de tekrar sayılır (bulut gibi)', () => {
  const data = freshV2();
  const a = item(IDS.latte, 1, '100.00');
  const { orderRef } = openWith(data, waiter2, IDS.t1, [a]);
  const order = orderOf(data, orderRef);
  apply(data, waiter2, op(waiter2, { kind: 'SERVE_ITEMS', orderRef, itemRefs: [a.itemRef] }));
  assert.equal(apply(data, waiter2, op(waiter2, { kind: 'REQUEST_BILL', orderRef, requested: true })).status, 'applied');
  apply(data, waiter2, op(waiter2, { kind: 'ADD_ITEMS', orderRef, sent: true, snapshotId: data.snapshot.snapshotId, items: [item(IDS.latte, 1, '100.00')] }));
  assert.equal(apply(data, waiter2, op(waiter2, { kind: 'REQUEST_BILL', orderRef, requested: true })).status, 'duplicate');
  assert.equal(order.billRequested, true);
});

test('ayakta satış görüntü kimliği: farklı görüntüden gelen yanlış fiyat "menü güncellendi" der; aynı fiyat kabul', () => {
  const data = freshV2();
  const takeaway = (snapshotId, unitPrice) =>
    apply(data, cashier2, op(cashier2, {
      kind: 'OPEN_TAKEAWAY',
      orderRef: local(),
      items: [item(IDS.tost, 1, unitPrice)],
      ...(snapshotId ? { snapshotId } : {}),
    }));
  assert.equal(takeaway('snap-v2-eski', '99.00').message, 'Menü güncellendi; ekranı yenileyin');
  assert.equal(takeaway(data.snapshot.snapshotId, '99.00').code, 'PRICE_MISMATCH');
  assert.equal(takeaway('snap-v2-eski', '140.00').status, 'applied');
  assert.equal(takeaway(undefined, '140.00').status, 'applied', 'v1 istemci (görüntü kimliği yok)');
});

test('v2 set menü fişi: yemeğin notunda menünün adı (bulut kitchenNote); kalemin notu varsa "Menü · not"', () => {
  const data = freshV2();
  const plain = setMenuItem(1);
  const noted = setMenuItem(1, { note: 'az pişmiş' });
  const single = item(IDS.kebap, 1, '150.00', 'acılı');
  const { added } = openWith(data, waiter2, IDS.t1, [plain, noted, single]);
  const lines = added.prints.flatMap((p) => p.items);
  assert.deepEqual(
    lines.map((line) => [line.name, line.note]).sort(),
    [
      ['Kebap', 'Kebap Menü'],
      ['Kebap', 'Kebap Menü · az pişmiş'],
      ['Kebap', 'acılı'],
      ['Künefe', 'Kebap Menü'],
      ['Künefe', 'Kebap Menü · az pişmiş'],
      ['Çorba', 'Kebap Menü'],
      ['Çorba', 'Kebap Menü · az pişmiş'],
    ].sort(),
  );
  // Notsuz tek ürün notsuz basılır (alan hiç yok).
  const data2 = freshV2();
  const bare = openWith(data2, waiter2, IDS.t1, [item(IDS.kebap, 1, '150.00')]).added;
  assert.ok(bare.prints.flatMap((p) => p.items).every((line) => !('note' in line)));
});

test('v2 "Gönder" (çevrimiçi send gibi): eski "Yaz" + yeni ekleme (sent:false) + FIRE → istasyon başına TEK fiş; sonra gelsin bekler', () => {
  const data = freshV2();
  // Kesintide "Yaz" ile yazılmış eski satır: fiş yok.
  const old = item(IDS.kebap, 1, '150.00');
  const { orderRef, added: first } = openWith(data, waiter2, IDS.t1, [old], { sent: false });
  assert.equal(first.prints.length, 0);

  // "Gönder": yeni satırlar sent:false eklenir (fiş yok) …
  const corba = item(IDS.corba, 1, '60.00');
  const filtre = item(IDS.filtre, 1, '90.00');
  const later = { ...item(IDS.kunefe, 1, '90.00'), hold: true };
  const add = apply(data, waiter2, op(waiter2, { kind: 'ADD_ITEMS', orderRef, sent: false, snapshotId: data.snapshot.snapshotId, items: [corba, filtre, later] }));
  assert.equal(add.status, 'applied', add.message);
  assert.equal(add.prints.length, 0);

  // … ardından FIRE bütün gönderilmemişleri (eski + yeni, sonra gelsin hariç) basar.
  const order = orderOf(data, orderRef);
  const refs = order.items.filter((r) => r.status === 'PENDING' && r.held !== true).map((r) => r.id);
  assert.deepEqual(refs.sort(), [old.itemRef, corba.itemRef, filtre.itemRef].sort());
  const fire = apply(data, waiter2, op(waiter2, { kind: 'FIRE', orderRef, itemRefs: refs }));
  assert.equal(fire.status, 'applied', fire.message);
  assert.deepEqual(
    fire.prints.map((p) => [p.kind, p.station, p.items.map((i) => i.name).sort()]).sort(),
    [
      ['ORDER', 'BAR', ['Filtre (Orta)']], // boylu ürün temel boyla adlanır
      ['ORDER', 'KITCHEN', ['Kebap', 'Çorba'].sort()],
    ].sort(),
  );
  const künefe = order.items.find((r) => r.id === later.itemRef);
  assert.equal(künefe.status, 'PENDING');
  assert.equal(künefe.held, true);
});

// ── v2 `PACKAGE_FEE`: ayakta satışta paket ücreti ───────────────────────────

const freshFee = (defaultOption = 'pkt', overrides = {}) => freshV2({ packageFee: packageFeeSettings(defaultOption), ...overrides });
const feeOf = (order) => order.items.find((row) => row.fee === 'PACKAGE' && row.status !== 'CANCELLED');
const openFee = (data, g, items, extra = {}) => {
  const orderRef = local();
  const res = apply(data, g, op(g, { kind: 'OPEN_TAKEAWAY', orderRef, snapshotId: data.snapshot.snapshotId, packageFeeOptionId: 'pkt', items, ...extra }));
  return { orderRef, res };
};
const addTo = (data, g, orderRef, items) =>
  apply(data, g, op(g, { kind: 'ADD_ITEMS', orderRef, sent: true, snapshotId: data.snapshot.snapshotId, items }));

test('ücretli ayakta satış: varsayılan ücret satırı eklenir (SERVED, kasa, fişsiz), toplam ve kalan ücretle', () => {
  const data = freshFee();
  assert.ok(hubFeatures(data.snapshot).includes('PACKAGE_FEE'));
  assert.equal(clientView(data, null).static.packageFee.defaults.counter, 'pkt');
  const { orderRef, res } = openFee(data, cashier2, [item(IDS.latte, 1, '100.00')]);
  assert.equal(res.status, 'applied', res.message);
  // Mutfak/bar fişinde yalnız ürün: ücret satırı fişe girmez.
  assert.deepEqual(res.prints.flatMap((p) => p.items.map((i) => i.name)), ['Latte']);
  const order = orderOf(data, orderRef);
  assert.deepEqual(order.packageFee, { optionId: 'pkt' });
  const fee = feeOf(order);
  assert.deepEqual(
    { name: fee.name, qty: fee.qty, unitPrice: fee.unitPrice, status: fee.status, station: fee.station, productId: fee.productId },
    { name: 'Teslimat ücreti', qty: 1, unitPrice: '20.00', status: 'SERVED', station: 'CASHIER', productId: null },
  );
  assert.equal(validateOfflineOp({ ...base(IDS.cashier), kind: 'CANCEL_ITEM', orderRef, itemRef: fee.id, reason: 'xx' }), null, 'ücret satırı kimliği geçerli referans');
  assert.equal(remainingKurus(order), 12000);
  assert.equal(order.items.length, 2);
});

test('ücret ürünlerle yeniden hesaplanır: eşikte kalkar, iptalde geri gelir, ürün kalmayınca silinir', () => {
  const data = freshFee();
  const { orderRef } = openFee(data, cashier2, [item(IDS.latte, 1, '100.00')]);
  const order = orderOf(data, orderRef);
  const tost = item(IDS.tost, 1, '140.00');
  assert.equal(addTo(data, cashier2, orderRef, [tost]).status, 'applied');
  assert.equal(feeOf(order).qty, 1);
  assert.equal(remainingKurus(order), 26000); // 100 + 140 + 20

  // 100 + 140 + 280 = 520 ≥ 400 eşiği: ücret kalkar (satır silinir, tek satır kalmaz).
  const big = item(IDS.tost, 2, '140.00');
  assert.equal(addTo(data, cashier2, orderRef, [big]).status, 'applied');
  assert.equal(feeOf(order), undefined);
  assert.equal(remainingKurus(order), 52000);
  assert.equal(order.items.filter((row) => row.fee).length, 0);

  // Büyük satır iptal: eşiğin altına iner, ücret AYNI kimlikle geri gelir.
  assert.equal(apply(data, manager2, op(manager2, { kind: 'CANCEL_ITEM', orderRef, itemRef: big.itemRef, reason: 'vazgeçti' })).status, 'applied');
  assert.equal(feeOf(order).qty, 1);
  assert.equal(remainingKurus(order), 26000);

  // Hepsi iptal: ürün kalmadı → ücret de silinir, kalan 0.
  assert.equal(apply(data, manager2, op(manager2, { kind: 'CANCEL_ITEM', orderRef, itemRef: tost.itemRef, reason: 'vazgeçti' })).status, 'applied');
  const latteRef = order.items.find((row) => row.name === 'Latte').id;
  assert.equal(apply(data, manager2, op(manager2, { kind: 'CANCEL_ITEM', orderRef, itemRef: latteRef, reason: 'vazgeçti' })).status, 'applied');
  assert.equal(feeOf(order), undefined);
  assert.equal(remainingKurus(order), 0);
});

test('ücret damgası: ayakta satışta açılış, ekleme ve iptal günlüğe hesapladığı görüntüyü yazar; masa ve ödeme yazmaz', () => {
  const data = freshFee();
  const first = data.snapshot.snapshotId;
  const last = () => data.log[data.log.length - 1];
  const { orderRef } = openFee(data, cashier2, [item(IDS.latte, 1, '100.00')]);
  assert.equal(last().feeSnapshotId, first);
  const tost = item(IDS.tost, 1, '140.00');
  assert.equal(addTo(data, cashier2, orderRef, [tost]).status, 'applied');
  assert.equal(last().feeSnapshotId, first);
  assert.equal(apply(data, manager2, op(manager2, { kind: 'CANCEL_ITEM', orderRef, itemRef: tost.itemRef, reason: 'vazgeçti' })).status, 'applied');
  assert.equal(last().feeSnapshotId, first);
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '20.00' })).status, 'applied');
  assert.equal(last().feeSnapshotId, undefined, 'ödeme ücreti hesaplamaz');

  // Masa adisyonu: ücret konusu yok, damga yok.
  const table = local();
  assert.equal(apply(data, waiter2, op(waiter2, { kind: 'OPEN_TABLE', orderRef: table, tableId: IDS.t1 })).status, 'applied');
  const latte = item(IDS.latte, 1, '100.00');
  assert.equal(addTo(data, waiter2, table, [latte]).status, 'applied');
  assert.equal(last().feeSnapshotId, undefined);
  assert.equal(apply(data, manager2, op(manager2, { kind: 'CANCEL_ITEM', orderRef: table, itemRef: latte.itemRef, reason: 'vazgeçti' })).status, 'applied');
  assert.equal(last().feeSnapshotId, undefined);

  // Aktarım sırasında yeni görüntü geldi: sonraki işlem YENİ görüntüyü yazar, eskiler eskisini.
  data.snapshot = { ...data.snapshot, snapshotId: 'goruntu-yeni-0002' };
  assert.equal(addTo(data, cashier2, orderRef, [item(IDS.tost, 1, '140.00')]).status, 'applied');
  assert.equal(last().feeSnapshotId, 'goruntu-yeni-0002');
  assert.equal(data.log.filter((row) => row.feeSnapshotId === first).length, 3);

  // Görüntüde ayar yok: merkez ücrete dokunmaz ama damgayı yine yazar — bulut da dokunmasın.
  const noFee = freshV2();
  const plain = local();
  const signed = sign(cashier2, op(cashier2, { kind: 'OPEN_TAKEAWAY', orderRef: plain, snapshotId: noFee.snapshot.snapshotId, items: [item(IDS.latte, 1, '100.00')] }));
  const signedOp = JSON.stringify(signed.op);
  assert.equal(applyOp(noFee, signed, cashier2.claims, now).status, 'applied');
  const row = noFee.log[noFee.log.length - 1];
  assert.equal(row.feeSnapshotId, noFee.snapshot.snapshotId);
  // Damga imzaya girmez: imza ve imzalanan işlem değişmeden kalır (bulut imzayı işlemden doğrular).
  assert.equal(row.mac, signed.mac);
  assert.equal(JSON.stringify(row.op), signedOp);
  assert.equal(validateOfflineOp(row.op), null);
});

test('tam eşikte ücret yok (>=): 400 ₺ ürünle açılan satış ücretsiz', () => {
  const data = freshFee();
  const { orderRef, res } = openFee(data, cashier2, [item(IDS.latte, 4, '100.00')]);
  assert.equal(res.status, 'applied', res.message);
  assert.equal(feeOf(orderOf(data, orderRef)), undefined);
  assert.equal(remainingKurus(orderOf(data, orderRef)), 40000);
});

test('ücret satırı ürün değil: iptal, ikram, ikram geri al, servis ve taşıma FEE_LINE ile reddedilir', () => {
  const data = freshFee();
  const { orderRef } = openFee(data, cashier2, [item(IDS.latte, 1, '100.00')]);
  const feeRef = feeOf(orderOf(data, orderRef)).id;
  const before = JSON.stringify(orderOf(data, orderRef));
  const attempts = [
    { kind: 'CANCEL_ITEM', orderRef, itemRef: feeRef, reason: 'yanlış' },
    { kind: 'COMP_ITEM', orderRef, itemRef: feeRef, reason: 'CHEF' },
    { kind: 'UNCOMP_ITEM', orderRef, itemRef: feeRef },
    { kind: 'SERVE_ITEMS', orderRef, itemRefs: [feeRef] },
    { kind: 'MOVE_ITEMS', orderRef, tableId: IDS.t1, newOrderRef: local(), items: [{ itemRef: feeRef, qty: 1, newItemRef: local() }] },
  ];
  for (const body of attempts) {
    const res = apply(data, manager2, op(manager2, body));
    assert.equal(res.code, 'FEE_LINE', body.kind);
  }
  assert.equal(JSON.stringify(orderOf(data, orderRef)), before, 'reddedilen işlem durumu değiştirmez');
  assert.equal(data.log.length, 1, 'yalnız açılış günlükte');
});

test('ücretli satışın tam tutarı ödenir ve adisyon kapanır; fazlası para üstü', () => {
  const data = freshFee();
  const { orderRef } = openFee(data, cashier2, [item(IDS.latte, 1, '100.00')]);
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '120.01' })).code, 'OVERPAY');
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '100.00' })).status, 'applied');
  assert.equal(orderOf(data, orderRef).status, 'OPEN');
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '20.00' })).status, 'applied');
  assert.equal(orderOf(data, orderRef).status, 'CLOSED');
  // Hesap fişi ücret satırını ve toplamı gösterir.
  const bill = billTicket(data, orderRef, 'Can Ö.', now);
  assert.deepEqual(bill.items.map((row) => [row.name, row.price]), [['Latte', '100,00'], ['Teslimat ücreti', '20,00']]);
  assert.equal(bill.totals[0].value, '120,00 TL');
});

test('ödenen alınmışsa iptal, ücretin YENİ haliyle ölçülür (çevrimiçi sıra: iptal → ücret → ödenen karşılanıyor mu)', () => {
  const data = freshFee('adet');
  const orderRef = local();
  const opened = apply(data, cashier2, op(cashier2, {
    kind: 'OPEN_TAKEAWAY', orderRef, snapshotId: data.snapshot.snapshotId, packageFeeOptionId: 'adet',
    items: [item(IDS.latte, 2, '100.00')],
  }));
  assert.equal(opened.status, 'applied', opened.message);
  const order = orderOf(data, orderRef);
  assert.equal(feeOf(order).qty, 2); // ürün başına ₺5
  assert.equal(remainingKurus(order), 21000);
  const latteRef = order.items.find((row) => row.name === 'Latte').id;
  // İkisi birden iptal edilemez (tek satır); adedi 1'e indirmek için ikinci satır ekle.
  const second = item(IDS.latte, 1, '100.00');
  assert.equal(addTo(data, cashier2, orderRef, [second]).status, 'applied');
  assert.equal(feeOf(order).qty, 3);
  assert.equal(remainingKurus(order), 31500); // 300 + 15
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'PAY', orderRef, method: 'CASH', amount: '210.00' })).status, 'applied');
  // 2×100 satırı iptal → ürün 1 (100) + ücret 1×5 = 105 < 210: reddedilir.
  assert.equal(apply(data, manager2, op(manager2, { kind: 'CANCEL_ITEM', orderRef, itemRef: latteRef, reason: 'yanlış' })).code, 'PAID');
  assert.equal(feeOf(order).qty, 3, 'reddedilen iptal ücreti de değiştirmez');
  // Ödenen 105'e inerse (iade sonrası gibi) aynı iptal ücretin yeni haliyle (100 + 5) karşılanır.
  order.paidTotal = '105.00';
  assert.equal(apply(data, manager2, op(manager2, { kind: 'CANCEL_ITEM', orderRef, itemRef: latteRef, reason: 'yanlış' })).status, 'applied');
  assert.equal(feeOf(order).qty, 1);
  order.paidTotal = '106.00';
  const third = item(IDS.latte, 1, '100.00');
  assert.equal(addTo(data, cashier2, orderRef, [third]).status, 'applied');
  assert.equal(feeOf(order).qty, 2);
  // 106 ödenmişken kalan ürün + ücret = 105 < 106: yine reddedilir.
  assert.equal(apply(data, manager2, op(manager2, { kind: 'CANCEL_ITEM', orderRef, itemRef: third.itemRef, reason: 'yanlış' })).code, 'PAID');
});

test('görüntü uyuşmazlığı: varsayılan olmayan seçenek, ayarsız görüntü ve eski görüntü reddedilir; ücretsiz satış ücret almaz', () => {
  const data = freshFee();
  const wrong = openFee(data, cashier2, [item(IDS.latte, 1, '100.00')], { packageFeeOptionId: 'adet' });
  assert.equal(wrong.res.code, 'PRICE_MISMATCH');
  assert.equal(data.orders.find((o) => o.id === wrong.orderRef), undefined);
  const gone = openFee(data, cashier2, [item(IDS.latte, 1, '100.00')], { packageFeeOptionId: 'yok' });
  assert.equal(gone.res.code, 'PRICE_MISMATCH');
  // Ayar görüntüde yok (ücret kapalı / hak yok): seçenek söyleyen işlem reddedilir; söylemeyen ücretsiz.
  const noFee = freshV2();
  assert.equal(noFee.snapshot.packageFee, undefined);
  assert.equal(apply(noFee, cashier2, op(cashier2, { kind: 'OPEN_TAKEAWAY', orderRef: local(), snapshotId: noFee.snapshot.snapshotId, packageFeeOptionId: 'pkt', items: [item(IDS.latte, 1, '100.00')] })).code, 'UNSUPPORTED');
  const plain = local();
  assert.equal(apply(noFee, cashier2, op(cashier2, { kind: 'OPEN_TAKEAWAY', orderRef: plain, snapshotId: noFee.snapshot.snapshotId, items: [item(IDS.latte, 1, '100.00')] })).status, 'applied');
  assert.equal(orderOf(noFee, plain).packageFee, undefined);
  assert.equal(orderOf(noFee, plain).items.length, 1);
  assert.equal(noFee.log.at(-1).feeDefault, undefined, 'ayar yok: varsayılan da yok');
  // İstemci ücret söylemedi (ayarı bilmeyen ekran): çevrimiçiyle aynı, türün
  // varsayılanı (kullanıcı kararı 06.12.2026); bulut `feeDefault`'tan bilir.
  const silent = local();
  assert.equal(apply(data, cashier2, op(cashier2, { kind: 'OPEN_TAKEAWAY', orderRef: silent, snapshotId: data.snapshot.snapshotId, items: [item(IDS.latte, 1, '100.00')] })).status, 'applied');
  assert.equal(orderOf(data, silent).packageFee.optionId, 'pkt');
  assert.equal(feeOf(orderOf(data, silent)).qty, 1);
  assert.equal(data.log.at(-1).feeDefault, true);
  assert.equal(data.log.at(-1).feeSnapshotId, data.snapshot.snapshotId);
  // Açıkça söyleyen istemcide işaret yok (bulut seçeneği işlemden okur).
  const said = openFee(data, cashier2, [item(IDS.latte, 1, '100.00')]);
  assert.equal(said.res.status, 'applied');
  assert.equal(data.log.at(-1).feeDefault, undefined);
  // Türün varsayılanı "yok": sessiz satış ücretsiz, işaret yok.
  const noDefault = freshFee(null);
  const free = local();
  assert.equal(apply(noDefault, cashier2, op(cashier2, { kind: 'OPEN_TAKEAWAY', orderRef: free, snapshotId: noDefault.snapshot.snapshotId, items: [item(IDS.latte, 1, '100.00')] })).status, 'applied');
  assert.equal(addTo(noDefault, cashier2, free, [item(IDS.tost, 1, '140.00')]).status, 'applied');
  assert.equal(feeOf(orderOf(noDefault, free)), undefined);
  assert.equal(remainingKurus(orderOf(noDefault, free)), 24000);
  assert.equal(noDefault.log.find((row) => row.op.kind === 'OPEN_TAKEAWAY').feeDefault, undefined);
});

test('görüntüdeki ücretli bulut adisyonu: ücret satırı ürün sayılmaz (iptal/ikram reddi), ekleme ve iptalle kuralla yeniden hesaplanır', () => {
  const cloudFee = '0190a0b0-0000-7000-8000-000000000a01';
  const cloudOrder = '0190a0b0-0000-7000-8000-000000000a02';
  const cloudLatte = '0190a0b0-0000-7000-8000-000000000a03';
  const openOrders = [
    {
      id: cloudOrder, orderNo: 50, offlineNo: null, channel: 'TAKEAWAY', tableId: null, waiterId: IDS.waiter, waiterName: 'Zeynep K.', guestCount: null,
      openedAt: new Date(Date.now() - 600_000).toISOString(),
      items: [
        { id: cloudLatte, productId: IDS.latte, name: 'Latte', qty: 3, unitPrice: '100.00', station: 'BAR', prepStationId: null, note: null, status: 'SERVED', comped: false, paidQty: 0 },
        { id: cloudFee, productId: null, name: 'Teslimat ücreti', qty: 3, unitPrice: '5.00', station: 'CASHIER', prepStationId: null, note: null, status: 'SERVED', comped: false, paidQty: 1, fee: 'PACKAGE' },
      ],
      paidTotal: '0.00', discountTotal: '0.00', status: 'OPEN', packageFee: { optionId: 'adet' },
    },
  ];
  const data = freshFee('pkt', { openOrders });
  const order = orderOf(data, cloudOrder);
  assert.equal(remainingKurus(order), 31500);
  for (const body of [
    { kind: 'CANCEL_ITEM', orderRef: cloudOrder, itemRef: cloudFee, reason: 'yanlış' },
    { kind: 'COMP_ITEM', orderRef: cloudOrder, itemRef: cloudFee, reason: 'CHEF' },
    { kind: 'SERVE_ITEMS', orderRef: cloudOrder, itemRefs: [cloudFee] },
  ]) {
    assert.equal(apply(data, manager2, op(manager2, body)).code, 'FEE_LINE', body.kind);
  }
  // Ürün ekle: ücret 4 adede çıkar (ÜRÜN BAŞINA, satır donmuş ₺5 ile).
  assert.equal(addTo(data, manager2, cloudOrder, [item(IDS.latte, 1, '100.00')]).status, 'applied');
  assert.equal(feeOf(order).qty, 4);
  assert.equal(feeOf(order).unitPrice, '5.00');
  // Ürün iptal: ücret 1'e iner; ücretin yazarkasada ödenmiş 1 adedi tabanın altına inmez.
  const added = order.items.find((row) => row.offline);
  assert.equal(apply(data, manager2, op(manager2, { kind: 'CANCEL_ITEM', orderRef: cloudOrder, itemRef: added.id, reason: 'yanlış' })).status, 'applied');
  assert.equal(apply(data, manager2, op(manager2, { kind: 'CANCEL_ITEM', orderRef: cloudOrder, itemRef: cloudLatte, reason: 'yanlış' })).status, 'applied');
  assert.equal(feeOf(order).qty, 1, 'ürün kalmadı: ücret ödenmiş adede (1) iner, silinmez');
  assert.equal(remainingKurus(order), 500);
});

test('ayarsız görüntü: bulutta ücretli adisyona ürün eklenir, merkez ücrete dokunmaz (bugünkü davranış)', () => {
  const cloudFee = '0190a0b0-0000-7000-8000-000000000a11';
  const cloudOrder = '0190a0b0-0000-7000-8000-000000000a12';
  const openOrders = [
    {
      id: cloudOrder, orderNo: 51, offlineNo: null, channel: 'TAKEAWAY', tableId: null, waiterId: IDS.waiter, waiterName: 'Zeynep K.', guestCount: null,
      openedAt: new Date(Date.now() - 600_000).toISOString(),
      items: [
        { id: '0190a0b0-0000-7000-8000-000000000a13', productId: IDS.latte, name: 'Latte', qty: 1, unitPrice: '100.00', station: 'BAR', prepStationId: null, note: null, status: 'SERVED', comped: false, paidQty: 0 },
        { id: cloudFee, productId: null, name: 'Teslimat ücreti', qty: 1, unitPrice: '20.00', station: 'CASHIER', prepStationId: null, note: null, status: 'SERVED', comped: false, paidQty: 0, fee: 'PACKAGE' },
      ],
      paidTotal: '0.00', discountTotal: '0.00', status: 'OPEN', packageFee: { optionId: 'pkt' },
    },
  ];
  const data = freshV2({ openOrders });
  assert.equal(addTo(data, manager2, cloudOrder, [item(IDS.tost, 1, '140.00')]).status, 'applied');
  assert.equal(feeOf(orderOf(data, cloudOrder)).qty, 1);
  assert.equal(remainingKurus(orderOf(data, cloudOrder)), 26000);
  // Ücret satırı yine ürün değil.
  assert.equal(apply(data, manager2, op(manager2, { kind: 'CANCEL_ITEM', orderRef: cloudOrder, itemRef: cloudFee, reason: 'yanlış' })).code, 'FEE_LINE');
});

test('kalem saati: kesintide açılan ayakta satışta ürün ve paket ücreti satırı işlemin saatini taşır', () => {
  const data = freshFee();
  const orderRef = local();
  const open = op(cashier2, { kind: 'OPEN_TAKEAWAY', orderRef, snapshotId: data.snapshot.snapshotId, packageFeeOptionId: 'pkt', items: [item(IDS.latte, 1, '100.00')] });
  assert.equal(apply(data, cashier2, open).status, 'applied');
  const order = orderOf(data, orderRef);
  assert.ok(feeOf(order));
  assert.ok(order.items.length >= 2);
  assert.ok(order.items.every((row) => row.at === open.at));
});

test('otomatik hesap fişi kararı: kasa yazıcılarının hepsinde ayar kapalıysa basılmaz; kasa yazıcısı yoksa basılır', () => {
  const till = (autoPrintBill) => ({ deviceId: 'k', name: 'Kasa', stations: ['CASHIER'], prepStationIds: [], hasCashDrawer: true, autoPrintBill });
  const bar = { deviceId: 'b', name: 'Bar', stations: ['BAR'], prepStationIds: [], hasCashDrawer: false, autoPrintBill: true };
  assert.equal(autoBillAllowed([till(true)]), true);
  assert.equal(autoBillAllowed([till(false)]), false);
  assert.equal(autoBillAllowed([till(false), { ...till(true), deviceId: 'k2' }]), true, 'biri açıksa basılır');
  assert.equal(autoBillAllowed([till(false), bar]), false, 'kasa dışı yazıcının ayarı sayılmaz');
  assert.equal(autoBillAllowed([bar]), true, 'kasa yazıcısı yok: eski davranış (son çare)');
  assert.equal(autoBillAllowed([]), true);
});
