import { MANUAL_MAX_LINES, type PostingLine } from "@haben/core";
import { and, asc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { withActor } from "../../db/actor.ts";
import { db, schema, type Db, type Tx } from "../../db/index.ts";
import { mitBezeichnung, UserError } from "../../errors.ts";
import { formatDate } from "../../../lib/format.ts";
import { zugangName } from "../../zugang-name.ts";
import { prepareCostCenterCodes } from "../kostenstellen/index.ts";
import { type Company, gbrPartnerNumberSchema } from "../stammdaten/index.ts";
import { datumGesperrt, journalZeilen } from "./ledger.ts";
import {
  bookManualEntry,
  ManualEntryError,
  manualEntrySchema,
  type ManualEntry,
  type ManualEntryInput,
  manualLineSchema,
  prepareManualEntry,
} from "./manual.ts";

/*
 * Entwürfe manueller Buchungen (#4681): eine eigene Tabelle neben dem Journal, das sie nicht kennt. Geprüft wird erst beim
 * Buchen, mit denselben Funktionen wie eine sofort gebuchte manuelle Buchung (manual.ts).
 */

const t = schema.bookingDrafts;

/** Was sich speichern und wieder öffnen lässt; ob es sich buchen lässt, prüft erst das Buchen */
export const bookingDraftSchema = z.object({
  kind: manualEntrySchema.shape.kind,
  date: z.iso.date().nullable(),
  description: z.string().trim().max(300),
  lines: z
    .array(manualLineSchema.extend({ account: z.string().trim().max(100) }))
    .min(2)
    .max(MANUAL_MAX_LINES),
  partnerNumber: gbrPartnerNumberSchema.nullish(),
});
export type BookingDraftInput = z.input<typeof bookingDraftSchema>;

/** Ein Entwurf in dem Stand, den die Seite zeigt */
export const draftRefSchema = z.object({ id: z.uuid(), version: z.number().int().min(1) });
export type DraftRef = z.output<typeof draftRefSchema>;

type Draft = typeof t.$inferSelect;

export interface ListedDraft extends Draft {
  /** Name des Zugangs, der zuletzt gespeichert hat */
  updatedByName: string | null;
}

/** Reihenfolge der Liste und des Buchens; ohne Datum am Ende */
const reihenfolge = [asc(t.date), asc(t.createdAt), asc(t.id)];

export function listDrafts(q: Db | Tx = db): Promise<ListedDraft[]> {
  return q
    .select({
      id: t.id,
      kind: t.kind,
      date: t.date,
      description: t.description,
      lines: t.lines,
      partnerNumber: t.partnerNumber,
      version: t.version,
      createdBy: t.createdBy,
      createdAt: t.createdAt,
      updatedBy: t.updatedBy,
      updatedAt: t.updatedAt,
      updatedByName: zugangName(t.updatedBy),
    })
    .from(t)
    .leftJoin(schema.user, eq(schema.user.id, t.updatedBy))
    .orderBy(...reihenfolge);
}

/** Zahl der Entwürfe, mit `zeitraum` nur die mit Datum darin */
export const countDrafts = (q: Db | Tx = db, zeitraum?: { von: string; bis: string }): Promise<number> =>
  q.$count(t, zeitraum && and(gte(t.date, zeitraum.von), lte(t.date, zeitraum.bis)));

const VERALTET = "Der Entwurf wurde inzwischen geändert, gebucht oder gelöscht. Bitte die Seite neu laden.";

export async function getDraft(id: string): Promise<Draft> {
  const [draft] = await db.select().from(t).where(eq(t.id, id));
  if (!draft) throw new ManualEntryError("Den Entwurf gibt es nicht mehr. Er ist gebucht oder gelöscht.");
  return draft;
}

/** Legt einen Entwurf an oder ändert den aus `ref`, wenn er noch in diesem Stand ist */
export async function saveDraft(actor: string, input: BookingDraftInput, ref?: DraftRef): Promise<DraftRef> {
  const { partnerNumber = null, ...entwurf } = bookingDraftSchema.parse(input);
  const values = {
    ...entwurf,
    partnerNumber,
    lines: entwurf.lines.map((l) => ({ ...l, kost1Id: l.kost1Id ?? null, kost2Id: l.kost2Id ?? null })),
    updatedBy: actor,
  };
  return withActor(actor, async (tx) => {
    const [saved] = ref
      ? await tx
          .update(t)
          .set({ ...values, version: sql`${t.version} + 1`, updatedAt: sql`now()` })
          .where(and(eq(t.id, ref.id), eq(t.version, ref.version)))
          .returning({ id: t.id, version: t.version })
      : await tx
          .insert(t)
          .values({ ...values, createdBy: actor })
          .returning({ id: t.id, version: t.version });
    if (!saved) throw new ManualEntryError(VERALTET);
    return saved;
  });
}

export async function deleteDraft(actor: string, ref: DraftRef): Promise<void> {
  await withActor(actor, async (tx) => {
    await lockDrafts(tx, [ref]);
    await tx.delete(t).where(eq(t.id, ref.id));
  });
}

/** Sperrt die Entwürfe bis zum Ende der Transaktion, in der Reihenfolge des Buchens; lehnt ab, was nicht mehr im gezeigten Stand ist */
async function lockDrafts(tx: Tx, refs: readonly DraftRef[]): Promise<Draft[]> {
  const stand = new Map(refs.map((r) => [r.id, r.version]));
  const ids = [...stand.keys()];
  // Erst nach ID, damit zwei gleichzeitige Läufe in derselben Reihenfolge sperren
  await tx.select({ id: t.id }).from(t).where(inArray(t.id, ids)).orderBy(asc(t.id)).for("update");
  const drafts = await tx
    .select()
    .from(t)
    .where(inArray(t.id, ids))
    .orderBy(...reihenfolge);
  if (drafts.length !== ids.length || drafts.some((d) => d.version !== stand.get(d.id))) throw new ManualEntryError(VERALTET);
  return drafts;
}

const draftName = (d: Pick<Draft, "description" | "date">) =>
  `Entwurf ${d.description ? `„${d.description}“` : "ohne Buchungstext"}${d.date ? ` vom ${formatDate(d.date)}` : ""}`;

/** Der Entwurf als Eingabe einer manuellen Buchung; was dafür ganz fehlt, steht im Fehler */
function draftEntry(d: Draft): ManualEntry {
  const fehlt = [...(d.date ? [] : ["Das Datum fehlt"]), ...(d.description.length < 3 ? ["Der Buchungstext fehlt"] : [])];
  if (fehlt.length > 0) throw new ManualEntryError(`${fehlt.join(". ")}.`);
  return manualEntrySchema.parse({ ...d, partnerNumber: d.partnerNumber ?? undefined });
}

/** Bucht die Entwürfe in einer Transaktion, alle oder keinen; der Fehler nennt den Entwurf, an dem es liegt */
export async function bookDrafts(actor: string, refs: readonly DraftRef[], today: string): Promise<string[]> {
  if (refs.length === 0) return [];
  return withActor(actor, async (tx) => {
    const drafts = await lockDrafts(tx, refs);
    // Alle Kostenstellen vor der ersten Buchung: Danach hält die Transaktion die Audit-Kette, und die kommt immer zuletzt
    await prepareCostCenterCodes(
      tx,
      drafts.flatMap((d) => d.lines),
    );
    const entries: string[] = [];
    for (const d of drafts) entries.push(await mitBezeichnung(draftName(d), async () => bookManualEntry(tx, draftEntry(d), today)));
    await tx.delete(t).where(
      inArray(
        t.id,
        drafts.map((d) => d.id),
      ),
    );
    return entries;
  });
}

/** Bucht die Eingabe aus dem Formular eines geöffneten Entwurfs und löscht ihn in derselben Transaktion */
export async function bookOpenedDraft(actor: string, ref: DraftRef, input: ManualEntryInput, today: string): Promise<string> {
  const entry = manualEntrySchema.parse(input);
  return withActor(actor, async (tx) => {
    await lockDrafts(tx, [ref]);
    const id = await bookManualEntry(tx, entry, today);
    await tx.delete(t).where(eq(t.id, ref.id));
    return id;
  });
}

/** Ein Entwurf, wie er jetzt ins Journal käme, oder der Grund, warum er sich nicht buchen lässt */
export type DraftPlan = { draft: ListedDraft } & (
  | { problem: string }
  | { problem: null; books: Company; date: string; opening: boolean; lines: PostingLine[] }
);

/** Prüft jeden Entwurf für sich mit den Prüfungen des Buchens, ohne zu sperren oder zu schreiben */
export async function planDrafts(tx: Tx, today: string): Promise<DraftPlan[]> {
  const plans: DraftPlan[] = [];
  for (const draft of await listDrafts(tx)) plans.push(await planDraft(tx, draft, today));
  return plans;
}

async function planDraft(tx: Tx, draft: ListedDraft, today: string): Promise<DraftPlan> {
  try {
    const { books, posting } = await prepareManualEntry(tx, draftEntry(draft), today, false);
    const gesperrt = await datumGesperrt(tx, books, posting.date);
    if (gesperrt) return { draft, problem: gesperrt };
    return { draft, problem: null, books, date: posting.date, opening: draft.kind === "eroeffnung", lines: journalZeilen(books, posting) };
  } catch (error) {
    if (error instanceof UserError) return { draft, problem: error.message };
    throw error;
  }
}
