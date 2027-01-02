import { z } from "zod";
import { scheduleTransactionAlerts } from "@/lib/alerts/schedule";
import { getCategorizer, type Categorizer } from "@/lib/categorizer";
import { MCP_SOURCE, mcpSourceTag, SOURCE_LABELS } from "@/lib/chat-sources";
import { query, t } from "@/lib/db/pool";
import { normalizeMerchant } from "@/lib/merchant";
import { isDebitCard, MSI_MAX, MSI_MIN } from "@/lib/msi";
import { matchCard } from "@/lib/repo/cards";
import { listCategories } from "@/lib/repo/categories";
import { createFixedCharge, deleteFixedCharge, endFixedCharge, FixedError, getFixedRow } from "@/lib/repo/fixed";
import { attachMsiPlan, MsiError, monthlyOf } from "@/lib/repo/manual-msi";
import { dedupeHash, getTransaction, ingestTransaction } from "@/lib/repo/transactions";
import { findDuplicates, type DupCandidate } from "@/lib/duplicates";
import { TIPO_OUT } from "@/lib/chat/tools";
import { sourcesLabel } from "@/lib/chat-sources";
import { AccountError, ACCOUNT_KINDS, createAccount, MAX_BALANCE_CENTS, updateAccount, type Account } from "@/lib/repo/accounts";
import { listGoals } from "@/lib/repo/goals";
import { dedupeHashExists, findSimilarExpenses } from "@/lib/repo/whatsapp";
import { localDate } from "@/lib/time";
import { isRealDate } from "@/lib/tx-filters";
import type { Card } from "@/lib/types";
import { eligibleCards, fold, matchCards } from "@/lib/whatsapp/cards";
import { CONFIRM_CENTS } from "@/lib/whatsapp/parse-expense";
import { addDays, cdmxAt, localTime } from "@/lib/whatsapp/when";
import { FIXED_MAX_PAYMENTS, nextDayOfMonth, occurrencesBefore } from "@/lib/fixed";
import { addMonthsIso } from "@/lib/msi";
import type { ToolOutcome } from "@/lib/chat/tools";

/**
 * Herramientas de ESCRITURA del servidor MCP: lo mismo que hace el bot de Telegram (registrar un gasto, a meses si aplica, y
 * deshacerlo), para asistentes como Muse. Solo las ven los clientes de `MCP_WRITE_CLIENTS`; el resto sigue siendo de solo lectura.
 *
 * Reglas (las mismas del bot): el gasto se guarda a precio completo con la etiqueta `mcp` (o `mcp-d` con fecha explícita), así que el
 * Atajo y el correo del banco lo confirman en vez de duplicarlo; si ya hay uno igual (misma tarjeta y monto en ±1 día) NO se registra
 * hasta que el asistente confirme con la persona (`allow_duplicate`); montos altos piden `confirmed`; débito no admite MSI.
 */

const MAX_CENTS = 1_000_000_00;
const MAX_AGE_DAYS = 400;
const DELETE_WINDOW_DAYS = 7;

const pesos = (cents: number) => Math.round(cents) / 100;
const cardOut = (c: Card) => ({ tarjeta: c.name, terminacion: c.last4 ?? null, debito: isDebitCard(c) });

class WriteError extends Error {
  constructor(message: string, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}

export type WriteDeps = { now: Date; client: string; categorizer?: Categorizer };

/**
 * Tarjeta por nombre, alias o terminación: primero exacta (`matchCard`), luego el mismo emparejador determinista del bot de Telegram
 * (por palabras completas y sinónimos del emisor: "amex" no cae en "Banamex"). Si queda ambigua o no hay ninguna, se devuelven las opciones.
 */
function resolveCard(ref: string, cards: Card[]): Card {
  const hit = matchCard(cards, ref);
  if (hit) return hit;
  const f = fold(ref);
  const hints = [...f.matchAll(/(?<![\p{L}\p{N}])(\d{3,4})(?![\p{L}\p{N}])/gu)].map((m) => m[1]);
  const m = matchCards(f, new Array(f.length).fill(false), cards, hints);
  if (m.ids.length === 1) return cards.find((c) => c.id === m.ids[0])!;
  const partial = cards.filter((c) => m.ids.includes(c.id));
  throw new WriteError(partial.length ? `"${ref.slice(0, 40)}" coincide con varias tarjetas; pregunta cuál` : `No encontré la tarjeta "${ref.slice(0, 40)}"`, { tarjetas: (partial.length ? partial : cards).map(cardOut) });
}

/** Tipo de movimiento que acepta el MCP (en español) → columna `kind`. Solo 'gasto' cuenta en los totales de gasto. */
const TIPO_IN = { gasto: "expense", pago_tarjeta: "card_payment", transferencia: "transfer", ahorro: "saving", ingreso: "income" } as const;
type Tipo = keyof typeof TIPO_IN;
const TIPOS = Object.keys(TIPO_IN) as [Tipo, ...Tipo[]];
const monthStr = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "mes inválido (usa YYYY-MM)");

