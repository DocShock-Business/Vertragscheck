const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJSON, writeJSON } = require('./lib/store');
const { hashPassword, verifyPassword, createSession, getSession, destroySession } = require('./lib/auth');
const { sendEmail, sendTestEmail, getMailSettings, getSmtpSettings, saveSmtpSettings, smtpConfigured, nodemailerInstalled } = require('./lib/email');
const { PLANS } = require('./lib/pricing');
const stripe = require('./lib/stripe');
const pdfGen = require('./lib/pdf');
const backup = require('./lib/backup');

function getBankDetails() {
  return readJSON('bank-details', { accountHolder: '', iban: '', bic: '', bankName: '' });
}

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const MAX_BODY_BYTES = 25 * 1024 * 1024; // 25 MB gesamt je Anfrage (mehrere Dateien als Base64)

const CATEGORY_LABELS = {
  mobil: 'Mobilfunk',
  fest: 'Festnetz',
  strom: 'Strom',
  gas: 'Gas',
  leasing: 'Leasing',
  versicherung: 'Versicherungen',
  software: 'Software',
};

// ---------- Hilfsfunktionen ----------

function sendJSON(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Anfrage zu gross'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve(null);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(Object.assign(new Error('Ungültiges JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function getAuthUser(req) {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const session = getSession(token);
  if (!session) return null;
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === session.userId && u.active !== false);
  if (!user) return null;
  return { user, token };
}

function requireRole(auth, roles) {
  return auth && roles.includes(auth.user.role);
}

function hasPermission(auth, permission) {
  if (auth.user.role === 'admin') return true;
  if (auth.user.role !== 'employee') return false;
  return (auth.user.permissions || []).includes(permission);
}

// Redigierte Kundenliste für Mitarbeiter: NIE Zahlungs-/Bank-/Legitimationsdaten sichtbar,
// unabhängig von den vergebenen Berechtigungen.
function redactCustomerForEmployee(c) {
  return { id: c.id, name: c.name, company: c.company, email: c.email };
}

function safeFileName(name) {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100);
}

// ---------- Statische Dateien ----------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function serveStatic(req, res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Verboten');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Nicht gefunden');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

// ---------- API-Handler ----------

async function handleCreateRequest(req, res) {
  const body = await readBody(req);
  if (!body || !Array.isArray(body.categories) || body.categories.length === 0) {
    return sendJSON(res, 400, { error: 'Bitte mindestens einen Bereich wählen.' });
  }
  if (!body.name || !body.email || !body.consent) {
    return sendJSON(res, 400, { error: 'Name, E-Mail und Einwilligung sind erforderlich.' });
  }

  const requestId = crypto.randomUUID();
  const reqDir = path.join(UPLOADS_DIR, requestId);
  fs.mkdirSync(reqDir, { recursive: true });

  const savedFiles = [];
  for (const file of Array.isArray(body.files) ? body.files : []) {
    if (!file.data || !file.filename || !file.category) continue;
    const base64 = file.data.includes(',') ? file.data.split(',')[1] : file.data;
    const buffer = Buffer.from(base64, 'base64');
    if (buffer.length > 10 * 1024 * 1024) continue; // 10 MB je Datei
    const storedName = `${Date.now()}_${safeFileName(file.filename)}`;
    fs.writeFileSync(path.join(reqDir, storedName), buffer);
    savedFiles.push({ category: file.category, filename: file.filename, storedName });
  }

  const requests = readJSON('requests', []);
  let matchedAppointment = null;
  if (body.requestPath === 'termin_vereinbart' && body.company) {
    const appointments = readJSON('appointments', []);
    matchedAppointment = appointments.find(
      (a) => a.status === 'vorgemerkt' && a.companyName && a.companyName.trim().toLowerCase() === body.company.trim().toLowerCase()
    ) || null;
    if (matchedAppointment) {
      matchedAppointment.status = 'bestaetigt';
      matchedAppointment.linkedRequestId = requestId;
      writeJSON('appointments', appointments);
    }
  }

  const record = {
    id: requestId,
    requestPath: body.requestPath === 'termin_vereinbart' ? 'termin_vereinbart' : 'neukunde',
    company: body.company || '',
    categories: body.categories,
    files: savedFiles,
    name: body.name || body.company || '',
    email: body.email,
    phone: body.phone || matchedAppointment?.phone || '',
    preferredDate: body.preferredDate || '',
    matchedAppointmentId: matchedAppointment ? matchedAppointment.id : null,
    consentGivenAt: new Date().toISOString(),
    status: 'neu',
    assignedTo: null,
    createdAt: new Date().toISOString(),
  };
  requests.push(record);
  writeJSON('requests', requests);

  const categoryText = body.categories.map((c) => CATEGORY_LABELS[c] || c).join(', ');
  await sendEmail({
    to: body.email,
    subject: 'Ihre Anfrage ist eingegangen',
    text: `Hallo ${body.name},\n\nvielen Dank für Ihre Anfrage zu: ${categoryText}.\nWir haben ${savedFiles.length} Datei(en) erhalten und melden uns zeitnah bei Ihnen.\n\nIhre Anfragenummer: ${requestId}`,
  });

  sendJSON(res, 201, {
    id: requestId,
    status: 'ok',
    matchedAppointment: matchedAppointment ? { date: matchedAppointment.date, time: matchedAppointment.time } : null,
  });
}

// In-memory Zwischenspeicher für ausstehende Login-Verifizierungen (E-Mail-Code).
// Analog zu sessions: geht bei Server-Neustart verloren, was hier unkritisch ist,
// da der Kunde den Login-Vorgang dann einfach neu startet.
const pendingLoginVerifications = new Map();
const LOGIN_CODE_TTL_MS = 10 * 60 * 1000; // 10 Minuten gültig
const LOGIN_CODE_MAX_ATTEMPTS = 5;

function generateLoginCode() {
  return String(crypto.randomInt(100000, 1000000)); // 6-stelliger Code, z. B. "042817"
}

async function sendLoginCodeEmail(user, code) {
  const text =
    `Hallo ${user.name},\n\n` +
    `Ihr Bestätigungscode für den Login lautet:\n\n${code}\n\n` +
    `Der Code ist 10 Minuten gültig. Falls Sie diesen Login nicht angefordert haben, ` +
    `ändern Sie bitte umgehend Ihr Passwort und kontaktieren Sie uns.`;
  await sendEmail({
    to: user.email,
    subject: `Ihr Login-Code: ${code}`,
    text,
    html: brandedEmailHtml(text),
  });
}

async function handleLogin(req, res) {
  const body = await readBody(req);
  if (!body || !body.email || !body.password) {
    return sendJSON(res, 400, { error: 'E-Mail und Passwort erforderlich.' });
  }
  const users = readJSON('users', []);
  const user = users.find((u) => u.email.toLowerCase() === String(body.email).toLowerCase() && u.active !== false);
  if (!user || !verifyPassword(body.password, user.passwordHash)) {
    return sendJSON(res, 401, { error: 'E-Mail oder Passwort ist falsch.' });
  }

  // Zwei-Faktor-Verifizierung per E-Mail-Code gilt für Kunden und Mitarbeiter.
  // Der Admin loggt sich bewusst weiterhin einstufig ein (kein Code nötig).
  if (user.role !== 'admin') {
    const challengeId = crypto.randomBytes(24).toString('hex');
    const code = generateLoginCode();
    pendingLoginVerifications.set(challengeId, { userId: user.id, code, expiresAt: Date.now() + LOGIN_CODE_TTL_MS, attempts: 0 });
    await sendLoginCodeEmail(user, code);
    return sendJSON(res, 200, { requiresVerification: true, challengeId, maskedEmail: maskEmail(user.email) });
  }

  const token = createSession(user);
  logLogin(user, req);
  sendJSON(res, 200, { token, role: user.role, name: user.name, id: user.id });
}

// Protokolliert jeden erfolgreichen Login (Admin direkt, Mitarbeiter/Kunde nach Code-Verifizierung).
function logLogin(user, req, note) {
  const log = readJSON('login-log', []);
  log.push({
    id: crypto.randomUUID(),
    userId: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    note: note || null,
    at: new Date().toISOString(),
    ip: req?.socket?.remoteAddress || null,
  });
  // Nur die letzten 1000 Einträge behalten, damit die Datei nicht unbegrenzt wächst.
  writeJSON('login-log', log.slice(-1000));
}

function maskEmail(email) {
  const [local, domain] = email.split('@');
  if (local.length <= 2) return `${local[0] || ''}***@${domain}`;
  return `${local.slice(0, 2)}***@${domain}`;
}

async function handleLoginVerify(req, res) {
  const body = await readBody(req);
  if (!body || !body.challengeId || !body.code) {
    return sendJSON(res, 400, { error: 'Bestätigungscode erforderlich.' });
  }
  const pending = pendingLoginVerifications.get(body.challengeId);
  if (!pending) {
    return sendJSON(res, 400, { error: 'Anmeldevorgang abgelaufen oder ungültig. Bitte erneut einloggen.' });
  }
  if (Date.now() > pending.expiresAt) {
    pendingLoginVerifications.delete(body.challengeId);
    return sendJSON(res, 400, { error: 'Der Code ist abgelaufen. Bitte erneut einloggen.' });
  }
  if (pending.attempts >= LOGIN_CODE_MAX_ATTEMPTS) {
    pendingLoginVerifications.delete(body.challengeId);
    return sendJSON(res, 429, { error: 'Zu viele Fehlversuche. Bitte erneut einloggen.' });
  }
  if (String(body.code).trim() !== pending.code) {
    pending.attempts++;
    return sendJSON(res, 401, { error: `Code ist falsch. Noch ${LOGIN_CODE_MAX_ATTEMPTS - pending.attempts} Versuch(e) übrig.` });
  }

  pendingLoginVerifications.delete(body.challengeId);
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === pending.userId);
  if (!user) return sendJSON(res, 404, { error: 'Konto nicht gefunden.' });
  const token = createSession(user);
  logLogin(user, req);
  sendJSON(res, 200, { token, role: user.role, name: user.name, id: user.id });
}

async function handleLoginResendCode(req, res) {
  const body = await readBody(req);
  const pending = body && pendingLoginVerifications.get(body.challengeId);
  if (!pending) return sendJSON(res, 400, { error: 'Anmeldevorgang abgelaufen oder ungültig. Bitte erneut einloggen.' });
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === pending.userId);
  if (!user) return sendJSON(res, 404, { error: 'Konto nicht gefunden.' });
  pending.code = generateLoginCode();
  pending.expiresAt = Date.now() + LOGIN_CODE_TTL_MS;
  pending.attempts = 0;
  await sendLoginCodeEmail(user, pending.code);
  sendJSON(res, 200, { status: 'ok' });
}

function handleLogout(req, res, auth) {
  destroySession(auth.token);
  sendJSON(res, 200, { status: 'ok' });
}

function handleMe(req, res, auth) {
  const base = { id: auth.user.id, name: auth.user.name, role: auth.user.role, email: auth.user.email };
  if (auth.user.role === 'customer') {
    Object.assign(base, {
      company: auth.user.company,
      plan: auth.user.plan,
      paymentMethod: auth.user.paymentMethod,
      paymentReference: auth.user.paymentReference,
      subscriptionStatus: auth.user.subscriptionStatus,
      newsletterOptIn: auth.user.newsletterOptIn,
      powerOfAttorney: auth.user.powerOfAttorney,
      verificationDocs: (auth.user.verificationDocs || []).map((d) => ({ type: d.type, filename: d.filename, uploadedAt: d.uploadedAt })),
      verificationStatus: auth.user.verificationStatus,
      sepaMandate: auth.user.sepaMandate
        ? { granted: true, ibanLast4: auth.user.sepaMandate.ibanLast4, mandateReference: auth.user.sepaMandate.mandateReference }
        : { granted: false },
      fullServiceOptIn: Boolean(auth.user.fullServiceOptIn),
      onboarding: onboardingStatus(auth.user),
      trial: PLANS[auth.user.plan]?.isTrial
        ? { isTrial: true, limit: PLANS[auth.user.plan].trialContractLimit, used: contractsOf(auth.user.id).filter((c) => c.status !== 'gekuendigt').length }
        : { isTrial: false },
      subscription: (() => {
        const plan = PLANS[auth.user.plan];
        if (!plan || plan.isTrial) return null;
        const slots = auth.user.contractSlots || 0;
        return {
          planId: plan.id,
          planLabel: plan.label,
          contractSlots: slots,
          monthlyRate: plan.monthlyPerContract,
          monthlyTotal: Math.round(slots * plan.monthlyPerContract * 100) / 100,
          termMonths: plan.termMonths,
          legalConfirmations: auth.user.legalConfirmations || null,
        };
      })(),
    });
  }
  if (auth.user.role === 'employee') {
    base.permissions = auth.user.permissions || [];
  }
  sendJSON(res, 200, base);
}

function stripFilesForRole(record) {
  return record;
}

function handleListRequests(req, res, auth) {
  const requests = readJSON('requests', []);
  if (auth.user.role === 'admin') {
    return sendJSON(res, 200, requests);
  }
  // Mitarbeiter sehen ausschliesslich ihnen zugewiesene Anfragen.
  const own = requests.filter((r) => r.assignedTo === auth.user.id);
  sendJSON(res, 200, own);
}

async function handleUpdateRequest(req, res, auth, id) {
  const body = await readBody(req);
  const requests = readJSON('requests', []);
  const record = requests.find((r) => r.id === id);
  if (!record) return sendJSON(res, 404, { error: 'Anfrage nicht gefunden.' });

  const isAdmin = auth.user.role === 'admin';
  const isOwner = record.assignedTo === auth.user.id;
  if (!isAdmin && !isOwner) {
    return sendJSON(res, 403, { error: 'Keine Berechtigung für diese Anfrage.' });
  }

  if (isAdmin && Object.prototype.hasOwnProperty.call(body || {}, 'assignedTo')) {
    const users = readJSON('users', []);
    if (body.assignedTo !== null) {
      const employee = users.find((u) => u.id === body.assignedTo && u.role === 'employee');
      if (!employee) return sendJSON(res, 400, { error: 'Mitarbeiter nicht gefunden.' });
    }
    record.assignedTo = body.assignedTo;
  }
  if (body && typeof body.status === 'string') {
    record.status = body.status;
  }
  writeJSON('requests', requests);
  sendJSON(res, 200, record);
}

function handleListEmployees(req, res) {
  const users = readJSON('users', []);
  const employees = users
    .filter((u) => u.role === 'employee')
    .map((u) => ({ id: u.id, name: u.name, email: u.email, active: u.active !== false, permissions: u.permissions || [], createdAt: u.createdAt }));
  sendJSON(res, 200, employees);
}

const EMPLOYEE_PERMISSIONS = ['requests', 'tickets', 'appointments', 'prospects', 'contracts', 'customers', 'support'];
// Hinweis: 'customers' Rechte zeigen Kundendaten, aber NIE Zahlungs-/Bankdaten oder
// Legitimationsdokumente - diese bleiben ausschliesslich dem Admin vorbehalten.

async function handleCreateEmployee(req, res) {
  const body = await readBody(req);
  if (!body || !body.name || !body.email || !body.password) {
    return sendJSON(res, 400, { error: 'Name, E-Mail und Passwort erforderlich.' });
  }
  const users = readJSON('users', []);
  if (users.some((u) => u.email.toLowerCase() === body.email.toLowerCase())) {
    return sendJSON(res, 409, { error: 'E-Mail wird bereits verwendet.' });
  }
  const permissions = Array.isArray(body.permissions) ? body.permissions.filter((p) => EMPLOYEE_PERMISSIONS.includes(p)) : ['requests', 'tickets', 'appointments'];
  const employee = {
    id: crypto.randomUUID(),
    role: 'employee',
    name: body.name,
    email: body.email,
    passwordHash: hashPassword(body.password),
    active: true,
    permissions,
    createdAt: new Date().toISOString(),
  };
  users.push(employee);
  writeJSON('users', users);
  sendJSON(res, 201, { id: employee.id, name: employee.name, email: employee.email, active: true, permissions });
}

async function handleUpdateEmployee(req, res, id) {
  const body = await readBody(req);
  const users = readJSON('users', []);
  const employee = users.find((u) => u.id === id && u.role === 'employee');
  if (!employee) return sendJSON(res, 404, { error: 'Mitarbeiter nicht gefunden.' });
  if (body && typeof body.active === 'boolean') employee.active = body.active;
  if (body && body.name) employee.name = body.name;
  if (body && body.password) employee.passwordHash = hashPassword(body.password);
  if (body && Array.isArray(body.permissions)) employee.permissions = body.permissions.filter((p) => EMPLOYEE_PERMISSIONS.includes(p));
  writeJSON('users', users);
  sendJSON(res, 200, { id: employee.id, name: employee.name, email: employee.email, active: employee.active, permissions: employee.permissions || [] });
}

function handleDeleteEmployee(req, res, id) {
  const users = readJSON('users', []);
  const idx = users.findIndex((u) => u.id === id && u.role === 'employee');
  if (idx === -1) return sendJSON(res, 404, { error: 'Mitarbeiter nicht gefunden.' });
  users.splice(idx, 1);
  writeJSON('users', users);
  // Zuweisungen dieses Mitarbeiters wieder freigeben.
  const requests = readJSON('requests', []);
  let changed = false;
  requests.forEach((r) => {
    if (r.assignedTo === id) {
      r.assignedTo = null;
      changed = true;
    }
  });
  if (changed) writeJSON('requests', requests);
  sendJSON(res, 200, { status: 'ok' });
}

