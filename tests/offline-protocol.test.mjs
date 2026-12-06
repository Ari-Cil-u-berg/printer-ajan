import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import test from 'node:test';

import {
  grantSecret,
  opMac,
  openEnvelope,
  pinKey,
  pinVerifier,
  sealEnvelope,
  signGrant,
  ticketKey,
  verifyGrant,
  verifyOpMac,
} from '../dist/main/offline/crypto.js';
import { offlineLines } from '../dist/main/offline/offline-lines.js';
import { canonicalJson, OFFLINE_FEATURES, offlineOpFeatures, validateOfflineOp } from '../dist/main/offline/protocol.js';
import { packageFeeTarget } from '../dist/main/offline/package-fee.js';
import { OFFLINE_TEST_VECTORS as V, PACKAGE_FEE_VECTORS } from '../dist/main/offline/vectors.js';

/**
 * Sunucuyla AYNI baytlar: vektörler backend'in `offline-keys.spec.ts`'inde de
 * doğrulanıyor. Biri kırılırsa protokol ayrışmış demektir.
 */
const root = Buffer.from(V.rootSecret, 'utf8');
const key = createHmac('sha256', root).update(`hub:v1:${V.tenantId}:${V.branchId}:${V.keyVersion}`).digest();

test('vektör: merkez anahtarı, izin doğrulama, izin sırrı, kararlı JSON, işlem imzası', () => {
  assert.equal(key.toString('base64url'), V.hubKey);
  assert.deepEqual(verifyGrant(key, V.token), V.claims);
  assert.equal(grantSecret(key, V.claims.gid).toString('base64url'), V.secret);
  assert.equal(canonicalJson(V.op), V.canonicalOp);
  assert.equal(opMac(grantSecret(key, V.claims.gid), V.op), V.mac);
  assert.equal(validateOfflineOp(V.op), null);
});

test('vektör: PIN girişi — bilet anahtarı, PIN anahtarı, doğrulayıcı; merkezin imzaladığı izin sunucununkiyle aynı bayt', () => {
  assert.equal(ticketKey(key).toString('base64url'), V.ticketKey);
  assert.equal(pinKey(key).toString('base64url'), V.pinKey);
  assert.equal(pinVerifier(pinKey(key), V.tenantId, V.branchId, V.pin), V.pinVerifier);
  // Sunucunun izniyle bayt bayt aynı (alan sırası vektördeki gibi).
  assert.equal(signGrant(key, V.claims), V.token);
  // Bilet anahtarıyla imzalı şey merkez anahtarıyla doğrulanmaz.
  assert.equal(verifyGrant(key, signGrant(ticketKey(key), { ...V.claims, uid: '', perms: [] })), null);
});

test('vektör: zarf aynı baytlar ve geri açılıyor', () => {
  const secret = grantSecret(key, V.claims.gid);
  const sealed = sealEnvelope(secret, {
    grant: V.token,
    method: V.envelope.method,
    path: V.envelope.path,
    t: V.envelope.t,
    body: { ops: [V.op] },
    nonce: Buffer.from(V.envelope.nonceHex, 'hex'),
  });
  assert.equal(sealed.c, V.envelope.c);
  assert.deepEqual(openEnvelope(secret, sealed, 'POST', '/v1/ops'), { ops: [V.op] });
});

test('oynanmış izin, imza ve zarf reddedilir', () => {
  const secret = grantSecret(key, V.claims.gid);
  const otherKey = createHmac('sha256', root).update('hub:v1:tenant-1:branch-2:3').digest();
  assert.equal(verifyGrant(otherKey, V.token), null);
  assert.equal(verifyGrant(key, `${V.token}x`), null);
  assert.equal(verifyGrant(key, 42), null);
  assert.equal(verifyOpMac(secret, { ...V.op, guestCount: 9 }, V.mac), false);
  const sealed = sealEnvelope(secret, { grant: V.token, method: 'POST', path: '/v1/ops', t: 5, body: { a: 1 } });
  assert.equal(openEnvelope(secret, sealed, 'POST', '/v1/state'), null);
  assert.equal(openEnvelope(secret, { ...sealed, t: 6 }, 'POST', '/v1/ops'), null);
});

