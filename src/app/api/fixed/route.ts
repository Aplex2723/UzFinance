import { HttpError, json, protectedRoute, readJson } from "@/lib/api";
import { createFixedCharge, FixedError, getFixedOverview } from "@/lib/repo/fixed";
import { fixedChargeSchema } from "@/lib/schemas";

export const dynamic = "force-dynamic";

export const GET = protectedRoute(async () => json(await getFixedOverview()));

export const POST = protectedRoute(async ({ req }) => {
  const b = await readJson(req, fixedChargeSchema);
  try {
    const r = await createFixedCharge({
      name: b.name, amountCents: b.amount, cardId: b.card_id, categoryId: b.category_id, firstOn: b.first_on, nTotal: b.payments, notes: b.notes, includePast: b.include_past, monthOffset: b.month_offset,
    });
    return json(r, 201);
  } catch (e) {
    if (e instanceof FixedError) throw new HttpError(400, e.message);
    throw e;
  }
});