function handleExportCsv(req, res) {
  const requests = readJSON('requests', []);
  const users = readJSON('users', []);
  const nameOf = (id) => (users.find((u) => u.id === id) || {}).name || '';
  const header = 'ID;Erstellt;Name;E-Mail;Telefon;Bereiche;Status;Zugewiesen an\n';
  const rows = requests.map((r) =>
    [
      r.id,
      r.createdAt,
      r.name,
      r.email,
      r.phone,
      r.categories.map((c) => CATEGORY_LABELS[c] || c).join('/'),
      r.status,
      nameOf(r.assignedTo),
    ]
      .map((v) => String(v).replace(/;/g, ','))
      .join(';')
  );
  const csv = header + rows.join('\n');
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="anfragen.csv"',
  });
  res.end(csv);
}

function handleDownloadFile(req, res, auth, requestId, storedName) {
  const requests = readJSON('requests', []);
  const record = requests.find((r) => r.id === requestId);
  if (!record) return sendJSON(res, 404, { error: 'Nicht gefunden.' });
  const isAdmin = auth.user.role === 'admin';
  const isOwner = record.assignedTo === auth.user.id;
  if (!isAdmin && !isOwner) return sendJSON(res, 403, { error: 'Keine Berechtigung.' });
  const fileMeta = record.files.find((f) => f.storedName === storedName);
  if (!fileMeta) return sendJSON(res, 404, { error: 'Datei nicht gefunden.' });
  const filePath = path.join(UPLOADS_DIR, requestId, storedName);
  if (!fs.existsSync(filePath)) return sendJSON(res, 404, { error: 'Datei nicht gefunden.' });
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${fileMeta.filename}"`,
  });
  fs.createReadStream(filePath).pipe(res);
}

// ---------- Kundenregistrierung & Abo ----------

async function handleCustomerRegister(req, res) {
  const body = await readBody(req);
  if (!body || !body.name || !body.email || !body.password || !body.company) {
    return sendJSON(res, 400, { error: 'Name, Firma, E-Mail und Passwort erforderlich (Geschäftskunden-Produkt).' });
  }
  if (!PLANS[body.plan]) {
    return sendJSON(res, 400, { error: 'Bitte ein gültiges Abo-Modell wählen.' });
  }
  const paymentMethod = body.paymentMethod === 'stripe' ? 'stripe' : 'ueberweisung';
  const users = readJSON('users', []);
  if (users.some((u) => u.email.toLowerCase() === body.email.toLowerCase())) {
    return sendJSON(res, 409, { error: 'Diese E-Mail-Adresse ist bereits registriert.' });
  }

  const plan = PLANS[body.plan];
  const isTrial = Boolean(plan.isTrial);
  const paymentReference = 'DS-' + crypto.randomBytes(4).toString('hex').toUpperCase();

  const customer = {
    id: crypto.randomUUID(),
    role: 'customer',
    name: body.name,
    company: body.company,
    email: body.email,
    passwordHash: hashPassword(body.password),
    active: true,
    plan: body.plan,
    paymentMethod,
    paymentReference,
    // Auch das Modell "Konto erstellen" hat inzwischen eine einmalige Einrichtungsgebühr -
    // 'pending_payment' gilt daher für alle Modelle, bis die Zahlung bestätigt ist
    // (manuell bei Überweisung, automatisch per Webhook bei Stripe). Der Kunde hat aber
    // sofortigen Zugriff auf die Software, die Zahlung ist nur ein Hinweis-Banner, keine Sperre.
    subscriptionStatus: 'pending_payment',
    newsletterOptIn: Boolean(body.newsletterOptIn),
    newsletterToken: crypto.randomBytes(16).toString('hex'),
    powerOfAttorney: { granted: false },
    verificationDocs: [],
    verificationStatus: 'unverified',
    createdAt: new Date().toISOString(),
  };
  users.push(customer);
  writeJSON('users', users);

  const loginUrl = `${req.headers.origin || ''}/customer.html`;
  const setupFee = plan.setupFee !== undefined ? plan.setupFee : plan.setupFeePerContract;
  const bd = getBankDetails();
  const paymentBlock = paymentMethod === 'ueberweisung'
    ? `Bitte überweisen Sie die Einrichtungsgebühr in Höhe von ${setupFee.toFixed(2)} EUR an:\nEmpfänger: ${bd.accountHolder}\nIBAN: ${bd.iban}\nBIC: ${bd.bic}\nVerwendungszweck: ${paymentReference}`
    : `Bitte schließen Sie die Zahlung im Kundenportal ab (Kartenzahlung).`;

  const welcomeText =
      `Hallo ${body.name},\n\n` +
      `vielen Dank für Ihre Registrierung bei DocShock für ${body.company}.\n\n` +
      `IHRE ZUGANGSDATEN\n` +
      `Login-Bereich: ${loginUrl}\n` +
      `E-Mail-Adresse: ${body.email}\n` +
      `Passwort: das von Ihnen bei der Registrierung gewählte Passwort (aus Sicherheitsgründen verschicken wir Passwörter nie per E-Mail)\n\n` +
      `GEWÄHLTES MODELL\n` +
      `${plan.label}${isTrial ? ` – einmalig ${setupFee.toFixed(2)} EUR, dafür ${plan.trialContractLimit} Verträge inklusive ohne monatliche Kosten` : ` – ${plan.monthlyPerContract.toFixed(2)} EUR pro verwaltetem Vertrag/Monat`}\n\n` +
      `NÄCHSTE SCHRITTE\n` +
      `1. Zahlung: ${paymentBlock}\n` +
      (isTrial ? '' : `2. Vollmacht im Kundenportal erteilen\n3. Legitimationsunterlagen hochladen (Personalausweis, Briefbogen, Gewerbeanmeldung)\n\n`) +
      `Ihr Vertragsmanager ist bereits jetzt nutzbar - die Zahlung dient der Freischaltung aller Funktionen.\n\n` +
      `Bei Fragen erreichen Sie uns jederzeit über das Ticket-System im Kundenportal.`;

  await sendEmail({
    to: body.email,
    subject: 'Willkommen bei DocShock – Ihre Zugangsdaten',
    text: welcomeText,
    html: brandedEmailHtml(welcomeText, req.headers.origin),
  });

  const token = createSession(customer);
  sendJSON(res, 201, { token, id: customer.id, name: customer.name, role: 'customer', plan: plan.id, paymentMethod, paymentReference });
}

async function handleIncreaseContractSlots(req, res, auth) {
  const body = await readBody(req);
  const plan = PLANS[auth.user.plan];
  if (!plan || plan.isTrial) {
    return sendJSON(res, 400, { error: 'Erhöhen der Vertragsanzahl ist nur für zahlende Abo-Kunden möglich.' });
  }
  const additional = Number(body?.additionalSlots);
  if (!Number.isInteger(additional) || additional < 1) {
    return sendJSON(res, 400, { error: 'Bitte eine gültige zusätzliche Vertragsanzahl angeben (mindestens 1).' });
  }
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === auth.user.id);
  const newSlots = (user.contractSlots || 0) + additional;
  user.contractSlots = newSlots;
  writeJSON('users', users);
  logAudit(auth.user.id, 'vertragsanzahl_erhoeht', { additional, newTotal: newSlots });
  sendJSON(res, 200, { contractSlots: newSlots, monthlyTotal: Math.round(newSlots * plan.monthlyPerContract * 100) / 100 });
}

async function handleImportMeetingContracts(req, res, auth) {
  const body = await readBody(req);
  if (!body || !body.roomId) return sendJSON(res, 400, { error: 'Beratungsraum erforderlich.' });
  const room = readJSON('meeting-rooms', []).find((r) => r.id === body.roomId);
  if (!room) return sendJSON(res, 404, { error: 'Beratungsraum nicht gefunden.' });

  const contracts = readJSON('contracts', []);
  let imported = 0;
  let blocked = false;
  for (const c of room.contracts) {
    const trialBlock = checkTrialLimit(auth);
    if (trialBlock) { blocked = true; break; }
    contracts.push({
      id: crypto.randomUUID(),
      customerId: auth.user.id,
      category: c.category,
      provider: c.provider,
      tariffName: '',
      monthlyCost: Number(c.monthlyCost),
      term: 0,
      contractStart: new Date().toISOString().slice(0, 10),
      status: 'aktiv',
      documents: [],
      createdBy: 'beratungsraum',
      details: {},
      createdAt: new Date().toISOString(),
    });
    imported++;
  }
  writeJSON('contracts', contracts);
  logAudit(auth.user.id, 'beratungsraum_vertraege_uebernommen', { roomId: body.roomId, imported });
  sendJSON(res, 200, { imported, blocked });
}

async function handleUpgradePlan(req, res, auth) {
  const body = await readBody(req);
  if (!body || !PLANS[body.plan] || PLANS[body.plan].isTrial) {
    return sendJSON(res, 400, { error: 'Bitte ein gültiges Abo-Modell wählen.' });
  }
  const contractSlots = Number(body.contractSlots);
  if (!Number.isInteger(contractSlots) || contractSlots < 1) {
    return sendJSON(res, 400, { error: 'Bitte eine gültige Anzahl zu verwaltender Verträge angeben (mindestens 1).' });
  }
  if (!body.agbAccepted || !body.schufaConsent || !body.vollkaufmann) {
    return sendJSON(res, 400, {
      error: 'Bitte bestätigen Sie die AGB, die Bonitätsauskunft (SCHUFA/Crefo) sowie, dass Sie als Vollkaufmann handeln.',
    });
  }
  const plan = PLANS[body.plan];
  const paymentMethod = body.paymentMethod === 'stripe' ? 'stripe' : 'ueberweisung';
  const monthlyTotal = Math.round(contractSlots * plan.monthlyPerContract * 100) / 100;
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === auth.user.id);
  user.plan = body.plan;
  user.contractSlots = contractSlots;
  user.paymentMethod = paymentMethod;
  user.subscriptionStatus = 'pending_payment';
  user.legalConfirmations = {
    agbAccepted: true,
    schufaConsent: true,
    vollkaufmann: true,
    confirmedAt: new Date().toISOString(),
    planAtConfirmation: body.plan,
    contractSlotsAtConfirmation: contractSlots,
  };
  writeJSON('users', users);
  logAudit(auth.user.id, 'upgrade_von_testaccount', {
    newPlan: body.plan, paymentMethod, contractSlots, monthlyTotal,
    agbAccepted: true, schufaConsent: true, vollkaufmann: true,
  });

  const setupFee = plan.setupFee !== undefined ? plan.setupFee : plan.setupFeePerContract * contractSlots;
  const bd = getBankDetails();
  if (paymentMethod === 'ueberweisung') {
    await sendEmail({
      to: user.email,
      subject: 'Ihr Upgrade – Zahlungsinformationen',
      text:
        `Hallo ${user.name},\n\nvielen Dank für Ihr Upgrade auf ${plan.label} für ${contractSlots} Vertrag/Verträge ` +
        `(${monthlyTotal.toFixed(2)} EUR/Monat).\n\n` +
        `Bitte überweisen Sie die Einrichtungsgebühr in Höhe von ${setupFee.toFixed(2)} EUR an:\n` +
        `Empfänger: ${bd.accountHolder}\nIBAN: ${bd.iban}\nBIC: ${bd.bic}\nVerwendungszweck: ${user.paymentReference}\n\n` +
        `Sobald der Zahlungseingang bestätigt ist, sind alle Funktionen uneingeschränkt nutzbar.`,
    });
  }
  sendJSON(res, 200, { plan: body.plan, contractSlots, monthlyTotal, subscriptionStatus: 'pending_payment' });
}

function onboardingStatus(user) {
  const missing = [];
  if (user.subscriptionStatus !== 'active') missing.push('zahlung');
  if (!user.powerOfAttorney || !user.powerOfAttorney.granted) missing.push('vollmacht');
  if (!user.verificationDocs || user.verificationDocs.length < 3) missing.push('legitimation');
  return { complete: missing.length === 0, missing };
}

function requireActiveSubscription(auth) {
  return auth.user.role === 'customer' && auth.user.subscriptionStatus === 'active';
}

function contractsOf(customerId) {
  return readJSON('contracts', []).filter((c) => c.customerId === customerId);
}

function handleListMyContracts(req, res, auth) {
  const contracts = contractsOf(auth.user.id);
  const total = contracts
    .filter((c) => c.status !== 'gekuendigt')
    .reduce((sum, c) => sum + Number(c.monthlyCost || 0), 0);
  sendJSON(res, 200, { contracts, totalMonthly: Math.round(total * 100) / 100 });
}

function checkTrialLimit(auth) {
  const plan = PLANS[auth.user.plan];
  if (!plan) return null;
  // Verträge in Kündigung (Wechselvorgang) zählen nicht als zusätzliche Belegung -
  // sie werden durch den neuen Vertrag ersetzt, nicht addiert.
  const activeCount = contractsOf(auth.user.id).filter((c) => c.status !== 'gekuendigt' && c.status !== 'Kündigung angefragt').length;

  if (plan.isTrial) {
    if (activeCount >= plan.trialContractLimit) {
      return {
        error: `In der kostenlosen Testversion sind maximal ${plan.trialContractLimit} Verträge möglich. Bitte wählen Sie ein Abo-Modell, um fortzufahren.`,
        upgradeRequired: true,
      };
    }
    return null;
  }

  // Zahlende Kunden: die tatsächliche Vertragsanzahl darf die gebuchte Anzahl (contractSlots)
  // nie übersteigen - abgerechnet wird nach gebuchter Anzahl, nicht nach tatsächlicher.
  // Ohne explizit gebuchte Anzahl (Altkunden) gilt keine Begrenzung.
  if (auth.user.contractSlots && activeCount >= auth.user.contractSlots) {
    return {
      error: `Sie haben aktuell ${auth.user.contractSlots} Vertrag/Verträge gebucht und verwalten bereits ${activeCount}. Bitte erhöhen Sie im Konto-Tab die gebuchte Vertragsanzahl, um weitere Verträge zu hinterlegen (${plan.monthlyPerContract.toFixed(2)} € pro zusätzlichem Vertrag/Monat).`,
      slotIncreaseRequired: true,
    };
  }
  return null;
}

async function handleCreateMyContract(req, res, auth) {
  const trialBlock = checkTrialLimit(auth);
  if (trialBlock) return sendJSON(res, 402, trialBlock);
  const body = await readBody(req);
  if (!body || !body.category || !body.provider || body.monthlyCost === undefined) {
    return sendJSON(res, 400, { error: 'Kategorie, Anbieter und Monatskosten erforderlich.' });
  }
  const contracts = readJSON('contracts', []);
  const contract = {
    id: crypto.randomUUID(),
    customerId: auth.user.id,
    category: body.category,
    provider: body.provider,
    tariffName: body.tariffName || '',
    monthlyCost: Number(body.monthlyCost),
    term: Number(body.term || 0),
    contractStart: body.contractStart || new Date().toISOString().slice(0, 10),
    status: 'aktiv',
    documents: [],
    createdBy: 'kunde',
    // Kategoriespezifische Zusatzangaben, optional, je nach Bereich unterschiedlich befuellt
    // (z. B. Mobilfunk: Datenvolumen/EU-Flat/Travel-Flat, Software: Softwaretyp).
    details: body.details && typeof body.details === 'object' ? body.details : {},
    createdAt: new Date().toISOString(),
  };
  contracts.push(contract);
  writeJSON('contracts', contracts);
  sendJSON(res, 201, contract);
}

async function handleUpdateMyContract(req, res, auth, id) {
  const body = await readBody(req);
  const contracts = readJSON('contracts', []);
  const contract = contracts.find((c) => c.id === id && c.customerId === auth.user.id);
  if (!contract) return sendJSON(res, 404, { error: 'Vertrag nicht gefunden.' });
  if (body && typeof body.status === 'string') contract.status = body.status;
  if (body && body.monthlyCost !== undefined) contract.monthlyCost = Number(body.monthlyCost);
  if (body && body.term !== undefined) contract.term = Number(body.term);
  if (body && body.contractStart) contract.contractStart = body.contractStart;
  if (body && body.details && typeof body.details === 'object') contract.details = { ...contract.details, ...body.details };
  writeJSON('contracts', contracts);
  sendJSON(res, 200, contract);
}

async function handleRequestServiceFee(req, res, auth, contractId) {
  const contracts = readJSON('contracts', []);
  const contract = contracts.find((c) => c.id === contractId && c.customerId === auth.user.id);
  if (!contract) return sendJSON(res, 404, { error: 'Vertrag nicht gefunden.' });
  contract.serviceRequested = true;
  contract.serviceFeeAmount = 19.95;
  contract.serviceRequestedAt = new Date().toISOString();
  writeJSON('contracts', contracts);
  logAudit(auth.user.id, 'service_pauschale_beauftragt', { contractId, provider: contract.provider, amount: contract.serviceFeeAmount });

  const tickets = readJSON('tickets', []);
  const ticket = {
    id: crypto.randomUUID(),
    customerId: auth.user.id,
    subject: `Service-Pauschale beauftragt: ${CATEGORY_LABELS[contract.category] || contract.category} – ${contract.provider}`,
    status: 'offen',
    messages: [{
      author: 'System', role: 'team',
      text: `Kunde hat die Service-Pauschale (19,95 EUR) für folgenden Vertrag beauftragt:\n${CATEGORY_LABELS[contract.category] || contract.category} – ${contract.provider} (${contract.tariffName || 'ohne Tarifname'}), Vertrag-ID ${contract.id}.\nBitte Daten pruefen/vervollständigen und die Pauschale in der nächsten Rechnung beruecksichtigen.`,
      createdAt: new Date().toISOString(),
    }],
    createdAt: new Date().toISOString(),
  };
  tickets.push(ticket);
  writeJSON('tickets', tickets);

  sendJSON(res, 200, contract);
}

