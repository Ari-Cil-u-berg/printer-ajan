/**
 * Mirrors the backend's `Station` enum — a value it can send that we cannot
 * route would sit DISPATCHED and be redelivered forever.
 *
 * THE LIST IS THE DEFINITION, and the type is derived from it, because the two
 * drifting apart is not hypothetical: 0.1.2 typed three stations while the job
 * guard accepted two, so every cashier receipt was dropped as "malformed job
 * payload" and the queue's pump loop would not have resumed one anyway. Adding
 * a station means editing this array; nothing else keeps its own copy.
 *
 * The renderer declares its own because it is a plain script with no module
 * loader — see src/renderer/index.ts.
 */
export const STATIONS = ['BAR', 'KITCHEN', 'CASHIER'] as const;

export type Station = (typeof STATIONS)[number];

export function isStation(value: unknown): value is Station {
  return typeof value === 'string' && (STATIONS as readonly string[]).includes(value);
}

export type AppEnv = 'development' | 'staging' | 'production';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** One line of the in-app log viewer. `id` is monotonic per process. */
export interface LogEntry {
  id: number;
  at: string; // ISO
  level: LogLevel;
  message: string;
}

export type ConnectionState = 'OFFLINE' | 'CONNECTING' | 'CONNECTED' | 'UNPAIRED';

/** Named ESC/POS code pages. Value = argument to `ESC t n`. */
export const CODEPAGES: Record<string, number> = {
  // Epson TM-series character code tables.
  CP437: 0,
  CP850: 2,
  CP857: 13, // Turkish — default
  CP858: 19,
  ISO8859_9: 47,
  CP1254: 48,
};

export type CodepageName = keyof typeof CODEPAGES;

/** iconv-lite encoding name for each code page. */
export const CODEPAGE_ENCODING: Record<string, string> = {
  CP437: 'cp437',
  CP850: 'cp850',
  CP857: 'cp857',
  CP858: 'cp858',
  ISO8859_9: 'iso-8859-9',
  CP1254: 'win1254',
};

/**
 * One character table a printer can be switched to for the Turkish letters in
 * SERVER-rendered tickets: the `ESC t n` argument and the matching encoding.
 *
 * The number is what differs between printers, not the table: the POS-80s in
 * the field have WPC1254 at 91 and PC857 somewhere broken, the Xprinter
 * XP-Q90C has no 91 at all and prints PC857 at 13, and the Xprinter/Sunlux
 * printers with firmware 7.001CROG have no WPC1254 at all — their only Turkish
 * table is PC857 at 61. No number works everywhere, so the café picks the row
 * that came out right on the test slip.
 */
export interface TextTable {
  n: number;
  /** iconv-lite name, or 'ascii' to fold ç→c instead of encoding. */
  encoding: string;
  /**
   * Send `FS .` (cancel Chinese/Kanji mode) after every `ESC @`. Chinese-made
   * printers (Xprinter, Sunlux…) can power on in double-byte mode, where every
   * byte ≥ 0x80 pairs up into a Chinese character and NO `ESC t` table is ever
   * read — which is how A, B and C can all come out wrong on the same printer.
   * After `ESC @` because that restores the power-on mode.
   */
  cancelKanji?: boolean;
}

/**
 * Untouched: the server's bytes go to the printer exactly as they always have.
 * The default — and what every config saved before `textTable` existed means.
 */
export const SERVER_TABLE = 'SERVER';

/**
 * What the backend's ESC/POS builder emits (`apps/api/src/printing/escpos.builder.ts`,
 * `CODE_PAGE_ID`): `ESC t 91` and Windows-1254 bytes. The agent only rewrites a
 * payload that says exactly this; anything else prints as sent.
 */
export const SERVER_TEXT_TABLE: TextTable = { n: 91, encoding: 'win1254' };

export const TEXT_TABLES: Record<string, TextTable> = {
  PC857_13: { n: 13, encoding: 'cp857' },
  WPC1254_48: { n: 48, encoding: 'win1254' },
  // F, not E: E is RASTER below. Same letter as the POS's own setting.
  PC857_61: { n: 61, encoding: 'cp857' },
  ASCII: { n: 0, encoding: 'ascii' },
  // D1–D3: the same three tables with Chinese mode switched off first.
  FS_WPC1254_91: { n: 91, encoding: 'win1254', cancelKanji: true },
  FS_PC857_13: { n: 13, encoding: 'cp857', cancelKanji: true },
  FS_WPC1254_48: { n: 48, encoding: 'win1254', cancelKanji: true },
};

