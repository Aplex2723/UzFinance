import { createHash } from "node:crypto";
import { getCategorizer } from "@/lib/categorizer";
import { query, t, isUniqueViolation } from "@/lib/db/pool";
import { assignedMonthOf, dueSeqs, FIXED_MAX_PAYMENTS, monthLoad, occurrenceOn, occurrencesBefore, projectFixed, type FixedLike, type FixedView } from "@/lib/fixed";
import { normalizeMerchant } from "@/lib/merchant";
import { localDate } from "@/lib/time";
import { cdmxAt } from "@/lib/whatsapp/when";
import { getCard } from "./cards";

/**
 * Gastos fijos (tabla fixed_charges, migración 012). Cada cobro que ya tocó se registra como un gasto normal (source 'manual',
 * sources 'fixed', fixed_charge_id + fixed_seq), así cuenta en el mes y la categoría correctos en toda la app, la analítica y el MCP.
 * El registro corre al abrir la app y en cada llamada al MCP (ver maybePostFixedCharges); el índice único (fixed_charge_id, fixed_seq)
 * impide registrar dos veces el mismo cobro.
 */

export const FIXED_SOURCE = "fixed";

export type FixedRow = FixedLike & { categoryId: number | null; categoryName: string | null; cardName: string; cardColor: string; notes: string | null };
export type FixedChargeView = FixedView<FixedRow>;

export class FixedError extends Error {}

type DbRow = {
  id: number; name: string; amount_cents: number; card_id: number; category_id: number | null; first_on: string; n_total: number | null;
  posted_count: number; ended_on: string | null; month_offset: number; notes: string | null; card_name: string; card_color: string; category_name: string | null;
};

const SELECT = `SELECT f.id, f.name, CAST(f.amount_cents AS float) AS amount_cents, f.card_id, f.category_id, CONVERT(char(10), f.first_on, 23) AS first_on,
  f.n_total, f.posted_count, CONVERT(char(10), f.ended_on, 23) AS ended_on, f.month_offset, f.notes, c.name AS card_name, c.color AS card_color, k.name AS category_name
  FROM dbo.fixed_charges f JOIN dbo.cards c ON c.id = f.card_id LEFT JOIN dbo.categories k ON k.id = f.category_id`;

const toRow = (r: DbRow): FixedRow => ({
  id: Number(r.id), name: r.name, amountCents: Number(r.amount_cents), cardId: Number(r.card_id), categoryId: r.category_id === null ? null : Number(r.category_id),
  firstOn: r.first_on, nTotal: r.n_total === null ? null : Number(r.n_total), postedCount: Number(r.posted_count), endedOn: r.ended_on, monthOffset: Number(r.month_offset ?? 0),
  notes: r.notes, cardName: r.card_name, cardColor: r.card_color, categoryName: r.category_name,
});

export async function listFixedRows(): Promise<FixedRow[]> {
  return (await query<DbRow>(`${SELECT} ORDER BY f.first_on, f.id`)).map(toRow);
}

export async function getFixedRow(id: number): Promise<FixedRow | null> {
  const r = await query<DbRow>(`${SELECT} WHERE f.id=@id`, { id: t.int(id) });
  return r[0] ? toRow(r[0]) : null;
}

export type FixedOverview = {
  today: string;
  charges: FixedChargeView[];
  active: FixedChargeView[];
  /** Lo que se paga al mes en gastos fijos vigentes. */
  monthlyCents: number;
  /** Lo que falta por pagar de los que tienen fin. */
  remainingCents: number;
  /** Este mes: ya cobrado y lo que falta. */
  thisMonth: ReturnType<typeof monthLoad>;
  /** Cuándo termina el último con fin (null si no hay o alguno es sin fin y es el único). */
  lastEnd: string | null;
};

