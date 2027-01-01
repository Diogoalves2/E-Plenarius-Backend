// Testes ponta a ponta de segurança e votação. Rodam no CI (GitHub Actions) contra um
// Postgres descartável — NUNCA contra produção: votos e auditoria são imutáveis.
//
//   E2E_API=http://127.0.0.1:3001/api \
//   E2E_PSQL="psql postgresql://user:pass@localhost:5432/db" \
//   node test/e2e.mjs <superadminEmail> <superadminSenha>
import { execSync } from 'node:child_process';
import { createHmac } from 'node:crypto';

const B = process.env.E2E_API ?? 'http://127.0.0.1:3001/api';
const WS = B.replace(/\/api\/?$/, '');
const PSQL = process.env.E2E_PSQL;
if (!PSQL) { console.error('Defina E2E_PSQL'); process.exit(2); }
const [, , SA_EMAIL, SA_PASS] = process.argv;

let pass = 0, fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass++; console.log(`  ✔ ${label}`); }
  else { fail++; console.log(`  ✘ ${label} ${extra}`); }
};
async function call(method, path, { token, body, headers } = {}) {
  const res = await fetch(B + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}
const psql = (sql) => {
  try {
    return { out: execSync(`${PSQL} -tAc ${JSON.stringify(sql)}`, { stdio: 'pipe' }).toString().trim(), err: null };
  } catch (e) { return { out: null, err: e.stderr.toString() }; }
};
// TOTP (RFC 6238) igual ao do app autenticador, para os testes passarem pela 2FA.
const b32 = (s) => { let bits = 0, v = 0; const out = []; for (const c of s) { v = (v << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c); bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); };
const totp = (secret, offset = 0) => {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset));
  const h = createHmac('sha1', b32(secret)).update(msg).digest(); const o = h[19] & 15;
  return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6).padStart(6, '0');
};
// Superadmin/presidente: 1º login cadastra a 2FA e guarda o "confiar neste computador".
const mfa = {};
const enroll = async (identifier, mfaToken, headers) => {
  const setup = (await call('POST', '/auth/mfa/setup', { body: { mfaToken } })).data;
  const en = (await call('POST', '/auth/mfa/enable', { body: { mfaToken, code: totp(setup.secret), remember: true }, headers })).data;
  mfa[identifier] = { secret: setup.secret, trust: en.trustToken, recovery: en.recoveryCodes, usedCode: totp(setup.secret) };
  return en;
};
const login = async (identifier, password) => {
  const r = (await call('POST', '/auth/login', { body: { identifier, password, trustToken: mfa[identifier]?.trust } })).data;
  return r?.mfaSetupRequired ? enroll(identifier, r.mfaToken) : r;
};
const KEY1 = 'k1'.padEnd(40, 'a'), KEY2 = 'k2'.padEnd(40, 'b'), KEY3 = 'k3'.padEnd(40, 'c'), KEY4 = 'k4'.padEnd(40, 'd');

console.log('\n[setup]');
const sa = await login(SA_EMAIL, SA_PASS);
ok(!!sa?.accessToken, 'login superadmin');
const A = (await call('POST', '/chambers/setup', { token: sa.accessToken, body: { name: 'Camara Alfa', city: 'Alfa', state: 'PB', presidenteName: 'Pres Alfa', presidenteEmail: 'pa@t.com', presidentePassword: 'senhaAlfa123' } })).data;
const Bc = (await call('POST', '/chambers/setup', { token: sa.accessToken, body: { name: 'Camara Beta', city: 'Beta', state: 'PB', presidenteName: 'Pres Beta', presidenteEmail: 'pb@t.com', presidentePassword: 'senhaBeta123' } })).data;
const chA = A.chamber.id, chB = Bc.chamber.id;
const pA = await login('pa@t.com', 'senhaAlfa123');
const pB = await login('pb@t.com', 'senhaBeta123');
ok(pA?.accessToken && pB?.accessToken, 'login presidentes A e B');

console.log('\n[2FA: superadmin e presidente]');
const PROXY = { 'x-eplen-proxy': process.env.E2E_WEB_PROXY_SECRET ?? '', 'x-eplen-client-ip': '203.0.113.7' };
const s0 = (await call('POST', '/auth/login', { body: { identifier: 'pa@t.com', password: 'senhaAlfa123' } })).data;
ok(s0.mfaRequired === true && !s0.accessToken && !s0.refreshToken, 'presidente com 2FA: senha sozinha não entrega token');
ok((await call('GET', '/users/me', { token: s0.mfaToken })).status === 401, 'token da etapa de 2FA não vale como acesso');
ok((await call('POST', '/auth/mfa/verify', { body: { mfaToken: s0.mfaToken, code: mfa['pa@t.com'].usedCode } })).status === 401, 'mesmo código não é aceito duas vezes');
const s1 = await call('POST', '/auth/mfa/verify', { body: { mfaToken: s0.mfaToken, code: mfa['pa@t.com'].recovery[0] } });
ok(s1.status === 200 && s1.data.accessToken && s1.data.usedRecoveryCode, 'código de recuperação entra uma vez');
ok((await call('POST', '/auth/mfa/verify', { body: { mfaToken: s0.mfaToken, code: mfa['pa@t.com'].recovery[0] } })).status === 401, 'código de recuperação usado não serve de novo');
const st0 = (await call('GET', '/auth/mfa/status', { token: pA.accessToken })).data;
ok(st0.required && st0.enabled && st0.recoveryCodesLeft === 9, 'status da 2FA', JSON.stringify(st0));
ok((await call('POST', '/auth/login', { body: { identifier: 'pa@t.com', password: 'senhaAlfa123', trustToken: mfa['pb@t.com'].trust } })).data.mfaRequired,
  '"confiar neste computador" de outro usuário não vale');
const sT = (await call('POST', '/auth/login', { body: { identifier: 'pa@t.com', password: 'senhaAlfa123', trustToken: mfa['pa@t.com'].trust } })).data;
ok(!!sT.accessToken && !sT.mfaToken, 'o próprio "confiar neste computador" dispensa o código por 30 dias');
const sB = (await call('POST', '/auth/login', { body: { identifier: 'pb@t.com', password: 'senhaBeta123' } })).data;
const lockSt = [];
for (let i = 0; i < 6; i++) lockSt.push((await call('POST', '/auth/mfa/verify', { body: { mfaToken: sB.mfaToken, code: '000000' } })).status);
ok(lockSt.slice(0, 5).every(s => s === 401) && lockSt[5] === 429, 'bloqueio após 5 códigos errados', lockSt.join(','));
ok((await call('POST', `/auth/mfa/reset/${pA.user.id}`, { token: pA.accessToken })).status === 403, 'presidente não redefine 2FA');
ok((await call('POST', `/auth/mfa/reset/${pA.user.id}`, { token: sa.accessToken })).status === 200, 'superadmin redefine 2FA (celular perdido)');
const s2 = (await call('POST', '/auth/login', { body: { identifier: 'pa@t.com', password: 'senhaAlfa123', trustToken: mfa['pa@t.com'].trust } })).data;
ok(s2.mfaSetupRequired === true, 'após redefinir, "confiar neste computador" perde validade e pede novo cadastro');
const re = await enroll('pa@t.com', s2.mfaToken, PROXY);
ok(re.accessToken && re.recoveryCodes?.length === 10, 'novo cadastro da 2FA');
const audMfa = (await call('GET', `/audit/chamber/${chA}?limit=1000`, { token: re.accessToken })).data;
ok(['auth:mfa_enabled', 'auth:mfa_recovery_used', 'auth:mfa_reset'].every(a => audMfa.some(l => l.action === a)), 'eventos da 2FA na auditoria');
ok(audMfa.some(l => l.action === 'auth:mfa_enabled' && l.ipAddress === '203.0.113.7'), 'IP real repassado pelo painel (segredo compartilhado)');
const s3 = (await call('POST', '/auth/login', { body: { identifier: 'pa@t.com', password: 'senhaAlfa123' } })).data;
await call('POST', '/auth/mfa/verify', { body: { mfaToken: s3.mfaToken, code: re.recoveryCodes[0] }, headers: { 'x-eplen-proxy': 'x'.repeat(48), 'x-eplen-client-ip': '198.51.100.9' } });
const audIp = (await call('GET', `/audit/chamber/${chA}?limit=1000`, { token: re.accessToken })).data;
ok(!audIp.some(l => l.ipAddress === '198.51.100.9'), 'cabeçalho de IP sem o segredo é ignorado');

console.log('\n[isolamento entre câmaras]');
const mk = (n) => call('POST', '/users', { token: pA.accessToken, body: { chamberId: chA, name: `Ver ${n}`, email: `v${n}@t.com`, password: 'senhaVer123', role: 'vereador' } });
const v1 = (await mk(1)).data, v2 = (await mk(2)).data, v3 = (await mk(3)).data;
ok(v1?.id && v2?.id && v3?.id, 'presidente A cria 3 vereadores');
ok((await call('POST', '/users', { token: pB.accessToken, body: { chamberId: chA, name: 'Intruso', email: 'x@t.com', password: 'senhaVer123', role: 'vereador' } })).status === 403, 'presidente B não cria usuário na câmara A');
ok((await call('PATCH', `/users/${v1.id}`, { token: pB.accessToken, body: { name: 'hack' } })).status === 403, 'presidente B não edita vereador de A');
ok((await call('PATCH', `/users/${v1.id}`, { token: pA.accessToken, body: { role: 'superadmin' } })).status === 400, 'role superadmin rejeitado no PATCH');
ok((await call('PATCH', `/users/${v1.id}`, { token: pA.accessToken, body: { passwordHash: 'x' } })).status === 400, 'campo passwordHash rejeitado no PATCH');
ok((await call('GET', `/users/${v1.id}`, { token: pB.accessToken })).status === 403, 'presidente B não lê vereador de A');
const pubUsers = (await call('GET', `/users/chamber/${chA}`)).data;
ok(Array.isArray(pubUsers) && pubUsers.every(u => !('email' in u)), 'lista pública sem e-mail');

console.log('\n[PIN 6 dígitos]');
ok((await call('PATCH', `/users/${v1.id}/pin`, { token: pA.accessToken, body: { pin: '1234' } })).status === 400, 'PIN de 4 dígitos rejeitado');
ok((await call('PATCH', `/users/${v1.id}/pin`, { token: pA.accessToken, body: { pin: '111111' } })).status === 400, 'PIN repetido rejeitado');
ok((await call('PATCH', `/users/${v1.id}/pin`, { token: pA.accessToken, body: { pin: '123456' } })).status === 400, 'PIN sequencial rejeitado');
ok((await call('PATCH', `/users/${v1.id}/pin`, { token: pA.accessToken, body: { pin: '482913' } })).status === 200, 'PIN válido aceito');