const addSchema = z.strictObject({
  amount: z.number().positive().describe("Monto TOTAL en pesos MXN (p. ej. 249.90). En una compra a meses, el total de la compra, no la mensualidad."),
  merchant: z.string().trim().min(1).max(120).describe("Comercio o concepto tal como lo dijo la persona (p. ej. 'Oxxo', 'Liverpool', 'Uber')."),
  card: z.string().trim().min(1).max(60).describe("Tarjeta: nombre, alias o terminación de 4 dígitos (usa list_cards si no sabes cuáles hay)."),
  date: z.string().optional().describe("Fecha de la compra 'YYYY-MM-DD' (hora de Ciudad de México). Omítela si fue hoy: se usa la hora actual."),
  installments: z.number().int().min(MSI_MIN).max(MSI_MAX).optional().describe(`Compra a meses sin intereses: número de mensualidades (${MSI_MIN}–${MSI_MAX}). Omítelo si fue de contado.`),
  categoria: z.string().trim().min(1).max(60).optional().describe("Categoría (nombre de la app). Si se da, se respeta y no se autoasigna."),
  nota: z.string().trim().max(300).optional().describe("Nota libre."),
  tipo: z.enum(TIPOS.filter((x) => x !== "ingreso") as [Tipo, ...Tipo[]]).optional().describe("gasto (por omisión) | transferencia (entre cuentas propias) | pago_tarjeta | ahorro (cajitas, CETES…). Solo 'gasto' cuenta en los totales. Para ingresos usa add_income."),
  mes_asignado: monthStr.optional().describe("Mes al que corresponde si no es el de la fecha (p. ej. se cargó el 31-dic pero es de enero: '2027-01')."),
  fuera_de_meta: z.boolean().optional().describe("true = cuenta en el mes pero no contra el tope de gasto variable (regalos, extraordinarios)."),
  confirmed: z.boolean().optional().describe(`true solo si la persona YA confirmó un monto de $${(CONFIRM_CENTS / 100).toLocaleString("en-US")} o más.`),
  allow_duplicate: z.boolean().optional().describe("true solo si la persona confirmó que NO es ninguno de los posibles duplicados que add_expense reportó."),
});

const deleteSchema = z.strictObject({
  id: z.coerce.number().int().positive().describe("El id que devolvió add_expense o add_income."),
});

/** Categoría por nombre (exacta, o parcial si es única). */
async function resolveCategoryId(name: string): Promise<{ id: number; name: string }> {
  const cats = await listCategories();
  const n = normalizeMerchant(name);
  const exact = cats.filter((c) => normalizeMerchant(c.name) === n);
  const hits = exact.length ? exact : cats.filter((c) => normalizeMerchant(c.name).includes(n));
  if (hits.length === 1) return { id: hits[0].id, name: hits[0].name };
  throw new WriteError(hits.length ? `"${name.slice(0, 40)}" coincide con varias categorías; elige una` : `No existe la categoría "${name.slice(0, 40)}"`, { categorias: (hits.length ? hits : cats).map((c) => c.name) });
}

/** Gastos de ±7 días alrededor de la fecha (todas las tarjetas), para la detección de duplicados. */
async function dupPool(date: string): Promise<DupCandidate[]> {
  const rows = await query<{ id: number; d: string; merchant_raw: string; norm: string; cents: number; card_id: number; card: string }>(
    `SELECT TOP 300 x.id, CONVERT(char(10), x.occurred_date, 23) AS d, x.merchant_raw, x.merchant_normalized AS norm, CAST(x.amount_cents AS float) AS cents, x.card_id, c.name AS card
     FROM dbo.transactions x JOIN dbo.cards c ON c.id = x.card_id
     WHERE x.kind = 'expense' AND x.amount_cents > 0 AND x.occurred_date BETWEEN DATEADD(day, -7, @d) AND DATEADD(day, 7, @d) ORDER BY x.occurred_at DESC`,
    { d: t.date(date) },
  );
  return rows.map((r) => ({ id: Number(r.id), date: r.d, merchant: r.merchant_raw, merchantNorm: r.norm, cents: Number(r.cents), cardId: Number(r.card_id), card: r.card }));
}

