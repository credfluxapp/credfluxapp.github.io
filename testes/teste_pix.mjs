// Teste da cobrança por Pix do Banco Inter (função supabase/functions/pix e supabase/atualizacao_03.sql) contra o
// Banco Inter SIMULADO do pacote "pacote-inter-api" (simulador/simulador-inter.js). Nada daqui fala com o Inter de
// verdade nem com o sandbox: o teste recusa qualquer pedido para fora desta máquina.
//   Partes 1 a 9: os cenários do simulador/teste-simulador.php do pacote, com os mesmos nomes (72 conferências).
//   Parte 10: cache do token. Parte 11: ligação com o CredFlux (assinatura, pagamentos, login, valor decidido no
//   servidor, transação, agendamento, CPF não gravado, permissões). Parte 12: certificado em toda chamada (mTLS),
//   num servidor local que só aceita quem apresenta o certificado (gerado aqui, só para o teste).
// Roda no Node 24 (lê o TypeScript direto). Banco: PGlite (Postgres dentro do Node) com o schema e as atualizações.
// Uso:
//   1. node <pacote>/simulador/simulador-inter.js            (deixe aberto em outra janela; porta 5199)
//   2. node testes/teste_pix.mjs <pasta com node_modules/@electric-sql/pglite> [pasta para os certificados de teste]
// A parte 12 precisa do openssl (vem com o Git para Windows); sem ele, só ela não roda.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIMULADOR = 'http://127.0.0.1:5199';
const escrever = s => process.stdout.write(s + '\n');
// argumentos: as pastas (na ordem) e as opções com "--" (que nunca contam como pasta)
const [PASTA_DEPS, PASTA_TLS] = process.argv.slice(2).filter(a => !a.startsWith('--'));
if (!PASTA_DEPS) { escrever('Uso: node testes/teste_pix.mjs <pasta com node_modules/@electric-sql/pglite> [pasta para os certificados de teste] [--registro]'); process.exit(2); }
const { PGlite } = await import(pathToFileURL(path.join(path.resolve(PASTA_DEPS), 'node_modules', '@electric-sql', 'pglite', 'dist', 'index.js')).href);

// O que a função imprime (console) fica guardado: serve para conferir que o CPF não aparece no registro dela.
const registroFuncao = [];
console.log = (...a) => registroFuncao.push(a.map(String).join(' '));
console.error = (...a) => registroFuncao.push(a.map(String).join(' '));

// ---------------------------------------------------------------------------------------------------------
// Configuração da função: só o simulador e chaves de mentira. Nenhum INTER_* de fora entra aqui.
for (const k of Object.keys(process.env)) if (/^(INTER_|SUPABASE_|CREDFLUX_)/.test(k)) delete process.env[k];
const CHAVE_SERVICO = 'eyJservico.teste-credflux';
Object.assign(process.env, {
  INTER_BASE: SIMULADOR, INTER_CLIENT_ID: 'id-de-teste', INTER_CLIENT_SECRET: 'segredo-de-teste',
  INTER_CHAVE_PIX: 'chave-de-teste@exemplo.com', INTER_PIX_AUTOMATICO: '1', INTER_RECEBEDOR_CONTA: '1234567',
  SUPABASE_SERVICE_ROLE_KEY: CHAVE_SERVICO, SUPABASE_ANON_KEY: 'anon-teste',
});

// Imitação do Deno: Deno.env e Deno.createHttpClient (guarda o certificado e a chave; o fetch abaixo os usa).
let CA_TESTE = null;
globalThis.Deno = {
  env: { get: k => process.env[k] },
  createHttpClient: ({ cert, key }) => ({ teste: 'cliente-com-certificado', cert, key }),
  serve: () => {},
};

// fetch: só esta máquina. Anota cada chamada ao "Inter" (simulador ou o servidor da parte 12), se levou
// certificado, e confere que a cobrança já estava gravada como CRIANDO antes de cada PUT de cobrança.
let portaSupabase = 0;
const fetchDoNode = globalThis.fetch;
const interChamadas = [];
const putsVistos = [];
let falharProximoPut = false;
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(String(url));
  if (!['127.0.0.1', 'localhost'].includes(u.hostname)) throw new Error(`PARADO: pedido para fora desta máquina (${u.host})`);
  if (u.port !== String(portaSupabase)) {
    interChamadas.push({ metodo: init.method || 'GET', caminho: u.pathname, busca: u.search, base: u.origin, comCertificado: Boolean(init.client),
      cabecalhos: { ...(init.headers || {}) }, corpo: typeof init.body === 'string' ? init.body : '' });
    const m = /^\/pix\/v2\/cobr?\/([A-Za-z0-9]+)$/.exec(u.pathname);
    if (init.method === 'PUT' && m) putsVistos.push({ txid: m[1], status: (await q('select status from pix_cobrancas where txid = $1', [m[1]])).rows[0]?.status ?? '(não gravada)' });
    if (falharProximoPut && init.method === 'PUT') { falharProximoPut = false; throw new TypeError('fetch failed (falha de rede imitada pelo teste)'); }
  }
  if (init.client) return fetchComCertificado(u, init);
  const { client: _c, ...resto } = init;
  return fetchDoNode(u, resto);
};
function fetchComCertificado(u, init) {
  return new Promise((ok, falhou) => {
    const req = https.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method: init.method || 'GET', headers: init.headers,
      cert: init.client.cert, key: init.client.key, ca: CA_TESTE, servername: u.hostname,
    }, res => {
      const partes = [];
      res.on('data', c => partes.push(c));
      res.on('end', () => ok(new Response([204, 205, 304].includes(res.statusCode) ? null : Buffer.concat(partes), { status: res.statusCode })));
      res.on('error', falhou);
    });
    req.on('error', falhou);
    init.signal?.addEventListener?.('abort', () => req.destroy(new Error('tempo esgotado')));
    if (init.body) req.write(init.body);
    req.end();
  });
}

// ---------------------------------------------------------------------------------------------------------
// Banco: PGlite com o schema, as atualizações 01, 02 e 03 (sem a AGENDA, que só existe no Supabase).
const db = new PGlite({ parsers: { 1082: v => v, 1114: v => v, 1184: v => v } });
let fila = Promise.resolve();
const naFila = f => { const p = fila.then(f, f); fila = p.catch(() => {}); return p; };
const q = (sql, params = []) => naFila(() => db.query(sql, params));
const execSql = sql => naFila(() => db.exec(sql));
const ler = f => fs.readFileSync(path.join(RAIZ, 'supabase', f), 'utf8');
const semAgenda = s => s.split(/\r?\n-- AGENDA/)[0];
await execSql(`
  create role anon; create role authenticated; create role service_role;
  create schema auth;
  create function auth.jwt() returns jsonb language sql stable as $$
    select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb) $$;
  grant usage on schema auth to anon, authenticated;
  grant usage on schema public to anon, authenticated, service_role;
  create schema storage;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (id serial primary key, bucket_id text, name text);
  create function storage.foldername(name text) returns text[] language sql immutable as $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
  grant usage on schema storage to anon, authenticated;
`);
await execSql(ler('schema.sql').replace('create extension if not exists pgcrypto;', '').replace(/SEU_EMAIL@EXEMPLO\.COM/g, 'admin@x.com'));
await execSql(ler('atualizacao_01.sql'));
await execSql(semAgenda(ler('atualizacao_02.sql')));
// como no Supabase: o aplicativo (anon, authenticated) tem acesso às tabelas e quem protege é a regra por linha
await execSql('grant all on all tables in schema public to anon, authenticated;');
await execSql(semAgenda(ler('atualizacao_03.sql')));