console.log('\n[sessão]');
const sess = (await call('POST', '/sessions', { token: pA.accessToken, body: { chamberId: chA, number: 1, type: 'ordinaria', date: '2026-10-18' } })).data;
ok((await call('POST', '/sessions', { token: pB.accessToken, body: { chamberId: chA, number: 9, type: 'ordinaria', date: '2026-10-18' } })).status === 403, 'presidente B não cria sessão em A');
ok((await call('PATCH', `/sessions/${sess.id}/start`, { token: pB.accessToken })).status === 403, 'presidente B não inicia sessão de A');
ok((await call('PATCH', `/sessions/${sess.id}/start`, { token: pA.accessToken })).status === 200, 'presidente A inicia sessão');
ok((await call('GET', `/sessions/${sess.id}`)).data?.phase === 'abertura', 'sessão inicia na fase Abertura do roteiro');
ok((await call('POST', `/sessions/${sess.id}/presence`, { token: pA.accessToken })).status === 201, 'presidente A confirma presença (quórum)');
ok((await call('POST', `/expediente/sessions/${sess.id}/inscricoes/abrir/grande`, { token: pB.accessToken })).status === 403, 'presidente B não abre expediente de A');

console.log('\n[tablets]');
const ml = (pin, deviceKey) => call('POST', '/auth/mobile-login', { body: { userId: v1.id, pin, deviceKey, deviceName: 'Teste' } });
ok((await call('POST', '/auth/mobile-login', { body: { userId: v1.id, pin: '482913' } })).status === 400, 'login mobile sem deviceKey rejeitado (app antigo)');
ok((await ml('000000', KEY2)).status === 401, 'tablet novo + PIN errado = 401 (não registra)');
const r1 = await ml('482913', KEY1);
ok(r1.status === 403 && /código/i.test(r1.data?.message), 'tablet novo + PIN certo = pendente', JSON.stringify(r1.data));
const devs = (await call('GET', `/devices/chamber/${chA}`, { token: pA.accessToken })).data;
ok(devs?.length === 1 && devs[0].status === 'pendente' && !('keyHash' in devs[0]), 'presidente vê 1 tablet pendente (sem keyHash)');
ok((await call('GET', `/devices/chamber/${chA}`, { token: pB.accessToken })).status === 403, 'presidente B não vê tablets de A');
ok((await call('PATCH', `/devices/${devs[0].id}/approve`, { token: pB.accessToken, body: {} })).status === 403, 'presidente B não aprova tablet de A');
ok((await call('PATCH', `/devices/${devs[0].id}/approve`, { token: pA.accessToken, body: { label: 'Tablet 1' } })).status === 200, 'presidente A aprova tablet');
const mob = (await ml('482913', KEY1)).data;
ok(!!mob?.accessToken, 'login mobile com tablet aprovado');

console.log('\n[pauta + voto secreto]');
const item = (await call('POST', '/agenda', { token: pA.accessToken, body: { sessionId: sess.id, chamberId: chB, number: 'PL 1/2026', type: 'Projeto de Lei', title: 'Secreto', authorName: 'X', votingType: 'secreta', quorumMinimum: 1, orderIndex: 0 } })).data;
ok(item?.chamberId === chA, 'chamberId da pauta vem da sessão (spoof para B ignorado)');
ok((await call('PATCH', `/voting/open/${item.id}`, { token: pB.accessToken })).status === 403, 'presidente B não abre votação de A');
ok((await call('PATCH', `/voting/open/${item.id}`, { token: pA.accessToken })).status === 200, 'presidente A abre votação secreta');
ok((await call('POST', '/voting/cast', { token: mob.accessToken, body: { agendaItemId: item.id, choice: 'sim' } })).status === 403, 'voto sem presença bloqueado');
ok((await call('POST', `/sessions/${sess.id}/presence`, { token: mob.accessToken })).status === 201, 'v1 confirma presença');
const vote1 = await call('POST', '/voting/cast', { token: mob.accessToken, body: { agendaItemId: item.id, choice: 'sim' } });
ok(vote1.status === 201 && /^0x[0-9a-f]{16}$/.test(vote1.data?.hash), 'v1 vota (comprovante 0x+16hex)');
ok((await call('POST', '/voting/cast', { token: mob.accessToken, body: { agendaItemId: item.id, choice: 'nao' } })).status === 409, 'voto duplo = 409');
const w2 = await login('v2@t.com', 'senhaVer123'), w3 = await login('v3@t.com', 'senhaVer123');
const tablet = async (u, pin, key) => {
  await call('PATCH', `/users/${u.id}/pin`, { token: pA.accessToken, body: { pin } });
  await call('POST', '/auth/mobile-login', { body: { userId: u.id, pin, deviceKey: key, deviceName: 'Tablet' } });
  const pend = (await call('GET', `/devices/chamber/${chA}`, { token: pA.accessToken })).data.filter(d => d.status === 'pendente');
  for (const d of pend) await call('PATCH', `/devices/${d.id}/approve`, { token: pA.accessToken, body: {} });
  return (await call('POST', '/auth/mobile-login', { body: { userId: u.id, pin, deviceKey: key, deviceName: 'Tablet' } })).data;
};
const t2 = await tablet(v2, '582941', KEY3), t3 = await tablet(v3, '627381', KEY4);
ok(!!t2?.accessToken && !!t3?.accessToken, 'vereadores 2 e 3 entram pelos tablets aprovados');
const webPres = await call('POST', `/sessions/${sess.id}/presence`, { token: w2.accessToken });
ok(webPres.status === 403 && webPres.data?.code === 'DEVICE_REQUIRED', 'vereador não marca presença pelo navegador (só tablet)', JSON.stringify(webPres.data));
const webVote = await call('POST', '/voting/cast', { token: w2.accessToken, body: { agendaItemId: item.id, choice: 'sim' } });
ok(webVote.status === 403 && webVote.data?.code === 'DEVICE_REQUIRED', 'vereador não vota pelo navegador (só tablet)');
await call('POST', `/sessions/${sess.id}/presence`, { token: t2.accessToken });
await call('POST', `/sessions/${sess.id}/presence`, { token: t3.accessToken });
const conc = await Promise.all([
  call('POST', '/voting/cast', { token: t2.accessToken, body: { agendaItemId: item.id, choice: 'nao' } }),
  call('POST', '/voting/cast', { token: t3.accessToken, body: { agendaItemId: item.id, choice: 'sim' } }),
  call('POST', '/voting/cast', { token: t3.accessToken, body: { agendaItemId: item.id, choice: 'sim' } }),
]);
ok(conc.filter(c => c.status === 201).length === 2 && conc.filter(c => c.status === 409).length === 1, 'votos simultâneos: 2 aceitos, duplicado 409', conc.map(c => c.status).join(','));
const pub = (await call('GET', `/agenda/${item.id}`)).data;
ok(pub.votesYes === null && pub.votesTotal === 3 && pub.countsHidden === true, 'placar secreto oculto durante votação (total=3)', JSON.stringify({ y: pub.votesYes, t: pub.votesTotal }));
const vl = (await call('GET', `/voting/item/${item.id}/votes`, { token: pA.accessToken })).data;
ok(vl.length === 3 && vl.every(v => v.choice === 'secreta'), 'lista de votos não revela escolha');
const dbChoices = psql(`SELECT string_agg(choice, ',') FROM votes WHERE "agendaItemId"='${item.id}'`).out;
ok(dbChoices === 'secreta,secreta,secreta', 'banco não guarda escolha individual secreta', dbChoices);
const closed = (await call('PATCH', `/voting/close/${item.id}`, { token: pA.accessToken })).data;
ok(closed.votesYes === 2 && closed.votesNo === 1 && closed.status === 'aprovado' && /^[0-9a-f]{64}$/.test(closed.resultHash), 'encerramento revela placar 2x1 + resultHash');
const ver = (await call('GET', `/voting/item/${item.id}/verify`, { token: pA.accessToken })).data;
ok(ver.valid === true, 'verificação da votação: íntegra', JSON.stringify(ver.problems));

console.log('\n[votação aberta]');
const item2 = (await call('POST', '/agenda', { token: pA.accessToken, body: { sessionId: sess.id, chamberId: chA, number: 'PL 2/2026', type: 'Projeto de Lei', title: 'Aberto', authorName: 'X', votingType: 'aberta', quorumMinimum: 1, orderIndex: 1 } })).data;
await call('PATCH', `/voting/open/${item2.id}`, { token: pA.accessToken });
await call('POST', '/voting/cast', { token: t2.accessToken, body: { agendaItemId: item2.id, choice: 'sim' } });
await call('POST', '/voting/cast', { token: t3.accessToken, body: { agendaItemId: item2.id, choice: 'abstencao' } });
const pub2 = (await call('GET', `/agenda/${item2.id}`)).data;
ok(pub2.votesYes === 1 && pub2.countsHidden === false, 'votação aberta mostra placar parcial');
await call('PATCH', `/voting/close/${item2.id}`, { token: pA.accessToken });
ok((await call('GET', `/voting/item/${item2.id}/verify`, { token: pA.accessToken })).data.valid === true, 'verificação votação aberta: íntegra');

console.log('\n[regimento: quórum, maiorias, presidente, PIN]');
const agendaItem = (fields) => call('POST', '/agenda', { token: pA.accessToken, body: { sessionId: sess.id, chamberId: chA, number: 'X', type: 'Projeto de Lei', title: 'T', authorName: 'X', votingType: 'aberta', quorumMinimum: 1, orderIndex: 9, ...fields } });
const rules0 = (await call('GET', `/chambers/${chA}/settings`, { token: pA.accessToken })).data;
ok(rules0.seats === 4 && rules0.defaultQuorum === 3 && rules0.sessionPhases.length === 7, 'regras padrão: 4 cadeiras (membros ativos), quórum 3, roteiro de 7 fases', JSON.stringify({ s: rules0.seats, q: rules0.defaultQuorum }));
ok((await call('PATCH', `/chambers/${chA}/settings`, { token: pB.accessToken, body: { totalSeats: 9 } })).status === 403, 'presidente B não altera regimento de A');
ok((await call('PATCH', `/chambers/${chA}/settings`, { token: pA.accessToken, body: { totalSeats: 99, majorityByType: { X: 'qualquer' } } })).status === 400, 'maioria inválida rejeitada');
const rules1 = (await call('PATCH', `/chambers/${chA}/settings`, { token: pA.accessToken, body: { totalSeats: 5, presidentVoteRule: 'tie_only', majorityByType: { 'Emenda à Lei Orgânica': 'dois_tercos' } } })).data;
ok(rules1.seats === 5 && rules1.presidentVoteRule === 'tie_only', 'presidente A configura 5 cadeiras e voto do presidente só no desempate');

