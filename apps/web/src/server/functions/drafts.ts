import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { draftOverview } from "../modules/auswertungen/index.ts";
import {
  bookDrafts,
  bookingDraftSchema,
  bookOpenedDraft,
  countDrafts,
  deleteDraft,
  draftRefSchema,
  getDraft,
  manualEntrySchema,
  saveDraft,
} from "../modules/buchhaltung/index.ts";
import { authMiddleware } from "../middleware.ts";
import { today } from "../today.ts";

/*
 * Entwürfe manueller Buchungen (#4681), nur für den Inhaber: Die Steuerberatung sieht das Festgeschriebene, wie bei
 * Rechnungen nicht die Entwürfe.
 */

/** Zahl der offenen Entwürfe für die Seite Buchungen */
export const getDraftCount = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(() => countDrafts());

/** Alle Entwürfe mit dem, was dem Buchen entgegensteht, und ihrer gemeinsamen Wirkung */
export const getDraftOverview = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(() => draftOverview(today()));

export const getDraftFn = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator(z.object({ id: z.uuid() }))
  .handler(({ data }) => getDraft(data.id));

/** Legt einen Entwurf an oder ändert den aus `ref` */
export const saveDraftFn = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object({ entry: bookingDraftSchema, ref: draftRefSchema.optional() }))
  .handler(({ data, context }) => saveDraft(context.user.id, data.entry, data.ref));

export const deleteDraftFn = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(draftRefSchema)
  .handler(({ data, context }) => deleteDraft(context.user.id, data));

/** Bucht die genannten Entwürfe zusammen, alle oder keinen */
export const bookDraftsFn = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.array(draftRefSchema).min(1))
  .handler(async ({ data, context }) => ({ gebucht: (await bookDrafts(context.user.id, data, today())).length }));

/** Bucht einen geöffneten Entwurf, wie er im Formular steht */
export const bookOpenedDraftFn = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object({ entry: manualEntrySchema, ref: draftRefSchema }))
  .handler(async ({ data, context }) => ({ id: await bookOpenedDraft(context.user.id, data.ref, data.entry, today()) }));
