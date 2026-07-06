# DocShock – Vertragsmanager & Terminanfrage-Plattform

Fertige, eigenständige Web-App (reines Node.js, keine Installation von
Fremdpaketen nötig). Enthält:

**Terminanfrage (öffentliche Startseite `/`)**
- Bereiche wählen → Rechnungen hochladen → Kontaktdaten → Bestätigung
- Kurze, überspringbare Wegführung beim ersten Besuch
- Automatische Bestätigungsmail (lokal simuliert, echte Anbindung siehe unten)

**Kundenportal `/customer.html`**
- Registrierung mit Wahl eines Abo-Modells (siehe Preise unten) – Zugriff auf
  den Vertragsmanager ist an ein aktives Abo gekoppelt
- Vertragsmanager: eigene Verträge hinterlegen, Gesamtkosten im Blick behalten,
  je Vertrag ein Dokumentenordner für Rechnungen/Unterlagen
- Buchung neuer Tarife (Mobilfunk, Festnetz, Strom, Gas, Leasing,
  Versicherungen, Software) direkt über den Manager
- Analyse-Funktion: vergleicht bestehende Verträge automatisch mit
  günstigeren verfügbaren Tarifen und zeigt Einsparpotenzial
- Support-Ticket-System
- Terminkalender für Beratungstermine
- Kurze, überspringbare Einführungstour (auch später über "Kurze Einführung" abrufbar)

**Admin-Bereich `/admin.html`**
- Alle Anfragen sehen, Status setzen, Dateien einsehen
- Mitarbeiter anlegen/deaktivieren/löschen, Anfragen zuweisen, CSV-Export
- Verträge aller Kunden einsehen und selbst welche hinterlegen
- Kundenübersicht (Abo-Modell, Status)
- Tickets beantworten, Termine bestätigen/absagen
- Mitarbeiter-Login: sieht ausschließlich die ihm zugewiesenen Anfragen,
  außerdem Zugriff auf Tickets und Termine (aber nicht auf Vertrags-/Kundenverwaltung)

## Preise (aktuell im Code hinterlegt, siehe `lib/pricing.js`)

| Modell | Preis pro Vertrag/Monat | Einrichtung |
|---|---|---|
| 24 Monate Laufzeit | 4,00 € | einmalig 378,00 € |
| Flexibel, ohne Laufzeit | 6,65 € | 39,98 € pro Vertrag |

**Neu in dieser Version:**
- Registrierung ist B2B-Pflicht (Firmenname erforderlich)
- Zahlung per Überweisung (mit automatisch generiertem Verwendungszweck) oder
  Stripe (Code vorbereitet, siehe unten)
- Vollmacht: Kunde muss vor Nutzung eine Vollmacht digital erteilen (Checkbox +
  Namenseingabe als Bestätigung), Zertifikat zum Ausdrucken/Speichern abrufbar
- Legitimationsprüfung: Kunde lädt Personalausweis, Firmenbriefbogen und
  Gewerbeanmeldung hoch – nur für Admins einsehbar (nicht für Mitarbeiter)
- Vollständiger Vertragsmanager ist erst nutzbar, wenn Zahlung bestätigt,
  Vollmacht erteilt UND alle drei Dokumente hochgeladen sind
- "Passwort ändern" für alle Rollen (Kunde, Mitarbeiter, Admin)
- Tarifverwaltung durch den Admin (statt fest im Code), inkl. Löschen
- Echter Newsletter-Versand an alle Kunden mit Opt-in, inkl. Abmeldelink

## Zahlungsabwicklung einrichten

**Überweisung (Standard, funktioniert sofort):**
Bankdaten in `lib/bank-details.js` eintragen. Admin bestätigt den Zahlungseingang
manuell im Tab "Kunden" über den Button "Bestätigen" – danach ist der Kunde
automatisch freigeschaltet.

**Stripe (optional, für Kartenzahlung):**
1. Stripe-Konto anlegen, API-Keys unter "Entwickler" kopieren
2. Umgebungsvariablen setzen, bevor der Server startet:
   ```
   export STRIPE_SECRET_KEY=sk_live_...
   export STRIPE_WEBHOOK_SECRET=whsec_...
   ```
3. In Stripe einen Webhook auf `https://ihre-domain.de/api/webhooks/stripe`
   für das Event `checkout.session.completed` einrichten
4. Der Code in `lib/stripe.js` ruft die Stripe-REST-API direkt per `fetch` auf
   (kein SDK-Install nötig). **Wichtig:** Das konnte in der Entwicklungsumgebung
   nicht gegen echte Stripe-Server getestet werden (kein Internetzugang dort) –
   bitte einmal mit einem Stripe-Testkey selbst durchklicken, bevor es live geht.

## Rechtliche Hinweise zu den neuen Funktionen

