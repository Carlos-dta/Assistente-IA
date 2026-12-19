import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const envText = await fs.readFile(path.join(root, '.env'), 'utf8').catch(() => '');
for (const line of envText.split(/\r?\n/)) {
  const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
  if (match && !process.env[match[1]]) process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
}

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || (process.env.RENDER ? '0.0.0.0' : '127.0.0.1');
const DATA_DIR = process.env.DATA_DIR || path.join(root, 'data');
const DATA_FILE = path.join(DATA_DIR, 'store.json');
const VACANCIES = Object.fromEntries(JSON.parse(await fs.readFile(path.join(root, 'config', 'vacancies.json'), 'utf8')).map(vacancy => [vacancy.id, vacancy]));
const VACANCY_ASSETS = new Map(Object.values(VACANCIES).map(vacancy => [vacancy.image, path.join(root, 'public', vacancy.image.replace(/^\/assets\//, ''))]));
const PUBLIC_ENDPOINTS = new Set(['GET /candidatura', 'GET /api/vacancies', 'POST /api/apply']);

let store = { candidates: [], sessions: {} };
await fs.mkdir(DATA_DIR, { recursive: true });
try { store = { ...store, ...JSON.parse(await fs.readFile(DATA_FILE, 'utf8')) }; }
catch (error) { if (error.code !== 'ENOENT') throw error; }
let writeQueue = Promise.resolve();
function persist() {
  writeQueue = writeQueue.then(() => fs.writeFile(DATA_FILE, JSON.stringify(store, null, 2), 'utf8'));
  return writeQueue;
}
function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}
async function body(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}
function validEmail(value) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value); }
function validPhone(value) { return value.replace(/\D/g, '').length >= 10; }
function authorized(req) {
  const match = (req.headers.authorization || '').match(/^Basic\s+(.+)$/i);
  if (!match || !process.env.DASHBOARD_PASSWORD) return false;
  const expected = Buffer.from(`${process.env.DASHBOARD_USER || 'admin'}:${process.env.DASHBOARD_PASSWORD}`);
  let actual;
  try { actual = Buffer.from(match[1], 'base64'); } catch { return false; }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
function isLocalRequest(req) {
  if (req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip']) return false;
  const address = req.socket.remoteAddress || '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

async function sendWhatsApp(to, text) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneId) {
    console.warn('[WhatsApp] Resposta ignorada: configure WHATSAPP_ACCESS_TOKEN e WHATSAPP_PHONE_NUMBER_ID.');
    return;
  }
  const version = process.env.WHATSAPP_GRAPH_API_VERSION || 'v27.0';
  const response = await fetch(`https://graph.facebook.com/${version}/${phoneId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { body: text } })
  });
  if (!response.ok) throw new Error(`WhatsApp API ${response.status}: ${await response.text()}`);
}

async function sendWhatsAppImage(to, imagePath, caption) {
  const token = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const baseUrl = (process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
  if (!token || !phoneId || !baseUrl.startsWith('https://')) {
    console.log(`[Imagem da vaga não enviada] Configure credenciais e PUBLIC_BASE_URL HTTPS para enviar ${imagePath}.`);
    return;
  }
  const version = process.env.WHATSAPP_GRAPH_API_VERSION || 'v27.0';
  const response = await fetch(`https://graph.facebook.com/${version}/${phoneId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'image', image: { link: `${baseUrl}${imagePath}`, caption } })
  });
  if (!response.ok) throw new Error(`WhatsApp image API ${response.status}: ${await response.text()}`);
}

async function handleCandidateMessage(from, incoming, channel = 'WhatsApp') {
  const text = incoming.trim();
  const key = String(from);
  const normalized = text.toLocaleLowerCase('pt-BR');
  const normalizedPlain = normalized.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const startMessage = /^(oi|olá|ola|bom dia|boa tarde|boa noite|menu|começar|comecar)$/i.test(normalized);
  let session = store.sessions[key];
  if (!session || typeof session.stage !== 'string' || ((session.stage === 'complete' || session.stage === 'ended') && startMessage)) {
    session = { stage: 'vacancy', answers: {}, channel };
  }
  let reply = '';
  let options = [];
  let imageUrl = null;
  const roleOptions = Object.values(VACANCIES).map(v => v.title);
  const yesNo = ['Sim', 'Não'];
  const choose = (values) => values.find((v, i) => normalized === String(i + 1) || v.toLocaleLowerCase('pt-BR') === normalized);

  if (session.stage === 'vacancy') {
    const vacancy = choose(roleOptions) === roleOptions[0] || normalized.includes('caucaia') ? VACANCIES.caucaia
      : choose(roleOptions) === roleOptions[1] || normalized.includes('parnamirim') ? VACANCIES.parnamirim : null;
    if (!vacancy) {
      options = roleOptions;
      reply = `Olá! Qual vaga é do seu interesse?\n${roleOptions.map((v, i) => `${i + 1}. ${v}`).join('\n')}`;
    } else {
      session.answers.vacancyId = vacancy === VACANCIES.caucaia ? 'caucaia' : 'parnamirim';
      session.answers.job = vacancy.title;
      session.answers.location = vacancy.location;
      imageUrl = vacancy.image;
      if (vacancy === VACANCIES.caucaia) {
        session.stage = 'caucaia_shift'; options = vacancy.shifts;
        reply = `${vacancy.description}\n${vacancy.address}\nReferência: ${vacancy.reference}\n\nHorários disponíveis:\n${vacancy.shifts.map((v, i) => `${i + 1}. ${v}`).join('\n')}\n\nQual horário você prefere?`;
      } else {
        session.stage = 'parnamirim_education'; options = yesNo;
        reply = `${vacancy.description}\n${vacancy.address}\n${vacancy.reference}\n\nSalário: ${vacancy.salary}\nBenefícios: ${vacancy.benefits.join('; ')}.\n\nVocê concluiu o ensino médio?`;
      }
    }
  } else if (session.stage === 'caucaia_shift') {
    const value = choose(VACANCIES.caucaia.shifts);
    if (!value) { options = VACANCIES.caucaia.shifts; reply = `Escolha um dos horários disponíveis:\n${options.map((v, i) => `${i + 1}. ${v}`).join('\n')}`; }
    else {
      session.answers.shift = value; session.stage = 'caucaia_interview'; options = VACANCIES.caucaia.interviewDays;
      reply = `Anotei esse horário. ${VACANCIES.caucaia.interviewInfo}\nEscolha o dia de sua preferência. O recrutador confirmará a disponibilidade:\n${options.map((v, i) => `${i + 1}. ${v}`).join('\n')}\nLink da entrevista: ${VACANCIES.caucaia.interviewLink}`;
    }
  } else if (session.stage === 'caucaia_interview') {
    const value = choose(VACANCIES.caucaia.interviewDays);
    if (!value) { options = VACANCIES.caucaia.interviewDays; reply = `Escolha um dia da lista: ${options.map((v, i) => `${i + 1}. ${v}`).join(' | ')}`; }
    else { session.answers.interviewDay = value; session.stage = 'name'; reply = 'Qual é seu nome completo?'; }
  } else if (session.stage === 'parnamirim_education') {
    const answer = normalizedPlain === '1' || normalizedPlain === 'sim' ? 'yes'
      : /^(2|nao|nao tenho (o )?ensino medio|nao conclui (o )?ensino medio|ainda nao)$/.test(normalizedPlain) ? 'no' : null;
    if (!answer) { options = yesNo; reply = 'Voc\u00ea concluiu o ensino m\u00e9dio? Responda sim ou n\u00e3o.'; }
    else if (answer === 'no') {
      session = { stage: 'ended', answers: {}, channel };
      reply = 'Obrigado pelo interesse. Como o ensino m\u00e9dio completo \u00e9 requisito obrigat\u00f3rio para a vaga de Parnamirim, n\u00e3o ser\u00e1 poss\u00edvel continuar com este cadastro. Nenhum cadastro foi registrado. Se quiser iniciar novamente, envie \u201ccome\u00e7ar\u201d.';
    } else { session.answers.highSchool = 'Sim'; session.stage = 'parnamirim_age'; options = yesNo; reply = 'Voc\u00ea tem 18 anos ou mais?'; }
  } else if (session.stage === 'parnamirim_age') {
    const ageMatch = normalizedPlain.match(/^(?:tenho )?(\d{1,3}) anos(?: ou mais)?$/);
    const age = ageMatch ? Number(ageMatch[1]) : null;
    const answer = normalizedPlain === '1' || normalizedPlain === 'sim' || normalizedPlain === 'sou maior de idade' || (age !== null && age >= 18) ? 'yes'
      : /^(2|nao|tenho menos de 18 anos|nao sou maior de idade|sou menor de idade|menor de idade)$/.test(normalizedPlain) || (age !== null && age < 18) ? 'no' : null;
    if (!answer) { options = yesNo; reply = 'Voc\u00ea tem 18 anos ou mais? Responda sim ou n\u00e3o.'; }
    else if (answer === 'no') {
      session = { stage: 'ended', answers: {}, channel };
      reply = 'Obrigado pelo interesse. Para a vaga de Parnamirim \u00e9 necess\u00e1rio ter 18 anos ou mais, ent\u00e3o n\u00e3o ser\u00e1 poss\u00edvel continuar com este cadastro. Nenhum cadastro foi registrado. Se quiser iniciar novamente, envie \u201ccome\u00e7ar\u201d.';
    } else { session.answers.ageRequirement = 'Sim'; session.stage = 'parnamirim_experience'; options = yesNo; reply = 'Voc\u00ea tem experi\u00eancia com atendimento ou alimenta\u00e7\u00e3o? \u00c9 um diferencial, mas n\u00e3o obrigat\u00f3rio.'; }
  } else if (session.stage === 'parnamirim_experience') {
    if (!yesNo.some((v, i) => normalized === String(i + 1) || v.toLocaleLowerCase('pt-BR') === normalized)) { options = yesNo; reply = 'Tem experiência com atendimento ou alimentação? Responda sim ou não.'; }
    else { session.answers.experience = normalized === '1' || normalized === 'sim' ? 'Sim' : 'Não'; session.stage = 'parnamirim_availability'; options = yesNo; reply = 'Você tem disponibilidade para trabalhar na escala 6x1?'; }
  } else if (session.stage === 'parnamirim_availability') {
    const answer = normalizedPlain === '1' || normalizedPlain === 'sim' || /^(tenho disponibilidade|posso trabalhar|disponivel)( .*)?$/.test(normalizedPlain) ? 'yes'
      : /^(2|nao|nao tenho disponibilidade|nao posso trabalhar|nao consigo trabalhar|indisponivel)( .*)?$/.test(normalizedPlain) ? 'no' : null;
    if (!answer) { options = yesNo; reply = 'Voc\u00ea tem disponibilidade para trabalhar na escala 6x1? Responda sim ou n\u00e3o.'; }
    else if (answer === 'no') {
      session = { stage: 'ended', answers: {}, channel };
      reply = 'Obrigado pelo interesse. Como a vaga de Parnamirim exige disponibilidade para trabalhar na escala 6x1, n\u00e3o ser\u00e1 poss\u00edvel continuar com este cadastro. Nenhum cadastro foi registrado. Se quiser iniciar novamente, envie \u201ccome\u00e7ar\u201d.';
    } else { session.answers.scheduleAvailability = 'Sim'; session.stage = 'name'; reply = 'Qual \u00e9 seu nome completo?'; }
  } else if (session.stage === 'name') {
    if (text.length < 3 || !text.includes(' ')) reply = 'Pode me informar seu nome e sobrenome?';
    else { session.answers.name = text; session.stage = 'phone'; reply = 'Qual é seu telefone com DDD?'; }
  } else if (session.stage === 'phone') {
    if (!validPhone(text)) reply = 'Não consegui validar esse telefone. Envie o número com DDD, por favor.';
    else { session.answers.phone = text; session.stage = 'email'; reply = 'Qual é seu e-mail? Vamos usá-lo para enviar informações sobre a vaga.'; }
  } else if (session.stage === 'email') {
    if (!validEmail(text)) reply = 'Esse e-mail parece incompleto. Pode conferir e enviar novamente?';
    else {
      session.answers.email = text;
      const record = { id: crypto.randomUUID(), ...session.answers, channel: session.channel || channel, createdAt: new Date().toISOString() };
      store.candidates.unshift(record);
      session = { stage: 'complete', answers: {}, channel };
      const selection = record.shift ? `no horário ${record.shift}` : 'na escala 6x1';
      reply = `Pronto, ${record.name}! Registrei seu interesse em ${record.job}, ${selection}. O recrutador poderá entrar em contato pelo telefone ou e-mail informados.`;
    }
  } else if (session.stage === 'complete') {
    reply = 'Seu cadastro j\u00e1 foi conclu\u00eddo. Envie \u201ccome\u00e7ar\u201d para iniciar outro.';
  } else if (session.stage === 'ended') {
    reply = 'Este atendimento foi encerrado sem registrar um cadastro. Envie \u201ccome\u00e7ar\u201d para iniciar novamente.';
  }
  store.sessions[key] = session;
  await persist();
  return { reply, step: session.stage, options, imageUrl };
}

function csvCell(value) { return `"${String(value ?? '').replaceAll('"', '""')}"`; }
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('ok');
      return;
    }
    const publicEndpoint = PUBLIC_ENDPOINTS.has(`${req.method} ${url.pathname}`);
    if (url.pathname !== '/webhook' && !VACANCY_ASSETS.has(url.pathname) && !publicEndpoint && !isLocalRequest(req) && !authorized(req)) {
      res.writeHead(process.env.DASHBOARD_PASSWORD ? 401 : 503, {
        'www-authenticate': 'Basic realm="Assistente de recrutamento", charset="UTF-8"',
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store'
      });
      res.end(process.env.DASHBOARD_PASSWORD ? 'Autenticação necessária.' : 'Configure DASHBOARD_PASSWORD no .env.');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/webhook') {
      const mode = url.searchParams.get('hub.mode');
      const token = url.searchParams.get('hub.verify_token');
      const challenge = url.searchParams.get('hub.challenge');
      if (mode === 'subscribe' && token && token === process.env.WHATSAPP_VERIFY_TOKEN) {
        res.writeHead(200, { 'content-type': 'text/plain' }); res.end(challenge || '');
      } else { res.writeHead(403); res.end('Forbidden'); }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/webhook') {
      console.info('[Webhook] POST recebido.');
      if (!process.env.WHATSAPP_APP_SECRET) {
        console.error('[Webhook] Rejeitado: WHATSAPP_APP_SECRET não está configurado.');
        res.writeHead(503); res.end('Webhook signature validation is not configured.'); return;
      }
      const raw = await body(req);
      const signature = req.headers['x-hub-signature-256'] || '';
      const expected = `sha256=${crypto.createHmac('sha256', process.env.WHATSAPP_APP_SECRET).update(raw).digest('hex')}`;
      const a = Buffer.from(signature); const b = Buffer.from(expected);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        console.error('[Webhook] Rejeitado: assinatura inválida; confira WHATSAPP_APP_SECRET.');
        res.writeHead(401); res.end('Invalid signature'); return;
      }
      const event = JSON.parse(raw.toString('utf8'));
      const messageCount = (event.entry || []).reduce((count, entry) => count + (entry.changes || []).reduce((sum, change) => sum + (change.value?.messages || []).length, 0), 0);
      console.info(`[Webhook] Assinatura válida; ${messageCount} mensagem(ns) recebida(s).`);
      res.writeHead(200); res.end('EVENT_RECEIVED');
      for (const entry of event.entry || []) for (const change of entry.changes || []) {
        const value = change.value || {};
        for (const message of value.messages || []) {
          const incoming = message.text?.body || message.button?.text || message.interactive?.button_reply?.title || message.interactive?.list_reply?.title;
          if (incoming) handleCandidateMessage(message.from, incoming, 'WhatsApp')
            .then(async result => {
              await sendWhatsApp(message.from, result.reply);
              if (result.imageUrl) await sendWhatsAppImage(message.from, result.imageUrl, 'Informações da vaga');
            })
            .catch(error => console.error('Falha ao processar mensagem:', error.message));
        }
      }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/vacancies') {
      return json(res, 200, Object.values(VACANCIES).map(({ id, title, location, shifts = [], interviewDays = [] }) => ({ id, title, location, shifts, interviewDays })));
    }
    if (req.method === 'POST' && url.pathname === '/api/apply') {
      const payload = JSON.parse((await body(req)).toString('utf8'));
      const vacancy = VACANCIES[String(payload.vacancyId || '')];
      const name = String(payload.name || '').trim();
      const phone = String(payload.phone || '').trim();
      const email = String(payload.email || '').trim();
      if (!vacancy) return json(res, 400, { error: 'Selecione uma vaga válida.' });
      if (name.length < 3 || !name.includes(' ')) return json(res, 400, { error: 'Informe seu nome e sobrenome.' });
      if (!validPhone(phone)) return json(res, 400, { error: 'Informe um telefone válido com DDD.' });
      if (!validEmail(email)) return json(res, 400, { error: 'Informe um e-mail válido.' });
      const record = { id: crypto.randomUUID(), vacancyId: vacancy.id, name, phone, email, job: vacancy.title, location: vacancy.location, channel: 'Formulário web', createdAt: new Date().toISOString() };
      if (vacancy.id === 'caucaia') {
        if (!vacancy.shifts.includes(payload.shift) || !vacancy.interviewDays.includes(payload.interviewDay)) return json(res, 400, { error: 'Escolha um horário e um dia de entrevista disponíveis.' });
        record.shift = payload.shift;
        record.interviewDay = payload.interviewDay;
      } else {
        record.highSchool = payload.highSchool === 'Sim' ? 'Sim' : 'Não';
        record.ageRequirement = payload.ageRequirement === 'Sim' ? 'Sim' : 'Não';
        record.experience = payload.experience === 'Sim' ? 'Sim' : 'Não';
        record.scheduleAvailability = payload.scheduleAvailability === 'Sim' ? 'Sim' : 'Não';
        if (record.highSchool !== 'Sim') return json(res, 422, { error: 'Para a vaga de Parnamirim, é necessário ter concluído o ensino médio.' });
        if (record.ageRequirement !== 'Sim') return json(res, 422, { error: 'Para a vaga de Parnamirim, é necessário ter 18 anos ou mais.' });
        if (record.scheduleAvailability !== 'Sim') return json(res, 422, { error: 'A vaga de Parnamirim exige disponibilidade para a escala 6x1.' });
      }
      store.candidates.unshift(record);
      await persist();
      return json(res, 201, { message: 'Inscrição enviada. O recrutador poderá entrar em contato pelo telefone ou e-mail informados.' });
    }
    if (req.method === 'GET' && url.pathname === '/api/candidates') return json(res, 200, store.candidates);
    if (req.method === 'GET' && url.pathname === '/api/candidates.csv') {
      const headers = ['Nome', 'Telefone', 'E-mail', 'Vaga', 'Unidade', 'Horário', 'Dia de entrevista', 'Ensino médio', '18 anos ou mais', 'Experiência', 'Disponibilidade 6x1', 'Canal', 'Criado em'];
      const rows = store.candidates.map(c => [c.name, c.phone, c.email, c.job, c.location, c.shift, c.interviewDay, c.highSchool, c.ageRequirement, c.experience, c.scheduleAvailability, c.channel, c.createdAt].map(csvCell).join(';'));
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="candidatos.csv"' });
      res.end('\ufeff' + [headers.map(csvCell).join(';'), ...rows].join('\r\n')); return;
    }
    if (req.method === 'GET' && VACANCY_ASSETS.has(url.pathname)) {
      const assetPath = VACANCY_ASSETS.get(url.pathname);
      const contentType = assetPath.endsWith('.png') ? 'image/png' : 'image/jpeg';
      res.writeHead(200, { 'content-type': contentType, 'cache-control': 'public, max-age=86400' });
      res.end(await fs.readFile(assetPath)); return;
    }
    if (req.method === 'POST' && url.pathname === '/api/chat') {
      const payload = JSON.parse((await body(req)).toString('utf8'));
      if (!payload.sessionId || !payload.text) return json(res, 400, { error: 'Informe sessionId e text.' });
      const result = await handleCandidateMessage(`local:${String(payload.sessionId)}`, String(payload.text), 'Simulação local');
      return json(res, 200, { ...result, candidatesCount: store.candidates.length });
    }
    if (req.method === 'GET' && url.pathname === '/candidatura') {
      const page = await fs.readFile(path.join(root, 'public', 'candidatura.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page); return;
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const page = await fs.readFile(path.join(root, 'index.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(page); return;
    }
    res.writeHead(404); res.end('Not found');
  } catch (error) {
    console.error(error);
    if (!res.headersSent) json(res, 500, { error: 'Erro interno.' });
    else res.end();
  }
});
server.listen(PORT, HOST, () => console.log(`Assistente disponível em http://${HOST}:${PORT}`));
