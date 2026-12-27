/**
 * KOPYA — kaynak: ari-adisyon-backend/packages/types/src/offline-vectors.ts.
 * Elle değiştirme; `node scripts/sync-offline-protocol.mjs <backend yolu>` ile yenile.
 * Sözleşme `tests/offline-protocol.test.mjs` içindeki sabit vektörlerle kilitli.
 */
import type { PackageFeeSettings, PackageFeeTargetLine } from './package-fee';

/**
 * Çevrimdışı protokolün SABİT test vektörleri. Sunucu (`offline-keys.spec.ts`),
 * ajan, kasa ve mobil kendi kripto kütüphaneleriyle bu girdilerden bu çıktıları
 * üretmek ZORUNDA — biri değişirse hepsinin testi kırılır. Elle değiştirilmez;
 * tarif değişirse yeniden üretilir ve dört taraf birlikte güncellenir.
 */
export const OFFLINE_TEST_VECTORS = {
  rootSecret: 'test-offline-root-secret-0123456789abcdef',
  tenantId: 'tenant-1',
  branchId: 'branch-1',
  keyVersion: 3,
  hubKey: '_rRg97_I6dH5LcGmFJKagxVUnsviPAPEpC-Bp5myBDQ',
  /** Kesintide PIN girişi (06.12.2026): bilet ve PIN doğrulayıcı anahtarları. */
  ticketKey: 'jZF0HXY1r1zRa-BZKJgsSMvgfcIRIbA1SMU_EchIYtU',
  pinKey: 'ENQq9Kb1buMBenQSIEoUZWXl92IBqtxKOx9k6YSm7go',
  pin: '4826',
  /** `pinVerifier(pinKey, tenantId, branchId, pin)` */
  pinVerifier: '_VanRpUVdnyvp7nRhXMhir2AkOP7-klMOdJJfJr7wIY',
  claims: {
    v: 1,
    gid: '00112233445566778899aabbccddeeff',
    tid: 'tenant-1',
    bid: 'branch-1',
    uid: '0190a0b0-0000-7000-8000-000000000001',
    name: 'Ayşe Y.',
    perms: ['order:create', 'payment:collect'],
    kv: 3,
    iat: 1760400000,
    exp: 1760486400,
  },
  token:
    'eyJ2IjoxLCJnaWQiOiIwMDExMjIzMzQ0NTU2Njc3ODg5OWFhYmJjY2RkZWVmZiIsInRpZCI6InRlbmFudC0xIiwiYmlkIjoiYnJhbmNoLTEiLCJ1aWQiOiIwMTkwYTBiMC0wMDAwLTcwMDAtODAwMC0wMDAwMDAwMDAwMDEiLCJuYW1lIjoiQXnFn2UgWS4iLCJwZXJtcyI6WyJvcmRlcjpjcmVhdGUiLCJwYXltZW50OmNvbGxlY3QiXSwia3YiOjMsImlhdCI6MTc2MDQwMDAwMCwiZXhwIjoxNzYwNDg2NDAwfQ.PgvbGM4v6-VlRfhidQ--D2wpx-6ElZH9udm5PmXr_vE',
  secret: 'lMPd_l0xQN9FdNG_FiVrKweNI2U04QCcrfHqFVBqcpU',
  op: {
    opId: '0190a0b0-0000-7000-8000-0000000000aa',
    at: '2026-10-14T10:00:00.000Z',
    by: '0190a0b0-0000-7000-8000-000000000001',
    kind: 'OPEN_TABLE',
    orderRef: 'local:0190a0b0-0000-7000-8000-0000000000bb',
    tableId: '0190a0b0-0000-7000-8000-0000000000cc',
    guestCount: 2,
  },
  canonicalOp:
    '{"at":"2026-10-14T10:00:00.000Z","by":"0190a0b0-0000-7000-8000-000000000001","guestCount":2,"kind":"OPEN_TABLE","opId":"0190a0b0-0000-7000-8000-0000000000aa","orderRef":"local:0190a0b0-0000-7000-8000-0000000000bb","tableId":"0190a0b0-0000-7000-8000-0000000000cc"}',
  mac: '8z1hfcv6xFW3RGlPLe5t-ewZGzNgXZWgXEu9ffr_3q4',
  envelope: {
    method: 'POST',
    path: '/v1/ops',
    t: 1760436000000,
    nonceHex: '000102030405060708090a0b',
    /** Düz metin: `JSON.stringify({ ops: [op] })` (alan sırası `op` ile aynı). */
    c: 'kEE0jm7PO3HPmYBA7WiXy_RZFMlqsn8heh4O64vi7Bu_c2lz7E4Gt0mW3eVpiNRtuQnZvKuppK0K98H9pLsyDx_8nLJd9-ca1nhyly01Dld7ODCGTxHTSt-xSXQ1jR9iAmFOUsB4VW3lTPhYi9xybd9DQlktVElCf2GQDFLYAXieaRATSRTmi4b9dQBGG5fP-Rx0I8O2TgdS0siNEvxO6rq9vja6X_UjKsptc8Bad8kqMM7glPWSm8kZK3fuK3zK85VsLNBJNZgI84q20N6S8qBtiNKavlLVgUnxoTZJNURKzCxHI4mIF1eIHVvT9G9_JrLoO1jIFM2YD31t8q6nah6aVpyZhp_jYBbNCJ0pOQrsKH7jE4MHxvFw3tki5hHx0Q',
  },
} as const;