// Pontos de ligação do teste (no pacote, o simulador/ligacao-teste.php): anotam cada chamada por um aviso do
// banco (RAISE NOTICE), que chega mesmo quando a transação é desfeita, como o $GLOBALS['LIG'] do PHP.
const LIGACAO_TESTE = `
  create table if not exists teste_cfg (chave text primary key, valor text);
  create or replace function public.pix_lig_pago(c pix_cobrancas, p_pago_em timestamptz) returns void
  language plpgsql security definer set search_path = public as $$
  begin
    raise notice 'LIG|pago|%|%', c.txid, c.tipo;
    if exists (select 1 from teste_cfg where chave = 'LIG_FALHA') then raise exception 'falha de propósito no ligPago (teste)'; end if;
  end $$;
  create or replace function public.pix_lig_primeiro_vencimento(p_ref text, p_dados text) returns jsonb
  language sql stable security definer set search_path = public as $$
    select to_jsonb(coalesce((select valor from teste_cfg where chave = 'LIG_VENC'), to_char((pix_hoje() + interval '1 month')::date, 'YYYY-MM-DD')));
  $$;
  create or replace function public.pix_lig_pode_cobrar(p_rec jsonb) returns jsonb
  language sql stable security definer set search_path = public as $$
    select coalesce((select to_jsonb(valor) from teste_cfg where chave = 'LIG_PODE:' || (p_rec ->> 'referencia')), 'true'::jsonb);
  $$;
  create or replace function public.pix_lig_carencia(p_cob jsonb, p_ate text) returns jsonb
  language plpgsql security definer set search_path = public as $$
  begin raise notice 'LIG|carencia|%|%', p_cob ->> 'txid', p_ate; return '{}'::jsonb; end $$;
  create or replace function public.pix_lig_aviso(p_evento text, p_ref text, p_d jsonb) returns jsonb
  language plpgsql security definer set search_path = public as $$
  begin raise notice 'LIG|aviso|%|%', p_evento, p_ref; return '{}'::jsonb; end $$;
`;
await execSql(LIGACAO_TESTE);
const LIG = [];
const anotarLig = m => { const p = String(m).split('|'); if (p[0] === 'LIG') LIG.push([p[1], p[2], p[3] ?? '']); };
const lig = (tipo, a, b = null) => LIG.filter(l => l[0] === tipo && l[1] === a && (b === null || l[2] === b)).length;
const ligFalha = liga => q(liga ? `insert into teste_cfg values ('LIG_FALHA', '1') on conflict do nothing` : `delete from teste_cfg where chave = 'LIG_FALHA'`);
const ligVenc = d => (d ? q(`insert into teste_cfg values ('LIG_VENC', $1) on conflict (chave) do update set valor = excluded.valor`, [d]) : q(`delete from teste_cfg where chave = 'LIG_VENC'`));
const ligPode = (ref, motivo) => q(`insert into teste_cfg values ($1, $2) on conflict (chave) do update set valor = excluded.valor`, ['LIG_PODE:' + ref, motivo]);

// Supabase de mentira: a API das funções (rpc, como o PostgREST: uma transação por chamada, no papel service_role)
// e o /auth/v1/user (login: "Bearer eyJteste.<e-mail em base64>").
async function chamarRpc(nome, args) {
  const chaves = Object.keys(args);
  if (chaves.some(k => !/^p_[a-z_]+$/.test(k))) throw new Error('argumento inválido');
  const sql = `select public.${nome}(${chaves.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`;
  const valores = chaves.map(k => (args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k]));
  return naFila(() => db.transaction(async tx => {
    await tx.exec('set local role service_role');
    const r = await tx.query(sql, valores, { onNotice: n => anotarLig(n.message) });
    return r.rows[0]?.r ?? null;
  }));
}
const lerCorpo = req => new Promise(ok => { const b = []; req.on('data', c => b.push(c)); req.on('end', () => ok(Buffer.concat(b).toString())); });
const servidorSupabase = http.createServer(async (req, res) => {
  const responder = (cod, obj) => { res.writeHead(cod, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj ?? null)); };
  try {
    const u = new URL(req.url, 'http://x');
    if (req.method === 'GET' && u.pathname === '/auth/v1/user') {
      const m = /^Bearer eyJteste\.([\w-]+)$/.exec(req.headers.authorization || '');
      return m ? responder(200, { email: Buffer.from(m[1], 'base64url').toString() }) : responder(401, { msg: 'invalid JWT' });
    }
    const m = /^\/rest\/v1\/rpc\/(pix_[a-z_]+)$/.exec(u.pathname);
    if (req.method !== 'POST' || !m) return responder(404, { message: 'não existe aqui' });
    if (req.headers.apikey !== CHAVE_SERVICO) return responder(401, { message: 'sem a chave de serviço' });
    responder(200, await chamarRpc(m[1], JSON.parse((await lerCorpo(req)) || '{}')));
  } catch (e) { responder(400, { message: e.message, code: e.code }); }
});
await new Promise(ok => servidorSupabase.listen(0, '127.0.0.1', ok));
portaSupabase = servidorSupabase.address().port;
process.env.SUPABASE_URL = `http://127.0.0.1:${portaSupabase}`;

// A função (TypeScript lido direto pelo Node)
const I = await import(pathToFileURL(path.join(RAIZ, 'supabase/functions/pix/inter.ts')).href);
const P = await import(pathToFileURL(path.join(RAIZ, 'supabase/functions/pix/pix.ts')).href);
const A = await import(pathToFileURL(path.join(RAIZ, 'supabase/functions/pix/pix-automatico.ts')).href);
const F = await import(pathToFileURL(path.join(RAIZ, 'supabase/functions/pix/index.ts')).href);

// Só roda contra o simulador nesta máquina (como o teste do pacote).
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(String(I.cfg('base')))) { escrever(`PARADO: o endereço ${I.cfg('base')} não é o simulador.`); process.exit(2); }
{
  const [cod, j] = await I.inter('POST', '/oauth/v2/token', { grant_type: 'client_credentials' }, null, true);
  if (cod !== 200 || j?.access_token !== 'simulado') { escrever(`PARADO: o simulador não respondeu em ${SIMULADOR}. Suba com: node simulador/simulador-inter.js`); process.exit(2); }
  interChamadas.length = 0;
}

let falhas = 0, feitos = 0;
const ok = (cond, nome) => { feitos++; if (cond) escrever(`  ok      ${nome}`); else { falhas++; escrever(`  FALHOU  ${nome}`); } return Boolean(cond); };
const titulo = t => escrever(`\n${t}`);
const igual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const simular = (tipo, id, acao) => I.inter('POST', '/simular', { tipo, id, acao });
const cob = async txid => (await q('select * from pix_cobrancas where txid = $1', [txid])).rows[0] || false;
const rec = async ref => (await q('select * from pix_recorrencias where referencia = $1 order by id desc limit 1', [ref])).rows[0] || false;
const recId = async id => (await q('select * from pix_recorrencias where id = $1', [id])).rows[0] || false;
const debitos = async idRec => (await q(`select * from pix_cobrancas where id_rec = $1 and tipo = 'cobr' order by venc`, [idRec])).rows;
// primeiro débito daqui a "dias" (imita o tempo que passou desde a autorização)
async function venceEm(r, dias, tambemInicio = false) {
  const d = A.somaDias(I.hoje(), dias);
  if (tambemInicio) await q('update pix_recorrencias set data_inicial = $1, proximo_venc = $1 where id = $2', [d, r.id]);
  else await q('update pix_recorrencias set proximo_venc = $1 where id = $2', [d, r.id]);
  return d;
}
const CPF_EXEMPLO = '111.444.777-35';
// cria a autorização, "paga" o QR Code no simulador e confere, como a tela faria
async function autorizado(ref, valor = 49.99, dados = 'plano A') {
  const c = await P.pixCriar({ referencia: ref, valor, descricao: 'Teste Pix Automático', dados, automatico: true, documento: CPF_EXEMPLO, nome: 'Cliente de Teste' });
  if (!c.ok) return [c, null];
  await simular('cob', c.txid, 'pagar');
  await P.pixStatus(c.txid, ref);
  return [c, await rec(ref)];
}

const R = 'teste-' + randomBytes(4).toString('hex');
const valor = Number(I.cfg('valor_teste')) > 0 ? Math.round(Number(I.cfg('valor_teste')) * 100) / 100 : 49.99;
const hoje = I.hoje();
escrever(`Teste da função pix contra o simulador em ${SIMULADOR} (referências ${R}-...)`);