const qItem = (await agendaItem({ title: 'Quórum alto', quorumMinimum: 9 })).data;
const qOpen = await call('PATCH', `/voting/open/${qItem.id}`, { token: pA.accessToken });
ok(qOpen.status === 400 && /Quórum insuficiente/.test(qOpen.data?.message), 'votação sem quórum não abre', qOpen.data?.message);

const eItem = (await agendaItem({ type: 'Emenda à Lei Orgânica', title: 'Emenda' })).data;
ok(eItem.majority === 'dois_tercos', 'maioria padrão por tipo de matéria (Emenda → 2/3)');
await call('PATCH', `/voting/open/${eItem.id}`, { token: pA.accessToken });
for (const t of [mob, t2, t3]) await call('POST', '/voting/cast', { token: t.accessToken, body: { agendaItemId: eItem.id, choice: 'sim' } });
const eClosed = (await call('PATCH', `/voting/close/${eItem.id}`, { token: pA.accessToken })).data;
ok(eClosed.status === 'rejeitado' && eClosed.requiredVotes === 4 && /exige 4 de 5/.test(eClosed.resultExplanation), '3 SIM não aprovam 2/3 de 5 cadeiras (exige 4)', eClosed.resultExplanation);

const tItem = (await agendaItem({ title: 'Empate' })).data;
await call('PATCH', `/voting/open/${tItem.id}`, { token: pA.accessToken });
await call('POST', '/voting/cast', { token: t2.accessToken, body: { agendaItemId: tItem.id, choice: 'sim' } });
const presEarly = await call('POST', '/voting/cast', { token: pA.accessToken, body: { agendaItemId: tItem.id, choice: 'sim' } });
ok(presEarly.status === 403 && /empate/.test(presEarly.data?.message), 'presidente não vota sem empate (regra tie_only)', presEarly.data?.message);
await call('POST', '/voting/cast', { token: t3.accessToken, body: { agendaItemId: tItem.id, choice: 'nao' } });
const tieClose = await call('PATCH', `/voting/close/${tItem.id}`, { token: pA.accessToken });
ok(tieClose.status === 409 && tieClose.data?.code === 'TIE_NEEDS_PRESIDENT', 'empate exige voto do presidente antes de encerrar', JSON.stringify(tieClose.data));
ok((await call('POST', '/voting/cast', { token: pA.accessToken, body: { agendaItemId: tItem.id, choice: 'sim' } })).status === 201, 'presidente desempata');
const tClosed = (await call('PATCH', `/voting/close/${tItem.id}`, { token: pA.accessToken })).data;
ok(tClosed.status === 'aprovado' && tClosed.votesYes === 2, 'aprovado 2x1 após desempate');
ok((await call('GET', `/voting/item/${tItem.id}/verify`, { token: pA.accessToken })).data.valid === true, 'verificação com maioria/requiredVotes no hash: íntegra');

console.log('\n[vice-presidente]');
const vp = (await call('POST', '/users', { token: pA.accessToken, body: { chamberId: chA, name: 'Vice Alfa', email: 'vp@t.com', password: 'senhaVice123', role: 'vice_presidente' } })).data;
ok(vp?.role === 'vice_presidente', 'presidente cadastra vice-presidente');
await call('PATCH', `/users/${v3.id}`, { token: pA.accessToken, body: { title: '1º Secretário(a)' } });
const ordem = (await call('GET', `/users/chamber/${chA}`, { token: pA.accessToken })).data.map(u => u.name);
ok(ordem.slice(0, 5).join(',') === 'Pres Alfa,Vice Alfa,Ver 3,Ver 1,Ver 2', 'painel: Mesa Diretora primeiro, depois ordem alfabética', ordem.join(','));
const ordemTablet = (await call('GET', '/chambers/by-slug/camara-alfa/vereadores')).data.map(u => u.name);
ok(ordemTablet.join(',') === 'Pres Alfa,Vice Alfa,Ver 3,Ver 1,Ver 2', 'tablet: Mesa Diretora primeiro, depois ordem alfabética', ordemTablet.join(','));

console.log('\n[editar e excluir item da pauta]');
const edItem = (await agendaItem({ title: 'Rascunho', authorName: 'Ver 1' })).data;
ok((await call('PATCH', `/agenda/${edItem.id}`, { token: pB.accessToken, body: { title: 'hack' } })).status === 403, 'presidente de outra câmara não edita item');
ok((await call('PATCH', `/agenda/${edItem.id}`, { token: t2.accessToken, body: { title: 'x' } })).status === 403, 'vereador não edita item da pauta');
const ed = await call('PATCH', `/agenda/${edItem.id}`, { token: pA.accessToken, body: { title: 'Título corrigido', description: 'Ementa nova' } });
ok(ed.status === 200 && ed.data.title === 'Título corrigido' && ed.data.description === 'Ementa nova', 'presidente edita item pendente');
ok((await call('DELETE', `/agenda/${edItem.id}`, { token: pA.accessToken })).status === 200
  && (await call('GET', `/agenda/${edItem.id}`)).status === 404, 'presidente exclui item pendente');
ok((await call('PATCH', `/agenda/${item.id}`, { token: pA.accessToken, body: { title: 'mudado' } })).status === 400, 'item já votado não pode ser editado');
ok((await call('DELETE', `/agenda/${item.id}`, { token: pA.accessToken })).status === 400, 'item já votado não pode ser excluído');

console.log('\n[leitura da matéria no telão]');
const rItem = (await agendaItem({ title: 'Leitura', authorName: 'Ver 3' })).data;
ok(rItem.authorUserId === v3.id, 'autoria digitada com o nome do vereador fica vinculada ao cadastro', rItem.authorUserId);
ok((await agendaItem({ authorName: 'Pres Beta', authorUserId: pB.user.id })).status === 400, 'autor de outra câmara é recusado');
const lkItem = (await agendaItem({ title: 'Vínculo', authorName: 'Ver 1' })).data;
const lk = (await call('PATCH', `/agenda/${lkItem.id}`, { token: pA.accessToken, body: { authorName: 'Comissão de Finanças' } })).data;
const lk2 = (await call('PATCH', `/agenda/${lkItem.id}`, { token: pA.accessToken, body: { authorName: 'Ver 2', authorUserId: v2.id } })).data;
ok(lkItem.authorUserId === v1.id && lk.authorUserId == null && lk2.authorUserId === v2.id, 'editar o autor refaz o vínculo', [lkItem.authorUserId, lk.authorUserId, lk2.authorUserId].join(','));
await call('DELETE', `/agenda/${lkItem.id}`, { token: pA.accessToken });
ok((await call('PATCH', `/voting/present/${rItem.id}`, { token: t2.accessToken })).status === 403, 'vereador comum não exibe matéria no telão');
const pr = await call('PATCH', `/voting/present/${rItem.id}`, { token: t3.accessToken });
ok(pr.status === 200 && pr.data?.author?.kind === 'vereador' && pr.data.author.name === 'Ver 3' && pr.data.author.cargo === '1º Secretário(a)',
  '1º secretário exibe a matéria; autor vereador identificado com cargo', JSON.stringify(pr.data?.author));
ok((await call('GET', `/voting/present/session/${sess.id}`)).data?.item?.id === rItem.id, 'telão consulta a matéria em leitura');
const exItem = (await agendaItem({ title: 'Do Executivo', authorName: 'Executivo Municipal' })).data;
const pe = await call('PATCH', `/voting/present/${exItem.id}`, { token: pA.accessToken });
ok(pe.data?.author?.kind === 'executivo' && /^Prefeitura Municipal de /.test(pe.data.author.name), 'autoria do Executivo vira a prefeitura da cidade', pe.data?.author?.name);
ok((await call('PATCH', `/voting/present/${exItem.id}`, { token: pB.accessToken })).status === 403, 'presidente de outra câmara não exibe matéria');
await call('PATCH', `/voting/open/${exItem.id}`, { token: pA.accessToken });
ok((await call('GET', `/voting/present/session/${sess.id}`)).data === null, 'abrir a votação tira a leitura do telão');
await call('POST', '/voting/cast', { token: t2.accessToken, body: { agendaItemId: exItem.id, choice: 'sim' } });
await call('PATCH', `/voting/close/${exItem.id}`, { token: pA.accessToken });
await call('PATCH', `/voting/present/${rItem.id}`, { token: pA.accessToken });
ok((await call('DELETE', `/voting/present/session/${sess.id}`, { token: pA.accessToken })).status === 200
  && (await call('GET', `/voting/present/session/${sess.id}`)).data === null, 'presidente tira a matéria do telão');
const vpPass = (await call('POST', '/auth/login', { body: { identifier: 'vp@t.com', password: 'senhaVice123' } })).data;
ok(vpPass.mfaSetupRequired === true && !vpPass.accessToken, 'vice-presidente: senha sozinha não entra no painel (2FA obrigatória)');
const wVp = await login('vp@t.com', 'senhaVice123');
ok(!!wVp?.accessToken, 'vice entra no painel com 2FA');
ok((await call('PATCH', `/chambers/${chA}/settings`, { token: wVp.accessToken, body: { totalSeats: 7 } })).status === 403, 'vice não altera regras do regimento');
ok((await call('POST', '/users', { token: wVp.accessToken, body: { chamberId: chA, name: 'X', email: 'x2@t.com', password: 'senhaX12345', role: 'vereador' } })).status === 403, 'vice não cadastra membros');
ok((await call('POST', '/sessions', { token: wVp.accessToken, body: { chamberId: chA, number: 5, type: 'ordinaria', date: '2026-10-18' } })).status === 403, 'vice não cria sessão');
await call('POST', `/sessions/${sess.id}/presence`, { token: wVp.accessToken });
ok((await call('DELETE', '/sessions/leave', { token: pA.accessToken })).status === 200, 'presidente sai da sessão (vice passa a presidir)');
const vItem = (await agendaItem({ title: 'Vice preside' })).data;
ok((await call('PATCH', `/voting/open/${vItem.id}`, { token: wVp.accessToken })).status === 200, 'vice abre votação');
await call('POST', '/voting/cast', { token: t2.accessToken, body: { agendaItemId: vItem.id, choice: 'sim' } });
const vpEarly = await call('POST', '/voting/cast', { token: wVp.accessToken, body: { agendaItemId: vItem.id, choice: 'sim' } });
ok(vpEarly.status === 403 && /quem preside/.test(vpEarly.data?.message), 'vice presidindo segue a regra do desempate', vpEarly.data?.message);
await call('POST', '/voting/cast', { token: t3.accessToken, body: { agendaItemId: vItem.id, choice: 'nao' } });
const vTie = await call('PATCH', `/voting/close/${vItem.id}`, { token: wVp.accessToken });
ok(vTie.status === 409 && vTie.data?.code === 'TIE_NEEDS_PRESIDENT', 'empate exige voto de quem preside (vice)');
ok((await call('POST', '/voting/cast', { token: wVp.accessToken, body: { agendaItemId: vItem.id, choice: 'nao' } })).status === 201, 'vice desempata');
ok((await call('PATCH', `/voting/close/${vItem.id}`, { token: wVp.accessToken })).data?.status === 'rejeitado', 'vice encerra a votação (rejeitado 1x2)');
ok((await call('PATCH', `/sessions/${sess.id}/phase`, { token: wVp.accessToken, body: { phase: 'ordem_do_dia' } })).status === 200, 'vice conduz o roteiro');
ok((await call('POST', `/sessions/${sess.id}/presence`, { token: pA.accessToken })).status === 201, 'presidente volta à sessão');
const vItem2 = (await agendaItem({ title: 'Vice vota como membro' })).data;
await call('PATCH', `/voting/open/${vItem2.id}`, { token: pA.accessToken });
ok((await call('POST', '/voting/cast', { token: wVp.accessToken, body: { agendaItemId: vItem2.id, choice: 'sim' } })).status === 201, 'com o presidente presente, vice vota normalmente');
await call('PATCH', `/voting/close/${vItem2.id}`, { token: pA.accessToken });

