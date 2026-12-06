import { contextBridge, ipcRenderer } from 'electron';
import type {
  LogEntry,
  OkcConfig,
  OkcHealth,
  OkcIdentityProbe,
  OkcSaleResult,
  PrinterConfig,
  StatusSnapshot,
  Station,
  UpdateStatus,
} from '../shared/types';

/** The only surface the renderer gets — no Node, no ipcRenderer passthrough. */
const api = {
  getStatus: (): Promise<StatusSnapshot> => ipcRenderer.invoke('status:get'),
  onStatus: (cb: (status: StatusSnapshot) => void): void => {
    ipcRenderer.on('status', (_e, status: StatusSnapshot) => cb(status));
  },
  /** Carries the name of the printer whose pairing was revoked. */
  onUnauthorized: (cb: (printerName?: string) => void): void => {
    ipcRenderer.on('unauthorized', (_e, printerName?: string) => cb(printerName));
  },
  pair: (code: string) => ipcRenderer.invoke('pair', code),
  /** No id → remove every printer pairing. */
  unpair: (deviceId?: string) => ipcRenderer.invoke('unpair', deviceId ?? null),
  setPairingPrinter: (deviceId: string, printer: PrinterConfig | null) =>
    ipcRenderer.invoke('pairings:setPrinter', deviceId, printer),
  testPairingPrint: (deviceId: string) => ipcRenderer.invoke('pairings:test', deviceId),
  listPrinters: () => ipcRenderer.invoke('printers:list'),
  scanNetwork: () => ipcRenderer.invoke('printers:scan'),
  usbPrinterHints: () => ipcRenderer.invoke('printers:usb-hints'),
  setPrinter: (station: Station, printer: PrinterConfig | null) =>
    ipcRenderer.invoke('printers:set', station, printer),
  testPrint: (station: Station) => ipcRenderer.invoke('printers:test', station),
  probe: () => ipcRenderer.invoke('printers:probe'),
  setOkc: (config: OkcConfig | null) => ipcRenderer.invoke('okc:set', config),
  testOkc: (): Promise<{ ok: true; data: OkcHealth } | { ok: false; error: string }> =>
    ipcRenderer.invoke('okc:test'),
  retryOkc: (): Promise<{ ok: true; data: OkcSaleResult | null } | { ok: false; error: string }> =>
    ipcRenderer.invoke('okc:retry'),
  cancelOkc: () => ipcRenderer.invoke('okc:cancel'),
  discoverOkcIdentity: (
    extra?: string,
  ): Promise<{ ok: true; data: OkcIdentityProbe } | { ok: false; error: string }> =>
    ipcRenderer.invoke('okc:discover', extra ?? ''),
  /**
   * Bu bilgisayarın MAC adresleri — `X-HardwareId` kutusundaki düğme için.
   *
   * Cihaza hiç dokunmuyor: makinenin kendi ağ arayüzlerini okuyor. Cihaz
   * kapalıyken de çalışması bilerek — keşifin çalışamadığı, kurulumun da tam
   * olarak tıkandığı an orası.
   */
  localHardwareIds: (): Promise<
    { ok: true; data: { value: string; bare: string; iface: string }[] } | { ok: false; error: string }
  > => ipcRenderer.invoke('okc:localIds'),
  /** Cihaza "hangi kimliği kabul ediyorsun" diye sorar. Salt okunur. */
  diagnoseOkc: () => ipcRenderer.invoke('okc:diagnose'),
  pairBridge: (code: string) => ipcRenderer.invoke('bridge:pair', code),
  /** Elle internetsiz kip: aç/kapat (Sahip/Müdür PIN'i, bulut doğrular) ve "Şimdi yükle". */
  offlineManual: (on: boolean, pin: string) => ipcRenderer.invoke('offline:manual', on, pin),
  offlineUpload: () => ipcRenderer.invoke('offline:upload'),
  unpairBridge: () => ipcRenderer.invoke('bridge:unpair'),
  /** Müşteri ekranı tarayıcı izinleri: durum (sessiz), ver / kaldır (bir kez Windows onayı). */
  customerDisplayStatus: () => ipcRenderer.invoke('customerDisplay:status'),
  grantCustomerDisplay: () => ipcRenderer.invoke('customerDisplay:grant'),
  revokeCustomerDisplay: () => ipcRenderer.invoke('customerDisplay:revoke'),
  customerDisplays: () => ipcRenderer.invoke('customerDisplay:displays'),
  selectCustomerDisplay: (id: number) => ipcRenderer.invoke('customerDisplay:select', id),
  identifyDisplays: () => ipcRenderer.invoke('customerDisplay:identify'),
  openCustomerDisplayTest: () => ipcRenderer.invoke('customerDisplay:openTest'),
  setAutostart: (enabled: boolean) => ipcRenderer.invoke('settings:autostart', enabled),
  setDeviceName: (name: string) => ipcRenderer.invoke('settings:deviceName', name),
  checkUpdates: () => ipcRenderer.invoke('app:checkUpdates'),
  getUpdateStatus: () => ipcRenderer.invoke('app:updateStatus'),
  installUpdate: () => ipcRenderer.invoke('app:installUpdate'),
  onUpdate: (cb: (status: UpdateStatus) => void): void => {
    ipcRenderer.on('update', (_e, status: UpdateStatus) => cb(status));
  },
  openLog: () => ipcRenderer.invoke('app:openLog'),
  openLogFolder: () => ipcRenderer.invoke('app:openLogFolder'),
  hide: () => ipcRenderer.invoke('app:hide'),
  getLogs: (): Promise<LogEntry[]> => ipcRenderer.invoke('logs:get'),
  clearLogs: () => ipcRenderer.invoke('logs:clear'),
  onLogs: (cb: (entries: LogEntry[]) => void): void => {
    ipcRenderer.on('logs', (_e, entries: LogEntry[]) => cb(entries));
  },
};

contextBridge.exposeInMainWorld('agent', api);

export type AgentApi = typeof api;
