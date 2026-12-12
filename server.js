import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import path from 'path';
import fs from 'fs';
import { PrismaClient } from '@prisma/client';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { Document, HeadingLevel, Packer, Paragraph, TextRun } from 'docx';
import ExcelJS from 'exceljs';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const prisma = new PrismaClient();
const app = express();
const PORT = Number(process.env.PORT || 4000);
const JWT_SECRET = process.env.JWT_SECRET || 'exceed-secret-dev';
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'admin@exceed.local').toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '2mb' }));

const issueToken = (user) => jwt.sign({ id: user.id, email: user.email, role: user.role }, JWT_SECRET, {
  expiresIn: '7d',
});

function authRequired(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;

  if (!token) {
    return res.status(401).json({ message: 'Authentication required.' });
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET);
    req.user = payload;
    return next();
  } catch {
    return res.status(401).json({ message: 'Invalid or expired token.' });
  }
}

async function seedAdmin() {
  console.log(`Seeding admin check for email: "${ADMIN_EMAIL}"`);
  const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 10);
  const existing = await prisma.user.findUnique({ where: { email: ADMIN_EMAIL } });

  if (existing) {
    console.log('Admin user exists, updating password to match env.');
    await prisma.user.update({
      where: { email: ADMIN_EMAIL },
      data: { passwordHash },
    });
    return;
  }

  console.log('Creating admin user...');
  await prisma.user.create({
    data: {
      name: 'System Admin',
      email: ADMIN_EMAIL,
      passwordHash,
      role: 'admin',
    },
  });
  console.log('Admin user created successfully.');
}

function normalizeLead(lead) {
  return {
    id: lead.id,
    name: lead.name,
    company: lead.company,
    email: Array.isArray(lead.email) ? lead.email : [],
    location: Array.isArray(lead.location) ? lead.location : [],
    phone: Array.isArray(lead.phone) ? lead.phone : [],
    contactPerson: lead.contactPerson,
    status: lead.status,
    notes: lead.notes || '',
    createdAt: lead.createdAt,
    updatedAt: lead.updatedAt,
  };
}

function buildStatusSummary(leads) {
  const map = {};
  leads.forEach((lead) => {
    map[lead.status] = (map[lead.status] || 0) + 1;
  });
  return Object.entries(map).map(([name, value]) => ({ name, value }));
}

function buildLocationSummary(leads) {
  const map = {};
  leads.forEach((lead) => {
    (lead.location || []).forEach((location) => {
      map[location] = (map[location] || 0) + 1;
    });
  });
  return Object.entries(map).map(([name, value]) => ({ name, value }));
}

function buildTrendSummary(leads) {
  const map = {};

  leads.forEach((lead) => {
    const date = new Date(lead.createdAt).toISOString().slice(0, 10);
    map[date] = (map[date] || 0) + 1;
  });

  return Object.entries(map)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, total]) => ({ date, total }));
}

async function generateGeminiNarrative(leads, title) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return '';

  try {
    const genAI = new GoogleGenerativeAI(key);
    const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash' });
    const prompt = `You are an internal business reporting assistant. Write a professional internal report based on the following leads. Include short insights and next-step recommendations.\n\nTitle: ${title}\n\nLeads JSON:\n${JSON.stringify(leads, null, 2)}`;
    const result = await model.generateContent(prompt);
    const response = await result.response;
    return response.text();
  } catch (error) {
    console.error('Gemini generation failed:', error.message);
    return '';
  }
}