titulo('1. Pix avulso: criar, consultar e confirmar o pagamento');
const a = await P.pixCriar({ referencia: `${R}-a`, valor: 49.99, descricao: 'Teste Pix avulso', dados: { plano: 'mensal' } });
if (ok(a.ok, 'cobrança criada no Inter simulado' + (a.ok ? '' : ': ' + a.erro))) {
  ok(a.txid.length === 32 && /^[A-Za-z0-9]+$/.test(a.txid), 'txid de 32 letras e números');
  ok(a.copiaECola !== '' && a.expiracao > 0 && a.automatico === false, 'devolveu o Pix copia e cola e o prazo');
  ok(Math.abs(a.valor - valor) < 0.005, `valor decidido no servidor (${valor.toFixed(2).replace('.', ',')})`);
  let l = await cob(a.txid);
  ok(l && l.status === 'ATIVA' && l.pago_em === null && l.tipo === 'cob' && l.dados === '{"plano":"mensal"}', 'gravada em pix_cobrancas como ATIVA, com os dados do aplicativo');
  let s = await P.pixStatus(a.txid, `${R}-a`);
  ok(s && s.pago === false && s.status === 'ATIVA', 'antes de pagar: ATIVA, não paga');
  ok(await P.pixStatus(a.txid, `${R}-outro`) === null, 'outro cliente não enxerga a cobrança');
  ok(lig('pago', a.txid) === 0, 'ligPago ainda não foi chamado');
  await simular('cob', a.txid, 'pagar');
  s = await P.pixStatus(a.txid, `${R}-a`);
  ok(s && s.pago === true && s.status === 'CONCLUIDA', 'depois de pagar: CONCLUIDA');
  l = await cob(a.txid);
  ok(l.status === 'CONCLUIDA' && l.pago_em !== null, 'pago_em gravado');
  await P.pixStatus(a.txid, `${R}-a`); await P.pixConfere(a.txid); await P.pixConferePendentes();
  ok(lig('pago', a.txid) === 1, 'ligPago chamado uma vez só, mesmo conferindo de novo');
  ok(lig('aviso', 'pago', `${R}-a`) === 1, "aviso 'pago' uma vez só");
}

titulo('2. Pix avulso: pagamento com a janela fechada (cron) e falha no ponto de ligação');
const b = await P.pixCriar({ referencia: `${R}-b`, valor: 49.99, descricao: 'Teste cron' });
if (ok(b.ok, 'cobrança criada')) {
  await simular('cob', b.txid, 'pagar');
  await ligFalha(true);
  let r = await P.pixConferePendentes();
  ok(r[b.txid] === 'ERRO', 'ligPago lançou exceção: a rodada anota ERRO e segue');
  const l = await cob(b.txid);
  ok(l.pago_em === null && l.status === 'ATIVA', 'nada foi gravado (a cobrança continua pendente)');
  await ligFalha(false);
  r = await P.pixConferePendentes();
  ok(r[b.txid] === 'CONCLUIDA', 'na rodada seguinte o cron confirma o pagamento');
  ok((await cob(b.txid)).pago_em !== null && lig('pago', b.txid) === 2, 'pago_em gravado na segunda chamada do ligPago');
  ok(!(b.txid in await P.pixConferePendentes()), 'cobrança paga sai da fila do cron');
}
const e = await P.pixCriar({ referencia: `${R}-e`, valor: 49.99 });
if (ok(e.ok, 'cobrança criada para o teste de prazo')) {
  await q(`update pix_cobrancas set criada_em = now() - interval '3 hours' where txid = $1`, [e.txid]);
  await P.pixConfere(e.txid);
  ok((await cob(e.txid)).status === 'EXPIRADA', 'cobrança não paga 1 h depois do prazo vira EXPIRADA aqui');
}

titulo('3. Recusas antes de falar com o Inter');
let x = await P.pixCriar({ referencia: `${R}-c`, valor: 0 });
ok(!x.ok && x.http === 400, 'valor zero: recusado');
x = await P.pixCriar({ referencia: `${R}-c`, valor: 10, dados: 'x'.repeat(256) });
ok(!x.ok && x.http === 400, 'dados com mais de 255 caracteres: recusado');
ok(igual(A.documentoValido('111.444.777-35'), { cpf: '11144477735' }) && igual(A.documentoValido('11.222.333/0001-81'), { cnpj: '11222333000181' }), 'CPF e CNPJ conferidos pelos dígitos');
ok(A.documentoValido('111.444.777-36') === null && A.documentoValido('111.111.111-11') === null && A.documentoValido('123') === null, 'CPF errado, repetido ou curto: recusado');
ok(A.somaMeses('2027-01-31', 1) === '2027-02-28' && A.somaMeses('2027-01-31', 2) === '2027-03-31' && A.somaMeses('2027-11-30', 2) === '2028-01-30', 'ciclo mensal conta do dia original (31/01, 28/02, 31/03)');
ok(I.brasilia(A.umMesDepois(I.deBrasilia('2027-10-31 10:00:00'))).join(' ') === '2027-11-30 23:59:59', 'um mês depois de 31/10 é 30/11 às 23:59:59');
const max = Math.trunc(Number(I.cfg('max_por_hora')));
if (max > 0 && max <= 20) {
  let todas = true;
  for (let i = 0; i < max; i++) { const y = await P.pixCriar({ referencia: `${R}-d`, valor: 5 }); if (!y.ok) todas = false; }
  const y = await P.pixCriar({ referencia: `${R}-d`, valor: 5 });
  ok(todas && !y.ok && y.http === 429, `limite de ${max} cobranças por hora para a mesma referência`);
}