async function handleUploadContractDocument(req, res, auth, contractId) {
  const body = await readBody(req);
  if (!body || !body.filename || !body.data) return sendJSON(res, 400, { error: 'Datei fehlt.' });
  const contracts = readJSON('contracts', []);
  const contract = contracts.find((c) => c.id === contractId);
  if (!contract) return sendJSON(res, 404, { error: 'Vertrag nicht gefunden.' });
  const isOwner = contract.customerId === auth.user.id;
  const isStaff = auth.user.role === 'admin' || auth.user.role === 'employee';
  if (!isOwner && !isStaff) return sendJSON(res, 403, { error: 'Keine Berechtigung.' });

  const base64 = body.data.includes(',') ? body.data.split(',')[1] : body.data;
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.length > 10 * 1024 * 1024) return sendJSON(res, 400, { error: 'Datei zu gross (max. 10 MB).' });

  const dir = path.join(UPLOADS_DIR, 'contracts', contractId);
  fs.mkdirSync(dir, { recursive: true });
  const storedName = `${Date.now()}_${safeFileName(body.filename)}`;
  fs.writeFileSync(path.join(dir, storedName), buffer);
  contract.documents.push({ filename: body.filename, storedName, uploadedBy: auth.user.role, uploadedAt: new Date().toISOString() });
  writeJSON('contracts', contracts);
  sendJSON(res, 201, contract);
}

function handleDownloadContractDocument(req, res, auth, contractId, storedName) {
  const contracts = readJSON('contracts', []);
  const contract = contracts.find((c) => c.id === contractId);
  if (!contract) return sendJSON(res, 404, { error: 'Nicht gefunden.' });
  const isOwner = contract.customerId === auth.user.id;
  const isStaff = auth.user.role === 'admin' || auth.user.role === 'employee';
  if (!isOwner && !isStaff) return sendJSON(res, 403, { error: 'Keine Berechtigung.' });
  const doc = contract.documents.find((d) => d.storedName === storedName);
  if (!doc) return sendJSON(res, 404, { error: 'Datei nicht gefunden.' });
  const filePath = path.join(UPLOADS_DIR, 'contracts', contractId, storedName);
  if (!fs.existsSync(filePath)) return sendJSON(res, 404, { error: 'Datei nicht gefunden.' });
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${doc.filename}"`,
  });
  fs.createReadStream(filePath).pipe(res);
}

function handleListTariffs(req, res) {
  sendJSON(res, 200, readJSON('tariffs', []));
}

async function handleBookTariff(req, res, auth) {
  if (!auth.user.powerOfAttorney || !auth.user.powerOfAttorney.granted) {
    return sendJSON(res, 403, { error: 'Bitte erteilen Sie zunächst im Tab "Konto" die Vollmacht, damit wir den Wechsel für Sie durchführen dürfen.' });
  }
  const body = await readBody(req);
  const plan = PLANS[auth.user.plan];
  const isNewSlot = !body.replaceContractId; // reine Neubuchung erhöht die gebuchte Vertragsanzahl, ein Wechsel (Ersatz) nicht

  // Bei einer echten Neubuchung (kein Wechsel eines Bestandsvertrags) muss der Kunde die damit
  // verbundene zusätzliche Vertragsmanager-Gebühr explizit bestätigt haben - das übernimmt das
  // Frontend über einen eigenen Bestätigungsdialog vor dem Absenden dieser Anfrage.
  if (isNewSlot && !plan?.isTrial && !body.confirmManagementFee) {
    return sendJSON(res, 400, { error: 'Bitte bestätigen Sie die zusätzliche Vertragsmanager-Gebühr für diesen neuen Vertrag.' });
  }

  // Trial-Limit gilt weiterhin unveraendert. Fuer zahlende Kunden mit Neubuchung wird die
  // gebuchte Vertragsanzahl gleich automatisch erhoeht (siehe unten) - daher hier keine
  // Slot-Blockade fuer den Neubuchungsfall, nur noch fuer den Testaccount.
  if (plan?.isTrial) {
    const trialBlock = checkTrialLimit(auth);
    if (trialBlock) return sendJSON(res, 402, trialBlock);
  }

  const tariffs = readJSON('tariffs', []);
  const tariff = tariffs.find((t) => t.id === body?.tariffId);
  if (!tariff) return sendJSON(res, 404, { error: 'Tarif nicht gefunden.' });

  const contracts = readJSON('contracts', []);
  let replacedContract = null;
  if (body.replaceContractId) {
    replacedContract = contracts.find((c) => c.id === body.replaceContractId && c.customerId === auth.user.id);
    if (replacedContract) replacedContract.status = 'Kündigung angefragt';
  }

  const managementStart = new Date().toISOString().slice(0, 10);
  const contract = {
    id: crypto.randomUUID(),
    customerId: auth.user.id,
    category: tariff.category,
    provider: tariff.provider,
    tariffName: tariff.tariffName,
    monthlyCost: tariff.monthlyCost,
    term: tariff.term,
    contractStart: managementStart,
    // Ab diesem Datum läuft die Laufzeit dieses Vertrags im Vertragsmanager (unabhängig von der
    // Laufzeit des zugrunde liegenden Tarifs beim Anbieter) - je nach Abo-Modell des Kunden.
    managementFeeSince: managementStart,
    status: 'in Pruefung',
    documents: [],
    createdBy: 'buchung',
    replacesContractId: replacedContract ? replacedContract.id : null,
    activationFeeAmount: ACTIVATION_FEE,
    activationFeeBilled: false,
    // Individuelle Arbeitsleistungs-Gebühren des Tarifs (z. B. Einrichtung, Call-Flow) werden
    // 1:1 auf den Vertrag übernommen und bei der naechsten Abrechnung mit berücksichtigt.
    customServiceFees: (tariff.serviceFees || []).map((f) => ({ ...f, billed: false })),
    createdAt: new Date().toISOString(),
  };
  contracts.push(contract);
  writeJSON('contracts', contracts);

  // Neubuchung (kein Wechsel) eines zahlenden Kunden: gebuchte Vertragsanzahl automatisch um 1
  // erhöhen, damit sie mit der tatsächlich verwalteten Anzahl übereinstimmt - der Kunde hat die
  // damit verbundene Gebühr (${plan.monthlyPerContract} €/Monat) im selben Vorgang bestätigt.
  if (isNewSlot && plan && !plan.isTrial) {
    const users = readJSON('users', []);
    const user = users.find((u) => u.id === auth.user.id);
    user.contractSlots = (user.contractSlots || 0) + 1;
    writeJSON('users', users);
    logAudit(auth.user.id, 'vertragsanzahl_automatisch_erhoeht_durch_buchung', {
      contractId: contract.id, newSlots: user.contractSlots, monthlyRate: plan.monthlyPerContract,
    });
  }

  logAudit(auth.user.id, 'tarif_gebucht', {
    tariffId: tariff.id, provider: tariff.provider, tariffName: tariff.tariffName,
    monthlyCost: tariff.monthlyCost, activationFee: ACTIVATION_FEE, replacesContractId: replacedContract?.id || null,
    managementFeeConfirmed: Boolean(body.confirmManagementFee), managementFeeSince: managementStart,
  });

  // Automatisch ein Ticket mit allen Daten anlegen, damit das Team sofort alles Noetige hat,
  // ohne separat beim Kunden nachfragen zu muessen.
  const tickets = readJSON('tickets', []);
  const summaryLines = [
    `Neue Tarifbuchung über den Vertragsmanager.`,
    `Neuer Tarif: ${tariff.provider} – ${tariff.tariffName} (${tariff.monthlyCost.toFixed(2)} EUR/Monat, ${tariff.term ? tariff.term + ' Monate Laufzeit' : 'ohne Laufzeit'})`,
    `Kategorie: ${CATEGORY_LABELS[tariff.category] || tariff.category}`,
  ];
  if (replacedContract) {
    summaryLines.push(
      `Abzuloesender Bestandsvertrag: ${replacedContract.provider} (${replacedContract.tariffName || 'ohne Tarifname'}), bisher ${Number(replacedContract.monthlyCost).toFixed(2)} EUR/Monat, Vertrag-ID ${replacedContract.id}`
    );
  }
  summaryLines.push(`Kunde: ${auth.user.name} (${auth.user.company || ''}), ${auth.user.email}, Vertrag-ID neu: ${contract.id}`);
  const ticket = {
    id: crypto.randomUUID(),
    customerId: auth.user.id,
    subject: `Tarifwechsel: ${CATEGORY_LABELS[tariff.category] || tariff.category} – ${tariff.provider}`,
    status: 'offen',
    messages: [{ author: 'System', role: 'team', text: summaryLines.join('\n'), createdAt: new Date().toISOString() }],
    createdAt: new Date().toISOString(),
  };
  tickets.push(ticket);
  writeJSON('tickets', tickets);

  await sendEmail({
    to: auth.user.email,
    subject: 'Ihre Tarifbuchung ist eingegangen',
    text: `Hallo ${auth.user.name},\n\nIhre Buchung von "${tariff.tariffName}" (${tariff.provider}) für ${tariff.monthlyCost.toFixed(2)} EUR/Monat ist eingegangen und wird geprüft.${replacedContract ? `\nIhr bisheriger Vertrag bei ${replacedContract.provider} wurde zur Kündigung vorgemerkt und wird von uns für Sie uebernommen.` : ''}\n\nWir melden uns bei Rückfragen über das Ticket-System.`,
  });

  sendJSON(res, 201, { contract, ticketId: ticket.id });
}

function parseGb(text) {
  if (!text) return null;
  const match = String(text).match(/(\d+([.,]\d+)?)/);
  if (!match) return null;
  return parseFloat(match[1].replace(',', '.'));
}

function handleAnalysis(req, res, auth) {
  const myContracts = contractsOf(auth.user.id).filter((c) => c.status !== 'gekuendigt');
  const tariffs = readJSON('tariffs', []);

  const byCategory = {};
  myContracts.forEach((c) => {
    byCategory[c.category] = byCategory[c.category] || { current: 0, contracts: [] };
    byCategory[c.category].current += Number(c.monthlyCost);
    byCategory[c.category].contracts.push(c);
  });

  const recommendations = Object.entries(byCategory).map(([category, info]) => {
    let candidateTariffs = tariffs.filter((t) => t.category === category);
    let requiredGb = null;

    if (category === 'mobil') {
      // Beim Datenvolumen zaehlt der hoechste angegebene Bedarf über alle Mobilfunkverträge
      // dieser Kategorie - Vorschlag muss mindestens das tatsaechlich benötigte Volumen abdecken.
      requiredGb = info.contracts.reduce((max, c) => {
        const needed = parseGb(c.details?.dataVolumeNeeded) ?? parseGb(c.details?.dataVolumeCurrent);
        return needed !== null ? Math.max(max || 0, needed) : max;
      }, null);
      if (requiredGb !== null) {
        const covering = candidateTariffs.filter((t) => (t.dataVolumeGb || 0) >= requiredGb);
        if (covering.length > 0) candidateTariffs = covering;
      }
    }

    const cheapest = candidateTariffs.sort((a, b) => a.monthlyCost - b.monthlyCost)[0];
    const potentialSaving = cheapest ? Math.max(0, info.current - cheapest.monthlyCost) : 0;
    return {
      category,
      currentMonthly: Math.round(info.current * 100) / 100,
      currentContractId: info.contracts[0]?.id || null,
      requiredDataVolumeGb: requiredGb,
      suggestedTariff: cheapest || null,
      potentialMonthlySaving: Math.round(potentialSaving * 100) / 100,
    };
  });

  const totalCurrent = myContracts.reduce((s, c) => s + Number(c.monthlyCost), 0);
  const totalPotentialSaving = recommendations.reduce((s, r) => s + r.potentialMonthlySaving, 0);

  sendJSON(res, 200, {
    totalMonthly: Math.round(totalCurrent * 100) / 100,
    totalPotentialMonthlySaving: Math.round(totalPotentialSaving * 100) / 100,
    recommendations,
  });
}

// ---------- Tickets ----------

async function handleCreateTicket(req, res, auth) {
  const body = await readBody(req);
  if (!body || !body.subject || !body.message) return sendJSON(res, 400, { error: 'Betreff und Nachricht erforderlich.' });
  const tickets = readJSON('tickets', []);
  const ticket = {
    id: crypto.randomUUID(),
    customerId: auth.user.id,
    subject: body.subject,
    status: 'offen',
    messages: [{ author: auth.user.name, role: 'kunde', text: body.message, createdAt: new Date().toISOString() }],
    createdAt: new Date().toISOString(),
  };
  tickets.push(ticket);
  writeJSON('tickets', tickets);
  sendJSON(res, 201, ticket);
}

function handleListMyTickets(req, res, auth) {
  sendJSON(res, 200, readJSON('tickets', []).filter((t) => t.customerId === auth.user.id));
}

function handleListAllTickets(req, res) {
  sendJSON(res, 200, readJSON('tickets', []));
}

async function handleReplyTicket(req, res, auth, id) {
  const body = await readBody(req);
  if (!body || !body.text) return sendJSON(res, 400, { error: 'Nachricht fehlt.' });
  const tickets = readJSON('tickets', []);
  const ticket = tickets.find((t) => t.id === id);
  if (!ticket) return sendJSON(res, 404, { error: 'Ticket nicht gefunden.' });
  const isOwner = ticket.customerId === auth.user.id;
  const isAdmin = auth.user.role === 'admin';
  const isPermittedEmployee = auth.user.role === 'employee' && hasPermission(auth, 'tickets');
  if (!isOwner && !isAdmin && !isPermittedEmployee) return sendJSON(res, 403, { error: 'Keine Berechtigung.' });
  const isStaff = isAdmin || isPermittedEmployee;
  ticket.messages.push({
    author: auth.user.name,
    role: auth.user.role === 'customer' ? 'kunde' : 'team',
    text: body.text,
    createdAt: new Date().toISOString(),
  });
  if (isStaff && ticket.status === 'offen') ticket.status = 'in Bearbeitung';
  writeJSON('tickets', tickets);
  sendJSON(res, 200, ticket);
}

async function handleUpdateTicketStatus(req, res, id) {
  const body = await readBody(req);
  const tickets = readJSON('tickets', []);
  const ticket = tickets.find((t) => t.id === id);
  if (!ticket) return sendJSON(res, 404, { error: 'Ticket nicht gefunden.' });
  if (body && typeof body.status === 'string') ticket.status = body.status;
  writeJSON('tickets', tickets);
  sendJSON(res, 200, ticket);
}

// ---------- Terminkalender ----------

async function handleCreateProspectAppointment(req, res, auth) {
  const body = await readBody(req);
  if (!body || !body.companyName || !body.date || !body.time) {
    return sendJSON(res, 400, { error: 'Firmenname, Datum und Uhrzeit erforderlich.' });
  }
  const appointments = readJSON('appointments', []);
  const appt = {
    id: crypto.randomUUID(),
    customerId: null,
    customerName: body.contactName || body.companyName,
    companyName: body.companyName,
    contactEmail: body.email || '',
    phone: body.phone || '',
    date: body.date,
    time: body.time,
    topic: body.topic || '',
    status: 'vorgemerkt',
    createdBy: auth ? auth.user.id : null,
    createdByName: auth ? auth.user.name : null,
    createdAt: new Date().toISOString(),
  };
  appointments.push(appt);
  writeJSON('appointments', appointments);

  if (body.email) {
    const tpl = getDocumentTemplates().appointment_confirmation || {};
    const uploadLink = `${req.headers.origin || ''}/?termin_vereinbart=1&firma=${encodeURIComponent(body.companyName)}`;
    const meetingLink = `${req.headers.origin || ''}/termin.html?email=${encodeURIComponent(body.email)}`;
    const timeText = `${new Date(body.date).toLocaleDateString('de-DE', { weekday: 'long', day: '2-digit', month: 'long' })} um ${body.time} Uhr`;
    const vars = { contactName: body.contactName || '', date: body.date, time: body.time, companyName: body.companyName };
    const text =
      renderTemplate(tpl.body, vars) +
      `\n\nWir freuen uns auf Sie am ${timeText}! Klicken Sie zu Ihrem Termin-Beginn einfach auf folgenden Link, ` +
      `Sie werden direkt zu unserem Beratungsraum weitergeleitet - keine Anmeldung, kein Download nötig:\n\n${meetingLink}\n\n` +
      `Falls Sie vorab schon Ihre Rechnung(en) hochladen möchten, nutzen Sie gerne diesen Link: ${uploadLink}`;
    await sendEmail({
      to: body.email,
      subject: `Herzliche Einladung zu Ihrem Beratungstermin am ${new Date(body.date).toLocaleDateString('de-DE')}`,
      text,
      html: brandedEmailHtml(
        `<h2 style="color:#0f3d3e; margin:0 0 12px;">Wir freuen uns auf Sie!</h2>` +
        `<p>Ihr Beratungstermin ist für <strong>${timeText}</strong> reserviert.</p>` +
        renderTemplate(tpl.body, vars).replace(/\n/g, '<br>') +
        `<p style="margin-top:20px;"><a href="${meetingLink}" style="background:#0f3d3e;color:#fff;padding:14px 28px;border-radius:8px;text-decoration:none;display:inline-block;font-weight:700;">Jetzt zu Ihrem Termin →</a></p>` +
        `<p class="muted" style="font-size:12px; margin-top:8px;">Einfach zur Terminzeit anklicken - keine Anmeldung nötig.</p>` +
        `<p style="margin-top:20px;"><a href="${uploadLink}" style="color:#0f3d3e;">Schon vorab Ihre Rechnung hochladen</a></p>`,
        req.headers.origin
      ),
    });
  }
  sendJSON(res, 201, appt);
}

async function handleCreateAppointment(req, res, auth) {
  const body = await readBody(req);
  if (!body || !body.date || !body.time) return sendJSON(res, 400, { error: 'Datum und Uhrzeit erforderlich.' });
  const appointments = readJSON('appointments', []);
  const appt = {
    id: crypto.randomUUID(),
    customerId: auth.user.id,
    customerName: auth.user.name,
    contactEmail: auth.user.email,
    companyName: auth.user.company || '',
    date: body.date,
    time: body.time,
    topic: body.topic || '',
    status: 'angefragt',
    createdAt: new Date().toISOString(),
  };
  appointments.push(appt);
  writeJSON('appointments', appointments);
  sendJSON(res, 201, appt);
}

