import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { openEnvelope, sealEnvelope } from '../dist/main/offline/crypto.js';
import { OfflineHub } from '../dist/main/offline/hub.js';
import {
  base,
  CASHIER_PERMS,
  fakeCipher,
  grant,
  HUB_KEY,
  HUB_KEY_B64,
  IDS,
  local,
  MANAGER_PERMS,
  ORDER_OPS_PERMS,
  pinLogin,
  sign,
  snapshot,
  snapshotV2,
  ticket,
  WAITER_PERMS,
} from './fixtures/offline.mjs';

const POS = 'https://pos.ariadisyon.com';
const PAIRINGS = [
  { deviceId: 'dev-bar', stations: ['BAR'], printable: true },
  { deviceId: 'dev-kitchen', stations: ['KITCHEN'], printable: true },
  { deviceId: 'dev-kasa', stations: ['CASHIER'], printable: true },
];

/** Sahte bulut: yalnız dev-bar merkez; sync'e gelen işlemleri sırayla kaydeder. */
function fakeCloud(makeSnapshot = snapshot) {
  const cloud = { down: false, hubDevice: 'dev-bar', synced: [], batches: [], reject: new Set(), snapshotCalls: 0 };
  cloud.fetch = async (url, init) => {
    if (cloud.down) throw new TypeError('fetch failed');
    const token = init.headers.Authorization.slice('Bearer '.length);
    const body = JSON.parse(init.body);
    const json = (data, status = 200) => ({ ok: status < 300, status, json: async () => ({ data }) });
    if (url.endsWith('/agent/offline/snapshot')) {
      cloud.snapshotCalls += 1;
      if (token !== `tok-${cloud.hubDevice}`) return json({ hub: false });
      return json({ hub: true, notModified: false, snapshot: makeSnapshot(), hubKey: HUB_KEY_B64, keyVersion: 1 });
    }
    if (url.endsWith('/agent/offline/sync')) {
      cloud.batches.push({ size: body.ops.length, final: body.final });
      const results = body.ops.map((entry) => {
        cloud.synced.push(entry);
        return cloud.reject.has(entry.op.opId)
          ? { opId: entry.op.opId, status: 'rejected', code: 'FORBIDDEN', message: 'yetki' }
          : { opId: entry.op.opId, status: 'applied' };
      });
      return json({ results });
    }
    return json({}, 404);
  };
  return cloud;
}

function makeHub(cloud, dir, jobs, enqueue = (job) => jobs.push(job)) {
  return new OfflineHub({
    apiBaseUrl: () => 'https://api.test',
    pairings: () => PAIRINGS,
    token: (deviceId) => `tok-${deviceId}`,
    enqueue,
    posOrigin: async () => POS,
    dataDir: dir,
    cipher: fakeCipher,
    host: '127.0.0.1',
    port: 0,
    fetchImpl: cloud.fetch,
    timings: { offlineAfterMs: 40, probeWhileOfflineMs: 60, busyRetryMs: 10, errorRetryMs: 10, pollMaxMs: 400, nudgeDebounceMs: 5 },
  });
}

/** Ham HTTP — Host ve Origin başlıklarını testin kendisi belirler. */
function raw(port, { method = 'POST', path: urlPath = '/v1/state', host = `127.0.0.1:${port}`, origin, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers: {
          host,
          ...(origin ? { origin } : {}),
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: text ? JSON.parse(text) : null }));
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** İstemci tarafı: zarfla gönder, cevabı aç. */
async function call(port, g, route, body, extra = {}) {
  const t = extra.t ?? Date.now();
  const envelope = sealEnvelope(g.secret, { grant: g.token, method: 'POST', path: route, t, body });
  const res = await raw(port, { path: route, body: extra.envelope ?? envelope, ...extra });
  if (res.status !== 200) return { status: res.status, error: res.json?.error, envelope };
  return { status: 200, body: openEnvelope(g.secret, { g: '', t, ...res.json }, 'RES', route), envelope };
}

