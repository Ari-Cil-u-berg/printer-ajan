import { BrowserWindow, ipcMain, shell } from 'electron';
import { isStation, isTextTableSetting } from '../shared/types';
import type { LogEntry, OkcConfig, PrinterConfig, Station } from '../shared/types';
import type { Agent } from './agent';
import { envConfig } from './env';
import { log } from './logger';
import { localMacAddresses } from './okc/okc';
import { isPrivateHost, PCLINK_DEFAULT_PORT } from './okc/pclink';
import { GMP3_DEFAULT_PORT, GMP3_SERIAL_PATTERN } from './okc/gmp3-protocol';
import { protocolOf } from './okc/device';
import { listPrinters, listUnqueuedUsbPrinters, scanNetworkPrinters } from './print/printer-registry';
import { checkForUpdatesNow, installUpdateNow, updateStatus } from './updater';
import {
  customerDisplayStatus,
  grantCustomerDisplay,
  resolvePosOrigin,
  revokeCustomerDisplay,
} from './customer-display';
import type { CustomerWindow } from './customer-window';

type Result<T> = { ok: true; data: T } | { ok: false; error: string };

async function guard<T>(fn: () => Promise<T> | T): Promise<Result<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log.warn('ipc error', { error });
    return { ok: false, error };
  }
}

/** C0 controls and DEL — never part of a printer name, always part of a probe. */
function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function assertStation(value: unknown): Station {
  if (isStation(value)) return value;
  throw new Error('Geçersiz istasyon');
}

function assertDeviceId(value: unknown): string {
  if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)) return value;
  throw new Error('Geçersiz yazıcı');
}

function assertPrinter(value: unknown): PrinterConfig {
  const p = value as PrinterConfig;
  if (!p || typeof p !== 'object') throw new Error('Geçersiz yazıcı ayarı');
  if (p.target?.kind === 'network') {
    if (!/^[\w.\-]+$/.test(p.target.host)) throw new Error('Geçersiz IP adresi');
    if (!Number.isInteger(p.target.port) || p.target.port < 1 || p.target.port > 65535) {
      throw new Error('Geçersiz port');
    }
  } else if (p.target?.kind === 'spooler') {
    const name = p.target.printerName;
    if (!name) throw new Error('Yazıcı seçilmedi');
    // The name is handed to `lp` / `powershell.exe` as an argv entry, never
    // through a shell — but control characters and absurd lengths have no
    // legitimate use here and would only ever be someone probing the edge.
    // Spaces stay legal: "EPSON TM-T20III Receipt" is what a real driver installs.
    if (typeof name !== 'string' || name.length > 200 || hasControlChars(name)) {
      throw new Error('Geçersiz yazıcı adı');
    }
  } else {
    throw new Error('Geçersiz yazıcı türü');
  }
  // Hedef yalnız bilinen alanlarla yeniden kurulur: `mac` pencereden gelmez, ajan öğrenir
  // (bkz. Agent.carryMac) — eski bir adresin MAC'i yeni adrese yapışmasın.
  const target: PrinterConfig['target'] =
    p.target.kind === 'network'
      ? { kind: 'network', host: p.target.host, port: p.target.port }
      : { kind: 'spooler', printerName: p.target.printerName };
  return {
    target,
    codepage: typeof p.codepage === 'string' ? p.codepage : 'CP857',
    ...(isTextTableSetting(p.textTable) ? { textTable: p.textTable } : {}),
    width: ([32, 42, 48] as const).includes(p.width) ? p.width : 42,
    cut: p.cut !== false,
  };
}

/**
 * Yazarkasa adresi.
 *
 * ÖZEL AĞ KISITI BURADA DA VAR, sürücüde de: bu katman kullanıcı girdisini
 * reddedip anlaşılır bir mesaj verir, sürücüdeki kontrol ise onu atlayan her
 * çağrı yolu için son savunmadır. Aynı kuralı iki yerde tutmak, birini
 * kaldırmanın diğerini de kaldırmasını engeller.
 */
/** Serbest yazımı numaraya indirger: "123 456 78 90" → "1234567890". */
function digitsOnly(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\D/g, '').slice(0, 11) : '';
}

