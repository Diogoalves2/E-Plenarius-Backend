#!/usr/bin/env node
// Cria uma CÂMARA DE DEMONSTRAÇÃO com dados 100% fictícios, para apresentar o sistema a
// novas câmaras: presidente, 9 parlamentares, tablets aprovados, 3 sessões já realizadas
// (com votações, presenças e atas) e 1 sessão agendada para a demonstração ao vivo.
//
// Tudo é criado pela própria API (mesmas validações, auditoria encadeada e hashes de voto),
// isolado numa câmara própria. Nenhum nome ou foto de pessoa real.
//
//   node scripts/demo-camara.mjs                       → API de produção
//   DEMO_API=http://127.0.0.1:3010/api node scripts/demo-camara.mjs
//
// Pede o e-mail, a senha e o código 2FA do superadmin no terminal (nada fica salvo).
// Ao final imprime os acessos da demonstração (presidente + PINs dos tablets).
import { createHmac, randomBytes, randomInt } from 'node:crypto';
import { createInterface } from 'node:readline';

const B = process.env.DEMO_API ?? 'https://eplenarius.2-25-152-184.sslip.io/api';

// ── utilidades ──────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, path, opts = {}, attempt = 0) {
  const { token, body } = opts;
  const res = await fetch(B + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  // Limite de requisições da API: espera e tenta de novo (o script não tem pressa)
  if (res.status === 429 && attempt < 20) {
    if (attempt === 0) process.stdout.write('  … aguardando o limite de requisições da API\n');
    await sleep(6000);
    return call(method, path, opts, attempt + 1);
  }
  let data = null;
  try { data = await res.json(); } catch { /* sem corpo */ }
  return { status: res.status, data };
}
async function must(label, p, okStatus = [200, 201]) {
  const r = await p;
  if (!okStatus.includes(r.status)) {
    console.error(`\n✗ ${label}: HTTP ${r.status} ${JSON.stringify(r.data)}`);
    process.exit(1);
  }
  return r.data;
}
function ask(question, { hidden = false } = {}) {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) rl._writeToOutput = (s) => { if (s.includes(question)) rl.output.write(s); };
  return new Promise((resolve) => rl.question(question, (a) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(a.trim()); }));
}
const b32 = (s) => { let bits = 0, v = 0; const out = []; for (const c of s) { v = (v << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); };
const totp = (secret) => {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = createHmac('sha1', b32(secret)).update(msg).digest(); const o = h[19] & 15;
  return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, '0');
};
const password = () => `Demo-${randomBytes(6).toString('base64url')}9a`;
function pin() {
  for (;;) {
    const p = String(randomInt(100000, 1000000));
    const d = p.split('').map(Number);
    const seq = d.every((x, i) => !i || x === d[i - 1] + 1) || d.every((x, i) => !i || x === d[i - 1] - 1);
    if (new Set(d).size >= 3 && !seq) return p;
  }
}
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const step = (m) => console.log(`\n▶ ${m}`);