/**
 * E: no character table at all — the agent draws every line itself and sends
 * it as a `GS v 0` image, so the letters come out right on any printer that
 * can print the logo. Heavier (tens of KB a ticket instead of ~2) and never
 * the default; for printers where no table above works.
 */
export const RASTER_TABLE = 'RASTER';

/** A `textTable` value the agent knows how to apply. */
export function isTextTableSetting(value: unknown): value is string {
  return typeof value === 'string' && (Object.hasOwn(TEXT_TABLES, value) || value === RASTER_TABLE);
}

export type PrinterTarget =
  | {
      kind: 'network';
      host: string;
      port: number;
      /**
       * Yazıcının MAC adresi (`aa:bb:cc:dd:ee:ff`, küçük harf). Ajan kendisi öğrenir
       * (ARP); modem yeniden başlayıp IP değişince yazıcıyı bununla yeniden bulur.
       * Elle girilmez; host/port elle değişince silinir.
       */
      mac?: string;
    }
  | { kind: 'spooler'; printerName: string };

export interface PrinterConfig {
  target: PrinterTarget;
  codepage: string; // key of CODEPAGES
  /**
   * Key of TEXT_TABLES, RASTER_TABLE, or SERVER_TABLE / absent to print server tickets as
   * sent. `codepage` above only ever reached the agent's own slips: the
   * server's bytes re-select their own table after it, so it never changed a
   * real ticket. This is the setting that does.
   */
  textTable?: string;
  /** Characters per line: 42 for 80mm, 32 for 58mm. */
  width: 32 | 42 | 48;
  /** Cut paper after each ticket. */
  cut: boolean;
}

export interface TicketItem {
  qty: number;
  name: string;
  note?: string;
  options?: string[];
  /** Satır tutarı ("200,00") — yalnızca hesap fişinde (BILL). */
  price?: string;
}

export interface TicketModel {
  /** BILL: çevrimdışı hesap fişi (yerel merkez basar; fiyat ve toplamlarla). */
  kind: 'ORDER' | 'REPRINT' | 'CANCELLATION' | 'BILL';
  station: Station;
  orderNo: string;
  tableName?: string;
  waiterName?: string;
  createdAt: string; // ISO
  items: TicketItem[];
  /** Hesap fişinin alt satırları: TOPLAM, İndirim, Ödenen, KALAN. */
  totals?: { label: string; value: string }[];
  /** Türün başlığı yerine basılır (çevrimdışı "*** TAŞINDI ***"). */
  heading?: string;
  footer?: string;
}

/**
 * ETİKET (STICKER) YAZICISI (23.11.2026). Etiket tek çizimdir — ajan kendi içindeki
 * Chromium'da kurar — ve iki yoldan basılır:
 *   DRIVER  → işletim sisteminin sürücüsüne sayfa olarak (sürücüsü kurulu her yazıcı),
 *   TSPL / ZPL / EPL / ESCPOS → aynı çizim 1 bitlik resme çevrilir, yazıcının diliyle
 *   ham bayt olarak (sürücüsüz; ağ yazıcısı ve hız).
 * Bluetooth mini yazıcılar (kapalı protokol) kapsam dışı.
 */
export const LABEL_LANGUAGES = ['DRIVER', 'TSPL', 'ZPL', 'EPL', 'ESCPOS'] as const;
export type LabelLanguage = (typeof LABEL_LANGUAGES)[number];

/** `FIT` (0.3.37): satır etiketin genişliğini doldurur (büyük numara); yüksekliği etiketle sınırlı. */
export const LABEL_TEXT_SIZES = ['S', 'M', 'L', 'XL', 'FIT'] as const;
export type LabelTextSize = (typeof LABEL_TEXT_SIZES)[number];

/** İki sütunlu satırın bir yanı. `FIT` burada yok (iki yan tek satırda). */
export const LABEL_PART_SIZES = ['S', 'M', 'L', 'XL'] as const;
export type LabelPartSize = (typeof LABEL_PART_SIZES)[number];
export interface LabelTextPart {
  text: string;
  size: LabelPartSize;
  bold?: boolean;
}