function assertOkc(value: unknown): OkcConfig {
  const c = value as OkcConfig;
  if (!c || typeof c !== 'object') throw new Error('Geçersiz yazarkasa ayarı');

  const host = String(c.host ?? '').trim();
  if (!host) throw new Error('Yazarkasa adresi girin');
  if (!isPrivateHost(host)) throw new Error('Adres yerel ağda olmalı (ör. 192.168.1.50)');

  const label = typeof c.label === 'string' ? c.label.trim().slice(0, 60) : '';

  /**
   * T300 (GMP-3): IP + port + SİCİL. PC Link'in kimlik başlıkları (VKN,
   * donanım kimliği, parmak izi) bu dilde yok — saklanmıyor ki sonra yanlış
   * yola sızmasın. Adres yalnızca IPv4: yardımcı program ad çözümlemiyor.
   */
  if (c.protocol === 'gmp3') {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) throw new Error('T300 için IP adresi girin (ör. 192.168.1.50)');
    const gmp3Port = c.port ?? GMP3_DEFAULT_PORT;
    if (!Number.isInteger(gmp3Port) || gmp3Port < 1 || gmp3Port > 65535) throw new Error('Geçersiz port');
    const serialNo = typeof c.serialNo === 'string' ? c.serialNo.replace(/\s/g, '').toUpperCase() : '';
    if (!GMP3_SERIAL_PATTERN.test(serialNo)) {
      throw new Error('T300 için sicil numarası gerekli (cihazın etiketinde, 6–12 harf/rakam)');
    }
    return { protocol: 'gmp3', host, port: gmp3Port, ...(label ? { label } : {}), serialNo };
  }

  const port = c.port ?? PCLINK_DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Geçersiz port');

  const text = (value: unknown): string =>
    typeof value === 'string' ? value.trim().slice(0, 64) : '';
  /**
   * `X-SoftwareId` VKN'DİR — burada biçimi sınanıyor.
   *
   * Cihaz bu başlıkta kurulumda kendisine yazılan vergi numarasını bekliyor;
   * serbest bir metin kabul edilirse hata sahada, "yazarkasa çalışmıyor"
   * kılığında görünür. On/on bir hane kuralı bir tercih değil, VKN ve TCKN'nin
   * kendi uzunluğu.
   *
   * Rakam dışı karakterler ATILIR, reddedilmez: numarayı "123 456 7890" diye
   * yazan kurulumcu doğru numarayı yazmıştır.
   */
  const softwareId = digitsOnly(c.softwareId);
  if (softwareId && !/^\d{10,11}$/.test(softwareId)) {
    throw new Error('Yazılım kimliği 10 haneli VKN ya da 11 haneli TCKN olmalı');
  }
  const serialNo = text(c.serialNo);

  /**
   * `X-HardwareId` — cihazın etiketindeki Remark kodu.
   *
   * NORMALLEŞTİRİLMEZ: cihazda kayıtlı bir değerle karşılaştırılıyor ve
   * kırpmak, uzatmak ya da karakter ayıklamak eşleşmeyi garanti bozar. Tek
   * kontrol cihazın kendi söylediği aralık — o aralığın dışındaki bir değer
   * zaten reddedilecek, hatayı burada söylemek sahada aramaktan ucuz.
   */
  const hardwareId = text(c.hardwareId);
  if (hardwareId && (hardwareId.length < 8 || hardwareId.length > 20)) {
    throw new Error('Cihaz kimliği 8–20 karakter olmalı (cihazın etiketindeki Remark kodu)');
  }

  return {
    host,
    port,
    ...(label ? { label } : {}),
    // Kimlik başlıkları CİHAZDA KAYITLI değerlerle karşılaştırılıyor: hiçbiri
    // bizim seçtiğimiz bir etiket değil ve hiçbiri normalleştirilmiyor.
    // Kırpmak ya da uzatmak, eşleşmesi gereken bir değeri bozmaktır.
    ...(softwareId ? { softwareId } : {}),
    // ELLE DE GİRİLEBİLİR, yalnızca cihazdan öğrenilmez. Öğrenme
    // `GET /v1/settings`'e bağlı ve o çağrının kendisi de kimlik başlıkları
    // istiyor; başarısız olduğunda `X-SerialNo` hiç gitmiyor ve cihaz satışı
    // "sicil doğrulanamadı" ile reddediyor. Kurulumcunun elinde numara varsa
    // (markadan, cihazın etiketinden) o kısır döngüyü kırabilmeli.
    ...(serialNo ? { serialNo } : {}),
    ...(hardwareId ? { hardwareId } : {}),
    // Parmak izi KULLANICIDAN GELMEZ: cihazdan öğrenilir. Dışarıdan kabul
    // etmek, sabitlemenin anlamını ortadan kaldırırdı.
    ...(c.fingerprint && typeof c.fingerprint === 'string' ? { fingerprint: c.fingerprint } : {}),
  };
}

