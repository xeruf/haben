import { expect, type Page, test } from "@playwright/test";
import { day, SESSION } from "./daten.ts";
import { axeVerstoesse, bestaetigen, ohneAxeVerstoesse } from "./einrichtung.ts";
import { gehe, mitServerAufrufen } from "./warten.ts";

/*
 * Entwürfe manueller Buchungen (#4681): speichern, öffnen, gemeinsam prüfen und buchen. Gebucht wird nur zwischen zwei
 * Privatkonten und danach storniert, damit sich für die anderen Dateien kein Ergebnis ändert; gerechnet wird in
 * buchhaltung/drafts.test.ts und auswertungen/draft-preview.test.ts.
 */

test.use({ storageState: SESSION });
test.describe.configure({ mode: "serial" });

const ERSTER = "Entwurf: Privatkonto umbuchen";
const ZWEITER = "Entwurf: noch ohne Gegenkonto";
const ENTWUERFE = "/buchungen/entwuerfe";
const entwurf = (page: Page, text: string) => page.getByRole("region", { name: "Entwürfe" }).getByRole("row", { name: new RegExp(text) });

async function formular(page: Page, text: string, zeilen: { konto: string; soll?: string; haben?: string }[]) {
  await gehe(page, "/buchungen/neu");
  const form = page.getByRole("form", { name: "Manuelle Buchung" });
  await form.getByLabel("Datum").fill(day(0));
  await form.getByLabel("Buchungstext").fill(text);
  for (const [i, { konto, soll, haben }] of zeilen.entries()) {
    await form.getByLabel(`Konto Zeile ${i + 1}`).fill(konto);
    if (soll) await form.getByLabel(`Soll Zeile ${i + 1}`).fill(soll);
    if (haben) await form.getByLabel(`Haben Zeile ${i + 1}`).fill(haben);
  }
  return form;
}

test("Entwürfe: unvollständig speichern, öffnen und ergänzen, alle oder keinen buchen, am Handy bedienbar", async ({ page }) => {
  const erster = await formular(page, ERSTER, [
    { konto: "1800", soll: "40,00" },
    { konto: "1890", haben: "40,00" },
  ]);
  await erster.getByRole("button", { name: "Als Entwurf speichern" }).click();
  await page.waitForURL(`**${ENTWUERFE}`);
  await expect(entwurf(page, ERSTER)).toContainText("1800 an 1890");

  // Nur ein unlesbarer Betrag hält einen Entwurf auf, ein fehlendes Konto nicht
  const zweiter = await formular(page, ZWEITER, [{ konto: "1800", soll: "zehn" }]);
  await zweiter.getByRole("button", { name: "Als Entwurf speichern" }).click();
  await expect(zweiter.getByLabel("Soll Zeile 1")).toBeFocused();
  await zweiter.getByLabel("Soll Zeile 1").fill("10,00");
  await zweiter.getByRole("button", { name: "Als Entwurf speichern" }).click();
  await page.waitForURL(`**${ENTWUERFE}`);
  await expect(entwurf(page, ZWEITER)).toContainText("Noch nicht buchbar:");
  await expect(entwurf(page, ZWEITER).getByRole("button", { name: `${ZWEITER} buchen` })).toHaveCount(0);

  // Die Wirkung zählt nur, was sich buchen lässt
  const wirkung = page.getByRole("region", { name: "Wirkung" });
  await expect(wirkung).toContainText("Ohne einen Entwurf, der noch nicht buchbar ist.");
  await expect(wirkung.getByRole("row", { name: /^1800/ })).toContainText("40,00");
  await ohneAxeVerstoesse(page, [ENTWUERFE]);

  // Einer ist unvollständig: keiner wird gebucht, und die Seite nennt ihn
  await page.getByRole("button", { name: "Alle buchen" }).click();
  await bestaetigen(page, "Buchen");
  await expect(page.locator(".banner-danger")).toContainText(ZWEITER);
  await expect(entwurf(page, ERSTER)).toBeVisible();
  await expect(entwurf(page, ZWEITER)).toBeVisible();

  // Vor der Voranmeldung des Monats steht, was noch Entwurf ist
  await gehe(page, `/umsatzsteuer/${day(0).slice(0, 7)}`);
  const hinweis = page.getByRole("status").filter({ hasText: "2 Entwürfe unter Buchungen mit Datum im Zeitraum." });
  await expect(hinweis.getByRole("link", { name: "Zu den Entwürfen" })).toHaveAttribute("href", ENTWUERFE);

  await gehe(page, "/buchungen");
  await page.getByRole("link", { name: "2 Entwürfe" }).click();
  await entwurf(page, ZWEITER).getByRole("link", { name: ZWEITER }).click();
  const offen = page.getByRole("form", { name: "Manuelle Buchung" });
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Entwurf bearbeiten");
  await expect(offen.getByLabel("Soll Zeile 1")).toHaveValue("10,00");
  await offen.getByLabel("Konto Zeile 2").fill("1890");
  await offen.getByLabel("Haben Zeile 2").fill("10,00");
  expect(await axeVerstoesse(page), "Entwurf bearbeiten").toEqual([]);
  await offen.getByRole("button", { name: "Als Entwurf speichern" }).click();

  // Am Handy: alle buchen, danach stehen beide im Journal und keiner mehr unter den Entwürfen
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(entwurf(page, ZWEITER).getByRole("button", { name: `${ZWEITER} buchen` })).toBeVisible();
  await page.getByRole("button", { name: "Alle buchen" }).click();
  await expect(page.getByRole("dialog", { name: "2 Entwürfe buchen?" })).toContainText("50,00 €");
  expect(await axeVerstoesse(page), "Rückfrage am Handy").toEqual([]);
  await bestaetigen(page, "Buchen");
  await expect(page.getByRole("status").filter({ hasText: "2 Entwürfe gebucht." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Alle buchen" })).toHaveCount(0);

  await page.setViewportSize({ width: 1440, height: 900 });
  const [jahr, monat] = day(0).split("-").map(Number);
  await gehe(page, `/buchungen?jahr=${jahr}&monat=${monat}`);
  await expect(page.getByRole("link", { name: /\d Entw/ })).toHaveCount(0);
  for (const text of [ERSTER, ZWEITER]) {
    const zeile = page.getByRole("row", { name: new RegExp(text) }).filter({ hasNotText: "Storno:" });
    await zeile.getByRole("button", { name: "Buchungszeilen anzeigen" }).click();
    await page.getByRole("button", { name: `${text} stornieren` }).click();
    await mitServerAufrufen(page, () => page.getByRole("dialog").getByRole("button", { name: "Stornieren" }).click());
  }
});

test("Entwürfe: löschen", async ({ page }) => {
  const text = "Entwurf: wird verworfen";
  const form = await formular(page, text, [{ konto: "1800", soll: "5,00" }]);
  await form.getByRole("button", { name: "Als Entwurf speichern" }).click();
  await entwurf(page, text)
    .getByRole("button", { name: `${text} löschen` })
    .click();
  await bestaetigen(page, "Löschen");
  await expect(page.getByRole("status").filter({ hasText: "Entwurf gelöscht." })).toBeVisible();
  await expect(entwurf(page, text)).toHaveCount(0);
});