await call('PATCH', `/chambers/${chA}/settings`, { token: pA.accessToken, body: { requirePinToVote: true } });
const pItem = (await agendaItem({ title: 'PIN' })).data;
await call('PATCH', `/voting/open/${pItem.id}`, { token: pA.accessToken });
const noPin = await call('POST', '/voting/cast', { token: mob.accessToken, body: { agendaItemId: pItem.id, choice: 'sim' } });
ok(noPin.status === 400 && noPin.data?.code === 'PIN_REQUIRED', 'câmara exige PIN: voto sem PIN recusado');
ok((await call('POST', '/voting/cast', { token: mob.accessToken, body: { agendaItemId: pItem.id, choice: 'sim', pin: '000000' } })).status === 401, 'PIN errado recusado');
ok((await call('POST', '/voting/cast', { token: mob.accessToken, body: { agendaItemId: pItem.id, choice: 'sim', pin: '482913' } })).status === 201, 'voto confirmado com PIN correto');
await call('PATCH', `/voting/close/${pItem.id}`, { token: pA.accessToken });
await call('PATCH', `/chambers/${chA}/settings`, { token: pA.accessToken, body: { requirePinToVote: false, presidentVoteRule: 'always' } });

const semRede = await call('PATCH', `/chambers/${chA}/settings`, { token: pA.accessToken, body: { votingNetworkOnly: true, votingNetworks: [] } });
ok(semRede.status === 400, 'restringir à rede exige ao menos uma rede cadastrada');
ok((await call('PATCH', `/chambers/${chA}/settings`, { token: pA.accessToken, body: { votingNetworks: ['999.1.1.1'] } })).status === 400, 'rede inválida recusada');
const myIp = (await call('GET', `/chambers/${chA}/my-ip`, { token: pA.accessToken })).data?.ip;
ok(!!myIp, 'painel descobre o IP atual da Câmara', String(myIp));
await call('PATCH', `/chambers/${chA}/settings`, { token: pA.accessToken, body: { votingNetworkOnly: true, votingNetworks: ['203.0.113.0/24'] } });
const fora = await call('POST', `/sessions/${sess.id}/presence`, { token: t2.accessToken });
ok(fora.status === 403 && fora.data?.code === 'NETWORK_NOT_ALLOWED', 'fora da rede da Câmara: presença recusada', JSON.stringify(fora.data));
const nItem = (await agendaItem({ title: 'Rede' })).data;
await call('PATCH', `/voting/open/${nItem.id}`, { token: pA.accessToken });
ok((await call('POST', '/voting/cast', { token: t2.accessToken, body: { agendaItemId: nItem.id, choice: 'sim' } })).data?.code === 'NETWORK_NOT_ALLOWED', 'fora da rede da Câmara: voto recusado');
await call('PATCH', `/chambers/${chA}/settings`, { token: pA.accessToken, body: { votingNetworks: ['203.0.113.0/24', myIp] } });
ok((await call('POST', '/voting/cast', { token: t2.accessToken, body: { agendaItemId: nItem.id, choice: 'sim' } })).status === 201, 'na rede da Câmara: voto aceito');
await call('PATCH', `/voting/close/${nItem.id}`, { token: pA.accessToken });
const pubCam = (await call('GET', `/chambers/${chA}`)).data;
ok(!('votingNetworks' in pubCam), 'rota pública da câmara não revela as redes cadastradas');
await call('PATCH', `/chambers/${chA}/settings`, { token: pA.accessToken, body: { votingNetworkOnly: false } });
ok((await call('POST', `/expediente/sessions/${sess.id}/aparte/solicitar`, { token: pA.accessToken })).status === 403, 'aparte só para membros (presidente concede, não pede)');
const stream = (body) => call('PATCH', `/sessions/${sess.id}/stream`, { token: pA.accessToken, body });
ok((await stream({ youtubeUrl: 'javascript:alert(1)' })).status === 400, 'transmissão: link javascript: recusado');
ok((await stream({ youtubeUrl: 'https://youtube.com.golpe.com/watch?v=abcdefg' })).status === 400, 'transmissão: domínio falso recusado');
ok((await stream({ youtubeThumbnailUrl: 'https://golpe.com/capa.png' })).status === 400, 'transmissão: capa de site externo recusada');
ok((await stream({ youtubeUrl: 'https://www.youtube.com/@camaraalfa/live', youtubeThumbnailUrl: null })).status === 200, 'transmissão: link do canal ao vivo aceito');
ok((await call('PATCH', `/users/${v1.id}`, { token: pA.accessToken, body: { username: 'pb@t.com' } })).status === 400, 'usuário não pode imitar e-mail de outra pessoa');
ok((await call('PATCH', '/users/me', { token: w3.accessToken, body: { username: 'nome com espaço' } })).status === 400, 'usuário com espaço recusado');
ok((await call('PATCH', '/users/me', { token: w3.accessToken, body: { username: 'ver.tres' } })).status === 200, 'usuário válido aceito');

console.log('\n[roteiro + expediente]');
ok((await call('PATCH', `/sessions/${sess.id}/phase`, { token: pB.accessToken, body: { phase: 'ordem_do_dia' } })).status === 403, 'presidente B não muda fase de A');
ok((await call('PATCH', `/sessions/${sess.id}/phase`, { token: pA.accessToken, body: { phase: 'inexistente' } })).status === 400, 'fase fora do roteiro recusada');
ok((await call('PATCH', `/sessions/${sess.id}/phase`, { token: pA.accessToken, body: { phase: 'grande_expediente' } })).data?.phase === 'grande_expediente', 'presidente avança para Grande Expediente');
await call('POST', `/expediente/sessions/${sess.id}/inscricoes/abrir/grande`, { token: pA.accessToken });
ok((await call('POST', `/expediente/sessions/${sess.id}/inscrever`, { token: w3.accessToken, body: { tipo: 'grande' } })).status === 201, 'vereador se inscreve no expediente');
const insc = (await call('GET', `/expediente/sessions/${sess.id}/inscritos`, { token: pA.accessToken })).data;
ok((await call('POST', `/expediente/sessions/${sess.id}/liberar/${insc[0].id}`, { token: pA.accessToken })).status === 201, 'presidente libera a fala');
await new Promise(r => setTimeout(r, 1200));
ok((await call('POST', `/expediente/sessions/${sess.id}/encerrar`, { token: pA.accessToken })).status === 200, 'presidente encerra a fala');
// Fala sem limite de tempo: cronômetro crescente, só o presidente encerra
await call('POST', `/expediente/sessions/${sess.id}/inscrever`, { token: w3.accessToken, body: { tipo: 'grande' } });
const inscL = (await call('GET', `/expediente/sessions/${sess.id}/inscritos`, { token: pA.accessToken })).data.find(i => i.status === 'aguardando');
const libL = await call('POST', `/expediente/sessions/${sess.id}/liberar/${inscL?.id}`, { token: pA.accessToken, body: { livre: true } });
ok(libL.status === 201 && libL.data?.livre === true && libL.data?.duracao === 0, 'presidente libera fala sem limite de tempo', libL.status);
await new Promise(r => setTimeout(r, 2300));
const atL = (await call('GET', `/expediente/sessions/${sess.id}/ativo`, { token: pA.accessToken })).data?.ativo;
ok(atL?.livre === true && atL?.tempoRestante >= 2, 'fala livre: cronômetro conta para cima', JSON.stringify(atL?.tempoRestante));
ok((await call('POST', `/expediente/sessions/${sess.id}/ajustar`, { token: pA.accessToken, body: { delta: 1 } })).status === 400, 'fala livre: não há tempo a ajustar');
ok((await call('POST', `/expediente/sessions/${sess.id}/encerrar`, { token: pA.accessToken })).status === 200, 'presidente encerra a fala livre');
await call('PATCH', `/sessions/${sess.id}/phase`, { token: pA.accessToken, body: { phase: 'ordem_do_dia' } });

console.log('\n[socket: placar secreto]');
const { io } = await import('socket.io-client');
const sItem = (await call('POST', '/agenda', { token: pA.accessToken, body: { sessionId: sess.id, chamberId: chA, number: 'PL 3/2026', type: 'Projeto de Lei', title: 'Socket secreto', authorName: 'X', votingType: 'secreta', quorumMinimum: 1, orderIndex: 2 } })).data;
const events = [];
const sock = io(`${WS}/voting`, { transports: ['websocket'] }); // visitante (telão)
await new Promise(r => sock.on('connect', r));
sock.emit('session:join', { sessionId: sess.id });
for (const ev of ['voting:opened', 'vote:cast', 'voting:closed']) sock.on(ev, d => events.push([ev, d]));
await new Promise(r => setTimeout(r, 300));
await call('PATCH', `/voting/open/${sItem.id}`, { token: pA.accessToken });
await call('POST', '/voting/cast', { token: t3.accessToken, body: { agendaItemId: sItem.id, choice: 'nao' } });
const late = io(`${WS}/voting`, { transports: ['websocket'] }); // entra no meio da votação
const lateState = await new Promise(r => { late.on('connect', () => late.emit('session:join', { sessionId: sess.id })); late.on('voting:state', r); });
await call('PATCH', `/voting/close/${sItem.id}`, { token: pA.accessToken });
await new Promise(r => setTimeout(r, 800));
const sCast = events.find(e => e[0] === 'vote:cast')?.[1];
const sClosed = events.find(e => e[0] === 'voting:closed')?.[1];
ok(events.find(e => e[0] === 'voting:opened')?.[1]?.agendaItem?.countsHidden === true, 'voting:opened marca countsHidden');
ok(sCast && sCast.counts === null && sCast.totalVotes === 1 && sCast.choice === 'secreta', 'vote:cast secreto sem placar nem escolha');
ok(lateState.counts === null && lateState.item?.votesYes === null && lateState.totalVotes === 1, 'quem entra no meio não vê placar secreto');
ok(sClosed?.counts?.nao === 1 && /^[0-9a-f]{64}$/.test(sClosed?.resultHash ?? ''), 'voting:closed revela placar + resultHash');
sock.close(); late.close();