// ── dados fictícios ─────────────────────────────────────────────────────────
const CHAMBER = { name: 'Câmara Municipal de Vila Aurora', city: 'Vila Aurora', state: 'GO' };
const PRES = { name: 'Helena Prado Moreira', party: 'PDEM', email: 'presidente@demo.example.com' };
const MEMBERS = [
  { name: 'Ricardo Alves Pontes', party: 'PCID', role: 'vice_presidente', title: 'Vice-presidente' },
  { name: 'Marina Costa Ribeiro', party: 'PDEM', role: 'vereador', title: '1º Secretário(a)' },
  { name: 'Otávio Nunes Barreto', party: 'PVER', role: 'vereador', title: '2º Secretário(a)' },
  { name: 'Lúcia Ferraz Andrade', party: 'PCID', role: 'vereador' },
  { name: 'Caio Teixeira Lima', party: 'PTRA', role: 'vereador' },
  { name: 'Beatriz Souza Campos', party: 'PVER', role: 'vereador' },
  { name: 'Jonas Matos Furtado', party: 'PDEM', role: 'vereador' },
  { name: 'Patrícia Lemos Duarte', party: 'PTRA', role: 'vereador' },
];
// Sessões passadas: [dias atrás, matérias]
const PAUTAS = [
  [21, [
    ['PL 14/2026', 'Projeto de Lei', 'Institui o programa municipal de hortas comunitárias nas escolas', 'aberta', 'sim'],
    ['REQ 31/2026', 'Requerimento', 'Solicita ao Executivo estudo de iluminação na Avenida das Palmeiras', 'aberta', 'sim'],
    ['MOC 5/2026', 'Moção', 'Moção de aplauso à equipe de saúde do bairro Jardim Primavera', 'aberta', 'sim'],
  ]],
  [14, [
    ['PL 15/2026', 'Projeto de Lei', 'Dispõe sobre a semana municipal de conscientização ambiental', 'aberta', 'sim'],
    ['PL 16/2026', 'Projeto de Lei', 'Altera o horário de funcionamento das feiras livres aos domingos', 'aberta', 'nao'],
    ['VET 2/2026', 'Veto', 'Apreciação do veto parcial ao PL 9/2026 (transporte escolar)', 'secreta', 'sim'],
  ]],
  [7, [
    ['PL 17/2026', 'Projeto de Lei', 'Cria o calendário oficial de eventos culturais do município', 'aberta', 'sim'],
    ['IND 12/2026', 'Indicação', 'Indica a instalação de faixa elevada em frente à Escola Municipal Aurora', 'aberta', 'sim'],
    ['REQ 34/2026', 'Requerimento', 'Requer informações sobre a manutenção das estradas vicinais', 'aberta', 'empate'],
  ]],
];
const PAUTA_AO_VIVO = [
  ['PL 18/2026', 'Projeto de Lei', 'Autoriza a criação do programa Bairro Limpo, com coleta seletiva semanal', 'aberta'],
  ['PL 19/2026', 'Projeto de Lei', 'Institui o Dia Municipal do Voluntariado', 'aberta'],
  ['REQ 36/2026', 'Requerimento', 'Solicita reforço de vagas na creche municipal do bairro Novo Horizonte', 'aberta'],
  ['MOC 7/2026', 'Moção', 'Moção de reconhecimento aos professores da rede municipal', 'secreta'],
];

// ── execução ────────────────────────────────────────────────────────────────
console.log(`E-Plenarius · criação da câmara de demonstração\nAPI: ${B}`);
// DEMO_SA_EMAIL/DEMO_SA_PASSWORD/DEMO_ALLOW_ENROLL: só para a pilha de TESTE (automação).
const saEmail = process.env.DEMO_SA_EMAIL || await ask('E-mail do superadmin: ');
const saPass = process.env.DEMO_SA_PASSWORD || await ask('Senha do superadmin: ', { hidden: true });
const l1 = await must('login do superadmin', call('POST', '/auth/login', { body: { identifier: saEmail, password: saPass } }));
let sa = l1;
if (l1.mfaSetupRequired && process.env.DEMO_ALLOW_ENROLL === '1') {
  const st = await must('2FA (teste)', call('POST', '/auth/mfa/setup', { body: { mfaToken: l1.mfaToken } }));
  sa = await must('2FA (teste)', call('POST', '/auth/mfa/enable', { body: { mfaToken: l1.mfaToken, code: totp(st.secret), remember: false } }));
} else if (l1.mfaSetupRequired) {
  console.error('✗ Este superadmin ainda não tem 2FA. Entre no painel e configure antes.'); process.exit(1);
} else if (l1.mfaRequired) {
  const code = await ask('Código 2FA (app autenticador): ');
  sa = await must('verificação 2FA', call('POST', '/auth/mfa/verify', { body: { mfaToken: l1.mfaToken, code } }));
}
if (!sa.accessToken) { console.error('✗ login do superadmin não concluído'); process.exit(1); }