async function waitFor(predicate, ms = 3000) {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const waiter = grant(IDS.waiter, 'Zeynep K.', WAITER_PERMS);
const cashier = grant(IDS.cashier, 'Can Ö.', CASHIER_PERMS);

test('yerel merkez: güvenlik, kesinti, fiş, yoklama, yeniden başlatma, aktarım, rol bırakma', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-hub-'));
  const cloud = fakeCloud();
  const jobs = [];
  let hub = makeHub(cloud, dir, jobs);
  await hub.start();
  t.after(() => hub.stop());
  await waitFor(() => hub.status().role === 'hub');
  const port = hub.port();

  await t.test('ping: merkez, internet var', async () => {
    const res = await raw(port, { method: 'GET', path: '/v1/ping' });
    assert.equal(res.status, 200);
    assert.equal(res.json.mode, 'online');
    assert.equal(res.json.branchId, 'b1');
    assert.equal(JSON.stringify(res.json).includes(HUB_KEY_B64), false);
    // Eski bulut (görüntüde `features` yok): merkez v2 yayınlamaz, ekran v2 düğmesi göstermez.
    assert.equal(res.json.features, undefined);
  });

  await t.test('güvenlik: Host, Origin, ön kontrol, zarf, izin, saat, tekrar, boyut', async () => {
    assert.equal((await raw(port, { method: 'GET', path: '/v1/ping', host: 'evil.example:47821' })).status, 403);
    assert.equal((await raw(port, { method: 'GET', path: '/v1/ping', origin: 'https://evil.example' })).status, 403);
    const cors = await raw(port, { method: 'GET', path: '/v1/ping', origin: POS });
    assert.equal(cors.headers['access-control-allow-origin'], POS);
    const preflight = await raw(port, { method: 'OPTIONS', path: '/v1/ops', origin: POS });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-private-network'], 'true');

    assert.equal((await raw(port, { body: { hello: 1 } })).status, 400);
    assert.equal((await raw(port, { body: 'not json' })).status, 400);

    const foreign = grant(IDS.waiter, 'x', WAITER_PERMS, { bid: 'b2' });
    assert.equal((await call(port, foreign, '/v1/state', {})).status, 401);
    const expired = grant(IDS.waiter, 'x', WAITER_PERMS, { exp: Math.floor(Date.now() / 1000) - 10 });
    assert.equal((await call(port, expired, '/v1/state', {})).error, 'grant-expired');
    const forged = grant(IDS.waiter, 'x', WAITER_PERMS, { key: Buffer.alloc(32, 7) });
    assert.equal((await call(port, forged, '/v1/state', {})).status, 401);
    assert.equal((await call(port, waiter, '/v1/state', {}, { t: Date.now() - 10 * 60_000 })).error, 'clock');

    const ok = await call(port, waiter, '/v1/state', {});
    assert.equal(ok.status, 200);
    assert.equal(ok.body.orders.length, 1);
    assert.ok(ok.body.static.products.length === 2);
    // Aynı zarf ikinci kez: tekrar saldırısı.
    assert.equal((await raw(port, { path: '/v1/state', body: ok.envelope })).status, 409);
    assert.equal((await raw(port, { body: 'x'.repeat(300 * 1024) })).status, 413);
  });

  await t.test('kesinti: bulut 10 sn (testte 40 ms) yoksa mod offline', async () => {
    cloud.down = true;
    hub.setCloudConnected(false);
    await waitFor(async () => (await raw(port, { method: 'GET', path: '/v1/ping' })).json.mode === 'offline');
  });

  const orderRef = local();
  await t.test('S2: garson masa açar, ürün gönderir; bar ve mutfak fişi kendi yazıcısına', async () => {
    const before = jobs.length;
    const ops = [
      sign(waiter, { ...base(IDS.waiter), kind: 'OPEN_TABLE', orderRef, tableId: IDS.t1 }),
      sign(waiter, {
        ...base(IDS.waiter),
        kind: 'ADD_ITEMS',
        orderRef,
        sent: true,
        snapshotId: snapshot().snapshotId,
        items: [
          { itemRef: local(), productId: IDS.latte, qty: 2, unitPrice: '100.00' },
          { itemRef: local(), productId: IDS.tost, qty: 1, unitPrice: '150.00' },
        ],
      }),
    ];
    const res = await call(port, waiter, '/v1/ops', { ops });
    assert.deepEqual(res.body.results.map((r) => r.status), ['applied', 'applied']);
    const printed = jobs.slice(before);
    assert.deepEqual(printed.map((j) => j.route).sort(), ['dev-bar', 'dev-kitchen']);
    assert.ok(printed.every((j) => j.jobId.startsWith('offline:') && j.content.orderNo === 'Ç-1' && j.content.tableName === 'Masa 1'));
    assert.match(printed[0].content.footer, /ÇEVRİMDIŞI/);
  });

  await t.test('başkasının izniyle imzalanmış işlem reddedilir', async () => {
    const op = sign(cashier, { ...base(IDS.cashier), kind: 'OPEN_TABLE', orderRef: local(), tableId: IDS.t2 });
    const res = await call(port, waiter, '/v1/ops', { ops: [op] });
    assert.equal(res.body.results[0].code, 'MAC_INVALID');
  });

  await t.test('uzun yoklama: başka cihazın işlemi bekleyeni uyandırır', async () => {
    const state = await call(port, cashier, '/v1/state', {});
    const waiting = call(port, cashier, '/v1/poll', { since: state.body.seq });
    await new Promise((r) => setTimeout(r, 30));
    await call(port, waiter, '/v1/ops', {
      ops: [sign(waiter, { ...base(IDS.waiter), kind: 'ADD_ITEMS', orderRef, sent: false, snapshotId: snapshot().snapshotId, items: [{ itemRef: local(), productId: IDS.latte, qty: 1, unitPrice: '100.00' }] })],
    });
    const woke = await waiting;
    assert.ok(woke.body.seq > state.body.seq);
    assert.equal(woke.body.mode, 'offline');
  });

  await t.test('hesap fişi kasa yazıcısına, toplamlarla', async () => {
    const before = jobs.length;
    const res = await call(port, cashier, '/v1/bill', { orderRef });
    assert.equal(res.body.ok, true);
    const bill = jobs[before];
    assert.equal(bill.route, 'dev-kasa');
    assert.equal(bill.content.kind, 'BILL');
    assert.equal(bill.content.totals.at(-1).value, '450,00 TL');
    // Kapanışın kendiliğinden fişi: kasa yazıcısında ayar açık → basılır.
    const auto = await call(port, cashier, '/v1/bill', { orderRef, auto: true });
    assert.equal(auto.body.ok, true);
    assert.deepEqual(jobs.slice(before + 1).map((j) => [j.route, j.content.kind]), [['dev-kasa', 'BILL']]);
  });

  await t.test('S14: ajan kesinti ortasında yeniden başlar → günlük şifreli diskte, kayıp yok', async () => {
    const pending = hub.status().pending;
    assert.equal(pending, 3);
    const file = fs.readFileSync(path.join(dir, 'offline-hub.bin'), 'utf8');
    assert.ok(file.startsWith('ENC:'), 'disk verisi şifreli');
    assert.equal(file.includes('Zeynep'), false);
    await hub.stop();
    hub = makeHub(cloud, dir, jobs);
    await hub.start();
    assert.equal(hub.status().pending, 3);
    assert.equal(hub.status().mode, 'offline');
  });

  await t.test('S7/S15: 250 işlem, internet gelince sırayla 100\'lük partilerle aktarılır; aktarım sırasında gelen de gider', async () => {
    const port2 = hub.port();
    for (let i = 0; i < 125; i += 1) {
      const ref = local();
      await call(port2, cashier, '/v1/ops', {
        ops: [
          sign(cashier, { ...base(IDS.cashier), kind: 'OPEN_TAKEAWAY', orderRef: ref, items: [{ itemRef: local(), productId: IDS.latte, qty: 1, unitPrice: '100.00' }] }),
          sign(cashier, { ...base(IDS.cashier), kind: 'PAY', orderRef: ref, method: 'CASH', amount: '100.00' }),
        ],
      });
    }
    assert.equal(hub.status().pending, 253);
    const rejectedOp = cloud.reject;
    const secondOp = JSON.parse(fakeCipher.decrypt(fs.readFileSync(path.join(dir, 'offline-hub.bin')))).log[1].op.opId;
    rejectedOp.add(secondOp);

    cloud.down = false;
    hub.setCloudConnected(true);
    // Aktarım başladı; bu arada yeni bir sipariş gelir (S15).
    const late = sign(cashier, { ...base(IDS.cashier), kind: 'OPEN_TAKEAWAY', orderRef: local(), items: [{ itemRef: local(), productId: IDS.tost, qty: 1, unitPrice: '150.00' }] });
    const lateRes = await call(port2, cashier, '/v1/ops', { ops: [late] });
    assert.equal(lateRes.body.results[0].status, 'applied');
    await waitFor(() => hub.status().pending === 0 && hub.status().mode === 'online', 5000);

    assert.ok(cloud.batches.every((b) => b.size <= 100));
    assert.equal(cloud.batches.filter((b) => b.final).length >= 1, true);
    const seqs = cloud.synced.map((e) => e.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'sıra korunur');
    assert.equal(new Set(cloud.synced.map((e) => e.op.opId)).size, cloud.synced.length, 'hiçbir işlem iki kez gönderilmez');
    assert.ok(cloud.synced.some((e) => e.op.opId === late.op.opId));
    assert.equal(cloud.synced[0].offlineNo, 1);
    assert.equal(hub.status().rejected, 1);
  });

  await t.test('merkez rolü kalkınca yerel veri silinir (KVKK)', async () => {
    cloud.hubDevice = 'dev-other';
    hub.nudge();
    await waitFor(() => hub.status().role === 'none');
    assert.equal(fs.existsSync(path.join(dir, 'offline-hub.bin')), false);
    const res = await raw(hub.port(), { method: 'GET', path: '/v1/ping' });
    assert.equal(res.status, 503);
  });
});