test('v2 sözleşme: yeni işlemler doğrulanır, yinelenen satır kimliği reddedilir, işlemin yetenekleri', () => {
  const ref = () => `local:${randomUUID()}`;
  const opBase = { opId: randomUUID(), at: new Date().toISOString(), by: '0190a0b0-0000-7000-8000-000000000401' };
  const orderRef = ref();
  const itemRef = ref();
  const table = '0190a0b0-0000-7000-8000-000000000101';
  const product = '0190a0b0-0000-7000-8000-000000000201';

  const ok = [
    { ...opBase, kind: 'TRANSFER', orderRef, tableId: table },
    { ...opBase, kind: 'MOVE_ITEMS', orderRef, tableId: table, newOrderRef: ref(), items: [{ itemRef, qty: 1, newItemRef: ref() }] },
    { ...opBase, kind: 'SERVE_ITEMS', orderRef, itemRefs: [itemRef] },
    { ...opBase, kind: 'SET_GUESTS', orderRef, guestCount: 4 },
    { ...opBase, kind: 'REQUEST_BILL', orderRef, requested: true },
    { ...opBase, kind: 'FIRE', orderRef, itemRefs: [itemRef] },
    { ...opBase, kind: 'UNCOMP_ITEM', orderRef, itemRef },
    { ...opBase, kind: 'SETTLE_ZERO', orderRef },
  ];
  for (const op of ok) {
    assert.equal(validateOfflineOp(op), null, op.kind);
    assert.deepEqual(offlineOpFeatures(op), ['ORDER_OPS'], op.kind);
  }
  assert.notEqual(validateOfflineOp({ ...opBase, kind: 'SERVE_ITEMS', orderRef, itemRefs: [itemRef, itemRef] }), null);
  // FIRE hangi satırları bastığını taşır: boş, yinelenen, fazla liste ya da liste yok → red.
  assert.notEqual(validateOfflineOp({ ...opBase, kind: 'FIRE', orderRef }), null);
  assert.notEqual(validateOfflineOp({ ...opBase, kind: 'FIRE', orderRef, itemRefs: [] }), null);
  assert.notEqual(validateOfflineOp({ ...opBase, kind: 'FIRE', orderRef, itemRefs: [itemRef, itemRef] }), null);
  assert.notEqual(validateOfflineOp({ ...opBase, kind: 'FIRE', orderRef, itemRefs: Array.from({ length: 201 }, ref) }), null);
  assert.equal(validateOfflineOp({ ...opBase, kind: 'FIRE', orderRef, itemRefs: Array.from({ length: 200 }, ref) }), null);
  // Bedelsiz kapat yalnız adisyon kimliği taşır.
  assert.notEqual(validateOfflineOp({ ...opBase, kind: 'SETTLE_ZERO', orderRef, amount: '0.00' }), null);
  assert.notEqual(validateOfflineOp({ ...opBase, kind: 'SETTLE_ZERO' }), null);
  // Ürün taşımada yeni adisyon kimliği kaynağınkiyle aynı olamaz.
  assert.notEqual(
    validateOfflineOp({ ...opBase, kind: 'MOVE_ITEMS', orderRef, tableId: table, newOrderRef: orderRef, items: [{ itemRef, qty: 1, newItemRef: ref() }] }),
    null,
  );
  // Ayakta satış görüntü kimliği isteğe bağlı; varsa biçimi denetlenir.
  const takeaway = { ...opBase, kind: 'OPEN_TAKEAWAY', orderRef, items: [{ itemRef, productId: product, qty: 1, unitPrice: '1.00' }] };
  assert.equal(validateOfflineOp(takeaway), null);
  assert.equal(validateOfflineOp({ ...takeaway, snapshotId: 'snap-0001' }), null);
  assert.notEqual(validateOfflineOp({ ...takeaway, snapshotId: 's' }), null);
  // Aynı işlemde iki satır aynı kimliği taşıyamaz (görüntü kimliği geçerli —
  // ret kimlik yüzünden; farklı kimlikle aynı işlem geçer).
  const twoLines = (second) => ({ ...opBase, kind: 'ADD_ITEMS', orderRef, sent: true, snapshotId: 'snap-0001', items: [
    { itemRef, productId: product, qty: 1, unitPrice: '1.00' },
    { itemRef: second, productId: product, qty: 1, unitPrice: '1.00' },
  ] });
  assert.match(validateOfflineOp(twoLines(itemRef)) ?? '', /iki kez/);
  assert.equal(validateOfflineOp(twoLines(ref())), null);
  // Seçimli ayakta satış görüntü kimliği ister (fiyat görüntüye bağlı); seçimsiz istemez.
  const choiceTakeaway = { ...takeaway, items: [{ itemRef, productId: product, qty: 1, unitPrice: '1.00', portion: 'HALF' }] };
  assert.match(validateOfflineOp(choiceTakeaway) ?? '', /snapshotId/);
  assert.equal(validateOfflineOp({ ...choiceTakeaway, snapshotId: 'snap-0001' }), null);
  const v1Add = { ...opBase, kind: 'ADD_ITEMS', orderRef, sent: true, snapshotId: 's', items: [{ itemRef, productId: product, qty: 1, unitPrice: '1.00' }] };
  assert.deepEqual(offlineOpFeatures(v1Add), []);
  assert.deepEqual(offlineOpFeatures({ ...v1Add, items: [{ ...v1Add.items[0], portion: 'HALF', hold: true }] }).sort(), ['CHOICES', 'ORDER_OPS']);

  // Kopyalanan satır hesabı (ekran, merkez ve bulut aynı fonksiyon): set menü bölüşümü.
  const corba = '0190a0b0-0000-7000-8000-000000000205';
  const kebap = '0190a0b0-0000-7000-8000-000000000206';
  const part = (productId, name, price) => ({ productId, name, price, station: 'KITCHEN', prepStationId: null, vatPercent: 10 });
  const built = offlineLines({
    items: [{ itemRef, productId: product, qty: 1, unitPrice: '200.00', setMenu: [
      { groupIndex: 0, productId: corba, itemRef: ref() },
      { groupIndex: 1, productId: kebap, itemRef: ref() },
    ] }],
    channel: 'DINE_IN',
    products: new Map([[product, { id: product, name: 'Menü', price: '200.00', station: 'KITCHEN', prepStationId: null, vatPercent: 10, available: false, choiceAvailable: true }]]),
    pricing: {
      portionSettings: { enabled: false, types: [], sizes: { enabled: false, addMode: 'BASE', base: 'MEDIUM', types: [] } },
      products: { [product]: { setMenu: { groups: [
        { name: 'Çorba', pick: 1, items: [part(corba, 'Çorba', '60.00')] },
        { name: 'Ana', pick: 1, items: [part(kebap, 'Kebap', '140.00')] },
      ] } } },
      optionGroups: [],
    },
    prepStations: [],
    checkPrice: true,
    checkAvailable: true,
  });
  assert.equal(built.ok, true);
  assert.deepEqual(built.lines.map((line) => [line.name, line.unitPrice, line.setMenu.id]), [
    ['Çorba', '60.00', itemRef],
    ['Kebap', '140.00', itemRef],
  ]);
  assert.equal(built.total, '200.00');
});