async function addExpense(a: z.output<typeof addSchema>, d: WriteDeps) {
  const cents = Math.round(a.amount * 100);
  if (cents < 1 || cents > MAX_CENTS) throw new WriteError("Monto fuera de rango (de $0.01 a $1,000,000)");
  if (Math.abs(a.amount * 100 - cents) > 1e-6) throw new WriteError("El monto tiene más de 2 decimales");
  const kind = TIPO_IN[a.tipo ?? "gasto"];
  if (a.installments && kind !== "expense") throw new WriteError("Solo un gasto puede ir a meses sin intereses");
  const cards = await eligibleCards();
  if (!cards.length) throw new WriteError("No hay tarjetas activas en UzFinance");
  const card = resolveCard(a.card, cards);
  if (a.installments && isDebitCard(card)) throw new WriteError(`${card.name} es de débito: no tiene meses sin intereses`);
  const category = a.categoria ? await resolveCategoryId(a.categoria) : null;

  const today = localDate(d.now);
  let at = d.now;
  let dated = false;
  if (a.date && a.date !== today) {
    if (!isRealDate(a.date)) throw new WriteError("Fecha inválida (usa YYYY-MM-DD)");
    if (a.date > today) throw new WriteError("Esa fecha aún no llega");
    if (Date.parse(today) - Date.parse(a.date) > MAX_AGE_DAYS * 86_400_000) throw new WriteError("Esa fecha es de hace más de un año; regístralo desde la app");
    at = cdmxAt(a.date);
    dated = true;
  }
  if (cents >= CONFIRM_CENTS && !a.confirmed) {
    throw new WriteError(`Es un monto alto ($${pesos(cents).toLocaleString("en-US")}): confirma con la persona y vuelve a llamar con confirmed=true`, { necesita: "confirmed" });
  }

  const norm = normalizeMerchant(a.merchant);
  const hashOf = (seq?: number) => dedupeHash({ cardId: card.id, occurredAt: at, cents, merchantNormalized: norm, source: "manual", seq });
  let seq: number | undefined;
  if (!a.allow_duplicate) {
    const same = await findSimilarExpenses(card.id, cents, localDate(at), at);
    const hits = findDuplicates({ cents, cardId: card.id, date: localDate(at), merchantNorm: norm }, await dupPool(localDate(at)));
    if (hits.length) {
      const exact = same.find((y) => y.dedupeHash === hashOf()) ?? same[0];
      const motivos = [...new Set(hits.map((h) => h.reason))];
      throw new WriteError(
        `Posible duplicado (${motivos.join(", ")}). Muéstrale a la persona los candidatos; solo si confirma que es otro gasto, vuelve a llamar con allow_duplicate=true`,
        {
          necesita: "allow_duplicate",
          posibles_duplicados: hits.map((h) => ({
            motivo: h.reason,
            movimientos: h.items.map((c) => ({ id: c.id, fecha: c.date, comercio: c.merchant, monto: pesos(c.cents), tarjeta: c.card })),
            ...(h.reason === "suma_de_dos" ? { suma: pesos(h.items.reduce((s2, c) => s2 + c.cents, 0)) } : {}),
          })),
          // Compatibilidad: el primer candidato exacto como antes.
          ...(exact ? { existente: {
            id: exact.id, comercio: exact.merchant, monto: pesos(exact.amountCents), fecha: localDate(exact.occurredAt), hora: localTime(exact.occurredAt),
            via: exact.sources.split(",").map((s2) => SOURCE_LABELS[s2.trim()] ?? s2.trim()).join(" + "), a_meses: exact.planId !== null,
          } } : {}),
        },
      );
    }
  } else if (await dedupeHashExists(hashOf())) {
    seq = 1;
    while (seq < 20 && (await dedupeHashExists(hashOf(seq)))) seq++;
  }

  const categorizer = d.categorizer ?? (await getCategorizer());
  const notes = [a.nota, `MCP · ${d.client}`].filter(Boolean).join(" · ").slice(0, 500);
  const r = await ingestTransaction(
    {
      merchant: a.merchant, amountCents: cents, cardRef: card.name, cardId: card.id, occurredAt: at, seq, notes, sourcesTag: mcpSourceTag(dated), kind,
      ...(category ? { categoryName: category.name } : {}),
    },
    "manual",
    { categorizer, ...(category ? { categoryIdsByName: new Map([[category.name.toLowerCase(), category.id]]) } : {}) },
  );
  if (r.status !== "inserted") throw new WriteError("Ese gasto ya estaba registrado (misma tarjeta, monto, comercio y minuto)");
  if (category || a.mes_asignado || a.fuera_de_meta) {
    await query(
      `UPDATE dbo.transactions SET assigned_month=@am, off_budget=@offb ${category ? ", category_source='manual', category_confidence=NULL" : ""} WHERE id=@id`,
      { id: t.big(r.id), am: t.char(a.mes_asignado ?? null), offb: t.bit(!!a.fuera_de_meta) },
    );
  }
  if (kind === "expense") {
    try {
      scheduleTransactionAlerts(r.id);
    } catch (e) {
      console.error("[mcp] no se pudo programar las alertas:", (e as Error)?.message);
    }
  }
  let categoria: string | null = category?.name ?? null;
  if (!categoria && r.categoryId !== null) categoria = (await listCategories().catch(() => [])).find((k) => k.id === r.categoryId)?.name ?? null;

  let msi: Record<string, unknown> | null = null;
  if (a.installments) {
    try {
      const m = await attachMsiPlan({ txId: r.id, cardId: card.id, categoryId: r.categoryId, merchant: a.merchant, totalCents: cents, months: a.installments, purchaseYmd: localDate(at) });
      msi = { meses: m.n, mensualidad: pesos(m.monthlyCents), fechas_aproximadas: m.guessed };
    } catch (e) {
      console.error("[mcp] no se pudo crear el plan MSI:", ((e as Error)?.message ?? "").slice(0, 120));
      msi = { meses: a.installments, mensualidad: pesos(monthlyOf(cents, a.installments)), error: e instanceof MsiError ? e.message : "El gasto quedó guardado pero sin plan a meses; agrégalo desde la app" };
    }
  }
  return {
    registrado: true, id: r.id, comercio: a.merchant, monto: pesos(cents), tarjeta: card.name, fecha: localDate(at), hora: dated ? null : localTime(at),
    categoria, a_meses: msi, tipo: a.tipo ?? "gasto", mes_asignado: a.mes_asignado ?? localDate(at).slice(0, 7), fuera_de_meta: !!a.fuera_de_meta,
  };
}

/* ------------------------------------------------------------------ editar -- */

const updateSchema = z.strictObject({
  id: z.coerce.number().int().positive().describe("Id del movimiento (de search_transactions o add_expense)."),
  categoria: z.string().trim().min(1).max(60).nullable().optional().describe("Nueva categoría (nombre de la app); null = sin categoría."),
  nota: z.string().trim().max(300).nullable().optional().describe("Nueva nota; null = borrarla."),
  comercio: z.string().trim().min(1).max(120).optional().describe("Nuevo nombre del comercio."),
  tipo: z.enum(TIPOS).optional().describe("gasto | transferencia | pago_tarjeta | ahorro | ingreso. Solo 'gasto' cuenta en los totales."),
  mes_asignado: monthStr.nullable().optional().describe("Mes al que corresponde ('YYYY-MM'); null = el de la fecha de cargo."),
  fuera_de_meta: z.boolean().optional().describe("true = no cuenta contra el tope de gasto variable."),
  es_fijo: z.boolean().optional().describe("true = cuenta como gasto fijo en los desgloses."),
});

