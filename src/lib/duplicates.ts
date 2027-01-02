/**
 * Posibles duplicados de un gasto que se va a registrar (add_expense del MCP). Puro: recibe los gastos de los últimos días y dice cuáles
 * se parecen y por qué. Motivos:
 *   - exacto        misma tarjeta y mismo monto, ±1 día (la regla de siempre).
 *   - misma_fecha   mismo monto, ±3 días, otro comercio o tarjeta (p. ej. el banco lo nombra distinto).
 *   - monto_cercano el monto difiere en $5.00 o menos (no igual), últimos 7 días, aunque el comercio se llame distinto.
 *   - suma_de_dos   el monto es la suma exacta de dos gastos de los últimos 7 días.
 * Para montos chicos (< $100) solo se usan `exacto` y `misma_fecha`: un café de $55 tiene decenas de "cercanos" y el aviso se volvería ruido.
 */
export type DupCandidate = { id: number; date: string; merchant: string; merchantNorm: string; cents: number; cardId: number; card: string };
export type DupReason = "exacto" | "misma_fecha" | "monto_cercano" | "suma_de_dos";
export type DupHit = { reason: DupReason; items: DupCandidate[] };

export const NEAR_CENTS = 5_00;
export const FUZZY_MIN_CENTS = 100_00;
const MAX_HITS = 6;

const dayDiff = (a: string, b: string) => Math.abs(Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000));

export function findDuplicates(target: { cents: number; cardId: number; date: string; merchantNorm: string }, pool: DupCandidate[]): DupHit[] {
  const hits: DupHit[] = [];
  const seen = new Set<number>();
  const push = (reason: DupReason, items: DupCandidate[]) => {
    if (hits.length >= MAX_HITS) return;
    hits.push({ reason, items });
    for (const i of items) seen.add(i.id);
  };
  const within = (c: DupCandidate, days: number) => dayDiff(c.date, target.date) <= days;
  const recent = pool.filter((c) => c.cents > 0 && within(c, 7));

  for (const c of recent) if (c.cardId === target.cardId && c.cents === target.cents && within(c, 1)) push("exacto", [c]);
  for (const c of recent) if (!seen.has(c.id) && c.cents === target.cents && within(c, 3)) push("misma_fecha", [c]);
  if (target.cents >= FUZZY_MIN_CENTS) {
    const near = recent.filter((c) => !seen.has(c.id) && c.cents !== target.cents && Math.abs(c.cents - target.cents) <= NEAR_CENTS)
      .sort((x, y) => Math.abs(x.cents - target.cents) - Math.abs(y.cents - target.cents));
    for (const c of near) push("monto_cercano", [c]);
    const smaller = recent.filter((c) => c.cents < target.cents);
    outer: for (let i = 0; i < smaller.length; i++) {
      for (let j = i + 1; j < smaller.length; j++) {
        if (smaller[i].cents + smaller[j].cents === target.cents) {
          push("suma_de_dos", [smaller[i], smaller[j]]);
          if (hits.length >= MAX_HITS) break outer;
        }
      }
    }
  }
  return hits;
}