async function createDocFile({ title, reportText, leads }) {
  const doc = new Document({
    sections: [{
      properties: {},
      children: [
        new Paragraph({
          text: title || 'Exceed Lead Report',
          heading: HeadingLevel.TITLE,
        }),
        new Paragraph({
          children: [new TextRun({ text: 'Executive Summary', bold: true })],
          heading: HeadingLevel.HEADING_1,
        }),
        new Paragraph({ text: reportText || 'Summary unavailable.' }),
        new Paragraph({
          children: [new TextRun({ text: 'Lead Details', bold: true })],
          heading: HeadingLevel.HEADING_1,
        }),
        ...leads.flatMap((lead) => [
          new Paragraph({
            text: `${lead.name} — ${lead.company}`,
            heading: HeadingLevel.HEADING_2,
          }),
          new Paragraph({ text: `Contact person: ${lead.contactPerson}` }),
          new Paragraph({ text: `Email: ${(lead.email || []).join(', ') || 'No email provided'}` }),
          new Paragraph({ text: `Phone: ${(lead.phone || []).join(', ') || 'No phone provided'}` }),
          new Paragraph({ text: `Locations: ${(lead.location || []).join(', ') || 'No locations provided'}` }),
          new Paragraph({ text: `Status: ${lead.status}` }),
          new Paragraph({ text: `Notes: ${lead.notes || 'No notes provided'}` }),
        ]),
      ],
    }],
  });

  return Packer.toBuffer(doc);
}

async function createExcelFile({ leads }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Exceed Leads Dashboard';
  workbook.created = new Date();

  const worksheet = workbook.addWorksheet('Leads', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  worksheet.columns = [
    { header: 'Contact Name', key: 'contactName', width: 28 },
    { header: 'Contact Person', key: 'contactPerson', width: 24 },
    { header: 'Email', key: 'email', width: 32 },
    { header: 'Phone', key: 'phone', width: 22 },
    { header: 'Locations', key: 'locations', width: 26 },
    { header: 'Status', key: 'status', width: 18 },
    { header: 'Status Notes', key: 'statusNotes', width: 46 },
  ];

  const headerRow = worksheet.getRow(1);
  headerRow.height = 26;
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    cell.alignment = { vertical: 'middle', horizontal: 'left' };
    cell.border = {
      bottom: { style: 'medium', color: { argb: 'FF6366F1' } },
    };
  });

  leads.forEach((lead, index) => {
    const row = worksheet.addRow({
      contactName: lead.company || lead.name || '',
      contactPerson: lead.contactPerson || '',
      email: (lead.email || []).join(', '),
      phone: (lead.phone || []).join(', '),
      locations: (lead.location || []).join(', '),
      status: lead.status || '',
      statusNotes: lead.notes || '',
    });

    row.eachCell({ includeEmpty: true }, (cell) => {
      cell.alignment = { vertical: 'top', horizontal: 'left', wrapText: true };
      cell.border = {
        bottom: { style: 'thin', color: { argb: 'FFE2E8F0' } },
      };
      if (index % 2 === 1) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      }
    });
  });

  worksheet.autoFilter = 'A1:G1';

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, message: 'Exceed API is running.' });
});

app.post('/api/auth/login', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  if (!email || !password) {
    return res.status(400).json({ message: 'Email and password are required.' });
  }

  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    return res.status(401).json({ message: 'Invalid credentials.' });
  }

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) {
    return res.status(401).json({ message: 'Invalid credentials.' });
  }

  return res.json({
    token: issueToken(user),
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    },
  });
});

app.get('/api/auth/me', authRequired, async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (!user) {
    return res.status(404).json({ message: 'User not found.' });
  }

  return res.json({
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
    },
  });
});

app.get('/api/leads', authRequired, async (req, res) => {
  const leads = await prisma.lead.findMany({ orderBy: { updatedAt: 'desc' } });
  return res.json(leads.map(normalizeLead));
});

app.post('/api/leads', authRequired, async (req, res) => {
  const body = req.body || {};

  const lead = await prisma.lead.create({
    data: {
      name: String(body.name || '').trim(),
      company: String(body.company || '').trim(),
      email: Array.isArray(body.email) ? body.email : String(body.email || '').split(',').map((item) => item.trim()).filter(Boolean),
      location: Array.isArray(body.location) ? body.location : String(body.location || '').split(',').map((item) => item.trim()).filter(Boolean),
      phone: Array.isArray(body.phone) ? body.phone : String(body.phone || '').split(',').map((item) => item.trim()).filter(Boolean),
      contactPerson: String(body.contactPerson || body.name || '').trim(),
      status: String(body.status || 'New').trim(),
      notes: String(body.notes || '').trim(),
    },
  });

  return res.status(201).json(normalizeLead(lead));
});

