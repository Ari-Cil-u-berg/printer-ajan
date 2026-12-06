import net from 'node:net';

export interface NetworkPrintTimings {
  connectTimeoutMs: number;
  /** Idle limit while the bytes are still being written. */
  writeTimeoutMs: number;
  /** How long the printer may take to close once it has the whole ticket. */
  closeWaitMs: number;
}

const TIMINGS: NetworkPrintTimings = {
  connectTimeoutMs: 5000,
  writeTimeoutMs: 15000,
  closeWaitMs: 120000,
};

/**
 * Yazıcıya HİÇ bağlanılamadı (bağlantı kurulmadan hata ya da zaman aşımı).
 *
 * Ayrım önemli: bu hata fişin tek bayt bile yazılmadığını garanti eder, bu yüzden
 * yazıcıyı yeni IP'sinde aramak ve yeniden denemek güvenlidir. Bağlandıktan
 * sonraki hatada bayt gitmiş olabilir — yeniden denemek fişi iki kez basar.
 */
export class PrinterUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PrinterUnreachableError';
  }
}

/**
 * Bağlanıldı ama adreste BAŞKA bir cihaz var (MAC tutmadı) — fiş gönderilmedi.
 * Modem iki yazıcının IP'sini takas edince mutfak fişi bara basılıyordu
 * (06.12.2026 inceleme). Tek bayt gitmediği için "ulaşılamadı" gibi aranabilir.
 */
export class PrinterMismatchError extends PrinterUnreachableError {
  constructor(message: string) {
    super(message);
    this.name = 'PrinterMismatchError';
  }
}

/**
 * Raw TCP:9100 (JetDirect). No driver, no native code — open socket, write ESC/POS bytes.
 * Resolves once the bytes are flushed and the socket closes cleanly.
 *
 * THE CLOSE IS GIVEN TIME. A printer closes the connection when it has
 * finished with the stream, and a ticket drawn as images ("E) Görüntü") can
 * take longer to print than the 15 idle seconds this used to allow. Treating
 * that as a failure retried a ticket that WAS printing — up to 20 times: the
 * same ticket again and again (Hatay Sofrası, 20.10.2026). So once every byte
 * is written the printer gets `closeWaitMs` to close.
 *
 * A printer that still has not closed by then is an error, exactly as before:
 * "written" only means the operating system took the bytes — on Windows even
 * with the printer not reading at all — so it is no proof of paper, and a
 * retry is what gets a stuck printer's ticket printed once it recovers.
 *
 * `verify` (isteğe bağlı) bağlantı kurulduktan SONRA, tek bayt yazılmadan ÖNCE
 * çağrılır: `false` → `PrinterMismatchError`, fiş gönderilmez. Doğrulama hata
 * verirse baskı engellenmez (bilinmiyor ≠ yanlış cihaz).
 */
export function printOverNetwork(
  host: string,
  port: number,
  data: Buffer,
  timings: NetworkPrintTimings = TIMINGS,
  verify?: () => Promise<boolean>,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket();
    let settled = false;
    let connected = false;
    let writing = false;
    // Bağlantı kurulmadan önceki hata "ulaşılamadı"dır; sonrası düz Error.
    const fail = (message: string) =>
      done(connected ? new Error(message) : new PrinterUnreachableError(message));

    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      err ? reject(err) : resolve();
    };

    socket.setTimeout(timings.connectTimeoutMs);
    socket.once('timeout', () => fail(`Yazıcı yanıt vermiyor (${host}:${port})`));
    socket.once('error', (err) => fail(`Yazıcıya bağlanılamadı (${host}:${port}): ${err.message}`));

    const write = () => {
      if (settled) return;
      writing = true;
      socket.write(data, (err) => {
        if (err) return done(err);
        socket.setTimeout(timings.closeWaitMs);
        // end() flushes; 'close' confirms the printer accepted the stream.
        socket.end();
      });
    };

    socket.connect(port, host, () => {
      connected = true;
      socket.setTimeout(timings.writeTimeoutMs);
      if (!verify) return write();
      verify().then(
        (ok) => {
          if (settled) return;
          if (!ok) {
            return done(new PrinterMismatchError(`Bu adreste başka bir cihaz var (${host}:${port}) — fiş gönderilmedi`));
          }
          write();
        },
        () => write(),
      );
    });

    // Yazmaya başlamadan kapanan bağlantı (doğrulama beklerken) baskı DEĞİLDİR:
    // tek bayt gitmedi, "ulaşılamadı" sayılır.
    socket.once('close', () =>
      done(writing ? undefined : new PrinterUnreachableError(`Yazıcı bağlantıyı kapattı (${host}:${port})`)),
    );
  });
}

/** Cheap reachability probe for the status panel. */
export function probeNetworkPrinter(host: string, port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const finish = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host, () => finish(true));
  });
}