- **Vollmacht**: Die Vollmacht wird per Checkbox + eingetipptem Namen erteilt
  (kein handschriftliches Signaturbild). Das reicht rechtlich für viele Zwecke,
  aber manche Vertragspartner (z. B. bestimmte Energieversorger) verlangen
  eigene, unterschriebene Vollmachtsformulare – das muss im Einzelfall geprüft werden.
- **Personalausweiskopien**: In Deutschland regelt § 20 Personalausweisgesetz,
  wofür Ausweiskopien verwendet werden dürfen. Vor dem Live-Gang unbedingt
  anwaltlich prüfen lassen, ob und wie ihr diese Dokumente speichern dürft.
  Der Zugriff ist im System bereits auf Admins beschränkt (Mitarbeiter sehen
  diese Dokumente nicht).
- **Newsletter**: Aktuell Single-Opt-in (Checkbox bei Registrierung) mit
  Abmeldelink in jeder Mail. Für volle UWG-Konformität wird in der Praxis oft
  ein Double-Opt-in (Bestätigungsmail mit Klick-Link) verlangt – das ist hier
  noch nicht umgesetzt.


## E-Mail-Versand einrichten (Webador)

Standardmäßig werden E-Mails nur lokal protokolliert (`data/emails.log`). Für echten
Versand über euer Webador-Postfach `business@docshock.de`:

**1. Mailbox bei Webador anlegen** (falls noch nicht geschehen): Im Webador-Dashboard
unter "E-Mail" die Adresse `business@docshock.de` anlegen und ein Mailbox-Passwort
vergeben. **Wichtig:** Das ist ein anderes Passwort als euer Webador-Login-Passwort.

**2. nodemailer installieren** (einmalig, auf eurem Server mit Internetzugang):
```
npm install nodemailer
```

**3. Umgebungsvariablen setzen, bevor der Server startet:**
```
export SMTP_HOST=mail.webador.com
export SMTP_PORT=587
export SMTP_USER=business@docshock.de
export SMTP_PASS=euer-mailbox-passwort
```
Dann wie gewohnt `node server.js` starten.

**4. Absendername/-adresse im Admin-Bereich prüfen:** Unter "Einstellungen" →
"E-Mail-Versand" ist `business@docshock.de` bereits als Absender hinterlegt; dort
seht ihr auch live, ob SMTP aktiv erkannt wurde.

Ohne SMTP-Konfiguration läuft die Software genauso weiter wie vorher (E-Mails werden
nur protokolliert) – nichts bricht, wenn ihr das nicht sofort einrichtet.

## Werbebanner (Cross-Selling im Kundenbereich)

Unter Admin → "Werbebanner" könnt ihr Bild, Titel, Text und einen optionalen Link
hinterlegen. Aktive Banner erscheinen als automatisch rotierendes Karussell auf der
Übersichtsseite jedes eingeloggten Kunden. Kein Programmieren nötig.

## Kundendokumente mit persönlicher Botschaft

Im Kundendetail-Panel (Admin → Kunden → Details) könnt ihr beim "Kundendokument
erstellen" zusätzlich eine persönliche Botschaft und Bilder einfügen. Das Dokument
zeigt zusätzlich automatisch passende Zusatzangebote für Bereiche, die der Kunde noch
nicht gebucht hat (Cross-Selling), und lässt sich über den Browser-Druckdialog als PDF
speichern.


## Rechtliche Entwürfe (Ordner `legal-drafts/`)

- `nutzungsvertrag_agb.docx` – Entwurf für Nutzungsvertrag/AGB inkl. der
  oben genannten Preise
- `datenschutzerklaerung.docx` – Entwurf für die Datenschutzerklärung

**Beides sind unverbindliche Formulierungsvorschläge, keine Rechtsberatung.**
Beide Dokumente enthalten deutlich markierte Platzhalter (Firmendaten,
Fristen, Widerrufsbelehrung) und müssen vor dem Live-Gang von einem Anwalt
geprüft und vervollständigt werden – insbesondere Widerrufsrecht,
Kündigungsfristen und Haftungsregelungen.

## 1. Lokal starten

Voraussetzung: Node.js ab Version 18 (`node -v` prüfen).

```bash
node server.js
```

Danach erreichbar unter:
- Kunden-Formular: http://localhost:3000/
- Admin-Bereich: http://localhost:3000/admin.html

**Erster Admin-Login (unbedingt sofort ändern!):**
- E-Mail: `admin@example.de`
- Passwort: `AendernSie-Mich123!`

Passwort ändern: aktuell am einfachsten über `data/users.json` einen neuen
Hash setzen (Skript unten) – ein "Passwort ändern"-Formular im Admin-Bereich
ist eine sinnvolle nächste Ausbaustufe.

```bash
node -e "console.log(require('./lib/auth').hashPassword('NeuesSicheresPasswort!'))"
# den Ausgabe-String in data/users.json beim admin-Eintrag als passwordHash eintragen
```

## 2. Wie die Daten gespeichert werden