export async function getFixedOverview(now = new Date()): Promise<FixedOverview> {
  const today = localDate(now);
  const rows = await listFixedRows();
  const charges = rows.map((r) => projectFixed(r, today));
  const active = charges.filter((c) => c.status === "active");
  const ends = active.map((c) => c.lastOn).filter((d): d is string => d !== null).sort();
  return {
    today, charges, active,
    monthlyCents: active.reduce((s, c) => s + c.amountCents, 0),
    remainingCents: active.reduce((s, c) => s + (c.remainingCents ?? 0), 0),
    thisMonth: monthLoad(rows, today.slice(0, 7), today),
    lastEnd: ends.at(-1) ?? null,
  };
}

export type FixedInput = {
  name: string;
  amountCents: number;
  cardId: number;
  categoryId: number | null;
  firstOn: string;
  nTotal: number | null;
  notes?: string | null;
  /** true = registrar también los cobros anteriores a hoy (por omisión se asume que ya están en tus movimientos). */
  includePast?: boolean;
  /** 1 = se carga antes y corresponde al mes siguiente. */
  monthOffset?: number;
};

async function assertCard(cardId: number) {
  const card = await getCard(cardId);
  if (!card || !card.active) throw new FixedError("Tarjeta o cuenta no encontrada");
  return card;
}

function validate(i: Pick<FixedInput, "name" | "amountCents" | "nTotal">) {
  if (!i.name.trim()) throw new FixedError("Falta el nombre");
  if (!Number.isInteger(i.amountCents) || i.amountCents < 1 || i.amountCents > 100_000_000_00) throw new FixedError("Monto fuera de rango");
  if (i.nTotal !== null && (!Number.isInteger(i.nTotal) || i.nTotal < 1 || i.nTotal > FIXED_MAX_PAYMENTS)) throw new FixedError(`El número de pagos va de 1 a ${FIXED_MAX_PAYMENTS}`);
}

/** Da de alta un gasto fijo y registra de inmediato los cobros que ya tocan (hoy incluido). */
export async function createFixedCharge(i: FixedInput, now = new Date()): Promise<{ charge: FixedChargeView; posted: number; skippedPast: number }> {
  validate(i);
  await assertCard(i.cardId);
  const today = localDate(now);
  let categoryId = i.categoryId;
  if (categoryId === null) {
    // Sin categoría elegida: la misma que tendría un gasto con ese nombre (reglas, historial o Jev; solo recibe el nombre).
    const cat = await (await getCategorizer({ timeoutMs: 4000 })).categorizeDetailed({ merchantRaw: i.name, merchantNormalized: normalizeMerchant(i.name), amountCents: 0 }).catch(() => null);
    categoryId = cat?.categoryId ?? null;
  }
  const skippedPast = i.includePast ? 0 : occurrencesBefore({ firstOn: i.firstOn, nTotal: i.nTotal, endedOn: null }, today);
  const r = await query<{ id: number }>(
    `INSERT dbo.fixed_charges (name, amount_cents, card_id, category_id, first_on, n_total, posted_count, month_offset, notes)
     OUTPUT INSERTED.id VALUES (@name, @amt, @card, @cat, @first, @n, @posted, @moff, @notes)`,
    {
      name: t.str(i.name.trim().slice(0, 120)), amt: t.big(i.amountCents), card: t.int(i.cardId), cat: t.int(categoryId),
      first: t.date(i.firstOn), n: t.int(i.nTotal), posted: t.int(skippedPast), moff: t.int(i.monthOffset ? 1 : 0), notes: t.str(i.notes?.trim().slice(0, 300) || null),
    },
  );
  const id = Number(r[0].id);
  const posted = await postCharge(id, today);
  const row = (await getFixedRow(id))!;
  return { charge: projectFixed(row, today), posted, skippedPast };
}

export type FixedPatch = { name?: string; amountCents?: number; cardId?: number; categoryId?: number | null; nTotal?: number | null; notes?: string | null; monthOffset?: number };