export const LABEL_ALIGNS = ['left', 'center', 'right'] as const;
export type LabelAlign = (typeof LABEL_ALIGNS)[number];

/** Şablon öğesi — alanları sunucuda ÇÖZÜLMÜŞ, düz metin. Sıra = etiketteki sıra. */
export type LabelElement =
  /** `inverse` (0.3.37): siyah bant üstünde beyaz yazı. */
  | { type: 'text'; text: string; size: LabelTextSize; bold?: boolean; align?: LabelAlign; inverse?: boolean }
  /** İki sütunlu satır (0.3.37): sol yaslı + sağ yaslı, ör. "No 12 | 17:54". */
  | { type: 'row'; left: LabelTextPart; right: LabelTextPart }
  /** QR'ı sunucu üretir (`qrcode`); satır satır '0'/'1' (1 = siyah modül). Ajan SVG çizer. */
  | { type: 'qr'; rows: string[] }
  /**
   * Çizgi barkod (0.3.37): sunucu kodlar (Code 128 / EAN-13), ajana yalnız modül dizisi
   * gelir ('1' = siyah çubuk modülü). `text` altına basılan okunur değer.
   */
  | { type: 'barcode'; bars: string; text?: string }
  /** `data:image/png;base64,…` — sunucunun küçülttüğü işletme logosu. */
  | { type: 'logo'; src: string }
  | { type: 'line' }
  /** Etiketin çevresine çerçeve (0.3.37); sıradan bağımsız, en çok bir tane. */
  | { type: 'frame' };

export interface LabelJob {
  language: LabelLanguage;
  widthMm: number;
  heightMm: number;
  /** Etiketler arası boşluk; 0 = sürekli rulo. */
  gapMm: number;
  dpi: 203 | 300;
  rotate?: 0 | 180;
  /**
   * Siyah/beyaz ters çıkarsa (dilin bit yönü cihazda farklıysa) sunucudaki ayarla
   * düzeltilir — ajan sürümü gerekmeden.
   */
  invert?: boolean;
  /**
   * İnce ayar (0.3.37): içerik okuma yönünde sağa (+X) / aşağı (+Y) kaydırılır, mm.
   * Yazıcı etiketi biraz kaydırıyorsa (kâğıt kılavuzu, sensör) hizalama etiketiyle bulunur.
   */
  shiftXmm?: number;
  shiftYmm?: number;
  /**
   * Yazıcıyı ruloya tanıt (0.3.37): basmaz, kâğıdı sensörden geçirip etiket ve boşluk
   * ölçüsünü yazıcıya buldurur (TSPL `GAPDETECT`). Yalnız TSPL; `elements` boş.
   */
  calibrate?: boolean;
  elements: LabelElement[];
}

export interface PrintJob {
  jobId: string;
  station: Station;
  copies: number;
  escpos?: string; // base64 pre-rendered bytes (preferred)
  content?: TicketModel; // structured fallback
  /** Etiket işi — `escpos`/`content` yerine. Bkz. `LabelJob`. */
  label?: LabelJob;
  codepage?: string; // overrides printer config
  /**
   * Which pairing delivered the job — its `deviceId`. Stamped LOCALLY on
   * receipt, never read off the wire: it decides which printer the ticket goes
   * to and which socket the ack goes back on. Absent on jobs queued by ≤0.3.21,
   * which route by station as they always did.
   */
  route?: string;
}

export interface JobAck {
  jobId: string;
  status: 'printed' | 'failed';
  error?: string;
  attempts: number;
}

/**
 * What the update section is allowed to say.
 *
 * `unsupported` is a first-class state, not an error: macOS builds are unsigned
 * and genuinely cannot install their own updates, and a screen that pretends
 * otherwise — a spinner that never resolves, a silent "up to date" — is worse
 * than one that says so and offers the download page.
 */
export type UpdatePhase =
  | 'unsupported'
  | 'idle'
  | 'checking'
  | 'current'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'error';