test('v2 merkez: ping yetenekleri yayınlar; TAŞINDI ve tek ürün iptal fişi yazıcının ayarına uyar', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-hub-v2-'));
  const cloud = fakeCloud(snapshotV2);
  const jobs = [];
  const hub = makeHub(cloud, dir, jobs);
  await hub.start();
  t.after(() => hub.stop());
  await waitFor(() => hub.status().role === 'hub');
  const port = hub.port();
  const boss = grant(IDS.manager, 'Mehmet D.', [...MANAGER_PERMS, ...ORDER_OPS_PERMS]);

  const ping = await raw(port, { method: 'GET', path: '/v1/ping' });
  assert.deepEqual(ping.json.features, ['ORDER_OPS', 'CHOICES']);
  const state = await call(port, boss, '/v1/state', {});
  assert.deepEqual(state.body.static.features, ['ORDER_OPS', 'CHOICES']);
  assert.ok(state.body.static.pricing.optionGroups.length > 0);

  cloud.down = true;
  hub.setCloudConnected(false);
  await waitFor(async () => (await raw(port, { method: 'GET', path: '/v1/ping' })).json.mode === 'offline');

  const orderRef = local();
  const latte = { itemRef: local(), productId: IDS.latte, qty: 2, unitPrice: '100.00' };
  const tost = { itemRef: local(), productId: IDS.tost, qty: 2, unitPrice: '150.00' };
  let res = await call(port, boss, '/v1/ops', {
    ops: [
      sign(boss, { ...base(IDS.manager), kind: 'OPEN_TABLE', orderRef, tableId: IDS.t1 }),
      sign(boss, { ...base(IDS.manager), kind: 'ADD_ITEMS', orderRef, sent: true, snapshotId: 'snap-v2-0001', items: [latte, tost] }),
    ],
  });
  assert.deepEqual(res.body.results.map((r) => r.status), ['applied', 'applied']);

  // Bar yazıcısında TAŞINDI kapalı → yalnız mutfağa; son çareye de düşmez.
  let before = jobs.length;
  res = await call(port, boss, '/v1/ops', {
    ops: [
      sign(boss, {
        ...base(IDS.manager),
        kind: 'MOVE_ITEMS',
        orderRef,
        tableId: IDS.t3,
        newOrderRef: local(),
        items: [
          { itemRef: latte.itemRef, qty: 1, newItemRef: local() },
          { itemRef: tost.itemRef, qty: 1, newItemRef: local() },
        ],
      }),
    ],
  });
  assert.equal(res.body.results[0].status, 'applied');
  let printed = jobs.slice(before);
  assert.deepEqual(printed.map((j) => j.route), ['dev-kitchen']);
  assert.equal(printed[0].content.heading, '*** TAŞINDI ***');
  assert.equal(printed[0].content.tableName, 'Masa 3');
  assert.match(printed[0].content.footer, /^Önceki masa: Masa 1 · ÇEVRİMDIŞI/);
  assert.equal(hub.status().unprintable, 0, 'ayarla kapatılan fiş "yazıcı yok" sayılmaz');

  // Tek ürün iptali: barda kapalı (fiş yok), mutfakta açık.
  before = jobs.length;
  res = await call(port, boss, '/v1/ops', {
    ops: [
      sign(boss, { ...base(IDS.manager), kind: 'CANCEL_ITEM', orderRef, itemRef: latte.itemRef, reason: 'yanlış sipariş', wasPrepared: false }),
      sign(boss, { ...base(IDS.manager), kind: 'CANCEL_ITEM', orderRef, itemRef: tost.itemRef, reason: 'yanlış sipariş', wasPrepared: false }),
    ],
  });
  assert.deepEqual(res.body.results.map((r) => r.status), ['applied', 'applied']);
  printed = jobs.slice(before);
  assert.deepEqual(printed.map((j) => [j.route, j.content.kind]), [['dev-kitchen', 'CANCELLATION']]);
  assert.equal(printed[0].content.heading, undefined);
});

