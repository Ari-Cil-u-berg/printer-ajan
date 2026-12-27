/**
 * Yazıcı IP'si değişince MAC'ten yeniden bulma. Sahte ağ: tarama, ARP, baskı ve
 * bulut çağrısı dışarıdan verilir — gerçek soket ya da `arp` çalışmaz.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { arpCommand, isPrivateIpv4, lookupMac, normalizeMac, parseArpMac } from '../dist/main/print/arp.js';
import { PrintEngine } from '../dist/main/print/engine.js';
import { PrinterMismatchError, PrinterUnreachableError } from '../dist/main/print/network-driver.js';
import { PrinterRelocator } from '../dist/main/print/relocator.js';
import { AddressReporter } from '../dist/main/print/address-reporter.js';

const MAC = 'aa:bb:cc:dd:ee:ff';

test('ARP: Windows çıktısı', () => {
  const out = `
Interface: 192.168.1.10 --- 0x4
  Internet Address      Physical Address      Type
  192.168.1.57          AA-BB-CC-DD-EE-FF     dynamic
`;
  assert.equal(parseArpMac(out, '192.168.1.57'), MAC);
  assert.equal(parseArpMac(out, '192.168.1.5'), null, 'önek eşleşmesi sayılmaz');
});

test('ARP: macOS baştaki sıfırsız çıktı', () => {
  assert.equal(
    parseArpMac('? (192.168.1.57) at 0:11:22:33:4:55 on en0 ifscope [ethernet]', '192.168.1.57'),
    '00:11:22:33:04:55',
  );
  assert.equal(
    parseArpMac('192.168.1.57 ether aa:bb:cc:dd:ee:ff C eth0', '192.168.1.57'),
    MAC,
  );
});

test('ARP: eksik, yayın ve sıfır adresi reddedilir', () => {
  assert.equal(parseArpMac('? (192.168.1.57) at (incomplete) on en0 ifscope [ethernet]', '192.168.1.57'), null);
  assert.equal(parseArpMac('  192.168.1.57  ff-ff-ff-ff-ff-ff  static', '192.168.1.57'), null);
  assert.equal(parseArpMac('  192.168.1.57  00-00-00-00-00-00  dynamic', '192.168.1.57'), null);
  assert.equal(parseArpMac('192.168.1.57 ether aa:bb:cc:dd:ee C eth0', '192.168.1.57'), null);
  assert.equal(normalizeMac('1:2:3:4:5'), null);
});

test('ARP: IP kalıbı sıkı; geçersizse arp hiç çalışmaz', async () => {
  assert.ok(isPrivateIpv4('192.168.1.57'));
  assert.ok(isPrivateIpv4('10.0.0.1'));
  assert.ok(isPrivateIpv4('172.16.5.5'));
  for (const bad of ['8.8.8.8', '192.168.01.5', '192.168.1.256', '172.32.0.1', '192.168.1.5; ls', 'yazici.local', '']) {
    assert.equal(isPrivateIpv4(bad), false, bad);
  }
  let calls = 0;
  const exec = async () => { calls++; return ''; };
  assert.equal(await lookupMac('8.8.8.8', exec, 'linux'), null);
  assert.equal(calls, 0);
  let args;
  const out = await lookupMac('192.168.1.57', async (f, a) => { args = [f, a]; return '192.168.1.57 aa-bb-cc-dd-ee-ff dynamic'; }, 'win32');
  assert.equal(out, MAC);
  assert.deepEqual(args, [arpCommand('win32'), ['-a', '192.168.1.57']]);
  // Tam yol: PATH'e konan sahte `arp` araya giremez.
  assert.equal(arpCommand('win32', { SystemRoot: 'D:\\Win' }), 'D:\\Win\\System32\\arp.exe');
  assert.equal(arpCommand('win32', {}), 'C:\\Windows\\System32\\arp.exe');
  assert.equal(arpCommand('darwin'), '/usr/sbin/arp');
  assert.equal(await lookupMac('192.168.1.57', async () => { throw new Error('yok'); }, 'linux'), null);
});

// --- sahte ortam -------------------------------------------------------

function config(initial) {
  let cfg = initial;
  return {
    get: () => cfg,
    update: (patch) => { cfg = { ...cfg, ...patch }; return cfg; },
  };
}

function setup({ target = { kind: 'network', host: '192.168.1.23', port: 9100, mac: MAC }, arp = { '192.168.1.57': MAC }, hosts = ['192.168.1.57'], up = ['192.168.1.57'], afterConnectFail = false } = {}) {
  const printer = { target, codepage: 'CP857', width: 42, cut: true };
  const store = config({
    apiBaseUrl: 'http://api.test',
    printers: { KITCHEN: printer },
    pairings: [{ deviceId: 'dev1', printerName: 'Mutfak', stations: ['KITCHEN'], tenantId: 't', branchId: 'b', tenantName: 'T', branchName: 'B', pairedAt: 'x', local: printer }],
  });
  const calls = { scan: 0, arp: 0, sends: [], written: [], reports: [], changed: 0 };
  let now = 1_000_000;
  const relocator = new PrinterRelocator({
    scan: async () => { calls.scan++; return hosts; },
    lookupMac: async (h) => { calls.arp++; return arp[h] ?? null; },
    now: () => now,
    config: store,
    report: (id, r) => calls.reports.push([id, r]),
    changed: () => calls.changed++,
  });
  const engine = new PrintEngine(() => ({ printer: store.get().pairings[0].local, label: 'x' }), undefined, {
    // Gerçek sürücü gibi: bağlan → (varsa) doğrula → yaz.
    send: async (host, port, _bytes, _timings, verify) => {
      calls.sends.push(`${host}:${port}`);
      if (!up.includes(host)) throw new PrinterUnreachableError(`Yazıcıya bağlanılamadı (${host}:${port}): ETIMEDOUT`);
      if (verify && !(await verify())) throw new PrinterMismatchError(`Bu adreste başka bir cihaz var (${host}:${port})`);
      if (afterConnectFail && host === '192.168.1.23') throw new Error('Yazıcıya bağlanılamadı (yazma)');
      calls.written.push(`${host}:${port}`);
    },
    printed: (t) => relocator.learn(t),
    relocate: (t) => relocator.relocate(t),
    verify: (t) => relocator.verify(t),
  });
  return { engine, store, calls, printer, advance: (ms) => { now += ms; } };
}

const JOB = { jobId: 'j1', station: 'KITCHEN', route: 'dev1', copies: 1, content: { lines: [{ text: 'x' }] } };
const printOnce = (engine, printer) => engine.testPrint(printer, 'MUTFAK');

test('ulaşılamadı → MAC ile yeni adreste bulundu: ayar güncellenir, bir kez yeniden basılır, rapor gider', async () => {
  const { engine, store, calls, printer } = setup();
  await printOnce(engine, printer);
  assert.deepEqual(calls.sends, ['192.168.1.23:9100', '192.168.1.57:9100']);
  const cfg = store.get();
  assert.equal(cfg.pairings[0].local.target.host, '192.168.1.57');
  assert.equal(cfg.pairings[0].local.target.mac, MAC);
  assert.equal(cfg.printers.KITCHEN.target.host, '192.168.1.57', 'eski istasyon eşlemesi de');
  assert.equal(cfg.pairings[0].relocation.from, '192.168.1.23');
  assert.equal(cfg.pairings[0].relocation.to, '192.168.1.57');
  assert.equal(calls.reports.length, 1, 'eşleştirme başına tek rapor');
  assert.equal(calls.reports[0][0], 'dev1');
  assert.deepEqual({ ...calls.reports[0][1], at: undefined }, { host: '192.168.1.57', port: 9100, mac: MAC, from: '192.168.1.23', at: undefined });
  assert.ok(calls.changed >= 1);
});

test('bulunamazsa özgün hata fırlatılır', async () => {
  const { engine, store, calls, printer } = setup({ arp: {}, hosts: ['192.168.1.99'] });
  await assert.rejects(printOnce(engine, printer), (e) => e instanceof PrinterUnreachableError && /192\.168\.1\.23/.test(e.message));
  assert.equal(calls.sends.length, 1);
  assert.equal(store.get().pairings[0].local.target.host, '192.168.1.23');
  assert.equal(calls.reports.length, 0);
});

test('bağlandıktan sonraki hatada arama ve yeniden deneme YOK', async () => {
  const { engine, calls, printer } = setup({ afterConnectFail: true, up: ['192.168.1.23', '192.168.1.57'] });
  await assert.rejects(printOnce(engine, printer), /yazma/);
  assert.equal(calls.scan, 0);
  assert.equal(calls.sends.length, 1);
});

test('MAC yoksa aranmaz', async () => {
  const { engine, calls } = setup({ target: { kind: 'network', host: '192.168.1.23', port: 9100 } });
  await assert.rejects(engine.testPrint({ target: { kind: 'network', host: '192.168.1.23', port: 9100 }, codepage: 'CP857', width: 42, cut: true }, 'X'));
  assert.equal(calls.scan, 0);
});

test('2 dakika içinde ikinci hata yeniden taramaz; süre dolunca tarar', async () => {
  const { engine, calls, printer, advance } = setup({ arp: {}, hosts: ['192.168.1.99'] });
  await assert.rejects(printOnce(engine, printer));
  await assert.rejects(printOnce(engine, printer));
  assert.equal(calls.scan, 1);
  advance(2 * 60 * 1000 + 1);
  await assert.rejects(printOnce(engine, printer));
  assert.equal(calls.scan, 2);
});

test('eşzamanlı çağıranlar aynı taramayı paylaşır', async () => {
  const { engine, calls, printer } = setup();
  const results = await Promise.allSettled([printOnce(engine, printer), printOnce(engine, printer)]);
  assert.equal(calls.scan, 1);
  assert.ok(results.every((r) => r.status === 'fulfilled'));
  assert.equal(calls.reports.length, 1);
});

test('IP takası: adreste başka yazıcı (MAC farklı) → fiş oraya GİTMEZ, doğru yazıcı bulunup basılır', async () => {
  const OTHER = '11:22:33:44:55:66';
  const { engine, store, calls, printer } = setup({
    up: ['192.168.1.23', '192.168.1.57'],
    hosts: ['192.168.1.23', '192.168.1.57'],
    arp: { '192.168.1.23': OTHER, '192.168.1.57': MAC },
  });
  await printOnce(engine, printer);
  assert.deepEqual(calls.written, ['192.168.1.57:9100'], 'bar yazıcısına tek bayt gitmedi');
  assert.equal(store.get().pairings[0].local.target.host, '192.168.1.57');
  assert.equal(calls.reports.length, 1);
});

test('IP takası, doğru yazıcı bulunamadı → fiş basılmaz, hata görünür', async () => {
  const { engine, store, calls, printer } = setup({
    up: ['192.168.1.23'],
    hosts: ['192.168.1.23'],
    arp: { '192.168.1.23': '11:22:33:44:55:66' },
  });
  await assert.rejects(printOnce(engine, printer), (e) => e instanceof PrinterMismatchError);
  assert.deepEqual(calls.written, []);
  assert.equal(store.get().pairings[0].local.target.host, '192.168.1.23');
});

test('ARP adresi bilmiyorsa (boş) baskı engellenmez, arama yok', async () => {
  const { engine, calls, printer } = setup({ up: ['192.168.1.23'], arp: {} });
  await printOnce(engine, printer);
  assert.deepEqual(calls.written, ['192.168.1.23:9100']);
  assert.equal(calls.scan, 0);
});

test('aynı MAC birden çok adreste (MAC çeviren tekrarlayıcı) → taşınmaz', async () => {
  const { engine, store, calls, printer } = setup({
    hosts: ['192.168.1.57', '192.168.1.58'],
    up: ['192.168.1.57', '192.168.1.58'],
    arp: { '192.168.1.57': MAC, '192.168.1.58': MAC },
  });
  await assert.rejects(printOnce(engine, printer), (e) => e instanceof PrinterUnreachableError);
  assert.deepEqual(calls.written, []);
  assert.equal(store.get().pairings[0].local.target.host, '192.168.1.23');
  assert.equal(calls.reports.length, 0);
});

test('başarılı baskıdan sonra MAC öğrenilir (on dakikada bir)', async () => {
  const target = { kind: 'network', host: '192.168.1.23', port: 9100 };
  const { engine, store, calls, printer, advance } = setup({ target, arp: { '192.168.1.23': MAC }, up: ['192.168.1.23'] });
  await printOnce(engine, printer);
  await new Promise((r) => setImmediate(r));
  assert.equal(store.get().pairings[0].local.target.mac, MAC);
  assert.equal(store.get().printers.KITCHEN.target.mac, MAC);
  assert.equal(calls.arp, 1);
  void advance;
});

test('MAC sorgusu hızı sınırlı ve baskıyı bozmaz', async () => {
  const target = { kind: 'network', host: '192.168.1.23', port: 9100 };
  const { engine, calls, printer } = setup({ target, arp: {}, up: ['192.168.1.23'] });
  await printOnce(engine, printer);
  await printOnce(engine, printer);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.arp, 1);
});

// --- bulut raporu ------------------------------------------------------

function reporterSetup(responses) {
  const store = config({
    apiBaseUrl: 'http://api.test/',
    printers: {},
    pairings: [{ deviceId: 'dev1', printerName: 'M', stations: [], tenantId: 't', branchId: 'b', tenantName: 'T', branchName: 'B', pairedAt: 'x' }],
  });
  const requests = [];
  const reporter = new AddressReporter({
    apiBaseUrl: () => store.get().apiBaseUrl,
    token: () => 'tok123',
    config: store,
    fetch: async (url, init) => {
      requests.push({ url, init });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return { ok: next >= 200 && next < 300, status: next };
    },
  });
  return { store, requests, reporter };
}
const REPORT = { host: '192.168.1.57', port: 9100, mac: MAC, from: '192.168.1.23', at: '2026-12-06T10:00:00.000Z' };

test('rapor: sözleşme ve 204 ile silinme', async () => {
  const { store, requests, reporter } = reporterSetup([204]);
  await reporter.report('dev1', REPORT);
  assert.equal(requests[0].url, 'http://api.test/api/v1/agent/printer-address');
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.headers.Authorization, 'Bearer tok123');
  assert.deepEqual(JSON.parse(requests[0].init.body), { host: '192.168.1.57', port: 9100, mac: MAC, from: '192.168.1.23' });
  assert.equal(store.get().pairings[0].addressReport, undefined);
});

test('rapor: bulut hata verirse saklanır, sonra gönderilir; yalnız sonuncusu', async () => {
  const { store, requests, reporter } = reporterSetup([new Error('offline'), 503, 204]);
  await reporter.report('dev1', REPORT);
  assert.deepEqual(store.get().pairings[0].addressReport, REPORT);
  const newer = { ...REPORT, host: '192.168.1.60', from: '192.168.1.57' };
  await reporter.report('dev1', newer);
  assert.deepEqual(store.get().pairings[0].addressReport, newer, '5xx: saklı kalır, eskisinin yerine geçer');
  await reporter.flushAll();
  assert.equal(store.get().pairings[0].addressReport, undefined);
  assert.equal(JSON.parse(requests[2].init.body).host, '192.168.1.60');
});

test('rapor: kalıcı red (403) raporu atar', async () => {
  const { store, reporter } = reporterSetup([403]);
  await reporter.report('dev1', REPORT);
  assert.equal(store.get().pairings[0].addressReport, undefined);
});

test('sürücü: bağlantı kurulamazsa PrinterUnreachableError, bağlandıktan sonra düz Error', async () => {
  const net = await import('node:net');
  const { printOverNetwork } = await import('../dist/main/print/network-driver.js');
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  await assert.rejects(printOverNetwork('127.0.0.1', port, Buffer.from('x')), (e) => e instanceof PrinterUnreachableError && /Yazıcıya bağlanılamadı/.test(e.message));

  // Bağlanır, sonra yazarken kopar: ulaşılamadı sayılmaz.
  const server = net.createServer((s) => { s.on('error', () => {}); s.destroy(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await printOverNetwork('127.0.0.1', server.address().port, Buffer.alloc(8 * 1024 * 1024), { connectTimeoutMs: 500, writeTimeoutMs: 500, closeWaitMs: 1000 }).then(
      () => {},
      (e) => assert.equal(e instanceof PrinterUnreachableError, false),
    );
  } finally {
    server.close();
  }
});

test('sürücü: doğrulama "başka cihaz" derse tek bayt yazılmaz; doğrulama hata verirse basılır', async () => {
  const net = await import('node:net');
  const { printOverNetwork } = await import('../dist/main/print/network-driver.js');
  let received = 0;
  const server = net.createServer((s) => {
    s.on('data', (d) => { received += d.length; });
    s.on('end', () => s.end());
    s.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const timings = { connectTimeoutMs: 1000, writeTimeoutMs: 1000, closeWaitMs: 2000 };
  try {
    await assert.rejects(
      printOverNetwork('127.0.0.1', port, Buffer.from('FIS'), timings, async () => false),
      (e) => e instanceof PrinterMismatchError && e instanceof PrinterUnreachableError,
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(received, 0, 'yanlış cihaza tek bayt gitmedi');

    await printOverNetwork('127.0.0.1', port, Buffer.from('FIS'), timings, async () => { throw new Error('arp yok'); });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(received, 3, 'doğrulanamayınca baskı engellenmez');

    await printOverNetwork('127.0.0.1', port, Buffer.from('FIS'), timings, async () => true);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(received, 6);
  } finally {
    server.close();
  }
});
