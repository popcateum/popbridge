import { assert } from './protocol.js';
const KEY = 'popbridge.hyperlane.transfers.v1';
export function readRecords() {
  const text = localStorage.getItem(KEY);
  if (!text) return [];
  const rows = JSON.parse(text);
  assert(
    Array.isArray(rows) &&
      rows.every(
        (r) =>
          r &&
          typeof r.id === 'string' &&
          ['send', 'approve', 'claim'].includes(r.kind) &&
          [
            'awaiting-wallet',
            'submitted',
            'confirmed',
            'failed',
            'rejected',
          ].includes(r.status) &&
          typeof r.from === 'string' &&
          typeof r.to === 'string' &&
          typeof r.data === 'string' &&
          typeof r.value === 'string',
      ),
    '거래 기록을 읽을 수 없습니다. 저장소를 지우기 전에 지갑 거래 내역을 확인하세요.',
  );
  return rows;
}
export function saveRecord(record) {
  const rows = readRecords(),
    index = rows.findIndex((r) => r.id === record.id);
  if (index < 0) rows.unshift(record);
  else rows[index] = record;
  localStorage.setItem(KEY, JSON.stringify(rows));
  return rows;
}
export function unresolvedRecord() {
  return readRecords().find((r) =>
    ['awaiting-wallet', 'submitted'].includes(r.status),
  );
}