/** Movimiento completo tal como lo ve el cliente. */
async function txOut(id: number) {
  const x = await getTransaction(id);
  if (!x) return null;
  return {
    id: Number(x.id), fecha: x.occurred_date, monto: pesos(x.amount_cents), comercio: x.merchant_raw, tarjeta: x.card_name, categoria: x.category_name,
    nota: x.notes, tipo: TIPO_OUT[x.kind], mes_asignado: x.assigned_month ?? x.occurred_date.slice(0, 7), fuera_de_meta: x.off_budget,
    es_fijo: x.is_fixed, fijo_id: x.fixed_charge_id, a_meses: x.plan_id !== null, fuentes: sourcesLabel(x.sources),
  };
}

async function updateExpense(a: z.output<typeof updateSchema>) {
  const cur = await getTransaction(a.id);
  if (!cur) throw new WriteError("No existe ese movimiento");
  const sets: string[] = [];
  const params: Record<string, ReturnType<(typeof t)[keyof typeof t]>> = { id: t.big(a.id) };
  if (a.categoria !== undefined) {
    const cat = a.categoria === null ? null : await resolveCategoryId(a.categoria);
    sets.push("category_id=@cat, category_source=@csrc, category_confidence=NULL");
    params.cat = t.int(cat?.id ?? null);
    params.csrc = t.varchar(cat ? "manual" : null);
  }
  if (a.nota !== undefined) { sets.push("notes=@notes"); params.notes = t.str(a.nota || null); }
  if (a.comercio !== undefined) { sets.push("merchant_raw=@raw, merchant_normalized=@norm"); params.raw = t.str(a.comercio); params.norm = t.str(normalizeMerchant(a.comercio)); }
  if (a.tipo !== undefined) {
    if (a.tipo !== "gasto" && cur.plan_id !== null) throw new WriteError("Es una compra a meses: no puede dejar de ser gasto");
    sets.push("kind=@kind"); params.kind = t.varchar(TIPO_IN[a.tipo]);
  }
  if (a.mes_asignado !== undefined) {
    // Igual al mes de la fecha = sin mes asignado.
    const am = a.mes_asignado && a.mes_asignado !== cur.occurred_date.slice(0, 7) ? a.mes_asignado : null;
    sets.push("assigned_month=@am"); params.am = t.char(am);
  }
  if (a.fuera_de_meta !== undefined) { sets.push("off_budget=@offb"); params.offb = t.bit(a.fuera_de_meta); }
  if (a.es_fijo !== undefined) { sets.push("is_fixed=@fx"); params.fx = t.bit(a.es_fijo); }
  if (!sets.length) throw new WriteError("No hay nada que cambiar: da al menos un campo");
  await query(`UPDATE dbo.transactions SET ${sets.join(", ")} WHERE id=@id`, params);
  return { actualizado: true, movimiento: await txOut(a.id) };
}

/* ------------------------------------------------------------------ ingresos -- */

const incomeSchema = z.strictObject({
  fuente: z.string().trim().min(1).max(120).describe("De dónde viene: cliente, empleador, etc."),
  monto: z.number().positive().optional().describe("Monto recibido en MXN (bruto, antes de comisión). Omítelo si das monto_original y tipo_cambio."),
  moneda_original: z.string().regex(/^[A-Za-z]{3}$/).optional().describe("Moneda original si no fue en pesos (p. ej. 'USD')."),
  monto_original: z.number().positive().optional().describe("Monto en la moneda original."),
  tipo_cambio: z.number().positive().max(10_000).optional().describe("Pesos por unidad de la moneda original."),
  comision: z.number().min(0).optional().describe("Comisión cobrada, en MXN (se resta)."),
  monto_neto_mxn: z.number().positive().optional().describe("Lo que de verdad llegó a la cuenta, en MXN. Si lo das, manda sobre el cálculo."),
  fecha: z.string().optional().describe("Fecha 'YYYY-MM-DD'. Por omisión, hoy."),
  cuenta_destino: z.string().trim().min(1).max(60).describe("Cuenta donde cayó (nombre, alias o terminación; usa list_cards)."),
  nota: z.string().trim().max(300).optional(),
  mes_asignado: monthStr.optional().describe("Mes al que corresponde si no es el de la fecha."),
});

