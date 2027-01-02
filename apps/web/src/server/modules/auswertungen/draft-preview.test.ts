import { parseDatevBuchungsstapel } from "@haben/import";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/*
 * Wirkung der Entwürfe (#4681): Solange sie offen sind, steht jede Auswertung still. Die Vorschau nennt genau die Zahlen, die
 * die Auswertungen nach dem Buchen zeigen.
 */

const KONTEN = {
  SKR03: { privat: "1800", einlage: "1890", erloese19: "8400", sach7: "8915", porto: "4910", gesellschafter: "0730", bewirtung: "4650" },
  SKR04: { privat: "2100", einlage: "2180", erloese19: "4400", sach7: "4610", porto: "6800", gesellschafter: "3510", bewirtung: "6640" },
} as const;

describe.skipIf(!testDatabaseUrl)("Vorschau der Entwürfe (Postgres)", () => {
  let sql: postgres.Sql;
  let buchhaltung: typeof import("../buchhaltung/index.ts");
  let auswertungen: typeof import("./index.ts");
  let umsatzsteuer: typeof import("../umsatzsteuer/index.ts");
  let jahresabschluss: typeof import("../jahresabschluss/index.ts");
  let jahreserklaerung: typeof import("../jahreserklaerung/index.ts");
  const actor = "test-user";
  const today = "2026-10-04";

  beforeAll(async () => {
    sql = await setupTestDb();
    buchhaltung = await import("../buchhaltung/index.ts");
    auswertungen = await import("./index.ts");
    umsatzsteuer = await import("../umsatzsteuer/index.ts");
    jahresabschluss = await import("../jahresabschluss/index.ts");
    jahreserklaerung = await import("../jahreserklaerung/index.ts");
  }, 60_000);
  afterAll(async () => {
    await sql?.end();
  });

  async function firma(kontenrahmen: "SKR03" | "SKR04", versteuerung: "ist" | "soll", rechtsform: "einzelunternehmen" | "gmbh") {
    await leeren(sql)`truncate booking_drafts, vat_extensions, vat_returns, vat_frequencies, journal_lines, journal_entries, company cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, kontenrahmen, versteuerung, rechtsform, datev_berater_nr, datev_mandant_nr)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'BY',
              ${kontenrahmen}, ${versteuerung}, ${rechtsform}, 1001, 1)`;
  }

  const buchung = (date: string, description: string, soll: string, haben: string, betrag: number, taxCode: "USt19" | "USt7" | null = null) => ({
    date,
    description,
    lines: [
      { account: soll, debit: betrag, credit: 0 },
      { account: haben, debit: 0, credit: betrag, taxCode },
    ],
  });

  /** Was die Auswertungen zeigen: Ergebnis, Salden, Zahllast, Abgleich und die Buchungen im DATEV-Export und im Journal */
  async function stand(bilanz: boolean) {
    const abschluss = bilanz ? await jahresabschluss.jahresabschluss(2026, today) : null;
    return {
      ergebnis: abschluss?.bilanzierend ? abschluss.report.jahresergebnis : (await auswertungen.euerForYear(2026)).gewinn,
      salden: (await buchhaltung.saldenliste(await buchhaltung.ledgerRangeDerFirma(2026))).map((r) => [r.account, r.saldo] as const),
      september: (await umsatzsteuer.computedValues({ year: 2026, month: 9 })).kz83,
      august: (await umsatzsteuer.computedValues({ year: 2026, month: 8 })).kz83,
      datev: parseDatevBuchungsstapel((await auswertungen.datevExport(2026)).bytes).bookings.length,
      journal: (await buchhaltung.loadJournal(2026, 9)).length,
    };
  }

  for (const kontenrahmen of ["SKR03", "SKR04"] as const)
    for (const versteuerung of ["ist", "soll"] as const)
      for (const rechtsform of ["einzelunternehmen", "gmbh"] as const)
        it(`Entwürfe ändern nichts, die Vorschau trifft den Stand nach dem Buchen (${kontenrahmen}, ${versteuerung}, ${rechtsform})`, async () => {
          const k = KONTEN[kontenrahmen];
          const bilanz = rechtsform === "gmbh";
          const gegen = bilanz ? k.gesellschafter : k.privat;
          await firma(kontenrahmen, versteuerung, rechtsform);
          // Beträge, deren Bemessungsgrundlagen erst zusammen einen weiteren vollen Euro ergeben
          await buchhaltung.createManualEntry(actor, buchung("2026-09-02", "Leistung privat genutzt", gegen, k.erloese19, 11_970, "USt19"), today);
          const vorher = await stand(bilanz);

          for (const entwurf of [
            buchung("2026-09-10", "Noch eine Leistung", gegen, k.erloese19, 23_870, "USt19"),
            ...(bilanz ? [] : [buchung("2026-08-11", "Ware privat entnommen", gegen, k.sach7, 10_733, "USt7")]),
            buchung("2026-09-12", "Porto", k.porto, bilanz ? k.gesellschafter : k.einlage, 1_235),
            ...(bilanz ? [] : [buchung("2026-09-13", "Geschäftsessen", k.bewirtung, k.einlage, 3_333)]),
          ])
            await buchhaltung.saveDraft(actor, { kind: "umbuchung", ...entwurf });
          await buchhaltung.saveDraft(actor, { kind: "umbuchung", ...buchung("2026-09-14", "Unfertig", k.porto, "", 99) });
          expect(await stand(bilanz)).toEqual(vorher);

          const { drafts, effect } = await auswertungen.draftOverview(today);
          const buchbar = drafts.filter((d) => d.problem === null);
          expect(drafts.filter((d) => d.problem !== null).map((d) => d.description)).toEqual(["Unfertig"]);
          await buchhaltung.bookDrafts(actor, buchbar, today);
          const nachher = await stand(bilanz);

          expect(effect!.years).toHaveLength(1);
          const jahr = effect!.years[0]!;
          expect(jahr).toMatchObject({ label: "2026", result: { before: vorher.ergebnis, after: nachher.ergebnis } });
          expect(nachher.ergebnis).not.toBe(vorher.ergebnis);
          const vor = new Map(vorher.salden);
          const geaendert = nachher.salden.filter(([konto, saldo]) => vor.get(konto) !== saldo);
          expect(jahr.accounts.map((a) => [a.account, a.before, a.after])).toEqual(geaendert.map(([konto, saldo]) => [konto, vor.get(konto) ?? 0, saldo]));
          const vat = Object.fromEntries(effect!.vat.map((v) => [v.label, [v.before, v.after]]));
          // Ohne Dauerfristverlängerung: 10. des Folgemonats, auf einen Werktag verschoben
          expect(effect!.vat.find((v) => v.label === "September 2026")).toMatchObject({ due: "2026-10-12", overdue: false });
          expect(vat).toEqual({
            "September 2026": [vorher.september, nachher.september],
            ...(bilanz ? {} : { "August 2026": [vorher.august, nachher.august] }),
          });
          expect(nachher.datev).toBeGreaterThan(vorher.datev);
        }, 60_000);

  it("die Umsatzsteuer trägt die Abgabefrist wie die Seite Fristen: überfällig erst danach, mit Dauerfristverlängerung später", async () => {
    await firma("SKR03", "ist", "einzelunternehmen");
    for (const date of ["2026-07-10", "2026-08-10"])
      await buchhaltung.saveDraft(actor, { kind: "umbuchung", ...buchung(date, "Leistung privat genutzt", "1800", "8400", 11_900, "USt19") });
    const fristen = async () => (await auswertungen.draftOverview("2026-09-11")).effect!.vat.map((v) => [v.label, v.due, v.overdue]);
    expect(await fristen()).toEqual([
      ["Juli 2026", "2026-08-10", true],
      ["August 2026", "2026-09-10", true],
    ]);
    await sql`insert into vat_extensions (year, active) values (2026, true)`;
    expect(await fristen()).toEqual([
      ["Juli 2026", "2026-09-10", true],
      ["August 2026", "2026-10-12", false],
    ]);
    // Was vor Haben anderswo gemeldet wurde, hat hier keine Frist
    await sql`update company set erste_voranmeldung = '2026-08'`;
    expect(await fristen()).toEqual([
      ["Juli 2026", null, false],
      ["August 2026", "2026-10-12", false],
    ]);
  });

  it("vor der Voranmeldung nennt die Vorprüfung Entwürfe mit Datum im Zeitraum, nach der Abgabe nicht mehr", async () => {
    await firma("SKR03", "ist", "einzelunternehmen");
    for (const date of ["2026-08-31", "2026-09-01", "2026-09-30", "2026-10-01"])
      await buchhaltung.saveDraft(actor, { kind: "umbuchung", ...buchung(date, "Porto", "4910", "1890", 100) });
    const hinweise = async (month: number) => {
      const period = { year: 2026, month };
      return (await umsatzsteuer.preflight(period, await umsatzsteuer.computeVatFigures(period))).filter((i) => i.link === "/buchungen/entwuerfe");
    };
    expect(await hinweise(9)).toEqual([{ tone: "info", text: "2 Entwürfe unter Buchungen mit Datum im Zeitraum.", link: "/buchungen/entwuerfe" }]);
    expect(await hinweise(43)).toMatchObject([{ text: "3 Entwürfe unter Buchungen mit Datum im Zeitraum." }]);
    expect(await hinweise(7)).toEqual([]);
    await sql`insert into vat_returns (year, month, status, source, sent_at, locked_at) values (2026, 9, 'sent', 'manuell', now(), now())`;
    expect(await hinweise(9)).toEqual([]);
  });

  it("ohne buchbaren Entwurf gibt es keine Wirkung", async () => {
    await firma("SKR03", "ist", "einzelunternehmen");
    await buchhaltung.saveDraft(actor, {
      kind: "umbuchung",
      date: null,
      description: "",
      lines: [
        { account: "", debit: 0, credit: 0 },
        { account: "", debit: 0, credit: 0 },
      ],
    });
    expect(await auswertungen.draftOverview(today)).toMatchObject({ effect: null, drafts: [{ problem: "Das Datum fehlt. Der Buchungstext fehlt." }] });
  });

  it("vor dem Jahresabschluss sind Entwürfe mit Datum im Jahr ein Hinweis und sperren nicht", async () => {
    await firma("SKR03", "ist", "gmbh");
    await buchhaltung.saveDraft(actor, { kind: "umbuchung", ...buchung("2025-12-31", "Porto", "4910", "0730", 100) });
    await buchhaltung.saveDraft(actor, { kind: "umbuchung", ...buchung("2026-01-01", "Porto", "4910", "0730", 100) });
    const abschluss = await jahresabschluss.jahresabschluss(2025, today);
    expect(abschluss.bilanzierend && abschluss.issues).toEqual([
      { tone: "hinweis", text: "Ein Entwurf unter Buchungen mit Datum in 2025 ist noch nicht gebucht.", entwuerfe: true },
    ]);
    await jahresabschluss.closeYear(actor, 2025, today);
  });

  it("vor der EÜR sind Entwürfe mit Datum im Jahr ein Hinweis, im Bilanzjahr nur beim Jahresabschluss", async () => {
    const hinweise = async () => (await jahreserklaerung.annualOverview(2025, today)).euer.issues.filter((i) => i.link === "/buchungen/entwuerfe");
    for (const [rechtsform, anzahl] of [
      ["einzelunternehmen", 1],
      ["gmbh", 0],
    ] as const) {
      await firma("SKR03", "ist", rechtsform);
      await buchhaltung.saveDraft(actor, { kind: "umbuchung", ...buchung("2025-12-31", "Porto", "4910", "1890", 100) });
      expect(await hinweise()).toHaveLength(anzahl);
    }
  });
});