titulo('4. Pix Automático: autorização pelo QR Code (Jornada 3)');
x = await P.pixCriar({ referencia: `${R}-f`, valor: 49.99, automatico: true, documento: '111.444.777-36', nome: 'Cliente de Teste' });
ok(!x.ok && x.http === 400, 'CPF inválido: recusado antes de criar qualquer coisa');
x = await P.pixCriar({ referencia: `${R}-f`, valor: 49.99, automatico: true, documento: CPF_EXEMPLO });
ok(!x.ok && x.http === 400, 'sem o nome de quem paga: recusado');
await ligVenc(A.somaDias(hoje, 1));
x = await P.pixCriar({ referencia: `${R}-f`, valor: 49.99, automatico: true, documento: CPF_EXEMPLO, nome: 'Cliente de Teste' });
ok(!x.ok && (await rec(`${R}-f`)) === false, 'primeiro débito perto demais: recusado, sem recorrência criada');
await ligVenc(null);
const f = await P.pixCriar({ referencia: `${R}-f`, valor: 49.99, descricao: 'Teste Pix Automático', dados: 'plano A', automatico: true, documento: CPF_EXEMPLO, nome: 'Cliente de Teste' });
if (ok(f.ok, 'cobrança e recorrência criadas' + (f.ok ? '' : ': ' + f.erro))) {
  ok(f.automatico === true && f.copiaECola.length >= 200, `devolveu o QR composto (${f.copiaECola.length} caracteres)`);
  ok(f.proximo === I.brasilia(A.umMesDepois(I.time()))[0], `primeiro débito daqui a um mês (${f.proximo})`);
  let r = await rec(`${R}-f`); const l = await cob(f.txid);
  ok(r && r.status === 'CRIADA' && r.id_rec && l.id_rec === r.id_rec && r.txid_inicial === f.txid, 'recorrência CRIADA, presa à cobrança inicial');
  ok(await A.recEstado(`${R}-f`) === null, 'antes de o cliente autorizar, não há Pix Automático ativo');
  await simular('cob', f.txid, 'pagar');
  const s = await P.pixStatus(f.txid, `${R}-f`);
  r = await rec(`${R}-f`);
  ok(s.pago === true && r.status === 'APROVADA' && r.aprovada_em !== null, 'QR pago: cobrança CONCLUIDA e recorrência APROVADA na mesma consulta');
  ok(lig('pago', f.txid) === 1 && lig('aviso', 'auto_aprovado', `${R}-f`) === 1, "ligPago e aviso 'auto_aprovado' uma vez");
  const est = await A.recEstado(`${R}-f`);
  ok(est && Math.abs(est.valor - valor) < 0.005 && est.proximo === f.proximo && est.atraso === false, 'recEstado mostra valor e próximo débito');
  x = await P.pixCriar({ referencia: `${R}-f`, valor: 49.99, dados: 'plano A', automatico: true, documento: CPF_EXEMPLO, nome: 'Cliente de Teste' });
  ok(!x.ok && x.http === 400, 'mesmo plano de novo: recusado (já está no Pix Automático)');

  titulo('5. Pix Automático: débito do mês emitido pelo cron e pago');
  await A.recRodada();
  ok((await debitos(r.id_rec)).length === 0, 'vencimento longe: o cron não emite nada');
  const v1 = await venceEm(r, 4, true);
  let log = await A.recRodada();
  let d = await debitos(r.id_rec); r = await recId(r.id);
  ok(d.length === 1 && log.includes(`rec ${r.id_rec};emitida`), 'a 4 dias do vencimento: débito emitido');
  if (d.length === 1) {
    ok(d[0].venc === v1 && d[0].ciclo_ate === A.somaMeses(v1, 1) && d[0].status === 'ATIVA' && d[0].referencia === `${R}-f`, 'débito com vencimento, validade até o vencimento seguinte e a referência do cliente');
    ok(Number(r.ciclo) === 1 && r.proximo_venc === A.somaMeses(v1, 1), 'recorrência avançou para o ciclo seguinte');
    await A.recRodada();
    ok((await debitos(r.id_rec)).length === 1, 'rodar o cron de novo não emite o mesmo ciclo duas vezes');
    await simular('cobr', d[0].txid, 'pagar');
    await A.recRodada();
    const p = await cob(d[0].txid);
    ok(p.status === 'CONCLUIDA' && p.pago_em !== null && lig('pago', d[0].txid, 'cobr') === 1, "débito pago: CONCLUIDA e ligPago com tipo 'cobr', uma vez");
  }

  titulo('6. Pix Automático: débito que falha, novas tentativas e cancelamento');
  const v2 = await venceEm(r, 5);
  await A.recRodada();
  d = await debitos(r.id_rec);
  if (ok(d.length === 2 && d[1].venc === v2, 'débito do ciclo seguinte emitido')) {
    const tx = d[1].txid;
    await simular('cobr', tx, 'falhar');
    log = await A.recRodada();
    const p = await cob(tx);
    ok(Number(p.novas_tent) === 1 && p.carencia === true && log.includes(`cobr ${tx};nova tentativa 201`), 'tentativa falhou: nova tentativa agendada no Inter');
    ok(lig('carencia', tx, `${A.somaDias(v2, 7)} 23:59:59`) === 1 && lig('aviso', 'debito_nova_tentativa', `${R}-f`) === 1, 'ligCarencia (vencimento + 7 dias) e aviso, uma vez');
    let [, sim] = await I.inter('GET', `/pix/v2/cobr/${tx}`, null, await I.token(true));
    ok(sim.tentativas.length === 2 && sim.tentativas[1].dataLiquidacao === A.somaDias(v2, 2), 'nova tentativa 2 dias depois do vencimento');
    ok((await A.recEstado(`${R}-f`)).atraso === true, 'recEstado avisa que há débito em atraso');
    await A.recRodada();
    ok(Number((await cob(tx)).novas_tent) === 1, 'enquanto a tentativa está agendada, o cron não pede outra');
    await simular('cobr', tx, 'falhar'); await A.recRodada();
    await simular('cobr', tx, 'falhar'); await A.recRodada();
    [, sim] = await I.inter('GET', `/pix/v2/cobr/${tx}`, null, await I.token(true));
    ok(Number((await cob(tx)).novas_tent) === 3 && sim.tentativas[3].dataLiquidacao === A.somaDias(v2, 6), 'três novas tentativas: vencimento + 2, + 4 e + 6 dias');
    ok(lig('carencia', tx) === 1 && lig('aviso', 'debito_nova_tentativa', `${R}-f`) === 1, 'carência e aviso não se repetem');
    await simular('cobr', tx, 'falhar'); await A.recRodada();
    r = await recId(r.id);
    ok((await cob(tx)).status === 'FALHOU' && r.status === 'CANCELADA' && r.motivo === 'débito não realizado', 'esgotadas as tentativas: débito FALHOU e autorização cancelada');
    [, sim] = await I.inter('GET', `/pix/v2/rec/${r.id_rec}`, null, await I.token(true));
    ok(sim.status === 'CANCELADA' && lig('aviso', 'debito_falhou', `${R}-f`) === 1 && await A.recEstado(`${R}-f`) === null, "cancelada também no Inter, com o aviso 'debito_falhou'");
  }
}

titulo('7. Pix Automático: cancelamentos');
let [, rg] = await autorizado(`${R}-g`);
if (ok(rg && rg.status === 'APROVADA', 'autorização nova aprovada')) {
  await venceEm(rg, 4, true); await A.recRodada();
  const d = await debitos(rg.id_rec);
  const xg = await A.recCancelarDe(`${R}-g`, 'cancelado pelo cliente');
  rg = await recId(rg.id);
  ok(xg.ok === true && xg.mantida === null && rg.status === 'CANCELADA' && rg.motivo === 'cancelado pelo cliente', 'cliente cancela pelo aplicativo: CANCELADA');
  ok(d.length === 1 && (await cob(d[0].txid)).status === 'CANCELADA', 'o débito já agendado também foi cancelado');
  const [, sim] = await I.inter('GET', `/pix/v2/rec/${rg.id_rec}`, null, await I.token(true));
  ok(sim.status === 'CANCELADA', 'cancelada no Inter');
}
let [, rh] = await autorizado(`${R}-h`);
if (ok(rh && rh.status === 'APROVADA', 'outra autorização aprovada')) {
  await simular('rec', rh.id_rec, 'cancelar');
  const log = await A.recRodada();
  rh = await recId(rh.id);
  ok(rh.status === 'CANCELADA' && rh.motivo === 'informado pelo Inter' && log.includes(`rec ${rh.id_rec};CANCELADA`), 'cliente cancela no app do banco: o cron percebe');
  ok(lig('aviso', 'auto_encerrado', `${R}-h`) === 1, "aviso 'auto_encerrado' uma vez");
}
const [, ri] = await autorizado(`${R}-i`);
if (ok(ri && ri.status === 'APROVADA', 'outra autorização aprovada')) {
  await simular('rec', ri.id_rec, 'cancelar');
  const xi = await A.recCancelarDe(`${R}-i`, 'cancelado pelo cliente');
  ok(xi.ok === true && (await recId(ri.id)).status === 'CANCELADA', 'cancelar pelo aplicativo o que já estava cancelado no banco: resolve na hora');
}

titulo('8. Pix Automático: troca de plano');
let [, r1] = await autorizado(`${R}-j`, 49.99, 'plano A');
const [, r2] = await autorizado(`${R}-j`, 79.99, 'plano B');
if (ok(r1 && r2 && r1.id !== r2.id && r2.status === 'APROVADA', 'segundo plano autorizado para o mesmo cliente')) {
  r1 = await recId(r1.id);
  ok(r1.status === 'CANCELADA' && r1.motivo === 'troca de plano', 'a autorização anterior foi cancelada sozinha');
  ok((await A.recEstado(`${R}-j`)).dados === 'plano B', 'vale o plano novo');
}

titulo('9. Pix Automático: cliente que não deve ser cobrado e ciclo perdido');
let [, rk] = await autorizado(`${R}-k`);
if (ok(rk && rk.status === 'APROVADA', 'autorização aprovada')) {
  await ligPode(`${R}-k`, 'cliente bloqueado');
  await venceEm(rk, 4, true); await A.recRodada();
  rk = await recId(rk.id);
  ok(rk.status === 'CANCELADA' && rk.motivo === 'cliente bloqueado' && (await debitos(rk.id_rec)).length === 0, 'ligPodeCobrar negou: nenhum débito e autorização cancelada');
}
let [, rm] = await autorizado(`${R}-m`);
if (ok(rm && rm.status === 'APROVADA', 'autorização aprovada')) {
  const v = await venceEm(rm, 1, true);
  const log = await A.recRodada();
  rm = await recId(rm.id);
  ok(log.includes(`rec ${rm.id_rec};ciclo perdido`) && Number(rm.ciclo) === 1 && rm.proximo_venc === A.somaMeses(v, 1) && rm.status === 'APROVADA', 'vencimento a 1 dia (cron parado): ciclo pulado, autorização mantida');
  ok((await debitos(rm.id_rec)).length === 0 && lig('aviso', 'ciclo_perdido', `${R}-m`) === 1, "nenhum débito e aviso 'ciclo_perdido'");
  await A.recCancelarDe(`${R}-m`, 'fim do teste');
}
const feitosPacote = feitos, falhasPacote = falhas;

