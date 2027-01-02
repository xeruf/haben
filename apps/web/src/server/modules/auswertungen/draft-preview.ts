import {
  abschluss,
  type Cents,
  computeUstva,
  dueDate,
  euerAusZeilen,
  euerErgebnis,
  type EuerLineKey,
  filingPeriodOfMonth,
  frequencyAt,
  gewinnermittlungImJahr,
  istUstVerrechnung,
  JOURNAL_KENNZAHLEN,
  kennzahlenAusJournal,
  lastMonthOfPeriod,
  type Kontenrahmen,
  leereEuerAusJournal,
  monthOfDate,
  parsePeriodKey,
  periodKey,
  periodLabel,
  type PostingLine,
  resolveOwnAccount,
  type VatPeriod,
  wirtschaftsjahrZu,
  zeitraumZaehlt,
} from "@haben/core";
import { jahrText } from "../../../lib/jahre.ts";
import { db, type Tx } from "../../db/index.ts";
import { accountName, type DraftPlan, ledgerRangeDerFirma, planDrafts, saldenliste } from "../buchhaltung/index.ts";
import { loadOwnAccountParents } from "../eigene-konten/index.ts";
import { type Company, kleinunternehmerForMonth, kleinunternehmerHistory, wirtschaftsjahrEinstellung } from "../stammdaten/index.ts";
import { computeVatFigures, dauerfristFor, kz39For, loadFrequencies, voranmeldungenAb } from "../umsatzsteuer/index.ts";
import { zwischenkontoAlsVorsteuer } from "./euer-journal-buchungen.ts";
import { euerForYear } from "./reports.ts";

/*
 * Vorschau der Entwürfe (#4681): „vorher“ kommt aus den vorhandenen Auswertungen, „nachher“ rechnen dieselben Formeln aus
 * @haben/core mit den Zeilen dazu, die das Buchen schriebe. Eine zurückgerollte Buchung hielte dafür die Sperre der
 * Audit-Kette und verbrauchte deren Nummern; diese Transaktion darf nur lesen.
 */

export interface Change {
  before: Cents;
  after: Cents;
}

export interface DraftEffect {
  kontenrahmen: Kontenrahmen;
  years: { label: string; result: Change; accounts: ({ account: string; name: string } & Change)[] }[];
  /** Zahllast je Voranmeldungszeitraum, nur wo sie sich ändert; `due` null, wenn ihn die Fristen nicht zählen */
  vat: ({ label: string; due: string | null; overdue: boolean } & Change)[];
}

type Booking = Extract<DraftPlan, { problem: null }>;