test('v2 merkez: bozuk kayıt partiyi yarıda bırakmaz; ayarı kapalı başka bilgisayardaki yazıcının fişi son çareye düşmez', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-hub-v2b-'));
  // Bar yazıcısı BAŞKA bilgisayarda ve TAŞINDI/iptal fişi kapalı.
  const remoteBar = () => {
    const s = snapshotV2();
    s.printers = s.printers.map((row) => (row.deviceId === 'dev-bar' ? { ...row, deviceId: 'dev-remote' } : row));
    return s;
  };
  const cloud = fakeCloud(remoteBar);
  const jobs = [];
  const hub = makeHub(cloud, dir, jobs);
  await hub.start();
  t.after(() => hub.stop());
  await waitFor(() => hub.status().role === 'hub');
  const port = hub.port();
  const boss = grant(IDS.manager, 'Mehmet D.', [...MANAGER_PERMS, ...ORDER_OPS_PERMS]);

  cloud.down = true;
  hub.setCloudConnected(false);
  await waitFor(async () => (await raw(port, { method: 'GET', path: '/v1/ping' })).json.mode === 'offline');

  const orderRef = local();
  const latte = { itemRef: local(), productId: IDS.latte, qty: 2, unitPrice: '100.00' };
  // Geçerli işlem + bozuk kayıtlar (boş nesne, imzasız işlem, null): ilki uygulanır,
  // bozuklar tek tek reddedilir, cevap döner ve uygulanan diske yazılır.
  let res = await call(port, boss, '/v1/ops', {
    ops: [
      sign(boss, { ...base(IDS.manager), kind: 'OPEN_TABLE', orderRef, tableId: IDS.t1 }),
      {},
      { op: { kind: 'FIRE' } },
      null,
      sign(boss, { ...base(IDS.manager), kind: 'ADD_ITEMS', orderRef, sent: true, snapshotId: 'snap-v2-0001', items: [latte] }),
    ],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.results.map((r) => [r.status, r.code ?? null]), [
    ['applied', null],
    ['rejected', 'MAC_INVALID'],
    ['rejected', 'MAC_INVALID'],
    ['rejected', 'MAC_INVALID'],
    ['applied', null],
  ]);
  // Sipariş fişi (ayar yok) yerel bar eşleşmesine son çareyle gider — çevrimdışı alışkanlık.
  assert.deepEqual(jobs.map((j) => j.route), ['dev-bar']);

  // TAŞINDI: istasyonun tek yazıcısında ayar kapalı → hiçbir yere basılmaz (son çare yok).
  const before = jobs.length;
  res = await call(port, boss, '/v1/ops', {
    ops: [
      sign(boss, {
        ...base(IDS.manager),
        kind: 'MOVE_ITEMS',
        orderRef,
        tableId: IDS.t3,
        newOrderRef: local(),
        items: [{ itemRef: latte.itemRef, qty: 1, newItemRef: local() }],
      }),
      sign(boss, { ...base(IDS.manager), kind: 'CANCEL_ITEM', orderRef, itemRef: latte.itemRef, reason: 'yanlış sipariş', wasPrepared: false }),
    ],
  });
  assert.deepEqual(res.body.results.map((r) => r.status), ['applied', 'applied']);
  assert.deepEqual(jobs.slice(before), [], 'TAŞINDI ve tek ürün iptal fişi basılmaz');
  assert.equal(hub.status().unprintable, 0);
});

