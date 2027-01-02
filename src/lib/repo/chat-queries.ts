import { query, t } from "@/lib/db/pool";

/**
 * Consultas de solo lectura que alimentan las herramientas de UzChat (src/lib/chat/tools.ts). Todas agregan en la base por un rango
 * de fechas (YYYY-MM-DD, ambos extremos incluidos), solo sobre gastos (`kind='expense'`, igual que el resto de la app: los pagos de
 * tarjeta no cuentan) y con montos en centavos; los reembolsos (negativos) restan.
 */
const N = (v: unknown) => Number(v ?? 0);
const range = (from: string, to: string) => ({ from: t.date(from), to: t.date(to) });

export type CategoryTotal = { id: number | null; name: string; cents: number; count: number };

export async function categoryTotals(from: string, to: string): Promise<CategoryTotal[]> {
  const rows = await query<{ id: number | null; name: string | null; cents: number; n: number }>(
    `SELECT k.id, k.name, CAST(SUM(x.amount_cents) AS float) AS cents, COUNT(*) AS n
     FROM dbo.transactions x LEFT JOIN dbo.categories k ON k.id = x.category_id
     WHERE x.kind = 'expense' AND x.budget_date BETWEEN @from AND @to
     GROUP BY k.id, k.name ORDER BY SUM(x.amount_cents) DESC`,
    range(from, to),
  );
  return rows.map((r) => ({ id: r.id === null ? null : Number(r.id), name: r.name ?? "Sin categoría", cents: N(r.cents), count: N(r.n) }));
}

export type CardTotal = { id: number; name: string; issuer: string; cents: number; count: number };

export async function cardTotals(from: string, to: string): Promise<CardTotal[]> {
  const rows = await query<{ id: number; name: string; issuer: string; cents: number; n: number }>(
    `SELECT c.id, c.name, c.issuer, CAST(SUM(x.amount_cents) AS float) AS cents, COUNT(*) AS n
     FROM dbo.transactions x JOIN dbo.cards c ON c.id = x.card_id
     WHERE x.kind = 'expense' AND x.budget_date BETWEEN @from AND @to
     GROUP BY c.id, c.name, c.issuer ORDER BY SUM(x.amount_cents) DESC`,
    range(from, to),
  );
  return rows.map((r) => ({ id: Number(r.id), name: r.name, issuer: r.issuer, cents: N(r.cents), count: N(r.n) }));
}

export type MerchantTotal = { merchant: string; category: string | null; cents: number; count: number };

/** Comercios con más gasto en el rango (opcionalmente solo de una categoría; "none" = sin categoría). Solo los de saldo positivo. */
export async function merchantTotals(from: string, to: string, opts: { categoryId?: number | "none"; limit: number }): Promise<MerchantTotal[]> {
  const cat = opts.categoryId === "none" ? "AND x.category_id IS NULL" : opts.categoryId ? "AND x.category_id = @cat" : "";
  const rows = await query<{ merchant: string; category: string | null; cents: number; n: number }>(
    `SELECT TOP (@lim) MIN(x.merchant_raw) AS merchant, MAX(k.name) AS category, CAST(SUM(x.amount_cents) AS float) AS cents, COUNT(*) AS n
     FROM dbo.transactions x LEFT JOIN dbo.categories k ON k.id = x.category_id
     WHERE x.kind = 'expense' AND x.budget_date BETWEEN @from AND @to ${cat}
     GROUP BY x.merchant_normalized HAVING SUM(x.amount_cents) > 0 ORDER BY SUM(x.amount_cents) DESC, x.merchant_normalized`,
    { ...range(from, to), lim: t.int(opts.limit), ...(typeof opts.categoryId === "number" ? { cat: t.int(opts.categoryId) } : {}) },
  );
  return rows.map((r) => ({ merchant: r.merchant, category: r.category, cents: N(r.cents), count: N(r.n) }));
}

export type Grain = "day" | "week" | "month";
export type SeriesPoint = { period: string; cents: number; count: number };

/** Gasto por día, por semana (la clave es el lunes) o por mes ("YYYY-MM"). Solo periodos con movimientos. */
export async function seriesTotals(from: string, to: string, grain: Grain): Promise<SeriesPoint[]> {
  // Expresión fija elegida de una lista: nunca texto del usuario.
  const key =
    grain === "day" ? "CONVERT(char(10), x.budget_date, 23)"
    : grain === "week" ? "CONVERT(char(10), DATEADD(day, -(DATEDIFF(day, '19000101', x.budget_date) % 7), x.budget_date), 23)"
    : "FORMAT(x.budget_date, 'yyyy-MM')";
  const rows = await query<{ p: string; cents: number; n: number }>(
    `SELECT ${key} AS p, CAST(SUM(x.amount_cents) AS float) AS cents, COUNT(*) AS n
     FROM dbo.transactions x WHERE x.kind = 'expense' AND x.budget_date BETWEEN @from AND @to
     GROUP BY ${key} ORDER BY ${key}`,
    range(from, to),
  );
  return rows.map((r) => ({ period: r.p, cents: N(r.cents), count: N(r.n) }));
}

export type MonthRow = { month: string; cents: number; count: number; purchases: number; fixedCents: number; msiCents: number; refundCents: number };