console.log('\n[degravação]');
{
  const { tmpdir } = await import('node:os');
  const { readFileSync } = await import('node:fs');
  // E2E_FFMPEG/E2E_TMP permitem gerar o áudio com o ffmpeg de um container (host sem ffmpeg)
  const wav = `${process.env.E2E_TMP ?? tmpdir()}/e2e-sessao.wav`;
  // 15 s: 3 s de "fala" (tom) + 2 s de silêncio, três vezes → 2 trechos após o corte nas pausas
  execSync(`${process.env.E2E_FFMPEG ?? 'ffmpeg'} -y -loglevel error -f lavfi -i "aevalsrc='if(lt(mod(t,5),3),0.5*sin(2*PI*440*t),0)':s=16000:d=15" -ac 1 "${wav}"`);
  const audio = readFileSync(wav);
  ok((await call('POST', `/sessions/${sess.id}/recordings`, { token: mob.accessToken, body: { fileName: 'sessao.wav', sizeBytes: audio.length } })).status === 403,
    'vereador comum não envia gravação');
  ok((await call('POST', `/sessions/${sess.id}/recordings`, { token: pB.accessToken, body: { fileName: 'sessao.wav', sizeBytes: audio.length } })).status === 403,
    'presidente de outra câmara não envia gravação');
  ok((await call('POST', `/sessions/${sess.id}/recordings`, { token: pA.accessToken, body: { fileName: 'sessao.exe', sizeBytes: 10 } })).status === 400,
    'formato não suportado recusado');
  const w3b = w3; // v3 é o 1º Secretário(a) da Mesa
  const rec = (await call('POST', `/sessions/${sess.id}/recordings`, { token: w3b.accessToken, body: { fileName: 'sessao.wav', sizeBytes: audio.length } })).data;
  ok(rec?.id && rec.partsTotal === 1, '1º Secretário inicia o envio da gravação');
  const part = await fetch(`${B}/recordings/${rec.id}/parts/0`, {
    method: 'PUT', headers: { Authorization: `Bearer ${w3b.accessToken}`, 'Content-Type': 'application/octet-stream' }, body: audio,
  });
  ok(part.status === 200, 'parte enviada', String(part.status));
  ok((await call('POST', `/recordings/${rec.id}/complete`, { token: w3b.accessToken })).status === 200, 'envio concluído');
  let det;
  for (let i = 0; i < 60; i++) {
    det = (await call('GET', `/recordings/${rec.id}`, { token: pA.accessToken })).data;
    if (['transcrito', 'erro'].includes(det.status)) break;
    await new Promise(r => setTimeout(r, 1000));
  }
  ok(det.status === 'transcrito' && det.segments.length === 2, 'áudio cortado nas pausas e transcrito (2 trechos)', `${det.status} ${det.error ?? ''} ${det.segments?.length}`);
  ok(det.segments[0].startSec === 0 && det.segments[1].startSec > 8 && det.segments[1].startSec < 10, 'trechos com tempo de início correto',
    det.segments.map(s => s.startSec.toFixed(1)).join(','));
  ok(/^\/uploads\/recordings\/[0-9a-f]{32}\.mp3$/.test(det.audioUrl) && (await fetch(`${WS}${det.audioUrl}`)).status === 200, 'áudio de revisão disponível');
  ok((await call('GET', `/recordings/${rec.id}`, { token: pB.accessToken })).status === 403, 'outra câmara não lê a degravação');
  const early = await call('POST', `/recordings/${rec.id}/approve`, { token: pA.accessToken });
  ok(early.status === 400 && /conferência/.test(early.data?.message), 'não aprova com trechos marcados sem revisão', early.data?.message);
  await call('PATCH', `/recordings/${rec.id}/segments/${det.segments[0].id}`, { token: w3b.accessToken, body: { text: 'Texto corrigido pelo secretário.', speaker: 'Ver 1' } });
  await call('PATCH', `/recordings/${rec.id}/segments/${det.segments[1].id}`, { token: w3b.accessToken, body: { reviewed: true } });
  const appr = await call('POST', `/recordings/${rec.id}/approve`, { token: w3b.accessToken });
  ok(appr.status === 200 && /^[0-9a-f]{64}$/.test(appr.data?.transcriptHash), 'degravação aprovada com hash');
  ok((await call('PATCH', `/recordings/${rec.id}/segments/${det.segments[0].id}`, { token: w3b.accessToken, body: { text: 'x' } })).status === 409, 'aprovada não pode ser editada');
  const ataD = (await call('GET', `/sessions/${sess.id}/ata`)).data;
  ok(ataD.degravacao?.hash === appr.data.transcriptHash && ataD.degravacao.trechos[0].texto === 'Texto corrigido pelo secretário.'
    && ataD.degravacao.trechos[0].orador === 'Ver 1', 'ata traz a degravação aprovada como anexo');
  const audD = (await call('GET', `/audit/session/${sess.id}`, { token: pA.accessToken })).data;
  ok(audD.some(a => a.action === 'degravacao:aprovada'), 'aprovação registrada na auditoria');
}

console.log('\n[imutabilidade + detecção de adulteração]');
const up = psql(`UPDATE votes SET choice='nao' WHERE "agendaItemId"='${item2.id}'`);
ok(up.err && /imutável/.test(up.err), 'UPDATE em votes bloqueado pelo banco');
const del = psql(`DELETE FROM audit_logs`);
ok(del.err && /imutável/.test(del.err), 'DELETE em audit_logs bloqueado pelo banco');
const tr = psql(`TRUNCATE votes CASCADE`);
ok(tr.err && /imutável/.test(tr.err), 'TRUNCATE em votes bloqueado');
psql(`UPDATE agenda_items SET "votesYes" = 9 WHERE id='${item.id}'`);
const ver2 = (await call('GET', `/voting/item/${item.id}/verify`, { token: pA.accessToken })).data;
ok(ver2.valid === false && ver2.problems.length > 0, 'placar adulterado no banco é detectado', JSON.stringify(ver2.problems));
psql(`ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_immutable; UPDATE audit_logs SET detail = '{"choice":"x"}' WHERE id = (SELECT id FROM audit_logs WHERE "chamberId"='${chA}' ORDER BY seq LIMIT 1 OFFSET 2); ALTER TABLE audit_logs ENABLE TRIGGER audit_logs_immutable;`);
const av = (await call('GET', `/audit/chamber/${chA}/verify`, { token: pA.accessToken })).data;
ok(av.valid === false && /alterado/.test(av.reason), 'auditoria adulterada (com trigger desligado) é detectada', JSON.stringify(av));
ok((await call('GET', `/audit/chamber/${chA}/verify`, { token: pB.accessToken })).status === 403, 'presidente B não lê auditoria de A');
const avB = (await call('GET', `/audit/chamber/${chB}/verify`, { token: pB.accessToken })).data;
ok(avB.valid === true, 'cadeia de auditoria da câmara B íntegra', JSON.stringify(avB));

console.log('\n[tokens]');
const rf = await call('POST', '/auth/refresh', { body: { refreshToken: mob.refreshToken } });
ok(rf.status === 200, 'refresh mobile ok');
const payload = JSON.parse(Buffer.from(rf.data.accessToken.split('.')[1], 'base64url').toString());
ok(!!payload.mobileDevice && !!payload.device, 'token renovado mantém vínculo com tablet');
ok((await call('POST', '/auth/refresh', { body: { refreshToken: mob.refreshToken } })).status === 401, 'reuso de refresh token = 401');
ok((await call('POST', '/auth/refresh', { body: { refreshToken: rf.data.refreshToken } })).status === 401, 'após reuso, toda a família é revogada');
const mob2 = (await ml('482913', KEY1)).data;
ok((await call('GET', '/users/me', { token: mob2.accessToken })).status === 200, 'novo login mobile ok');
await call('PATCH', `/devices/${devs[0].id}/revoke`, { token: pA.accessToken });
ok((await call('GET', '/users/me', { token: mob2.accessToken })).status === 401, 'tablet bloqueado derruba token na hora');
ok((await ml('482913', KEY1)).status === 403, 'tablet bloqueado não loga');
await call('PATCH', `/users/${v2.id}`, { token: pA.accessToken, body: { isActive: false } });
ok((await call('GET', '/users/me', { token: w2.accessToken })).status === 401, 'conta desativada perde acesso na hora');
const tokRow = psql(`SELECT length(token) FROM refresh_tokens LIMIT 1`).out;
ok(tokRow === '64', 'refresh token guardado como hash sha256', tokRow);

console.log('\n[brute force PIN]');
await call('PATCH', `/users/${v3.id}/pin`, { token: pA.accessToken, body: { pin: '739154' } });
const st = [];
for (let i = 0; i < 6; i++) st.push((await call('POST', '/auth/mobile-login', { body: { userId: v3.id, pin: '000000', deviceKey: KEY2, deviceName: 'x' } })).status);
ok(st.slice(0, 5).every(s => s === 401) && st[5] === 429, 'bloqueio após 5 PINs errados', st.join(','));
const offTab = await call('POST', '/auth/mobile-login', { body: { userId: v3.id, pin: '739154', deviceKey: KEY4, deviceName: 'Tablet' } });
ok(offTab.status === 200 && !!offTab.data?.accessToken, 'tentativas de aparelho desconhecido não travam o tablet oficial do vereador', offTab.status);
const dup = await Promise.all([1, 2].map(() => call('POST', '/auth/refresh', { body: { refreshToken: offTab.data.refreshToken } })));
ok(dup.map(r => r.status).sort().join(',') === '200,401', 'mesmo refresh token usado 2x ao mesmo tempo: só uma renovação vale', dup.map(r => r.status).join(','));

console.log('\n[foto e logo só do próprio sistema]');
ok((await call('PATCH', `/users/${v1.id}`, { token: pA.accessToken, body: { avatarUrl: '@evil.example/x.png' } })).status === 400, 'foto com endereço externo recusada');
ok((await call('PATCH', `/users/${v1.id}`, { token: pA.accessToken, body: { avatarUrl: null } })).status === 200, 'remover foto continua permitido');
ok((await call('PATCH', `/chambers/${chA}`, { token: sa.accessToken, body: { logoUrl: 'https://evil.example/l.png' } })).status === 400, 'logo com endereço externo recusada');
ok((await fetch(`${B.replace(/\/api$/, '')}/uploads/recordings/tmp/x`)).status === 404, 'envio de gravação em andamento não é público');

