import * as XLSX from 'xlsx';
import type { GuestPurchase, GuestVisit } from '../types/guest';

export type ParsedGuestActivity = {
  visits: GuestVisit[];
  purchases: GuestPurchase[];
  sources: Record<string, string>;
  reportPeriod: { fileName: string; startDate: string; endDate: string } | null;
};

const clean = (value: unknown) => String(value ?? '').trim();
const amount = (value: unknown) => {
  const parsed = Number(clean(value).replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : 0;
};

const dateTime = (value: unknown) => {
  const raw = clean(value);
  if (!raw) return '';
  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}T${isoMatch[4]}:${isoMatch[5]}:${isoMatch[6] || '00'}`;

  // The new export uses local times such as "2026.01.02. 17:00".
  const dottedMatch = raw.match(/^(\d{4})\.(\d{2})\.(\d{2})\.?\s+(\d{2}):(\d{2})(?::(\d{2}))?/);
  if (dottedMatch) return `${dottedMatch[1]}-${dottedMatch[2]}-${dottedMatch[3]}T${dottedMatch[4]}:${dottedMatch[5]}:${dottedMatch[6] || '00'}`;

  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString();
};

const truthy = (value: unknown) => /^(igen|yes|true|1)(?:\b|$)/i.test(clean(value));
const rowKey = (guestId: string, startsAt: string, className: string, courseName: string, instructor: string) => [guestId, startsAt, className, courseName, instructor].join('|');
const productCategory = (name: string, sessions: number): GuestPurchase['category'] => {
  if (/magánóra/i.test(name)) return 'other';
  if (sessions > 1 && /bérlet|alkalom/i.test(name)) return 'pass';
  if (/jegy|alkalmas|próba|nyílt nap|magánóra/i.test(name) || sessions <= 1) return 'ticket';
  return 'other';
};

export async function parseGuestActivityWorkbook(file: File): Promise<ParsedGuestActivity> {
  const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: false });
  const rowsFor = (sheetName: string) => {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) return [];
    return XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '', raw: false });
  };

  const combinedRows = rowsFor('Részvételek');
  const isCombinedExport = combinedRows.length > 0 && Object.keys(combinedRows[0]).some(header => header.trim().toLocaleLowerCase('hu') === 'motibro_id');
  const attendanceRows = isCombinedExport ? [] : rowsFor('Óralátogatások');
  const bookingRows = isCombinedExport ? combinedRows : rowsFor('Bejelentkezések');
  if (isCombinedExport ? !combinedRows.length : !attendanceRows.length || !bookingRows.length) {
    throw new Error('A munkafüzetben vagy a „Részvételek” lapnak, vagy az „Óralátogatások” és „Bejelentkezések” lapoknak kell szerepelniük.');
  }

  const sources: Record<string, string> = {};
  const events = new Map<string, GuestVisit>();
  const bookingsByEvent = new Map<string, Record<string, unknown>>();
  const get = (row: Record<string, unknown>, ...names: string[]) => {
    const key = Object.keys(row).find(header => names.some(name => header.trim().toLocaleLowerCase('hu') === name.toLocaleLowerCase('hu')));
    return key ? clean(row[key]) : '';
  };
  const makeVisit = (row: Record<string, unknown>, attended: boolean): GuestVisit | null => {
    const guestId = get(row, 'Vendég ID', 'motibro_id');
    const startsAt = dateTime(get(row, 'Óra időpontja', 'event_start_at'));
    if (!guestId || !startsAt) return null;
    const className = get(row, 'Óra elnevezése', 'event_name');
    const courseName = get(row, 'Kurzus neve', 'course_name');
    const instructor = get(row, 'Oktató', 'trainer_name');
    const eventId = rowKey(guestId, startsAt, className, courseName, instructor);
    const referral = get(row, 'Honnan/kitől hallottál rólunk?');
    if (!(guestId in sources) || referral) sources[guestId] = referral;

    const unpaid = get(row, 'unpaid');
    const oldDebt = get(row, 'Van-e tartozása a vendégnek');
    const hasDebt = unpaid ? truthy(unpaid) : /^(van|igen)\b/i.test(oldDebt);
    return {
      eventId,
      guestId,
      startsAt,
      className,
      courseName,
      instructor,
      passName: get(row, 'Bérletfelhasználás', 'pass_name'),
      attended,
      revenue: amount(get(row, 'Órára jutó bevétel (HUF)', 'Órára jutó bevétel', 'pass_price_per_visit')),
      hasDebt,
      source: 'attendance-export',
    };
  };

  if (isCombinedExport) {
    for (const row of combinedRows) {
      const visit = makeVisit(row, truthy(get(row, 'attendance')));
      if (visit) events.set(visit.eventId, visit);
    }
  } else {
    for (const row of bookingRows) {
      const visit = makeVisit(row, truthy(get(row, 'Részvétel órán')));
      if (!visit) continue;
      bookingsByEvent.set(visit.eventId, row);
      events.set(visit.eventId, visit);
    }
    for (const row of attendanceRows) {
      const visit = makeVisit(row, true);
      if (!visit) continue;
      const booking = bookingsByEvent.get(visit.eventId);
      if (booking) {
        const unpaid = get(booking, 'unpaid');
        const oldDebt = get(booking, 'Van-e tartozása a vendégnek');
        visit.hasDebt = unpaid ? truthy(unpaid) : /^(van|igen)\b/i.test(oldDebt);
      }
      events.set(visit.eventId, visit);
    }
  }

  const purchases = new Map<string, GuestPurchase>();
  for (const row of bookingRows) {
    const guestId = get(row, 'Vendég ID', 'motibro_id');
    const purchasedAt = dateTime(get(row, 'Bérlet értékesítésének időpontja', 'pass_purchase_date'));
    const name = get(row, 'Bérletfelhasználás', 'pass_name');
    if (!guestId || !purchasedAt || !name) continue;
    const listPrice = amount(get(row, 'Bérlet listaára (HUF)', 'Bérlet listaára', 'pass_original_price'));
    const discount = amount(get(row, 'Kedvezmény (HUF)', 'Kedvezmény', 'pass_discount_amount'));
    const paidPrice = amount(get(row, 'Bérlet kedvezményekkel csökkentett ára (HUF)', 'Bérlet kedvezményekkel csökkentett ára', 'pass_price'));
    const sessionCount = amount(get(row, 'Bérlet alkalmainak száma', 'pass_entrances_at_sale'));
    const purchaseId = [guestId, purchasedAt, name, listPrice, discount, paidPrice, sessionCount].join('|');
    const invoice = get(row, 'Számla', 'pass_invoiced');
    purchases.set(purchaseId, {
      purchaseId,
      guestId,
      purchasedAt,
      name,
      category: productCategory(name, sessionCount),
      listPrice,
      discount,
      paidPrice,
      sessionCount,
      salesperson: get(row, 'Bérlet értékesítője', 'pass_seller_name'),
      invoice,
      source: 'attendance-export',
    });
  }

  const period = file.name.match(/(\d{4}-\d{2}-\d{2})[-_](\d{4}-\d{2}-\d{2})/);
  return {
    visits: [...events.values()],
    purchases: [...purchases.values()],
    sources,
    reportPeriod: period ? { fileName: file.name, startDate: period[1], endDate: period[2] } : null,
  };
}
