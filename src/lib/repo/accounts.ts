import { query, t } from "@/lib/db/pool";

/**
 * Cuentas e instrumentos con saldo (tabla accounts, migración 012): cuentas de banco, cajitas de ahorro, CETES, efectivo. El saldo se
 * actualiza a mano (app o MCP) cuando no hay sincronización. Una meta de ahorro ligada a cuentas (goal_accounts) toma como "ahorrado"
 * la suma de sus saldos: cada cambio de saldo o de ligas recalcula savings_goals.saved_cents, así el resto de la lógica de metas no cambia.
 */
export const ACCOUNT_KINDS = ["banco", "ahorro", "inversion", "efectivo"] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];
export const ACCOUNT_KIND_LABEL: Record<AccountKind, string> = { banco: "Banco", ahorro: "Ahorro", inversion: "Inversión", efectivo: "Efectivo" };
export const MAX_BALANCE_CENTS = 1_000_000_000_00;

export type Account = { id: number; name: string; institution: string | null; kind: AccountKind; balanceCents: number; asOf: string; goalIds: number[] };

export class AccountError extends Error {}

export async function listAccounts(): Promise<Account[]> {
  const [rows, links] = await Promise.all([
    query<{ id: number; name: string; institution: string | null; kind: AccountKind; cents: number; as_of: string }>(
      `SELECT id, name, institution, kind, CAST(balance_cents AS float) AS cents, CONVERT(char(10), as_of, 23) AS as_of
       FROM dbo.accounts WHERE active = 1 ORDER BY CASE kind WHEN 'banco' THEN 0 WHEN 'ahorro' THEN 1 WHEN 'inversion' THEN 2 ELSE 3 END, name`,
    ),
    query<{ goal_id: number; account_id: number }>("SELECT goal_id, account_id FROM dbo.goal_accounts"),
  ]);
  return rows.map((r) => ({
    id: Number(r.id), name: r.name, institution: r.institution, kind: r.kind, balanceCents: Number(r.cents), asOf: r.as_of,
    goalIds: links.filter((l) => Number(l.account_id) === Number(r.id)).map((l) => Number(l.goal_id)),
  }));
}

export const liquidTotal = (accounts: Account[]) => accounts.reduce((s, a) => s + a.balanceCents, 0);

export type AccountInput = { name: string; institution: string | null; kind: AccountKind; balanceCents: number; asOf: string; goalIds?: number[] };

function validate(a: Pick<AccountInput, "name" | "balanceCents">) {
  if (!a.name.trim()) throw new AccountError("Falta el nombre");
  if (!Number.isInteger(a.balanceCents) || Math.abs(a.balanceCents) > MAX_BALANCE_CENTS) throw new AccountError("Saldo fuera de rango");
}

export async function createAccount(a: AccountInput): Promise<Account> {
  validate(a);
  const r = await query<{ id: number }>(
    "INSERT dbo.accounts (name, institution, kind, balance_cents, as_of) OUTPUT INSERTED.id VALUES (@n, @i, @k, @b, @d)",
    { n: t.str(a.name.trim().slice(0, 80)), i: t.str(a.institution?.trim().slice(0, 80) || null), k: t.varchar(a.kind), b: t.big(a.balanceCents), d: t.date(a.asOf) },
  );
  const id = Number(r[0].id);
  if (a.goalIds) await setAccountGoals(id, a.goalIds);
  await syncGoalSavings();
  return (await getAccount(id))!;
}

export async function getAccount(id: number): Promise<Account | null> {
  return (await listAccounts()).find((a) => a.id === id) ?? null;
}

export async function updateAccount(id: number, a: Partial<AccountInput>): Promise<Account | null> {
  const cur = await getAccount(id);
  if (!cur) return null;
  const next = { name: a.name ?? cur.name, balanceCents: a.balanceCents ?? cur.balanceCents };
  validate(next);
  await query(
    "UPDATE dbo.accounts SET name=@n, institution=@i, kind=@k, balance_cents=@b, as_of=@d, updated_at=SYSUTCDATETIME() WHERE id=@id",
    {
      id: t.int(id), n: t.str(next.name.trim().slice(0, 80)), i: t.str(a.institution === undefined ? cur.institution : a.institution?.trim().slice(0, 80) || null),
      k: t.varchar(a.kind ?? cur.kind), b: t.big(next.balanceCents), d: t.date(a.asOf ?? cur.asOf),
    },
  );
  if (a.goalIds) await setAccountGoals(id, a.goalIds);
  await syncGoalSavings();
  return getAccount(id);
}

/** Baja lógica: la cuenta deja de listarse y de contar para sus metas (se quitan sus ligas). */
export async function deleteAccount(id: number): Promise<boolean> {
  const r = await query("UPDATE dbo.accounts SET active=0, updated_at=SYSUTCDATETIME() OUTPUT INSERTED.id WHERE id=@id AND active=1", { id: t.int(id) });
  if (!r.length) return false;
  await query("DELETE dbo.goal_accounts WHERE account_id=@id", { id: t.int(id) });
  await syncGoalSavings();
  return true;
}

async function setAccountGoals(accountId: number, goalIds: number[]) {
  const ids = [...new Set(goalIds)].filter((n) => Number.isInteger(n) && n > 0).slice(0, 20);
  const existing = ids.length ? await query<{ id: number }>(`SELECT id FROM dbo.savings_goals WHERE id IN (${ids.map((_, i) => `@g${i}`).join(",")})`, Object.fromEntries(ids.map((g, i) => [`g${i}`, t.int(g)]))) : [];
  if (existing.length !== ids.length) throw new AccountError("Alguna de las metas no existe");
  await query("DELETE dbo.goal_accounts WHERE account_id=@a", { a: t.int(accountId) });
  for (const g of ids) await query("INSERT dbo.goal_accounts (goal_id, account_id) VALUES (@g, @a)", { g: t.int(g), a: t.int(accountId) });
}

/** Metas ligadas a cuentas: ahorrado = suma de saldos (nunca negativo) y su fecha = el saldo más viejo. Las demás no se tocan. */
export async function syncGoalSavings(): Promise<void> {
  await query(
    `UPDATE g SET saved_cents = CASE WHEN s.total < 0 THEN 0 ELSE s.total END, saved_as_of = s.as_of, updated_at = SYSUTCDATETIME()
     FROM dbo.savings_goals g JOIN (
       SELECT ga.goal_id, SUM(a.balance_cents) AS total, MIN(a.as_of) AS as_of
       FROM dbo.goal_accounts ga JOIN dbo.accounts a ON a.id = ga.account_id AND a.active = 1 GROUP BY ga.goal_id
     ) s ON s.goal_id = g.id`,
  );
}