function handleListMyAppointments(req, res, auth) {
  sendJSON(res, 200, readJSON('appointments', []).filter((a) => a.customerId === auth.user.id));
}

function handleListAllAppointments(req, res) {
  sendJSON(res, 200, readJSON('appointments', []));
}

async function handleUpdateAppointment(req, res, id) {
  const body = await readBody(req);
  const appointments = readJSON('appointments', []);
  const appt = appointments.find((a) => a.id === id);
  if (!appt) return sendJSON(res, 404, { error: 'Termin nicht gefunden.' });
  if (body && typeof body.status === 'string') appt.status = body.status;
  writeJSON('appointments', appointments);
  sendJSON(res, 200, appt);
}

// ---------- Admin: Kunden & Verträge übergreifend ----------

function handleListCustomers(req, res) {
  const users = readJSON('users', []);
  sendJSON(
    res,
    200,
    users
      .filter((u) => u.role === 'customer')
      .map((u) => ({
        id: u.id,
        name: u.name,
        company: u.company,
        email: u.email,
        plan: u.plan,
        paymentMethod: u.paymentMethod,
        paymentReference: u.paymentReference,
        subscriptionStatus: u.subscriptionStatus,
        newsletterOptIn: u.newsletterOptIn,
        powerOfAttorney: u.powerOfAttorney,
        verificationDocs: u.verificationDocs || [],
        verificationStatus: u.verificationStatus,
        active: u.active !== false,
      }))
  );
}

function handleListAllContracts(req, res) {
  const contracts = readJSON('contracts', []);
  const users = readJSON('users', []);
  const withNames = contracts.map((c) => ({
    ...c,
    customerName: (users.find((u) => u.id === c.customerId) || {}).name || 'Unbekannt',
  }));
  sendJSON(res, 200, withNames);
}

async function handleAdminCreateContract(req, res) {
  const body = await readBody(req);
  if (!body || !body.customerId || !body.category || !body.provider || body.monthlyCost === undefined) {
    return sendJSON(res, 400, { error: 'Kunde, Kategorie, Anbieter und Monatskosten erforderlich.' });
  }
  const users = readJSON('users', []);
  if (!users.some((u) => u.id === body.customerId && u.role === 'customer')) {
    return sendJSON(res, 400, { error: 'Kunde nicht gefunden.' });
  }
  const contracts = readJSON('contracts', []);
  const contract = {
    id: crypto.randomUUID(),
    customerId: body.customerId,
    category: body.category,
    provider: body.provider,
    tariffName: body.tariffName || '',
    monthlyCost: Number(body.monthlyCost),
    term: Number(body.term || 0),
    contractStart: body.contractStart || new Date().toISOString().slice(0, 10),
    status: 'aktiv',
    documents: [],
    createdBy: 'admin',
    details: body.details && typeof body.details === 'object' ? body.details : {},
    createdAt: new Date().toISOString(),
  };
  contracts.push(contract);
  writeJSON('contracts', contracts);
  sendJSON(res, 201, contract);
}

async function handleAdminUpdateContract(req, res, id) {
  const body = await readBody(req);
  const contracts = readJSON('contracts', []);
  const contract = contracts.find((c) => c.id === id);
  if (!contract) return sendJSON(res, 404, { error: 'Vertrag nicht gefunden.' });
  if (body && typeof body.status === 'string') contract.status = body.status;
  if (body && body.monthlyCost !== undefined) contract.monthlyCost = Number(body.monthlyCost);
  writeJSON('contracts', contracts);
  sendJSON(res, 200, contract);
}

// ---------- SEPA-Lastschriftmandat ----------

function isPlausibleIban(iban) {
  const cleaned = iban.replace(/\s+/g, '').toUpperCase();
  return /^[A-Z]{2}[0-9]{2}[A-Z0-9]{10,30}$/.test(cleaned);
}

async function handleGrantSepaMandate(req, res, auth) {
  const body = await readBody(req);
  if (!body || !body.accountHolder || !body.iban || !body.signedName) {
    return sendJSON(res, 400, { error: 'Kontoinhaber, IBAN und Bestätigungsname erforderlich.' });
  }
  const cleanedIban = body.iban.replace(/\s+/g, '').toUpperCase();
  if (!isPlausibleIban(cleanedIban)) {
    return sendJSON(res, 400, { error: 'Das sieht nicht nach einer gültigen IBAN aus. Bitte prüfen.' });
  }
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === auth.user.id);
  const mandateReference = 'SEPA-' + crypto.randomBytes(4).toString('hex').toUpperCase();
  user.sepaMandate = {
    granted: true,
    accountHolder: body.accountHolder.trim(),
    // Hinweis: IBAN wird hier zu Demozwecken im Klartext in der JSON-Datei gespeichert.
    // Für den Produktivbetrieb gehört das in eine verschlüsselte Datenbank-Spalte
    // oder besser: gar nicht selbst gespeichert, sondern direkt an einen PCI/SEPA-konformen
    // Zahlungsdienstleister (z. B. Stripe SEPA Direct Debit, GoCardless) übergeben.
    iban: cleanedIban,
    ibanLast4: cleanedIban.slice(-4),
    mandateReference,
    signedName: body.signedName.trim(),
    grantedAt: new Date().toISOString(),
  };
  writeJSON('users', users);
  logAudit(auth.user.id, 'sepa_mandat_erteilt', { mandateReference, ibanLast4: user.sepaMandate.ibanLast4 });
  sendJSON(res, 200, { mandateReference, ibanLast4: user.sepaMandate.ibanLast4 });
}

// ---------- Website-Inhalte (Startseite editierbar durch Admin) ----------

function handleGetSiteContent(req, res) {
  sendJSON(res, 200, readJSON('site-content', {}));
}

async function handleUpdateSiteContent(req, res) {
  const body = await readBody(req);
  if (!body) return sendJSON(res, 400, { error: 'Keine Daten übergeben.' });
  const current = readJSON('site-content', {});
  let storedImage = current.announcementImage || null;
  if (body.announcementImage) {
    const base64 = body.announcementImage.includes(',') ? body.announcementImage.split(',')[1] : body.announcementImage;
    const buffer = Buffer.from(base64, 'base64');
    const dir = path.join(UPLOADS_DIR, 'site-content');
    fs.mkdirSync(dir, { recursive: true });
    storedImage = `${crypto.randomUUID()}_banner.jpg`;
    fs.writeFileSync(path.join(dir, storedImage), buffer);
  } else if (body.removeAnnouncementImage) {
    storedImage = null;
  }
  const updated = {
    heroTitle: body.heroTitle ?? current.heroTitle ?? '',
    heroClaim: body.heroClaim ?? current.heroClaim ?? '',
    heroText: body.heroText ?? current.heroText ?? '',
    announcementTitle: body.announcementTitle ?? current.announcementTitle ?? '',
    announcementText: body.announcementText ?? current.announcementText ?? '',
    announcementImage: storedImage,
  };
  writeJSON('site-content', updated);
  sendJSON(res, 200, updated);
}

function handleSiteContentImage(req, res, storedName) {
  const filePath = path.join(UPLOADS_DIR, 'site-content', storedName);
  if (!fs.existsSync(filePath)) return sendJSON(res, 404, { error: 'Nicht gefunden.' });
  res.writeHead(200, { 'Content-Type': 'image/jpeg' });
  fs.createReadStream(filePath).pipe(res);
}

// ---------- Rechtstexte (Datenschutz, AGB, Vertrag - editierbar durch Admin) ----------

function defaultLegalTexts() {
  return {
    datenschutz: 'Platzhalter. Bitte im Admin-Bereich unter "Rechtstexte" durch eine rechtsverbindliche Datenschutzerklärung ersetzen.',
    agb: 'Platzhalter. Bitte im Admin-Bereich unter "Rechtstexte" durch rechtsverbindliche AGB ersetzen.',
    vertrag: 'Platzhalter. Bitte im Admin-Bereich unter "Rechtstexte" durch den vollständigen Nutzungsvertrag ersetzen.',
  };
}

function handleGetLegalTexts(req, res) {
  sendJSON(res, 200, readJSON('legal-texts', defaultLegalTexts()));
}

async function handleUpdateLegalTexts(req, res) {
  const body = await readBody(req);
  if (!body) return sendJSON(res, 400, { error: 'Keine Daten übergeben.' });
  const current = readJSON('legal-texts', defaultLegalTexts());
  const updated = {
    datenschutz: body.datenschutz ?? current.datenschutz,
    agb: body.agb ?? current.agb,
    vertrag: body.vertrag ?? current.vertrag,
  };
  writeJSON('legal-texts', updated);
  sendJSON(res, 200, updated);
}

function brandedEmailHtml(bodyText, origin) {
  const logoUrl = `${origin || ''}/assets/logo.jpeg`;
  const htmlBody = (bodyText || '').replace(/\n/g, '<br>');
  return `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;">
    <div style="display:flex;align-items:center;gap:12px;border-bottom:3px solid #0f3d3e;padding-bottom:14px;margin-bottom:18px;">
      <img src="${logoUrl}" alt="DocShock" style="width:48px;height:48px;border-radius:10px;object-fit:cover;">
      <strong style="color:#0f3d3e;font-size:16px;">DocShock</strong>
    </div>
    <div style="font-size:14px;color:#16211f;line-height:1.6;">${htmlBody}</div>
  </div>`;
}

// ---------- Standard-Dokumentvorlagen (Willkommen, Terminbestätigung, Auftragsbestätigung) ----------

function getDocumentTemplates() {
  return readJSON('document-templates', {});
}

function renderTemplate(template, vars) {
  let text = template || '';
  Object.entries(vars).forEach(([key, value]) => {
    text = text.replace(new RegExp(`{{${key}}}`, 'g'), value ?? '');
  });
  return text;
}

function handleGetDocumentTemplates(req, res) {
  sendJSON(res, 200, getDocumentTemplates());
}

async function handleUpdateDocumentTemplates(req, res) {
  const body = await readBody(req);
  if (!body) return sendJSON(res, 400, { error: 'Keine Daten übergeben.' });
  const current = getDocumentTemplates();
  const updated = { ...current };
  ['welcome', 'appointment_confirmation', 'order_confirmation', 'invoice'].forEach((key) => {
    if (body[key]) updated[key] = { subject: body[key].subject ?? current[key]?.subject ?? '', body: body[key].body ?? current[key]?.body ?? '' };
  });
  writeJSON('document-templates', updated);
  sendJSON(res, 200, updated);
}

async function handleSendOrderConfirmation(req, res, contractId) {
  const contracts = readJSON('contracts', []);
  const contract = contracts.find((c) => c.id === contractId);
  if (!contract) return sendJSON(res, 404, { error: 'Vertrag nicht gefunden.' });
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === contract.customerId);
  if (!user) return sendJSON(res, 404, { error: 'Kunde nicht gefunden.' });

  const templates = getDocumentTemplates();
  const tpl = templates.order_confirmation || {};
  const vars = {
    name: user.name,
    company: user.company || '',
    category: CATEGORY_LABELS[contract.category] || contract.category,
    provider: contract.provider,
    tariffName: contract.tariffName || '',
    monthlyCost: Number(contract.monthlyCost).toFixed(2),
  };
  await sendEmail({
    to: user.email,
    subject: renderTemplate(tpl.subject, vars),
    text: renderTemplate(tpl.body, vars),
    html: brandedEmailHtml(renderTemplate(tpl.body, vars), req.headers.origin),
  });
  logAudit(user.id, 'auftragsbestaetigung_versendet', { contractId });
  sendJSON(res, 200, { status: 'ok' });
}

// ---------- Datensicherung ----------

function handleListBackups(req, res) {
  sendJSON(res, 200, { backups: backup.listBackups(), intervalMinutes: 15 });
}

function handleRunBackupNow(req, res) {
  const target = backup.runBackup();
  sendJSON(res, 200, { status: 'ok', path: path.basename(target) });
}