/** Una fila por mes con movimientos: total, compras, cuánto fue de gastos fijos, cuánto de compras a MSI (a precio completo) y reembolsos. */
export async function monthTotals(from: string, to: string): Promise<MonthRow[]> {
  const rows = await query<{ m: string; cents: number; n: number; p: number; fx: number; msi: number; rf: number }>(
    `SELECT FORMAT(x.budget_date, 'yyyy-MM') AS m, CAST(SUM(x.amount_cents) AS float) AS cents, COUNT(*) AS n,
       SUM(CASE WHEN x.amount_cents > 0 THEN 1 ELSE 0 END) AS p,
       CAST(ISNULL(SUM(CASE WHEN x.fixed_charge_id IS NOT NULL THEN x.amount_cents END), 0) AS float) AS fx,
       CAST(ISNULL(SUM(CASE WHEN x.plan_id IS NOT NULL THEN x.amount_cents END), 0) AS float) AS msi,
       CAST(ISNULL(SUM(CASE WHEN x.amount_cents < 0 THEN -x.amount_cents END), 0) AS float) AS rf
     FROM dbo.transactions x WHERE x.kind = 'expense' AND x.budget_date BETWEEN @from AND @to
     GROUP BY FORMAT(x.budget_date, 'yyyy-MM') ORDER BY FORMAT(x.budget_date, 'yyyy-MM')`,
    range(from, to),
  );
  return rows.map((r) => ({ month: r.m, cents: N(r.cents), count: N(r.n), purchases: N(r.p), fixedCents: N(r.fx), msiCents: N(r.msi), refundCents: N(r.rf) }));
}

/** Gasto por (mes, categoría) en el rango, para los resúmenes mes a mes. */
export async function monthCategoryTotals(from: string, to: string): Promise<{ month: string; name: string; cents: number }[]> {
  const rows = await query<{ m: string; name: string | null; cents: number }>(
    `SELECT FORMAT(x.budget_date, 'yyyy-MM') AS m, k.name, CAST(SUM(x.amount_cents) AS float) AS cents
     FROM dbo.transactions x LEFT JOIN dbo.categories k ON k.id = x.category_id
     WHERE x.kind = 'expense' AND x.budget_date BETWEEN @from AND @to
     GROUP BY FORMAT(x.budget_date, 'yyyy-MM'), k.name`,
    range(from, to),
  );
  return rows.map((r) => ({ month: r.m, name: r.name ?? "Sin categoría", cents: N(r.cents) }));
}

export type Breakdown = { totalCents: number; fixedCents: number; variableCents: number; offBudgetCents: number; variableInBudgetCents: number; incomeCents: number; netFlowCents: number };

/**
 * Desglose del periodo (por mes asignado): gasto total, fijos, variable (= total − fijos), fuera de meta, variable en meta
 * (= variable − lo variable marcado fuera de meta), ingresos registrados y flujo neto (= ingresos − gasto total).
 */
export async function periodBreakdown(from: string, to: string): Promise<Breakdown> {
  const r = await query<{ total: number; fx: number; offall: number; offvar: number; inc: number }>(
    `SELECT CAST(ISNULL(SUM(CASE WHEN kind='expense' THEN amount_cents END), 0) AS float) AS total,
       CAST(ISNULL(SUM(CASE WHEN kind='expense' AND is_fixed=1 THEN amount_cents END), 0) AS float) AS fx,
       CAST(ISNULL(SUM(CASE WHEN kind='expense' AND off_budget=1 THEN amount_cents END), 0) AS float) AS offall,
       CAST(ISNULL(SUM(CASE WHEN kind='expense' AND off_budget=1 AND is_fixed=0 THEN amount_cents END), 0) AS float) AS offvar,
       CAST(ISNULL(SUM(CASE WHEN kind='income' THEN amount_cents END), 0) AS float) AS inc
     FROM dbo.transactions WHERE budget_date BETWEEN @from AND @to AND kind IN ('expense','income')`,
    range(from, to),
  );
  const x = r[0];
  const total = N(x?.total);
  const fixed = N(x?.fx);
  const variable = total - fixed;
  const income = N(x?.inc);
  return { totalCents: total, fixedCents: fixed, variableCents: variable, offBudgetCents: N(x?.offall), variableInBudgetCents: variable - N(x?.offvar), incomeCents: income, netFlowCents: income - total };
}

export type IncomeRow = { id: number; date: string; source: string; netCents: number; origCurrency: string | null; origCents: number | null; fxRate: number | null; feeCents: number | null; account: string; notes: string | null };

/** Ingresos registrados (kind='income') del rango, por mes asignado. `amount_cents` es el neto en MXN. */
export async function incomeRows(from: string, to: string): Promise<IncomeRow[]> {
  const rows = await query<{ id: number; d: string; src: string; net: number; cur: string | null; orig: number | null; fx: number | null; fee: number | null; account: string; notes: string | null }>(
    `SELECT x.id, CONVERT(char(10), x.occurred_date, 23) AS d, x.merchant_raw AS src, CAST(x.amount_cents AS float) AS net, x.orig_currency AS cur,
       CAST(x.orig_amount_cents AS float) AS orig, CAST(x.fx_rate AS float) AS fx, CAST(x.fee_cents AS float) AS fee, c.name AS account, x.notes
     FROM dbo.transactions x JOIN dbo.cards c ON c.id = x.card_id
     WHERE x.kind = 'income' AND x.budget_date BETWEEN @from AND @to ORDER BY x.occurred_date, x.id`,
    range(from, to),
  );
  return rows.map((r) => ({
    id: Number(r.id), date: r.d, source: r.src, netCents: N(r.net), origCurrency: r.cur, origCents: r.orig === null ? null : N(r.orig),
    fxRate: r.fx === null ? null : N(r.fx), feeCents: r.fee === null ? null : N(r.fee), account: r.account, notes: r.notes,
  }));
}