const existing = await call('GET', '/chambers', { token: sa.accessToken });
if (Array.isArray(existing.data) && existing.data.some((c) => c.name === CHAMBER.name)) {
  console.error(`\n✗ A "${CHAMBER.name}" já existe. Nada foi alterado.`);
  process.exit(1);
}

step('Câmara e presidente');
const presPass = password();
const setup = await must('criar câmara', call('POST', '/chambers/setup', {
  token: sa.accessToken,
  body: { ...CHAMBER, presidenteName: PRES.name, presidenteEmail: PRES.email, presidentePassword: presPass, presidenteParty: PRES.party },
}));
const chamberId = setup.chamber.id;
await must('subtítulo', call('PATCH', `/chambers/${chamberId}`, { token: sa.accessToken, body: { subtitle: 'Ambiente de demonstração · dados fictícios' } }));

// 2FA do presidente da demonstração (o segredo é impresso no fim para o app autenticador)
const pl = await must('login do presidente', call('POST', '/auth/login', { body: { identifier: PRES.email, password: presPass } }));
const mfaSetup = await must('2FA do presidente', call('POST', '/auth/mfa/setup', { body: { mfaToken: pl.mfaToken } }));
const pres = await must('ativar 2FA', call('POST', '/auth/mfa/enable', { body: { mfaToken: pl.mfaToken, code: totp(mfaSetup.secret), remember: false } }));
const P = pres.accessToken;
console.log(`  ✔ ${CHAMBER.name}`);

step('Parlamentares e PINs');
const presPin = pin();
await must('PIN do presidente', call('PATCH', `/users/${pres.user.id}/pin`, { token: P, body: { pin: presPin } }));
const people = [{ id: pres.user.id, name: PRES.name, pin: presPin, president: true }];
for (const [i, m] of MEMBERS.entries()) {
  const u = await must(`criar ${m.name}`, call('POST', '/users', {
    token: P,
    body: { chamberId, name: m.name, email: `parlamentar${i + 1}@demo.example.com`, password: password(), role: m.role, party: m.party, ...(m.title ? { title: m.title } : {}) },
  }));
  const p = pin();
  await must(`PIN de ${m.name}`, call('PATCH', `/users/${u.id}/pin`, { token: P, body: { pin: p } }));
  people.push({ id: u.id, name: m.name, pin: p });
  console.log(`  ✔ ${m.name}`);
}

step('Tablets (um por parlamentar, já aprovados)');
for (const [i, person] of people.entries()) {
  person.deviceKey = randomBytes(24).toString('hex');
  await call('POST', '/auth/mobile-login', { body: { userId: person.id, pin: person.pin, deviceKey: person.deviceKey, deviceName: `Tablet Demo ${String(i + 1).padStart(2, '0')}` } });
}
const devices = await must('listar tablets', call('GET', `/devices/chamber/${chamberId}`, { token: P }));
for (const [i, d] of devices.filter((x) => x.status === 'pendente').entries()) {
  await must('aprovar tablet', call('PATCH', `/devices/${d.id}/approve`, { token: P, body: { label: `Tablet ${String(i + 1).padStart(2, '0')}` } }));
}
// O tablet só entra com sessão aberta: o login é feito depois de abrir cada sessão
async function tabletLogin(person) {
  const t = (await must(`entrar no tablet (${person.name})`, call('POST', '/auth/mobile-login', {
    body: { userId: person.id, pin: person.pin, deviceKey: person.deviceKey, deviceName: 'Tablet Demo' },
  }))).accessToken;
  await sleep(1200);
  return t;
}
console.log(`  ✔ ${devices.length} tablets`);

