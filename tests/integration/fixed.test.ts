import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as mcpPost } from "@/app/api/mcp/route";
import { GET as listFixed, POST as createFixed } from "@/app/api/fixed/route";
import { DELETE as deleteFixedRoute, PUT as updateFixedRoute } from "@/app/api/fixed/[id]/route";
import { closePool, query, t } from "@/lib/db/pool";
import { resetEnvCache } from "@/lib/env";
import { createCard } from "@/lib/repo/cards";
import { createFixedCharge, getFixedOverview, postDueFixedCharges } from "@/lib/repo/fixed";
import { getInsights } from "@/lib/repo/insights";
import { cardMapSchema, docSchema, importStatements } from "@/lib/import/statements";
import { RulesCategorizer } from "@/lib/categorizer/rules";
import { mcpFailures, mcpPerIp, mcpPerToken } from "@/lib/security/ingest-limiters";
import { authed, ctx, MCP_TOKEN, req, resetDb } from "../helpers";

/** 15-dic-2026 al mediodía en CDMX. */
const NOW = new Date("2026-12-15T18:00:00Z");
const txs = () => query<{ id: number; d: string; cents: number; sources: string; seq: number | null; notes: string | null }>(
  "SELECT CAST(id AS int) AS id, CONVERT(char(10), occurred_date, 23) AS d, CAST(amount_cents AS float) AS cents, sources, fixed_seq AS seq, notes FROM dbo.transactions ORDER BY occurred_date, id",
);
const mcp = async (name: string, args: Record<string, unknown>) => {
  const res = await mcpPost(req("/api/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, headers: { authorization: `Bearer ${MCP_TOKEN}` } }));
  const out = await res.json();
  return { isError: out.result?.isError as boolean, data: out.result ? JSON.parse(out.result.content[0].text) : null, error: out.error };
};

let debit: number;
let amex: number;

beforeEach(async () => {
  // La API y el MCP usan la hora real: se fija en NOW para que "hoy" no dependa del día en que corre la prueba.
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  await resetDb();
  mcpPerIp.reset(); mcpFailures.reset(); mcpPerToken.reset();
  debit = (await createCard({ name: "Débito Banamex", issuer: "banamex", last4: "0296", aliases: null, color: "#aaa" })).id;
  amex = (await createCard({ name: "Amex Gold", issuer: "amex", last4: "1005", aliases: null, color: "#aaa" })).id;
  vi.stubEnv("MCP_WRITE_CLIENTS", "claude");
  resetEnvCache();
});
afterEach(() => { vi.unstubAllEnvs(); resetEnvCache(); vi.useRealTimers(); });
afterAll(closePool);

describe("gastos fijos", () => {
  it("al darlo de alta registra solo los cobros desde hoy; los anteriores se asumen ya registrados", async () => {
    const r = await createFixedCharge({ name: "Crédito auto", amountCents: 8_500_00, cardId: debit, categoryId: null, firstOn: "2026-10-15", nTotal: 36 }, NOW);
    expect(r).toMatchObject({ posted: 1, skippedPast: 2 });
    expect(r.charge).toMatchObject({ paid: 3, remaining: 33, nextOn: "2027-01-15", lastOn: "2029-09-15", status: "active" });
    const rows = await txs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ d: "2026-12-15", cents: 8_500_00, sources: "fixed", seq: 2, notes: "Gasto fijo · pago 3 de 36" });
  });

  it("include_past registra también los anteriores; volver a correr el registro no duplica", async () => {
    await createFixedCharge({ name: "Renta", amountCents: 20_000_00, cardId: debit, categoryId: null, firstOn: "2026-10-01", nTotal: null, includePast: true }, NOW);
    expect((await txs()).map((x) => x.d)).toEqual(["2026-10-01", "2026-11-01", "2026-12-01"]);
    expect(await postDueFixedCharges(NOW)).toBe(0);
    // Un mes después se registra el cobro de enero (una sola vez aunque se corra dos veces a la vez).
    const later = new Date("2027-01-02T18:00:00Z");
    const [a, b] = await Promise.all([postDueFixedCharges(later), postDueFixedCharges(later)]);
    expect(a + b).toBe(1);
    expect((await txs()).map((x) => x.d)).toEqual(["2026-10-01", "2026-11-01", "2026-12-01", "2027-01-01"]);
  });

  it("terminar detiene los cobros; borrar con with_transactions quita también lo registrado", async () => {
    const { charge } = await createFixedCharge({ name: "Gimnasio", amountCents: 900_00, cardId: amex, categoryId: null, firstOn: "2026-12-01", nTotal: null, includePast: true }, NOW);
    const end = await updateFixedRoute(req(`/api/fixed/${charge.id}`, { method: "PUT", body: { action: "end" }, headers: authed() }), ctx({ id: String(charge.id) }));
    expect(end.status).toBe(200);
    expect(await postDueFixedCharges(new Date("2027-03-02T18:00:00Z"))).toBe(0);
    expect(await txs()).toHaveLength(1);
    const del = await deleteFixedRoute(req(`/api/fixed/${charge.id}?with_transactions=1`, { method: "DELETE", headers: authed() }), ctx({ id: String(charge.id) }));
    expect(await del.json()).toEqual({ ok: true, transactions: 1 });
    expect(await txs()).toHaveLength(0);
  });

  it("API de la app: alta, validación y resumen", async () => {
    const bad = await createFixed(req("/api/fixed", { method: "POST", body: { name: "X", amount: "0", card_id: debit, first_on: "2026-12-01", payments: 3 }, headers: authed() }), ctx());
    expect(bad.status).toBe(400);
    const ok = await createFixed(req("/api/fixed", { method: "POST", body: { name: "Colegiatura", amount: "4,500", card_id: debit, first_on: "2099-01-05", payments: 10 }, headers: authed() }), ctx());
    expect(ok.status).toBe(201);
    const o = await (await listFixed(req("/api/fixed", { headers: authed() }), ctx())).json();
    expect(o.active).toHaveLength(1);
    expect(o.monthlyCents).toBe(4_500_00);
    expect(o.remainingCents).toBe(45_000_00);
  });

  it("la proyección del mes no extrapola los fijos: suma los que faltan tal cual", async () => {
    // Cobrado el 1 (20 mil) y pendiente el 31 (8.5 mil); sin otros gastos, la proyección es exactamente la suma.
    await createFixedCharge({ name: "Renta", amountCents: 20_000_00, cardId: debit, categoryId: null, firstOn: "2026-12-01", nTotal: null, includePast: true }, NOW);
    await createFixedCharge({ name: "Crédito", amountCents: 8_500_00, cardId: debit, categoryId: null, firstOn: "2026-12-31", nTotal: 12 }, NOW);
    const i = await getInsights("2026-12", NOW);
    expect(i.spent).toBe(20_000_00);
    expect(i).toMatchObject({ fixedCharged: 20_000_00, fixedPending: 8_500_00, projected: 28_500_00 });
    const o = await getFixedOverview(NOW);
    expect(o.thisMonth).toMatchObject({ chargedCents: 20_000_00, pendingCents: 8_500_00 });
  });

  it("el estado de cuenta no duplica un cobro fijo aunque el banco lo cobre unos días después", async () => {
    await createFixedCharge({ name: "Crédito auto", amountCents: 8_500_00, cardId: debit, categoryId: null, firstOn: "2026-12-01", nTotal: 12, includePast: true }, NOW);
    const doc = docSchema.parse({
      document: "debito.pdf", card_key: "debito", as_of: "2026-12-10", period: { start: "2026-11-11", end: "2026-12-10" }, plans: [], checks: [],
      transactions: [{ type: "purchase", holder: null, section: "regular", date: "2026-12-04", merchant: "PAGO CREDITO AUTOMOTRIZ", amount_cents: 8_500_00 }],
    });
    const r = await importStatements([doc], cardMapSchema.parse({ debito: { default: "Débito Banamex" } }), { categorizer: new RulesCategorizer() });
    expect(r.docs[0]).toMatchObject({ inserted: 0, existing: 1 });
    expect(await txs()).toHaveLength(1);
  });
});

