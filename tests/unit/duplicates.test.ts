import { describe, expect, it } from "vitest";
import { findDuplicates, type DupCandidate } from "@/lib/duplicates";

const c = (id: number, cents: number, date: string, o: Partial<DupCandidate> = {}): DupCandidate => ({ id, cents, date, merchant: `M${id}`, merchantNorm: `M${id}`, cardId: 1, card: "Amex", ...o });
const T = { cents: 500_00, cardId: 1, date: "2027-01-10", merchantNorm: "AMAZON" };

describe("posibles duplicados", () => {
  it("exacto: misma tarjeta y monto ±1 día", () => {
    expect(findDuplicates(T, [c(1, 500_00, "2027-01-09")]).map((h) => h.reason)).toEqual(["exacto"]);
  });
  it("misma_fecha: mismo monto ±3 días en otra tarjeta u otro comercio", () => {
    const h = findDuplicates(T, [c(1, 500_00, "2027-01-07", { cardId: 2 })]);
    expect(h.map((x) => x.reason)).toEqual(["misma_fecha"]);
    expect(findDuplicates(T, [c(1, 500_00, "2027-01-05", { cardId: 2 })])).toEqual([]);
  });
  it("monto_cercano: difiere ≤ $5 en 7 días (solo montos ≥ $100)", () => {
    expect(findDuplicates(T, [c(1, 503_50, "2027-01-04")]).map((x) => x.reason)).toEqual(["monto_cercano"]);
    expect(findDuplicates(T, [c(1, 506_00, "2027-01-04")])).toEqual([]);
    expect(findDuplicates({ ...T, cents: 55_00 }, [c(1, 57_00, "2027-01-10")])).toEqual([]);
  });
  it("suma_de_dos: el monto es la suma de dos gastos recientes", () => {
    const h = findDuplicates(T, [c(1, 200_00, "2027-01-05"), c(2, 300_00, "2027-01-08"), c(3, 90_00, "2027-01-08")]);
    expect(h).toEqual([{ reason: "suma_de_dos", items: [expect.objectContaining({ id: 1 }), expect.objectContaining({ id: 2 })] }]);
  });
  it("fuera de 7 días no cuenta", () => {
    expect(findDuplicates(T, [c(1, 200_00, "2027-01-01"), c(2, 300_00, "2027-01-08")])).toEqual([]);
  });
});