test('v2 merkez: fiş kuyruğu yazamazsa işlem yine "uygulandı" döner, diske yazılır, öbür fişler basılır', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-hub-v2q-'));
  const cloud = fakeCloud(snapshotV2);
  const jobs = [];
  let failNext = 0;
  const hub = makeHub(cloud, dir, jobs, (job) => {
    if (failNext > 0) {
      failNext -= 1;
      throw new Error('ENOSPC: kuyruk dosyası yazılamadı');
    }
    jobs.push(job);
  });
  await hub.start();
  t.after(() => hub.stop());
  await waitFor(() => hub.status().role === 'hub');
  const port = hub.port();
  const boss = grant(IDS.manager, 'Mehmet D.', [...MANAGER_PERMS, ...ORDER_OPS_PERMS]);

  cloud.down = true;
  hub.setCloudConnected(false);
  await waitFor(async () => (await raw(port, { method: 'GET', path: '/v1/ping' })).json.mode === 'offline');

  const orderRef = local();
  let res = await call(port, boss, '/v1/ops', { ops: [sign(boss, { ...base(IDS.manager), kind: 'OPEN_TABLE', orderRef, tableId: IDS.t1 })] });
  assert.deepEqual(res.body.results.map((r) => r.status), ['applied']);

  // Tek işlemlik parti: bar fişi kuyruğa yazılamaz, mutfak fişi yine yazılır.
  failNext = 1;
  const add = sign(boss, {
    ...base(IDS.manager),
    kind: 'ADD_ITEMS',
    orderRef,
    sent: true,
    snapshotId: 'snap-v2-0001',
    items: [
      { itemRef: local(), productId: IDS.latte, qty: 1, unitPrice: '100.00' },
      { itemRef: local(), productId: IDS.tost, qty: 1, unitPrice: '150.00' },
    ],
  });
  res = await call(port, boss, '/v1/ops', { ops: [add] });
  assert.deepEqual(res.body.results.map((r) => [r.status, r.code ?? null]), [['applied', null]]);
  assert.equal(jobs.length, 1, 'hatalı fişten sonraki fiş de kuyruğa girdi');
  assert.equal(hub.status().unprintable, 1);
  // Cevaptan önce diske yazıldı: günlükte işlem var.
  const disk = JSON.parse(fakeCipher.decrypt(fs.readFileSync(path.join(dir, 'offline-hub.bin'))));
  assert.ok(disk.log.some((row) => row.op.opId === add.op.opId), 'uygulanan işlem diskte');
  // Aynı işlem tekrar gelirse "tekrar" — bir daha uygulanmaz.
  res = await call(port, boss, '/v1/ops', { ops: [add] });
  assert.deepEqual(res.body.results.map((r) => r.status), ['duplicate']);
});