async function addIncome(a: z.output<typeof incomeSchema>, d: WriteDeps) {
  const c2 = (n: number) => Math.round(n * 100);
  const fee = a.comision !== undefined ? c2(a.comision) : 0;
  let gross: number | null = a.monto !== undefined ? c2(a.monto) : null;
  if (gross === null && a.monto_original !== undefined && a.tipo_cambio !== undefined) gross = Math.round(a.monto_original * a.tipo_cambio * 100);
  const net = a.monto_neto_mxn !== undefined ? c2(a.monto_neto_mxn) : gross !== null ? gross - fee : null;
  if (net === null) throw new WriteError("Falta el monto: da 'monto', o 'monto_original' con 'tipo_cambio', o 'monto_neto_mxn'");
  if (net < 1 || net > MAX_CENTS * 10) throw new WriteError("Monto neto fuera de rango");
  const card = resolveCard(a.cuenta_destino, await eligibleCards());
  const today = localDate(d.now);
  let at = d.now;
  let dated = false;
  if (a.fecha && a.fecha !== today) {
    if (!isRealDate(a.fecha)) throw new WriteError("Fecha inválida (usa YYYY-MM-DD)");
    if (a.fecha > today) throw new WriteError("Esa fecha aún no llega");
    at = cdmxAt(a.fecha);
    dated = true;
  }
  const r = await ingestTransaction(
    { merchant: a.fuente, amountCents: net, cardRef: card.name, cardId: card.id, occurredAt: at, kind: "income", notes: [a.nota, `MCP · ${d.client}`].filter(Boolean).join(" · ").slice(0, 500), sourcesTag: mcpSourceTag(dated) },
    "manual",
    { categorizer: d.categorizer ?? (await getCategorizer()) },
  );
  if (r.status !== "inserted") throw new WriteError("Ese ingreso ya estaba registrado (misma cuenta, monto, fuente y minuto)");
  const cur = a.moneda_original?.toUpperCase() ?? null;
  await query(
    "UPDATE dbo.transactions SET orig_currency=@cur, orig_amount_cents=@orig, fx_rate=@fx, fee_cents=@fee, assigned_month=@am WHERE id=@id",
    {
      id: t.big(r.id), cur: t.char(cur && cur !== "MXN" ? cur : null), orig: t.big(a.monto_original !== undefined ? c2(a.monto_original) : null),
      fx: t.fx(a.tipo_cambio ?? null), fee: t.big(a.comision !== undefined ? fee : null), am: t.char(a.mes_asignado ?? null),
    },
  );
  return {
    registrado: true, id: r.id, fuente: a.fuente, monto_neto_mxn: pesos(net), comision: pesos(fee), moneda_original: cur ?? "MXN",
    monto_original: a.monto_original ?? (gross !== null ? pesos(gross) : pesos(net)), tipo_cambio: a.tipo_cambio ?? null, fecha: localDate(at), cuenta_destino: card.name,
    nota: "Para deshacerlo usa delete_expense con este id.",
  };
}

/* ------------------------------------------------------------------ cuentas -- */

const accountSchema = z.strictObject({
  nombre: z.string().trim().min(1).max(80).describe("Nombre (p. ej. 'Cajita Nu', 'CETES', 'Efectivo')."),
  institucion: z.string().trim().max(80).optional(),
  tipo: z.enum(ACCOUNT_KINDS).describe("banco | ahorro | inversion | efectivo"),
  saldo: z.number().min(-MAX_BALANCE_CENTS / 100).max(MAX_BALANCE_CENTS / 100).describe("Saldo actual en MXN."),
  fecha: z.string().optional().describe("Fecha del saldo 'YYYY-MM-DD'. Por omisión, hoy."),
  metas: z.array(z.string().trim().min(1).max(80)).max(10).optional().describe("Nombres de metas de ahorro a las que se liga: su avance pasa a ser la suma de los saldos de sus cuentas."),
});

const balanceSchema = z.strictObject({
  id: z.number().int().positive().describe("Id de la cuenta (de list_accounts)."),
  saldo: z.number().min(-MAX_BALANCE_CENTS / 100).max(MAX_BALANCE_CENTS / 100).describe("Saldo nuevo en MXN."),
  fecha: z.string().optional().describe("Fecha del saldo 'YYYY-MM-DD'. Por omisión, hoy."),
  metas: z.array(z.string().trim().min(1).max(80)).max(10).optional().describe("Reemplaza las metas ligadas ([] = ninguna)."),
});

async function goalIdsByName(names: string[]): Promise<number[]> {
  const goals = await listGoals();
  return names.map((n) => {
    const f = normalizeMerchant(n);
    const hits = goals.filter((g) => normalizeMerchant(g.name) === f || normalizeMerchant(g.name).includes(f));
    if (hits.length !== 1) throw new WriteError(hits.length ? `"${n.slice(0, 40)}" coincide con varias metas` : `No existe la meta "${n.slice(0, 40)}"`, { metas: goals.map((g) => g.name) });
    return hits[0].id;
  });
}

function balanceDate(fecha: string | undefined, now: Date): string {
  const today = localDate(now);
  if (!fecha) return today;
  if (!isRealDate(fecha)) throw new WriteError("Fecha inválida (usa YYYY-MM-DD)");
  if (fecha > today) throw new WriteError("Esa fecha aún no llega");
  return fecha;
}

const accountOut = (x: Account) => ({ id: x.id, nombre: x.name, institucion: x.institution, tipo: x.kind, saldo: pesos(x.balanceCents), fecha_saldo: x.asOf, metas_ligadas: x.goalIds.length });

async function addAccount(a: z.output<typeof accountSchema>, d: WriteDeps) {
  try {
    const x = await createAccount({ name: a.nombre, institution: a.institucion ?? null, kind: a.tipo, balanceCents: Math.round(a.saldo * 100), asOf: balanceDate(a.fecha, d.now), goalIds: a.metas ? await goalIdsByName(a.metas) : undefined });
    return { registrada: true, cuenta: accountOut(x) };
  } catch (e) {
    if (e instanceof AccountError) throw new WriteError(e.message);
    throw e;
  }
}

