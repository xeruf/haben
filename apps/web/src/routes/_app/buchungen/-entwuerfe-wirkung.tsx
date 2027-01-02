import { formatEuro } from "@haben/core";
import type { ReactNode } from "react";
import { SaldoBetrag } from "../../../components/Ledger.tsx";
import { entwuerfeText } from "../../../lib/entwuerfe.ts";
import { formatDate } from "../../../lib/format.ts";
import type { Overview } from "./entwuerfe.tsx";

type Effect = NonNullable<Overview["effect"]>;

/** Betrag ohne Soll oder Haben, bündig mit den Salden darunter (SaldoBetrag) */
const euro = (amount: number) => (
  <>
    {formatEuro(amount)}
    <span className="saldo-hint" />
  </>
);

/** Was sich mit dem Buchen aller Entwürfe ändert: Ergebnis, Umsatzsteuer und Salden; `offen` sind noch nicht buchbar und fehlen */
export function Wirkung({ effect, offen }: { effect: Effect; offen: number }) {
  const mehrereJahre = effect.years.length > 1;
  return (
    <section className="card" aria-labelledby="wirkung-heading">
      <h2 id="wirkung-heading" style={{ marginTop: 0 }}>
        Wirkung
      </h2>
      {offen > 0 && (
        <p className="small muted" style={{ marginTop: 0 }}>
          Ohne {offen === 1 ? "einen Entwurf, der" : `${entwuerfeText(offen)}, die`} noch nicht buchbar {offen === 1 ? "ist" : "sind"}.
        </p>
      )}
      <table className="report-table stack-table">
        <thead>
          <tr>
            <th scope="col">
              <span className="visually-hidden">Wert</span>
            </th>
            <th scope="col" className="num">
              Bisher
            </th>
            <th scope="col" className="num">
              Änderung
            </th>
            <th scope="col" className="num">
              Danach
            </th>
          </tr>
        </thead>
        <tbody>
          {effect.years.map((y) => (
            <ChangeRow key={y.label} label={<strong>Ergebnis {y.label}</strong>} change={y.result} format={euro} />
          ))}
          {effect.vat.map((v) => (
            <ChangeRow key={v.label} label={<VatLabel {...v} />} change={v} format={euro} />
          ))}
          {effect.years.flatMap((y) =>
            y.accounts.map((a) => (
              <ChangeRow
                key={`${y.label}-${a.account}`}
                label={
                  <>
                    <span className="mono">{a.account}</span> {a.name}
                    {mehrereJahre && ` · ${y.label}`}
                  </>
                }
                change={a}
                format={(saldo) => <SaldoBetrag kontenrahmen={effect.kontenrahmen} account={a.account} saldo={saldo} />}
              />
            )),
          )}
        </tbody>
      </table>
    </section>
  );
}

function VatLabel({ label, due, overdue }: Effect["vat"][number]) {
  return (
    <>
      <strong>Umsatzsteuer {label}</strong>
      {due && (
        <div className="small muted">
          fällig am {formatDate(due)}
          {overdue && " · überfällig"}
        </div>
      )}
    </>
  );
}

function ChangeRow({ label, change, format }: { label: ReactNode; change: { before: number; after: number }; format: (amount: number) => ReactNode }) {
  return (
    <tr>
      <th scope="row">{label}</th>
      <td className="num" data-label="Bisher">
        {format(change.before)}
      </td>
      <td className="num" data-label="Änderung">
        {format(change.after - change.before)}
      </td>
      <td className="num" data-label="Danach">
        {format(change.after)}
      </td>
    </tr>
  );
}
