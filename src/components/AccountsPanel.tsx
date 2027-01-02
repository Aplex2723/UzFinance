"use client";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { apiFetch } from "@/lib/client";
import { formatMXN } from "@/lib/money";
import { Dialog } from "./ui/Dialog";
import { Panel } from "./ui/Panel";

type Kind = "banco" | "ahorro" | "inversion" | "efectivo";
export type AccountView = { id: number; name: string; institution: string | null; kind: Kind; balanceCents: number; asOf: string; goalIds: number[] };
const KIND_LABEL: Record<Kind, string> = { banco: "Banco", ahorro: "Ahorro", inversion: "Inversión", efectivo: "Efectivo" };

/** Cuentas e instrumentos con saldo (Nu, cajitas, CETES, efectivo). Ligar una meta hace que su "ahorrado" sea la suma de sus saldos. */
export function AccountsPanel({ accounts, goals, today }: { accounts: AccountView[]; goals: { id: number; name: string }[]; today: string }) {
  const total = accounts.reduce((s, a) => s + a.balanceCents, 0);
  const gname = new Map(goals.map((g) => [g.id, g.name]));
  return (
    <Panel title={`Cuentas y saldos · ${formatMXN(total, { compact: true })}`} action={<AccountEditor goals={goals} today={today} />}>
      {accounts.length === 0 ? (
        <p className="text-muted">Registra dónde tienes tu dinero (cuenta, cajita, CETES, efectivo). Si ligas una cuenta a una meta, su avance se calcula solo con el saldo.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line" data-testid="accounts">
          {accounts.map((a) => (
            <li key={a.id} className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
              <div className="min-w-0">
                <p className="truncate font-medium">{a.name}</p>
                <p className="truncate text-[11px] text-muted">
                  {KIND_LABEL[a.kind]}{a.institution ? ` · ${a.institution}` : ""} · al {a.asOf}
                  {a.goalIds.length > 0 && ` · meta: ${a.goalIds.map((g) => gname.get(g) ?? g).join(", ")}`}
                </p>
              </div>
              <span className="flex shrink-0 items-center gap-2">
                <span className="num font-medium">{formatMXN(a.balanceCents)}</span>
                <AccountEditor account={a} goals={goals} today={today} />
              </span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function AccountEditor({ account, goals, today }: { account?: AccountView; goals: { id: number; name: string }[]; today: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [linked, setLinked] = useState<number[]>(account?.goalIds ?? []);

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true); setError(null);
    const body = {
      name: String(f.get("name")).trim(), institution: String(f.get("institution") ?? "").trim() || null, kind: String(f.get("kind")),
      balance: String(f.get("balance")).trim(), as_of: String(f.get("as_of")), goal_ids: linked,
    };
    const r = await apiFetch(account ? `/api/accounts/${account.id}` : "/api/accounts", account ? "PUT" : "POST", body);
    setBusy(false);
    if (!r.ok) return setError(r.error);
    setOpen(false);
    router.refresh();
  }

  async function remove() {
    if (!account) return;
    setBusy(true);
    const r = await apiFetch(`/api/accounts/${account.id}`, "DELETE");
    setBusy(false);
    if (!r.ok) return setError(r.error);
    setOpen(false);
    router.refresh();
  }

  return (
    <>
      {account ? (
        <button type="button" onClick={() => setOpen(true)} className="btn !h-8 !w-8 !p-0" aria-label={`Editar ${account.name}`}><Pencil size={13} aria-hidden /></button>
      ) : (
        <button type="button" onClick={() => setOpen(true)} className="btn !h-7 !px-2.5 text-[11px]" data-testid="new-account"><Plus size={12} aria-hidden /> Agregar</button>
      )}
      <Dialog open={open} onClose={() => setOpen(false)} title={account ? "Editar cuenta" : "Nueva cuenta"}>
        <form onSubmit={submit} className="grid gap-3.5">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="label" htmlFor="acc-name">Nombre</label>
              <input id="acc-name" name="name" required maxLength={80} defaultValue={account?.name ?? ""} placeholder="Cajita Nu, CETES…" className="field" />
            </div>
            <div>
              <label className="label" htmlFor="acc-inst">Institución (opcional)</label>
              <input id="acc-inst" name="institution" maxLength={80} defaultValue={account?.institution ?? ""} className="field" />
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label className="label" htmlFor="acc-kind">Tipo</label>
              <select id="acc-kind" name="kind" defaultValue={account?.kind ?? "ahorro"} className="field">
                {(Object.keys(KIND_LABEL) as Kind[]).map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
              </select>
            </div>
            <div>
              <label className="label" htmlFor="acc-bal">Saldo (MXN)</label>
              <input id="acc-bal" name="balance" required inputMode="decimal" defaultValue={account ? String(account.balanceCents / 100) : ""} className="field" />
            </div>
            <div>
              <label className="label" htmlFor="acc-date">Al día</label>
              <input id="acc-date" name="as_of" type="date" required max={today} defaultValue={account ? today : today} className="field" />
            </div>
          </div>
          {goals.length > 0 && (
            <fieldset className="grid gap-1.5">
              <legend className="label">Cuenta para la meta</legend>
              {goals.map((g) => (
                <label key={g.id} className="flex items-center gap-2 text-[12px] text-muted">
                  <input type="checkbox" checked={linked.includes(g.id)} onChange={(e) => setLinked((l) => (e.target.checked ? [...l, g.id] : l.filter((x) => x !== g.id)))} /> {g.name}
                </label>
              ))}
              <p className="text-[11px] text-faint">El “ahorrado” de una meta ligada es la suma de los saldos de sus cuentas.</p>
            </fieldset>
          )}
          {error && <p role="alert" className="text-down">{error}</p>}
          <button className="btn btn-primary !h-10" disabled={busy}>{busy ? "Guardando…" : "Guardar"}</button>
          {account && <button type="button" className="btn btn-danger" onClick={remove} disabled={busy}><Trash2 size={13} aria-hidden /> Quitar cuenta</button>}
        </form>
      </Dialog>
    </>
  );
}