/** Edita un gasto fijo: solo afecta a los cobros FUTUROS (los ya registrados se editan como cualquier movimiento). */
export async function updateFixedCharge(id: number, p: FixedPatch, now = new Date()): Promise<FixedChargeView | null> {
  const cur = await getFixedRow(id);
  if (!cur) return null;
  const next = { name: p.name ?? cur.name, amountCents: p.amountCents ?? cur.amountCents, nTotal: p.nTotal === undefined ? cur.nTotal : p.nTotal };
  validate(next);
  if (next.nTotal !== null && next.nTotal < cur.postedCount) throw new FixedError(`Ya se registraron ${cur.postedCount} pagos: el total no puede ser menor`);
  if (p.cardId !== undefined && p.cardId !== cur.cardId) await assertCard(p.cardId);
  await query(
    `UPDATE dbo.fixed_charges SET name=@name, amount_cents=@amt, card_id=@card, category_id=@cat, n_total=@n, month_offset=@moff, notes=@notes, updated_at=SYSUTCDATETIME() WHERE id=@id`,
    {
      id: t.int(id), name: t.str(next.name.trim().slice(0, 120)), amt: t.big(next.amountCents), card: t.int(p.cardId ?? cur.cardId),
      cat: t.int(p.categoryId === undefined ? cur.categoryId : p.categoryId), n: t.int(next.nTotal), moff: t.int((p.monthOffset ?? cur.monthOffset) ? 1 : 0),
      notes: t.str(p.notes === undefined ? cur.notes : p.notes?.trim().slice(0, 300) || null),
    },
  );
  const today = localDate(now);
  await postCharge(id, today);
  return projectFixed((await getFixedRow(id))!, today);
}

/** Termina un gasto fijo (p. ej. liquidaste el crédito antes): no se registra ningún cobro posterior a `on` (hoy por omisión). */
export async function endFixedCharge(id: number, now = new Date(), on?: string): Promise<FixedChargeView | null> {
  const today = localDate(now);
  const upd = await query("UPDATE dbo.fixed_charges SET ended_on=@on, updated_at=SYSUTCDATETIME() OUTPUT INSERTED.id WHERE id=@id", { id: t.int(id), on: t.date(on ?? today) });
  if (!upd.length) return null;
  return projectFixed((await getFixedRow(id))!, today);
}

/** Vuelve a activar uno terminado. */
export async function resumeFixedCharge(id: number, now = new Date()): Promise<FixedChargeView | null> {
  const upd = await query("UPDATE dbo.fixed_charges SET ended_on=NULL, updated_at=SYSUTCDATETIME() OUTPUT INSERTED.id WHERE id=@id", { id: t.int(id) });
  if (!upd.length) return null;
  const today = localDate(now);
  // Los cobros que cayeron mientras estuvo terminado no se registran de golpe: se da por hecho que ya no aplicaban.
  const row = (await getFixedRow(id))!;
  const skip = occurrencesBefore(row, today);
  if (skip > row.postedCount) await query("UPDATE dbo.fixed_charges SET posted_count=@n WHERE id=@id AND posted_count < @n", { id: t.int(id), n: t.int(skip) });
  await postCharge(id, today);
  return projectFixed((await getFixedRow(id))!, today);
}

/** Borra el gasto fijo. Sus cobros ya registrados se quedan como gastos normales, salvo `withTransactions`. */
export async function deleteFixedCharge(id: number, withTransactions = false): Promise<{ deleted: boolean; transactions: number }> {
  let n = 0;
  if (withTransactions) n = (await query("DELETE dbo.transactions OUTPUT DELETED.id WHERE fixed_charge_id=@id", { id: t.int(id) })).length;
  const gone = await query("DELETE dbo.fixed_charges OUTPUT DELETED.id WHERE id=@id", { id: t.int(id) });
  return { deleted: gone.length > 0, transactions: n };
}

const chargeHash = (id: number, seq: number) => createHash("sha256").update(`fixed|${id}|${seq}`).digest("hex");