test('otomatik hesap fişi: kasa yazıcısında "ödeme alınınca hesap fişi" kapalıysa basılmaz, FİŞ düğmesi yine basar', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-hub-bill-'));
  const noAutoBill = () => {
    const s = snapshot();
    s.printers = s.printers.map((row) => (row.deviceId === 'dev-kasa' ? { ...row, autoPrintBill: false } : row));
    return s;
  };
  const cloud = fakeCloud(noAutoBill);
  const jobs = [];
  const hub = makeHub(cloud, dir, jobs);
  await hub.start();
  t.after(() => hub.stop());
  await waitFor(() => hub.status().role === 'hub');
  const port = hub.port();
  const cashier = grant(IDS.cashier, 'Ayşe K.', CASHIER_PERMS);

  const ping = await raw(port, { method: 'GET', path: '/v1/ping' });
  assert.ok(ping.json.hubCaps.includes('AUTO_BILL'), 'istemci ajanın ayara uyduğunu ping\'ten bilir');

  cloud.down = true;
  hub.setCloudConnected(false);
  await waitFor(async () => (await raw(port, { method: 'GET', path: '/v1/ping' })).json.mode === 'offline');

  const orderRef = local();
  const res = await call(port, cashier, '/v1/ops', {
    ops: [sign(cashier, { ...base(IDS.cashier), kind: 'OPEN_TAKEAWAY', orderRef, items: [{ itemRef: local(), productId: IDS.latte, qty: 1, unitPrice: '100.00' }] })],
  });
  assert.equal(res.body.results[0].status, 'applied');

  const before = jobs.length;
  const auto = await call(port, cashier, '/v1/bill', { orderRef, auto: true });
  assert.equal(auto.body.ok, true);
  assert.deepEqual(jobs.slice(before), [], 'ayar kapalı: kapanışta fiş yok');
  assert.equal(hub.status().unprintable, 0, 'ayarla kapatılan fiş "yazıcı yok" sayılmaz');

  const manual = await call(port, cashier, '/v1/bill', { orderRef });
  assert.equal(manual.body.ok, true);
  assert.deepEqual(jobs.slice(before).map((j) => [j.route, j.content.kind]), [['dev-kasa', 'BILL']]);
});