test('vektör: paket ücreti ortak kuralı (bulutla aynı girdiden aynı adet)', () => {
  assert.ok(PACKAGE_FEE_VECTORS.length >= 16);
  for (const vector of PACKAGE_FEE_VECTORS) {
    const target = packageFeeTarget(vector.settings, vector.on, vector.optionId, vector.lines, vector.paidQty);
    assert.deepEqual({ optionId: target.option?.id ?? null, wanted: target.wanted, qty: target.qty }, vector.expect, vector.name);
  }
});

test('PACKAGE_FEE yeteneği: ücretli ayakta satış açılışı ister, ücretsizi istemez; seçenek kimliği biçimi denetlenir', () => {
  assert.ok(OFFLINE_FEATURES.includes('PACKAGE_FEE'));
  const opBase = { opId: randomUUID(), at: new Date().toISOString(), by: '0190a0b0-0000-7000-8000-000000000401' };
  const take = {
    ...opBase,
    kind: 'OPEN_TAKEAWAY',
    orderRef: `local:${randomUUID()}`,
    snapshotId: 'snap-0001-abcdef',
    items: [{ itemRef: `local:${randomUUID()}`, productId: '0190a0b0-0000-7000-8000-000000000201', qty: 1, unitPrice: '1.00' }],
  };
  assert.deepEqual(offlineOpFeatures(take), []);
  assert.equal(validateOfflineOp({ ...take, packageFeeOptionId: 'pkt' }), null);
  assert.deepEqual(offlineOpFeatures({ ...take, packageFeeOptionId: 'pkt' }), ['PACKAGE_FEE']);
  assert.notEqual(validateOfflineOp({ ...take, packageFeeOptionId: 'PKT 1' }), null);
  const { snapshotId: _s, ...noSnapshot } = take;
  assert.notEqual(validateOfflineOp({ ...noSnapshot, packageFeeOptionId: 'pkt' }), null);
});
