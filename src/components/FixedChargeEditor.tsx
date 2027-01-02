"use client";
import { Pause, Pencil, Play, Plus, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { apiFetch } from "@/lib/client";
import { formatMXN } from "@/lib/money";
import { addMonthsIso } from "@/lib/msi";
import type { Card, Category } from "@/lib/types";
import { Dialog } from "./ui/Dialog";

/** Lo que el editor necesita de un gasto fijo existente (sale de getFixedOverview). */
export type FixedEditable = {
  id: number; name: string; amountCents: number; cardId: number; categoryId: number | null; firstOn: string; nTotal: number | null;
  notes: string | null; status: "active" | "finished" | "ended"; paid: number; postedCount: number; monthOffset?: number;
};

const toCents = (s: string) => {
  const n = Number(s.replace(/[$,\s]/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
};

/** Alta o edición de un gasto fijo (crédito, renta…). En la edición: terminar/reactivar y eliminar. */
export function FixedChargeEditor({ charge, cards, categories, today }: { charge?: FixedEditable; cards: Card[]; categories: Category[]; today: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [amount, setAmount] = useState(charge ? String(charge.amountCents / 100) : "");
  const [firstOn, setFirstOn] = useState(charge?.firstOn ?? today);
  const [endless, setEndless] = useState(charge ? charge.nTotal === null : false);
  const [payments, setPayments] = useState(charge?.nTotal ? String(charge.nTotal) : "");
  const [includePast, setIncludePast] = useState(false);
  const [early, setEarly] = useState(!!charge?.monthOffset);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteTx, setDeleteTx] = useState(false);

  const cents = toCents(amount);
  const n = endless ? null : Number(payments) || null;
  const lastOn = n ? addMonthsIso(firstOn, n - 1) : null;
  const pastCount = (() => {
    if (charge || firstOn >= today) return 0;
    let k = 0;
    while (addMonthsIso(firstOn, k) < today && (n === null || k < n) && k < 1200) k++;
    return k;
  })();

  function close() {
    setOpen(false); setError(null); setConfirmDelete(false); setDeleteTx(false);
  }

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    if (!endless && !n) return setError("Pon el número de pagos o marca “Sin fecha de fin”");
    const cat = String(f.get("category_id") ?? "");
    const common = {
      name: String(f.get("name")).trim(),
      amount: amount.trim(),
      card_id: Number(f.get("card_id")),
      category_id: cat ? Number(cat) : null,
      payments: n,
      notes: String(f.get("notes") ?? "").trim() || null,
      month_offset: early ? 1 : 0,
    };
    setBusy(true); setError(null);
    const r = charge
      ? await apiFetch(`/api/fixed/${charge.id}`, "PUT", common)
      : await apiFetch("/api/fixed", "POST", { ...common, first_on: firstOn, include_past: includePast });
    setBusy(false);
    if (!r.ok) return setError(r.error);
    close();
    router.refresh();
  }

  async function action(a: "end" | "resume") {
    if (!charge) return;
    setBusy(true); setError(null);
    const r = await apiFetch(`/api/fixed/${charge.id}`, "PUT", { action: a });
    setBusy(false);
    if (!r.ok) return setError(r.error);
    close();
    router.refresh();
  }

  async function remove() {
    if (!charge) return;
    setBusy(true); setError(null);
    const r = await apiFetch(`/api/fixed/${charge.id}${deleteTx ? "?with_transactions=1" : ""}`, "DELETE");
    setBusy(false);
    if (!r.ok) return setError(r.error);
    close();
    router.refresh();
  }

  return (
    <>
      {charge ? (
        <button type="button" onClick={() => setOpen(true)} className="btn !h-8 !w-8 !p-0" aria-label={`Editar ${charge.name}`} data-testid="edit-fixed">
          <Pencil size={13} aria-hidden />
        </button>
      ) : (
        <button type="button" onClick={() => setOpen(true)} className="btn btn-primary" data-testid="new-fixed">
          <Plus size={13} aria-hidden /> Nuevo gasto fijo
        </button>
      )}
      <Dialog open={open} onClose={close} title={charge ? "Editar gasto fijo" : "Nuevo gasto fijo"}>
        <form onSubmit={submit} className="grid gap-3.5">
          {!charge && <p className="text-muted">Un cobro del mismo monto cada mes (crédito, renta, colegiatura, seguro…). Cada cobro cuenta como gasto el día que toca.</p>}
          <div>
            <label className="label" htmlFor="fx-name">Concepto</label>
            <input id="fx-name" name="name" required maxLength={120} defaultValue={charge?.name ?? ""} placeholder="Crédito auto, Renta…" className="field" />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="label" htmlFor="fx-amount">Monto de cada cobro (MXN)</label>
              <input id="fx-amount" required inputMode="decimal" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="8500" className="field" />
            </div>
            <div>
              <label className="label" htmlFor="fx-card">Se cobra de</label>
              <select id="fx-card" name="card_id" defaultValue={charge?.cardId ?? cards[0]?.id} className="field">
                {cards.map((c) => <option key={c.id} value={c.id}>{c.name}{c.last4 ? ` ·${c.last4}` : ""}</option>)}
              </select>
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="label" htmlFor="fx-first">{charge ? "Primer cobro" : "Primer cobro (o el próximo)"}</label>
              <input id="fx-first" type="date" required value={firstOn} onChange={(e) => setFirstOn(e.target.value)} disabled={!!charge} className="field" />
              <p className="mt-1 text-[11px] text-faint">Los siguientes, el día {Number(firstOn.slice(8)) || "—"} de cada mes.</p>
            </div>
            <div>
              <label className="label" htmlFor="fx-n">Número de pagos</label>
              <input id="fx-n" type="number" min={Math.max(1, charge?.postedCount ?? 1)} max={600} value={endless ? "" : payments} onChange={(e) => setPayments(e.target.value)} disabled={endless} placeholder="36" className="field" />
              <label className="mt-1 flex items-center gap-1.5 text-[11px] text-muted">
                <input type="checkbox" checked={endless} onChange={(e) => setEndless(e.target.checked)} /> Sin fecha de fin
              </label>
            </div>
          </div>
          <div>
            <label className="label" htmlFor="fx-cat">Categoría</label>
            <select id="fx-cat" name="category_id" defaultValue={charge?.categoryId ?? ""} className="field">
              <option value="">{charge ? "Sin categoría" : "Automática"}</option>
              {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </div>
          <label className="flex items-start gap-2 text-[12px] text-muted">
            <input type="checkbox" className="mt-0.5" checked={early} onChange={(e) => setEarly(e.target.checked)} />
            <span>Se cobra por adelantado: cuenta en el mes siguiente (p. ej. se domicilia el 31 de diciembre y corresponde a enero).</span>
          </label>
          <div>
            <label className="label" htmlFor="fx-notes">Notas (opcional)</label>
            <input id="fx-notes" name="notes" maxLength={300} defaultValue={charge?.notes ?? ""} className="field" />
          </div>
          {cents && (
            <p className="rounded-xl border border-line bg-white/5 p-3 text-[12px] text-muted" data-testid="fixed-summary">
              {formatMXN(cents)} al mes{n ? <> · {n} pagos = <span className="text-fg">{formatMXN(cents * n)}</span> · último cobro {lastOn}</> : " sin fecha de fin"}.
              {charge && " Los cambios aplican a los cobros que vienen; los ya registrados se editan en Transacciones."}
            </p>
          )}
          {pastCount > 0 && (
            <label className="flex items-start gap-2 text-[12px] text-muted">
              <input type="checkbox" className="mt-0.5" checked={includePast} onChange={(e) => setIncludePast(e.target.checked)} />
              <span>Registrar también los {pastCount} cobro{pastCount === 1 ? "" : "s"} anterior{pastCount === 1 ? "" : "es"} a hoy. Déjalo sin marcar si ya están en tus movimientos (p. ej. por el estado de cuenta).</span>
            </label>
          )}
          {error && <p role="alert" className="text-down">{error}</p>}
          <button className="btn btn-primary !h-10" disabled={busy}>{busy ? "Guardando…" : "Guardar"}</button>
          {charge && (
            <div className="flex flex-wrap gap-2">
              {charge.status === "active" ? (
                <button type="button" className="btn" onClick={() => action("end")} disabled={busy} data-testid="end-fixed"><Pause size={13} aria-hidden /> Terminar (ya no cobrar)</button>
              ) : charge.status === "ended" ? (
                <button type="button" className="btn" onClick={() => action("resume")} disabled={busy}><Play size={13} aria-hidden /> Reactivar</button>
              ) : null}
              {!confirmDelete && <button type="button" className="btn btn-danger" onClick={() => setConfirmDelete(true)} data-testid="delete-fixed"><Trash2 size={13} aria-hidden /> Eliminar</button>}
            </div>
          )}
          {charge && confirmDelete && (
            <div className="grid gap-2 rounded-xl border border-down/30 bg-down/5 p-3">
              <p className="text-[12px]">¿Eliminar “{charge.name}”?</p>
              {charge.postedCount > 0 && (
                <label className="flex items-center gap-2 text-[12px] text-muted">
                  <input type="checkbox" checked={deleteTx} onChange={(e) => setDeleteTx(e.target.checked)} /> Borrar también los cobros que ya registró (si no, se quedan como gastos normales)
                </label>
              )}
              <span className="flex justify-end gap-2">
                <button type="button" className="btn !h-8" onClick={() => setConfirmDelete(false)} disabled={busy}>No</button>
                <button type="button" className="btn btn-danger !h-8" onClick={remove} disabled={busy} data-testid="confirm-delete-fixed">Sí, eliminar</button>
              </span>
            </div>
          )}
        </form>
      </Dialog>
    </>
  );
}