titulo('10. Cache do token (no pacote, token.json e token-rec.json; aqui, a memória da função e a tabela pix_token)');
const pedidosToken = escopo => interChamadas.filter(c => c.caminho === '/oauth/v2/token' && new URLSearchParams(c.corpo).get('scope') === escopo).length;
const ESC_REC = I.ESCOPO_COB + ' ' + I.ESCOPO_REC;
ok(pedidosToken(I.ESCOPO_COB) === 1 && pedidosToken(ESC_REC) === 1, `partes 1 a 9: um pedido de token do Pix avulso e um do Pix Automático (${pedidosToken(I.ESCOPO_COB)} e ${pedidosToken(ESC_REC)})`);
const guardado = (await q(`select de from pix_token where tipo = 'cob'`)).rows[0];
ok(guardado && /^[0-9a-f]{40}$/.test(guardado.de), 'token guardado na tabela com o SHA-1 do endereço e do client_id');
I.esquecerTokensDaMemoria();
ok(await I.token() === 'simulado' && pedidosToken(I.ESCOPO_COB) === 1, 'instância nova da função: usa o token guardado, sem pedir outro');
process.env.INTER_CLIENT_ID = 'outra-integracao';
await I.token();
ok(pedidosToken(I.ESCOPO_COB) === 2, 'outra integração (outro client_id): não reaproveita o token antigo');
process.env.INTER_CLIENT_ID = 'id-de-teste';
await I.token();
await q(`update pix_token set expira = now() + interval '30 seconds' where tipo = 'cob'`);
I.esquecerTokensDaMemoria();
const antesToken = pedidosToken(I.ESCOPO_COB);
await I.token();
ok(pedidosToken(I.ESCOPO_COB) === antesToken + 1, 'token a menos de 1 minuto de vencer: pede outro');

