import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as mcpPost } from "@/app/api/mcp/route";
import { closePool, query, t } from "@/lib/db/pool";
import { resetEnvCache } from "@/lib/env";
import { createCard } from "@/lib/repo/cards";
import { createCategory } from "@/lib/repo/categories";
import { createFixedCharge } from "@/lib/repo/fixed";
import { createGoal, getGoalById } from "@/lib/repo/goals";
import { mcpFailures, mcpPerIp, mcpPerToken } from "@/lib/security/ingest-limiters";
import { MCP_TOKEN, req, resetDb } from "../helpers";

/**
 * Criterios de aceptación de las mejoras del MCP: totales limpios (solo 'gasto'), mes asignado, desglose fijo/variable/fuera de meta,
 * ingresos y flujo neto, editar por MCP, duplicados cercanos, calendario de cargos y cuentas con metas ligadas.
 */
const NOW = new Date("2027-01-15T18:00:00Z");
const mcp = async (name: string, args: Record<string, unknown>) => {
  const res = await mcpPost(req("/api/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, headers: { authorization: `Bearer ${MCP_TOKEN}` } }));
  const out = await res.json();
  return { isError: out.result?.isError as boolean, data: out.result ? JSON.parse(out.result.content[0].text) : null, error: out.error };
};
let n = 0;
async function tx(o: { date: string; cents: number; merchant?: string; card: number; kind?: string; fixed?: boolean; off?: boolean; assigned?: string; cat?: number }) {
  n++;
  await query(
    `INSERT dbo.transactions (occurred_at, occurred_date, amount_cents, merchant_raw, merchant_normalized, card_id, category_id, kind, source, sources, dedupe_hash, is_fixed, off_budget, assigned_month)
     VALUES (@at, @d, @c, @m, UPPER(@m), @card, @cat, @k, 'manual', 'manual', @h, @fx, @off, @am)`,
    {
      at: t.dt(new Date(`${o.date}T18:00:00Z`)), d: t.date(o.date), c: t.big(o.cents), m: t.str(o.merchant ?? `Comercio ${n}`), card: t.int(o.card), cat: t.int(o.cat ?? null),
      k: t.varchar(o.kind ?? "expense"), h: t.char(String(n).padStart(64, "0")), fx: t.bit(!!o.fixed), off: t.bit(!!o.off), am: t.char(o.assigned ?? null),
    },
  );
}

let amex: number;
let debit: number;

beforeEach(async () => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  await resetDb();
  mcpPerIp.reset(); mcpFailures.reset(); mcpPerToken.reset();
  amex = (await createCard({ name: "Amex Gold", issuer: "amex", last4: "1005", aliases: null, color: "#aaa" })).id;
  debit = (await createCard({ name: "Débito Banamex", issuer: "banamex", last4: "0296", aliases: null, color: "#aaa" })).id;
  vi.stubEnv("MCP_WRITE_CLIENTS", "claude");
  resetEnvCache();
});
afterEach(() => { vi.unstubAllEnvs(); resetEnvCache(); vi.useRealTimers(); });
afterAll(closePool);

describe("totales limpios", () => {
  it("spending_summary de un mes devuelve total, fijos, variable, fuera de meta, variable en meta, ingresos y flujo neto; solo cuenta 'gasto'", async () => {
    await tx({ date: "2027-01-03", cents: 1_000_00, card: amex });                          // variable
    await tx({ date: "2027-01-04", cents: 500_00, card: amex, off: true });                 // variable, fuera de meta
    await tx({ date: "2027-01-05", cents: 8_000_00, card: debit, fixed: true });            // fijo
    await tx({ date: "2027-01-06", cents: 20_000_00, card: debit, kind: "card_payment" });  // no cuenta
    await tx({ date: "2027-01-06", cents: 5_000_00, card: debit, kind: "transfer" });       // no cuenta
    await tx({ date: "2027-01-07", cents: 3_000_00, card: debit, kind: "saving" });         // no cuenta
    await tx({ date: "2027-01-08", cents: 40_000_00, card: debit, kind: "income", merchant: "Cliente X" });
    const r = await mcp("spending_summary", { month: "2027-01" });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({
      total_gastado: 9_500, total_gasto: 9_500, total_fijos: 8_000, total_variable: 1_500, total_fuera_de_meta: 500, total_variable_en_meta: 1_000,
      total_ingresos: 40_000, flujo_neto: 30_500,
    });
    const o = await mcp("month_overview", { month: "2027-01" });
    expect(o.data).toMatchObject({ gastado: 9_500, total_fijos: 8_000, total_ingresos: 40_000, flujo_neto: 30_500 });
    const byCard = await mcp("spending_by_card", { month: "2027-01" });
    expect(byCard.data.total_gastado).toBe(9_500);
  });

  it("un fijo cargado el 31-dic con mes_asignado 2027-01 cuenta en enero, no en diciembre", async () => {
    await tx({ date: "2026-12-31", cents: 8_000_00, card: debit, fixed: true, assigned: "2027-01" });
    await tx({ date: "2026-12-20", cents: 100_00, card: amex });
    expect((await mcp("spending_summary", { month: "2026-12" })).data.total_gasto).toBe(100);
    expect((await mcp("spending_summary", { month: "2027-01" })).data).toMatchObject({ total_gasto: 8_000, total_fijos: 8_000 });
    const h = await mcp("monthly_history", { months: 1 });
    expect(h.data.meses.map((m: { mes: string; gastado: number }) => [m.mes, m.gastado])).toEqual([["2026-12", 100], ["2027-01", 8_000]]);
  });

  it("un gasto fijo con month_offset genera el cobro asignado al mes siguiente", async () => {
    await createFixedCharge({ name: "Depa", amountCents: 15_000_00, cardId: debit, categoryId: null, firstOn: "2026-12-31", nTotal: 12, includePast: true, monthOffset: 1 }, NOW);
    const [row] = await query<{ am: string; fx: boolean }>("SELECT assigned_month AS am, is_fixed AS fx FROM dbo.transactions");
    expect(row).toEqual({ am: "2027-01", fx: true });
    expect((await mcp("spending_summary", { month: "2027-01" })).data.total_fijos).toBe(15_000);
  });
});

describe("editar y registrar por MCP", () => {
  it("update_expense cambia la categoría de Amazon y se refleja en spending_by_category", async () => {
    const hogar = (await createCategory({ name: "Hogar", color: "#111111" })).id;
    await createCategory({ name: "Compras", color: "#222222" });
    await tx({ date: "2027-01-10", cents: 1_200_00, card: amex, merchant: "Amazon", cat: hogar });
    const s = await mcp("search_transactions", { q: "amazon" });
    const id = s.data.movimientos[0].id;
    expect(typeof id).toBe("number");
    expect(s.data.movimientos[0]).toMatchObject({ tipo: "gasto", es_fijo: false, fuera_de_meta: false, mes_asignado: "2027-01" });
    const u = await mcp("update_expense", { id, categoria: "Compras", nota: "regalo", fuera_de_meta: true });
    expect(u.isError).toBe(false);
    expect(u.data.movimiento).toMatchObject({ id, categoria: "Compras", nota: "regalo", fuera_de_meta: true, tipo: "gasto" });
    const cats = await mcp("spending_by_category", { month: "2027-01" });
    expect(cats.data.categorias).toEqual([expect.objectContaining({ categoria: "Compras", gastado: 1_200 })]);
    // Pasarlo a transferencia lo saca de los totales.
    await mcp("update_expense", { id, tipo: "transferencia" });
    expect((await mcp("spending_summary", { month: "2027-01" })).data.total_gasto).toBe(0);
  });

  it("add_expense respeta categoría, nota, tipo, mes asignado y fuera de meta", async () => {
    await createCategory({ name: "Regalos", color: "#333333" });
    const r = await mcp("add_expense", { amount: 900, merchant: "Liverpool", card: "amex", categoria: "Regalos", nota: "cumple mamá", fuera_de_meta: true, mes_asignado: "2027-02" });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ categoria: "Regalos", fuera_de_meta: true, mes_asignado: "2027-02", tipo: "gasto" });
    const [row] = await query<{ cs: string; offb: boolean; am: string; notes: string }>("SELECT category_source AS cs, off_budget AS offb, assigned_month AS am, notes FROM dbo.transactions");
    expect(row).toMatchObject({ cs: "manual", offb: true, am: "2027-02" });
    expect(row.notes).toContain("cumple mamá");
    const s = await mcp("add_expense", { amount: 2000, merchant: "Cajita Nu", card: "débito", tipo: "ahorro" });
    expect(s.isError).toBe(false);
    expect((await mcp("spending_summary", { month: "2027-01" })).data.total_gasto).toBe(0);
  });

  it("add_expense avisa de monto cercano, suma de dos y mismo monto con otro nombre", async () => {
    await tx({ date: "2027-01-12", cents: 1_203_00, card: amex, merchant: "Amazon MX" });
    let r = await mcp("add_expense", { amount: 1200, merchant: "Amazon", card: "amex" });
    expect(r.data.necesita).toBe("allow_duplicate");
    expect(r.data.posibles_duplicados[0]).toMatchObject({ motivo: "monto_cercano", movimientos: [expect.objectContaining({ comercio: "Amazon MX", monto: 1_203 })] });

    await resetDb();
    amex = (await createCard({ name: "Amex Gold", issuer: "amex", last4: "1005", aliases: null, color: "#aaa" })).id;
    await tx({ date: "2027-01-10", cents: 700_00, card: amex });
    await tx({ date: "2027-01-12", cents: 800_00, card: amex });
    r = await mcp("add_expense", { amount: 1500, merchant: "Costco", card: "amex" });
    expect(r.data.posibles_duplicados.map((p: { motivo: string }) => p.motivo)).toEqual(["suma_de_dos"]);

    await tx({ date: "2027-01-13", cents: 333_00, card: amex, merchant: "OXXO GAS" });
    r = await mcp("add_expense", { amount: 333, merchant: "Gasolina", card: "amex" });
    expect(r.data.posibles_duplicados[0].motivo).toBe("misma_fecha");
    r = await mcp("add_expense", { amount: 333, merchant: "Gasolina", card: "amex", allow_duplicate: true });
    expect(r.data.registrado).toBe(true);
  });
});