describe("gastos fijos y analítica por MCP", () => {
  it("add_fixed_expense pide confirmación, luego registra; fixed_expenses lo lista; delete lo deshace", async () => {
    const first = await mcp("add_fixed_expense", { name: "Crédito auto", amount: 8500, card: "débito", day_of_month: 28, payments: 36 });
    expect(first.isError).toBe(true);
    expect(first.data).toMatchObject({ necesita: "confirmed", resumen: { monto_mensual: 8500, tarjeta: "Débito Banamex", pagos: 36 } });

    const ok = await mcp("add_fixed_expense", { name: "Crédito auto", amount: 8500, card: "débito", day_of_month: 28, payments: 36, confirmed: true });
    expect(ok.isError).toBe(false);
    expect(ok.data).toMatchObject({ registrado: true, monto_mensual: 8500, pagos_totales: 36, dia_de_cobro: 28 });

    const list = await mcp("list_fixed_expenses", {});
    expect(list.data.total_mensual_vigente).toBe(8500);
    expect(list.data.gastos_fijos[0]).toMatchObject({ id: ok.data.id, nombre: "Crédito auto", pagos_totales: 36, estado: "vigente" });

    const del = await mcp("delete_fixed_expense", { id: ok.data.id });
    expect(del.data).toMatchObject({ borrado: true });
    expect((await mcp("list_fixed_expenses", {})).data.gastos_fijos).toHaveLength(0);
  });

  it("payments_done con day_of_month: el próximo cobro es el pago siguiente y los pasados no se registran", async () => {
    const r = await mcp("add_fixed_expense", { name: "Préstamo", amount: 1000, card: "débito", day_of_month: 1, payments: 12, payments_done: 4, confirmed: true });
    expect(r.isError).toBe(false);
    expect(r.data.cobros_registrados_ahora).toBe(0);
    expect(r.data.pagos_anteriores_no_registrados).toBe(4);
    expect(await txs()).toHaveLength(0);
  });

  it("monthly_history, compare_months y month_recap responden con meses pasados", async () => {
    await query(
      `INSERT dbo.transactions (occurred_at, occurred_date, amount_cents, merchant_raw, merchant_normalized, card_id, kind, source, sources, dedupe_hash)
       VALUES ('2026-10-05T18:00:00', '2026-10-05', 100000, N'Liverpool', N'LIVERPOOL', @c, 'expense', 'manual', 'manual', REPLICATE('a', 64)),
              ('2026-11-05T18:00:00', '2026-11-05', 250000, N'Liverpool', N'LIVERPOOL', @c, 'expense', 'manual', 'manual', REPLICATE('b', 64)),
              ('2026-11-06T18:00:00', '2026-11-06', 50000, N'Uber', N'UBER', @c, 'expense', 'manual', 'manual', REPLICATE('c', 64))`,
      { c: t.int(amex) },
    );
    const h = await mcp("monthly_history", { months: 3, until: "2026-11" });
    expect(h.isError).toBe(false);
    expect(h.data.meses.map((m: { mes: string; gastado: number }) => [m.mes, m.gastado])).toEqual([["2026-08", 0], ["2026-09", 0], ["2026-10", 1000], ["2026-11", 3000]]);
    expect(h.data.mes_mas_caro).toEqual({ mes: "2026-11", gastado: 3000 });
    expect(h.data.meses[3].cambio_vs_mes_anterior).toBe(200);

    const c = await mcp("compare_months", { month_a: "2026-10", month_b: "2026-11" });
    expect(c.isError).toBe(false);
    expect(c.data).toMatchObject({ diferencia: 2000, cambio_porcentual: 200 });
    expect(c.data.comercios_que_mas_subieron[0]).toMatchObject({ comercio: "Liverpool", diferencia: 1500 });
    expect(c.data.comercios_nuevos_en_mes_b[0]).toMatchObject({ comercio: "Uber", gastado: 500 });

    const rc = await mcp("month_recap", { month: "2026-10" });
    expect(rc.data.analisis).toBeNull();
  });
});