export interface UpdateStatus {
  phase: UpdatePhase;
  /** The version running right now. */
  currentVersion: string;
  /** The version on the other end, once known. */
  newVersion?: string;
  /** 0–100 while downloading. */
  percent?: number;
  /** Why a check failed, or why updates are unsupported here. */
  detail?: string;
  /** Last completed check, ISO. Absent until one finishes. */
  checkedAt?: string;
  /** Where to get it by hand when the app cannot update itself. */
  downloadUrl?: string;
}

export interface DeviceInfo {
  hostname: string;
  platform: string;
  arch: string;
  appVersion: string;
}

export interface PairResponse {
  deviceToken: string;
  deviceId: string;
  tenantId: string;
  branchId: string;
  tenantName: string;
  branchName: string;
  /** The printer record the code belonged to. Absent from servers before 2026-09-29. */
  printerName?: string;
  stations?: string[];
}

/**
 * ONE PRINTER RECORD FROM THE PANEL, PAIRED WITH ITS OWN CODE.
 *
 * The panel issues a code per printer, and the backend hands a job only to the
 * agent paired with THAT printer's code. Up to 0.3.21 the agent held a single
 * pairing, so on a till with a kasa and a mutfak printer only one of them ever
 * received tickets — the other printer's code had nowhere to go. Now each
 * pairing has its own token, its own socket and its own local printer, and two
 * printers on the same station (sıcak / soğuk mutfak) stay distinct.
 */
export interface AddressReport {
  host: string;
  port: number;
  mac: string;
  /** Eski adres. */
  from: string;
  at: string;
}

export interface PrinterPairing {
  deviceId: string;
  /** "Mutfak Yazıcı" — the name on the panel, so the operator can match them. */
  printerName: string;
  stations: Station[];
  tenantId: string;
  branchId: string;
  tenantName: string;
  branchName: string;
  pairedAt: string;
  /** The printer on THIS computer that this record prints to. */
  local?: PrinterConfig;
  /** Yazıcı IP'si kendiliğinden güncellendiyse son değişiklik (pencerede gösterilir). */
  relocation?: { from: string; to: string; at: string };
  /**
   * Buluta bildirilemeyen son adres değişikliği. Yalnız SONUNCUSU tutulur; bir sonraki
   * başarılı bağlantıda yeniden denenir, 2xx ya da kalıcı red (400/401/403/404) ile silinir.
   */
  addressReport?: AddressReport;
  /**
   * Migrated from a ≤0.3.21 single pairing. It keeps routing by station
   * through `AgentConfig.printers`, exactly as it did before the upgrade — a
   * café that updates overnight must not open to a silent kitchen.
   */
  legacyStationMap?: boolean;
}

export interface AgentConfig {
  apiBaseUrl: string;
  wsUrl: string;
  deviceName: string;
  /** Station → local printer. Used only by a pairing migrated from ≤0.3.21. */
  printers: Partial<Record<Station, PrinterConfig>>;
  /** ≤0.3.21 single pairing. Read once on load and migrated into `pairings`. */
  pairing?: Omit<PairResponse, 'deviceToken'>;
  pairings: PrinterPairing[];
  autostart: boolean;
  /** Kablolu yazarkasa (Hugin PC Link). Tanımlı değilse ÖKC yolu kapalıdır. */
  okc?: OkcConfig;
  /**
   * Ödeme köprüsü eşleştirmesi.
   *
   * Yazıcı eşleştirmesinden AYRI: yazıcı ajanı bir `Printer` satırıdır, köprü
   * bir `Terminal`. Aynı bilgisayarda çalışsalar bile ayrı eşleştirilir; birini
   * iptal etmek diğerini düşürmemeli.
   */
  bridge?: BridgePairing;
  /** Müşteri ekranının açılacağı monitör (Electron `Display.id`). Seçilmediyse yok. */
  customerDisplayId?: number;
  /**
   * Seçilen monitörün izi (ad, konum, boyut, birincil mi). `Display.id`
   * Windows'ta yeniden başlatma/uykuyla değişebildiği için monitör bununla
   * yeniden bulunur — bkz. main/display-match.ts.
   */
  customerDisplay?: {
    label: string;
    x: number;
    y: number;
    width: number;
    height: number;
    primary: boolean;
  };
  /** Sunucunun son bildirdiği POS kökeni — internetsiz açılışta kullanılır, okunurken yeniden doğrulanır. */
  lastPosOrigin?: string;
}

