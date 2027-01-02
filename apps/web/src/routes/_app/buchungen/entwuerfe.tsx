import { formatEuro } from "@haben/core";
import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { ConfirmDialog, type ConfirmFact } from "../../../components/ConfirmDialog.tsx";
import { Icon } from "../../../components/Icon.tsx";
import { NoticeBanner } from "../../../components/NoticeBanner.tsx";
import { entwuerfeText } from "../../../lib/entwuerfe.ts";
import { formatDate } from "../../../lib/format.ts";
import { tabTitel } from "../../../lib/tab-titel.ts";
import { useAction } from "../../../lib/use-action.ts";
import { bookDraftsFn, deleteDraftFn, getDraftOverview } from "../../../server/functions/drafts.ts";
import styles from "../../../styles/auswertungen.css?url";
import { Wirkung } from "./-entwuerfe-wirkung.tsx";

export const Route = createFileRoute("/_app/buchungen/entwuerfe")({
  loader: () => getDraftOverview(),
  head: () => ({ meta: [{ title: tabTitel("Entwürfe") }], links: [{ rel: "stylesheet", href: styles }] }),
  component: DraftsPage,
});

export type Overview = Awaited<ReturnType<typeof getDraftOverview>>;
type Draft = Overview["drafts"][number];

const draftSum = (d: Draft) => d.lines.reduce((sum, l) => sum + l.debit, 0);
const draftName = (d: Draft) => d.description || "ohne Buchungstext";

/** Die offene Rückfrage: diese Entwürfe buchen oder diesen löschen */
type Ask = { book: Draft[] } | { remove: Draft } | null;

function DraftsPage() {
  const { drafts, effect } = Route.useLoaderData();
  const router = useRouter();
  const book = useServerFn(bookDraftsFn);
  const remove = useServerFn(deleteDraftFn);
  const { busy, notice, run } = useAction();
  const [ask, setAsk] = useState<Ask>(null);
  const refs = (list: Draft[]) => list.map(({ id, version }) => ({ id, version }));
  const act = (work: () => Promise<unknown>, success: string) =>
    void run(async () => {
      await work();
      await router.invalidate();
    }, success);
  return (
    <>
      <div className="page-head">
        <div>
          <div className="eyebrow">
            <Link to="/buchungen">Buchungen</Link> › Entwürfe
          </div>
          <h1>Entwürfe</h1>
        </div>
        {drafts.length > 0 && (
          <div className="actions">
            <Link to="/buchungen/neu" className="btn">
              Buchung erfassen
            </Link>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => setAsk({ book: drafts })}>
              Alle buchen
            </button>
          </div>
        )}
      </div>
      <NoticeBanner notice={notice} />
      <section className="card" aria-label="Entwürfe">
        {drafts.length === 0 ? (
          <>
            <p className="muted" style={{ margin: 0 }}>
              Hier sammelst du Buchungen, bevor du sie zusammen prüfst und buchst.
            </p>
            <Link to="/buchungen/neu" className="btn btn-primary" style={{ alignSelf: "flex-start" }}>
              Buchung erfassen
            </Link>
          </>
        ) : (
          <DraftTable drafts={drafts} busy={busy} onAsk={setAsk} />
        )}
      </section>
      {effect && <Wirkung effect={effect} offen={drafts.filter((d) => d.problem !== null).length} />}
      {ask && "book" in ask && (
        <ConfirmDialog
          open
          title={ask.book.length === 1 ? `Entwurf „${draftName(ask.book[0]!)}“ buchen?` : `${entwuerfeText(ask.book.length)} buchen?`}
          facts={facts(ask.book)}
          confirmLabel="Buchen"
          onConfirm={() => act(() => book({ data: refs(ask.book) }), `${entwuerfeText(ask.book.length)} gebucht.`)}
          onClose={() => setAsk(null)}
        >
          <p>
            {ask.book.length === 1
              ? "Danach ist die Buchung festgeschrieben und lässt sich nur noch stornieren."
              : "Danach sind die Buchungen festgeschrieben und lassen sich nur noch stornieren."}
          </p>
        </ConfirmDialog>
      )}
      {ask && "remove" in ask && (
        <ConfirmDialog
          open
          title={`Entwurf „${draftName(ask.remove)}“ löschen?`}
          confirmLabel="Löschen"
          danger
          onConfirm={() => act(() => remove({ data: refs([ask.remove])[0]! }), "Entwurf gelöscht.")}
          onClose={() => setAsk(null)}
        >
          <p>Er lässt sich nicht zurückholen.</p>
        </ConfirmDialog>
      )}
    </>
  );
}

const facts = (list: Draft[]): ConfirmFact[] => [
  ...(list.length === 1 && list[0]!.date ? [{ label: "Datum", value: formatDate(list[0]!.date) }] : []),
  { label: "Betrag", value: formatEuro(list.reduce((sum, d) => sum + draftSum(d), 0)), strong: true },
];

function DraftTable({ drafts, busy, onAsk }: { drafts: Draft[]; busy: boolean; onAsk: (ask: Ask) => void }) {
  return (
    <table className="report-table stack-table">
      <thead>
        <tr>
          <th scope="col">Datum</th>
          <th scope="col">Buchungstext</th>
          <th scope="col">Soll an Haben</th>
          <th scope="col" className="num">
            Betrag
          </th>
          <th scope="col">Geändert</th>
          <th scope="col">
            <span className="visually-hidden">Aktionen</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {drafts.map((d) => (
          <DraftRow key={d.id} d={d} busy={busy} onAsk={onAsk} />
        ))}
      </tbody>
    </table>
  );
}

const accounts = (d: Draft, side: "debit" | "credit") => [...new Set(d.lines.filter((l) => l[side] > 0 && l.account).map((l) => l.account))].join(", ") || "…";

/** Ein Entwurf; was dem Buchen entgegensteht, steht darunter, und „Buchen“ gibt es erst ohne */
function DraftRow({ d, busy, onAsk }: { d: Draft; busy: boolean; onAsk: (ask: Ask) => void }) {
  return (
    <tr>
      <td data-label="Datum">{d.date ? formatDate(d.date) : "–"}</td>
      <td data-label="Text">
        <Link to="/buchungen/neu" search={{ entwurf: d.id }}>
          {draftName(d)}
        </Link>
        {d.problem && <div className="small muted">Noch nicht buchbar: {d.problem}</div>}
      </td>
      <td data-label="Konten">
        {accounts(d, "debit")} an {accounts(d, "credit")}
      </td>
      <td className="num" data-label="Betrag">
        {formatEuro(draftSum(d))}
      </td>
      <td className="small muted" data-label="Geändert">
        {formatDate(d.updatedAt)}
        {d.updatedByName && ` · ${d.updatedByName}`}
      </td>
      <td>
        <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 8 }}>
          {d.problem === null && (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onAsk({ book: [d] })} aria-label={`${draftName(d)} buchen`}>
              Buchen
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-danger"
            disabled={busy}
            onClick={() => onAsk({ remove: d })}
            aria-label={`${draftName(d)} löschen`}
          >
            <Icon name="trash" size={16} />
          </button>
        </div>
      </td>
    </tr>
  );
}
