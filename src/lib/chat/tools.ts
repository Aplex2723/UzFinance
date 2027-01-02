import { z } from "zod";
import { cleanLabel, STATUS_TEXT } from "@/lib/goals-recap";
import { goalWhen, isFixedCategory, KIND_LABEL, PRIORITY_LABEL } from "@/lib/goals";
import { ISSUER_LABEL, monthLabel, shiftMonth } from "@/lib/format";
import type { ToolSpec } from "@/lib/llm/stream";
import { addMonthsIso, billDate } from "@/lib/msi";
import { normalizeMerchant } from "@/lib/merchant";
import { getRecurring } from "@/lib/repo/stats";
import { matchCard } from "@/lib/repo/cards";
import { assignedMonthOf, hasOccurrence, occurrenceOn, upcoming } from "@/lib/fixed";
import { ACCOUNT_KIND_LABEL, listAccounts, liquidTotal } from "@/lib/repo/accounts";
import { listGoals } from "@/lib/repo/goals";
import { cardTotals, categoryTotals, incomeRows, merchantTotals, monthCategoryTotals, monthTotals, periodBreakdown, seriesTotals, type Breakdown } from "@/lib/repo/chat-queries";
import { getFixedOverview } from "@/lib/repo/fixed";
import { getMonthRecap } from "@/lib/repo/month-recap";
import { getGoalsOverview } from "@/lib/repo/goals-plan";
import { getInsights } from "@/lib/repo/insights";
import { getMsi } from "@/lib/repo/plans";
import { getMonthlyIncome } from "@/lib/repo/settings";
import { getTransactionSummary, listTransactions } from "@/lib/repo/transactions";
import { currentMonth, daysInMonth, localDate, monthRange } from "@/lib/time";
import { diffDays, isRealDate, isRealMonth, rangeDays, rangeError, SORT_IDS } from "@/lib/tx-filters";
import { previousPeriod, pctChange } from "@/lib/tx-summary";
import type { Card, Category } from "@/lib/types";
import { calculate, CalcError } from "./calc";

/**
 * Herramientas de UzChat: el modelo NO ve la base de datos, solo pide estas consultas (de solo lectura) y recibe su resultado. Todo
 * monto sale en PESOS (número con 2 decimales) y toda fecha como YYYY-MM-DD, para que pueda citarlos tal cual o pasarlos a `calculate`.
 * Lo que puede ver (comercios, montos por movimiento) lo decidió el dueño: ver docs/GUIA.md. Nunca notas, códigos de autorización
 * ni números de cuenta.
 */
export type ToolCtx = { now: Date; categories: Category[]; cards: Card[] };

type Tool<S extends z.ZodType> = {
  name: string;
  /** Texto en español que ve la persona mientras la herramienta corre. */
  label: string;
  description: string;
  schema: S;
  run: (args: z.output<S>, ctx: ToolCtx) => Promise<unknown>;
};
type AnyTool = { name: string; label: string; description: string; schema: z.ZodType; run: (args: never, ctx: ToolCtx) => Promise<unknown> };
const defineTool = <S extends z.ZodType>(t: Tool<S>): AnyTool => t as unknown as AnyTool;

/** Centavos → pesos con 2 decimales. */
const pesos = (cents: number) => Math.round(cents) / 100;
const pct = (n: number | null) => (n === null || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);
const share = (part: number, whole: number) => (whole > 0 ? pct((part / whole) * 100) : null);

/* ------------------------------------------------------------------ periodo -- */

const dateStr = z.string().refine(isRealDate, "fecha inválida (usa YYYY-MM-DD)");
const monthStr = z.string().refine(isRealMonth, "mes inválido (usa YYYY-MM)");

const periodFields = {
  month: monthStr.optional().describe("Un mes completo, 'YYYY-MM'. Si es el mes en curso cubre del día 1 a hoy."),
  from: dateStr.optional().describe("Inicio del rango, 'YYYY-MM-DD'."),
  to: dateStr.optional().describe("Fin del rango (incluido), 'YYYY-MM-DD'. Por omisión, hoy."),
};

export class ToolArgError extends Error {}

/** month | from/to | nada (= mes en curso a la fecha). Lo que aún no llega se recorta a hoy. */
export function resolvePeriod(a: { month?: string; from?: string; to?: string }, today: string): { from: string; to: string } {
  if (a.month && (a.from || a.to)) throw new ToolArgError("Usa 'month' o 'from'/'to', no ambos");
  let from: string;
  let to: string;
  if (a.month) {
    ({ from, to } = monthRange(a.month));
  } else if (a.from || a.to) {
    if (!a.from) throw new ToolArgError("Si das 'to' también da 'from'");
    from = a.from;
    to = a.to ?? today;
  } else {
    from = `${currentMonth(new Date(`${today}T12:00:00Z`))}-01`;
    to = today;
  }
  if (from > today) throw new ToolArgError("Ese periodo aún no llega");
  if (to > today) to = today;
  const err = rangeError(from, to);
  if (err) throw new ToolArgError(err);
  return { from, to };
}

/** Tipo de movimiento, como lo ve el cliente (en español). */
export const TIPO_OUT = { expense: "gasto", card_payment: "pago_tarjeta", transfer: "transferencia", saving: "ahorro", income: "ingreso" } as const;

/** Rango que PUEDE ser futuro (calendario de cargos): mes | desde/hasta (alias en inglés month/from/to). Máximo ~13 meses. */
function resolveRange(a: { month?: string; from?: string; to?: string }, today: string): { from: string; to: string } {
  if (a.month && (a.from || a.to)) throw new ToolArgError("Usa 'mes' o 'desde'/'hasta', no ambos");
  if (a.month) return monthRange(a.month);
  if (!a.from && !a.to) return monthRange(currentMonth(new Date(`${today}T12:00:00Z`)));
  const from = a.from ?? today;
  const to = a.to ?? addMonthsIso(from, 1);
  if (to < from) throw new ToolArgError("'hasta' es anterior a 'desde'");
  if (rangeDays(from, to) > 400) throw new ToolArgError("Rango máximo: 13 meses");
  return { from, to };
}

const periodOut = (r: { from: string; to: string }) => ({ desde: r.from, hasta: r.to, dias: rangeDays(r.from, r.to) });

/** Campos del desglose (aditivos en spending_summary y month_overview). Solo 'gasto' cuenta: pagos de tarjeta, transferencias y ahorro nunca. */
const breakdownOut = (b: Breakdown) => ({
  total_gasto: pesos(b.totalCents),
  total_fijos: pesos(b.fixedCents),
  total_variable: pesos(b.variableCents),
  total_fuera_de_meta: pesos(b.offBudgetCents),
  total_variable_en_meta: pesos(b.variableInBudgetCents),
  total_ingresos: pesos(b.incomeCents),
  flujo_neto: pesos(b.netFlowCents),
});