// ── Paket ücreti (`packageFeeTarget`) ortak vektörleri ──────────────────────

const feeOption = (
  id: string,
  mode: 'ORDER' | 'ITEM',
  amount: string,
  freeAbove: string | null = null,
) => ({ id, label: 'Teslimat ücreti', amount, vatPercent: 1000, mode, freeAbove });

const FEE_SETTINGS: PackageFeeSettings = {
  enabled: true,
  options: [
    feeOption('pkt', 'ORDER', '20.00'),
    feeOption('pkt100', 'ORDER', '20.00', '100.00'),
    feeOption('adet', 'ITEM', '5.00'),
  ],
  defaults: { counter: 'pkt', delivery: null },
};

const L = (qty: number, unitPrice: string, extra: Partial<PackageFeeTargetLine> = {}): PackageFeeTargetLine => ({
  qty,
  unitPrice,
  fee: false,
  cancelled: false,
  ...extra,
});

export interface PackageFeeVector {
  name: string;
  settings: PackageFeeSettings;
  on: boolean;
  optionId: string | null;
  lines: PackageFeeTargetLine[];
  paidQty: number;
  expect: { optionId: string | null; wanted: number; qty: number };
}

/**
 * `packageFeeTarget` sabit vektörleri. API (`offline-lines.spec.ts`) ve ajan
 * (`offline-protocol.test.mjs`) aynı girdiden aynı adedi üretmek ZORUNDA:
 * çevrimdışı satışın ücreti merkezde ve aktarımda aynı olsun.
 */
