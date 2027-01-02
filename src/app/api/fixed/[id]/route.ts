import { HttpError, json, protectedRoute, readJson } from "@/lib/api";
import { deleteFixedCharge, endFixedCharge, FixedError, resumeFixedCharge, updateFixedCharge } from "@/lib/repo/fixed";
import { fixedChargePatchSchema } from "@/lib/schemas";

export const dynamic = "force-dynamic";

const parseId = (raw: string) => {
  if (!/^\d{1,9}$/.test(raw)) throw new HttpError(404, "Gasto fijo no encontrado");
  return Number(raw);
};

export const PUT = protectedRoute<{ id: string }>(async ({ req, params }) => {
  const id = parseId(params.id);
  const b = await readJson(req, fixedChargePatchSchema);
  try {
    let charge = await updateFixedCharge(id, {
      name: b.name, amountCents: b.amount, cardId: b.card_id, categoryId: b.category_id, nTotal: b.payments, notes: b.notes, monthOffset: b.month_offset,
    });
    if (charge && b.action === "end") charge = await endFixedCharge(id);
    if (charge && b.action === "resume") charge = await resumeFixedCharge(id);
    if (!charge) throw new HttpError(404, "Gasto fijo no encontrado");
    return json({ charge });
  } catch (e) {
    if (e instanceof FixedError) throw new HttpError(400, e.message);
    throw e;
  }
});

/** ?with_transactions=1 borra también los cobros ya registrados; si no, se quedan como gastos normales. */
export const DELETE = protectedRoute<{ id: string }>(async ({ req, params }) => {
  const withTx = new URL(req.url).searchParams.get("with_transactions") === "1";
  const r = await deleteFixedCharge(parseId(params.id), withTx);
  if (!r.deleted) throw new HttpError(404, "Gasto fijo no encontrado");
  return json({ ok: true, transactions: r.transactions });
});
