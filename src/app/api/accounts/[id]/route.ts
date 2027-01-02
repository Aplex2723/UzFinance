import { HttpError, json, protectedRoute, readJson } from "@/lib/api";
import { AccountError, deleteAccount, updateAccount } from "@/lib/repo/accounts";
import { accountSchema } from "@/lib/schemas";
import { localDate } from "@/lib/time";

export const dynamic = "force-dynamic";

const parseId = (raw: string) => {
  if (!/^\d{1,9}$/.test(raw)) throw new HttpError(404, "Cuenta no encontrada");
  return Number(raw);
};

export const PUT = protectedRoute<{ id: string }>(async ({ req, params }) => {
  const b = await readJson(req, accountSchema);
  const today = localDate(new Date());
  if (b.as_of && b.as_of > today) throw new HttpError(400, "La fecha del saldo no puede ser futura");
  try {
    const account = await updateAccount(parseId(params.id), { name: b.name, institution: b.institution, kind: b.kind, balanceCents: b.balance, asOf: b.as_of ?? today, goalIds: b.goal_ids ?? [] });
    if (!account) throw new HttpError(404, "Cuenta no encontrada");
    return json({ account });
  } catch (e) {
    if (e instanceof AccountError) throw new HttpError(400, e.message);
    throw e;
  }
});

export const DELETE = protectedRoute<{ id: string }>(async ({ params }) => {
  if (!(await deleteAccount(parseId(params.id)))) throw new HttpError(404, "Cuenta no encontrada");
  return json({ ok: true });
});
