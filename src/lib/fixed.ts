import { addMonthsIso, monthOf } from "./msi";

/**
 * Gastos fijos (crédito, renta, colegiatura, seguro…): un cobro del mismo monto cada mes, el mismo día que el primero (si ese día no
 * existe en el mes, el último), por `nTotal` pagos o sin fin. Puro (sin base): calendario, avance y lo que falta. El registro de cada
 * cobro como gasto real vive en src/lib/repo/fixed.ts.
 */
export type FixedLike = {
  id: number;
  name: string;
  amountCents: number;
  cardId: number;
  /** YYYY-MM-DD del primer cobro. */
  firstOn: string;
  /** null = sin fin. */
  nTotal: number | null;
  /** Cobros ya procesados (registrados como gasto u omitidos por ser anteriores al alta). */
  postedCount: number;
  /** Terminado a mano (YYYY-MM-DD): ningún cobro posterior. */
  endedOn: string | null;
  /** 1 = se carga antes y corresponde al mes siguiente (p. ej. domiciliado el 31-dic por enero). */
  monthOffset?: number;
};

/** Mes al que corresponde el cobro de la fecha `on` ("YYYY-MM"). */
export const assignedMonthOf = (c: Pick<FixedLike, "monthOffset">, on: string): string => (c.monthOffset ? addMonthsIso(`${on.slice(0, 7)}-01`, c.monthOffset).slice(0, 7) : on.slice(0, 7));

export const FIXED_MAX_PAYMENTS = 600;

/** Fecha del pago número `seq` (0 = el primero). Siempre desde el primer cobro, así un 31 sigue siendo 31 en los meses que lo tienen. */
export const occurrenceOn = (firstOn: string, seq: number): string => addMonthsIso(firstOn, seq);

/** ¿Existe el pago `seq` (dentro del número de pagos y no después de terminarlo)? */
export function hasOccurrence(c: Pick<FixedLike, "firstOn" | "nTotal" | "endedOn">, seq: number): boolean {
  if (seq < 0 || (c.nTotal !== null && seq >= c.nTotal)) return false;
  return c.endedOn === null || occurrenceOn(c.firstOn, seq) <= c.endedOn;
}

/** Cuántos pagos caen ANTES de `date` (sin incluirla): al dar de alta un crédito que ya venía pagando, esos no se registran. */
export function occurrencesBefore(c: Pick<FixedLike, "firstOn" | "nTotal" | "endedOn">, date: string): number {
  let n = 0;
  while (hasOccurrence(c, n) && occurrenceOn(c.firstOn, n) < date && n < FIXED_MAX_PAYMENTS * 2) n++;
  return n;
}

/** Números de pago que ya tocan (fecha ≤ hoy) y aún no se registran. */
export function dueSeqs(c: FixedLike, today: string): number[] {
  const out: number[] = [];
  for (let s = c.postedCount; hasOccurrence(c, s) && occurrenceOn(c.firstOn, s) <= today; s++) out.push(s);
  return out;
}

export type FixedStatus = "active" | "finished" | "ended";

export type FixedView<T extends FixedLike = FixedLike> = T & {
  status: FixedStatus;
  /** Pagos con fecha ≤ hoy (registrados o previos al alta). */
  paid: number;
  /** Pagos que faltan (null = sin fin). */
  remaining: number | null;
  /** Lo que falta por pagar (null = sin fin). */
  remainingCents: number | null;
  /** Próximo cobro (null si ya no hay). */
  nextOn: string | null;
  /** Último cobro (null = sin fin). */
  lastOn: string | null;
};