function handleDownloadBackup(req, res, name) {
  if (!/^backup-[\w-]+$/.test(name)) return sendJSON(res, 400, { error: 'Ungültiger Backup-Name.' });
  const dir = path.join(backup.BACKUP_DIR, name);
  if (!fs.existsSync(dir)) return sendJSON(res, 404, { error: 'Backup nicht gefunden.' });
  res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="${name}.tar.gz"` });
  const tar = require('child_process').spawn('tar', ['-czf', '-', '-C', backup.BACKUP_DIR, name]);
  tar.stdout.pipe(res);
  tar.on('error', () => { if (!res.headersSent) sendJSON(res, 500, { error: 'tar nicht verfügbar auf diesem Server.' }); });
}

// ---------- Mail-Einstellungen ----------

async function handleAdminUpdateMailSettings(req, res) {
  const body = await readBody(req);
  if (!body || !body.fromName || !body.fromEmail) {
    return sendJSON(res, 400, { error: 'Absendername und Absender-E-Mail erforderlich.' });
  }
  const updated = { fromName: body.fromName.trim(), fromEmail: body.fromEmail.trim() };
  writeJSON('mail-settings', updated);
  sendJSON(res, 200, updated);
}

function handleMailStatus(req, res) {
  const smtp = getSmtpSettings();
  sendJSON(res, 200, {
    ...getMailSettings(),
    smtpConfigured: smtpConfigured(),
    nodemailerInstalled: nodemailerInstalled(),
    smtp: { host: smtp.host, port: smtp.port, user: smtp.user, hasPassword: Boolean(smtp.password) }, // Passwort NIE an den Client senden
  });
}

async function handleSaveSmtpSettings(req, res) {
  const body = await readBody(req);
  if (!body || !body.host || !body.user) {
    return sendJSON(res, 400, { error: 'Server und Benutzername sind erforderlich.' });
  }
  const current = getSmtpSettings();
  saveSmtpSettings({
    host: body.host.trim(),
    port: Number(body.port || 587),
    user: body.user.trim(),
    // Passwort nur ueberschreiben, wenn ein neues eingegeben wurde - sonst bleibt das bestehende erhalten,
    // damit man beim Bearbeiten der anderen Felder nicht jedes Mal das Passwort erneut eingeben muss.
    password: body.password ? body.password : current.password,
    configured: true,
  });
  sendJSON(res, 200, { status: 'ok' });
}

async function handleTestSmtpEmail(req, res) {
  const body = await readBody(req);
  if (!body || !body.to) return sendJSON(res, 400, { error: 'Bitte eine Test-E-Mail-Adresse angeben.' });
  try {
    await sendTestEmail(body.to);
    sendJSON(res, 200, { status: 'ok' });
  } catch (err) {
    sendJSON(res, 502, { error: err.message });
  }
}

function handleListLoginLog(req, res) {
  const log = readJSON('login-log', []);
  sendJSON(res, 200, log.sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 200));
}

// ---------- Beratungsraum (Live-Verkaufsgespräch mit Whiteboard) ----------
//
// Der Zugriffsschutz hier ist bewusst einfach gehalten: Der Kunde hat kein normales Konto,
// sondern kommt ausschliesslich ueber einen zu seinem heutigen Termin passenden Raum rein.
// Die Raum-ID selbst (ein langer, zufaelliger UUID) fungiert wie ein Einmal-Meeting-Link -
// wer sie kennt, kommt rein. Fuer ein oeffentliches Beratungstool ist das ein ueblicher,
// angemessener Kompromiss (wie bei den meisten Videokonferenz-Links auch).

function findRoom(roomId) {
  return readJSON('meeting-rooms', []).find((r) => r.id === roomId);
}

function saveRoom(room) {
  const rooms = readJSON('meeting-rooms', []);
  const idx = rooms.findIndex((r) => r.id === room.id);
  if (idx === -1) rooms.push(room);
  else rooms[idx] = room;
  writeJSON('meeting-rooms', rooms);
}

async function handleMeetingJoinCustomer(req, res) {
  const body = await readBody(req);
  if (!body || (!body.email && !body.code)) return sendJSON(res, 400, { error: 'Bitte E-Mail-Adresse oder Zugangscode angeben.' });

  // Zugangscode (fuer spontan eroeffnete Beratungsraeume ohne hinterlegten Termin)
  if (body.code) {
    const room = readJSON('meeting-rooms', []).find((r) => r.accessCode === String(body.code).trim());
    if (!room) return sendJSON(res, 404, { error: 'Zugangscode ungültig. Bitte prüfen Sie die Eingabe.' });
    return sendJSON(res, 200, { roomId: room.id, customerName: room.customerName, companyName: room.companyName, topic: '' });
  }

  const today = new Date().toISOString().slice(0, 10);
  const appointments = readJSON('appointments', []);
  const appt = appointments.find(
    (a) => a.date === today && (a.contactEmail || '').toLowerCase() === body.email.toLowerCase()
  );
  if (!appt) {
    return sendJSON(res, 404, { error: 'Für diese E-Mail-Adresse ist heute kein Termin hinterlegt. Bitte prüfen Sie die Adresse oder kontaktieren Sie uns.' });
  }
  let room = readJSON('meeting-rooms', []).find((r) => r.appointmentId === appt.id);
  if (!room) {
    room = {
      id: crypto.randomUUID(),
      appointmentId: appt.id,
      customerEmail: appt.contactEmail,
      customerName: appt.customerName || appt.companyName || '',
      companyName: appt.companyName || '',
      employeeId: null,
      employeeName: null,
      status: 'offen',
      strokes: [],
      contracts: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    saveRoom(room);
  }
  sendJSON(res, 200, { roomId: room.id, customerName: room.customerName, companyName: room.companyName, topic: appt.topic || '' });
}

function handleMeetingTodayAppointments(req, res) {
  const today = new Date().toISOString().slice(0, 10);
  const appointments = readJSON('appointments', []).filter((a) => a.date === today);
  const rooms = readJSON('meeting-rooms', []);
  sendJSON(res, 200, appointments.map((a) => ({
    id: a.id, time: a.time, customerName: a.customerName, companyName: a.companyName,
    topic: a.topic, hasRoom: rooms.some((r) => r.appointmentId === a.id),
  })));
}

async function handleMeetingJoinStaff(req, res, auth) {
  const body = await readBody(req);
  if (!body || !body.appointmentId) return sendJSON(res, 400, { error: 'Termin erforderlich.' });
  const appointments = readJSON('appointments', []);
  const appt = appointments.find((a) => a.id === body.appointmentId);
  if (!appt) return sendJSON(res, 404, { error: 'Termin nicht gefunden.' });
  let room = readJSON('meeting-rooms', []).find((r) => r.appointmentId === appt.id);
  if (!room) {
    room = {
      id: crypto.randomUUID(),
      appointmentId: appt.id,
      customerEmail: appt.contactEmail || '',
      customerName: appt.customerName || appt.companyName || '',
      companyName: appt.companyName || '',
      employeeId: null,
      employeeName: null,
      status: 'offen',
      strokes: [],
      contracts: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }
  room.employeeId = auth.user.id;
  room.employeeName = auth.user.name;
  room.status = 'aktiv';
  saveRoom(room);
  sendJSON(res, 200, { roomId: room.id, customerName: room.customerName, companyName: room.companyName });
}

function handleMeetingState(req, res, roomId) {
  const room = findRoom(roomId);
  if (!room) return sendJSON(res, 404, { error: 'Beratungsraum nicht gefunden oder bereits beendet.' });
  sendJSON(res, 200, room);
}

async function handleMeetingStroke(req, res, roomId) {
  const room = findRoom(roomId);
  if (!room) return sendJSON(res, 404, { error: 'Beratungsraum nicht gefunden.' });
  const body = await readBody(req);
  if (!body || !Array.isArray(body.points)) return sendJSON(res, 400, { error: 'Ungültige Zeichnung.' });
  room.strokes.push({ points: body.points, color: body.color || '#0f3d3e', width: body.width || 3 });
  room.updatedAt = new Date().toISOString();
  saveRoom(room);
  sendJSON(res, 200, { status: 'ok' });
}

function handleMeetingClear(req, res, roomId) {
  const room = findRoom(roomId);
  if (!room) return sendJSON(res, 404, { error: 'Beratungsraum nicht gefunden.' });
  room.strokes = [];
  room.updatedAt = new Date().toISOString();
  saveRoom(room);
  sendJSON(res, 200, { status: 'ok' });
}

async function handleMeetingAddContract(req, res, roomId) {
  const room = findRoom(roomId);
  if (!room) return sendJSON(res, 404, { error: 'Beratungsraum nicht gefunden.' });
  const body = await readBody(req);
  if (!body || !body.category || !body.provider || body.monthlyCost === undefined) {
    return sendJSON(res, 400, { error: 'Bereich, Anbieter und Kosten erforderlich.' });
  }
  room.contracts.push({ id: crypto.randomUUID(), category: body.category, provider: body.provider, monthlyCost: Number(body.monthlyCost) });
  room.updatedAt = new Date().toISOString();
  saveRoom(room);
  sendJSON(res, 200, room);
}

function handleMeetingRemoveContract(req, res, roomId, contractId) {
  const room = findRoom(roomId);
  if (!room) return sendJSON(res, 404, { error: 'Beratungsraum nicht gefunden.' });
  room.contracts = room.contracts.filter((c) => c.id !== contractId);
  room.updatedAt = new Date().toISOString();
  saveRoom(room);
  sendJSON(res, 200, room);
}

function handleMeetingOffer(req, res, roomId) {
  const room = findRoom(roomId);
  if (!room) return sendJSON(res, 404, { error: 'Beratungsraum nicht gefunden.' });
  const tariffs = readJSON('tariffs', []);
  const byCategory = {};
  room.contracts.forEach((c) => {
    byCategory[c.category] = byCategory[c.category] || { current: 0, providers: [] };
    byCategory[c.category].current += Number(c.monthlyCost);
    byCategory[c.category].providers.push(c.provider);
  });
  const recommendations = Object.entries(byCategory).map(([category, info]) => {
    const cheapest = tariffs.filter((t) => t.category === category).sort((a, b) => a.monthlyCost - b.monthlyCost)[0];
    const monthlySaving = cheapest ? Math.max(0, info.current - cheapest.monthlyCost) : 0;
    return {
      category,
      currentMonthly: Math.round(info.current * 100) / 100,
      suggestedTariff: cheapest || null,
      monthlySaving: Math.round(monthlySaving * 100) / 100,
      savingOver24Months: Math.round(monthlySaving * 24 * 100) / 100,
    };
  });
  const totalCurrentMonthly = room.contracts.reduce((s, c) => s + Number(c.monthlyCost), 0);
  const totalMonthlySaving = recommendations.reduce((s, r) => s + r.monthlySaving, 0);
  sendJSON(res, 200, {
    recommendations,
    totalCurrentMonthly: Math.round(totalCurrentMonthly * 100) / 100,
    totalMonthlySaving: Math.round(totalMonthlySaving * 100) / 100,
    totalSavingOver24Months: Math.round(totalMonthlySaving * 24 * 100) / 100,
  });
}

function handleMeetingEnd(req, res, roomId) {
  const room = findRoom(roomId);
  if (!room) return sendJSON(res, 404, { error: 'Beratungsraum nicht gefunden.' });
  room.status = 'beendet';
  room.updatedAt = new Date().toISOString();
  saveRoom(room);
  sendJSON(res, 200, { status: 'ok' });
}

function generateAccessCode() {
  return String(crypto.randomInt(100000, 1000000));
}

// Admin kann jederzeit einen Beratungsraum eröffnen, auch ohne vorher hinterlegten Termin -
// der Kunde bekommt dafür einen Zugangscode genannt (z. B. am Telefon), statt über eine
// E-Mail-Adresse gefunden zu werden.
async function handleMeetingCreateAdhoc(req, res, auth) {
  const body = await readBody(req);
  const room = {
    id: crypto.randomUUID(),
    appointmentId: null,
    accessCode: generateAccessCode(),
    customerEmail: '',
    customerName: (body && body.customerName) || 'Kunde',
    companyName: (body && body.companyName) || '',
    employeeId: auth.user.id,
    employeeName: auth.user.name,
    status: 'aktiv',
    strokes: [],
    contracts: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  saveRoom(room);
  sendJSON(res, 201, { roomId: room.id, accessCode: room.accessCode });
}

// ---------- Werbebanner (Promotions) ----------

function handleListPromotions(req, res) {
  const promos = readJSON('promotions', []).filter((p) => p.active !== false);
  sendJSON(res, 200, promos);
}

function handleListAllPromotions(req, res) {
  sendJSON(res, 200, readJSON('promotions', []));
}

async function handleCreatePromotion(req, res) {
  const body = await readBody(req);
  if (!body || !body.title) return sendJSON(res, 400, { error: 'Titel erforderlich.' });
  let storedImage = null;
  if (body.image) {
    const base64 = body.image.includes(',') ? body.image.split(',')[1] : body.image;
    const buffer = Buffer.from(base64, 'base64');
    const dir = path.join(UPLOADS_DIR, 'promotions');
    fs.mkdirSync(dir, { recursive: true });
    storedImage = `${crypto.randomUUID()}_${safeFileName(body.imageName || 'bild.jpg')}`;
    fs.writeFileSync(path.join(dir, storedImage), buffer);
  }
  const promos = readJSON('promotions', []);
  const promo = {
    id: crypto.randomUUID(),
    title: body.title,
    text: body.text || '',
    linkUrl: body.linkUrl || '',
    image: storedImage,
    active: true,
    createdAt: new Date().toISOString(),
  };
  promos.push(promo);
  writeJSON('promotions', promos);
  sendJSON(res, 201, promo);
}

async function handleUpdatePromotion(req, res, id) {
  const body = await readBody(req);
  const promos = readJSON('promotions', []);
  const promo = promos.find((p) => p.id === id);
  if (!promo) return sendJSON(res, 404, { error: 'Nicht gefunden.' });
  if (body && typeof body.active === 'boolean') promo.active = body.active;
  if (body && body.title) promo.title = body.title;
  if (body && body.text !== undefined) promo.text = body.text;
  if (body && body.linkUrl !== undefined) promo.linkUrl = body.linkUrl;
  writeJSON('promotions', promos);
  sendJSON(res, 200, promo);
}

function handleDeletePromotion(req, res, id) {
  const promos = readJSON('promotions', []);
  const idx = promos.findIndex((p) => p.id === id);
  if (idx === -1) return sendJSON(res, 404, { error: 'Nicht gefunden.' });
  promos.splice(idx, 1);
  writeJSON('promotions', promos);
  sendJSON(res, 200, { status: 'ok' });
}

function handlePromotionImage(req, res, storedName) {
  const filePath = path.join(UPLOADS_DIR, 'promotions', storedName);
  if (!fs.existsSync(filePath)) return sendJSON(res, 404, { error: 'Nicht gefunden.' });
  res.writeHead(200, { 'Content-Type': 'image/jpeg' });
  fs.createReadStream(filePath).pipe(res);
}

// ---------- Firmendaten ----------

function handleGetCompanyDetails(req, res) {
  sendJSON(res, 200, readJSON('company-details', {}));
}

async function handleUpdateCompanyDetails(req, res) {
  const body = await readBody(req);
  if (!body) return sendJSON(res, 400, { error: 'Keine Daten übergeben.' });
  const allowed = ['name', 'street', 'zipCity', 'phone', 'email', 'taxId', 'commercialRegister', 'managingDirector'];
  const updated = {};
  allowed.forEach((k) => { updated[k] = (body[k] || '').trim(); });
  writeJSON('company-details', updated);
  sendJSON(res, 200, updated);
}

// ---------- Abrechnung / Rechnungslauf ----------

function nextInvoiceNumber() {
  const counter = readJSON('invoice-counter', { next: 1001 });
  const number = counter.next;
  writeJSON('invoice-counter', { next: number + 1 });
  return `RE-${number}`;
}

const ACTIVATION_FEE = 89.0;

function billingOverview(period) {
  const targetPeriod = period || new Date().toISOString().slice(0, 7);
  const users = readJSON('users', []).filter((u) => u.role === 'customer');
  const contracts = readJSON('contracts', []).filter((c) => c.status !== 'gekuendigt');
  const rows = users.map((u) => {
    const plan = PLANS[u.plan];
    const ownContracts = contracts.filter((c) => c.customerId === u.id);
    const serviceFees = ownContracts.filter((c) => c.serviceRequested && !c.serviceFeeBilled).reduce((s, c) => s + Number(c.serviceFeeAmount || 0), 0);
    const activationFees = ownContracts.filter((c) => c.activationFeeAmount && !c.activationFeeBilled).reduce((s, c) => s + Number(c.activationFeeAmount || 0), 0);
    // Individuelle, frei benannte Arbeitsleistungs-Gebühren je gebuchtem Tarif (Einrichtung,
    // Erweiterung, Call-Flow etc.) - unabhängig vom monatlichen Vertragspreis.
    const customFees = [];
    ownContracts.forEach((c) => {
      (c.customServiceFees || []).forEach((f) => {
        if (!f.billed) customFees.push({ contractId: c.id, label: f.label, amount: Number(f.amount) });
      });
    });
    const customFeesTotal = customFees.reduce((s, f) => s + f.amount, 0);

    // Abgerechnet wird die verbindlich gebuchte Vertragsanzahl (contractSlots), nicht die
    // tatsächlich hinterlegte Anzahl. Die WIEDERKEHRENDE Gebühr (Verwaltung + Rundum-Betreuung)
    // wird pro Kalendermonat nur EINMAL berechnet, auch wenn mehrmals im Monat abgerechnet wird -
    // einmalige Posten (Service-/Aktivierungs-/individuelle Gebühren) werden dagegen bei jedem
    // Abrechnungslauf mit erfasst, sobald sie neu angefallen sind.
    const recurringAlreadyBilled = u.lastBilledPeriod === targetPeriod;
    const billedSlots = plan && !plan.isTrial ? (u.contractSlots || ownContracts.length) : 0;
    const managementFee = !recurringAlreadyBilled && plan ? billedSlots * plan.monthlyPerContract : 0;
    const fullServiceFee = !recurringAlreadyBilled && u.fullServiceOptIn ? FULL_SERVICE_MONTHLY_FEE : 0;

    return {
      customerId: u.id,
      name: u.name,
      company: u.company,
      email: u.email,
      plan: u.plan,
      contractCount: ownContracts.length,
      contractSlots: billedSlots,
      recurringAlreadyBilled,
      managementFee: Math.round(managementFee * 100) / 100,
      serviceFees: Math.round(serviceFees * 100) / 100,
      activationFees: Math.round(activationFees * 100) / 100,
      customFees,
      customFeesTotal: Math.round(customFeesTotal * 100) / 100,
      fullServiceFee: Math.round(fullServiceFee * 100) / 100,
      total: Math.round((managementFee + serviceFees + activationFees + customFeesTotal + fullServiceFee) * 100) / 100,
    };
  }).filter((r) => r.total > 0);

  const totals = rows.reduce(
    (acc, r) => ({
      totalRevenue: acc.totalRevenue + r.total,
      totalContracts: acc.totalContracts + r.contractCount,
    }),
    { totalRevenue: 0, totalContracts: 0 }
  );
  return { rows, totals: { totalRevenue: Math.round(totals.totalRevenue * 100) / 100, totalContracts: totals.totalContracts }, period: targetPeriod };
}

function handleBillingOverview(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  sendJSON(res, 200, billingOverview(url.searchParams.get('period')));
}

async function handleRunBillingCycle(req, res) {
  const body = await readBody(req);
  const period = (body && body.period) || new Date().toISOString().slice(0, 7); // YYYY-MM
  const { rows } = billingOverview(period);
  const invoices = readJSON('invoices', []);
  const contracts = readJSON('contracts', []);
  const users = readJSON('users', []);
  const created = [];

  for (const row of rows) {
    if (row.total <= 0) continue;
    const invoiceNumber = nextInvoiceNumber();
    const invoice = {
      id: crypto.randomUUID(),
      invoiceNumber,
      customerId: row.customerId,
      period,
      items: [
        ...(row.managementFee > 0 ? [{ label: `Vertragsmanager-Gebühr (${row.contractSlots} Vertrag/Verträge)`, amount: row.managementFee }] : []),
        ...(row.serviceFees > 0 ? [{ label: 'Service-Pauschale(n)', amount: row.serviceFees }] : []),
        ...(row.activationFees > 0 ? [{ label: 'Aktivierungsgebühr(en) neu gebuchter Verträge', amount: row.activationFees }] : []),
        ...row.customFees.map((f) => ({ label: f.label, amount: f.amount })),
        ...(row.fullServiceFee > 0 ? [{ label: 'Rundum-Betreuung', amount: row.fullServiceFee }] : []),
      ],
      total: row.total,
      // 'entwurf' bis ein Admin sie im Vorschau-Schritt freigibt - erst dann wird versendet.
      status: 'entwurf',
      createdAt: new Date().toISOString(),
      sentAt: null,
    };
    invoices.push(invoice);
    created.push(invoice);

    // Verrechnete Gebühren als abgerechnet markieren, damit sie nicht doppelt berechnet werden.
    // Die wiederkehrende Gebühr (Verwaltung/Rundum-Betreuung) wird für diesen Zeitraum gesperrt,
    // Einmalgebühren werden individuell als abgerechnet markiert.
    contracts.forEach((c) => {
      if (c.customerId === row.customerId) {
        if (c.serviceRequested && !c.serviceFeeBilled) c.serviceFeeBilled = true;
        if (c.activationFeeAmount && !c.activationFeeBilled) c.activationFeeBilled = true;
        (c.customServiceFees || []).forEach((f) => { if (!f.billed) f.billed = true; });
      }
    });
    if (row.managementFee > 0 || row.fullServiceFee > 0) {
      const user = users.find((u) => u.id === row.customerId);
      if (user) user.lastBilledPeriod = period;
    }
  }
  writeJSON('users', users);
  writeJSON('invoices', invoices);
  writeJSON('contracts', contracts);

  sendJSON(res, 200, { created: created.length, invoices: created });
}

async function handleSendInvoice(req, res, id) {
  const invoices = readJSON('invoices', []);
  const invoice = invoices.find((i) => i.id === id);
  if (!invoice) return sendJSON(res, 404, { error: 'Rechnung nicht gefunden.' });
  await sendInvoiceEmail(invoice);
  writeJSON('invoices', invoices);
  sendJSON(res, 200, invoice);
}

async function handleSendAllDraftInvoices(req, res) {
  const invoices = readJSON('invoices', []);
  const drafts = invoices.filter((i) => i.status === 'entwurf');
  let sent = 0;
  for (const inv of drafts) {
    await sendInvoiceEmail(inv);
    sent++;
  }
  writeJSON('invoices', invoices);
  sendJSON(res, 200, { sent });
}

// Zentrale, einzige Stelle für den Rechnungsversand - Text ist über die Dokumentvorlagen
// editierbar, Newsletter-Hinweis wird automatisch ergänzt, wenn der Kunde noch nicht
// abonniert hat.
async function sendInvoiceEmail(invoice) {
  const company = readJSON('company-details', {});
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === invoice.customerId);
  if (!user) return;

  const itemsText = invoice.items.map((i) => `- ${i.label}: ${i.amount.toFixed(2)} EUR`).join('\n');
  const templates = getDocumentTemplates();
  const tpl = templates.invoice || {};
  const vars = {
    name: user.name,
    company: user.company || '',
    period: invoice.period,
    invoiceNumber: invoice.invoiceNumber,
    itemsText,
    total: invoice.total.toFixed(2),
    companyName: company.name || '',
    companyAddress: `${company.street || ''}\n${company.zipCity || ''}`,
  };
  const bodyTemplate = tpl.body ||
    `Hallo {{name}},\n\nanbei Ihre Rechnung für den Zeitraum {{period}}:\n\n` +
    `Rechnungsnummer: {{invoiceNumber}}\n{{itemsText}}\n\nGesamtbetrag: {{total}} EUR\n\n` +
    `Bitte begleichen Sie den Betrag über die Ihnen bekannte Zahlungsart. Die Rechnung als PDF finden Sie auch in Ihrem Kundenaccount.\n\n` +
    `{{companyName}}\n{{companyAddress}}`;
  let text = renderTemplate(bodyTemplate, vars);

  // Newsletter-Hinweis: nur einblenden, wenn der Kunde noch nicht abonniert hat.
  if (!user.newsletterOptIn) {
    text += `\n\n---\nÜbrigens: Mit unserem Newsletter verpassen Sie keine Spartipps und Neuigkeiten mehr. ` +
      `Jederzeit abbestellbar. Anmelden können Sie sich im Kundenportal unter "Einstellungen".`;
  }

  await sendEmail({
    to: user.email,
    subject: renderTemplate(tpl.subject, vars) || `Ihre Rechnung ${invoice.invoiceNumber}`,
    text,
    html: brandedEmailHtml(text),
    attachments: pdfGen.isAvailable()
      ? [{ filename: `${invoice.invoiceNumber}.pdf`, contentBase64: (await pdfGen.generateInvoicePdfBuffer(invoice, user, company))?.toString('base64'), contentType: 'application/pdf' }]
      : undefined,
  });
  invoice.status = 'versendet';
  invoice.sentAt = new Date().toISOString();
}

async function handleInvoicePdf(req, res, id) {
  const invoices = readJSON('invoices', []);
  const invoice = invoices.find((i) => i.id === id);
  if (!invoice) return sendJSON(res, 404, { error: 'Rechnung nicht gefunden.' });
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === invoice.customerId);
  const company = readJSON('company-details', {});

  const buffer = await pdfGen.generateInvoicePdfBuffer(invoice, user, company);
  if (buffer) {
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${invoice.invoiceNumber}.pdf"` });
    return res.end(buffer);
  }
  // Fallback ohne pdf-lib: druckfertiges HTML statt echter PDF-Datei
  const itemsRows = invoice.items.map((i) => `<tr><td>${i.label}</td><td style="text-align:right;">${i.amount.toFixed(2)} €</td></tr>`).join('');
  const html = `<!DOCTYPE html><html lang="de"><head><meta charset="UTF-8"><title>${invoice.invoiceNumber}</title>
    <style>body{font-family:Arial,sans-serif;max-width:700px;margin:40px auto;} table{width:100%;border-collapse:collapse;margin-top:16px;}
    td{padding:8px 0;border-bottom:1px solid #ddd;font-size:13px;} .muted{color:#666;font-size:12px;} @media print{button{display:none;}}</style></head>
    <body>
    <h2>Rechnung ${invoice.invoiceNumber}</h2>
    <p class="muted">Zeitraum: ${invoice.period} · ${new Date(invoice.createdAt).toLocaleDateString('de-DE')}</p>
    <p><strong>${user?.name || ''}</strong>${user?.company ? ' - ' + user.company : ''}<br>${user?.email || ''}</p>
    <table>${itemsRows}<tr><td style="font-weight:700;">Gesamt</td><td style="text-align:right;font-weight:700;">${invoice.total.toFixed(2)} €</td></tr></table>
    <p class="muted" style="margin-top:20px;">Hinweis: Für echte PDF-Dateien "npm install pdf-lib" auf dem Server ausführen. Diese Ansicht kann über den Browser-Druckdialog als PDF gespeichert werden.</p>
    <button onclick="window.print()" style="margin-top:12px;padding:10px 18px;">Als PDF speichern (Drucken)</button>
    </body></html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

async function handleExportAllInvoices(req, res) {
  if (!pdfGen.isAvailable()) {
    return sendJSON(res, 400, { error: 'Sammel-PDF-Export benötigt "pdf-lib" auf dem Server (npm install pdf-lib). Einzelne Rechnungen können Sie trotzdem über "PDF ansehen" öffnen.' });
  }
  const invoices = readJSON('invoices', []);
  const users = readJSON('users', []);
  const company = readJSON('company-details', {});
  const { PDFDocument } = require('pdf-lib');
  const merged = await PDFDocument.create();
  for (const invoice of invoices) {
    const user = users.find((u) => u.id === invoice.customerId);
    const buffer = await pdfGen.generateInvoicePdfBuffer(invoice, user, company);
    if (!buffer) continue;
    const src = await PDFDocument.load(buffer);
    const pages = await merged.copyPages(src, src.getPageIndices());
    pages.forEach((p) => merged.addPage(p));
  }
  const out = Buffer.from(await merged.save());
  res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="alle-rechnungen.pdf"' });
  res.end(out);
}

function handleListInvoices(req, res) {
  const invoices = readJSON('invoices', []);
  const users = readJSON('users', []);
  sendJSON(res, 200, invoices.map((i) => ({ ...i, customerName: (users.find((u) => u.id === i.customerId) || {}).name || 'Unbekannt' })));
}

const FULL_SERVICE_MONTHLY_FEE = 69.86;

async function handleToggleFullService(req, res, auth) {
  const body = await readBody(req);
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === auth.user.id);
  user.fullServiceOptIn = Boolean(body && body.enabled);
  user.fullServiceSince = user.fullServiceOptIn ? new Date().toISOString() : null;
  writeJSON('users', users);
  logAudit(auth.user.id, user.fullServiceOptIn ? 'rundum_betreuung_aktiviert' : 'rundum_betreuung_deaktiviert', {});
  sendJSON(res, 200, { fullServiceOptIn: user.fullServiceOptIn });
}

// ---------- Audit-Protokoll ----------

function logAudit(customerId, action, details) {
  const log = readJSON('audit-log', []);
  log.push({ id: crypto.randomUUID(), customerId, action, details: details || {}, at: new Date().toISOString() });
  writeJSON('audit-log', log);
}

function handleListAuditLog(req, res, customerId) {
  const log = readJSON('audit-log', []).filter((e) => !customerId || e.customerId === customerId);
  sendJSON(res, 200, log.sort((a, b) => new Date(b.at) - new Date(a.at)));
}

// ---------- Support-Kennwort & Admin-Zugriff auf Kundenaccount ----------

async function handleSetSupportPassword(req, res, auth) {
  const body = await readBody(req);
  if (!body || !body.supportPassword || body.supportPassword.length < 4) {
    return sendJSON(res, 400, { error: 'Bitte ein Support-Kennwort mit mindestens 4 Zeichen vergeben.' });
  }
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === auth.user.id);
  user.supportPasswordHash = hashPassword(body.supportPassword);
  writeJSON('users', users);
  sendJSON(res, 200, { status: 'ok' });
}

async function handleAdminImpersonateCustomer(req, res, id, auth) {
  const body = await readBody(req);
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === id && u.role === 'customer');
  if (!user) return sendJSON(res, 404, { error: 'Kunde nicht gefunden.' });
  if (!user.supportPasswordHash) {
    return sendJSON(res, 400, { error: 'Dieser Kunde hat noch kein Support-Kennwort hinterlegt.' });
  }
  if (!body || !body.supportPassword || !verifyPassword(body.supportPassword, user.supportPasswordHash)) {
    return sendJSON(res, 401, { error: 'Support-Kennwort ist falsch.' });
  }
  // Erstellt eine eigene Session mit Kundenrechten - die Admin-Session bleibt in einem anderen Tab unberuehrt.
  const token = createSession(user);
  logLogin(user, req, `Support-Zugriff durch ${auth?.user?.name || 'Mitarbeiter/Admin'}`);
  sendJSON(res, 200, { token, name: user.name, id: user.id });
}

// ---------- Vollmacht ----------

const POA_TEXT =
  'Der Kunde erteilt DocShock hiermit Vollmacht, im Namen des Kunden alle mit der Verwaltung, Optimierung ' +
  'und dem Wechsel seiner bestehenden Verträge (Mobilfunk, Festnetz, Strom, Gas, Leasing, Versicherungen, Software) ' +
  'verbundenen Arbeiten durchzuführen, insbesondere die Kommunikation mit bestehenden Vertragspartnern, Kündigungen, ' +
  'Tarifwechsel und Neuabschlüsse im Rahmen der vom Kunden im Vertragsmanager freigegebenen Aufträge. ' +
  'Die Vollmacht kann jederzeit mit Wirkung für die Zukunft schriftlich widerrufen werden. ' +
  '[ENTWURF - vor Verwendung anwaltlich prüfen lassen, insbesondere Formerfordernisse einzelner Vertragspartner.]';

function handleGetPoaText(req, res) {
  sendJSON(res, 200, { text: POA_TEXT, version: 'v1' });
}

async function handleGrantPoa(req, res, auth) {
  const body = await readBody(req);
  if (!body || !body.signedName || body.signedName.trim().length < 3) {
    return sendJSON(res, 400, { error: 'Bitte vollständigen Namen zur Bestätigung eingeben.' });
  }
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === auth.user.id);
  user.powerOfAttorney = {
    granted: true,
    signedName: body.signedName.trim(),
    textVersion: 'v1',
    grantedAt: new Date().toISOString(),
  };
  writeJSON('users', users);
  logAudit(auth.user.id, 'vollmacht_erteilt', { signedName: body.signedName.trim() });
  sendJSON(res, 200, user.powerOfAttorney);
}

function handlePoaCertificate(req, res, auth) {
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === auth.user.id);
  if (!user.powerOfAttorney || !user.powerOfAttorney.granted) {
    return sendJSON(res, 404, { error: 'Noch keine Vollmacht erteilt.' });
  }
  const html = `<!DOCTYPE html><html lang="de"><head><meta charset="UTF-8"><title>Vollmachtsbestaetigung</title>
    <style>body{font-family:Arial,sans-serif;max-width:700px;margin:40px auto;line-height:1.6;} h1{font-size:20px;}
    .box{border:1px solid #ccc;padding:20px;border-radius:8px;margin-top:20px;} .muted{color:#666;font-size:13px;}</style>
    </head><body>
    <h1>Bestätigung der Vollmachterteilung</h1>
    <p><strong>Kunde:</strong> ${user.name} (${user.company || ''})</p>
    <p><strong>E-Mail:</strong> ${user.email}</p>
    <div class="box">${POA_TEXT}</div>
    <p style="margin-top:20px;"><strong>Bestätigt durch:</strong> ${user.powerOfAttorney.signedName}<br>
    <strong>Zeitpunkt:</strong> ${new Date(user.powerOfAttorney.grantedAt).toLocaleString('de-DE')}<br>
    <strong>Textversion:</strong> ${user.powerOfAttorney.textVersion}</p>
    <p class="muted">Dieses Dokument kann als PDF gespeichert werden (Browser-Druckfunktion). Entwurf, keine Rechtsberatung.</p>
    </body></html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

// ---------- Legitimationsunterlagen ----------

const VERIFICATION_DOC_TYPES = ['ausweis', 'briefbogen', 'gewerbeanmeldung'];

async function handleUploadVerificationDoc(req, res, auth) {
  const body = await readBody(req);
  if (!body || !body.type || !VERIFICATION_DOC_TYPES.includes(body.type) || !body.filename || !body.data) {
    return sendJSON(res, 400, { error: 'Dokumenttyp und Datei erforderlich.' });
  }
  const base64 = body.data.includes(',') ? body.data.split(',')[1] : body.data;
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.length > 10 * 1024 * 1024) return sendJSON(res, 400, { error: 'Datei zu gross (max. 10 MB).' });

  const dir = path.join(UPLOADS_DIR, 'verification', auth.user.id);
  fs.mkdirSync(dir, { recursive: true });
  const storedName = `${body.type}_${Date.now()}_${safeFileName(body.filename)}`;
  fs.writeFileSync(path.join(dir, storedName), buffer);

  const users = readJSON('users', []);
  const user = users.find((u) => u.id === auth.user.id);
  user.verificationDocs = (user.verificationDocs || []).filter((d) => d.type !== body.type);
  user.verificationDocs.push({ type: body.type, filename: body.filename, storedName, uploadedAt: new Date().toISOString() });
  if (user.verificationDocs.length >= VERIFICATION_DOC_TYPES.length) user.verificationStatus = 'eingereicht';
  writeJSON('users', users);
  sendJSON(res, 201, { verificationDocs: user.verificationDocs, verificationStatus: user.verificationStatus });
}

