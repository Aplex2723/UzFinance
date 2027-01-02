import { describe, expect, it } from "vitest";
import { dueSeqs, monthLoad, nextDayOfMonth, occurrenceOn, occurrencesBefore, projectFixed, upcoming, type FixedLike } from "@/lib/fixed";

const loan = (o: Partial<FixedLike> = {}): FixedLike => ({ id: 1, name: "Crédito auto", amountCents: 8_500_00, cardId: 1, firstOn: "2026-01-31", nTotal: 36, postedCount: 0, endedOn: null, ...o });

describe("gastos fijos: calendario", () => {
  it("cada pago cae el mismo día que el primero; si el mes no lo tiene, el último día", () => {
    expect(occurrenceOn("2026-01-31", 0)).toBe("2026-01-31");
    expect(occurrenceOn("2026-01-31", 1)).toBe("2026-02-28");
    expect(occurrenceOn("2026-01-31", 2)).toBe("2026-03-31"); // vuelve al 31 (no se queda en 28)
    expect(occurrenceOn("2026-01-31", 35)).toBe("2028-12-31");
  });

  it("cuenta los pagos anteriores a una fecha sin pasarse del total", () => {
    expect(occurrencesBefore(loan(), "2026-01-31")).toBe(0);
    expect(occurrencesBefore(loan(), "2026-02-01")).toBe(1);
    expect(occurrencesBefore(loan(), "2026-12-15")).toBe(11);
    expect(occurrencesBefore(loan({ nTotal: 3 }), "2027-12-01")).toBe(3);
  });

  it("dueSeqs: lo que ya tocó y no se ha registrado (hoy incluido)", () => {
    expect(dueSeqs(loan(), "2026-01-30")).toEqual([]);
    expect(dueSeqs(loan(), "2026-01-31")).toEqual([0]);
    expect(dueSeqs(loan({ postedCount: 1 }), "2026-04-01")).toEqual([1, 2]);
    expect(dueSeqs(loan({ nTotal: 2, postedCount: 2 }), "2027-01-01")).toEqual([]);
    // Terminado a mano: nada después de ended_on.
    expect(dueSeqs(loan({ postedCount: 1, endedOn: "2026-03-15" }), "2026-06-01")).toEqual([1]);
    // Sin fin.
    expect(dueSeqs(loan({ nTotal: null, postedCount: 10 }), "2026-12-31")).toEqual([10, 11]);
  });

  it("projectFixed: avance, saldo, próximo y último cobro, estado", () => {
    const v = projectFixed(loan({ postedCount: 11 }), "2026-12-15");
    expect(v).toMatchObject({ status: "active", paid: 11, remaining: 25, remainingCents: 25 * 8_500_00, nextOn: "2026-12-31", lastOn: "2028-12-31" });
    expect(projectFixed(loan({ nTotal: 2 }), "2026-03-01")).toMatchObject({ status: "finished", remaining: 0, nextOn: null, lastOn: "2026-02-28" });
    expect(projectFixed(loan({ endedOn: "2026-03-05" }), "2026-05-01")).toMatchObject({ status: "ended", paid: 2, remaining: 0, nextOn: null, lastOn: "2026-02-28" });
    expect(projectFixed(loan({ nTotal: null }), "2026-03-01")).toMatchObject({ status: "active", remaining: null, remainingCents: null, lastOn: null, nextOn: "2026-03-31" });
  });

  it("monthLoad: lo cobrado y lo que falta de un mes", () => {
    const rent = loan({ id: 2, name: "Renta", amountCents: 20_000_00, firstOn: "2026-06-05", nTotal: null });
    const m = monthLoad([loan(), rent], "2026-12", "2026-12-10");
    expect(m).toMatchObject({ chargedCents: 20_000_00, pendingCents: 8_500_00 });
    expect(m.items.map((i) => i.on)).toEqual(["2026-12-05", "2026-12-31"]);
    // Antes del primer cobro o después del último, nada.
    expect(monthLoad([loan()], "2025-12", "2026-12-10").items).toEqual([]);
    expect(monthLoad([loan({ nTotal: 2 })], "2026-05", "2026-12-10").items).toEqual([]);
  });

  it("upcoming: cobros de los próximos N días, en orden", () => {
    const rent = loan({ id: 2, name: "Renta", amountCents: 20_000_00, firstOn: "2026-06-05", nTotal: null });
    expect(upcoming([loan(), rent], "2026-12-20", 30).map((u) => [u.name, u.on])).toEqual([["Crédito auto", "2026-12-31"], ["Renta", "2027-01-05"]]);
  });

  it("nextDayOfMonth: hoy o la próxima vez que llegue ese día", () => {
    expect(nextDayOfMonth("2026-12-10", 15)).toBe("2026-12-15");
    expect(nextDayOfMonth("2026-12-10", 10)).toBe("2026-12-10");
    expect(nextDayOfMonth("2026-12-10", 5)).toBe("2027-01-05");
    expect(nextDayOfMonth("2027-02-10", 31)).toBe("2027-02-28");
    expect(nextDayOfMonth("2027-04-30", 31)).toBe("2027-04-30");
  });
});