app.put('/api/leads/:id', authRequired, async (req, res) => {
  const existing = await prisma.lead.findUnique({ where: { id: req.params.id } });
  if (!existing) {
    return res.status(404).json({ message: 'Lead not found.' });
  }

  const body = req.body || {};
  const updated = await prisma.lead.update({
    where: { id: req.params.id },
    data: {
      name: String(body.name ?? existing.name).trim(),
      company: String(body.company ?? existing.company).trim(),
      email: Array.isArray(body.email) ? body.email : String(body.email ?? existing.email.join(', ')).split(',').map((item) => item.trim()).filter(Boolean),
      location: Array.isArray(body.location) ? body.location : String(body.location ?? existing.location.join(', ')).split(',').map((item) => item.trim()).filter(Boolean),
      phone: Array.isArray(body.phone) ? body.phone : String(body.phone ?? existing.phone.join(', ')).split(',').map((item) => item.trim()).filter(Boolean),
      contactPerson: String(body.contactPerson ?? existing.contactPerson).trim(),
      status: String(body.status ?? existing.status).trim(),
      notes: String(body.notes ?? existing.notes ?? '').trim(),
    },
  });

  return res.json(normalizeLead(updated));
});

app.delete('/api/leads/:id', authRequired, async (req, res) => {
  await prisma.lead.delete({ where: { id: req.params.id } }).catch(() => null);
  return res.json({ ok: true });
});

app.get('/api/dashboard/summary', authRequired, async (req, res) => {
  const leads = (await prisma.lead.findMany({ orderBy: { createdAt: 'asc' } })).map(normalizeLead);

  const statusBreakdown = buildStatusSummary(leads);
  const locationBreakdown = buildLocationSummary(leads);
  const trend = buildTrendSummary(leads);
  const active = leads.filter((lead) => ['Interested', 'Follow Up', 'Qualified', 'Closed Won', 'Proposal Sent', 'Negotiation'].includes(lead.status)).length;

  return res.json({
    total: leads.length,
    active,
    won: leads.filter((lead) => /won/i.test(lead.status)).length,
    statusBreakdown,
    locationBreakdown,
    trend,
  });
});

app.post('/api/reports/generate-docx', authRequired, async (req, res) => {
  const { title = 'Exceed Lead Report', leads = [], narrative = '' } = req.body || {};
  const rows = Array.isArray(leads) && leads.length ? leads : await prisma.lead.findMany({ orderBy: { updatedAt: 'desc' } });
  const normalizedLeads = rows.map(normalizeLead);
  const generated = narrative || (await generateGeminiNarrative(normalizedLeads, title));
  const buffer = await createDocFile({
    title,
    reportText: generated || 'The team has continued monitoring an active pipeline and should focus on conversion and follow-up priorities.',
    leads: normalizedLeads,
  });

  res.setHeader('Content-Disposition', `attachment; filename="${(title || 'exceed-report').replace(/\s+/g, '-').toLowerCase()}.docx"`);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  return res.send(buffer);
});

app.post('/api/leads/export-excel', authRequired, async (req, res) => {
  const { title = 'exceed-leads', leads } = req.body || {};
  const rows = Array.isArray(leads)
    ? leads
    : await prisma.lead.findMany({ orderBy: { updatedAt: 'desc' } });
  const normalizedLeads = rows.map(normalizeLead);
  const buffer = await createExcelFile({ leads: normalizedLeads });
  const safeName = String(title || 'exceed-leads')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'exceed-leads';

  res.setHeader('Content-Disposition', `attachment; filename="${safeName}.xlsx"`);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  return res.send(buffer);
});