async function updateBalance(a: z.output<typeof balanceSchema>, d: WriteDeps) {
  try {
    const x = await updateAccount(a.id, { balanceCents: Math.round(a.saldo * 100), asOf: balanceDate(a.fecha, d.now), goalIds: a.metas ? await goalIdsByName(a.metas) : undefined });
    if (!x) throw new WriteError("No existe esa cuenta");
    return { actualizada: true, cuenta: accountOut(x) };
  } catch (e) {
    if (e instanceof AccountError) throw new WriteError(e.message);
    throw e;
  }
}

/** Borra un gasto que registró el MCP, solo si nadie más lo ha confirmado (sigue siendo `mcp`/`mcp-d`) y es reciente. Con su plan MSI manual. */
async function deleteExpense(a: z.output<typeof deleteSchema>) {
  const gone = await query<{ id: number; plan_id: number | null; merchant_raw: string; cents: number }>(
    `DELETE dbo.transactions OUTPUT DELETED.id, DELETED.plan_id, DELETED.merchant_raw, CAST(DELETED.amount_cents AS float) AS cents
     WHERE id=@id AND sources IN (@s, @sd) AND created_at >= DATEADD(day, -@days, SYSUTCDATETIME())`,
    { id: t.big(a.id), s: t.varchar(MCP_SOURCE), sd: t.varchar(mcpSourceTag(true)), days: t.int(DELETE_WINDOW_DAYS) },
  );
  if (!gone.length) {
    const still = await query<{ sources: string }>("SELECT sources FROM dbo.transactions WHERE id=@id", { id: t.big(a.id) });
    if (!still.length) throw new WriteError("No existe ese gasto (quizá ya se borró)");
    throw new WriteError(`No lo borro: no lo registró el MCP, ya lo confirmó otra fuente o tiene más de ${DELETE_WINDOW_DAYS} días. Bórralo desde la app si de verdad sobra.`);
  }
  const plan = gone[0].plan_id;
  if (plan !== null) await query("DELETE dbo.installment_plans WHERE id=@p AND source='manual' AND NOT EXISTS (SELECT 1 FROM dbo.transactions WHERE plan_id=@p)", { p: t.int(Number(plan)) });
  return { borrado: true, id: Number(gone[0].id), comercio: gone[0].merchant_raw, monto: pesos(Number(gone[0].cents)) };
}

/* ------------------------------------------------------------------ gastos fijos -- */

const FIXED_UNDO_HOURS = 24;

const fixedSchema = z.strictObject({
  name: z.string().trim().min(1).max(120).describe("Concepto tal como lo dijo la persona (p. ej. 'Crédito auto', 'Renta', 'Colegiatura')."),
  amount: z.number().positive().describe("Monto de CADA cobro mensual en pesos MXN."),
  card: z.string().trim().min(1).max(60).describe("Tarjeta o cuenta de donde sale el cobro: nombre, alias o terminación (usa list_cards)."),
  first_date: z.string().optional().describe("Fecha del primer cobro 'YYYY-MM-DD'. Los siguientes caen el mismo día de cada mes. Omítela si das day_of_month."),
  day_of_month: z.number().int().min(1).max(31).optional().describe("Día del mes del cobro si no das first_date: el primer cobro es la próxima vez que llegue ese día (hoy incluido)."),
  payments: z.number().int().min(1).max(FIXED_MAX_PAYMENTS).optional().describe("Cuántos pagos en total (p. ej. 36 para 3 años). Omítelo si es indefinido (renta, seguro…) o si das end_date."),
  end_date: z.string().optional().describe("Fecha del último cobro 'YYYY-MM-DD' (alternativa a payments)."),
  month_offset: z.number().int().min(0).max(1).optional().describe("1 = se carga por adelantado y corresponde al mes siguiente (p. ej. se domicilia el 31-dic y es de enero)."),
  payments_done: z.number().int().min(0).max(FIXED_MAX_PAYMENTS).optional().describe("Solo con day_of_month: si ya lleva pagos hechos de un crédito que empezó antes, cuántos (el próximo cobro es el pago siguiente). Esos pagos NO se registran: ya están en sus movimientos. Con first_date no hace falta: los pagos anteriores a hoy se cuentan solos."),
  category: z.string().trim().max(60).optional().describe("Categoría (nombre exacto de la app). Omítela para que se elija sola."),
  confirmed: z.boolean().optional().describe("true solo si la persona ya confirmó monto, día y número de pagos."),
});

const fixedIdSchema = z.strictObject({ id: z.number().int().positive().describe("El id del gasto fijo (de add_fixed_expense o fixed_expenses).") });