console.log('\n[monitoramento]');
const hb = await call('POST', '/monitor/heartbeat', { token: offTab.data.accessToken, body: { battery: 0.15, charging: false, appVersion: '1.2.0', screen: 'home' } });
ok(hb.status === 200, 'tablet envia batimento (bateria, versão, tela)', hb.status);
ok((await call('POST', '/monitor/heartbeat', { token: pA.accessToken, body: {} })).status === 403, 'batimento só de tablet autorizado');
ok((await call('POST', '/monitor/heartbeat', { token: offTab.data.accessToken, body: { battery: 7 } })).status === 400, 'batimento com bateria fora de 0–1 recusado');
ok((await call('GET', '/monitor', { token: pA.accessToken })).status === 403 && (await call('GET', '/monitor')).status === 401, 'painel de monitoramento só para o superadmin');
await new Promise(r => setTimeout(r, 2600)); // eventos são gravados em lote a cada 2 s
const mon = (await call('GET', '/monitor', { token: sa.accessToken })).data;
const tabMon = mon?.tablets?.find(t => t.online && t.batteryLevel === 15);
ok(['ok', 'warn', 'critical'].includes(mon?.status) && mon.system?.db?.latencyMs >= 0 && Array.isArray(mon.live), 'monitoramento: estado do sistema e sessões ao vivo', mon?.status);
ok(!!tabMon && tabMon.appVersion === '1.2.0' && tabMon.lastScreen === 'home', 'monitoramento: tablet online com bateria e versão', JSON.stringify(tabMon && { b: tabMon.batteryLevel, v: tabMon.appVersion }));
const chTabs = await call('GET', '/monitor/chamber', { token: pA.accessToken });
ok(chTabs.status === 200 && chTabs.data.tablets.some(t => t.online && t.batteryLevel === 15 && t.lowBattery) && chTabs.data.summary.lowBattery >= 1,
  'presidente vê sinal e bateria dos tablets da câmara', JSON.stringify(chTabs.data?.summary));
ok(chTabs.data.tablets.every(t => !('code' in t) && !('otaUpdateId' in t)), 'visão do presidente não expõe código do aparelho');
ok((await call('GET', '/monitor/chamber', { token: offTab.data.accessToken })).status === 403, 'vereador não acessa os tablets da câmara');
const kindsSeen = new Set(mon.events.map(e => e.kind));
ok(['pin_errado', 'bloqueio_tentativas', 'bateria_baixa'].every(k => kindsSeen.has(k)), 'monitoramento registra PIN errado, bloqueio e bateria baixa', [...kindsSeen].join(','));
ok(mon.events.every(e => !JSON.stringify(e).includes('739154')), 'eventos não guardam o PIN digitado');
const monSec = (await call('GET', '/monitor?group=seguranca', { token: sa.accessToken })).data;
ok(monSec.events.length > 0 && monSec.events.every(e => monSec.groups.seguranca.includes(e.kind)), 'filtro de eventos por grupo');
ok((await call('POST', '/auth/logout', { token: offTab.data.accessToken, body: { refreshToken: offTab.data.refreshToken } })).status === 200, 'vereador sai da conta no tablet');
const tabOut = (await call('GET', '/monitor', { token: sa.accessToken })).data.tablets.find(t => t.id === tabMon?.id);
ok(tabOut?.loggedOut === true && tabOut.online === false, 'monitoramento: tablet aparece desconectado logo após o logout', JSON.stringify(tabOut && { l: tabOut.loggedOut, o: tabOut.online }));
await call('POST', '/monitor/heartbeat', { token: offTab.data.accessToken, body: { appVersion: '1.3.0' } });
const tabBack = (await call('GET', '/monitor', { token: sa.accessToken })).data.tablets.find(t => t.id === tabMon?.id);
ok(tabBack?.online === true && tabBack.loggedOut === false, 'novo batimento (novo login) volta a ficar online');

console.log('\n[quem preside no tablet: presidente → vice → secretário]');
const KEY5 = 'k5'.padEnd(40, 'e'), KEY6 = 'k6'.padEnd(40, 'f'), KEY7 = 'k7'.padEnd(40, '7');
const v4 = (await mk(4)).data, t4 = await tablet(v4, '519384', KEY7);
await call('POST', `/sessions/${sess.id}/presence`, { token: t4.accessToken });
const tP = await tablet(pA.user, '731946', KEY5), tV = await tablet(vp, '846215', KEY6);
ok(!!tP?.accessToken && !!tV?.accessToken, 'presidente e vice entram pelos tablets');
const tSec = offTab.data; // v3 = 1º Secretário(a), tablet com batimento recente
const beat = (t) => call('POST', '/monitor/heartbeat', { token: t.accessToken, body: { screen: 'home' } });
await call('POST', `/sessions/${sess.id}/presence`, { token: tP.accessToken });
await call('POST', `/sessions/${sess.id}/presence`, { token: tV.accessToken });
await beat(tP); await beat(tV); await beat(tSec);
const presiding = async (t = tV) => (await call('GET', `/sessions/${sess.id}/presiding`, { token: t.accessToken })).data;
const phase = (t, p) => call('PATCH', `/sessions/${sess.id}/phase`, { token: t.accessToken, body: { phase: p } });
let pr0 = await presiding();
ok(pr0?.userId === pA.user.id && pr0.role === 'presidente', 'presidente na sessão preside', JSON.stringify(pr0));
const vpDenied = await phase(tV, 'grande_expediente');
ok(vpDenied.status === 403 && /Presidente Pres Alfa/.test(vpDenied.data?.message), 'com o presidente presente, o vice não controla pelo tablet', vpDenied.data?.message);
ok((await phase(tSec, 'grande_expediente')).status === 403, 'secretário não controla com presidente presente');
ok((await phase(t4, 'grande_expediente')).status === 403, 'vereador comum nunca controla');
ok((await phase(tP, 'grande_expediente')).status === 200, 'presidente controla pelo tablet');
ok((await phase(wVp, 'grande_expediente')).status === 200, 'painel web: vice segue podendo (regra só do app)');
ok((await call('GET', `/sessions/${sess.id}/presiding`, { token: pB.accessToken })).status === 403, 'outra câmara não consulta quem preside');

ok((await call('DELETE', '/sessions/leave', { token: tP.accessToken })).status === 200, 'presidente sai da conta no tablet');
await call('POST', '/auth/logout', { token: tP.accessToken, body: { refreshToken: tP.refreshToken } });
const pr1 = await presiding();
ok(pr1?.userId === vp.id && pr1.role === 'vice_presidente', 'sem o presidente, o vice preside', JSON.stringify(pr1));
ok((await phase(tV, 'ordem_do_dia')).status === 200, 'vice assume os controles no tablet');
const vOpenItem = (await agendaItem({ title: 'Vice no tablet' })).data;
ok((await call('PATCH', `/voting/open/${vOpenItem.id}`, { token: tSec.accessToken })).status === 403, 'secretário não abre votação com o vice presidindo');
ok((await call('PATCH', `/voting/open/${vOpenItem.id}`, { token: tV.accessToken })).status === 200, 'vice abre votação pelo tablet');
ok((await call('PATCH', `/voting/close/${vOpenItem.id}`, { token: tV.accessToken })).status === 200, 'vice encerra votação pelo tablet');

ok((await call('DELETE', '/sessions/leave', { token: tV.accessToken })).status === 200, 'vice sai da conta no tablet');
await call('DELETE', '/sessions/leave', { token: wVp.accessToken }); // e do painel (sai da presença)
const pr2 = await presiding(tSec);
ok(pr2?.userId === v3.id && pr2.role === 'secretario_1', 'sem presidente e vice, o 1º secretário preside', JSON.stringify(pr2));
ok((await phase(tSec, 'grande_expediente')).status === 200, 'secretário assume os controles no tablet');
ok((await call('POST', `/expediente/sessions/${sess.id}/inscricoes/abrir/grande`, { token: tSec.accessToken })).status !== 403, 'secretário controla o expediente');
await call('PATCH', `/chambers/${chA}/settings`, { token: pA.accessToken, body: { presidentVoteRule: 'tie_only' } });
const sItem2 = (await agendaItem({ title: 'Secretário preside' })).data;
ok((await call('PATCH', `/voting/open/${sItem2.id}`, { token: tSec.accessToken })).status === 200, 'secretário abre votação');
ok((await call('POST', '/voting/cast', { token: t4.accessToken, body: { agendaItemId: sItem2.id, choice: 'sim' } })).status === 201, 'vereador vota (1x0)');
const secEarly = await call('POST', '/voting/cast', { token: tSec.accessToken, body: { agendaItemId: sItem2.id, choice: 'sim' } });
ok(secEarly.status === 403 && /quem preside/.test(secEarly.data?.message), 'regra do voto de quem preside vale para o secretário', secEarly.data?.message);
ok((await call('PATCH', `/voting/close/${sItem2.id}`, { token: tSec.accessToken })).status === 200, 'secretário encerra a votação');
await call('PATCH', `/chambers/${chA}/settings`, { token: pA.accessToken, body: { presidentVoteRule: 'always' } });

const tP2 = await tablet(pA.user, '731946', KEY5); // presidente volta
await call('POST', `/sessions/${sess.id}/presence`, { token: tP2.accessToken });
await beat(tP2);
ok((await presiding(tSec))?.userId === pA.user.id, 'presidente voltou: preside de novo');
ok((await phase(tSec, 'ordem_do_dia')).status === 403, 'secretário perde os controles quando o presidente volta');
ok((await phase(tP2, 'ordem_do_dia')).status === 200, 'presidente retoma os controles');
await call('POST', `/sessions/${sess.id}/presence`, { token: wVp.accessToken });

console.log('\n[presença manual pelo presidente]');
const v5 = (await mk(5)).data;
const markP = (t, uid) => call('POST', `/sessions/${sess.id}/presence/${uid}`, { token: t.accessToken });
ok((await markP(wVp, v5.id)).status === 403, 'vice não marca presença de outro membro');
ok((await markP(t4, v5.id)).status === 403, 'vereador não marca presença de outro membro');
ok((await markP(pB, v5.id)).status === 403, 'presidente de outra câmara não marca presença');
const mp = await markP(pA, v5.id);
ok(mp.status === 201 && mp.data?.userId === v5.id, 'presidente marca a presença manualmente', mp.status);
ok((await call('GET', `/sessions/${sess.id}/presences`)).data.some(p => p.userId === v5.id), 'presença manual entra no quórum');
ok((await markP(pA, v5.id)).status === 201, 'marcar de novo não duplica');
ok((await call('GET', `/sessions/${sess.id}/presences`)).data.filter(p => p.userId === v5.id).length === 1, 'uma presença só por membro');
ok((await markP(pA, v2.id)).status === 400, 'membro inativo não recebe presença');
ok((await markP(pA, '00000000-0000-4000-8000-000000000000')).status === 404, 'membro inexistente: 404');
const audMan = (await call('GET', `/audit/chamber/${chA}?limit=1000`, { token: pA.accessToken })).data;
ok(audMan.some(l => l.action === 'presence:manual' && l.targetId === v5.id && l.userId === pA.user.id), 'presença manual fica na auditoria com o presidente como autor');