titulo('11. Chamadas, corpos e cabeçalhos iguais aos do pacote (inter.php, pix.php e pix-automatico.php)');
{
  const chamadas = interChamadas.filter(c => c.base === SIMULADOR && c.caminho !== '/simular');
  const de = (metodo, re) => chamadas.filter(c => c.metodo === metodo && re.test(c.caminho));
  const json = c => { try { return JSON.parse(c.corpo); } catch { return null; } };
  const chaves = o => (o && typeof o === 'object' ? Object.keys(o).join(',') : '');
  const cab = (c, k) => c.cabecalhos[k];
  const comToken = c => cab(c, 'Authorization') === 'Bearer simulado' && cab(c, 'Accept') === 'application/json';
  const tks = de('POST', /^\/oauth\/v2\/token$/);
  ok(tks.length >= 3 && tks.every(c => cab(c, 'Content-Type') === 'application/x-www-form-urlencoded' && cab(c, 'Accept') === 'application/json' && !cab(c, 'Authorization')
    && [...new URLSearchParams(c.corpo).keys()].join(',') === 'client_id,client_secret,grant_type,scope' && new URLSearchParams(c.corpo).get('grant_type') === 'client_credentials'),
  `token: POST /oauth/v2/token em formulário (client_id, client_secret, grant_type=client_credentials, scope), sem Authorization (${tks.length} pedidos)`);
  const cobs = de('PUT', /^\/pix\/v2\/cob\/[A-Za-z0-9]{32}$/);
  ok(cobs.length >= 10 && cobs.every(c => { const j = json(c); return cab(c, 'Content-Type') === 'application/json' && comToken(c)
    && chaves(j) === 'calendario,valor,chave,solicitacaoPagador' && chaves(j.calendario) === 'expiracao' && j.calendario.expiracao === 3600
    && chaves(j.valor) === 'original' && /^\d+\.\d{2}$/.test(j.valor.original) && j.chave === 'chave-de-teste@exemplo.com' && typeof j.solicitacaoPagador === 'string'; }),
  `cobrança avulsa: PUT /pix/v2/cob/{txid} com calendario.expiracao, valor.original (texto, 2 casas), chave e solicitacaoPagador (${cobs.length} pedidos)`);
  const gets = chamadas.filter(c => c.metodo === 'GET');
  ok(gets.length >= 20 && gets.every(c => c.corpo === '' && !cab(c, 'Content-Type') && comToken(c)), `consultas (GET /cob, /rec, /cobr): sem corpo, com Accept e o token (${gets.length} pedidos)`);
  const locs = de('POST', /^\/pix\/v2\/locrec$/);
  ok(locs.length >= 5 && locs.every(c => c.corpo === '' && !cab(c, 'Content-Type') && comToken(c)), `location: POST /pix/v2/locrec sem corpo (${locs.length} pedidos)`);
  const recs = de('POST', /^\/pix\/v2\/rec$/);
  ok(recs.length >= 5 && recs.every(c => { const j = json(c); return chaves(j) === 'vinculo,calendario,valor,politicaRetentativa,loc,ativacao'
    && chaves(j.vinculo) === 'contrato,objeto,devedor' && /^(cpf|cnpj),nome$/.test(chaves(j.vinculo.devedor)) && /^CREDFLUX[A-Za-z0-9]*R\d+$/.test(j.vinculo.contrato) && j.vinculo.contrato.length <= 35
    && j.vinculo.objeto.length <= 35 && chaves(j.calendario) === 'dataInicial,periodicidade' && j.calendario.periodicidade === 'MENSAL'
    && chaves(j.valor) === 'valorRec' && /^\d+\.\d{2}$/.test(j.valor.valorRec) && j.politicaRetentativa === 'PERMITE_3R_7D'
    && Number.isInteger(j.loc) && chaves(j.ativacao) === 'dadosJornada' && chaves(j.ativacao.dadosJornada) === 'txid' && comToken(c); }),
  `recorrência: POST /pix/v2/rec com vinculo (contrato, objeto, devedor com CPF ou CNPJ e nome), calendario MENSAL, valorRec, PERMITE_3R_7D, loc e dadosJornada.txid (${recs.length} pedidos)`);
  const qrs = gets.filter(c => /^\/pix\/v2\/rec\/[A-Za-z0-9]+$/.test(c.caminho) && /^\?txid=[A-Za-z0-9]{32}$/.test(c.busca));
  ok(qrs.length > 0 && qrs.length === recs.length, `QR composto: um GET /pix/v2/rec/{idRec}?txid={txid} depois de cada recorrência criada (${qrs.length} pedidos)`);
  const cobrs = de('PUT', /^\/pix\/v2\/cobr\/[A-Za-z0-9]{32}$/);
  ok(cobrs.length >= 3 && cobrs.every(c => { const j = json(c); return chaves(j) === 'idRec,infoAdicional,calendario,valor,ajusteDiaUtil,recebedor'
    && chaves(j.calendario) === 'dataDeVencimento' && chaves(j.valor) === 'original' && /^\d+\.\d{2}$/.test(j.valor.original) && j.ajusteDiaUtil === false
    && igual(j.recebedor, { conta: '1234567', agencia: '0001', tipoConta: 'CORRENTE' }) && comToken(c); }),
  `débito mensal: PUT /pix/v2/cobr/{txid} com idRec, infoAdicional, dataDeVencimento, valor.original, ajusteDiaUtil=false e recebedor (${cobrs.length} pedidos)`);
  const patches = chamadas.filter(c => c.metodo === 'PATCH');
  ok(patches.some(c => /^\/pix\/v2\/rec\//.test(c.caminho)) && patches.some(c => /^\/pix\/v2\/cobr\//.test(c.caminho)) && patches.every(c => c.corpo === '{"status":"CANCELADA"}' && comToken(c)),
    `cancelamentos: PATCH /pix/v2/rec/{idRec} e /pix/v2/cobr/{txid} com {"status":"CANCELADA"} (${patches.length} pedidos)`);
  const novas = de('POST', /^\/pix\/v2\/cobr\/[A-Za-z0-9]{32}\/retentativa\/\d{4}-\d{2}-\d{2}$/);
  ok(novas.length === 3 && novas.every(c => c.corpo === '' && comToken(c)), `novas tentativas: POST /pix/v2/cobr/{txid}/retentativa/{AAAA-MM-DD} sem corpo (${novas.length} pedidos)`);
  ok(chamadas.every(c => !('x-conta-corrente' in c.cabecalhos)), 'sem INTER_CONTA_CORRENTE, nenhum pedido leva o cabeçalho x-conta-corrente');
  process.env.INTER_CONTA_CORRENTE = '98765';
  await I.inter('GET', `/pix/v2/cob/${a.txid}`, null, await I.token());
  delete process.env.INTER_CONTA_CORRENTE;
  ok(interChamadas.at(-1).cabecalhos['x-conta-corrente'] === '98765', 'com INTER_CONTA_CORRENTE, o pedido leva x-conta-corrente');
}

titulo('12. Ligação com o CredFlux: assinatura, pagamentos, login, valor, transação e agendamento');
await execSql(semAgenda(ler('atualizacao_03.sql')));   // volta aos pontos de ligação de verdade (os do CredFlux)
async function como(email, sql, params) {
  return naFila(async () => {
    await db.exec(`reset role; select set_config('request.jwt.claims', '${JSON.stringify({ email })}', false); set role authenticated;`);
    try { return await db.query(sql, params); } finally { await db.exec('reset role'); }
  });
}
async function falha(email, sql, params) { try { await como(email, sql, params); return null; } catch (er) { return er.message; } }
async function falhaAnon(sql) {
  return naFila(async () => {
    await db.exec(`reset role; select set_config('request.jwt.claims', '', false); set role anon;`);
    try { await db.query(sql); return null; } catch (er) { return er.message; } finally { await db.exec('reset role'); }
  });
}
await como('ana@x.com', `select criar_conta('Conta Ana','Ana')`);
await como('bob@x.com', `select criar_conta('Conta Bob','Bob')`);
await q('update config set preco_mensal = 99.90, pix_inter = false where id = 1');
const contaAna = (await q(`select id::text from contas where nome = 'Conta Ana'`)).rows[0].id;
const jwt = email => 'Bearer eyJteste.' + Buffer.from(email).toString('base64url');
async function pedir(email, corpo, cab = {}) {
  const r = await F.tratar(new Request('https://x/functions/v1/pix', { method: 'POST', body: JSON.stringify(corpo), headers: { ...(email ? { Authorization: jwt(email) } : {}), ...cab } }));
  return { status: r.status, j: await r.json().catch(() => null) };
}
const assinatura = async nome => (await q('select assinatura_ate from contas where nome = $1', [nome])).rows[0]?.assinatura_ate;
const maior = (d1, d2) => (d1 > d2 ? d1 : d2);

let rr = await pedir(null, { acao: 'criar', meses: 1 });
ok(rr.status === 401, 'sem login: recusado');
rr = await pedir('ana@x.com', { acao: 'criar', meses: 1 });
ok(rr.status === 400 && /ainda não foi ligada/.test(rr.j?.erro), 'cobrança pelo Inter ainda desligada no painel do administrador: recusada');
await q('update config set pix_inter = true where id = 1');
rr = await pedir('ana@x.com', { acao: 'criar', meses: 13 });
ok(rr.status === 400, 'mais de 12 meses: recusado');
const antesAna = await assinatura('Conta Ana');
const c3 = await pedir('ana@x.com', { acao: 'criar', meses: 3, valor: 0.01 });
ok(c3.status === 200 && Math.abs(c3.j.valor - 299.7) < 0.005, `3 meses custam R$ 299,70 pelo preço do painel; o valor mandado pela tela é ignorado (${c3.j?.valor})`);
const l3 = await cob(c3.j?.txid);
ok(l3 && l3.referencia === contaAna && l3.dados === '{"meses":3}' && l3.descricao === 'CredFlux: assinatura de 3 meses', 'cobrança gravada para a conta, com os meses comprados');
rr = await pedir('bob@x.com', { acao: 'status', txid: c3.j?.txid });
ok(rr.status === 404, 'outra conta não enxerga a cobrança');
rr = await pedir('ana@x.com', { acao: 'status', txid: c3.j?.txid });
ok(rr.status === 200 && rr.j.pago === false && rr.j.status === 'ATIVA', 'antes de pagar: ATIVA');
await simular('cob', c3.j.txid, 'pagar');
rr = await pedir('ana@x.com', { acao: 'status', txid: c3.j.txid });
const depoisAna = await assinatura('Conta Ana');
ok(rr.j?.pago === true && depoisAna === A.somaMeses(maior(antesAna, I.hoje()), 3), `pago: a assinatura soma 3 meses a partir do vencimento atual (${antesAna} → ${depoisAna})`);
const pg3 = (await q('select * from pagamentos where txid = $1', [c3.j.txid])).rows;
ok(pg3.length === 1 && pg3[0].status === 'confirmado' && Number(pg3[0].valor) === 299.7 && pg3[0].meses === 3 && pg3[0].informado_por === 'Pix (Banco Inter)', 'o pagamento entra na lista da conta, já confirmado');
await pedir('ana@x.com', { acao: 'status', txid: c3.j.txid }); await F.conferirPix();
ok(await assinatura('Conta Ana') === depoisAna && (await q('select count(*)::int n from pagamentos where txid = $1', [c3.j.txid])).rows[0].n === 1, 'conferir de novo não soma outra vez');

const c1 = await pedir('ana@x.com', { acao: 'criar', meses: 1 });
await simular('cob', c1.j.txid, 'pagar');
await execSql(`alter table pagamentos add constraint teste_falha check (txid <> '${c1.j.txid}')`);
const antesT = await assinatura('Conta Ana');
rr = await pedir('ana@x.com', { acao: 'status', txid: c1.j.txid });
ok(rr.status === 500 && (await cob(c1.j.txid)).pago_em === null && await assinatura('Conta Ana') === antesT && !/teste_falha|pagamentos/.test(JSON.stringify(rr.j)),
  'erro ao lançar o pagamento: nada gravado (nem a cobrança paga, nem a assinatura) e a tela recebe mensagem genérica');
await execSql('alter table pagamentos drop constraint teste_falha');
const dupla = await Promise.all([I.rpc('pix_confirmar', { p_txid: c1.j.txid, p_pago_em: null }), I.rpc('pix_confirmar', { p_txid: c1.j.txid, p_pago_em: null })]);
ok(dupla.filter(y => y.agora).length === 1 && await assinatura('Conta Ana') === A.somaMeses(maior(antesT, I.hoje()), 1)
  && (await q('select count(*)::int n from pagamentos where txid = $1', [c1.j.txid])).rows[0].n === 1, 'dois pedidos de confirmação juntos: a assinatura soma uma vez só');

await q(`update contas set assinatura_ate = $1 where nome = 'Conta Bob'`, [A.somaDias(I.hoje(), -10)]);
const cb = await pedir('bob@x.com', { acao: 'criar', meses: 1 });
await simular('cob', cb.j.txid, 'pagar');
await pedir('bob@x.com', { acao: 'status', txid: cb.j.txid });
ok(await assinatura('Conta Bob') === A.somaMeses(I.hoje(), 1), 'assinatura vencida: o mês pago conta do dia do pagamento');

const segredo = (await q('select segredo from pix_cron where id = 1')).rows[0].segredo;
rr = await pedir(null, { acao: 'conferir' });
const rrErrada = await pedir(null, { acao: 'conferir' }, { 'x-pix-cron': segredo.slice(0, -1) + 'x' });
ok(rr.status === 401 && rrErrada.status === 401, 'conferência sem a senha do agendamento, ou com senha errada: recusada');
rr = await pedir(null, { acao: 'conferir' }, { 'x-pix-cron': segredo });
ok(rr.status === 200 && rr.j.ok === true && /^[0-9a-f]{64}$/.test(segredo), 'conferência com a senha que só o banco conhece: roda');
rr = await pedir(null, { acao: 'ping' });
ok(rr.status === 200 && rr.j.ok === true && rr.j.teste === false && rr.j.pix_auto === true, 'ping responde sem login (sem valor de teste, Pix Automático ligado)');
rr = await pedir('ana@x.com', { acao: 'testar_token' });
const rrAdm = await pedir('admin@x.com', { acao: 'testar_token' });
ok(rr.status === 403 && rrAdm.status === 200 && rrAdm.j.resultados.length === 2 && rrAdm.j.resultados.every(t => /: ACEITO$/.test(t)) && !JSON.stringify(rrAdm.j).includes('simulado'),
  `testar o acesso ao Inter: só o administrador, sem mostrar o token (${rrAdm.j?.resultados?.join(' / ')})`);
delete process.env.INTER_BASE;
const rrSemBase = await pedir('admin@x.com', { acao: 'testar_token' });
process.env.INTER_BASE = SIMULADOR;
ok(rrSemBase.status === 200 && /Falta o segredo INTER_BASE/.test(rrSemBase.j?.resultados?.[0] || ''), `segredo faltando: o teste do administrador diz qual (${rrSemBase.j?.resultados?.[0]})`);
rr = await pedir(null, { acao: 'testar_token' }, { 'x-pix-cron': segredo });
const rrTokErrada = await pedir(null, { acao: 'testar_token' }, { 'x-pix-cron': segredo.slice(0, -1) + 'x' });
ok(rr.status === 200 && rr.j.resultados?.length === 2 && rr.j.resultados.every(t => /: ACEITO$/.test(t)) && rrTokErrada.status === 401,
  'testar o acesso com a senha do agendamento, sem login: roda; com a senha errada, pede login');

const antesAuto = await assinatura('Conta Ana');
const pa = await pedir('ana@x.com', { acao: 'criar', automatico: true, documento: CPF_EXEMPLO, nome: 'Ana Pagadora' });
const prox = A.somaMeses(maior(antesAuto, I.hoje()), 1);
ok(pa.status === 200 && pa.j.automatico === true && pa.j.proximo === prox && Math.abs(pa.j.valor - 99.9) < 0.005, `Pix Automático: um mês agora (R$ 99,90) e o primeiro débito quando ele acabar (${pa.j?.proximo})`);
await simular('cob', pa.j.txid, 'pagar');
rr = await pedir('ana@x.com', { acao: 'status', txid: pa.j.txid });
let est = await pedir('ana@x.com', { acao: 'estado' });
ok(rr.j?.pago === true && await assinatura('Conta Ana') === prox && est.j.pix_auto === true && est.j.recorrencia?.proximo === prox && Math.abs(est.j.recorrencia?.valor - 99.9) < 0.005,
  'QR pago: assinatura até o primeiro débito e a autorização aparece ativa na tela');
rr = await pedir('ana@x.com', { acao: 'criar', automatico: true, documento: CPF_EXEMPLO, nome: 'Ana Pagadora' });
ok(rr.status === 400 && /já está no Pix Automático/.test(rr.j?.erro), 'pedir de novo o mesmo plano: recusado');
let ra = await rec(contaAna);
const va = await venceEm(ra, 4, true);
await q('update contas set assinatura_ate = $1 where id::text = $2', [va, contaAna]);
await A.recRodada();
let da = await debitos(ra.id_rec);
ok(da.length === 1 && da[0].venc === va && Math.abs(Number(da[0].valor) - 99.9) < 0.005, 'débito do mês emitido no valor autorizado');
await simular('cobr', da[0].txid, 'pagar'); await A.recRodada();
ok(await assinatura('Conta Ana') === A.somaMeses(va, 1) && (await q('select informado_por from pagamentos where txid = $1', [da[0].txid])).rows[0]?.informado_por === 'Pix Automático (Banco Inter)',
  `débito pago: assinatura até o vencimento seguinte (${A.somaMeses(va, 1)}) e pagamento na lista da conta`);
ra = await recId(ra.id);
const vb = await venceEm(ra, 5);
await q('update contas set assinatura_ate = $1 where id::text = $2', [vb, contaAna]);
await A.recRodada();
da = await debitos(ra.id_rec);
const txb = da.find(y => y.venc === vb)?.txid;
await simular('cobr', txb, 'falhar'); await A.recRodada();
est = await pedir('ana@x.com', { acao: 'estado' });
ok(await assinatura('Conta Ana') === A.somaDias(vb, 7) && est.j.recorrencia?.atraso === true, `débito que falhou: a assinatura segue até 7 dias depois do vencimento (${A.somaDias(vb, 7)}) e a tela mostra o atraso`);
rr = await pedir('ana@x.com', { acao: 'cancelar_auto' });
est = await pedir('ana@x.com', { acao: 'estado' });
ok(rr.status === 200 && rr.j.ok === true && est.j.recorrencia === null && (await cob(txb)).status === 'CANCELADA', 'a conta cancela o Pix Automático pela tela (e o débito em nova tentativa)');

await q(`update contas set assinatura_ate = $1 where nome = 'Conta Bob'`, [I.hoje()]);
const pb = await pedir('bob@x.com', { acao: 'criar', automatico: true, documento: '11.222.333/0001-81', nome: 'Bob Ltda' });
await simular('cob', pb.j.txid, 'pagar'); await pedir('bob@x.com', { acao: 'status', txid: pb.j.txid });
let rb = (await q('select * from pix_recorrencias where txid_inicial = $1', [pb.j.txid])).rows[0];
await q(`delete from contas where nome = 'Conta Bob'`);
await venceEm(rb, 4, true); await A.recRodada();
rb = await recId(rb.id);
ok(rb.status === 'CANCELADA' && rb.motivo === 'conta excluída' && (await debitos(rb.id_rec)).length === 0, 'conta excluída depois de autorizar (com CNPJ): nenhum débito e a autorização é cancelada');

ok(putsVistos.length > 0 && putsVistos.every(p => p.status === 'CRIANDO'), `cada cobrança já estava gravada como CRIANDO quando o pedido saiu para o Inter (${putsVistos.length} pedidos conferidos)`);
falharProximoPut = true;
const cf = await pedir('ana@x.com', { acao: 'criar', meses: 1 });
const ultimaAna = (await q('select * from pix_cobrancas where referencia = $1 order by criada_em desc limit 1', [contaAna])).rows[0];
ok(cf.status === 502 && /Falha na conexão/.test(cf.j?.erro) && ultimaAna?.status === 'FALHOU', 'rede caiu no pedido ao Inter: a cobrança fica gravada como FALHOU e a tela recebe mensagem genérica');

const docs = ['11144477735', '111.444.777-35', '11222333000181', '11.222.333/0001-81'];
const colunas = (await q(`select table_name, column_name from information_schema.columns where table_schema = 'public' and data_type in ('text', 'character varying', 'jsonb', 'json')`)).rows;
const achados = [];
for (const { table_name: t, column_name: c } of colunas) {
  if ((await q(`select count(*)::int n from public."${t}" where "${c}"::text like any($1)`, [docs.map(dd => `%${dd}%`)])).rows[0].n) achados.push(`${t}.${c}`);
}
ok(achados.length === 0, `o CPF e o CNPJ de quem paga não ficam em tabela nenhuma (${colunas.length} colunas de texto conferidas)` + (achados.length ? ': ' + achados.join(', ') : ''));
const foram = interChamadas.filter(c => c.caminho === '/pix/v2/rec' && c.metodo === 'POST' && docs.some(dd => c.corpo.includes(dd))).length;
ok(!registroFuncao.some(l => docs.some(dd => l.includes(dd))) && foram >= 2, `nem no registro da função (${registroFuncao.length} linhas); só seguiram para o Inter, ao criar a autorização (${foram} pedidos)`);

const perm = (await q(`select
    count(*) filter (where has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('anon', p.oid, 'execute'))::int abertas,
    count(*) filter (where not has_function_privilege('service_role', p.oid, 'execute'))::int sem_servico, count(*)::int total
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'pix\\_%'`)).rows[0];
const negada = /permission denied/i;
ok(perm.total >= 40 && perm.abertas === 0 && perm.sem_servico === 0 && negada.test(await falha('ana@x.com', `select pix_confirmar('x', null)`) || '') && negada.test(await falhaAnon(`select pix_cron_ok('x')`) || ''),
  `as ${perm.total} funções pix_* só servem à função pix (chave de serviço): o aplicativo e quem não entrou recebem "permission denied"`);
const tabelas = ['pix_cobrancas', 'pix_recorrencias', 'pix_token', 'pix_registro', 'pix_cron'];
const fechadas = [];
for (const t of tabelas) if (negada.test(await falha('ana@x.com', `select * from ${t}`) || '') && negada.test(await falhaAnon(`select * from ${t}`) || '')) fechadas.push(t);
ok(fechadas.length === tabelas.length, `as tabelas do Pix não aparecem para o aplicativo (${fechadas.join(', ')})`);

titulo('13. Certificado em toda chamada (mTLS), num servidor local que exige certificado');
function acharOpenssl() {
  for (const c of [process.env.OPENSSL, 'openssl', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe']) {
    if (c && spawnSync(c, ['version']).status === 0) return c;
  }
  return null;
}
const openssl = acharOpenssl();
if (!openssl) escrever('  (sem o openssl nesta máquina: esta parte não rodou)');
else {
  // os certificados de teste ficam numa pasta temporária, apagada no fim (ou na pasta indicada, fora do repositório)
  if (PASTA_TLS && path.resolve(PASTA_TLS).toLowerCase().startsWith(RAIZ.toLowerCase())) { escrever('PARADO: a pasta dos certificados de teste não pode ficar dentro do repositório.'); process.exit(2); }
  const dir = PASTA_TLS ? path.resolve(PASTA_TLS) : fs.mkdtempSync(path.join(os.tmpdir(), 'credflux-pix-tls-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'teste.cnf'), [
    '[req]', 'distinguished_name = dn', 'prompt = no', '[dn]', 'CN = teste',
    '[v3_ca]', 'basicConstraints = critical,CA:TRUE', 'keyUsage = critical,keyCertSign,cRLSign', 'subjectKeyIdentifier = hash',
    '[srv]', 'subjectAltName = DNS:localhost,IP:127.0.0.1', 'extendedKeyUsage = serverAuth', '[cli]', 'extendedKeyUsage = clientAuth', '',
  ].join('\n'));
  const ossl = args => { const r = spawnSync(openssl, args, { cwd: dir, env: { ...process.env, MSYS_NO_PATHCONV: '1' } }); if (r.status !== 0) throw new Error('openssl: ' + r.stderr); };
  ossl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-config', 'teste.cnf', '-extensions', 'v3_ca', '-subj', '/CN=CA de teste do CredFlux']);
  for (const [nome, cn, ext] of [['servidor', 'localhost', 'srv'], ['cliente', 'credflux-teste', 'cli']]) {
    ossl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${nome}.key`, '-out', `${nome}.csr`, '-config', 'teste.cnf', '-subj', `/CN=${cn}`]);
    ossl(['x509', '-req', '-in', `${nome}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', `${nome}.crt`, '-days', '2', '-extfile', 'teste.cnf', '-extensions', ext]);
  }
  ossl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'intruso.key', '-out', 'intruso.crt', '-days', '2', '-config', 'teste.cnf', '-subj', '/CN=intruso']);
  const arq = n => fs.readFileSync(path.join(dir, n), 'utf8');
  CA_TESTE = arq('ca.crt');
  const vistos = [];
  let recusados = 0;
  const servidorTls = https.createServer({ key: arq('servidor.key'), cert: arq('servidor.crt'), ca: CA_TESTE, requestCert: true, rejectUnauthorized: true }, (req, res) => {
    vistos.push({ cn: req.socket.getPeerCertificate()?.subject?.CN || '', metodo: req.method, caminho: req.url });
    const partes = [];
    req.on('data', c => partes.push(c));
    req.on('end', () => {
      const ida = http.request({ host: '127.0.0.1', port: 5199, method: req.method, path: req.url, headers: { ...req.headers, host: '127.0.0.1:5199' } },
        volta => { res.writeHead(volta.statusCode, volta.headers); volta.pipe(res); });
      ida.on('error', () => { res.writeHead(502); res.end(); });
      ida.end(Buffer.concat(partes));
    });
  });
  servidorTls.on('tlsClientError', () => { recusados++; });
  await new Promise(okk => servidorTls.listen(0, '127.0.0.1', okk));
  const n0 = interChamadas.length;
  ok(interChamadas.filter(c => c.base === SIMULADOR).length > 0 && interChamadas.filter(c => c.base === SIMULADOR).every(c => !c.comCertificado), 'no simulador (http://) nenhuma chamada levou certificado, como no pacote');
  process.env.INTER_BASE = `https://localhost:${servidorTls.address().port}`;
  process.env.INTER_CERTIFICADO = arq('cliente.crt');                                      // o conteúdo do arquivo, como está
  process.env.INTER_CHAVE_PRIVADA = Buffer.from(arq('cliente.key')).toString('base64');   // o conteúdo em Base64
  const m1 = await P.pixCriar({ referencia: `${R}-mtls`, valor: 1.23, descricao: 'Teste mTLS' });
  if (m1.ok) await simular('cob', m1.txid, 'pagar');
  const s1 = m1.ok ? await P.pixStatus(m1.txid, `${R}-mtls`) : null;
  ok(m1.ok && s1?.pago === true, 'Pix criado, conferido e pago através do servidor que exige certificado' + (m1.ok ? '' : ': ' + m1.erro));
  ok(vistos.length >= 4 && vistos.every(v => v.cn === 'credflux-teste') && vistos.some(v => v.caminho === '/oauth/v2/token'),
    `as ${vistos.length} chamadas chegaram com o certificado da integração, inclusive a do token (${[...new Set(vistos.map(v => v.metodo + ' ' + v.caminho.split('/').slice(0, 4).join('/')))].join(', ')})`);
  ok(interChamadas.slice(n0).length === vistos.length && interChamadas.slice(n0).every(c => c.comCertificado), 'nenhuma chamada ao endereço https saiu sem certificado');
  process.env.INTER_CERTIFICADO = '';
  const nv = vistos.length;
  const m2 = await P.pixCriar({ referencia: `${R}-mtls`, valor: 1.23 });
  ok(!m2.ok && m2.http === 502 && /Falha na conexão/.test(m2.erro) && vistos.length === nv, 'sem o certificado nos segredos: nada sai para o Inter e a tela recebe a mensagem genérica');
  process.env.INTER_CERTIFICADO = arq('intruso.crt'); process.env.INTER_CHAVE_PRIVADA = arq('intruso.key');
  I.esquecerTokensDaMemoria(); await q('delete from pix_token');
  const m3 = await P.pixCriar({ referencia: `${R}-mtls2`, valor: 1.23 });
  ok(!m3.ok && recusados > 0 && vistos.length === nv, `certificado que não é da integração: o servidor recusa a conexão (${recusados}) e nada é cobrado`);
  process.env.INTER_BASE = SIMULADOR;
  delete process.env.INTER_CERTIFICADO; delete process.env.INTER_CHAVE_PRIVADA;
  servidorTls.close();
  if (!PASTA_TLS) fs.rmSync(dir, { recursive: true, force: true });
}

servidorSupabase.close();
await db.close();
escrever(`\nPartes 1 a 9 (cenários do teste-simulador.php): ${falhasPacote ? `${falhasPacote} de ${feitosPacote} FALHARAM` : `as ${feitosPacote} conferências passaram`}.`);
escrever(falhas ? `RESULTADO: ${falhas} de ${feitos} conferências FALHARAM.` : `RESULTADO: as ${feitos} conferências passaram.`);
if (falhas || process.argv.includes('--registro')) escrever('\nRegistro da função (console):\n' + registroFuncao.map(l => '  ' + l).join('\n'));
process.exit(falhas ? 1 : 0);