app.post('/api/leads/import-excel', authRequired, async (req, res) => {
  const encoded = String(req.body?.file || '');
  if (!encoded) return res.status(400).json({ message: 'Choose an Excel file to import.' });

  try {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(encoded, 'base64'));
    const worksheet = workbook.worksheets.find((sheet) => sheet.rowCount > 0);
    if (!worksheet) return res.status(400).json({ message: 'The workbook has no data.' });

    const headerMap = new Map();
    worksheet.getRow(1).eachCell((cell, column) => {
      headerMap.set(String(cell.value || '').trim().toLowerCase(), column);
    });
    const requiredHeaders = ['contact name', 'contact person', 'email', 'phone', 'locations', 'status', 'status notes'];
    const missing = requiredHeaders.filter((header) => !headerMap.has(header));
    if (missing.length) return res.status(400).json({ message: `Missing columns: ${missing.join(', ')}.` });

    const value = (row, header) => {
      const cellValue = row.getCell(headerMap.get(header)).value;
      if (cellValue && typeof cellValue === 'object' && 'text' in cellValue) return String(cellValue.text || '').trim();
      return String(cellValue ?? '').trim();
    };
    const list = (text) => text.split(',').map((item) => item.trim()).filter(Boolean);
    const existing = await prisma.lead.findMany({ select: { company: true, email: true } });
    const companies = new Set(existing.map((lead) => lead.company.trim().toLowerCase()).filter(Boolean));
    const emails = new Set(existing.flatMap((lead) => lead.email).map((email) => email.trim().toLowerCase()));
    const seenCompanies = new Set();
    const seenEmails = new Set();
    const records = [];
    let skipped = 0;

    worksheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const company = value(row, 'contact name');
      if (!company) { skipped += 1; return; }
      const rowEmails = list(value(row, 'email')).map((email) => email.toLowerCase());
      const companyKey = company.toLowerCase();
      if (companies.has(companyKey) || seenCompanies.has(companyKey) || rowEmails.some((email) => emails.has(email) || seenEmails.has(email))) {
        skipped += 1;
        return;
      }
      const status = value(row, 'status') || 'New';
      const rowData = {
        name: company,
        company,
        contactPerson: value(row, 'contact person') || company,
        email: list(value(row, 'email')),
        phone: list(value(row, 'phone')),
        location: list(value(row, 'locations')),
        status,
        notes: value(row, 'status notes'),
      };
      records.push(rowData);
      seenCompanies.add(companyKey);
      rowEmails.forEach((email) => seenEmails.add(email));
    });

    if (records.length) await prisma.lead.createMany({ data: records });
    return res.json({ imported: records.length, skipped });
  } catch (error) {
    console.error('Excel import error:', error);
    return res.status(400).json({ message: 'Could not read this Excel file. Please use an .xlsx export from the dashboard.' });
  }
});

// ── Notes CRUD ──

app.get('/api/notes', authRequired, async (req, res) => {
  const notes = await prisma.note.findMany({ orderBy: { updatedAt: 'desc' } });
  return res.json(notes);
});

app.post('/api/notes', authRequired, async (req, res) => {
  const { title, content } = req.body;
  if (!title || !content) {
    return res.status(400).json({ message: 'Title and content are required.' });
  }
  const note = await prisma.note.create({ data: { title, content } });
  return res.status(201).json(note);
});

app.put('/api/notes/:id', authRequired, async (req, res) => {
  const { title, content } = req.body;
  const note = await prisma.note.update({
    where: { id: req.params.id },
    data: { title, content },
  });
  return res.json(note);
});

app.delete('/api/notes/:id', authRequired, async (req, res) => {
  await prisma.note.delete({ where: { id: req.params.id } });
  return res.json({ success: true });
});

const distFolder = path.join(__dirname, 'dist');
const distIndex = path.join(distFolder, 'index.html');

if (fs.existsSync(distIndex)) {
  app.use(express.static(distFolder));
  app.get(/^(?!\/api).*/, (req, res) => {
    res.sendFile(distIndex);
  });
}

async function start() {
  console.log('Running prisma db push to ensure tables exist...');
  execSync('npx prisma db push --skip-generate', { stdio: 'inherit' });
  console.log('Database schema synced.');

  await seedAdmin();
  app.listen(PORT, () => {
    console.log(`Exceed backend running on http://localhost:${PORT}`);
  });
}

start().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