test('kesintide PIN girişi: bilet yalnız /v1/login; doğru PIN merkezin imzaladığı izni verir; yanlış PIN kilitler; liste istemciye gitmez', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-hub-pin-'));
  const row = pinLogin(IDS.cashier, 'Ayşe K.', '4826', CASHIER_PERMS, ['screen:kasa', 'menu:read.floor']);
  const cloud = fakeCloud(() => ({ ...snapshot(), pinLogins: [row] }));
  const jobs = [];
  const hub = makeHub(cloud, dir, jobs);
  await hub.start();
  t.after(() => hub.stop());
  await waitFor(() => hub.status().role === 'hub');
  const port = hub.port();
  const device = ticket();

  const ping = await raw(port, { method: 'GET', path: '/v1/ping' });
  assert.ok(ping.json.hubCaps.includes('PIN_LOGIN'));
  // Bilet izin değil: görüntü okuyamaz, işlem yazamaz. İzin de PIN ucuna giremez.
  assert.equal((await call(port, device, '/v1/state', {})).status, 401);
  assert.equal((await call(port, device, '/v1/ops', { ops: [] })).status, 401);
  assert.equal((await call(port, grant(IDS.cashier, 'Ayşe K.', CASHIER_PERMS), '/v1/login', { pin: '4826' })).status, 401);
  assert.equal((await call(port, ticket({ bid: 'b2' }), '/v1/login', { pin: '4826' })).status, 401, 'başka şubenin bileti');
  assert.equal((await call(port, device, '/v1/login', { pin: '12' })).body.error, 'invalid');

  const ok = await call(port, device, '/v1/login', { pin: '4826' });
  assert.equal(ok.body.ok, true);
  assert.deepEqual(ok.body.user, { id: IDS.cashier, name: 'Ayşe K.', permissions: [...CASHIER_PERMS, 'screen:kasa', 'menu:read.floor'] });
  const claims = JSON.parse(Buffer.from(ok.body.grant.token.split('.')[0], 'base64url').toString('utf8'));
  assert.equal(claims.uid, IDS.cashier);
  assert.deepEqual(claims.perms, CASHIER_PERMS);
  assert.equal(claims.exp - claims.iat, 24 * 60 * 60);
  const minted = { token: ok.body.grant.token, secret: Buffer.from(ok.body.grant.secret, 'base64url'), claims };

  // Merkezin imzaladığı izinle görüntü okunur — PIN listesi istemciye GİTMEZ.
  const state = await call(port, minted, '/v1/state', {});
  assert.equal(state.status, 200);
  assert.equal(state.body.static.pinLogins, undefined);
  assert.equal(JSON.stringify(state.body).includes(row.pin), false);
  // Kesintide işlem yazar (bulut aktarımda kişiyi yine denetler).
  cloud.down = true;
  hub.setCloudConnected(false);
  await waitFor(async () => (await raw(port, { method: 'GET', path: '/v1/ping' })).json.mode === 'offline');
  const opened = await call(port, minted, '/v1/ops', {
    ops: [sign(minted, { ...base(IDS.cashier), kind: 'OPEN_TABLE', orderRef: local(), tableId: IDS.t1 })],
  });
  assert.equal(opened.body.results[0].status, 'applied');

  // Yanlış PIN: 4 hata "pin", 5.'si kilitler; kilitliyken doğru PIN de girmez.
  for (let i = 0; i < 4; i += 1) assert.equal((await call(port, device, '/v1/login', { pin: '0000' })).body.error, 'pin');
  const locked = await call(port, device, '/v1/login', { pin: '0000' });
  assert.equal(locked.body.error, 'locked');
  assert.equal(locked.body.retryAfterSec, 300);
  assert.equal((await call(port, device, '/v1/login', { pin: '4826' })).body.error, 'locked');
  // Başka cihazın bileti etkilenmez...
  assert.equal((await call(port, ticket(), '/v1/login', { pin: '4826' })).body.ok, true);
  // ...ama merkez genelinde 20 hata PIN girişini 10 dk kapatır (bilet değiştirerek deneme).
  for (let i = 0; i < 15; i += 1) await call(port, ticket(), '/v1/login', { pin: '0000' });
  const paused = await call(port, ticket(), '/v1/login', { pin: '4826' });
  assert.equal(paused.body.error, 'locked');
  assert.ok(paused.body.retryAfterSec > 500);
});