async function addFixed(a: z.output<typeof fixedSchema>, d: WriteDeps) {
  const cents = Math.round(a.amount * 100);
  if (cents < 1 || cents > MAX_CENTS) throw new WriteError("Monto fuera de rango (de $0.01 a $1,000,000)");
  if (Math.abs(a.amount * 100 - cents) > 1e-6) throw new WriteError("El monto tiene más de 2 decimales");
  const cards = await eligibleCards();
  const card = resolveCard(a.card, cards);
  const today = localDate(d.now);
  let first: string;
  if (a.first_date) {
    if (!isRealDate(a.first_date)) throw new WriteError("Fecha inválida (usa YYYY-MM-DD)");
    first = a.first_date;
  } else if (a.day_of_month) {
    first = nextDayOfMonth(today, a.day_of_month);
  } else throw new WriteError("Falta la fecha del primer cobro (first_date) o el día del mes (day_of_month)");
  if (a.payments_done && !a.first_date) {
    if (a.payments !== undefined && a.payments_done >= a.payments) throw new WriteError("Ya lleva todos los pagos: no hay nada que registrar");
    first = addMonthsIso(first, -a.payments_done);
  }
  if (first > addDays(today, 400)) throw new WriteError("El primer cobro está a más de un año; regístralo más adelante");
  let payments = a.payments;
  if (a.end_date) {
    if (a.payments !== undefined) throw new WriteError("Da payments o end_date, no ambos");
    if (!isRealDate(a.end_date) || a.end_date < first) throw new WriteError("end_date inválida o anterior al primer cobro");
    payments = occurrencesBefore({ firstOn: first, nTotal: null, endedOn: null }, addDays(a.end_date, 1));
  }
  if (!a.confirmed) {
    throw new WriteError("Confirma con la persona el monto, la tarjeta, el día y el número de pagos; luego vuelve a llamar con confirmed=true", {
      necesita: "confirmed",
      resumen: { nombre: a.name, monto_mensual: pesos(cents), tarjeta: card.name, primer_cobro: first, dia_de_cobro: Number(first.slice(8)), pagos: payments ?? "sin fin", cuenta_en_mes_siguiente: !!a.month_offset, ya_pagados: a.payments_done ?? 0 },
    });
  }
  const categoryId = a.category ? (await resolveCategoryId(a.category)).id : null;
  try {
    const r = await createFixedCharge({ name: a.name, amountCents: cents, cardId: card.id, categoryId, firstOn: first, nTotal: payments ?? null, notes: `MCP · ${d.client}`, monthOffset: a.month_offset }, d.now);
    const c = r.charge;
    return {
      registrado: true, id: c.id, nombre: c.name, monto_mensual: pesos(c.amountCents), tarjeta: card.name, categoria: c.categoryName,
      primer_cobro: c.firstOn, dia_de_cobro: Number(c.firstOn.slice(8)), pagos_totales: c.nTotal, siguiente_cobro: c.nextOn, ultimo_cobro: c.lastOn ?? "sin fin",
      cobros_registrados_ahora: r.posted, pagos_anteriores_no_registrados: r.skippedPast,
      nota: "Cada cobro se registra como gasto el día que toca. Los anteriores a hoy no se registran (se asume que ya están en sus movimientos).",
    };
  } catch (e) {
    if (e instanceof FixedError) throw new WriteError(e.message);
    throw e;
  }
}

async function endFixed(a: z.output<typeof fixedIdSchema>, d: WriteDeps) {
  const c = await endFixedCharge(a.id, d.now);
  if (!c) throw new WriteError("No existe ese gasto fijo");
  return { terminado: true, id: c.id, nombre: c.name, pagos_hechos: c.paid, nota: "Ya no se registrarán cobros posteriores a hoy. Los ya registrados se quedan." };
}

/**
 * Borra un gasto fijo: ya no se registran más cobros. Los cobros ya registrados se quedan como gastos normales (sí pasaron), salvo un alta
 * equivocada del propio MCP en las últimas 24 h, que se deshace completa.
 */
async function deleteFixed(a: z.output<typeof fixedIdSchema>) {
  const row = await getFixedRow(a.id);
  if (!row) throw new WriteError("No existe ese gasto fijo");
  const fresh = (await query("SELECT 1 AS x FROM dbo.fixed_charges WHERE id=@id AND notes LIKE N'MCP ·%' AND created_at >= DATEADD(hour, -@h, SYSUTCDATETIME())", { id: t.int(a.id), h: t.int(FIXED_UNDO_HOURS) })).length > 0;
  const r = await deleteFixedCharge(a.id, fresh);
  return { borrado: r.deleted, id: a.id, nombre: row.name, cobros_borrados: r.transactions, nota: fresh ? "Era un alta reciente del MCP: se deshizo completa." : "Los cobros ya registrados se quedan como gastos normales." };
}

async function listCardsTool() {
  return { tarjetas: (await eligibleCards()).map(cardOut), nota: "Las de débito no admiten meses sin intereses." };
}

type WriteTool = { name: string; title: string; description: string; schema: z.ZodType; destructive: boolean; readOnly: boolean; run: (args: never, d: WriteDeps) => Promise<unknown> };