/** Registra los cobros que ya tocan de UN gasto fijo. Devuelve cuántos insertó. Idempotente. */
async function postCharge(id: number, today: string): Promise<number> {
  const row = await getFixedRow(id);
  if (!row) return 0;
  const seqs = dueSeqs(row, today);
  if (!seqs.length) return 0;
  let inserted = 0;
  const norm = normalizeMerchant(row.name);
  for (const seq of seqs) {
    const on = occurrenceOn(row.firstOn, seq);
    const label = row.nTotal !== null ? `Gasto fijo · pago ${seq + 1} de ${row.nTotal}` : "Gasto fijo";
    try {
      await query(
        `INSERT dbo.transactions (occurred_at, occurred_date, amount_cents, merchant_raw, merchant_normalized, card_id, category_id, category_source, kind, source, sources, dedupe_hash, notes, fixed_charge_id, fixed_seq, is_fixed, assigned_month)
         VALUES (@at, @date, @amt, @raw, @norm, @card, @cat, @csrc, 'expense', 'manual', @srcs, @hash, @notes, @fid, @seq, 1, @am)`,
        {
          at: t.dt(cdmxAt(on)), date: t.date(on), amt: t.big(row.amountCents), raw: t.str(row.name), norm: t.str(norm), card: t.int(row.cardId),
          cat: t.int(row.categoryId), csrc: t.varchar(row.categoryId !== null ? "manual" : null), srcs: t.varchar(FIXED_SOURCE), hash: t.char(chargeHash(id, seq)),
          notes: t.str(label), fid: t.int(id), seq: t.int(seq), am: t.char(row.monthOffset ? assignedMonthOf(row, on) : null),
        },
      );
      inserted++;
    } catch (e) {
      if (!isUniqueViolation(e)) throw e; // otro proceso ya lo registró
    }
  }
  const upTo = seqs.at(-1)! + 1;
  await query("UPDATE dbo.fixed_charges SET posted_count=@n WHERE id=@id AND posted_count < @n", { id: t.int(id), n: t.int(upTo) });
  return inserted;
}

/** Registra los cobros que ya tocan de TODOS los gastos fijos. */
export async function postDueFixedCharges(now = new Date()): Promise<number> {
  const today = localDate(now);
  const rows = await listFixedRows();
  let n = 0;
  for (const r of rows) if (dueSeqs(r, today).length) n += await postCharge(r.id, today);
  return n;
}

const MIN_INTERVAL_MS = 5 * 60_000;
const g = globalThis as unknown as { __uzFixedLast?: number; __uzFixedRun?: Promise<void> };

/**
 * Como las alertas periódicas: no hay cron, así que abrir la app (o una llamada al MCP) registra los cobros del día. A lo más una vez
 * cada 5 min por proceso; es idempotente, así que dos instancias a la vez no duplican nada. Nunca lanza.
 */
export async function maybePostFixedCharges(now = new Date()): Promise<void> {
  if (g.__uzFixedRun) return g.__uzFixedRun;
  if (g.__uzFixedLast && now.getTime() - g.__uzFixedLast < MIN_INTERVAL_MS) return;
  g.__uzFixedLast = now.getTime();
  g.__uzFixedRun = postDueFixedCharges(now)
    .then(() => undefined)
    .catch((e) => {
      g.__uzFixedLast = undefined;
      console.error("[fixed] no se pudieron registrar los cobros:", (e as Error)?.message);
    })
    .finally(() => { g.__uzFixedRun = undefined; });
  return g.__uzFixedRun;
}

/** Para pruebas: olvida el último turno. */
export const resetFixedThrottle = () => { g.__uzFixedLast = undefined; };

/** Cobros fijos de un mes (cobrados y pendientes), para la proyección del mes. */
export async function fixedMonthLoad(month: string, now = new Date()) {
  return monthLoad(await listFixedRows(), month, localDate(now));
}