/** Entwürfe mit dem, was dem Buchen entgegensteht, und der gemeinsamen Wirkung der buchbaren; null, wenn keiner buchbar ist */
export function draftOverview(today: string): Promise<{ drafts: (DraftPlan["draft"] & { problem: string | null })[]; effect: DraftEffect | null }> {
  return db.transaction(
    async (tx) => {
      const plans = await planDrafts(tx, today);
      const bookings = plans.filter((p): p is Booking => p.problem === null);
      const first = bookings[0];
      return {
        drafts: plans.map(({ draft, problem }) => ({ ...draft, problem })),
        effect: first
          ? {
              kontenrahmen: first.books.kontenrahmen,
              years: await yearEffects(tx, first.books, bookings),
              vat: await vatEffects(tx, first.books, bookings, today),
            }
          : null,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

function groupBy<K, V>(values: readonly V[], key: (value: V) => K): Map<K, V[]> {
  const groups = new Map<K, V[]>();
  for (const v of values) groups.set(key(v), [...(groups.get(key(v)) ?? []), v]);
  return groups;
}

const balance = (lines: readonly PostingLine[]): Cents => lines.reduce((sum, l) => sum + l.debit - l.credit, 0);

async function yearEffects(tx: Tx, books: Company, bookings: Booking[]): Promise<DraftEffect["years"]> {
  const einstellung = wirtschaftsjahrEinstellung(books);
  const years: DraftEffect["years"] = [];
  for (const [year, inYear] of groupBy(bookings, (b) => wirtschaftsjahrZu(b.date, einstellung).jahr)) {
    const range = await ledgerRangeDerFirma(year, undefined, tx);
    const saldo = new Map((await saldenliste(range, {}, tx)).filter((r) => r.kontenrahmen === books.kontenrahmen).map((r) => [r.account, r.saldo]));
    const lines = groupBy(
      inYear.flatMap((b) => b.lines),
      (l) => l.account,
    );
    years.push({
      label: jahrText(year, einstellung),
      result: gewinnermittlungImJahr(books, year) === "bilanz" ? await bilanzResult(tx, books.kontenrahmen, year, inYear) : await euerResult(tx, year, inYear),
      accounts: [...lines]
        .map(([account, l]) => {
          const before = saldo.get(account) ?? 0;
          return { account, name: accountName(books.kontenrahmen, account), before, after: before + balance(l) };
        })
        .sort((a, b) => a.account.localeCompare(b.account)),
    });
  }
  return years;
}

async function bilanzResult(tx: Tx, kontenrahmen: Kontenrahmen, year: number, bookings: Booking[]): Promise<Change> {
  const eigene = await loadOwnAccountParents(kontenrahmen, tx);
  const vorher = (await saldenliste(await ledgerRangeDerFirma(year, undefined, tx), { aufgeloest: true }, tx)).filter((r) => r.kontenrahmen === kontenrahmen);
  const neu = bookings.flatMap((b) => b.lines).map((l) => ({ account: resolveOwnAccount(kontenrahmen, l.account, eigene), saldo: l.debit - l.credit }));
  const summen = [...groupBy([...vorher, ...neu], (r) => r.account)].map(([account, rows]) => ({ account, saldo: rows.reduce((s, r) => s + r.saldo, 0) }));
  return { before: abschluss(kontenrahmen, vorher).jahresergebnis, after: abschluss(kontenrahmen, summen).jahresergebnis };
}

async function euerResult(tx: Tx, year: number, bookings: Booking[]): Promise<Change> {
  const kleinunternehmer = await kleinunternehmerHistory(tx);
  const summen = new Map<EuerLineKey, Cents>();
  for (const { books, lines, date } of bookings) {
    const eigene = await loadOwnAccountParents(books.kontenrahmen, tx);
    const zeilen = lines.map((l) => ({ ...l, account: resolveOwnAccount(books.kontenrahmen, l.account, eigene) }));
    // Wie wirkungDerBuchung für eine Buchung ohne Beleg und Zahlung: Eine Umbuchung der Steuersalden wirkt nicht
    if (istUstVerrechnung(books.kontenrahmen, zeilen)) continue;
    const wirkung = euerAusZeilen(
      books.kontenrahmen,
      zwischenkontoAlsVorsteuer(books.kontenrahmen, zeilen),
      "sonst",
      leereEuerAusJournal(),
      kleinunternehmer(date),
    );
    for (const [key, betrag] of Object.entries(wirkung.zeilen) as [EuerLineKey, Cents][]) summen.set(key, (summen.get(key) ?? 0) + betrag);
  }
  const before = (await euerForYear(year, tx)).gewinn;
  return { before, after: before + euerErgebnis(year, summen, { einnahmen: [], ausgaben: [] }, leereEuerAusJournal()).gewinn };
}

/** Abgabefrist wie auf der Seite Fristen (finanzamt/fristen-arten.ts); der Entwurf selbst kann dort der erste Buchungsmonat werden */
async function filingDue(tx: Tx, books: Company, period: VatPeriod, frequencies: Awaited<ReturnType<typeof loadFrequencies>>): Promise<string | null> {
  const last = lastMonthOfPeriod(period);
  const start = parsePeriodKey(voranmeldungenAb(books, periodKey(last)))!;
  if (!zeitraumZaehlt(frequencies, start, period, await kleinunternehmerForMonth(last.year, last.month, tx))) return null;
  return dueDate(period, books.bundesland, await dauerfristFor(period, tx));
}

async function vatEffects(tx: Tx, books: Company, bookings: Booking[], today: string): Promise<DraftEffect["vat"]> {
  const frequencies = await loadFrequencies(tx);
  const periods = new Map<string, { period: VatPeriod; lines: PostingLine[][] }>();
  for (const b of bookings) {
    const month = monthOfDate(b.date);
    const period = b.opening ? null : filingPeriodOfMonth(month, frequencyAt(frequencies, month));
    if (!period) continue;
    const key = periodKey(period);
    periods.set(key, { period, lines: [...(periods.get(key)?.lines ?? []), b.lines] });
  }
  const effects: DraftEffect["vat"] = [];
  for (const { period, lines } of periods.values()) {
    const figures = { ...(await computeVatFigures(period, tx)), kz39: await kz39For(period, tx) };
    const neu = kennzahlenAusJournal(books.kontenrahmen, figures.versteuerung, lines);
    const danach = { ...figures, ...Object.fromEntries(JOURNAL_KENNZAHLEN.map((kz) => [kz, figures[kz] + neu[kz]])) };
    const change = { before: computeUstva(figures).kz83, after: computeUstva(danach).kz83 };
    if (change.before === change.after) continue;
    const due = await filingDue(tx, books, period, frequencies);
    effects.push({ label: periodLabel(period), due, overdue: due !== null && due < today, ...change });
  }
  return effects;
}