/** Una sola coincidencia o error: exacta primero; si no, parcial solo cuando es única (nunca "la primera que se parezca"). */
function pickOne<T extends { name: string }>(ref: string, items: T[], what: string): T {
  const n = normalizeMerchant(ref);
  if (n.length < 2) throw new ToolArgError(`${what} inválida: "${cleanLabel(ref)}". Opciones: ${items.map((c) => c.name).join(", ")}`);
  const exact = items.filter((c) => normalizeMerchant(c.name) === n);
  const partial = exact.length ? exact : items.filter((c) => normalizeMerchant(c.name).includes(n));
  if (partial.length === 1) return partial[0];
  throw new ToolArgError(
    partial.length
      ? `"${cleanLabel(ref)}" coincide con varias (${partial.map((c) => c.name).join(", ")}); elige una`
      : `No existe ${what.toLowerCase()} "${cleanLabel(ref)}". Opciones: ${items.map((c) => c.name).join(", ")}`,
  );
}

/** Categoría por nombre (sin acentos ni mayúsculas). "sin categoría" = ninguna. */
function findCategory(name: string, cats: Category[]): { id: number | "none"; name: string } {
  if (/^sin categor/i.test(name.trim())) return { id: "none", name: "Sin categoría" };
  const c = pickOne(name, cats, "Categoría");
  return { id: c.id, name: c.name };
}

function findCard(ref: string, cards: Card[]): Card {
  return matchCard(cards, ref) ?? pickOne(ref, cards, "Tarjeta");
}

/* ------------------------------------------------------------ herramientas -- */