const TOOLS: WriteTool[] = [
  {
    name: "list_cards", title: "Tarjetas", readOnly: true, destructive: false,
    description: "Tarjetas activas a las que se puede cargar un gasto (nombre, terminación y si es de débito).",
    schema: z.strictObject({}), run: () => listCardsTool(),
  },
  {
    name: "add_expense", title: "Registrar gasto", readOnly: false, destructive: false,
    description:
      "Registra un gasto en UzFinance (como el bot de Telegram): monto total, comercio, tarjeta y, opcionalmente, fecha y meses sin intereses. " +
      "Antes de llamarla ten claros los tres datos; si falta alguno, pregúntalo. Si responde con `necesita`, pregunta a la persona y vuelve a " +
      "llamar con ese campo en true; nunca lo pongas en true sin preguntar. Devuelve el `id` para poder deshacerlo con delete_expense.",
    schema: addSchema, run: (a: z.output<typeof addSchema>, d) => addExpense(a, d),
  },
  {
    name: "delete_expense", title: "Deshacer gasto", readOnly: false, destructive: true,
    description: `Deshace un gasto que registraste con add_expense (por su id), p. ej. si la persona dice "no, bórralo". Solo funciona con gastos del MCP de los últimos ${DELETE_WINDOW_DAYS} días que ninguna otra fuente haya confirmado.`,
    schema: deleteSchema, run: (a: z.output<typeof deleteSchema>) => deleteExpense(a),
  },
  {
    name: "add_fixed_expense", title: "Registrar gasto fijo", readOnly: false, destructive: false,
    description:
      "Da de alta un GASTO FIJO mensual (crédito, renta, colegiatura, seguro, mensualidad de un préstamo…): el mismo monto cada mes el mismo día, " +
      "por un número de pagos o sin fin. Cada cobro cuenta como gasto el día que toca. No es para compras a meses sin intereses (usa add_expense con installments). " +
      "La primera llamada sin confirmed devuelve `necesita: confirmed` con un resumen: léeselo a la persona y solo si confirma, vuelve a llamar con confirmed=true.",
    schema: fixedSchema, run: (a: z.output<typeof fixedSchema>, d) => addFixed(a, d),
  },
  {
    name: "end_fixed_expense", title: "Terminar gasto fijo", readOnly: false, destructive: false,
    description: "Termina un gasto fijo (p. ej. liquidó el crédito o canceló la renta): ya no se registran cobros después de hoy. Los cobros ya registrados se quedan.",
    schema: fixedIdSchema, run: (a: z.output<typeof fixedIdSchema>, d) => endFixed(a, d),
  },
  {
    name: "delete_fixed_expense", title: "Deshacer gasto fijo", readOnly: false, destructive: true,
    description: `Borra un gasto fijo (ya no se registran cobros). Los cobros ya registrados se quedan como gastos, salvo si lo diste de alta por error con add_fixed_expense en las últimas ${FIXED_UNDO_HOURS} h (se deshace completo). Si solo terminó (liquidado, cancelado), mejor end_fixed_expense.`,
    schema: fixedIdSchema, run: (a: z.output<typeof fixedIdSchema>) => deleteFixed(a),
  },
  {
    name: "update_expense", title: "Editar movimiento", readOnly: false, destructive: false,
    description: "Edita un movimiento por su id (de search_transactions o add_expense): categoria, nota, comercio, tipo (gasto | transferencia | pago_tarjeta | ahorro | ingreso), mes_asignado, fuera_de_meta, es_fijo. Devuelve el movimiento actualizado completo.",
    schema: updateSchema, run: (a: z.output<typeof updateSchema>) => updateExpense(a),
  },
  {
    name: "add_income", title: "Registrar ingreso", readOnly: false, destructive: false,
    description: "Registra un ingreso: fuente (cliente o empleador), monto en MXN o monto_original + moneda_original + tipo_cambio, comisión, neto recibido, fecha y cuenta_destino. Cuenta en income_summary y en el flujo neto; nunca en los totales de gasto. Se deshace con delete_expense.",
    schema: incomeSchema, run: (a: z.output<typeof incomeSchema>, d) => addIncome(a, d),
  },
  {
    name: "add_account", title: "Registrar cuenta", readOnly: false, destructive: false,
    description: "Registra una cuenta o instrumento con saldo (banco, ahorro/cajita, inversión/CETES, efectivo) y, opcionalmente, la liga a metas de ahorro (su avance pasa a ser la suma de sus saldos). Revisa list_accounts antes para no duplicarla.",
    schema: accountSchema, run: (a: z.output<typeof accountSchema>, d) => addAccount(a, d),
  },
  {
    name: "update_account_balance", title: "Actualizar saldo", readOnly: false, destructive: false,
    description: "Actualiza el saldo de una cuenta (id de list_accounts) a una fecha; opcionalmente reemplaza las metas ligadas. Las metas ligadas se recalculan solas.",
    schema: balanceSchema, run: (a: z.output<typeof balanceSchema>, d) => updateBalance(a, d),
  },
];

const BY_NAME = new Map(TOOLS.map((x) => [x.name, x]));
export const WRITE_TOOL_NAMES = new Set(BY_NAME.keys());

export const MCP_WRITE_TOOLS = TOOLS.map((x) => {
  const inputSchema = z.toJSONSchema(x.schema, { io: "input" }) as Record<string, unknown>;
  delete inputSchema.$schema;
  return {
    name: x.name, title: x.title, description: x.description, inputSchema,
    annotations: { title: x.title, readOnlyHint: x.readOnly, destructiveHint: x.destructive, idempotentHint: x.readOnly, openWorldHint: false },
  };
});

/** Ejecuta una herramienta de escritura. Nunca lanza: un error vuelve como texto para que el asistente lo explique o pregunte. */
export async function executeWriteTool(name: string, rawArgs: string, d: WriteDeps): Promise<ToolOutcome> {
  const tool = BY_NAME.get(name);
  if (!tool) return { ok: false, content: JSON.stringify({ error: `Herramienta desconocida: ${name}` }) };
  let args: unknown;
  try { args = rawArgs.trim() ? JSON.parse(rawArgs) : {}; } catch { return { ok: false, content: JSON.stringify({ error: "Los argumentos no son JSON válido" }) }; }
  const parsed = tool.schema.safeParse(args ?? {});
  if (!parsed.success) return { ok: false, content: JSON.stringify({ error: "Argumentos inválidos", detalle: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(raíz)"}: ${i.message}`) }) };
  try {
    return { ok: true, content: JSON.stringify(await tool.run(parsed.data as never, d)) };
  } catch (e) {
    if (e instanceof WriteError) return { ok: false, content: JSON.stringify({ error: e.message, ...e.extra }) };
    console.error(`[mcp] herramienta ${name} falló:`, ((e as Error)?.message ?? "").slice(0, 160));
    return { ok: false, content: JSON.stringify({ error: "No pude guardar en este momento; reintenta en unos segundos" }) };
  }
}
