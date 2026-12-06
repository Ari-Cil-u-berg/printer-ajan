import assert from 'node:assert/strict';
import test from 'node:test';

import { encodeText, renderTicket } from '../dist/main/print/escpos.js';

const printer = { target: { kind: 'network', host: '127.0.0.1', port: 9100 }, codepage: 'CP857', width: 42, cut: true };

test('hesap fişi (BILL): başlık, satır tutarları ve toplamlar basılır; eski fişler değişmez', () => {
  const bill = renderTicket(
    {
      kind: 'BILL',
      station: 'CASHIER',
      orderNo: 'Ç-3',
      tableName: 'Masa 1',
      createdAt: '2026-10-14T18:00:00.000Z',
      items: [{ qty: 2, name: 'Latte', price: '200,00' }],
      totals: [
        { label: 'TOPLAM', value: '200,00 TL' },
        { label: 'KALAN', value: '200,00 TL' },
      ],
      footer: 'ÇEVRİMDIŞI',
    },
    printer,
  ).toString('latin1');
  assert.match(bill, /HESAP/);
  assert.match(bill, /2 x Latte\s+200,00/);
  assert.match(bill, /TOPLAM\s+200,00 TL/);
  assert.match(bill, /KALAN\s+200,00 TL/);

  const order = renderTicket(
    { kind: 'ORDER', station: 'BAR', orderNo: '12', createdAt: '2026-10-14T18:00:00.000Z', items: [{ qty: 1, name: 'Çay' }] },
    printer,
  ).toString('latin1');
  assert.doesNotMatch(order, /TOPLAM/);
});

test('çevrimdışı "TAŞINDI" fişi: başlık türün başlığının yerine, alt satır önceki masa', () => {
  // Bayt düzeyinde karşılaştır: CP857'de Ş/İ latin1 ile çözülünce harf olarak çıkmaz.
  const has = (buf, text) => buf.includes(encodeText(text, 'CP857'));
  const moved = renderTicket(
    {
      kind: 'ORDER',
      station: 'KITCHEN',
      orderNo: 'Ç-4',
      tableName: 'Masa 3',
      createdAt: '2026-12-05T18:00:00.000Z',
      items: [{ qty: 1, name: 'Tost' }],
      heading: '*** TAŞINDI ***',
      footer: 'Önceki masa: Masa 1',
    },
    printer,
  );
  assert.ok(has(moved, '*** TAŞINDI ***'), 'taşıma başlığı basılır');
  assert.ok(!has(moved, 'SİPARİŞ'), 'türün başlığı basılmaz');
  assert.ok(has(moved, 'Önceki masa: Masa 1'));
  const plain = renderTicket(
    { kind: 'ORDER', station: 'KITCHEN', orderNo: '5', createdAt: '2026-12-05T18:00:00.000Z', items: [{ qty: 1, name: 'Tost' }] },
    printer,
  );
  assert.ok(has(plain, 'SİPARİŞ'), 'sıradan fişte türün başlığı');
  assert.ok(!has(plain, 'TAŞINDI'));
});
