import { HttpError, json, protectedRoute, readJson } from "@/lib/api";
import { AccountError, createAccount, listAccounts, liquidTotal } from "@/lib/repo/accounts";
import { accountSchema } from "@/lib/schemas";
import { localDate } from "@/lib/time";

export const dynamic = "force-dynamic";

export const GET = protectedRoute(async () => {
  const accounts = await listAccounts();
  return json({ accounts, totalCents: liquidTotal(accounts) });
});

export const POST = protectedRoute(async ({ req }) => {
  const b = await readJson(req, accountSchema);
  const today = localDate(new Date());
  if (b.as_of && b.as_of > today) throw new HttpError(400, "La fecha del saldo no puede ser futura");
  try {
    return json({ account: await createAccount({ name: b.name, institution: b.institution, kind: b.kind, balanceCents: b.balance, asOf: b.as_of ?? today, goalIds: b.goal_ids }) }, 201);
  } catch (e) {
    if (e instanceof AccountError) throw new HttpError(400, e.message);
    throw e;
  }
});
