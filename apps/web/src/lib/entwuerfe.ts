/** „Ein Entwurf“, „3 Entwürfe“ */
export const entwuerfeText = (n: number): string => (n === 1 ? "Ein Entwurf" : `${n} Entwürfe`);

/** Hinweis vor dem Abschluss eines Jahres; er sperrt nicht. null ohne Entwürfe */
export const entwuerfeHinweis = (n: number, jahr: number): string | null =>
  n === 0 ? null : `${entwuerfeText(n)} unter Buchungen mit Datum in ${jahr} ${n === 1 ? "ist" : "sind"} noch nicht gebucht.`;