const TOOLS: AnyTool[] = [
  defineTool({
    name: "spending_summary",
    label: "Revisando tus gastos",
    description: "Resumen del gasto en un periodo: total (con desglose fijos / variable / fuera de meta / variable en meta, ingresos registrados y flujo neto), número de compras, ticket y promedio diario, compra más grande, comercio con más gasto y comparación con el periodo equivalente anterior. Úsala para '¿cuánto gasté…?'.",
    schema: z.object(periodFields),
    run: async (a, ctx) => {
      const today = localDate(ctx.now);
      const r = resolvePeriod(a, today);
      const [s, b] = await Promise.all([getTransactionSummary({ from: r.from, to: r.to, kind: "expense" }, { today }), periodBreakdown(r.from, r.to)]);
      const days = rangeDays(r.from, r.to);
      return {
        periodo: periodOut(r),
        total_gastado: pesos(s.totalCents),
        ...breakdownOut(b),
        movimientos: s.count,
        compras: s.purchaseCount,
        reembolsos: pesos(s.refundCents),
        ticket_promedio: s.avgTicketCents === null ? null : pesos(s.avgTicketCents),
        promedio_diario: pesos(s.totalCents / days),
        compra_mas_grande: s.topPurchase && { comercio: cleanLabel(s.topPurchase.merchant), monto: pesos(s.topPurchase.cents), fecha: s.topPurchase.date, tarjeta: s.topPurchase.card },
        comercio_con_mas_gasto: s.topMerchant && { comercio: cleanLabel(s.topMerchant.merchant), gastado: pesos(s.topMerchant.cents), compras: s.topMerchant.count },
        periodo_anterior_comparable: s.previous && {
          desde: s.previous.from, hasta: s.previous.to, total_gastado: pesos(s.previous.totalCents),
          diferencia: pesos(s.totalCents - s.previous.totalCents), cambio_porcentual: pct(s.previous.comparison?.pct ?? null),
        },
      };
    },
  }),

  defineTool({
    name: "month_overview",
    label: "Analizando el mes",
    description: "Cómo va un mes frente al ingreso mensual: gastado (con desglose fijos / variable / fuera de meta / variable en meta), ingresos registrados y flujo neto, % del ingreso, ahorro o déficit, proyección al cierre, cuánto puedes gastar al día lo que resta, días sin gasto, día y día de la semana más caros, e historial de los últimos meses. Úsala para '¿cómo voy este mes?'.",
    schema: z.object({ month: monthStr.optional().describe("'YYYY-MM'. Por omisión, el mes en curso.") }),
    run: async (a, ctx) => {
      const month = a.month ?? currentMonth(ctx.now);
      const today = localDate(ctx.now);
      const mr = monthRange(month);
      const [i, b] = await Promise.all([getInsights(month, ctx.now), periodBreakdown(mr.from, mr.to < today ? mr.to : today)]);
      const prevSame = i.categoryDeltas.reduce((s, c) => s + c.prevCents, 0);
      return {
        mes: i.month,
        situacion: i.isCurrent ? `mes en curso, va el día ${i.elapsedDays} de ${i.daysInMonth}` : "mes cerrado",
        ingreso_mensual: i.income > 0 ? pesos(i.income) : null,
        gastado: pesos(i.spent),
        ...breakdownOut(b),
        porcentaje_del_ingreso_gastado: pct(i.usedPct),
        ahorro_o_deficit_hasta_hoy: i.income > 0 ? pesos(i.saved) : null,
        ...(i.isCurrent ? { proyeccion_al_cierre: pesos(i.projected), porcentaje_del_ingreso_proyectado: pct(i.projectedPct), puedes_gastar_al_dia_lo_que_resta: i.dailyAllowance === null ? null : pesos(i.dailyAllowance), dias_restantes: i.remainingDays } : {}),
        gasto_mismo_periodo_mes_anterior: prevSame > 0 ? pesos(prevSame) : null,
        promedio_por_dia: pesos(i.avgPerDay),
        compras: i.count,
        ticket_promedio: pesos(i.avgTicket),
        dias_sin_gasto: i.noSpendDays,
        dia_de_mayor_gasto: i.topDay && { fecha: i.topDay.date, monto: pesos(i.topDay.cents) },
        dia_de_la_semana_mas_caro: i.topWeekday && { dia: i.topWeekday.name, monto: pesos(i.topWeekday.cents) },
        ultimos_meses: i.history.slice(-7).filter((h) => h.spent > 0).map((h) => ({ mes: h.month, gastado: pesos(h.spent), porcentaje_del_ingreso: pct(h.usedPct) })),
      };
    },
  }),

  defineTool({
    name: "spending_by_category",
    label: "Agrupando por categoría",
    description: "Gasto por categoría en un periodo, de mayor a menor, con porcentaje del total y cambio contra el periodo equivalente anterior. Úsala para '¿en qué gasto más?'.",
    schema: z.object({ ...periodFields, limit: z.coerce.number().int().min(1).max(30).default(12).describe("Cuántas categorías listar (por omisión 12).") }),
    run: async (a, ctx) => {
      const today = localDate(ctx.now);
      const r = resolvePeriod(a, today);
      const prevP = previousPeriod({ from: r.from, to: r.to }, today);
      const [cur, prev] = await Promise.all([categoryTotals(r.from, r.to), prevP ? categoryTotals(prevP.from, prevP.to) : Promise.resolve([])]);
      const prevBy = new Map(prev.map((c) => [c.name, c.cents]));
      const total = cur.reduce((s, c) => s + c.cents, 0);
      const shown = cur.filter((c) => c.cents !== 0).slice(0, a.limit);
      const rest = cur.filter((c) => c.cents !== 0).slice(a.limit);
      return {
        periodo: periodOut(r),
        total_gastado: pesos(total),
        periodo_anterior: prevP && { desde: prevP.from, hasta: prevP.to },
        categorias: shown.map((c) => ({
          categoria: cleanLabel(c.name), gastado: pesos(c.cents), movimientos: c.count, porcentaje_del_total: share(c.cents, total),
          ...(prevP ? { periodo_anterior: pesos(prevBy.get(c.name) ?? 0), cambio_porcentual: pct(pctChange(c.cents, prevBy.get(c.name) ?? 0)) } : {}),
        })),
        ...(rest.length ? { otras_categorias: { cantidad: rest.length, gastado: pesos(rest.reduce((s, c) => s + c.cents, 0)) } } : {}),
      };
    },
  }),

  defineTool({
    name: "spending_by_card",
    label: "Comparando tarjetas",
    description: "Gasto por tarjeta en un periodo (cuánto cargaste a cada una y qué porcentaje del total).",
    schema: z.object(periodFields),
    run: async (a, ctx) => {
      const r = resolvePeriod(a, localDate(ctx.now));
      const rows = await cardTotals(r.from, r.to);
      const total = rows.reduce((s, c) => s + c.cents, 0);
      return {
        periodo: periodOut(r), total_gastado: pesos(total),
        tarjetas: rows.map((c) => ({ tarjeta: cleanLabel(c.name), emisor: ISSUER_LABEL[c.issuer as keyof typeof ISSUER_LABEL] ?? c.issuer, gastado: pesos(c.cents), movimientos: c.count, porcentaje_del_total: share(c.cents, total) })),
      };
    },
  }),

  defineTool({
    name: "top_merchants",
    label: "Buscando comercios",
    description: "Comercios donde más gastaste en un periodo (opcionalmente solo de una categoría), con total y número de compras. Úsala para '¿dónde gasto más?' o '¿cuánto gasté en <comercio>?' junto con search_transactions.",
    schema: z.object({
      ...periodFields,
      category: z.string().max(60).optional().describe("Nombre de una categoría para limitar la lista (ver la lista de categorías en el contexto)."),
      limit: z.coerce.number().int().min(1).max(25).default(10),
    }),
    run: async (a, ctx) => {
      const r = resolvePeriod(a, localDate(ctx.now));
      const cat = a.category ? findCategory(a.category, ctx.categories) : undefined;
      const rows = await merchantTotals(r.from, r.to, { categoryId: cat?.id, limit: a.limit });
      return { periodo: periodOut(r), ...(cat ? { categoria_filtrada: cleanLabel(cat.name) } : {}), comercios: rows.map((m) => ({ comercio: cleanLabel(m.merchant), categoria: m.category ? cleanLabel(m.category) : null, gastado: pesos(m.cents), compras: m.count })) };
    },
  }),

  defineTool({
    name: "spending_over_time",
    label: "Revisando la tendencia",
    description: "Serie del gasto por mes, semana (empieza en lunes) o día, para ver tendencias y compararlos. Por omisión: los últimos 6 meses por mes (con ingreso y ahorro estimado de cada mes). Solo aparecen periodos con movimientos.",
    schema: z.object({ ...periodFields, grain: z.enum(["month", "week", "day"]).optional().describe("Agrupar por mes, semana o día. Por omisión se elige según el largo del periodo.") }),
    run: async (a, ctx) => {
      const today = localDate(ctx.now);
      const noPeriod = !a.month && !a.from && !a.to;
      const r = noPeriod ? { from: `${shiftMonth(currentMonth(ctx.now), -5)}-01`, to: today } : resolvePeriod(a, today);
      const days = rangeDays(r.from, r.to);
      const grain = a.grain ?? (noPeriod ? "month" : days <= 31 ? "day" : days <= 120 ? "week" : "month");
      if (grain === "day" && days > 93) throw new ToolArgError("Por día solo hasta 93 días; usa grain 'week' o 'month'");
      if (grain === "week" && days > 400) throw new ToolArgError("Por semana solo hasta ~13 meses; usa grain 'month'");
      const [pts, income] = await Promise.all([seriesTotals(r.from, r.to, grain), grain === "month" ? getMonthlyIncome() : Promise.resolve(0)]);
      const total = pts.reduce((s, p) => s + p.cents, 0);
      return {
        periodo: periodOut(r), agrupado_por: grain, total_gastado: pesos(total),
        promedio_por_periodo_con_gasto: pts.length ? pesos(total / pts.length) : 0,
        ...(grain === "month" && income > 0 ? { ingreso_mensual_vigente: pesos(income), nota: "El ingreso es una sola cifra vigente (no el de cada mes); el mes en curso está incompleto." } : {}),
        serie: pts.map((p) => ({ periodo: p.period, gastado: pesos(p.cents), movimientos: p.count, ...(grain === "month" && income > 0 ? { ahorro_estimado: pesos(income - p.cents) } : {}) })),
      };
    },
  }),

  defineTool({
    name: "search_transactions",
    label: "Buscando movimientos",
    description: "Busca movimientos concretos por comercio, categoría, tarjeta, monto o periodo. Devuelve cuántos coinciden, el monto TOTAL de todos los que coinciden y los primeros N. Úsala para '¿cuánto gasté en Uber?', '¿cuál fue mi compra más grande?', '¿cuándo fue la última vez que…?'.",
    schema: z.object({
      ...periodFields,
      q: z.string().trim().max(100).optional().describe("Texto a buscar en el nombre del comercio (nunca en las notas)."),
      category: z.string().max(60).optional().describe("Nombre de la categoría."),
      card: z.string().max(60).optional().describe("Nombre, alias o últimos 4 dígitos de la tarjeta."),
      min_amount: z.coerce.number().min(0).max(100_000_000).optional().describe("Monto mínimo en pesos (se compara sin signo: un reembolso de -500 cuenta como 500)."),
      max_amount: z.coerce.number().min(0).max(100_000_000).optional().describe("Monto máximo en pesos (sin signo)."),
      only_purchases: z.boolean().optional().describe("true = solo cargos, sin reembolsos (los reembolsos tienen monto negativo). Por omisión es true al ordenar por monto."),
      sort: z.enum(SORT_IDS).default("recent").describe("recent = más recientes, oldest, amount_desc = más caros primero, amount_asc."),
      limit: z.coerce.number().int().min(1).max(25).default(10),
    }),
    run: async (a, ctx) => {
      const today = localDate(ctx.now);
      const hasPeriod = !!(a.month || a.from || a.to);
      const r = hasPeriod ? resolvePeriod(a, today) : null;
      const cat = a.category ? findCategory(a.category, ctx.categories) : undefined;
      const card = a.card ? findCard(a.card, ctx.cards) : undefined;
      const purchasesOnly = a.only_purchases ?? a.sort.startsWith("amount");
      const filter = {
        kind: "expense" as const,
        qMerchantOnly: true,
        purchasesOnly,
        ...(r ? { from: r.from, to: r.to } : {}),
        ...(a.q ? { q: a.q } : {}),
        ...(cat ? { categoryId: cat.id } : {}),
        ...(card ? { cardIds: [card.id] } : {}),
        ...(a.min_amount !== undefined ? { minCents: Math.round(a.min_amount * 100) } : {}),
        ...(a.max_amount !== undefined ? { maxCents: Math.round(a.max_amount * 100) } : {}),
      };
      const [list, sum] = await Promise.all([listTransactions({ ...filter, sort: a.sort, limit: a.limit }), getTransactionSummary(filter, { today })]);
      return {
        periodo: r ? periodOut(r) : "todo el historial",
        filtros_aplicados: { comercio_contiene: a.q ?? null, categoria: cat ? cleanLabel(cat.name) : null, tarjeta: card ? cleanLabel(card.name) : null, solo_cargos_sin_reembolsos: purchasesOnly },
        coincidencias: list.total,
        monto_total_de_todas_las_coincidencias: pesos(sum.totalCents),
        mostrando: list.rows.length,
        movimientos: list.rows.map((x) => ({
          id: Number(x.id), fecha: x.occurred_date, monto: pesos(x.amount_cents), comercio: cleanLabel(x.merchant_raw), categoria: x.category_name ? cleanLabel(x.category_name) : null,
          tarjeta: cleanLabel(x.card_name), a_meses_sin_intereses: x.plan_id !== null,
          tipo: TIPO_OUT[x.kind], es_fijo: x.is_fixed, fijo_id: x.fixed_charge_id, fuera_de_meta: x.off_budget, mes_asignado: x.assigned_month ?? x.occurred_date.slice(0, 7),
        })),
      };
    },
  }),

  defineTool({
    name: "installments_msi",
    label: "Revisando tus MSI",
    description: "Compras a meses sin intereses (MSI) y planes a meses: cuánto se cobra este mes, saldo por pagar, cuándo terminas de pagar todo, cada plan vigente y el calendario de cobros de los próximos meses.",
    schema: z.object({}),
    run: async (_a, ctx) => {
      const m = await getMsi(ctx.now);
      return {
        se_cobra_este_mes: pesos(m.loadNow),
        porcentaje_del_ingreso: pct(m.loadPct),
        saldo_total_por_pagar: pesos(m.remainingTotal),
        saldo_con_intereses: pesos(m.interestPending),
        terminas_de_pagar_todo: m.freeMonth,
        planes_vigentes: m.active.map((p) => ({
          comercio: cleanLabel(p.merchant), tarjeta: cleanLabel(p.cardName), mensualidad: pesos(p.monthlyCents), mensualidades_cobradas: p.paid, mensualidades_totales: p.nTotal,
          saldo_pendiente: pesos(p.pendingNow), monto_original: pesos(p.originalCents), con_intereses: p.withInterest, siguiente_cobro: p.nextBillOn, ultimo_cobro: p.endOn,
        })),
        calendario_proximos_meses: m.schedule.filter((s) => !s.past && s.total > 0).slice(0, 8).map((s) => ({ mes: s.month, se_cobra: pesos(s.total) })),
      };
    },
  }),

  defineTool({
    name: "savings_goals",
    label: "Revisando tus metas",
    description: "Metas de ahorro del usuario con su avance y predicción (¿llega a tiempo?, ¿cuánto falta liberar al mes?), más su capacidad de ahorro mensual (ingreso − gasto típico), escenarios de recortar gasto y las categorías con más gasto promedio.",
    schema: z.object({}),
    run: async (_a, ctx) => {
      const o = await getGoalsOverview(ctx.now);
      const c = o.capacity;
      return {
        ingreso_mensual: pesos(c.income),
        gasto_tipico_mensual: pesos(c.avgSpend),
        excedente_mensual_tipico: pesos(c.surplus),
        excedente_en_un_mes_de_gasto_alto: pesos(c.surplusLow),
        meses_de_historial_usados: c.months,
        base_de_la_estimacion: c.basis === "history" ? "promedio de meses cerrados" : c.basis === "current" ? "proyección del mes en curso" : "sin datos suficientes (falta ingreso o gastos)",
        metas: o.summary.plans.map((p) => ({
          nombre: cleanLabel(p.goal.name), tipo: KIND_LABEL[p.goal.kind], prioridad: PRIORITY_LABEL[p.goal.priority], monto_meta: pesos(p.goal.targetCents), ahorrado: pesos(p.goal.savedCents),
          falta: pesos(p.progress.remaining), fecha_limite: goalWhen(p.goal), apartar_al_mes_para_llegar: pesos(p.needPerMonth), estado: STATUS_TEXT[p.status],
          fecha_estimada_con_tu_excedente: p.projectedDate, meses_de_atraso: p.monthsLate, falta_liberar_al_mes: pesos(p.gapPerMonth),
        })),
        para_cumplir_todas_a_tiempo: o.summary.extraNeeded > 0 ? { liberar_al_mes: pesos(o.summary.extraNeeded), porcentaje_del_gasto: pct(o.summary.cutPct) } : null,
        si_recortas_gasto: o.scenarios.filter((s) => s.cutPct > 0).map((s) => ({ recorte: `${s.cutPct}%`, metas_a_tiempo: `${s.onTime} de ${s.active}`, termina_la_ultima: s.lastDate })),
        categorias_de_mayor_gasto_al_mes: o.categories.slice(0, 6).map((k) => ({ categoria: cleanLabel(k.name), promedio_mensual: pesos(k.avg) })),
      };
    },
  }),

  defineTool({
    name: "savings_simulation",
    label: "Simulando tu ahorro",
    description: "Simula una meta de ahorro nueva ('quiero ahorrar $X en N meses / para tal fecha'): cuánto hay que apartar al mes, si alcanza con lo que sobra hoy, cuánto falta liberar, en cuánto tiempo llegarías sin recortar y de qué categorías se puede recortar. Da 'months' o 'target_date'.",
    schema: z.object({
      target_amount: z.coerce.number().positive().max(1_000_000_000).describe("Monto que se quiere juntar, en pesos."),
      months: z.coerce.number().int().min(1).max(240).optional().describe("En cuántos meses."),
      target_date: dateStr.optional().describe("Fecha límite 'YYYY-MM-DD' (alternativa a months)."),
      already_saved: z.coerce.number().min(0).max(1_000_000_000).default(0).describe("Lo que ya se tiene ahorrado para esta meta, en pesos."),
    }),
    run: async (a, ctx) => {
      const today = localDate(ctx.now);
      if (a.months === undefined && !a.target_date) throw new ToolArgError("Falta 'months' o 'target_date'");
      let months = a.months;
      if (months === undefined) {
        const left = diffDays(today, a.target_date!);
        if (left <= 0) throw new ToolArgError("La fecha límite ya pasó");
        months = Math.max(1, Math.ceil(left / 30.4375));
      }
      const [o, msi] = await Promise.all([getGoalsOverview(ctx.now), getMsi(ctx.now)]);
      const c = o.capacity;
      const remaining = Math.max(0, Math.round(a.target_amount * 100) - Math.round(a.already_saved * 100));
      const need = Math.ceil(remaining / months);
      const base = {
        meta: pesos(a.target_amount), ya_ahorrado: pesos(a.already_saved), falta: pesos(remaining), meses: months,
        hay_que_apartar_al_mes: pesos(need), porcentaje_del_ingreso: c.income > 0 ? pct((need / c.income) * 100) : null,
      };
      if (c.basis === "none") return { ...base, sin_datos: "Falta el ingreso mensual o no hay gastos registrados: no se puede estimar cuánto te sobra al mes." };
      const shortfall = Math.max(0, need - c.surplus);
      const monthsAtSurplus = c.surplus > 0 ? Math.ceil(remaining / c.surplus) : null;
      const disc = o.categories.filter((k) => k.avg > 0 && !isFixedCategory(k.name)).slice(0, 5);
      const discTotal = disc.reduce((s, k) => s + k.avg, 0);
      return {
        ...base,
        ingreso_mensual: pesos(c.income),
        gasto_tipico_mensual: pesos(c.avgSpend),
        excedente_mensual_tipico: pesos(c.surplus),
        excedente_en_un_mes_de_gasto_alto: pesos(c.surplusLow),
        alcanza_sin_recortar: c.surplus >= need,
        alcanza_incluso_en_un_mes_de_gasto_alto: c.surplusLow >= need,
        falta_liberar_al_mes: pesos(shortfall),
        falta_liberar_como_porcentaje_del_gasto: c.avgSpend > 0 ? pct((shortfall / c.avgSpend) * 100) : null,
        sin_recortar_llegarias_en_meses: monthsAtSurplus,
        sin_recortar_llegarias_hacia: monthsAtSurplus !== null && monthsAtSurplus <= 240 ? addMonthsIso(today, monthsAtSurplus).slice(0, 7) : null,
        se_cobra_por_msi_este_mes: pesos(msi.loadNow),
        terminas_de_pagar_msi: msi.freeMonth,
        donde_recortar: disc.map((k) => ({ categoria: cleanLabel(k.name), promedio_mensual: pesos(k.avg), liberas_con_10_por_ciento: pesos(k.avg * 0.1), liberas_con_20_por_ciento: pesos(k.avg * 0.2), liberas_con_30_por_ciento: pesos(k.avg * 0.3) })),
        recortando_todas_esas_categorias: discTotal > 0 ? { al_10_por_ciento: pesos(discTotal * 0.1), al_20_por_ciento: pesos(discTotal * 0.2), al_30_por_ciento: pesos(discTotal * 0.3) } : null,
        nota: "El excedente no considera otras metas ya registradas; revisa savings_goals si importa. Las categorías fijas (servicios, salud, impuestos…) no se sugieren para recorte.",
      };
    },
  }),

  defineTool({
    name: "recurring_charges",
    label: "Buscando cargos recurrentes",
    description: "Cargos que se repiten (suscripciones, servicios, domiciliaciones): comercios con cargo en al menos 3 de los últimos 6 meses y monto parecido, con su promedio y total mensual aproximado.",
    schema: z.object({}),
    run: async (_a, ctx) => {
      const rows = await getRecurring(ctx.now);
      return {
        total_mensual_aproximado: pesos(rows.reduce((s, r) => s + r.avgCents, 0)),
        cargos: rows.map((r) => ({ comercio: cleanLabel(r.merchant), tarjeta: cleanLabel(r.card), meses_con_cargo_de_los_ultimos_6: r.months, monto_promedio: pesos(r.avgCents), ultimo_cargo: r.last, ultimo_monto: pesos(r.lastCents) })),
      };
    },
  }),

  defineTool({
    name: "list_fixed_expenses",
    label: "Revisando tus gastos fijos",
    description: "Gastos fijos que la persona dio de alta (crédito, renta, colegiatura, seguro…): cuánto paga al mes en total, cada uno con su monto, día de cobro, pagos hechos y restantes, saldo por pagar y fecha del último pago, qué se cobró y qué falta cobrar este mes, y los cobros de los próximos 30 días. Distintos de los MSI (installments_msi) y de los cargos recurrentes detectados solos (recurring_charges).",
    schema: z.object({ include_finished: z.boolean().optional().describe("true = incluir también los terminados o ya liquidados.") }),
    run: async (a, ctx) => {
      const o = await getFixedOverview(ctx.now);
      const list = a.include_finished ? o.charges : o.active;
      const byId = new Map(o.charges.map((c) => [c.id, c]));
      return {
        total_mensual_vigente: pesos(o.monthlyCents),
        saldo_por_pagar_de_los_que_tienen_fin: pesos(o.remainingCents),
        terminas_el_ultimo_con_fin: o.lastEnd,
        este_mes: { ya_cobrado: pesos(o.thisMonth.chargedCents), falta_cobrar: pesos(o.thisMonth.pendingCents) },
        gastos_fijos: list.map((c) => ({
          id: c.id, nombre: cleanLabel(c.name), monto_mensual: pesos(c.amountCents), tarjeta_o_cuenta: cleanLabel(c.cardName), categoria: c.categoryName ? cleanLabel(c.categoryName) : null,
          dia_de_cobro: Number(c.firstOn.slice(8)), primer_cobro: c.firstOn, estado: c.status === "active" ? "vigente" : c.status === "ended" ? "terminado" : "liquidado",
          pagos_hechos: c.paid, pagos_totales: c.nTotal, pagos_restantes: c.remaining, saldo_por_pagar: c.remainingCents === null ? null : pesos(c.remainingCents),
          siguiente_cobro: c.nextOn, ultimo_cobro: c.lastOn ?? (c.status === "active" ? "sin fin" : null),
        })),
        proximos_30_dias: upcoming(o.charges, o.today, 30).map((u) => ({ fecha: u.on, nombre: cleanLabel(byId.get(u.id)?.name ?? u.name), monto: pesos(u.cents) })),
      };
    },
  }),

  defineTool({
    name: "monthly_history",
    label: "Revisando meses pasados",
    description: "Resumen mes por mes de los meses pasados (por omisión los últimos 6 más el actual; hasta 24): total gastado, compras, promedio diario, % del ingreso, ahorro estimado, cuánto fue de gastos fijos y de compras a MSI, reembolsos, las 3 categorías con más gasto y el cambio contra el mes anterior. Úsala para '¿cómo me fue los últimos meses?', '¿cuál fue mi mes más caro?' o '¿cuánto gasté en agosto?'.",
    schema: z.object({
      months: z.coerce.number().int().min(1).max(24).default(6).describe("Cuántos meses hacia atrás además del que termina en 'until' (por omisión 6)."),
      until: monthStr.optional().describe("Último mes a incluir, 'YYYY-MM'. Por omisión el mes en curso."),
    }),
    run: async (a, ctx) => {
      const cur = currentMonth(ctx.now);
      const until = a.until && a.until < cur ? a.until : cur;
      const first = shiftMonth(until, -a.months);
      const today = localDate(ctx.now);
      const to = until === cur ? today : monthRange(until).to;
      const from = `${first}-01`;
      const [rows, cats, income] = await Promise.all([monthTotals(from, to), monthCategoryTotals(from, to), getMonthlyIncome()]);
      const byMonth = new Map(rows.map((r) => [r.month, r]));
      const out = [];
      let prev: number | null = null;
      for (let m = first; m <= until; m = shiftMonth(m, 1)) {
        const r = byMonth.get(m);
        const cents = r?.cents ?? 0;
        const days = m === cur ? Number(today.slice(8)) : daysInMonth(m);
        const top = cats.filter((c) => c.month === m && c.cents > 0).sort((x, y) => y.cents - x.cents).slice(0, 3);
        out.push({
          mes: m, nombre: monthLabel(m), ...(m === cur ? { en_curso: `va el día ${days} de ${daysInMonth(m)}` } : {}),
          gastado: pesos(cents), compras: r?.purchases ?? 0, promedio_diario: pesos(days > 0 ? cents / days : 0),
          porcentaje_del_ingreso: income > 0 ? pct((cents / income) * 100) : null, ahorro_estimado: income > 0 ? pesos(income - cents) : null,
          gastos_fijos: pesos(r?.fixedCents ?? 0), compras_a_msi_precio_completo: pesos(r?.msiCents ?? 0), reembolsos: pesos(r?.refundCents ?? 0),
          top_categorias: top.map((c) => ({ categoria: cleanLabel(c.name), gastado: pesos(c.cents), porcentaje: share(c.cents, cents) })),
          cambio_vs_mes_anterior: prev !== null && m !== cur ? pct(pctChange(cents, prev)) : null,
        });
        prev = cents;
      }
      const closed = out.filter((o) => !("en_curso" in o) && o.gastado > 0);
      const avg = closed.length ? closed.reduce((s, o) => s + o.gastado, 0) / closed.length : null;
      const max = closed.reduce<(typeof closed)[number] | null>((b, o) => (!b || o.gastado > b.gastado ? o : b), null);
      const min = closed.reduce<(typeof closed)[number] | null>((b, o) => (!b || o.gastado < b.gastado ? o : b), null);
      return {
        ingreso_mensual_vigente: income > 0 ? pesos(income) : null,
        promedio_meses_cerrados: avg === null ? null : Math.round(avg * 100) / 100,
        mes_mas_caro: max && { mes: max.mes, gastado: max.gastado },
        mes_mas_barato: min && { mes: min.mes, gastado: min.gastado },
        meses: out,
        nota: "Los MSI cuentan a precio completo el mes de la compra (así los registra la app); los gastos fijos, el día de cada cobro.",
      };
    },
  }),

  defineTool({
    name: "compare_months",
    label: "Comparando meses",
    description: "Compara dos meses: total, compras, y qué categorías y comercios subieron o bajaron más (y comercios nuevos). Si uno es el mes en curso, por omisión compara el mismo número de días de ambos para que sea justo. Úsala para '¿por qué gasté más en octubre que en septiembre?'.",
    schema: z.object({
      month_a: monthStr.describe("Mes base, 'YYYY-MM' (normalmente el anterior)."),
      month_b: monthStr.describe("Mes a comparar, 'YYYY-MM' (normalmente el más reciente)."),
      same_period: z.boolean().optional().describe("true = cortar ambos al mismo día del mes (por omisión true si uno es el mes en curso)."),
    }),
    run: async (a, ctx) => {
      const today = localDate(ctx.now);
      const cur = currentMonth(ctx.now);
      if (a.month_a > cur || a.month_b > cur) throw new ToolArgError("Ese mes aún no llega");
      if (a.month_a === a.month_b) throw new ToolArgError("Elige dos meses distintos");
      const same = a.same_period ?? (a.month_a === cur || a.month_b === cur);
      const cutDay = same ? Math.min(...[a.month_a, a.month_b].map((m) => (m === cur ? Number(today.slice(8)) : daysInMonth(m)))) : 31;
      const span = (m: string) => {
        const last = Math.min(cutDay, daysInMonth(m), m === cur ? Number(today.slice(8)) : 31);
        return { from: `${m}-01`, to: `${m}-${String(last).padStart(2, "0")}` };
      };
      const A = span(a.month_a);
      const B = span(a.month_b);
      const [catA, catB, merA, merB, totA, totB] = await Promise.all([
        categoryTotals(A.from, A.to), categoryTotals(B.from, B.to),
        merchantTotals(A.from, A.to, { limit: 60 }), merchantTotals(B.from, B.to, { limit: 60 }),
        monthTotals(A.from, A.to), monthTotals(B.from, B.to),
      ]);
      const ta = totA[0]?.cents ?? 0;
      const tb = totB[0]?.cents ?? 0;
      const catMap = new Map<string, { a: number; b: number }>();
      for (const c of catA) catMap.set(c.name, { a: c.cents, b: 0 });
      for (const c of catB) catMap.set(c.name, { a: catMap.get(c.name)?.a ?? 0, b: c.cents });
      const catDiffs = [...catMap.entries()].filter(([, v]) => v.b !== v.a).sort(([, x], [, y]) => Math.abs(y.b - y.a) - Math.abs(x.b - x.a)).slice(0, 10)
        .map(([name, v]) => ({ categoria: cleanLabel(name), mes_a: pesos(v.a), mes_b: pesos(v.b), diferencia: pesos(v.b - v.a), cambio_porcentual: pct(pctChange(v.b, v.a)) }));
      const mA = new Map(merA.map((m) => [normalizeMerchant(m.merchant), m]));
      const mB = new Map(merB.map((m) => [normalizeMerchant(m.merchant), m]));
      const keys = new Set([...mA.keys(), ...mB.keys()]);
      const merDiffs = [...keys].map((k) => ({ k, name: (mB.get(k) ?? mA.get(k))!.merchant, a: mA.get(k)?.cents ?? 0, b: mB.get(k)?.cents ?? 0 }));
      const fmt = (m: (typeof merDiffs)[number]) => ({ comercio: cleanLabel(m.name), mes_a: pesos(m.a), mes_b: pesos(m.b), diferencia: pesos(m.b - m.a) });
      return {
        mes_a: { mes: a.month_a, desde: A.from, hasta: A.to, gastado: pesos(ta), compras: totA[0]?.purchases ?? 0, gastos_fijos: pesos(totA[0]?.fixedCents ?? 0) },
        mes_b: { mes: a.month_b, desde: B.from, hasta: B.to, gastado: pesos(tb), compras: totB[0]?.purchases ?? 0, gastos_fijos: pesos(totB[0]?.fixedCents ?? 0) },
        mismo_numero_de_dias: same,
        diferencia: pesos(tb - ta), cambio_porcentual: pct(pctChange(tb, ta)),
        categorias_que_mas_cambiaron: catDiffs,
        comercios_que_mas_subieron: merDiffs.filter((m) => m.b - m.a > 0).sort((x, y) => (y.b - y.a) - (x.b - x.a)).slice(0, 8).map(fmt),
        comercios_que_mas_bajaron: merDiffs.filter((m) => m.b - m.a < 0).sort((x, y) => (x.b - x.a) - (y.b - y.a)).slice(0, 8).map(fmt),
        comercios_nuevos_en_mes_b: merDiffs.filter((m) => m.a === 0 && m.b > 0).sort((x, y) => y.b - x.b).slice(0, 8).map((m) => ({ comercio: cleanLabel(m.name), gastado: pesos(m.b) })),
        nota: "Comercios: solo los 60 con más gasto de cada mes.",
      };
    },
  }),

  defineTool({
    name: "month_recap",
    label: "Leyendo el análisis del mes",
    description: "El análisis escrito del mes que la persona generó con IA en la app (si existe), con la fecha en que se generó. Para las cifras actualizadas usa month_overview.",
    schema: z.object({ month: monthStr.optional().describe("'YYYY-MM'. Por omisión, el mes anterior.") }),
    run: async (a, ctx) => {
      const month = a.month ?? shiftMonth(currentMonth(ctx.now), -1);
      const r = await getMonthRecap(month);
      if (!r) return { mes: month, analisis: null, nota: "No hay análisis guardado de ese mes; usa month_overview y monthly_history para las cifras." };
      return { mes: month, generado: r.at.slice(0, 10), analisis: r.text.slice(0, 6000), nota: "Texto generado en su momento: las cifras pudieron cambiar después (usa month_overview para las actuales)." };
    },
  }),

  defineTool({
    name: "upcoming_charges",
    label: "Revisando próximos cargos",
    description: "Calendario de cargos esperados en un rango (por omisión el mes en curso completo): mensualidades MSI vigentes, gastos fijos programados y cargos recurrentes detectados (estimados). Cada uno con fecha, concepto, monto, origen y si ya pasó; más total_esperado y desglose por origen. Úsala para '¿cuánto del mes ya está comprometido?'.",
    schema: z.object({
      mes: monthStr.optional().describe("Un mes completo 'YYYY-MM' (puede ser futuro)."),
      desde: dateStr.optional().describe("Inicio 'YYYY-MM-DD'."),
      hasta: dateStr.optional().describe("Fin 'YYYY-MM-DD' (incluido)."),
      month: monthStr.optional().describe("Alias de 'mes'."),
      from: dateStr.optional().describe("Alias de 'desde'."),
      to: dateStr.optional().describe("Alias de 'hasta'."),
    }),
    run: async (a, ctx) => {
      const today = localDate(ctx.now);
      const r = resolveRange({ month: a.mes ?? a.month, from: a.desde ?? a.from, to: a.hasta ?? a.to }, today);
      const [msi, fixed, rec] = await Promise.all([getMsi(ctx.now), getFixedOverview(ctx.now), getRecurring(ctx.now)]);
      type Item = { fecha: string; concepto: string; monto: number; origen: "msi" | "fijo" | "recurrente"; tarjeta: string | null; ya_paso: boolean; estimado?: boolean; mes_asignado?: string };
      const items: Item[] = [];
      for (const p of msi.active) {
        for (let i = 1; i <= p.nTotal; i++) {
          const on = billDate(p, i);
          if (on > r.to) break;
          if (on >= r.from) items.push({ fecha: on, concepto: `${cleanLabel(p.merchant)} (MSI ${i}/${p.nTotal})`, monto: pesos(p.monthlyCents), origen: "msi", tarjeta: cleanLabel(p.cardName), ya_paso: on <= today });
        }
      }
      for (const c of fixed.charges) {
        for (let k = 0; hasOccurrence(c, k); k++) {
          const on = occurrenceOn(c.firstOn, k);
          if (on > r.to) break;
          if (on >= r.from) items.push({ fecha: on, concepto: cleanLabel(c.name) + (c.nTotal ? ` (${k + 1}/${c.nTotal})` : ""), monto: pesos(c.amountCents), origen: "fijo", tarjeta: cleanLabel(c.cardName), ya_paso: on <= today, ...(c.monthOffset ? { mes_asignado: assignedMonthOf(c, on) } : {}) });
        }
      }
      // Recurrentes detectados: el siguiente cargo se estima un mes después del último (y así sucesivamente).
      for (const x of rec) {
        for (let k = 1; k <= 14; k++) {
          const on = addMonthsIso(x.last, k);
          if (on > r.to) break;
          if (on >= r.from) items.push({ fecha: on, concepto: cleanLabel(x.merchant), monto: pesos(x.avgCents), origen: "recurrente", tarjeta: cleanLabel(x.card), ya_paso: on <= today, estimado: true });
        }
      }
      items.sort((x, y) => x.fecha.localeCompare(y.fecha) || x.concepto.localeCompare(y.concepto));
      const sum = (o?: Item["origen"]) => Math.round(items.filter((i) => !o || i.origen === o).reduce((s2, i) => s2 + i.monto * 100, 0)) / 100;
      return {
        periodo: { desde: r.from, hasta: r.to },
        total_esperado: sum(), total_msi: sum("msi"), total_fijos: sum("fijo"), total_recurrentes: sum("recurrente"),
        falta_por_cargar: Math.round(items.filter((i) => !i.ya_paso).reduce((s2, i) => s2 + i.monto * 100, 0)) / 100,
        cargos: items.slice(0, 120),
        nota: "Los recurrentes son estimados (promedio de los últimos meses). Los gastos fijos ya cobrados también están en tus movimientos.",
      };
    },
  }),

  defineTool({
    name: "income_summary",
    label: "Revisando tus ingresos",
    description: "Ingresos registrados en un periodo (por omisión el mes en curso): total neto en MXN y desglose por fuente (cliente o empleador) con monto original, moneda, tipo de cambio, comisión y neto, más el flujo neto (ingresos − gasto).",
    schema: z.object(periodFields),
    run: async (a, ctx) => {
      const r = resolvePeriod(a, localDate(ctx.now));
      const [rows, b] = await Promise.all([incomeRows(r.from, r.to), periodBreakdown(r.from, r.to)]);
      const bySource = new Map<string, typeof rows>();
      for (const x of rows) bySource.set(x.source, [...(bySource.get(x.source) ?? []), x]);
      return {
        periodo: periodOut(r),
        total_neto: pesos(b.incomeCents), total_gasto: pesos(b.totalCents), flujo_neto: pesos(b.netFlowCents),
        por_fuente: [...bySource.entries()].map(([src, xs]) => ({
          fuente: cleanLabel(src), neto_mxn: pesos(xs.reduce((s2, x) => s2 + x.netCents, 0)), comisiones: pesos(xs.reduce((s2, x) => s2 + (x.feeCents ?? 0), 0)),
          movimientos: xs.map((x) => ({ id: x.id, fecha: x.date, neto_mxn: pesos(x.netCents), moneda_original: x.origCurrency ?? "MXN", monto_original: x.origCents === null ? pesos(x.netCents) : pesos(x.origCents), tipo_cambio: x.fxRate, comision: x.feeCents === null ? null : pesos(x.feeCents), cuenta_destino: cleanLabel(x.account) })),
        })).sort((x, y) => y.neto_mxn - x.neto_mxn),
        nota: rows.length ? undefined : "No hay ingresos registrados en el periodo (se registran con add_income).",
      };
    },
  }),

  defineTool({
    name: "list_accounts",
    label: "Revisando tus cuentas",
    description: "Cuentas e instrumentos con saldo (banco, ahorro/cajitas, inversión/CETES, efectivo): saldo, institución, fecha del saldo y metas ligadas, más el total de patrimonio líquido y por tipo.",
    schema: z.object({}),
    run: async () => {
      const [accs, goals] = await Promise.all([listAccounts(), listGoals()]);
      const gname = new Map(goals.map((g) => [g.id, g.name]));
      const byKind = Object.fromEntries(Object.keys(ACCOUNT_KIND_LABEL).map((k) => [k, pesos(accs.filter((x) => x.kind === k).reduce((s2, x) => s2 + x.balanceCents, 0))]));
      return {
        patrimonio_liquido: pesos(liquidTotal(accs)), por_tipo: byKind,
        cuentas: accs.map((x) => ({ id: x.id, nombre: cleanLabel(x.name), institucion: x.institution ? cleanLabel(x.institution) : null, tipo: x.kind, saldo: pesos(x.balanceCents), fecha_saldo: x.asOf, metas: x.goalIds.map((g) => cleanLabel(gname.get(g) ?? String(g))) })),
      };
    },
  }),

  defineTool({
    name: "calculate",
    label: "Calculando",
    description: "Calculadora exacta. ÚSALA para cualquier cuenta (sumas, restas, divisiones, porcentajes, interés compuesto, plazos) en vez de calcular de cabeza. Operadores + - * / ^ ( ) y % posfijo (el % solo divide entre 100: 50+10% da 50.1; para sumar un 10% usa 50*1.1); funciones round(x,n), ceil, floor, abs, sqrt, min, max. Números sin comas de miles: 1500, no 1,500.",
    schema: z.object({ expression: z.string().min(1).max(200).describe("Ejemplo: (50000-12000)/6  o  10000*(1+0.08/12)^24") }),
    run: async (a) => ({ expresion: a.expression, resultado: calculate(a.expression) }),
  }),
];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** Definiciones en el formato de OpenRouter (JSON Schema generado desde los esquemas de zod). */
export const TOOL_SPECS: ToolSpec[] = TOOLS.map((t) => {
  const parameters = z.toJSONSchema(t.schema, { io: "input" }) as Record<string, unknown>;
  delete parameters.$schema;
  return { name: t.name, description: t.description, parameters };
});