export const PACKAGE_FEE_VECTORS: PackageFeeVector[] = [
  { name: 'ORDER modu: sipariş başına bir', settings: FEE_SETTINGS, on: true, optionId: 'pkt', lines: [L(2, '50.00'), L(1, '30.00')], paidQty: 0, expect: { optionId: 'pkt', wanted: 1, qty: 1 } },
  { name: 'ITEM modu: ürün adetlerinin toplamı', settings: FEE_SETTINGS, on: true, optionId: 'adet', lines: [L(2, '50.00'), L(3, '30.00')], paidQty: 0, expect: { optionId: 'adet', wanted: 5, qty: 5 } },
  {
    name: 'ITEM modu: set menü menü başına bir',
    settings: FEE_SETTINGS,
    on: true,
    optionId: 'adet',
    lines: [L(2, '40.00', { setMenuId: 'm1' }), L(2, '60.00', { setMenuId: 'm1' }), L(1, '10.00')],
    paidQty: 0,
    expect: { optionId: 'adet', wanted: 3, qty: 3 },
  },
  { name: 'eşik: tam eşikte ücret yok (>=)', settings: FEE_SETTINGS, on: true, optionId: 'pkt100', lines: [L(1, '100.00')], paidQty: 0, expect: { optionId: 'pkt100', wanted: 0, qty: 0 } },
  { name: 'eşik: bir kuruş altında ücret var', settings: FEE_SETTINGS, on: true, optionId: 'pkt100', lines: [L(1, '99.99')], paidQty: 0, expect: { optionId: 'pkt100', wanted: 1, qty: 1 } },
  {
    name: 'ikramlı satır eşik brütüne dahil (ikram ücreti düşürmez)',
    settings: FEE_SETTINGS,
    on: true,
    optionId: 'pkt100',
    lines: [L(1, '60.00'), L(1, '40.00', { comped: true })],
    paidQty: 0,
    expect: { optionId: 'pkt100', wanted: 0, qty: 0 },
  },
  {
    name: 'iptalli satır hiç sayılmaz',
    settings: FEE_SETTINGS,
    on: true,
    optionId: 'pkt100',
    lines: [L(1, '100.00', { cancelled: true }), L(1, '30.00')],
    paidQty: 0,
    expect: { optionId: 'pkt100', wanted: 1, qty: 1 },
  },
  { name: 'ürün kalmadı: ücret 0', settings: FEE_SETTINGS, on: true, optionId: 'pkt', lines: [L(1, '30.00', { cancelled: true })], paidQty: 0, expect: { optionId: 'pkt', wanted: 0, qty: 0 } },
  { name: 'ücret satırının kendisi sayılmaz', settings: FEE_SETTINGS, on: true, optionId: 'adet', lines: [L(2, '50.00'), L(2, '5.00', { fee: true })], paidQty: 0, expect: { optionId: 'adet', wanted: 2, qty: 2 } },
  { name: 'ödenmiş adet tabanı: ücret düşse de satır ödenenin altına inmez', settings: FEE_SETTINGS, on: true, optionId: 'adet', lines: [L(1, '50.00')], paidQty: 3, expect: { optionId: 'adet', wanted: 1, qty: 3 } },
  { name: 'ödenmiş adet tabanı: ürün kalmasa da', settings: FEE_SETTINGS, on: true, optionId: 'pkt', lines: [], paidQty: 1, expect: { optionId: 'pkt', wanted: 0, qty: 1 } },
  {
    name: 'eski boş seçenek kimliği: "default" seçeneğine bağlanır',
    settings: { enabled: true, options: [feeOption('default', 'ORDER', '15.00'), feeOption('pkt', 'ORDER', '20.00')], defaults: { counter: 'pkt', delivery: null } },
    on: true,
    optionId: null,
    lines: [L(1, '50.00')],
    paidQty: 0,
    expect: { optionId: 'default', wanted: 1, qty: 1 },
  },
  { name: 'eski boş seçenek kimliği: "default" yoksa ilk seçenek', settings: FEE_SETTINGS, on: true, optionId: null, lines: [L(1, '50.00')], paidQty: 0, expect: { optionId: 'pkt', wanted: 1, qty: 1 } },
  { name: 'ayarda olmayan seçenek: ücret yok', settings: FEE_SETTINGS, on: true, optionId: 'yok', lines: [L(1, '50.00')], paidQty: 0, expect: { optionId: null, wanted: 0, qty: 0 } },
  { name: 'kapalı ayar: ücret yok', settings: { ...FEE_SETTINGS, enabled: false }, on: true, optionId: 'pkt', lines: [L(1, '50.00')], paidQty: 0, expect: { optionId: null, wanted: 0, qty: 0 } },
  { name: 'adisyonun anahtarı kapalı: ücret yok', settings: FEE_SETTINGS, on: false, optionId: 'pkt', lines: [L(1, '50.00')], paidQty: 0, expect: { optionId: null, wanted: 0, qty: 0 } },
];