// Nur Admin darf Legitimationsdokumente (Ausweis!) einsehen - besonders sensibel.
function handleDownloadVerificationDoc(req, res, customerId, storedName) {
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === customerId);
  if (!user) return sendJSON(res, 404, { error: 'Nicht gefunden.' });
  const doc = (user.verificationDocs || []).find((d) => d.storedName === storedName);
  if (!doc) return sendJSON(res, 404, { error: 'Datei nicht gefunden.' });
  const filePath = path.join(UPLOADS_DIR, 'verification', customerId, storedName);
  if (!fs.existsSync(filePath)) return sendJSON(res, 404, { error: 'Datei nicht gefunden.' });
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${doc.filename}"` });
  fs.createReadStream(filePath).pipe(res);
}

async function handleAdminSetVerificationStatus(req, res, id) {
  const body = await readBody(req);
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === id && u.role === 'customer');
  if (!user) return sendJSON(res, 404, { error: 'Kunde nicht gefunden.' });
  if (body && typeof body.verificationStatus === 'string') user.verificationStatus = body.verificationStatus;
  writeJSON('users', users);
  sendJSON(res, 200, { verificationStatus: user.verificationStatus });
}

// ---------- Zahlung ----------

function handleBankDetails(req, res, auth) {
  const plan = PLANS[auth.user.plan];
  const setupFee = plan.setupFee !== undefined ? plan.setupFee : plan.setupFeePerContract;
  sendJSON(res, 200, { ...getBankDetails(), reference: auth.user.paymentReference, amount: setupFee, plan: plan.label });
}

async function handleAdminUpdateBankDetails(req, res) {
  const body = await readBody(req);
  if (!body || !body.accountHolder || !body.iban || !body.bic || !body.bankName) {
    return sendJSON(res, 400, { error: 'Bitte alle Felder ausfüllen.' });
  }
  const updated = {
    accountHolder: body.accountHolder.trim(),
    iban: body.iban.trim(),
    bic: body.bic.trim(),
    bankName: body.bankName.trim(),
  };
  writeJSON('bank-details', updated);
  sendJSON(res, 200, updated);
}

async function handleAdminConfirmPayment(req, res, id) {
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === id && u.role === 'customer');
  if (!user) return sendJSON(res, 404, { error: 'Kunde nicht gefunden.' });
  user.subscriptionStatus = 'active';
  writeJSON('users', users);
  await sendEmail({ to: user.email, subject: 'Zahlungseingang bestätigt', text: `Hallo ${user.name},\n\nIhr Zahlungseingang wurde bestätigt. Ihr Vertragsmanager ist jetzt freigeschaltet.` });
  sendJSON(res, 200, { subscriptionStatus: 'active' });
}

async function handleStripeCheckout(req, res, auth) {
  if (!stripe.isConfigured()) {
    return sendJSON(res, 400, { error: 'Stripe ist auf diesem Server noch nicht konfiguriert (STRIPE_SECRET_KEY fehlt).' });
  }
  const plan = PLANS[auth.user.plan];
  const setupFee = plan.setupFee !== undefined ? plan.setupFee : plan.setupFeePerContract;
  try {
    const session = await stripe.createCheckoutSession({
      customerEmail: auth.user.email,
      planLabel: `DocShock Einrichtung – ${plan.label}`,
      amountCents: Math.round(setupFee * 100),
      successUrl: `${req.headers.origin || ''}/customer.html?payment=success`,
      cancelUrl: `${req.headers.origin || ''}/customer.html?payment=cancelled`,
      metadata: { customerId: auth.user.id },
    });
    sendJSON(res, 200, { url: session.url });
  } catch (err) {
    sendJSON(res, 502, { error: err.message });
  }
}

async function handleStripeWebhook(req, res) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const signature = req.headers['stripe-signature'];
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !signature || !stripe.verifyWebhookSignature(raw, signature, secret)) {
    return sendJSON(res, 400, { error: 'Ungültige Webhook-Signatur.' });
  }
  const event = JSON.parse(raw);
  if (event.type === 'checkout.session.completed') {
    const customerId = event.data.object.metadata?.customerId;
    const users = readJSON('users', []);
    const user = users.find((u) => u.id === customerId);
    if (user) {
      user.subscriptionStatus = 'active';
      writeJSON('users', users);
      await sendEmail({ to: user.email, subject: 'Zahlung erfolgreich', text: `Hallo ${user.name},\n\nIhre Zahlung war erfolgreich. Ihr Vertragsmanager ist jetzt freigeschaltet.` });
    }
  }
  sendJSON(res, 200, { received: true });
}

// ---------- Passwort ändern ----------

async function handleChangePassword(req, res, auth) {
  const body = await readBody(req);
  if (!body || !body.currentPassword || !body.newPassword) {
    return sendJSON(res, 400, { error: 'Aktuelles und neues Passwort erforderlich.' });
  }
  if (body.newPassword.length < 8) {
    return sendJSON(res, 400, { error: 'Neues Passwort muss mindestens 8 Zeichen lang sein.' });
  }
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === auth.user.id);
  if (!verifyPassword(body.currentPassword, user.passwordHash)) {
    return sendJSON(res, 401, { error: 'Aktuelles Passwort ist falsch.' });
  }
  user.passwordHash = hashPassword(body.newPassword);
  writeJSON('users', users);
  sendJSON(res, 200, { status: 'ok' });
}