/** Köprü kimliği. Anahtar burada DEĞİL — safeStorage ile ayrı dosyada. */
export interface BridgePairing {
  deviceId: string;
  terminalId: string;
  terminalLabel: string;
  tenantName: string;
}

/**
 * Kafedeki yazarkasanın adresi.
 *
 * TEK CİHAZ, bilerek: ÖKC bir kasaya bağlıdır ve o kasada bir tane bulunur.
 * Yazıcılar istasyona göre çoğalır (bar, mutfak, kasa) ama mali belge kesen
 * cihaz tek bir mükellefe ait tek bir kayıt cihazıdır.
 */
/**
 * Kablolu Hugin'in iki dili. Alan yoksa `pclink` — bu alan eklenmeden önce
 * kaydedilmiş bütün ayarlar S1 / PC Link kurulumudur.
 *
 *  - `pclink`: S1, cihazda HTTPS (4443), Node'dan doğrudan.
 *  - `gmp3`:   T300, Hugin'in GMP-3 kütüphanesi (4444), yalnız Windows'ta,
 *              `native/hugin-fpu` yardımcı programı üzerinden.
 */
export type OkcProtocol = 'pclink' | 'gmp3';

export interface OkcConfig {
  protocol?: OkcProtocol;
  /** Yalnızca özel ağ aralığı — bkz. `pclink.ts` `isPrivateHost`. */
  host: string;
  port: number;
  /**
   * Cihaz sertifikasının SHA-256 parmak izi. İlk başarılı bağlantıda öğrenilir
   * ve sonrasında EŞLEŞMEK ZORUNDA: cihaz kendinden imzalı sertifika sunduğu
   * için zincir doğrulaması işe yaramıyor, "aynı cihaz mı" sorusu bununla
   * cevaplanıyor.
   */
  fingerprint?: string;
  /** Kasada görünen ad. */
  label?: string;
  /**
   * `X-HardwareId` — cihazda KAYITLI kimlik. Zorunlu ve birebir eşleşmeli.
   *
   * Boş bırakılırsa VKN gönderiliyor. Seçtiğimiz bir ad değil: cihaz kayıtlı
   * değerle karşılaştırıyor ve uydurulmuş bir kimlik "eşleşmiyor" alıyor.
   * Doküman bu başlığı opsiyonel gösteriyor ama saha cihazı başlıksız her
   * isteği de reddediyor — bkz. `pclink.ts`.
   */
  /**
   * `X-HardwareId` — CİHAZIN KABUL ETTİĞİ değer, KEŞİFLE bulunur.
   *
   * Elle GİRİLMEZ: kurulum ekranındaki kutu kaldırıldı, çünkü oraya yazılan
   * her tahmin cihazı kilitliyordu. Buraya yalnızca `discoverIdentity`'nin
   * ölçtüğü — cihazın gerçekten kabul ettiği — değer yazılır.
   */
  hardwareId?: string;
  /**
   * Kurulum ekranında ELLE DE GİRİLİR (v0.3.18'den beri).
   *
   * v0.3.15'te kaldırılmıştı: o zaman değerin ne olduğunu bilmiyorduk ve
   * kutuya yazılan her tahmin cihazı kilitliyordu. Şimdi biliyoruz — cihazın
   * etiketindeki `Remark` kodu (ör. `S1P-F225-033-50`), 8–20 karakter. Bilen
   * kurulumcunun keşfi beklemesi gereksiz; bilmeyen boş bırakıp keşfe basıyor.
   *
   * ESKİ YORUM.
   *
   * Cihaz `X-HardwareId` başlığında da kafenin VKN'sini bekliyor; ayrı bir
   * kutu bırakmak, oraya yazılan her değerin cihazı kilitlemesi demekti.
   * Eski ayar dosyalarında kalan alan okunmuyor.
   */
  /**
   * `X-SoftwareId` — PC Link uygulamasına girilen VKN. Zorunlu ve birebir
   * eşleşmeli; boşsa istek hiç gönderilmiyor (bkz. `okc.ts` sağlık kontrolü).
   *
   * DİNAMİK: doğruluk kaynağı işletme kaydı, kurulum ekranı değil. Satışla
   * gelen numara buradakinden farklıysa üstüne yazılır (`syncSoftwareId`).
   */
  softwareId?: string;
  /**
   * Cihazın sicil numarası, `X-SerialNo` başlığında gider.
   *
   * `GET /v1/settings` döndürüyor; bilinmiyorsa başlık hiç gönderilmiyor.
   *
   * GMP-3'te ZORUNLU: kütüphane eşlemeden önce sicili istiyor
   * (`FiscalRegisterNo`) ve cihaza sormanın yolu eşlemeden geçiyor.
   */
  serialNo?: string;
}