describe("calendario, ingresos y cuentas", () => {
  it("upcoming_charges junta MSI, fijos y recurrentes con totales por origen", async () => {
    await createFixedCharge({ name: "Crédito auto", amountCents: 8_500_00, cardId: debit, categoryId: null, firstOn: "2027-01-28", nTotal: 24 }, NOW);
    for (const d of ["2026-10-05", "2026-11-05", "2026-12-05"]) await tx({ date: d, cents: 299_00, card: amex, merchant: "Netflix" });
    const r = await mcp("upcoming_charges", { mes: "2027-01" });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ total_fijos: 8_500, total_recurrentes: 299, total_msi: 0, total_esperado: 8_799 });
    expect(r.data.cargos.map((c: { fecha: string; origen: string }) => [c.fecha, c.origen])).toEqual([["2027-01-05", "recurrente"], ["2027-01-28", "fijo"]]);
  });

  it("add_income en USD calcula el neto; income_summary lo desglosa por fuente", async () => {
    const r = await mcp("add_income", { fuente: "Cliente USA", moneda_original: "usd", monto_original: 1000, tipo_cambio: 17.5, comision: 150, cuenta_destino: "débito" });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ monto_neto_mxn: 17_350, comision: 150, moneda_original: "USD" });
    await tx({ date: "2027-01-10", cents: 2_000_00, card: amex });
    const s = await mcp("income_summary", { month: "2027-01" });
    expect(s.data).toMatchObject({ total_neto: 17_350, total_gasto: 2_000, flujo_neto: 15_350 });
    expect(s.data.por_fuente[0]).toMatchObject({ fuente: "Cliente USA", neto_mxn: 17_350, comisiones: 150 });
    expect(s.data.por_fuente[0].movimientos[0]).toMatchObject({ moneda_original: "USD", monto_original: 1000, tipo_cambio: 17.5 });
    // No cuenta como gasto.
    expect((await mcp("spending_summary", { month: "2027-01" })).data.total_gasto).toBe(2_000);
  });

  it("cuentas: alta ligada a una meta, el saldo calcula su avance; list_accounts da el patrimonio líquido", async () => {
    const goal = await createGoal({ name: "Departamento", kind: "casa", priority: 1, targetCents: 1_000_000_00, targetDate: "2028-01-31", monthOnly: false, savedCents: 0 }, "2027-01-15");
    const a = await mcp("add_account", { nombre: "Cajita Nu", tipo: "ahorro", saldo: 120000, metas: ["departamento"] });
    const b = await mcp("add_account", { nombre: "CETES", tipo: "inversion", saldo: 80000, metas: ["Departamento"] });
    expect(a.isError || b.isError).toBe(false);
    expect((await getGoalById(goal.id))!.savedCents).toBe(200_000_00);
    const u = await mcp("update_account_balance", { id: a.data.cuenta.id, saldo: 130000 });
    expect(u.data.cuenta.saldo).toBe(130_000);
    expect((await getGoalById(goal.id))!.savedCents).toBe(210_000_00);
    const l = await mcp("list_accounts", {});
    expect(l.data).toMatchObject({ patrimonio_liquido: 210_000, por_tipo: { ahorro: 130_000, inversion: 80_000 } });
    expect(l.data.cuentas[0].metas).toEqual(["Departamento"]);
  });
});
