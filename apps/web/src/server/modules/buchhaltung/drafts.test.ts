import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { leeren, setupTestDb, testDatabaseUrl } from "../../test-db.ts";

/* Entwürfe manueller Buchungen (#4681): speichern, ändern, löschen und gemeinsam buchen, alle oder keinen */

describe.skipIf(!testDatabaseUrl)("Entwürfe manueller Buchungen (Postgres)", () => {
  let sql: postgres.Sql;
  let drafts: typeof import("./drafts.ts");
  let centers: typeof import("../kostenstellen/index.ts");
  const actor = "test-user";
  const today = "2026-10-04";

  beforeAll(async () => {
    sql = await setupTestDb();
    drafts = await import("./drafts.ts");
    centers = await import("../kostenstellen/index.ts");
  }, 30_000);
  afterAll(async () => {
    await sql?.end();
  });
  beforeEach(async () => {
    await leeren(
      sql,
    )`truncate booking_drafts, vat_returns, cost_centers, year_closings, journal_lines, journal_entries, company, audit_log, audit_chain cascade`;
    await sql`insert into company (id, name, strasse, plz, ort, email, steuernummer, bundesland, kontenrahmen, versteuerung, rechtsform)
      values (1, 'Testfirma', 'Musterstraße 1', '93047', 'Regensburg', 'rechnung@example.com', '198/113/10010', 'BY', 'SKR03', 'ist', 'einzelunternehmen')`;
  });

  const zeile = (account: string, debit: number, credit: number) => ({ account, debit, credit, taxCode: null, kost1Id: null, kost2Id: null });
  const porto = (description = "Porto privat bezahlt", date: string | null = "2026-09-10") => ({
    kind: "umbuchung" as const,
    date,
    description,
    lines: [zeile("4910", 500, 0), zeile("1890", 0, 500)],
  });
  const gebucht = async () => (await sql`select description, locked_at from journal_entries order by description`).map((e) => e.description as string);
  const offen = async () => (await drafts.listDrafts()).map((d) => d.description);

  it("speichert auch Unvollständiges und öffnet es wieder, wie es eingegeben war", async () => {
    const halb = { kind: "umbuchung" as const, date: null, description: "", lines: [zeile("Büromat", 1_250, 0), zeile("", 0, 0)] };
    const ref = await drafts.saveDraft(actor, halb);
    expect(await drafts.getDraft(ref.id)).toMatchObject({ ...halb, version: 1, createdBy: actor });
    const neu = await drafts.saveDraft("zweite", porto(), ref);
    expect(await drafts.getDraft(ref.id)).toMatchObject({ ...porto(), version: 2, createdBy: actor, updatedBy: "zweite" });
    expect(neu).toEqual({ id: ref.id, version: 2 });
    await drafts.deleteDraft(actor, neu);
    expect(await offen()).toEqual([]);
    expect((await sql`select action from audit_log where table_name = 'booking_drafts' order by seq`).map((r) => r.action)).toEqual([
      "INSERT",
      "UPDATE",
      "DELETE",
    ]);
  });

  it("überschreibt, löscht und bucht keinen Stand, den jemand inzwischen geändert hat", async () => {
    const alt = await drafts.saveDraft(actor, porto());
    await drafts.saveDraft("zweite", porto("Geändert"), alt);
    for (const versuch of [
      () => drafts.saveDraft(actor, porto("Überschrieben"), alt),
      () => drafts.deleteDraft(actor, alt),
      () => drafts.bookDrafts(actor, [alt], today),
      () => drafts.bookOpenedDraft(actor, alt, { ...porto("Aus dem Formular"), date: "2026-09-10" }, today),
    ])
      await expect(versuch()).rejects.toThrow(/inzwischen geändert/);
    expect(await offen()).toEqual(["Geändert"]);
    expect(await gebucht()).toEqual([]);
  });

  it("bucht alle in einer Transaktion und löscht sie", async () => {
    const center = await centers.createCostCenter(actor, { dimension: "kost1", code: "100", name: "Laden" });
    const zweite = porto("Zweite");
    const mitKost = { ...zweite, lines: zweite.lines.map((l, i) => (i === 0 ? { ...l, kost1Id: center } : l)) };
    const refs = [await drafts.saveDraft(actor, mitKost), await drafts.saveDraft(actor, porto("Erste", "2026-09-01"))];
    expect(await drafts.bookDrafts(actor, refs, today)).toHaveLength(2);
    expect(await offen()).toEqual([]);
    const zeilen = await sql`select e.date::text, e.description, e.source_type, e.locked_at is not null as fest, l.account, l.kost1
      from journal_entries e join journal_lines l on l.entry_id = e.id where l.debit > 0 order by e.date`;
    expect(zeilen.map((z) => ({ ...z }))).toEqual([
      { date: "2026-09-01", description: "Erste", source_type: "manuell", fest: true, account: "4910", kost1: null },
      { date: "2026-09-10", description: "Zweite", source_type: "manuell", fest: true, account: "4910", kost1: "100" },
    ]);
  });

  const gruende: [string, ReturnType<typeof porto>, string][] = [
    ["ohne Datum", porto("Ohne Tag", null), "Entwurf „Ohne Tag“: Das Datum fehlt."],
    ["ohne Buchungstext", porto(""), "Entwurf ohne Buchungstext vom 10.09.2026: Der Buchungstext fehlt."],
    ["in der Zukunft", porto("Später", "2026-10-05"), "Entwurf „Später“ vom 05.10.2026: Das Datum liegt in der Zukunft."],
    [
      "mit Soll ungleich Haben",
      { ...porto("Schief"), lines: [zeile("4910", 500, 0), zeile("1890", 0, 400)] },
      "Entwurf „Schief“ vom 10.09.2026: Soll und Haben sind nicht gleich",
    ],
    ["auf ein gesperrtes Konto", { ...porto("Bank"), lines: [zeile("4910", 500, 0), zeile("1200", 0, 500)] }, "Entwurf „Bank“ vom 10.09.2026: "],
    ["im gemeldeten Zeitraum", porto("Gemeldet", "2026-08-10"), "Entwurf „Gemeldet“ vom 10.08.2026: Der Zeitraum des Datums ist schon gemeldet"],
    ["im abgeschlossenen Jahr", porto("Vorjahr", "2025-12-31"), "Entwurf „Vorjahr“ vom 31.12.2025: Der Zeitraum des Datums ist schon gemeldet"],
  ];
  for (const [name, schlecht, grund] of gruende) {
    it(`bucht keinen, wenn einer scheitert, und nennt ihn: ${name}`, async () => {
      await sql`insert into year_closings (year) values (2025)`;
      await sql`insert into vat_returns (year, month, status, source, sent_at, locked_at) values (2026, 8, 'sent', 'manuell', now(), now())`;
      const refs = [await drafts.saveDraft(actor, porto("Gut", "2026-09-01")), await drafts.saveDraft(actor, schlecht)];
      await expect(drafts.bookDrafts(actor, refs, today)).rejects.toThrow(grund);
      expect(await gebucht()).toEqual([]);
      expect(await offen()).toHaveLength(2);
      // Die Liste nennt denselben Grund, ohne zu buchen
      const db = await import("../../db/index.ts");
      const plans = await db.db.transaction((tx) => drafts.planDrafts(tx, today), { accessMode: "read only" });
      const problem = plans.find((p) => p.draft.description === schlecht.description)!.problem!;
      expect(`${grund.split(": ")[0]}: ${problem}`).toContain(grund);
      expect(plans.find((p) => p.draft.description === "Gut")!.problem).toBeNull();
    });
  }

  it("bucht denselben Entwurf bei zwei gleichzeitigen Läufen einmal", async () => {
    const a = await drafts.saveDraft(actor, porto("Erste"));
    const b = await drafts.saveDraft(actor, porto("Zweite"));
    const laeufe = await Promise.allSettled([
      drafts.bookDrafts(actor, [a, b], today),
      drafts.bookDrafts(actor, [b, a], today),
      drafts.bookOpenedDraft(actor, a, { ...porto("Erste"), date: "2026-09-10" }, today),
    ]);
    expect(laeufe.filter((l) => l.status === "fulfilled")).toHaveLength(1);
    for (const l of laeufe) if (l.status === "rejected") expect(String(l.reason)).toMatch(/inzwischen geändert, gebucht oder gelöscht/);
    const texte = await gebucht();
    expect(new Set(texte).size).toBe(texte.length);
  });

  it("bucht aus dem Formular den geänderten Stand und löscht den Entwurf; scheitert es, bleibt er", async () => {
    const ref = await drafts.saveDraft(actor, porto());
    const schief = { ...porto("Neu"), date: "2026-09-10", lines: [zeile("4910", 1, 0), zeile("1890", 0, 2)] };
    await expect(drafts.bookOpenedDraft(actor, ref, schief, today)).rejects.toThrow(/Soll und Haben/);
    expect(await offen()).toEqual(["Porto privat bezahlt"]);
    await drafts.bookOpenedDraft(actor, ref, { ...porto("Neu"), date: "2026-09-10" }, today);
    expect(await gebucht()).toEqual(["Neu"]);
    expect(await offen()).toEqual([]);
  });
});