// ---------- Newsletter ----------

async function handleSendNewsletter(req, res) {
  const body = await readBody(req);
  if (!body || !body.subject || !body.message) return sendJSON(res, 400, { error: 'Betreff und Nachricht erforderlich.' });
  const users = readJSON('users', []);
  const recipients = users.filter((u) => u.role === 'customer' && u.newsletterOptIn);
  for (const u of recipients) {
    await sendEmail({
      to: u.email,
      subject: body.subject,
      text: `${body.message}\n\n---\nAbmelden: /api/newsletter/unsubscribe?token=${u.newsletterToken}`,
    });
  }
  sendJSON(res, 200, { sentTo: recipients.length });
}

function handleUnsubscribeNewsletter(req, res, token) {
  const users = readJSON('users', []);
  const user = users.find((u) => u.newsletterToken === token);
  if (!user) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Ungültiger Link.');
  }
  user.newsletterOptIn = false;
  writeJSON('users', users);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<p style="font-family:sans-serif;">Sie wurden erfolgreich vom Newsletter abgemeldet.</p>');
}

async function handleSetNewsletterPreference(req, res, auth) {
  const body = await readBody(req);
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === auth.user.id);
  user.newsletterOptIn = Boolean(body && body.newsletterOptIn);
  writeJSON('users', users);
  sendJSON(res, 200, { newsletterOptIn: user.newsletterOptIn });
}

// ---------- Admin: Tarifverwaltung ----------

async function handleAdminCreateTariff(req, res) {
  const body = await readBody(req);
  if (!body || !body.category || !body.provider || !body.tariffName || body.monthlyCost === undefined) {
    return sendJSON(res, 400, { error: 'Alle Felder erforderlich.' });
  }
  let storedLogo = null;
  if (body.logo) {
    const base64 = body.logo.includes(',') ? body.logo.split(',')[1] : body.logo;
    const buffer = Buffer.from(base64, 'base64');
    const dir = path.join(UPLOADS_DIR, 'tariff-logos');
    fs.mkdirSync(dir, { recursive: true });
    storedLogo = `${crypto.randomUUID()}_${safeFileName(body.logoName || 'logo.jpg')}`;
    fs.writeFileSync(path.join(dir, storedLogo), buffer);
  }
  const tariffs = readJSON('tariffs', []);
  const tariff = {
    id: crypto.randomUUID(),
    category: body.category,
    provider: body.provider,
    tariffName: body.tariffName,
    monthlyCost: Number(body.monthlyCost),
    term: Number(body.term || 0),
    logo: storedLogo,
    dataVolumeGb: body.dataVolumeGb !== undefined ? Number(body.dataVolumeGb) : undefined,
    softwareType: body.softwareType || undefined,
    // Individuelle, einmalige Gebühren für die eigene Arbeitsleistung bei Buchung dieses
    // Tarifs (z. B. Einrichtung, Erweiterung, Call-Flow-Einrichtung) - NICHT der monatliche
    // Preis, den der Kunde für den Vertrag selbst zahlt, sondern zusätzliche Posten, die bei
    // der nächsten Abrechnung mit abgerechnet werden. Frei benennbar, bis zu 3 Stück.
    serviceFees: Array.isArray(body.serviceFees)
      ? body.serviceFees.filter((f) => f && f.label && f.amount !== undefined).slice(0, 3).map((f) => ({ label: String(f.label), amount: Number(f.amount) }))
      : [],
  };
  tariffs.push(tariff);
  writeJSON('tariffs', tariffs);
  sendJSON(res, 201, tariff);
}

function handleTariffLogo(req, res, storedName) {
  const filePath = path.join(UPLOADS_DIR, 'tariff-logos', storedName);
  if (!fs.existsSync(filePath)) return sendJSON(res, 404, { error: 'Nicht gefunden.' });
  res.writeHead(200, { 'Content-Type': 'image/jpeg' });
  fs.createReadStream(filePath).pipe(res);
}

async function handleAdminUpdateTariff(req, res, id) {
  const body = await readBody(req);
  const tariffs = readJSON('tariffs', []);
  const tariff = tariffs.find((t) => t.id === id);
  if (!tariff) return sendJSON(res, 404, { error: 'Tarif nicht gefunden.' });
  ['category', 'provider', 'tariffName'].forEach((k) => { if (body && body[k] !== undefined) tariff[k] = body[k]; });
  if (body && body.monthlyCost !== undefined) tariff.monthlyCost = Number(body.monthlyCost);
  if (body && body.term !== undefined) tariff.term = Number(body.term);
  writeJSON('tariffs', tariffs);
  sendJSON(res, 200, tariff);
}

function handleAdminDeleteTariff(req, res, id) {
  const tariffs = readJSON('tariffs', []);
  const idx = tariffs.findIndex((t) => t.id === id);
  if (idx === -1) return sendJSON(res, 404, { error: 'Tarif nicht gefunden.' });
  tariffs.splice(idx, 1);
  writeJSON('tariffs', tariffs);
  sendJSON(res, 200, { status: 'ok' });
}

async function buildCustomerDocumentHtml(customerId, body) {
  const users = readJSON('users', []);
  const user = users.find((u) => u.id === customerId && u.role === 'customer');
  if (!user) return null;
  const contracts = readJSON('contracts', []).filter((c) => c.customerId === customerId && c.status !== 'gekuendigt');
  const total = contracts.reduce((s, c) => s + Number(c.monthlyCost || 0), 0);

  const rows = contracts.map((c) => `
    <tr>
      <td>${CATEGORY_LABELS[c.category] || c.category}</td>
      <td>${c.provider}</td>
      <td>${c.tariffName || '–'}</td>
      <td style="text-align:right;">${Number(c.monthlyCost).toFixed(2)} €</td>
      <td>${c.status}</td>
    </tr>`).join('');

  // Cross-Selling: Kategorien, die der Kunde noch NICHT hat, mit dem günstigsten verfügbaren Tarif vorschlagen
  const ownedCategories = new Set(contracts.map((c) => c.category));
  const tariffs = readJSON('tariffs', []);
  const suggestions = Object.keys(CATEGORY_LABELS)
    .filter((cat) => !ownedCategories.has(cat))
    .map((cat) => tariffs.filter((t) => t.category === cat).sort((a, b) => a.monthlyCost - b.monthlyCost)[0])
    .filter(Boolean)
    .slice(0, 3);
  const suggestionsHtml = suggestions.length ? `
    <div style="margin-top:28px; background:#f7f8f6; border-radius:12px; padding:18px 20px;">
      <h3 style="font-size:15px; color:#0f3d3e; margin:0 0 10px;">Das könnte Sie auch interessieren</h3>
      <ul style="margin:0; padding-left:18px; font-size:13px;">
        ${suggestions.map((s) => `<li>${CATEGORY_LABELS[s.category]}: ${s.provider} – ${s.tariffName} ab ${Number(s.monthlyCost).toFixed(2)} €/Monat</li>`).join('')}
      </ul>
      <p class="muted" style="margin-top:10px;">Interesse? Einfach im Vertragsmanager unter "Neuen Vertrag buchen" direkt anfragen.</p>
    </div>` : '';

  const messageHtml = body.message ? `<div style="margin:20px 0; padding:16px 18px; border-left:3px solid #d9a441; background:#fdf8ee;">${String(body.message).replace(/\n/g, '<br>')}</div>` : '';
  const imagesHtml = (body.images || [])
    .map((img) => `<img src="${img.data}" alt="" style="max-width:100%; border-radius:8px; margin:12px 0;">`)
    .join('');

  const html = `<!DOCTYPE html><html lang="de"><head><meta charset="UTF-8"><title>Vertragsübersicht ${user.name}</title>
    <style>
      body { font-family: Arial, sans-serif; max-width: 760px; margin: 40px auto; color: #16211f; line-height: 1.5; }
      .header { display: flex; align-items: center; gap: 16px; border-bottom: 3px solid #0f3d3e; padding-bottom: 16px; margin-bottom: 24px; }
      .header img { width: 64px; height: 64px; border-radius: 12px; object-fit: cover; }
      .header h1 { font-size: 20px; margin: 0; color: #0f3d3e; }
      table { width: 100%; border-collapse: collapse; margin-top: 12px; }
      th, td { text-align: left; padding: 8px 10px; font-size: 13px; border-bottom: 1px solid #dde3df; }
      th { background: #f7f8f6; }
      .total-row td { font-weight: 700; border-top: 2px solid #0f3d3e; }
      .muted { color: #5b6a63; font-size: 12px; }
      @media print { button { display: none; } }
    </style></head><body>
    <div class="header">
      <img src="/assets/logo.jpeg" alt="DocShock">
      <div><h1>Vertragsübersicht</h1><p class="muted">Erstellt am ${new Date().toLocaleDateString('de-DE')}</p></div>
    </div>
    <p><strong>Kunde:</strong> ${user.name}${user.company ? ' — ' + user.company : ''}<br>
    <strong>E-Mail:</strong> ${user.email}</p>
    ${messageHtml}
    ${imagesHtml}
    <table>
      <thead><tr><th>Bereich</th><th>Anbieter</th><th>Tarif</th><th>Kosten/Monat</th><th>Status</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5">Keine aktiven Verträge hinterlegt.</td></tr>'}</tbody>
      <tfoot><tr class="total-row"><td colspan="3">Gesamt</td><td style="text-align:right;">${total.toFixed(2)} €/Monat</td><td></td></tr></tfoot>
    </table>
    ${suggestionsHtml}
    <p class="muted" style="margin-top:24px;">Dieses Dokument dient der Übersicht und ersetzt keine Vertragsunterlagen der jeweiligen Anbieter.</p>
    <button onclick="window.print()" style="margin-top:16px;padding:10px 18px;">Als PDF speichern (Drucken)</button>
    </body></html>`;
  return { html, user };
}

async function handleCustomerDocument(req, res, customerId) {
  const body = (req.method === 'POST') ? await readBody(req) : {};
  const result = await buildCustomerDocumentHtml(customerId, body || {});
  if (!result) return sendJSON(res, 404, { error: 'Kunde nicht gefunden.' });
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(result.html);
}

async function handleSendCustomerDocumentEmail(req, res, customerId) {
  const body = await readBody(req);
  const result = await buildCustomerDocumentHtml(customerId, body || {});
  if (!result) return sendJSON(res, 404, { error: 'Kunde nicht gefunden.' });
  await sendEmail({
    to: result.user.email,
    subject: (body && body.subject) || 'Ihr persönliches Angebot von DocShock',
    text: 'Ihr persönliches Angebot - bitte öffnen Sie diese E-Mail in einem HTML-fähigen Programm, um alle Details zu sehen.',
    html: result.html,
  });
  logAudit(customerId, 'angebot_versendet', {});
  sendJSON(res, 200, { status: 'ok' });
}