step('Sessões já realizadas');
let number = 40;
for (const [ago, items] of PAUTAS) {
  number++;
  const s = await must('criar sessão', call('POST', '/sessions', { token: P, body: { chamberId, number, type: 'ordinaria', date: daysAgo(ago) } }));
  const created = [];
  for (const [idx, [num, type, title, votingType, outcome]] of items.entries()) {
    const author = people[1 + ((number + idx) % (people.length - 1))];
    const it = await must('criar matéria', call('POST', '/agenda', {
      token: P,
      body: { sessionId: s.id, chamberId, number: num, type, title, authorName: author.name, authorUserId: author.id, votingType, quorumMinimum: 5, orderIndex: idx },
    }));
    created.push([it, outcome]);
  }
  await must('abrir sessão', call('PATCH', `/sessions/${s.id}/start`, { token: P }));
  // Uma ausência por sessão para a presença não ficar sempre em 100%
  const absent = people[2 + (number % (people.length - 2))].id;
  const tokens = [];
  for (const person of people) {
    if (person.id === absent) continue;
    const t = person.president ? P : await tabletLogin(person);
    await must('presença', call('POST', `/sessions/${s.id}/presence`, { token: t }));
    tokens.push([person, t]);
  }
  await must('ordem do dia', call('PATCH', `/sessions/${s.id}/phase`, { token: P, body: { phase: 'ordem_do_dia' } }));
  for (const [it, outcome] of created) {
    await must('abrir votação', call('PATCH', `/voting/open/${it.id}`, { token: P }));
    const voters = tokens.filter(([p]) => !p.president);
    for (const [k, [, t]] of voters.entries()) {
      const choice = outcome === 'sim' ? (k < voters.length - 2 ? 'sim' : k === voters.length - 1 ? 'abstencao' : 'nao')
        : outcome === 'nao' ? (k < 2 ? 'sim' : k === 2 ? 'abstencao' : 'nao')
          : (k % 2 ? 'sim' : 'nao');
      await must('voto', call('POST', '/voting/cast', { token: t, body: { agendaItemId: it.id, choice } }));
    }
    await must('encerrar votação', call('PATCH', `/voting/close/${it.id}`, { token: P }));
  }
  await must('encerrar sessão', call('PATCH', `/sessions/${s.id}/end`, { token: P }));
  console.log(`  ✔ ${number}ª Sessão Ordinária (${daysAgo(ago)}) · ${created.length} votações`);
}

step('Sessão agendada para a demonstração ao vivo');
number++;
const live = await must('criar sessão', call('POST', '/sessions', { token: P, body: { chamberId, number, type: 'ordinaria', date: daysAgo(0) } }));
for (const [idx, [num, type, title, votingType]] of PAUTA_AO_VIVO.entries()) {
  const author = people[1 + (idx % (people.length - 1))];
  await must('criar matéria', call('POST', '/agenda', {
    token: P,
    body: { sessionId: live.id, chamberId, number: num, type, title, authorName: author.name, authorUserId: author.id, votingType, quorumMinimum: 5, orderIndex: idx },
  }));
}
console.log(`  ✔ ${number}ª Sessão Ordinária (agendada) · ${PAUTA_AO_VIVO.length} matérias`);

// ── acessos ─────────────────────────────────────────────────────────────────
console.log(`
════════════════════════════════════════════════════════════════════
  CÂMARA DE DEMONSTRAÇÃO CRIADA · ${CHAMBER.name}
════════════════════════════════════════════════════════════════════
  Portal público:  /publico/${chamberId}

  Painel do presidente (web)
    E-mail:  ${PRES.email}
    Senha:   ${presPass}
    2FA:     cadastre no app autenticador a chave  ${mfaSetup.secret}
             (ou o link: ${mfaSetup.otpauthUrl})

  PINs dos tablets (o app pede o PIN do parlamentar)
${people.map((p) => `    ${p.pin}  ${p.name}${p.president ? ' (presidente)' : ''}`).join('\n')}

  Guarde estes dados num gerenciador de senhas: não ficam salvos em lugar nenhum.
  Tablets reais precisam ser aprovados pelo presidente na primeira entrada.
════════════════════════════════════════════════════════════════════`);