export interface OkcHealth {
  /** Cihaz ayarlandı mı. `false` ise ÖKC yolu hiç kurulmamış demektir. */
  configured: boolean;
  ok?: boolean;
  /** Cihazın kendi durumu: `IDLE` ya da `DOC`. */
  state?: string;
  /** Cihazda yarım kalmış bir belge var mı. */
  hasOpenDocument?: boolean;
  /**
   * Cihazda açık duran belgenin kimliği — ajan kaydı olmasa bile.
   *
   * `GET /v1/status` `state: 'DOC'` dediğinde cihazın kendi listesinden
   * okunuyor. Kayıt tutamadığımız bir belge (açılıp kimliği bize ulaşmamış)
   * ancak böyle kapatılabiliyor.
   */
  openDocumentId?: string;
  /** Ajanda kapatılmayı bekleyen satış varsa kimliği. */
  pendingSale?: string;
  error?: string;
  checkedAt?: string;
}

/**
 * Kimlik keşfinin sonucu.
 *
 * ÖLÇÜM, TAHMİN DEĞİL. `X-HardwareId`'nin ne olması gerektiği hiçbir dokümanda
 * yazmıyor ve üç ayrı tahmin sahada çürüdü. Keşif, adayları tek tek cihaza
 * sorup hangisinin kabul edildiğini buluyor; `tried` listesi cihazın her aday
 * için ne dediğini taşıyor, çünkü hiçbiri tutmadığında bakılacak yer orası.
 */
export interface OkcIdentityProbe {
  /** Cihazın kabul ettiği değer. `null` = hiçbiri geçmedi. */
  accepted: string | null;
  tried: { candidate: string; label: string; ok: boolean; error?: string }[];
  /** Keşif sırasında cihazın ayarlarından okunabilen mükellef VKN'si. */
  deviceTaxId?: string;
}

/**
 * TANILAMA — cihaza "hangi kimliği kabul ediyorsun" diye SORAR.
 *
 * Keşifle farkı: keşif bir DEĞER arıyor (adayları deneyip kabul edileni bulur),
 * tanılama BAŞLIK KOMBİNASYONUNU ölçüyor. İkincisi, keşif hiçbir aday
 * bulamadığında geriye kalan tek soruyu cevaplıyor: cihaz bu başlığı gerçekten
 * arıyor mu, arıyorsa hangi uçta ve ne diyor?
 *
 * Sahada üç sürüm boyunca eksik olan şey buydu. "Hiçbir aday kabul edilmedi"
 * cümlesi, sıradaki adımı kimseye söylemiyor; cihazın her kombinasyon için
 * verdiği cevap söylüyor.
 */
export interface OkcDiagnosticRow {
  /** Ölçülen kombinasyonun adı: "yalnızca VKN", "başlıksız" gibi. */
  label: string;
  endpoint: string;
  /** Gönderilen başlıklar — maskesiz, hepsi kurulum bilgisi. */
  headers: Record<string, string>;
  httpStatus: number;
  ok: boolean;
  /** Cihazın hata kodu (`ERR_MATCH_ERROR` gibi), geldiyse. */
  code?: string;
  /** Cihazın kendi cümlesi. Bakılacak yer burası. */
  message?: string;
}

export interface OkcDiagnostics {
  rows: OkcDiagnosticRow[];
  /** Kabul edilen ilk kombinasyonun adı — hiçbiri geçmediyse `null`. */
  accepted: string | null;
  /** Cihazın ayarlarından okunabildiyse mükellef VKN'si. */
  deviceTaxId?: string;
  /** Cihazın bildirdiği sicil, okunabildiyse. */
  deviceSerialNo?: string;
}