export function projectFixed<T extends FixedLike>(c: T, today: string): FixedView<T> {
  let paid = 0;
  while (hasOccurrence(c, paid) && occurrenceOn(c.firstOn, paid) <= today && paid < FIXED_MAX_PAYMENTS * 2) paid++;
  const nextOn = hasOccurrence(c, paid) ? occurrenceOn(c.firstOn, paid) : null;
  // Último pago: el n-ésimo, o el último antes de terminarlo a mano.
  let lastOn: string | null = null;
  let total: number | null = c.nTotal;
  if (c.endedOn !== null) {
    total = occurrencesBefore({ ...c, endedOn: null }, addDay(c.endedOn));
    if (c.nTotal !== null) total = Math.min(total, c.nTotal);
  }
  if (total !== null) lastOn = total > 0 ? occurrenceOn(c.firstOn, total - 1) : null;
  const remaining = total === null ? null : Math.max(0, total - paid);
  const status: FixedStatus = nextOn !== null ? "active" : c.endedOn !== null && (c.nTotal === null || paid < c.nTotal) ? "ended" : "finished";
  return { ...c, status, paid, remaining, remainingCents: remaining === null ? null : remaining * c.amountCents, nextOn, lastOn };
}

const addDay = (iso: string) => new Date(Date.parse(`${iso}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** Cobros que corresponden a un mes (por mes asignado): cuánto ya se cobró (fecha ≤ hoy) y cuánto falta en lo que resta del mes. */
export function monthLoad(charges: FixedLike[], month: string, today: string): { chargedCents: number; pendingCents: number; items: { id: number; name: string; on: string; cents: number; charged: boolean }[] } {
  const items: { id: number; name: string; on: string; cents: number; charged: boolean }[] = [];
  for (const c of charges) {
    // El pago que corresponde a ese mes (a lo más uno): el de ese mes, o el del mes anterior si se carga por adelantado.
    const k = monthDiff(monthOf(c.firstOn), month) - (c.monthOffset ?? 0);
    if (k < 0 || !hasOccurrence(c, k)) continue;
    const on = occurrenceOn(c.firstOn, k);
    items.push({ id: c.id, name: c.name, on, cents: c.amountCents, charged: on <= today });
  }
  items.sort((a, b) => a.on.localeCompare(b.on) || a.name.localeCompare(b.name));
  return {
    chargedCents: items.filter((i) => i.charged).reduce((s, i) => s + i.cents, 0),
    pendingCents: items.filter((i) => !i.charged).reduce((s, i) => s + i.cents, 0),
    items,
  };
}

/** Cobros de los próximos `days` días (incluye hoy si aún no se registra: el registro corre al abrir la app). */
export function upcoming(charges: FixedLike[], today: string, days: number): { id: number; name: string; on: string; cents: number; cardId: number }[] {
  const until = new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  const out: { id: number; name: string; on: string; cents: number; cardId: number }[] = [];
  for (const c of charges) {
    for (let s = occurrencesBefore(c, today); hasOccurrence(c, s); s++) {
      const on = occurrenceOn(c.firstOn, s);
      if (on > until) break;
      out.push({ id: c.id, name: c.name, on, cents: c.amountCents, cardId: c.cardId });
    }
  }
  return out.sort((a, b) => a.on.localeCompare(b.on) || a.name.localeCompare(b.name));
}

/** Meses de `from` a `to` ("YYYY-MM"). */
export function monthDiff(from: string, to: string): number {
  return (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7));
}

/** Lo que se paga al mes en gastos fijos vigentes (los que tienen próximo cobro). */
export const monthlyFixed = (views: FixedView[]): number => views.filter((v) => v.status === "active").reduce((s, v) => s + v.amountCents, 0);

/** La próxima fecha (hoy incluido) con ese día del mes; si el mes no lo tiene, su último día (31 → 30 de abril). */
export function nextDayOfMonth(today: string, dayOfMonth: number): string {
  const at = (month: string) => {
    const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
    return `${month}-${String(Math.min(dayOfMonth, last)).padStart(2, "0")}`;
  };
  const here = at(today.slice(0, 7));
  if (here >= today) return here;
  const next = addMonthsIso(`${today.slice(0, 7)}-01`, 1).slice(0, 7);
  return at(next);
}
