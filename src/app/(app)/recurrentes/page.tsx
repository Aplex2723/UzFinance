import { FixedChargeEditor } from "@/components/FixedChargeEditor";
import { KpiTile } from "@/components/insights/Kpi";
import { Empty, PageTitle, Panel } from "@/components/ui/Panel";
import { requirePageUser } from "@/lib/auth/page";
import { upcoming } from "@/lib/fixed";
import { monthLabel } from "@/lib/format";
import { formatMXN } from "@/lib/money";
import { listCards } from "@/lib/repo/cards";
import { listCategories } from "@/lib/repo/categories";
import { getFixedOverview, maybePostFixedCharges } from "@/lib/repo/fixed";
import { getMonthlyIncome } from "@/lib/repo/settings";
import { getRecurring } from "@/lib/repo/stats";

const shortDate = (iso: string) => `${Number(iso.slice(8))} ${monthLabel(iso.slice(0, 7), true)}`;
const STATUS = { active: "vigente", finished: "liquidado", ended: "terminado" } as const;

export default async function Page() {
  await requirePageUser();
  // Aquí sí se espera: la página muestra lo cobrado este mes y debe incluir el cobro de hoy.
  await maybePostFixedCharges();
  const [o, rows, cards, categories, income] = await Promise.all([getFixedOverview(), getRecurring(), listCards(), listCategories(), getMonthlyIncome()]);
  const monthly = rows.reduce((a, r) => a + r.avgCents, 0);
  const next = upcoming(o.charges, o.today, 30);
  const byId = new Map(o.charges.map((c) => [c.id, c]));
  const others = o.charges.filter((c) => c.status !== "active");

  return (
    <div className="flex flex-col gap-4">
      <PageTitle
        title="Gastos fijos"
        subtitle="Créditos, renta, colegiaturas, seguros: lo que pagas cada mes. Cada cobro cuenta como gasto el día que toca."
        action={<FixedChargeEditor cards={cards} categories={categories} today={o.today} />}
      />

      {o.charges.length > 0 && (
        <section aria-label="Cifras de gastos fijos" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <KpiTile label="Pagas al mes" value={formatMXN(o.monthlyCents, { compact: true })} sub={income > 0 ? `${((o.monthlyCents / income) * 100).toFixed(0)}% de tu ingreso` : `${o.active.length} vigente${o.active.length === 1 ? "" : "s"}`} testId="fixed-monthly" />
          <KpiTile label="Este mes" value={formatMXN(o.thisMonth.chargedCents, { compact: true })} sub={o.thisMonth.pendingCents > 0 ? `falta ${formatMXN(o.thisMonth.pendingCents, { compact: true })}` : "todo cobrado"} />
          <KpiTile label="Saldo por pagar" value={formatMXN(o.remainingCents, { compact: true })} sub="de los que tienen fin" />
          <KpiTile label="Terminas" value={o.lastEnd ? monthLabel(o.lastEnd.slice(0, 7), true) : "—"} sub={o.lastEnd ? "el último con fin" : "sin fecha de fin"} tone={o.lastEnd ? "good" : "default"} />
        </section>
      )}

      <Panel title={`Tus gastos fijos · ${o.active.length}`}>
        {o.active.length === 0 ? (
          <Empty>Aún no tienes gastos fijos. Agrega tu crédito, renta o cualquier pago mensual con “Nuevo gasto fijo”.</Empty>
        ) : (
          <ul className="flex flex-col divide-y divide-line" data-testid="fixed-list">
            {o.active.map((c) => {
              const pct = c.nTotal ? Math.min(100, Math.round((c.paid / c.nTotal) * 100)) : null;
              return (
                <li key={c.id} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate font-medium">{c.name}</p>
                      <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted">
                        <span className="inline-flex items-center gap-1.5"><span className="inline-block h-2 w-2 rounded-full" style={{ background: c.cardColor }} />{c.cardName}</span>
                        <span>día {Number(c.firstOn.slice(8))}</span>
                        {c.categoryName && <span>{c.categoryName}</span>}
                        {c.nextOn && <span>próximo {shortDate(c.nextOn)}</span>}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-start gap-2">
                      <div className="text-right">
                        <p className="num font-medium">{formatMXN(c.amountCents)}<span className="text-[11px] font-normal text-muted"> /mes</span></p>
                        <p className="text-[11px] text-muted">{c.remainingCents !== null ? `faltan ${formatMXN(c.remainingCents, { compact: true })}` : "sin fin"}</p>
                      </div>
                      <FixedChargeEditor charge={c} cards={cards} categories={categories} today={o.today} />
                    </div>
                  </div>
                  {pct !== null && (
                    <div className="flex items-center gap-3">
                      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-white/10" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={`Avance de ${c.name}`}>
                        <div className="h-full rounded-full bg-accent" style={{ width: `${pct}%` }} />
                      </div>
                      <span className="num shrink-0 text-[11px] text-muted">{c.paid} de {c.nTotal} · termina {c.lastOn ? monthLabel(c.lastOn.slice(0, 7), true) : "—"}</span>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Panel>

      {next.length > 0 && (
        <Panel title="Próximos 30 días">
          <ul className="flex flex-col divide-y divide-line">
            {next.map((u) => (
              <li key={`${u.id}-${u.on}`} className="flex items-center justify-between gap-3 py-2 first:pt-0 last:pb-0">
                <span className="min-w-0 truncate"><span className="num mr-2 text-muted">{shortDate(u.on)}</span>{byId.get(u.id)?.name ?? u.name}</span>
                <span className="num shrink-0">{formatMXN(u.cents)}</span>
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {others.length > 0 && (
        <Panel title="Terminados y liquidados">
          <ul className="flex flex-col divide-y divide-line">
            {others.map((c) => (
              <li key={c.id} className="flex items-center justify-between gap-3 py-2 first:pt-0 last:pb-0">
                <span className="min-w-0 truncate">{c.name} <span className="text-[11px] text-muted">· {STATUS[c.status]} · {c.paid} pago{c.paid === 1 ? "" : "s"}</span></span>
                <span className="flex shrink-0 items-center gap-2"><span className="num text-muted">{formatMXN(c.amountCents)}</span><FixedChargeEditor charge={c} cards={cards} categories={categories} today={o.today} /></span>
              </li>
            ))}
          </ul>
        </Panel>
      )}

      <Panel title={`Recurrentes detectados · ${formatMXN(monthly)} al mes`}>
        <p className="mb-3 text-[11px] text-faint">Comercios con cargos en 3+ de los últimos 6 meses y monto estable (±25%), detectados solos en tus movimientos (suscripciones, servicios…).</p>
        {rows.length === 0 ? <Empty>Aún no hay suficiente historial para detectar cargos recurrentes.</Empty> : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[520px] text-left">
              <thead className="text-[11px] text-muted"><tr><th className="py-2 font-normal">Comercio</th><th className="font-normal">Tarjeta</th><th className="font-normal">Meses</th><th className="font-normal">Último cargo</th><th className="text-right font-normal">Promedio</th></tr></thead>
              <tbody className="divide-y divide-line">
                {rows.map((r) => (
                  <tr key={`${r.merchant}-${r.card}`}><td className="py-2.5 font-medium">{r.merchant}</td><td className="text-muted">{r.card}</td><td>{r.months}</td><td className="text-muted">{r.last}</td><td className="num text-right">{formatMXN(r.avgCents)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