// ---------- Router ----------

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const p = url.pathname;
    const method = req.method;

    // Oeffentliche Endpunkte
    if (method === 'POST' && p === '/api/requests') return handleCreateRequest(req, res);
    if (method === 'POST' && p === '/api/login') return handleLogin(req, res);
    if (method === 'POST' && p === '/api/login/verify') return handleLoginVerify(req, res);
    if (method === 'POST' && p === '/api/login/resend-code') return handleLoginResendCode(req, res);
    if (method === 'POST' && p === '/api/customer/register') return handleCustomerRegister(req, res);
    if (method === 'GET' && p === '/api/tariffs') return handleListTariffs(req, res);
    if (method === 'GET' && p === '/api/promotions') return handleListPromotions(req, res);
    if (method === 'GET' && p === '/api/payment-status') return sendJSON(res, 200, { cardPaymentAvailable: stripe.isConfigured() });
    if (method === 'GET' && p === '/api/site-content') return handleGetSiteContent(req, res);
    if (method === 'GET' && p === '/api/legal-texts') return handleGetLegalTexts(req, res);
    if (method === 'POST' && p === '/api/meeting/join-customer') return handleMeetingJoinCustomer(req, res);
    const meetingStateMatch = p.match(/^\/api\/meeting\/([^/]+)\/state$/);
    if (method === 'GET' && meetingStateMatch) return handleMeetingState(req, res, meetingStateMatch[1]);
    const meetingStrokeMatch = p.match(/^\/api\/meeting\/([^/]+)\/stroke$/);
    if (method === 'POST' && meetingStrokeMatch) return handleMeetingStroke(req, res, meetingStrokeMatch[1]);
    const meetingClearMatch = p.match(/^\/api\/meeting\/([^/]+)\/clear$/);
    if (method === 'POST' && meetingClearMatch) return handleMeetingClear(req, res, meetingClearMatch[1]);
    const meetingContractsMatch = p.match(/^\/api\/meeting\/([^/]+)\/contracts$/);
    if (method === 'POST' && meetingContractsMatch) return handleMeetingAddContract(req, res, meetingContractsMatch[1]);
    const meetingContractDelMatch = p.match(/^\/api\/meeting\/([^/]+)\/contracts\/([^/]+)$/);
    if (method === 'DELETE' && meetingContractDelMatch) return handleMeetingRemoveContract(req, res, meetingContractDelMatch[1], meetingContractDelMatch[2]);
    const meetingOfferMatch = p.match(/^\/api\/meeting\/([^/]+)\/offer$/);
    if (method === 'GET' && meetingOfferMatch) return handleMeetingOffer(req, res, meetingOfferMatch[1]);
    const meetingEndMatch = p.match(/^\/api\/meeting\/([^/]+)\/end$/);
    if (method === 'POST' && meetingEndMatch) return handleMeetingEnd(req, res, meetingEndMatch[1]);
    const siteImageMatch = p.match(/^\/api\/site-content\/image\/([^/]+)$/);
    if (method === 'GET' && siteImageMatch) return handleSiteContentImage(req, res, siteImageMatch[1]);
    if (method === 'GET' && p === '/api/poa-text') return handleGetPoaText(req, res);
    const promoImageMatch = p.match(/^\/api\/promotions\/image\/([^/]+)$/);
    if (method === 'GET' && promoImageMatch) return handlePromotionImage(req, res, promoImageMatch[1]);
    const tariffLogoMatch = p.match(/^\/api\/tariffs\/logo\/([^/]+)$/);
    if (method === 'GET' && tariffLogoMatch) return handleTariffLogo(req, res, tariffLogoMatch[1]);
    if (method === 'POST' && p === '/api/webhooks/stripe') return handleStripeWebhook(req, res);
    if (method === 'GET' && p === '/api/newsletter/unsubscribe') return handleUnsubscribeNewsletter(req, res, url.searchParams.get('token'));

    // Alles unter /api/* ausser den obigen erfordert Login
    if (p.startsWith('/api/')) {
      const auth = getAuthUser(req);
      if (!auth) return sendJSON(res, 401, { error: 'Nicht angemeldet.' });

      if (method === 'POST' && p === '/api/logout') return handleLogout(req, res, auth);
      if (method === 'GET' && p === '/api/me') return handleMe(req, res, auth);
      if (method === 'POST' && p === '/api/me/password') return handleChangePassword(req, res, auth);
      if (method === 'GET' && p === '/api/requests') {
        if (!requireRole(auth, ['admin', 'employee']) || (auth.user.role === 'employee' && !hasPermission(auth, 'requests'))) {
          return sendJSON(res, 403, { error: 'Keine Berechtigung für Anfragen.' });
        }
        return handleListRequests(req, res, auth);
      }

      const reqMatch = p.match(/^\/api\/requests\/([^/]+)$/);
      if (method === 'PATCH' && reqMatch) return handleUpdateRequest(req, res, auth, reqMatch[1]);

      const fileMatch = p.match(/^\/api\/requests\/([^/]+)\/files\/([^/]+)$/);
      if (method === 'GET' && fileMatch) return handleDownloadFile(req, res, auth, fileMatch[1], fileMatch[2]);

      // ---- Vertragsdokumente: Kunde (Eigentuemer) oder Admin/Mitarbeiter ----
      const contractDocUpload = p.match(/^\/api\/contracts\/([^/]+)\/documents$/);
      if (method === 'POST' && contractDocUpload) return handleUploadContractDocument(req, res, auth, contractDocUpload[1]);
      const contractDocDownload = p.match(/^\/api\/contracts\/([^/]+)\/documents\/([^/]+)$/);
      if (method === 'GET' && contractDocDownload) return handleDownloadContractDocument(req, res, auth, contractDocDownload[1], contractDocDownload[2]);

      // ---- Tickets: Antworten koennen sowohl Kunde (eigenes Ticket) als auch Team ----
      const ticketReplyMatch = p.match(/^\/api\/tickets\/([^/]+)\/messages$/);
      if (method === 'POST' && ticketReplyMatch) return handleReplyTicket(req, res, auth, ticketReplyMatch[1]);

      // ---- Kundenbereich: Rolle "customer" erforderlich ----
      if (p.startsWith('/api/customer/')) {
        if (auth.user.role !== 'customer') return sendJSON(res, 403, { error: 'Nur für Kundenkonten.' });

        // Diese Endpunkte sind Teil des Onboardings selbst und daher IMMER erreichbar,
        // auch bevor Zahlung/Vollmacht/Legitimation abgeschlossen sind:
        if (method === 'POST' && p === '/api/customer/poa') return handleGrantPoa(req, res, auth);
        if (method === 'GET' && p === '/api/customer/poa/certificate') return handlePoaCertificate(req, res, auth);
        if (method === 'POST' && p === '/api/customer/verification-docs') return handleUploadVerificationDoc(req, res, auth);
        if (method === 'GET' && p === '/api/customer/payment/bank-details') return handleBankDetails(req, res, auth);
        if (method === 'POST' && p === '/api/customer/payment/stripe/checkout') return handleStripeCheckout(req, res, auth);
        if (method === 'POST' && p === '/api/customer/newsletter') return handleSetNewsletterPreference(req, res, auth);
        if (method === 'POST' && p === '/api/customer/sepa-mandate') return handleGrantSepaMandate(req, res, auth);
        if (method === 'POST' && p === '/api/customer/support-password') return handleSetSupportPassword(req, res, auth);
        if (method === 'POST' && p === '/api/customer/full-service') return handleToggleFullService(req, res, auth);
        if (method === 'POST' && p === '/api/customer/upgrade-plan') return handleUpgradePlan(req, res, auth);
        if (method === 'POST' && p === '/api/customer/import-meeting-contracts') return handleImportMeetingContracts(req, res, auth);
        if (method === 'POST' && p === '/api/customer/increase-slots') return handleIncreaseContractSlots(req, res, auth);

        // Der Kunde hat sofortigen Zugriff auf den Vertragsmanager, sobald er registriert ist -
        // Zahlung/Vollmacht/Legitimation sind Empfehlungen, keine Zugangssperre mehr (siehe onboarding-Feld in /api/me).
        if (method === 'GET' && p === '/api/customer/contracts') return handleListMyContracts(req, res, auth);
        if (method === 'POST' && p === '/api/customer/contracts') return handleCreateMyContract(req, res, auth);
        const myContractMatch = p.match(/^\/api\/customer\/contracts\/([^/]+)$/);
        if (method === 'PATCH' && myContractMatch) return handleUpdateMyContract(req, res, auth, myContractMatch[1]);
        const serviceFeeMatch = p.match(/^\/api\/customer\/contracts\/([^/]+)\/service-request$/);
        if (method === 'POST' && serviceFeeMatch) return handleRequestServiceFee(req, res, auth, serviceFeeMatch[1]);
        if (method === 'POST' && p === '/api/customer/book') return handleBookTariff(req, res, auth);
        if (method === 'GET' && p === '/api/customer/analysis') return handleAnalysis(req, res, auth);
        if (method === 'GET' && p === '/api/customer/tickets') return handleListMyTickets(req, res, auth);
        if (method === 'POST' && p === '/api/customer/tickets') return handleCreateTicket(req, res, auth);
        if (method === 'GET' && p === '/api/customer/appointments') return handleListMyAppointments(req, res, auth);
        if (method === 'POST' && p === '/api/customer/appointments') return handleCreateAppointment(req, res, auth);
        if (method === 'GET' && p === '/api/customer/invoices') {
          const invoices = readJSON('invoices', []).filter((i) => i.customerId === auth.user.id && i.status === 'versendet');
          return sendJSON(res, 200, invoices);
        }
        const myInvoicePdfMatch = p.match(/^\/api\/customer\/invoices\/([^/]+)\/pdf$/);
        if (method === 'GET' && myInvoicePdfMatch) {
          const invoices = readJSON('invoices', []);
          const invoice = invoices.find((i) => i.id === myInvoicePdfMatch[1] && i.customerId === auth.user.id);
          if (!invoice) return sendJSON(res, 404, { error: 'Rechnung nicht gefunden.' });
          return handleInvoicePdf(req, res, invoice.id);
        }

        return sendJSON(res, 404, { error: 'Unbekannter Endpunkt.' });
      }

      // Ab hier: nur Admin ("wir als Admins brauchen alle Rechte") + einige gemeinsam mit Mitarbeitern
      if (requireRole(auth, ['admin', 'employee'])) {
        if (method === 'GET' && p === '/api/staff/tickets') {
          if (!hasPermission(auth, 'tickets')) return sendJSON(res, 403, { error: 'Keine Berechtigung für Tickets.' });
          return handleListAllTickets(req, res);
        }
        if (method === 'GET' && p === '/api/staff/appointments') {
          if (!hasPermission(auth, 'appointments')) return sendJSON(res, 403, { error: 'Keine Berechtigung für Termine.' });
          return handleListAllAppointments(req, res);
        }
        if (method === 'GET' && p === '/api/staff/appointments/upcoming') return handleUpcomingAppointments(req, res, auth);
        if (method === 'POST' && p === '/api/staff/appointments/prospect') {
          if (!hasPermission(auth, 'prospects')) return sendJSON(res, 403, { error: 'Keine Berechtigung, Interessenten anzulegen.' });
          return handleCreateProspectAppointment(req, res, auth);
        }
        if (method === 'GET' && p === '/api/staff/meeting/today-appointments') {
          if (!hasPermission(auth, 'appointments')) return sendJSON(res, 403, { error: 'Keine Berechtigung für Termine.' });
          return handleMeetingTodayAppointments(req, res);
        }
        if (method === 'POST' && p === '/api/staff/meeting/join') {
          if (!hasPermission(auth, 'appointments')) return sendJSON(res, 403, { error: 'Keine Berechtigung für Termine.' });
          return handleMeetingJoinStaff(req, res, auth);
        }
        if (method === 'POST' && p === '/api/staff/meeting/create-adhoc') {
          if (auth.user.role !== 'admin') return sendJSON(res, 403, { error: 'Nur Administratoren können jederzeit einen Beratungsraum eröffnen.' });
          return handleMeetingCreateAdhoc(req, res, auth);
        }
        const impersonateMatch = p.match(/^\/api\/staff\/customers\/([^/]+)\/impersonate$/);
        if (method === 'POST' && impersonateMatch) {
          if (!hasPermission(auth, 'support')) return sendJSON(res, 403, { error: 'Keine Berechtigung für Support-Zugriff.' });
          return handleAdminImpersonateCustomer(req, res, impersonateMatch[1], auth);
        }
        // Mitarbeiter mit "contracts"-Berechtigung duerfen Verträge lesend einsehen (kein Anlegen/Aendern).
        if (method === 'GET' && p === '/api/admin/contracts' && auth.user.role === 'employee') {
          if (!hasPermission(auth, 'contracts')) return sendJSON(res, 403, { error: 'Keine Berechtigung für Verträge.' });
          return handleListAllContracts(req, res);
        }
        // Mitarbeiter mit "customers"-Berechtigung sehen nur Name/Firma/E-Mail - NIE Zahlungs-/Bankdaten.
        if (method === 'GET' && p === '/api/admin/customers' && auth.user.role === 'employee') {
          if (!hasPermission(auth, 'customers') && !hasPermission(auth, 'support')) return sendJSON(res, 403, { error: 'Keine Berechtigung für Kundendaten.' });
          const users = readJSON('users', []);
          return sendJSON(res, 200, users.filter((u) => u.role === 'customer').map(redactCustomerForEmployee));
        }
      }

      if (!requireRole(auth, ['admin'])) return sendJSON(res, 403, { error: 'Nur für Administratoren.' });

      if (method === 'GET' && p === '/api/admin/employees') return handleListEmployees(req, res);
      if (method === 'POST' && p === '/api/admin/employees') return handleCreateEmployee(req, res);
      const empMatch = p.match(/^\/api\/admin\/employees\/([^/]+)$/);
      if (method === 'PATCH' && empMatch) return handleUpdateEmployee(req, res, empMatch[1]);
      if (method === 'DELETE' && empMatch) return handleDeleteEmployee(req, res, empMatch[1]);
      if (method === 'GET' && p === '/api/admin/export.csv') return handleExportCsv(req, res);
      if (method === 'GET' && p === '/api/admin/customers') return handleListCustomers(req, res);
      if (method === 'GET' && p === '/api/admin/contracts') return handleListAllContracts(req, res);
      if (method === 'POST' && p === '/api/admin/contracts') return handleAdminCreateContract(req, res);
      const adminContractMatch = p.match(/^\/api\/admin\/contracts\/([^/]+)$/);
      if (method === 'PATCH' && adminContractMatch) return handleAdminUpdateContract(req, res, adminContractMatch[1]);
      const ticketStatusMatch = p.match(/^\/api\/admin\/tickets\/([^/]+)$/);
      if (method === 'PATCH' && ticketStatusMatch) return handleUpdateTicketStatus(req, res, ticketStatusMatch[1]);
      const apptStatusMatch = p.match(/^\/api\/admin\/appointments\/([^/]+)$/);
      if (method === 'PATCH' && apptStatusMatch) return handleUpdateAppointment(req, res, apptStatusMatch[1]);

      const confirmPaymentMatch = p.match(/^\/api\/admin\/customers\/([^/]+)\/confirm-payment$/);
      if (method === 'POST' && confirmPaymentMatch) return handleAdminConfirmPayment(req, res, confirmPaymentMatch[1]);
      const verificationStatusMatch = p.match(/^\/api\/admin\/customers\/([^/]+)\/verification-status$/);
      if (method === 'PATCH' && verificationStatusMatch) return handleAdminSetVerificationStatus(req, res, verificationStatusMatch[1]);
      const verificationDocMatch = p.match(/^\/api\/admin\/customers\/([^/]+)\/verification-docs\/([^/]+)$/);
      if (method === 'GET' && verificationDocMatch) return handleDownloadVerificationDoc(req, res, verificationDocMatch[1], verificationDocMatch[2]);
      const customerDocMatch = p.match(/^\/api\/admin\/customers\/([^/]+)\/document$/);
      if ((method === 'GET' || method === 'POST') && customerDocMatch) return handleCustomerDocument(req, res, customerDocMatch[1]);
      const sendDocMatch = p.match(/^\/api\/admin\/customers\/([^/]+)\/document\/send$/);
      if (method === 'POST' && sendDocMatch) return handleSendCustomerDocumentEmail(req, res, sendDocMatch[1]);

      if (method === 'POST' && p === '/api/admin/tariffs') return handleAdminCreateTariff(req, res);
      const tariffMatch = p.match(/^\/api\/admin\/tariffs\/([^/]+)$/);
      if (method === 'PATCH' && tariffMatch) return handleAdminUpdateTariff(req, res, tariffMatch[1]);
      if (method === 'DELETE' && tariffMatch) return handleAdminDeleteTariff(req, res, tariffMatch[1]);

      if (method === 'POST' && p === '/api/admin/newsletter') return handleSendNewsletter(req, res);

      if (method === 'GET' && p === '/api/admin/bank-details') return sendJSON(res, 200, getBankDetails());
      if (method === 'PUT' && p === '/api/admin/bank-details') return handleAdminUpdateBankDetails(req, res);
      if (method === 'GET' && p === '/api/admin/mail-settings') return handleMailStatus(req, res);
      if (method === 'PUT' && p === '/api/admin/mail-settings') return handleAdminUpdateMailSettings(req, res);
      if (method === 'PUT' && p === '/api/admin/smtp-settings') return handleSaveSmtpSettings(req, res);
      if (method === 'POST' && p === '/api/admin/smtp-settings/test') return handleTestSmtpEmail(req, res);
      if (method === 'GET' && p === '/api/admin/company-details') return handleGetCompanyDetails(req, res);
      if (method === 'PUT' && p === '/api/admin/company-details') return handleUpdateCompanyDetails(req, res);
      if (method === 'PUT' && p === '/api/admin/site-content') return handleUpdateSiteContent(req, res);
      if (method === 'PUT' && p === '/api/admin/legal-texts') return handleUpdateLegalTexts(req, res);
      if (method === 'GET' && p === '/api/admin/document-templates') return handleGetDocumentTemplates(req, res);
      if (method === 'PUT' && p === '/api/admin/document-templates') return handleUpdateDocumentTemplates(req, res);
      if (method === 'GET' && p === '/api/admin/backups') return handleListBackups(req, res);
      if (method === 'POST' && p === '/api/admin/backups/run') return handleRunBackupNow(req, res);
      const backupDownloadMatch = p.match(/^\/api\/admin\/backups\/([^/]+)\/download$/);
      if (method === 'GET' && backupDownloadMatch) return handleDownloadBackup(req, res, backupDownloadMatch[1]);
      const orderConfirmMatch = p.match(/^\/api\/admin\/contracts\/([^/]+)\/send-order-confirmation$/);
      if (method === 'POST' && orderConfirmMatch) return handleSendOrderConfirmation(req, res, orderConfirmMatch[1]);
      if (method === 'GET' && p === '/api/admin/billing-overview') return handleBillingOverview(req, res);
      if (method === 'POST' && p === '/api/admin/billing-run') return handleRunBillingCycle(req, res);
      if (method === 'GET' && p === '/api/admin/invoices') return handleListInvoices(req, res);
      const sendInvoiceMatch = p.match(/^\/api\/admin\/invoices\/([^/]+)\/send$/);
      if (method === 'POST' && sendInvoiceMatch) return handleSendInvoice(req, res, sendInvoiceMatch[1]);
      if (method === 'POST' && p === '/api/admin/invoices/send-all-drafts') return handleSendAllDraftInvoices(req, res);
      const invoicePdfMatch = p.match(/^\/api\/admin\/invoices\/([^/]+)\/pdf$/);
      if (method === 'GET' && invoicePdfMatch) return handleInvoicePdf(req, res, invoicePdfMatch[1]);
      if (method === 'GET' && p === '/api/admin/invoices/export-all') return handleExportAllInvoices(req, res);
      if (method === 'GET' && p === '/api/admin/audit-log') return handleListAuditLog(req, res, null);
      if (method === 'GET' && p === '/api/admin/login-log') return handleListLoginLog(req, res);
      const auditByCustomerMatch = p.match(/^\/api\/admin\/customers\/([^/]+)\/audit-log$/);
      if (method === 'GET' && auditByCustomerMatch) return handleListAuditLog(req, res, auditByCustomerMatch[1]);

      if (method === 'GET' && p === '/api/admin/promotions') return handleListAllPromotions(req, res);
      if (method === 'POST' && p === '/api/admin/promotions') return handleCreatePromotion(req, res);
      const promoMatch = p.match(/^\/api\/admin\/promotions\/([^/]+)$/);
      if (method === 'PATCH' && promoMatch) return handleUpdatePromotion(req, res, promoMatch[1]);
      if (method === 'DELETE' && promoMatch) return handleDeletePromotion(req, res, promoMatch[1]);

      return sendJSON(res, 404, { error: 'Unbekannter Endpunkt.' });
    }

    // Statische Frontend-Dateien
    if (method === 'GET') return serveStatic(req, res, p);

    sendJSON(res, 404, { error: 'Nicht gefunden.' });
  } catch (err) {
    const status = err.status || 500;
    sendJSON(res, status, { error: err.message || 'Interner Fehler.' });
  }
});

// ---------- Terminerinnerung (30 Minuten vorher) ----------

async function checkAppointmentReminders() {
  const appointments = readJSON('appointments', []);
  const now = Date.now();
  let changed = false;
  for (const appt of appointments) {
    if (appt.reminderSent || appt.status === 'abgesagt') continue;
    const apptTime = new Date(`${appt.date}T${appt.time}:00`).getTime();
    if (Number.isNaN(apptTime)) continue;
    const minutesUntil = (apptTime - now) / 60000;
    // Erinnerung wird ausgeloest, sobald der Termin in <= 30 Minuten stattfindet (und noch nicht vorbei ist)
    if (minutesUntil <= 30 && minutesUntil > -5) {
      appt.reminderSent = true;
      changed = true;
      const users = readJSON('users', []);
      const recipients = [];
      if (appt.createdBy) {
        const emp = users.find((u) => u.id === appt.createdBy);
        if (emp) recipients.push(emp);
      }
      users.filter((u) => u.role === 'admin').forEach((a) => recipients.push(a));
      const meetingLink = `${process.env.PUBLIC_URL || ''}/termin.html`;
      const text =
        `Erinnerung: In ca. 30 Minuten (${appt.time} Uhr) findet ein Beratungstermin statt.\n\n` +
        `Kunde/Firma: ${appt.customerName || ''}${appt.companyName ? ' (' + appt.companyName + ')' : ''}\n` +
        `Thema: ${appt.topic || '–'}\n\n` +
        `Zum Beratungsraum: ${meetingLink} (dort einloggen und den Termin aus der Liste öffnen).`;
      const seen = new Set();
      for (const r of recipients) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        await sendEmail({ to: r.email, subject: `Erinnerung: Termin um ${appt.time} Uhr`, text, html: brandedEmailHtml(text) });
      }
    }
  }
  if (changed) writeJSON('appointments', appointments);
}

// Liefert alle Termine, die in den naechsten 30 Minuten stattfinden - fuer die
// Hinweis-Anzeige direkt in der Admin-Oberflaeche (zusaetzlich zur E-Mail).
function handleUpcomingAppointments(req, res, auth) {
  const appointments = readJSON('appointments', []);
  const now = Date.now();
  const upcoming = appointments.filter((appt) => {
    if (appt.status === 'abgesagt') return false;
    const apptTime = new Date(`${appt.date}T${appt.time}:00`).getTime();
    if (Number.isNaN(apptTime)) return false;
    const minutesUntil = (apptTime - now) / 60000;
    if (minutesUntil > 30 || minutesUntil < -5) return false;
    // Mitarbeiter sehen nur ihre eigenen anstehenden Termine, Admin sieht alle.
    if (auth.user.role === 'employee' && appt.createdBy !== auth.user.id) return false;
    return true;
  });
  sendJSON(res, 200, upcoming.map((a) => ({
    id: a.id, time: a.time, customerName: a.customerName, companyName: a.companyName, topic: a.topic,
  })));
}

server.listen(PORT, () => {
  console.log(`Server laeuft auf http://localhost:${PORT}`);
  console.log(`Kunden-Formular: http://localhost:${PORT}/`);
  console.log(`Admin-Bereich:   http://localhost:${PORT}/admin.html`);
  backup.startAutoBackup(15); // alle 15 Minuten automatisch sichern
  backup.backupOnShutdown(); // zusätzlich einmal beim geordneten Beenden (Ctrl+C)
  console.log('Automatische Datensicherung aktiv (alle 15 Minuten, Ordner "backups/").');
  setInterval(() => { checkAppointmentReminders().catch((err) => console.error('Terminerinnerung fehlgeschlagen:', err.message)); }, 60 * 1000);
  console.log('Terminerinnerungen aktiv (Prüfung jede Minute, Versand 30 Minuten vor Termin).');
});