/** Backend'in gönderdiği satış emri. Belge backend'de kurulur, ajan taşır. */
export interface OkcSaleRequest {
  saleId: string;
  /** `PUT /v1/documents/{id}` gövdesi — ajan için OPAK. */
  document: Record<string, unknown>;
  /**
   * Kafenin vergi kimliği — sunucunun bildirdiği `X-SoftwareId`.
   *
   * Ajanın kendi ayarındaki numaranın DOĞRULANDIĞI yer. Kurulum ekranına
   * yazılan numara bir hane eksik olabilir ve cihaz onu reddettiğinde arıza
   * "yazarkasa çalışmıyor" diye görünür — sebebi görünmez. Sunucu numarayı
   * biliyorsa satışı, ayarın yanlış olduğunu bilerek göndermiyoruz.
   *
   * Yoksa (kafenin vergi kimliği tanımlı değilse) ajan kendi ayarıyla devam
   * eder — eski davranış.
   */
  taxId?: string;
}

/**
 * Satışın sonucu.
 *
 * `UNKNOWN` birinci sınıf bir durumdur, hata değil: cevabı kaybolmuş bir satış
 * çekilmiş olabilir ve onu `DECLINED` yazmak, alınmış parayı yok saymaktır.
 */
export interface OkcSaleResult {
  saleId: string;
  status: 'APPROVED' | 'DECLINED' | 'UNKNOWN';
  /** `ZZZZ_NNNN` — mali fişin kimliği. */
  receiptNo?: string;
  documentId?: string;
  totals?: Record<string, string>;
  error?: string;
  /** Cihazın `ERR_*` kodu, geldiyse. */
  code?: string;
}

export interface PairingView extends PrinterPairing {
  connection: ConnectionState;
  health?: { ok: boolean; checkedAt: string; error?: string };
}

/** What the settings window renders. */
export interface StatusSnapshot {
  pairings: PairingView[];
  connection: ConnectionState;
  paired: boolean;
  tenantName?: string;
  branchName?: string;
  deviceName: string;
  appVersion: string;
  env: AppEnv;
  apiBaseUrl: string;
  logLevel: LogLevel;
  autostart: boolean;
  queued: number;
  lastJob?: { jobId: string; station: Station; status: string; at: string; error?: string };
  printers: Partial<Record<Station, PrinterConfig>>;
  printerHealth: Partial<Record<Station, { ok: boolean; checkedAt: string; error?: string }>>;
  okc?: OkcConfig;
  okcHealth: OkcHealth;
  lastSale?: OkcSaleResult & { at: string };
  bridge?: BridgePairing;
  /** Köprü soketi ayakta mı. Yazıcı bağlantısından bağımsız bir sorudur. */
  bridgeConnected: boolean;
  /** İnternet kesilince yerel merkez (yalnızca bu bilgisayar merkez seçildiyse `role: 'hub'`). */
  offline?: {
    role: 'hub' | 'none';
    mode: 'online' | 'offline' | 'draining';
    pending: number;
    rejected: number;
    snapshotAt: string | null;
    listening: boolean;
    addresses: string[];
    unprintable: number;
    /** Elle internetsiz kip (§17). */
    manual: { since: string; by: string | null } | null;
    manualAllowed: boolean;
    cloudReachable: boolean;
    autoUploadMinutes: number;
    lastUploadAt: string | null;
    held?: string | null;
  };
}

/** WS wire protocol, agent <-> gateway. */
/**
 * `/agent` kanalı YALNIZCA FİŞ taşır.
 *
 * ÖKC satışı bilerek burada değil: o, `/bridge` üzerinden yürüyor. İki kanalın
 * da aynı işi iddia etmesi, aynı satışın iki yoldan gelebilmesi demekti — ve
 * mükerrer bir satış emri, müşteriden iki kez para çekmektir.
 */
export type ServerMessage =
  | { type: 'job'; payload: PrintJob }
  | { type: 'revoked'; reason?: string }
  | { type: 'pong' }
  /** Çevrimdışı merkez: şubede adisyon değişti, anlık görüntüyü tazele (veri taşımaz). */
  | { type: 'offline.dirty' };

export type ClientMessage =
  | { type: 'job.ack'; payload: JobAck }
  | { type: 'ping' }
  | { type: 'hello'; payload: DeviceInfo & { queued: number } };