Aktuell als JSON-Dateien in `data/` (einfach, transparent, ausreichend für
Start und mittlere Last). Hochgeladene Dateien liegen verschlüsselt-frei,
aber zugriffsgeschützt in `uploads/<anfrage-id>/`. Für höheres Volumen später
auf eine echte Datenbank (z. B. PostgreSQL) migrieren – die Zugriffe sind
bewusst in `lib/store.js` gekapselt, damit der Austausch an einer Stelle
passiert statt im ganzen Code verteilt.

## 3. Vor dem echten Go-Live unbedingt erledigen

**Rechtlich (Pflicht in Deutschland/EU):**
- [ ] `public/datenschutz.html` durch echte, rechtsverbindliche
      Datenschutzerklärung ersetzen (Anwalt oder geprüften Generator nutzen)
- [ ] Impressum ergänzen
- [ ] AGB, falls Termin/Beratung kostenpflichtig ist

**Technisch:**
- [ ] Auf einen Server mit **EU-Standort** deployen (Hetzner, IONOS, o.ä.)
- [ ] HTTPS/SSL aktivieren (z. B. via Reverse Proxy wie Caddy oder nginx +
      Let's Encrypt – terminiert TLS vor diesem Node-Server)
- [ ] Echten E-Mail-Versand anschließen: In `lib/email.js` ist eine
      Resend-Anbindung vorbereitet. Umgebungsvariable `RESEND_API_KEY`
      setzen, fertig. Andere Anbieter (Postmark, SES, SendGrid) lassen sich
      nach demselben Muster einbauen.
- [ ] Regelmäßige Backups von `data/` und `uploads/` einrichten
- [ ] Admin-Passwort ändern (siehe oben)
- [ ] Dateityp-/Größenprüfung ist serverseitig aktiv (max. 10 MB/Datei);
      bei Bedarf zusätzlich einen Virenscan vor der Dateiablage ergänzen
- [ ] Session-Speicher ist aktuell In-Memory (Neustart = alle ausgeloggt).
      Für Mehrserver-Betrieb später auf z. B. Redis umstellen

## 4. Betrieb / Prozess

- Ein Kunde reicht eine Anfrage über die Startseite ein → landet sofort im
  Admin-Bereich unter "Anfragen", Status "Neu"
- Admin weist die Anfrage per Dropdown einem Mitarbeiter zu
- Der Mitarbeiter loggt sich unter `/admin.html` ein und sieht nur seine
  zugewiesenen Anfragen, kann den Status auf "In Bearbeitung"/"Erledigt" setzen
- Admin kann jederzeit alle Anfragen als CSV exportieren (z. B. für die
  Buchhaltung oder ein CRM)

## 5. Projektstruktur

```
server.js            Hauptserver, alle API-Routen und Rechteprüfung
lib/store.js          einfache Datenablage (JSON-Dateien)
lib/auth.js            Passwort-Hashing + Sessions
lib/email.js            E-Mail-Versand (lokal simuliert, Resend vorbereitet)
lib/pricing.js           zentrale Preis-Konstanten
data/                  Anfragen, Nutzer, Verträge, Tickets, Termine, Tarifkatalog
uploads/                 hochgeladene Rechnungen (Terminanfrage + Vertragsordner)
public/                Terminanfrage, Kundenportal, Admin-Oberfläche, Styles, Logo
legal-drafts/            Entwürfe für AGB/Nutzungsvertrag und Datenschutzerklärung
```

## Rollen im Überblick

| Rolle | Zugang | Rechte |
|---|---|---|
| Admin | `/admin.html` | Alles: Anfragen, Verträge, Kunden, Mitarbeiter, Tickets, Termine, Export, Abrechnung, Firmendaten |
| Mitarbeiter | `/admin.html` | Nur die vom Admin freigegebenen Bereiche (Anfragen/Tickets/Termine/Verträge lesend/Kunden ohne Zahlungsdaten) |
| Kunde | `/customer.html` | Eigene Verträge, Buchung, Analyse, Tickets, Termine |

## Neu in dieser Version

- **Mobilfunk-Zusatzfelder**: Datenvolumen (aktuell/benötigt), EU-/Travel-Flat, Vertragsbeginn
  und Laufzeit in Monaten (Restlaufzeit wird automatisch berechnet und angezeigt)
- **Software-Zusatzfeld**: Art der Software (Kundenabrechnung, CRM, Datenbank, Buchhaltung, Sonstiges)
- **Datenvolumen-basierte Tarifempfehlung**: Die Analyse schlägt bei Mobilfunk nur Tarife vor,
  die das tatsächlich benötigte Datenvolumen abdecken (kein Downgrade auf zu wenig Volumen)
- **Service-Pauschale**: Kunde kann pro Vertrag für 19,95 € eine Prüfung/Vervollständigung durch
  das Team beauftragen – erzeugt automatisch ein Ticket mit allen Details
- **Support-Kennwort & Admin-Zugriff**: Kunde legt ein Support-Kennwort fest; nennt er es
  telefonisch, kann der Admin im Kundendetail-Panel darüber exakt die Kundenansicht öffnen
  (eigene Session, beeinflusst die Admin-Sitzung nicht)
- **Mitarbeiterrechte**: granular pro Bereich (Anfragen/Tickets/Termine/Verträge lesend/Kunden) –
  Zahlungs- und Bankdaten sind für Mitarbeiter kategorisch nie einsehbar
- **Firmendaten**: vollständige Rechnungsdaten (Anschrift, Steuer-ID, Handelsregister,
  Geschäftsführer) unter Admin → Einstellungen
- **Abrechnung/Rechnungslauf**: Admin → "Abrechnung" zeigt monatlichen Umsatz und abgerechnete
  Verträge je Kunde; ein Klick auf "Rechnungslauf starten" erstellt fortlaufende Rechnungsnummern
  (RE-1001, RE-1002, …) und versendet automatisch eine Zahlungsaufforderung per E-Mail
- **Weiche im Terminformular**: Besucher wählen zuerst, ob sie bereits telefonisch einen Termin
  vereinbart haben (nur Rechnungs-Upload) oder als Neukunde eine Ersparnis-Analyse wünschen

## Neu in dieser Runde

- **Preis-Kästchen auf der Startseite sind jetzt klickbar** und führen direkt zur Registrierung
  mit vorausgewähltem Abo-Modell
- **Ehrliche Kartenzahlungs-Meldung**: Ist Stripe nicht konfiguriert, wird die Kartenoption
  deaktiviert mit dem Hinweis "aktuell nur per Überweisung möglich"
- **Vereinfachter "Termin bereits vereinbart"-Ablauf**: nur noch Firmenname + Rechnung + E-Mail;
  Admin kann unter Termine → "Termin für Anrufer vormerken" einen Telefontermin mit Firmenname
  hinterlegen, die öffentliche Anfrage wird dann automatisch damit verknüpft
- **Support-Zugriff auch für Mitarbeiter**: neue Berechtigung "Support-Zugriff" - berechtigte
  Mitarbeiter können mit dem vom Kunden genannten Kennwort ebenfalls den Kundenaccount öffnen
- **Rundum-Betreuung** (69,86 €/Monat, optional): Kunde aktiviert im Konto-Tab, DocShock
  übernimmt die laufende Überwachung aller Verträge
- **Aktivierungsgebühr pro gebuchtem Tarif**: aktuell **29 € als Platzhalter** hinterlegt
  (`ACTIVATION_FEE` in `server.js`) – bitte mit dem Team final abstimmen, ob 29 € oder ein
  anderer Betrag korrekt ist, und ggf. anpassen
- **Admin-Tarifverwaltung erweitert**: Logo-Upload pro Tarif, Datenvolumen (Mobilfunk),
  Softwaretyp (Software)
- **Audit-Protokoll**: Vollmacht-Erteilung, SEPA-Mandate, Buchungen und Service-Pauschalen
  werden automatisch mit Zeitstempel protokolliert (`/api/admin/audit-log`, auch pro Kunde
  unter `/api/admin/customers/:id/audit-log`)
- **Rechnungslauf mit Vorschau statt Sofortversand**: Rechnungen werden zunächst als Entwurf
  erstellt (mit wählbarem Abrechnungszeitraum), Admin kann jede einzeln als PDF prüfen und dann
  gezielt freigeben, oder alle Entwürfe gesammelt versenden
- **Echte PDF-Rechnungen** (optional, siehe unten): Admin kann alle Rechnungen gesammelt als
  PDF exportieren (für Steuerberater), Kunde kann eigene Rechnungen im Konto-Tab als PDF
  herunterladen

## Echte PDF-Dateien aktivieren (optional)

Ohne weiteres Zutun funktionieren Rechnungs-PDFs bereits als druckfertige HTML-Ansicht
(Browser-Druckdialog → "Als PDF speichern"). Für **echte, direkt herunterladbare PDF-Dateien**
einmalig ausführen:
```
npm install pdf-lib
```
Kein Neustart-Sonderaufwand nötig – die Software erkennt automatisch, ob `pdf-lib` verfügbar
ist, und nutzt es dann für alle Rechnungs-PDFs (Einzelansicht, Kunden-Download, Sammel-Export).

## Neu in dieser Runde

- **Aktivierungsgebühr korrigiert auf 89 €** (war zuvor als Platzhalter 29 €)
- **Kostenloser Testaccount**: Neue Kunden können ohne Zahlung starten und bis zu **2 Verträge**
  kostenlos verwalten. Beim Versuch, einen dritten Vertrag anzulegen oder eine vertragliche
  Änderung (Tarifwechsel) vorzunehmen, erscheint eine freundliche Aufforderung, ins Konto-Tab
  zu wechseln und ein Abo-Modell zu wählen - bereits erfasste Daten bleiben dabei erhalten.
  Im Testaccount wird die kurze Einführungstour bei **jedem** Login gezeigt (bei zahlenden
  Kunden nur einmalig), damit neue Kunden während der Testphase gut begleitet werden.
- **PDF-Download bestätigt**: Kunden können ihre Rechnungen im Konto-Tab herunterladen, Admins
  im Abrechnung-Tab (Einzelansicht) sowie gesammelt über "Alle als PDF exportieren".

## Neu in dieser Runde

- **SMTP-Server direkt in der Software hinterlegbar**: Kein Zugriff aufs Terminal mehr nötig -
  unter Admin → Einstellungen → "E-Mail-Versand" → "SMTP-Server" tragt ihr Server, Port,
  Benutzername und Passwort direkt ein. Ein "Testmail senden"-Button prüft sofort, ob es
  funktioniert. Voraussetzung bleibt einmalig `npm install nodemailer` (siehe oben).
- **Startseite direkt in der Software bearbeitbar**: Neuer Admin-Tab "Website" - Überschrift,
  Slogan und Beschreibungstext der Startseite lassen sich jederzeit ändern, zusätzlich gibt es
  einen optionalen "Ankündigungs"-Kasten (Titel, Text, Bild) für Aktionen oder Neuigkeiten.
  Änderungen sind sofort auf der öffentlichen Seite sichtbar, ganz ohne Code-Änderung.
- **Rechtstexte direkt in der Software**: Datenschutzerklärung, AGB und Nutzungsvertrag werden
  im selben "Website"-Tab in drei Textfeldern gepflegt und automatisch auf `/datenschutz.html`,
  `/agb.html` und `/vertrag.html` angezeigt - diese Seiten sind bereits mit den Links bei der
  Registrierung verknüpft. Die Felder sind mit den bisherigen Wort-Entwürfen vorbefüllt
  (weiterhin nur ein Entwurf, siehe Hinweis unten).

## Neu in dieser Runde

- **Verbindliche Vertragsanzahl beim Upgrade**: Kunde wählt beim Wechsel vom Testaccount zum
  Abo-Modell, wie viele Verträge er künftig verwalten möchte. Der monatliche Preis wird live
  berechnet (Vertragsanzahl × Preis pro Vertrag) und **so auch abgerechnet** - nicht mehr nach
  tatsächlich hinterlegter Anzahl, sondern nach gebuchter Anzahl (klassisches
  Kontingent-/Seat-Modell für einen Laufzeitvertrag).
- **Drei Pflicht-Bestätigungen beim Upgrade**: AGB/Nutzungsvertrag, Einwilligung zur
  Bonitätsauskunft (SCHUFA/Crefo) und Bestätigung, als Vollkaufmann (nicht als Verbraucher) zu
  handeln. Ohne alle drei Häkchen lässt sich das Upgrade nicht abschließen (serverseitig
  geprüft, nicht nur im Frontend). Zeitpunkt und gewählte Werte werden im Audit-Protokoll
  festgehalten.
- **Kunden-Kontoübersicht erweitert**: Im Übersicht-Tab sieht der Kunde jetzt sein gebuchtes
  Vertragsmanager-Abo (Modell, gebuchte Vertragsanzahl, Preis/Vertrag, Gesamtkosten), dazu eine
  Liste aller verwalteten Verträge mit Restlaufzeit sowie gebuchte Service-Pauschalen.
- **Standard-Dokumentvorlagen**: Unter Admin → Website → "Standard-Dokumentvorlagen" lassen
  sich Willkommensschreiben, Terminbestätigung und Auftragsbestätigung frei editieren
  (mit Platzhaltern wie {{name}}, {{company}} etc.). Alle Vorlagen werden automatisch mit eurem
  Logo versendet. Terminbestätigungen gehen automatisch beim Vormerken eines Anrufer-Termins
  raus, Auftragsbestätigungen lassen sich im Kundendetail-Panel pro Vertrag manuell auslösen.

## Neu in dieser Runde

- **Automatische Datensicherung**: Alle 15 Minuten wird eine vollständige Sicherung aller Daten
  angelegt (Ordner `backups/`), zusätzlich einmal beim Start und beim geordneten Beenden
  (Ctrl+C). Die letzten 30 Sicherungen werden aufbewahrt, ältere automatisch gelöscht. Unter
  Admin → Einstellungen → "Datensicherung" siehst du alle Sicherungen und kannst sie
  herunterladen oder manuell eine neue erstellen.
  **Wichtig zu wissen** (siehe Feedback unten): Das schützt vor Datenverlust durch Abstürze,
  Stromausfälle und versehentliches Löschen - aber nicht vor einem kompletten Festplattenausfall,
  da die Sicherungen auf demselben Server liegen. Für echten Schutz vor Hardware-Totalausfall
  regelmäßig eine Sicherung extern herunterladen und woanders aufbewahren.
- **Schreibvorgänge sind jetzt atomar**: Jede Datenänderung wird zuerst vollständig in eine
  temporäre Datei geschrieben und erst danach per `rename()` aktiv geschaltet. Ein Stromausfall
  mitten im Speichern kann dadurch keine Datei mehr beschädigen.
- **Getrennte Mitarbeiterrechte**: "Interessenten anlegen" (Termin vormerken) ist jetzt eine
  eigene Berechtigung, unabhängig von "Termine" (nur Kalender ansehen).
- **Echter Terminkalender**: Monatsansicht mit Navigation, sowohl im Admin-/Mitarbeiterbereich
  als auch im Kundenportal - zeigt alle Termine farblich nach Status markiert direkt im Kalender.
- **Terminauswertung für Admins**: zeigt je Mitarbeiter, wie viele Termine vorgemerkt wurden,
  wie viele bestätigt bzw. abgesagt wurden, und die daraus berechnete Erfolgsquote.
- **Direktlink in Terminbestätigungen**: Die E-Mail an einen Interessenten enthält jetzt einen
  anklickbaren Link, der ihn direkt zur Rechnungs-Upload-Seite mit bereits vorausgefülltem
  Firmennamen führt - ganz ohne die Startseiten-Weiche erneut durchklicken zu müssen.

## Feedback zur Datensicherheit (Stromausfall etc.)

Kurz zusammengefasst: **Ja, das war vorher schon relativ sicher, ist jetzt aber deutlich besser.**

- Vorher: Jede Änderung wurde sofort synchron auf die Festplatte geschrieben (nicht erst im
  Arbeitsspeicher gesammelt) - ein normaler Stromausfall hätte selten Daten gekostet, aber ein
  Absturz *exakt* während des Schreibens hätte theoretisch eine einzelne Datei beschädigen können.
- Jetzt: Schreibvorgänge sind atomar (siehe oben) und es gibt automatische, regelmäßige
  Komplett-Sicherungen. Das deckt die von dir beschriebene Sorge (Stromausfall, Datenverlust)
  gut ab.
- Was weiterhin fehlt für "unternehmenskritische" Sicherheit: Sicherungen an einem *externen*
  Ort (anderer Server, Cloud-Speicher), damit auch ein Totalschaden der Festplatte oder ein
  Diebstahl des Servers keine Daten kostet. Das kann ich als nächsten Schritt ergänzen, sobald
  klar ist, wohin gesichert werden soll (z. B. ein Cloud-Speicher-Zugang).

## Neu in dieser Runde

- **Korrekte deutsche Schreibweise**: ä/ö/ü statt ae/oe/ue in allen für Kunden sichtbaren
  Texten (Formulare, Fehlermeldungen, E-Mails, Vollmachtstext) überarbeitet. Interne
  Statuswerte im Code (z. B. `ueberweisung`, `gekuendigt`) bleiben bewusst ASCII, da sie an
  mehreren Stellen exakt verglichen werden - eine Änderung hätte die Funktion gebrochen.
- **"Konto erstellen" statt "Kostenlos testen"**: Beschriftung angepasst. **Wichtig**: Die
  Umstellung auf eine tatsächliche einmalige Einrichtungsgebühr für dieses Modell ist in der
  Beschreibung bereits vorbereitet, aber der genaue Betrag steht noch aus (siehe Rückfrage im
  Chat) - technisch ist das Konto aktuell weiterhin sofort ohne Zahlung aktiv, bis der Betrag
  feststeht.
- **Vertragsanzahl muss immer mit der Buchung übereinstimmen**: Für zahlende Kunden (nicht nur
  im Testaccount) wird jetzt geprüft, dass die tatsächlich hinterlegte Vertragsanzahl die
  gebuchte Anzahl (`contractSlots`) nie übersteigt. Beim Versuch, mehr Verträge anzulegen oder
  zu buchen, erscheint eine Aufforderung, die gebuchte Anzahl zu erhöhen (4,00 € pro
  zusätzlichem Vertrag/Monat) - direkt im Dialog möglich, ohne erneute Bestätigung der
  Rechtstexte (da bereits aktiver Kunde).

## Neu in dieser Runde

- **379 € Einrichtungsgebühr für "Konto erstellen"**: Das bisherige Testaccount-Modell hat jetzt
  eine echte einmalige Gebühr. Der Kunde hat weiterhin sofortigen Zugriff auf die Software (2
  Verträge inklusive, keine laufenden Kosten) - die Zahlung ist ein Hinweis-Banner, keine Sperre.
- **Bugfix: "Sie sind nicht angemeldet" bei PDFs behoben**: Rechnungs-PDF-Ansicht, Sammel-Export
  und Backup-Download öffneten bisher direkt eine geschützte URL ohne Anmeldedaten (der Browser
  schickt bei einer normalen Verlinkung keinen Login-Header mit). Alle drei Stellen laden das
  PDF jetzt zuerst mit Anmeldedaten und zeigen es danach an - getestet, HTTP 200 statt 401.
- **Individuelle Servicegebühren pro Tarif**: Beim Anlegen eines Tarifs lassen sich bis zu drei
  frei benannte, einmalige Gebühren für die eigene Arbeitsleistung hinterlegen (z. B.
  "Einrichtung", "Call-Flow-Einrichtung") - unabhängig vom monatlichen Vertragspreis des Kunden.
  Werden automatisch bei Buchung auf den Vertrag übertragen und bei der nächsten Abrechnung
  mit fakturiert.
- **Mehrfache Abrechnung pro Monat ohne Doppelberechnung**: Der "Abrechnung"-Button kann jetzt
  beliebig oft im Monat gedrückt werden. Die wiederkehrende Verwaltungsgebühr wird pro
  Kalendermonat nur einmal berechnet, neu angefallene Einmalgebühren (Service-Pauschalen,
  Aktivierungsgebühren, individuelle Tarifgebühren) werden bei jedem Lauf sofort mit erfasst -
  getestet mit drei aufeinanderfolgenden Läufen im selben Monat, korrekt keine Doppelberechnung.
- **Editierbarer Rechnungstext**: Unter Admin → Website → Standard-Dokumentvorlagen lässt sich
  jetzt auch der Rechnungstext frei anpassen.
- **Newsletter-Hinweis in Rechnungsmails**: Kunden ohne Newsletter-Opt-in bekommen automatisch
  einen kurzen Hinweis am Ende jeder Rechnungsmail.
- **Angebote direkt versenden**: Im Kundendetail-Panel gibt es jetzt neben "Dokument öffnen"
  auch "Als Angebot per E-Mail senden" - verschickt die Vertragsübersicht mit persönlicher
  Botschaft und Bildern direkt an den Kunden, statt sie nur anzuzeigen.

## Neu in dieser Runde

- **Buchung über den Vertragsmanager erhöht automatisch die gebuchte Vertragsanzahl**: Bucht
  ein zahlender Kunde über "Neuen Vertrag buchen" einen komplett neuen Tarif (kein Wechsel
  eines Bestandsvertrags), muss er im Bestätigungsdialog explizit die damit verbundene
  zusätzliche Vertragsmanager-Gebühr (4,00 € bzw. 6,65 € je nach Abo) bestätigen. Erst danach
  wird gebucht - die gebuchte Vertragsanzahl erhöht sich dabei automatisch um 1, sodass sie
  **immer** mit der Anzahl der tatsächlich verwalteten Verträge übereinstimmt. Kein manuelles
  Nachjustieren mehr nötig.
- **Eigener Laufzeitbeginn je Vertrag**: Jeder über den Vertragsmanager gebuchte Vertrag erhält
  ein eigenes Datum (`managementFeeSince`), ab dem seine Vertragsmanager-Laufzeit läuft -
  unabhängig von der Laufzeit des Tarifs beim jeweiligen Anbieter.
  Wird in der Kunden-Übersicht ("Vertragsmanager seit ...") und admin-seitig in der
  Abrechnungsübersicht ("Verwaltet/Gebucht" mit Abweichungs-Warnung) sichtbar gemacht.
- **Wechsel (Tarifwechsel über die Analyse) erhöht die Anzahl nicht** - das ist bewusst so:
  ein Wechsel ersetzt einen Bestandsvertrag, addiert also keinen neuen verwalteten Vertrag.

## Neu in dieser Runde

- **Zwei-Faktor-Login per E-Mail-Code**: Nach richtigem Passwort erhält der Kunde bzw.
  Mitarbeiter einen 6-stelligen Code per E-Mail und muss ihn eingeben, um sich anzumelden.
  Der Code ist 10 Minuten gültig, maximal 5 Fehlversuche, danach muss der Login neu gestartet
  werden. "Code erneut senden" ist möglich. **Der Admin loggt sich bewusst weiterhin
  einstufig ein** (kein Code nötig) - getestet: Admin bekommt sofort einen Token, Mitarbeiter
  und Kunden müssen verifizieren.
- **Login-Protokoll**: Jede erfolgreiche Anmeldung wird jetzt automatisch erfasst (Zeitpunkt,
  Name, Rolle, E-Mail) - einsehbar unter Admin → Einstellungen → "Login-Protokoll". Auch
  Support-Zugriffe (Impersonation durch Admin/Mitarbeiter) werden mit entsprechendem Hinweis
  miterfasst. Die letzten 1000 Einträge werden aufbewahrt.

## Neu in dieser Runde: Beratungsraum für Live-Verkaufsgespräche

Neuer Bereich, erreichbar über den Link **"Haben Sie heute einen Termin mit uns?"** auf der
Startseite (`/termin.html`) - getrennt von der normalen Kunden-Software, damit auch Interessenten
ohne Konto teilnehmen können.

**Ablauf:**
1. Kunde gibt seine E-Mail-Adresse ein (muss zu einem für heute hinterlegten Termin passen)
2. Mitarbeiter/Admin loggt sich ein (inkl. Code-Verifizierung bei Mitarbeitern) und wählt aus
   der Liste der heutigen Termine den passenden aus
3. Beide landen automatisch im selben Beratungsraum

**Im Raum:**
- **Whiteboard** zum freien Zeichnen/Erklären, live zwischen beiden Teilnehmern synchronisiert
  (Aktualisierung alle 2 Sekunden)
- **Vertragserfassung**: Mitarbeiter trägt die vom Kunden genannten Bestandsverträge ein
  (Bereich, Anbieter, Kosten) - für beide sichtbar
- **Live-Ersparnisrechner**: automatischer Abgleich mit dem Tarifportfolio, zeigt Ersparnis
  pro Monat und über 24 Monate
- **"Jetzt Verträge buchen"-Button**: führt den Kunden nahtlos in die normale Kontoerstellung -
  die im Beratungsraum erfassten Verträge werden nach der Registrierung automatisch in den
  echten Kundenaccount übernommen

**Vollständig getestet**, inklusive zweier komplett getrennter Browser-Sitzungen (wie zwei
unterschiedliche Geräte): vom Mitarbeiter hinzugefügter Vertrag erscheint live beim Kunden,
Whiteboard-Zeichnung wird live übertragen, Übernahme der Verträge in den echten Account nach
Registrierung funktioniert.

**Technischer Hinweis zum Zugriffsschutz**: Der Kunde hat in diesem Raum kein normales Konto -
der Zugang läuft über die individuelle, lange Raum-ID (wie bei den meisten Videokonferenz-Links).
Das ist für ein öffentliches Beratungstool ein üblicher, angemessener Kompromiss.

## Neu in dieser Runde: Beratungsraum erweitert

- **Admin kann jederzeit einen Beratungsraum eröffnen** - auch ohne vorher hinterlegten Termin.
  Im Termine-Tab: "Sofort-Beratungsraum eröffnen" (nur für Admin sichtbar, getestet: Mitarbeiter
  bekommen zuverlässig eine 403-Fehlermeldung). Der Kunde bekommt dafür einen 6-stelligen
  Zugangscode genannt (z. B. am Telefon) und tritt damit bei - ganz ohne E-Mail-Abgleich.
  Admin selbst kann den Raum per direktem Link sofort öffnen, ganz ohne erneuten Login.
- **30-Minuten-Erinnerung**: Der zuständige Mitarbeiter (und alle Admins) bekommen automatisch
  eine E-Mail, sobald ein Termin in 30 Minuten oder weniger ansteht. Zusätzlich erscheint direkt
  in der Admin-Oberfläche ein Hinweis-Banner (egal auf welchem Tab man sich befindet), mit
  direktem Link zum Beratungsraum.
- **Herzliche Termineinladung mit Logo und Direktlink**: Die Terminbestätigungsmail an
  Interessenten wurde umgebaut - mit warmem Einladungstext, eurem Logo und einem großen
  Button "Jetzt zu Ihrem Termin →", der direkt zum Beratungsraum führt und die E-Mail-Adresse
  bereits vorausfüllt. Kein Suchen mehr nötig, ein Klick genügt.

## Bekannte Einschränkungen (bewusst nicht umgesetzt)

- **Automatische Datenvolumen-Erkennung aus hochgeladenen Rechnungen (OCR)**: Nicht umsetzbar
  ohne einen echten KI-/OCR-Dienst mit Internetzugang. Stattdessen trägt der Kunde sein
  Datenvolumen manuell ein, worauf die Analyse aufbaut.
- **Eigenständige "Interessenten"-Verwaltung** (getrennt von Kundenkonten): Aktuell laufen
  Interessentenanfragen über die bestehende "Anfragen"-Tabelle im Admin-Bereich.
- **Eine einzige zusammengeführte Seite** statt drei separaten HTML-Seiten (`/`, `/customer.html`,
  `/admin.html`): Aus Stabilitätsgründen nicht zu einer Single-Page-App verschmolzen – dafür
  sind auf der Startseite und im Kundenportal bereits Wechsel-Links zwischen den Bereichen vorhanden.
- **PayPal-Anbindung**: noch nicht umgesetzt (nur Stripe vorbereitet). Kann nach demselben Muster
  wie die Stripe-Integration ergänzt werden.
- **Automatisches Anhängen von per E-Mail weitergeleiteten Rechnungen an den richtigen Vertrag**:
  würde einen echten E-Mail-Empfangsdienst (z. B. Postmark/Mailgun Inbound-Parsing) mit eigener
  Domain-Konfiguration voraussetzen – kann als nächster Schritt ergänzt werden, sobald die
  gewünschte Kunden-E-Mail-Adresse und der Inbound-Dienst feststehen.
- **Anteilige (pro-rata) Abrechnung bei unterjährigem Vertragsstart**: aktuell wird pro
  Abrechnungslauf der volle Monatsbetrag berechnet, keine Tage-genaue Anteilsrechnung.