export function registerIpc(
  agent: Agent,
  getWindow: () => BrowserWindow | null,
  customerWindow: CustomerWindow,
): void {
  ipcMain.handle('status:get', () => agent.status());

  ipcMain.handle('pair', (_e, code: unknown) =>
    guard(async () => {
      if (typeof code !== 'string') throw new Error('Geçersiz kod');
      await agent.pairWithCode(code);
      return agent.status();
    }),
  );

  /** No id = remove every printer (the "kafe bağlantısını kaldır" button). */
  ipcMain.handle('unpair', (_e, deviceId: unknown) =>
    guard(() => {
      agent.unpair(deviceId === undefined || deviceId === null ? undefined : assertDeviceId(deviceId));
      return agent.status();
    }),
  );

  ipcMain.handle('pairings:setPrinter', (_e, deviceId: unknown, printer: unknown) =>
    guard(() => {
      agent.setPairingPrinter(assertDeviceId(deviceId), printer === null ? undefined : assertPrinter(printer));
      return agent.status();
    }),
  );

  ipcMain.handle('pairings:test', (_e, deviceId: unknown) =>
    guard(async () => {
      await agent.testPairingPrint(assertDeviceId(deviceId));
      return true;
    }),
  );

  ipcMain.handle('printers:list', () => guard(() => listPrinters()));
  ipcMain.handle('printers:scan', () => guard(() => scanNetworkPrinters()));
  ipcMain.handle('printers:usb-hints', () => guard(() => listUnqueuedUsbPrinters()));

  ipcMain.handle('printers:set', (_e, station: unknown, printer: unknown) =>
    guard(() => {
      agent.setPrinter(assertStation(station), printer === null ? undefined : assertPrinter(printer));
      return agent.status();
    }),
  );

  ipcMain.handle('printers:test', (_e, station: unknown) =>
    guard(async () => {
      await agent.testPrint(assertStation(station));
      return true;
    }),
  );

  ipcMain.handle('printers:probe', () => guard(async () => { await agent.refreshPrinterHealth(); return agent.status(); }));

  // --- yazarkasa (ÖKC) ----------------------------------------------------

  ipcMain.handle('okc:set', (_e, config: unknown) =>
    guard(async () => {
      // `null` = cihazı kaldır. Kaldırmak bir hata değil, geçerli bir karar:
      // ÖKC'siz çalışan kafeler var.
      const next = config === null ? undefined : assertOkc(config);
      // Var olan parmak izi korunur — adres aynı kaldıysa cihaz da aynıdır ve
      // kullanıcı ayar ekranını her açtığında sabitlemeyi sıfırlamak, korumayı
      // hiç yapmamakla aynı şey olurdu.
      const current = agent.okc.getConfig();
      // Aynı protokol şartı: S1'in parmak izi ve donanım kimliği T300 ayarına
      // taşınmasın (aynı IP'yle cihaz değiştirmek mümkün).
      if (next && current && current.host === next.host && protocolOf(current) === protocolOf(next)) {
        if (current.fingerprint) next.fingerprint = current.fingerprint;
        // FORMDA BOŞ BIRAKILDIYSA öğrenilen sicil korunur. Kullanıcı bir
        // numara yazdıysa onunki kazanır: cihazdan okunan değer yanlışsa
        // düzeltebilmeli, doğruysa zaten aynısını yazacak.
        if (current.serialNo && !next.serialNo) next.serialNo = current.serialNo;
        /**
         * FORMDA BOŞ BIRAKILDIYSA keşfin bulduğu kimlik korunur — sicil
         * numarasıyla aynı kural.
         *
         * Kullanıcı bir değer yazdıysa ONUNKİ kazanıyor: cihazın etiketindeki
         * Remark kodunu okuyan kişi, keşfin bulduğundan daha iyi biliyor. Ters
         * sıra, girilen değeri sessizce yok saymak olurdu.
         */
        if (current.hardwareId && !next.hardwareId) next.hardwareId = current.hardwareId;
      }
      agent.setOkc(next);
      await agent.okc.refreshHealth();
      return agent.status();
    }),
  );

  ipcMain.handle('okc:test', () => guard(() => agent.okc.refreshHealth()));

  /**
   * Kimlik keşfi — `X-HardwareId`'yi cihaza sorarak bulur.
   *
   * `extra`: kurulumcunun bildiği ama ajanın bilemeyeceği aday (VKN değişmiş
   * bir kurulumda ESKİ numara gibi). Kalıcı ayara yazılmıyor; yalnızca
   * denenecek listeye giriyor.
   */
  ipcMain.handle('okc:discover', (_e, extra: unknown) =>
    guard(() =>
      agent.okc.discoverIdentity(
        typeof extra === 'string' && extra.trim() ? [extra.trim()] : [],
      ),
    ),
  );

  /**
   * BU BİLGİSAYARIN MAC ADRESLERİ — kutunun içindeki düğme bunu çağırıyor.
   *
   * `X-HardwareId`'nin ne olduğu Hugin'in PC Link dokümanında yazıyor: her
   * endpointteki örnek `AB:12:3F:14:EE` ve TSM bölümü "PC Donanım ve cihaz
   * arasındaki eşleşme (X-Hardwareid ile)" diyor. Yani CİHAZIN değil, bu
   * bilgisayarın kimliği — ve onu kurulumcuya `ipconfig /all` çıktısından
   * okutmanın hiçbir gerekçesi yok: makinede zaten duruyor.
   *
   * Keşif bunları zaten sırayla deniyor; bu uç, kutuyu ELLE doldurmak
   * isteyene aynı listeyi veriyor. Cihaz kapalı ya da ulaşılamazken de
   * çalışıyor — keşifin çalışamadığı tek an.
   */
  ipcMain.handle('okc:localIds', () => guard(() => Promise.resolve(localMacAddresses())));

  /**
   * TANILAMA — cihaza hangi kimliği istediğini SORAR, tahmin etmez.
   *
   * Keşif bir değer arıyor; bu, başlık kombinasyonunu ölçüyor. Hiçbir adayın
   * kabul edilmediği kurulumlarda geriye kalan tek soru bu ve cevabı yalnızca
   * cihaz verebiliyor.
   *
   * İki uç da salt okunur: belge açmıyor, ödeme almıyor, gün kapatmıyor.
   */
  ipcMain.handle('okc:diagnose', () => guard(() => agent.okc.diagnose()));

  // --- ödeme köprüsü ------------------------------------------------------

  ipcMain.handle('bridge:pair', (_e, code: unknown) =>
    guard(async () => {
      if (typeof code !== 'string') throw new Error('Geçersiz kod');
      await agent.pairBridgeWithCode(code);
      return agent.status();
    }),
  );

  ipcMain.handle('bridge:unpair', () =>
    guard(() => {
      agent.unpairBridge();
      return agent.status();
    }),
  );

  // --- elle internetsiz kip (§17) ------------------------------------------
  // PIN yalnız buluta gider (doğrulama orada); burada biçim denetlenir, saklanmaz, loglanmaz.

  ipcMain.handle('offline:manual', (_e, on: unknown, pin: unknown) =>
    guard(() => {
      if (typeof on !== 'boolean') throw new Error('Geçersiz istek');
      if (typeof pin !== 'string' || !/^\d{4,8}$/.test(pin)) throw new Error('PIN 4–8 rakam olmalı');
      return agent.offlineManual(on, pin);
    }),
  );

  ipcMain.handle('offline:upload', () => guard(() => agent.offlineUpload()));

  ipcMain.handle('okc:retry', () => guard(() => agent.retryPendingSale()));

  ipcMain.handle('okc:cancel', () => guard(() => agent.okc.cancelPending()));

  ipcMain.handle('settings:autostart', (_e, enabled: unknown) =>
    guard(() => { agent.setAutostartEnabled(Boolean(enabled)); return agent.status(); }),
  );

  ipcMain.handle('settings:deviceName', (_e, name: unknown) =>
    guard(() => { agent.setDeviceName(String(name ?? '')); return agent.status(); }),
  );

  // Returns the status it starts from, so a click always paints something —
  // the later phases arrive on the 'update' channel.
  // ── Müşteri ekranı izinleri (bkz. customer-display.ts) ──────────────────
  // Köken sunucudan, eşleşmiş herhangi bir yazıcının kimliğiyle sorulur: bütün
  // eşleşmeler aynı sunucuya ait. Renderer hiçbir değer göndermez.
  const posOrigin = (): Promise<string | null> => resolvePosOrigin(agent.config);

  // Monitör seçimi ve deneme açılışı (bkz. customer-window.ts).
  ipcMain.handle('customerDisplay:displays', () => guard(() => customerWindow.displays()));
  ipcMain.handle('customerDisplay:select', (_e, id: unknown) =>
    guard(() => {
      if (typeof id !== 'number') throw new Error('Geçersiz ekran');
      customerWindow.select(id);
      return customerWindow.displays();
    }),
  );
  ipcMain.handle('customerDisplay:identify', () => guard(() => { customerWindow.identify(); return true; }));
  ipcMain.handle('customerDisplay:openTest', () => guard(() => customerWindow.open()));
  ipcMain.handle('customerDisplay:status', () =>
    guard(async () => customerDisplayStatus(await posOrigin(), agent.config.dataDir())),
  );
  ipcMain.handle('customerDisplay:grant', () =>
    guard(async () => {
      const origin = await posOrigin();
      if (!origin) throw new Error('Sunucuya ulaşılamadı. İnternet bağlantısını kontrol edip tekrar deneyin.');
      await grantCustomerDisplay(origin, agent.config.dataDir());
      return customerDisplayStatus(origin, agent.config.dataDir());
    }),
  );
  ipcMain.handle('customerDisplay:revoke', () =>
    guard(async () => {
      await revokeCustomerDisplay(agent.config.dataDir());
      return customerDisplayStatus(await posOrigin(), agent.config.dataDir());
    }),
  );

  ipcMain.handle('app:checkUpdates', () => guard(() => checkForUpdatesNow()));
  ipcMain.handle('app:updateStatus', () => guard(() => updateStatus()));
  ipcMain.handle('app:installUpdate', () => guard(() => { installUpdateNow(); return true; }));
  ipcMain.handle('app:openLog', () => guard(() => shell.openPath(log.path())));
  ipcMain.handle('app:openLogFolder', () => guard(() => { shell.showItemInFolder(log.path()); return true; }));
  ipcMain.handle('app:env', () => envConfig());
  ipcMain.handle('app:hide', () => { getWindow()?.hide(); });

  ipcMain.handle('logs:get', () => log.entries());
  ipcMain.handle('logs:clear', () => guard(() => { log.clear(); return true; }));
}

/**
 * Streams new log lines to the settings window. Batched on a short timer so a burst
 * (a reconnect storm, a soak test) can't flood the renderer with IPC messages.
 */
export function streamLogsToWindow(getWindow: () => BrowserWindow | null): () => void {
  let pending: LogEntry[] = [];
  let timer: NodeJS.Timeout | null = null;

  const flush = (): void => {
    timer = null;
    const batch = pending;
    pending = [];
    const win = getWindow();
    if (batch.length && win && !win.isDestroyed()) win.webContents.send('logs', batch);
  };

  return log.subscribe((entry) => {
    pending.push(entry);
    if (pending.length > 200) pending.splice(0, pending.length - 200);
    if (!timer) timer = setTimeout(flush, 150);
  });
}