export const toolLabel = (name: string) => BY_NAME.get(name)?.label ?? "Consultando tus datos";

/** Tope de lo que se le devuelve al modelo por herramienta (protege el contexto y el costo). */
export const MAX_TOOL_RESULT_CHARS = 12_000;

export type ToolOutcome = { ok: boolean; content: string };

/** Ejecuta una llamada del modelo. Nunca lanza: un error se le devuelve al modelo como texto para que corrija o se lo explique a la persona. */
export async function executeTool(name: string, rawArgs: string, ctx: ToolCtx): Promise<ToolOutcome> {
  const tool = BY_NAME.get(name);
  if (!tool) return { ok: false, content: JSON.stringify({ error: `Herramienta desconocida: ${name}` }) };
  let args: unknown = {};
  if (rawArgs.trim()) {
    try { args = JSON.parse(rawArgs); } catch { return { ok: false, content: JSON.stringify({ error: "Los argumentos no son JSON válido" }) }; }
  }
  const parsed = tool.schema.safeParse(args ?? {});
  if (!parsed.success) {
    return { ok: false, content: JSON.stringify({ error: "Argumentos inválidos", detalle: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(raíz)"}: ${i.message}`) }) };
  }
  try {
    const out = JSON.stringify(await tool.run(parsed.data as never, ctx));
    if (out.length <= MAX_TOOL_RESULT_CHARS) return { ok: true, content: out };
    return { ok: true, content: JSON.stringify({ aviso: "El resultado era demasiado largo y se recortó; pide un periodo o un límite menor.", parcial: out.slice(0, MAX_TOOL_RESULT_CHARS - 200) }) };
  } catch (e) {
    if (e instanceof ToolArgError || e instanceof CalcError) return { ok: false, content: JSON.stringify({ error: e.message }) };
    console.error(`[chat] herramienta ${name} falló:`, (e as Error)?.message);
    return { ok: false, content: JSON.stringify({ error: "No pude consultar ese dato en este momento" }) };
  }
}
