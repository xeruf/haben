-- Entwürfe manueller Buchungen (#4681): Anlegen, Ändern und Löschen stehen im Änderungsprotokoll. Kein TRUNCATE, das liefe
-- am Audit-Log vorbei. Das Journal kennt die Tabelle nicht, seine Trigger und Siegel bleiben unverändert.
CREATE TRIGGER booking_drafts_audit AFTER INSERT OR UPDATE OR DELETE ON booking_drafts
  FOR EACH ROW EXECUTE FUNCTION haben_audit();
--> statement-breakpoint
CREATE TRIGGER booking_drafts_no_truncate BEFORE TRUNCATE ON booking_drafts
  FOR EACH STATEMENT EXECUTE FUNCTION haben_reject_truncate();