test('kesintide PIN girişi: görüntüde liste yoksa (eski sunucu) "unavailable"', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-hub-pin0-'));
  const cloud = fakeCloud();
  const hub = makeHub(cloud, dir, []);
  await hub.start();
  t.after(() => hub.stop());
  await waitFor(() => hub.status().role === 'hub');
  assert.equal((await call(hub.port(), ticket(), '/v1/login', { pin: '4826' })).body.error, 'unavailable');
});

test('kesintide PIN girişi: 24 saat kuralı uzamaz — izin buluta son ulaşılan andan en çok 24 saat; sonrası "expired"', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-hub-pin24-'));
  const cloud = fakeCloud(() => ({ ...snapshot(), pinLogins: [pinLogin(IDS.cashier, 'Ayşe K.', '4826', CASHIER_PERMS, ['screen:kasa'])] }));
  const hub = makeHub(cloud, dir, []);
  await hub.start();
  t.after(() => hub.stop());
  await waitFor(() => hub.status().role === 'hub');
  const port = hub.port();
  cloud.down = true;
  hub.setCloudConnected(false);
  await waitFor(async () => (await raw(port, { method: 'GET', path: '/v1/ping' })).json.mode === 'offline');

  // Bulut 23 saattir yok: izin yalnız kalan 1 saat için.
  hub['data'].snapshotAt = new Date(Date.now() - 23 * 3600_000).toISOString();
  const ok = await call(port, ticket(), '/v1/login', { pin: '4826' });
  assert.equal(ok.body.ok, true);
  const claims = JSON.parse(Buffer.from(ok.body.grant.token.split('.')[0], 'base64url').toString('utf8'));
  assert.ok(claims.exp - claims.iat <= 3600 && claims.exp - claims.iat > 3500, `süre ${claims.exp - claims.iat}`);

  // 25 saat: PIN denenmeden "expired" (hata sayacı işlemez).
  hub['data'].snapshotAt = new Date(Date.now() - 25 * 3600_000).toISOString();
  assert.equal((await call(port, ticket(), '/v1/login', { pin: '4826' })).body.error, 'expired');
  assert.equal((await call(port, ticket(), '/v1/login', { pin: '0000' })).body.error, 'expired');
});