const unmarkP = (t, uid) => call('DELETE', `/sessions/${sess.id}/presence/${uid}`, { token: t.accessToken });
ok((await unmarkP(wVp, v5.id)).status === 403, 'vice não desmarca presença');
ok((await unmarkP(t4, v5.id)).status === 403, 'vereador não desmarca presença');
ok((await unmarkP(pB, v5.id)).status === 403, 'presidente de outra câmara não desmarca presença');
ok((await unmarkP(pA, v5.id)).status === 200, 'presidente desmarca a presença');
ok(!(await call('GET', `/sessions/${sess.id}/presences`)).data.some(p => p.userId === v5.id), 'presença desmarcada sai do quórum');
ok((await unmarkP(pA, v5.id)).status === 200, 'desmarcar de novo não dá erro');
ok((await unmarkP(pA, '00000000-0000-4000-8000-000000000000')).status === 404, 'desmarcar membro inexistente: 404');
const audUn = (await call('GET', `/audit/chamber/${chA}?limit=1000`, { token: pA.accessToken })).data;
ok(audUn.filter(l => l.action === 'presence:manual_removed' && l.targetId === v5.id && l.userId === pA.user.id).length === 1, 'desmarcação fica na auditoria (uma vez)');
ok((await markP(pA, v5.id)).status === 201, 'presidente marca de novo');

console.log('\n[ata automática]');
ok((await call('PATCH', `/sessions/${sess.id}/end`, { token: pA.accessToken })).status === 200, 'presidente encerra a sessão');
const ata1 = (await call('GET', `/sessions/${sess.id}/ata`)).data;
const ata2 = (await call('GET', `/sessions/${sess.id}/ata`)).data;
ok(/^[0-9a-f]{64}$/.test(ata1.documentHash) && ata1.documentHash === ata2.documentHash, 'ata com hash do documento estável');
ok(ata1.roteiro.some(r => r.evento === 'Abertura da sessão') && ata1.roteiro.some(r => r.evento === 'Grande Expediente') && ata1.roteiro.some(r => r.evento === 'Encerramento da sessão'), 'ata registra o roteiro com horários');
ok(ata1.falas.some(f => f.evento === 'fala:iniciada') && ata1.falas.some(f => f.evento === 'fala:encerrada' && f.detalhe.motivo === 'encerrado_presidente'), 'ata registra falas do expediente');
ok(ata1.presentes.some(p => p.name === 'Pres Alfa') && ata1.ausentes.length === 0, 'ata lista presentes e ausentes');
const ataTie = ata1.votacoes.find(v => v.title === 'Empate');
ok(ataTie?.nominal?.length === 3 && ataTie.explanation && ataTie.resultHash, 'ata traz votação nominal, explicação e hash do resultado');
const ataSecret = ata1.votacoes.find(v => v.title === 'Secreto');
ok(ataSecret && ataSecret.nominal === null && ataSecret.votantes.length === 3, 'ata de votação secreta lista só quem votou');

console.log('\n[ata assinada digitalmente]');
const sendPdf = async (content) => {
  const f = new FormData();
  f.append('file', new Blob([content], { type: 'application/pdf' }), 'ata.pdf');
  return (await fetch(B + '/upload/pdf', { method: 'POST', headers: { Authorization: `Bearer ${pA.accessToken}` }, body: f })).json();
};
const plainPdf = await sendPdf('%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF');
ok((await call('PATCH', `/sessions/${sess.id}/ata/assinada`, { token: pA.accessToken, body: { url: plainPdf.url } })).status === 400, 'PDF sem assinatura digital é recusado');
const signedPdf = await sendPdf('%PDF-1.7\n1 0 obj << /Type /Sig /Filter /Adobe.PPKLite /SubFilter /ETSI.CAdES.detached /ByteRange [0 120 4216 300] /Contents <3082> >> endobj\n%%EOF');
ok((await call('PATCH', `/sessions/${sess.id}/ata/assinada`, { token: offTab.data.accessToken, body: { url: signedPdf.url } })).status === 403, 'vereador não publica a ata assinada');
ok((await call('PATCH', `/sessions/${sess.id}/ata/assinada`, { token: pA.accessToken, body: { url: 'https://evil.example/ata.pdf' } })).status === 400, 'ata assinada só de arquivo enviado ao sistema');
const signedRes = await call('PATCH', `/sessions/${sess.id}/ata/assinada`, { token: pA.accessToken, body: { url: signedPdf.url } });
ok(signedRes.status === 200 && /^[0-9a-f]{64}$/.test(signedRes.data.ataSignedHash) && signedRes.data.ataSignatures === 1, 'presidente publica a ata assinada (hash e nº de assinaturas)', signedRes.status);
const pubSess = (await call('GET', `/sessions/${sess.id}`)).data;
ok(pubSess.ataSignedUrl === signedPdf.url && pubSess.ataSignedHash === signedRes.data.ataSignedHash, 'ata assinada aparece na consulta pública da sessão');
ok((await call('GET', `/sessions/${sess.id}/ata`)).data.documentHash === ata1.documentHash, 'publicar a ata assinada não altera o hash do documento da ata');

console.log('\n[portal de transparência]');
const sum = (await call('GET', `/public/chambers/${chA}`)).data;
const presA = sum.membros?.find(m => m.name === 'Pres Alfa');
ok(sum.totais?.sessoes === 1 && presA?.taxaPresenca === 100 && !('email' in presA), 'resumo público: presença por membro, sem e-mail');
const pubList = (await call('GET', `/public/chambers/${chA}/votacoes`)).data;
ok(Array.isArray(pubList) && pubList.length >= 5 && pubList.every(v => ['aprovado', 'rejeitado'].includes(v.status)), 'lista pública só de votações encerradas');
const pubOpen = (await call('GET', `/public/votacoes/${item2.id}`)).data;
ok(pubOpen.nominal?.length === 2 && pubOpen.verificacao.valid === true, 'votação aberta: nominal + verificação pública íntegra');
const pubSecret = (await call('GET', `/public/votacoes/${item.id}`)).data;
ok(pubSecret.nominal === null && pubSecret.verificacao.valid === false, 'votação secreta sem nominal; adulteração aparece na verificação pública');
ok((await call('GET', `/public/votacoes/${qItem.id}`)).status === 404, 'votação não encerrada não aparece no portal');
const prof = (await call('GET', `/public/chambers/${chA}/vereadores/${v3.id}`)).data;
ok(Array.isArray(prof.votos) && prof.votos.every(v => v.choice !== 'secreta'), 'perfil do vereador: só votos de votação aberta');
ok(prof.autorias?.some(a => a.id === rItem.id), 'perfil do vereador lista as matérias de autoria', JSON.stringify(prof.autorias?.map(a => a.id)));
const csvRes = await fetch(`${B}/public/chambers/${chA}/dados/votacoes.csv`);
const csvTxt = await csvRes.text();
ok(/text\/csv/.test(csvRes.headers.get('content-type')) && csvTxt.includes('sessao;data_sessao;numero'), 'dados abertos em CSV');
ok((await fetch(`${B}/public/chambers/${chA}/dados/senhas.csv`)).status === 404, 'CSV inexistente = 404');
const est = (await call('GET', `/public/chambers/${chA}/estatisticas`)).data;
ok(est.totais?.votacoes === pubList.length && est.totais.aprovadas + est.totais.rejeitadas === est.totais.votacoes, 'estatísticas: totais batem com a lista pública', JSON.stringify(est.totais));
ok(Array.isArray(est.porMes) && est.porMes.reduce((n, m) => n + m.aprovadas + m.rejeitadas, 0) === est.totais.votacoes, 'estatísticas: série mensal soma o total');
const estV3 = est.membros?.find(m => m.id === v3.id);
ok(estV3 && estV3.votos.sim + estV3.votos.nao + estV3.votos.abstencao + estV3.votos.naoVotou === estV3.votos.elegiveis && !('email' in estV3),
  'estatísticas: votos do vereador consistentes, sem e-mail', JSON.stringify(estV3?.votos));
ok(estV3?.autorias?.total === prof.autorias.length, 'estatísticas: autorias batem com o perfil', JSON.stringify(estV3?.autorias));
ok(est.membros.every(m => m.votos.elegiveis === est.totais.nominais || m.votos.elegiveis <= est.totais.nominais), 'estatísticas: secreta não entra no nominal');
ok((await call('GET', '/chambers')).status === 401 && (await call('GET', '/chambers', { token: pA.accessToken })).status === 403,
  'lista de todas as câmaras só para o superadmin');
const ovNo = [(await call('GET', '/chambers/admin/overview')).status, (await call('GET', '/chambers/admin/overview', { token: pA.accessToken })).status];
ok(ovNo[0] === 401 && ovNo[1] === 403, 'visão geral do sistema só para o superadmin', ovNo.join(','));
const ov = (await call('GET', '/chambers/admin/overview', { token: sa.accessToken })).data;
const ovA = ov?.chambers?.find(c => c.id === pA.user.chamberId);
ok(ovA && ovA.members > 0 && ovA.itemsVoted > 0 && ovA.votes > 0 && ovA.leaders.some(l => l.role === 'presidente') && !JSON.stringify(ov).includes('mfaSecret'),
  'visão geral: números e liderança por câmara', JSON.stringify(ovA && { m: ovA.members, i: ovA.itemsVoted, v: ovA.votes }));
ok(Array.isArray(ov.live) && Array.isArray(ov.alerts) && ov.system?.totals?.votes >= ovA.votes && ov.system.totals.chambers === ov.chambers.length,
  'visão geral: sessões ao vivo, pendências e totais do sistema');

console.log('\n[blindagem: upload, senha, auditoria de membros, socket]');
const upload = (path, token, name, type, content) => {
  const f = new FormData();
  f.append('file', new Blob([content], { type }), name);
  return fetch(B + path, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: f });
};
const { default: sharp } = await import('sharp');
const PNG_1PX = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#ffffff' } }).png().toBuffer();
ok((await upload('/upload/avatar', pA.accessToken, 'x.png', 'image/png', '<html><script>alert(1)</script></html>')).status === 400,
  'HTML disfarçado de PNG é recusado (assinatura do arquivo)');
const upOk = await upload('/upload/avatar', pA.accessToken, 'evil.html', 'image/png', PNG_1PX);
const upOkD = await upOk.json();
ok(upOk.status === 201 && /^\/uploads\/avatar_[0-9a-f]{32}\.jpg$/.test(upOkD.url), 'extensão salva vem do tipo validado, não do nome', JSON.stringify(upOkD));
const bigPhoto = await sharp({ create: { width: 4000, height: 3000, channels: 3, background: '#3366cc' } })
  .withMetadata({ exif: { IFD0: { Make: 'CelularTeste' } } }).jpeg({ quality: 95 }).toBuffer();
