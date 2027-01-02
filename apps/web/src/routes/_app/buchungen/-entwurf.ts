import { formatDecimal } from "@haben/core";
import { useServerFn } from "@tanstack/react-start";
import { bookOpenedDraftFn, type getDraftFn, saveDraftFn } from "../../../server/functions/drafts.ts";
import { createManualEntryFn } from "../../../server/functions/journal.ts";
import { emptyRow, type Row } from "./-buchungs-zeile.tsx";
import type { Data } from "./neu.tsx";

/** Entwurf einer manuellen Buchung (#4681) im Formular von neu.tsx: öffnen, speichern, buchen */

export type Draft = Awaited<ReturnType<typeof getDraftFn>>;
type Eingabe = Parameters<typeof createManualEntryFn>[0]["data"];
type EntwurfEingabe = Parameters<typeof saveDraftFn>[0]["data"]["entry"];

const betrag = (cents: number) => (cents === 0 ? "" : formatDecimal(cents));

/** Zeilen des Formulars aus einem Entwurf; was keinem Konto zugeordnet war, steht wieder als Eingabe im Feld */
export const zeilenAusEntwurf = (lines: Draft["lines"], accounts: Data["accounts"]): Row[] =>
  lines.map((l, i) => ({
    ...emptyRow(i + 1),
    account: accounts[l.account] !== undefined || /^\d{1,4}$/.test(l.account) ? l.account : "",
    accountText: l.account,
    debit: betrag(l.debit),
    credit: betrag(l.credit),
    taxCode: l.taxCode ?? "",
    kost1Id: l.kost1Id ?? "",
    kost2Id: l.kost2Id ?? "",
  }));

/** Die Zeilen für den Entwurf: statt eines Kontos, das noch nicht feststeht, die Eingabe aus dem Feld */
export const entwurfZeilen = (lines: Eingabe["lines"], rows: readonly Row[]): EntwurfEingabe["lines"] =>
  lines.map((l, i) => ({ ...l, account: l.account || rows[i]!.accountText }));

/** Speichern und Buchen; aus einem geöffneten Entwurf ändert bzw. ersetzt beides genau ihn */
export function useEntwurf(draft: Draft | null) {
  const create = useServerFn(createManualEntryFn);
  const book = useServerFn(bookOpenedDraftFn);
  const save = useServerFn(saveDraftFn);
  const ref = draft ? { id: draft.id, version: draft.version } : undefined;
  return {
    speichern: (entry: EntwurfEingabe) => save({ data: { entry, ref } }),
    buchen: (entry: Eingabe) => (ref ? book({ data: { entry, ref } }) : create({ data: entry })),
  };
}