const upBig = await (await upload('/upload/avatar', pA.accessToken, 'foto.jpg', 'image/jpeg', bigPhoto)).json();
const bigMeta = await sharp(Buffer.from(await (await fetch(WS + upBig.url)).arrayBuffer())).metadata();
ok(bigMeta.width === 640 && bigMeta.height === 480 && !bigMeta.exif, 'foto reduzida para 640 px e sem EXIF (GPS/celular)', JSON.stringify({ w: bigMeta.width, h: bigMeta.height }));
const upThumb = await (await upload('/upload/avatar?purpose=thumb', pA.accessToken, 'capa.jpg', 'image/jpeg', bigPhoto)).json();
ok((await sharp(Buffer.from(await (await fetch(WS + upThumb.url)).arrayBuffer())).metadata()).width === 1600, 'capa da transmissão mantém 1600 px');
const logoBefore = (await call('GET', '/upload/system-logo')).data.url;
await upload('/upload/logo', sa.accessToken, 'logo.png', 'image/png', PNG_1PX);
ok((await call('GET', '/upload/system-logo')).data.url === logoBefore, 'logo de câmara não troca a logo do sistema');
const sysLogo = await (await upload('/upload/logo?target=system', sa.accessToken, 'logo.png', 'image/png', PNG_1PX)).json();
ok((await call('GET', '/upload/system-logo')).data.url === sysLogo.url, 'logo do sistema trocada só pelas configurações do sistema');
ok((await call('DELETE', '/upload/system-logo', { token: pA.accessToken })).status === 403, 'presidente não remove a logo do sistema');
ok((await call('DELETE', '/upload/system-logo', { token: sa.accessToken })).status === 200 && (await call('GET', '/upload/system-logo')).data.url === null,
  'superadmin remove a logo do sistema (volta ao padrão)');
ok((await upload('/upload/logo', sa.accessToken, 'l.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>')).status === 400,
  'SVG com evento/script recusado');
ok((await call('POST', '/users', { token: pA.accessToken, body: { chamberId: chA, name: 'Curta', email: 'curta@t.com', password: '1234567', role: 'vereador' } })).status === 400,
  'senha com menos de 8 caracteres recusada');
const audA = (await call('GET', `/audit/chamber/${chA}?limit=1000`, { token: pA.accessToken })).data;
const actsA = new Set(audA.map(a => a.action));
ok(['user:created', 'user:pin_set', 'user:updated'].every(a => actsA.has(a)), 'cadastro, PIN e edição de membros vão para a auditoria', [...actsA].join(','));
ok(audA.some(a => a.action === 'user:updated' && a.detail?.changes?.isActive?.para === false), 'desativação registrada com antes/depois');
ok(audA.every(a => !a.user || !('email' in a.user)), 'auditoria não expõe e-mail dos usuários');
const pubMembers = (await call('GET', `/users/chamber/${chA}`)).data;
ok(pubMembers.length > 0 && pubMembers.every(u => !('email' in u) && !('username' in u)), 'lista pública de membros sem e-mail/usuário');
const verMembers = (await call('GET', `/users/chamber/${chA}`, { token: w3.accessToken })).data;
ok(Array.isArray(verMembers) && verMembers.length > 0 && verMembers.every(u => !('email' in u)), 'vereador logado não recebe e-mail dos colegas');
const sockTry = (origin) => new Promise(r => {
  const s = io(`${WS}/voting`, { transports: ['websocket'], reconnection: false, extraHeaders: { Origin: origin } });
  const done = (v) => { s.close(); r(v); };
  s.on('connect', () => done('connect'));
  s.on('connect_error', () => done('error'));
  setTimeout(() => done('timeout'), 4000);
});
ok(await sockTry('https://site-malicioso.example') === 'error', 'socket de origem desconhecida recusado');
ok(await sockTry('http://localhost:3000') === 'connect', 'socket do painel oficial aceito');
ok(await sockTry(WS) === 'connect', 'socket do app Android (Origin = próprio servidor) aceito');

console.log('\n[selo HMAC + âncora pública]');
ok((await call('POST', '/users', { token: pB.accessToken, body: { chamberId: chB, name: 'Ver Beta', email: 'vb@t.com', password: 'senhaBeta123', role: 'vereador' } })).status === 201, 'presidente B cadastra membro');
const avS = (await call('GET', `/audit/chamber/${chB}/verify`, { token: pB.accessToken })).data;
ok(avS.valid && avS.seal === 'ativo' && avS.total > 0 && avS.sealed === avS.total && avS.unsealed === 0, 'todos os registros de auditoria selados', JSON.stringify(avS));
ok(psql(`SELECT COUNT(*) FROM votes WHERE seal IS NULL`).out === '0', 'todos os votos selados');
const vOpen = (await call('GET', `/voting/item/${item2.id}/verify`, { token: pA.accessToken })).data;
ok(vOpen.valid === true && vOpen.sealed === true, 'resultado da votação selado e íntegro', JSON.stringify(vOpen));
const anc = (await call('GET', '/public/ancoras')).data;
const ancB = anc.camaras?.find(c => c.chamberId === chB);
ok(ancB && /^[0-9a-f]{64}$/.test(ancB.hash) && (await call('GET', `/public/chambers/${chB}/ancora/${ancB.seq}`)).data.hash === ancB.hash,
  'âncora pública confere com o registro');
// Invasor com acesso de escrita ao banco anexa um registro com hash e encadeamento CORRETOS, mas sem a chave do selo
const { createHash } = await import('node:crypto');
const canon = (v) => v === null || typeof v !== 'object' ? JSON.stringify(v)
  : Array.isArray(v) ? `[${v.map(canon).join(',')}]`
  : `{${Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
const [hSeq, hHash] = psql(`SELECT seq||'|'||hash FROM audit_logs WHERE "chamberId"='${chB}' ORDER BY seq DESC LIMIT 1`).out.split('|');
const fSeq = Number(hSeq) + 1, fTs = String(Date.now());
const fHash = createHash('sha256').update(canon({
  chamberId: chB, sessionId: null, userId: null, action: 'voting:closed', targetType: null, targetId: null,
  detail: { forjado: true }, ipAddress: null, deviceInfo: null, previousHash: hHash, seq: fSeq, ts: fTs,
})).digest('hex');
psql(`INSERT INTO audit_logs (id, "chamberId", action, detail, hash, "previousHash", seq, ts) VALUES (gen_random_uuid(), '${chB}', 'voting:closed', '{"forjado":true}', '${fHash}', '${hHash}', ${fSeq}, ${fTs})`);
const avF = (await call('GET', `/audit/chamber/${chB}/verify`, { token: pB.accessToken })).data;
ok(avF.valid === false && /selo/.test(avF.reason), 'registro forjado com hash correto, sem selo, é detectado', JSON.stringify(avF));

console.log('\n[subtítulo da câmara]');
ok((await call('PATCH', `/chambers/${chB}`, { token: pB.accessToken, body: { subtitle: 'X' } })).status === 403, 'presidente não edita o cadastro da câmara');
const subP = await call('PATCH', `/chambers/${chB}`, { token: sa.accessToken, body: { subtitle: '  Casa Manoel Dias Neto  ', slug: 'hack', id: 'x' } });
ok(subP.status === 200 && subP.data?.subtitle === 'Casa Manoel Dias Neto' && subP.data?.slug !== 'hack', 'superadmin define subtítulo (aparado; slug/id ignorados)', subP.status);
ok((await call('GET', '/chambers/by-slug/camara-beta')).data?.subtitle === 'Casa Manoel Dias Neto', 'subtítulo na rota pública do tablet');
ok((await call('PATCH', `/chambers/${chB}`, { token: sa.accessToken, body: { subtitle: 'a'.repeat(121) } })).status === 400, 'subtítulo longo demais rejeitado');
ok((await call('PATCH', `/chambers/${chB}`, { token: sa.accessToken, body: { subtitle: '' } })).data?.subtitle === null, 'subtítulo vazio remove');

console.log('\n[câmara suspensa]');
const setSt = (token, body) => call('PATCH', `/chambers/${chB}/status`, { token, body });
ok((await setSt(pB.accessToken, { active: false })).status === 403, 'presidente não suspende a própria câmara');
await call('PATCH', `/chambers/${chB}`, { token: sa.accessToken, body: { isActive: false } });
ok((await call('GET', `/chambers/${chB}`)).data?.isActive === true, 'edição comum não suspende (só a rota de status)');
const sus = await setSt(sa.accessToken, { active: false, reason: 'Falta de pagamento' });
ok(sus.status === 200 && sus.data?.isActive === false, 'superadmin suspende a câmara', sus.status);
const loginSus = await call('POST', '/auth/login', { body: { identifier: 'pb@t.com', password: 'senhaBeta123', trustToken: mfa['pb@t.com']?.trust } });
ok(loginSus.status === 403 && /suspens/i.test(JSON.stringify(loginSus.data)), 'login bloqueado com câmara suspensa', loginSus.status);
const meSus = await call('GET', '/users/me', { token: pB.accessToken });
ok(meSus.status === 401 && /suspens/i.test(JSON.stringify(meSus.data)), 'acesso já aberto cai na hora, com o motivo', meSus.status);
if (pB.refreshToken) {
  const rf = await call('POST', '/auth/refresh', { body: { refreshToken: pB.refreshToken } });
  ok(rf.status === 401, 'login salvo no navegador não renova mais', rf.status);
}
ok((await call('GET', `/public/chambers/${chB}`)).status === 404, 'portal público da câmara suspensa fica fora do ar');
ok((await call('GET', '/users/me', { token: pA.accessToken })).status === 200, 'outra câmara segue funcionando');
const ovS = (await call('GET', '/chambers/admin/overview', { token: sa.accessToken })).data?.chambers?.find(c => c.id === chB);
ok(ovS?.isActive === false && ovS?.lastSuspension?.reason === 'Falta de pagamento', 'visão geral mostra a suspensão e o motivo');
ok((await setSt(sa.accessToken, { active: true })).status === 200, 'superadmin reativa a câmara');
const loginBack = await call('POST', '/auth/login', { body: { identifier: 'pb@t.com', password: 'senhaBeta123', trustToken: mfa['pb@t.com']?.trust } });
ok(loginBack.status === 200 || loginBack.status === 201, 'reativada: login volta a funcionar', loginBack.status);

console.log('\n[headers]');
const h = await fetch(B + '/health');
ok(h.headers.get('x-frame-options') === 'DENY' && h.headers.get('x-content-type-options') === 'nosniff' && !h.headers.get('x-powered-by'), 'headers de segurança na API');

console.log(`\n${pass} ok, ${fail} falhas`);
process.exit(fail ? 1 : 0);
