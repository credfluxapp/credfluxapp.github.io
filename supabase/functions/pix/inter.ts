/* Banco Inter · núcleo da integração: configuração, chamada HTTPS com certificado (mTLS), token e banco de dados.
   Porte para o Supabase (Deno, TypeScript) do inter/inter.php do pacote "pacote-inter-api" (Xtruct, 30/11/2026).
   As outras partes: pix.ts (Pix avulso), pix-automatico.ts (Pix Automático), ligacao.ts (pontos de ligação) e
   index.ts (o endereço que a tela do aplicativo e o agendamento chamam).

   O que muda em relação ao PHP, por causa do lugar onde roda (não há disco guardado entre um pedido e outro):
   - configuração: os segredos da função no Supabase (INTER_BASE, INTER_CLIENT_ID...), no lugar do config.php;
   - certificado e chave: o conteúdo dos dois arquivos do Inter nos segredos INTER_CERTIFICADO e INTER_CHAVE_PRIVADA,
     no lugar dos arquivos da pasta privada;
   - cache do token e registros (cobrancas.csv, conferir-pix.log, eventos.log): tabelas pix_token e pix_registro;
   - banco de dados: as funções pix_* do supabase/atualizacao_03.sql, pela API, com a chave de serviço. A transação que
     confirma o pagamento fica numa delas (pix_confirmar), com o ponto de ligação do pagamento dentro.
   Nenhuma função daqui encerra o pedido: quando o Inter não responde, a função devolve [0, null], null ou '' e o
   motivo fica em erro(). Erro de configuração ou de banco de dados vira exceção. */
import { ligAviso } from './ligacao.ts';

// permissões (escopos) pedidas ao Inter. O Pix avulso só precisa das duas primeiras; o Pix Automático, de todas
export const ESCOPO_COB = 'cob.write cob.read';
export const ESCOPO_REC = 'rec.write rec.read cobr.write cobr.read payloadlocationrec.write payloadlocationrec.read';
// as datas do Pix (vencimento, hoje, um mês depois) são do horário de Brasília
export const FUSO = 'America/Sao_Paulo';

/* ---------------- configuração ----------------
   Os nomes das chaves são os do config.php do pacote; os valores vêm dos segredos da função (Edge Functions › Secrets). */
const env = (k: string): string => String((globalThis as any).Deno?.env.get(k) ?? '').trim();
const ligado = (v: string) => /^(1|true|sim|s|yes|on)$/i.test(v);
const numero = (v: string, padrao: number) => {
  const n = Number(v.replace(',', '.'));
  return v !== '' && Number.isFinite(n) ? n : padrao;
};

export function cfg(k: string): any {
  const base = env('INTER_BASE');
  if (!base) throw new Error('Falta o segredo INTER_BASE na função pix: o endereço do Inter (produção, sandbox ou simulador).');
  switch (k) {
    case 'base': return base;
    case 'client_id': return env('INTER_CLIENT_ID');
    case 'client_secret': return env('INTER_CLIENT_SECRET');
    case 'certificado': return env('INTER_CERTIFICADO');
    case 'chave_privada': return env('INTER_CHAVE_PRIVADA');
    case 'conta_corrente': return env('INTER_CONTA_CORRENTE');
    case 'chave_pix': return env('INTER_CHAVE_PIX');
    case 'pix_automatico': return ligado(env('INTER_PIX_AUTOMATICO'));
    case 'pix_recebedor':
      return { conta: env('INTER_RECEBEDOR_CONTA'), agencia: env('INTER_RECEBEDOR_AGENCIA') || '0001', tipoConta: env('INTER_RECEBEDOR_TIPO') || 'CORRENTE' };
    case 'marca': return env('INTER_MARCA') || 'CredFlux';
    case 'prefixo': return env('INTER_PREFIXO') || 'CREDFLUX';
    case 'valor_teste': return numero(env('INTER_VALOR_TESTE'), 0);
    case 'expiracao': return numero(env('INTER_EXPIRACAO'), 3600);
    case 'max_por_hora': return numero(env('INTER_MAX_POR_HORA'), 6);
  }
  throw new Error(`Chave de configuração desconhecida: ${k}`);
}

/* ---------------- utilidades ---------------- */
let ultimoErro = '';
// motivo da última falha de conversa com o Inter ('' quando deu certo). Com argumento, grava
export function erro(novo?: string): string {
  if (novo !== undefined) ultimoErro = String(novo);
  return ultimoErro;
}
export const msg = (e: unknown) => String((e as any)?.message ?? e);
// segundos, como o time() do PHP
export const time = () => Math.floor(Date.now() / 1000);
// instante para o banco (timestamptz). Sem argumento, agora
export const agora = (t?: number) => new Date((t === undefined ? time() : t) * 1000).toISOString();
export const corta = (s: unknown, n: number) => Array.from(String(s ?? '')).slice(0, n).join('');
export const soLetrasNumeros = (s: unknown) => String(s ?? '').replace(/[^A-Za-z0-9]/g, '');
// txid que veio de fora: só letras e números, de 26 a 35 (regra do Banco Central); senão ''
export function limpaTxid(t: unknown): string {
  const x = soLetrasNumeros(t);
  return x.length >= 26 && x.length <= 35 ? x : '';
}
// txid novo, de 32 caracteres: o prefixo (até 8 letras e números) e o resto ao acaso
export function novoTxid(): string {
  const p = soLetrasNumeros(cfg('prefixo')).slice(0, 8);
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  return p + hex.slice(0, 32 - p.length);
}
// o CPF ou CNPJ de quem paga não vai para registro nenhum: número solto com cara de CPF ou CNPJ vira [documento]
export const semDocumento = (s: unknown) =>
  String(s).replace(/(?<![A-Za-z0-9])(\d{3}\.?\d{3}\.?\d{3}-?\d{2}|\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2})(?![A-Za-z0-9])/g, '[documento]');

// data e hora de Brasília de um instante (segundos): ['AAAA-MM-DD', 'HH:MM:SS']
const partesBR = new Intl.DateTimeFormat('en-CA', {
  timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
export function brasilia(t: number = time()): [string, string] {
  const p: Record<string, string> = {};
  for (const x of partesBR.formatToParts(new Date(t * 1000))) p[x.type] = x.value;
  return [`${p.year}-${p.month}-${p.day}`, `${p.hour}:${p.minute}:${p.second}`];
}
// hoje em Brasília ('AAAA-MM-DD'), como o date('Y-m-d') do PHP com o fuso fixado
export const hoje = () => brasilia()[0];
// 'AAAA-MM-DD HH:MM:SS' no horário de Brasília → segundos (o strtotime do PHP)
export function deBrasilia(s: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (!m) return NaN;
  const comoUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) / 1000;
  const [d, h] = brasilia(comoUtc);
  const visto = Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10), +h.slice(0, 2), +h.slice(3, 5), +h.slice(6, 8)) / 1000;
  return comoUtc + (comoUtc - visto);
}

// uma linha a mais num registro (no pacote, cobrancas.csv, conferir-pix.log e eventos.log; aqui, a tabela pix_registro)
export async function registra(arquivo: string, linha: string): Promise<void> {
  try { await rpc('pix_registrar', { p_arquivo: arquivo, p_linha: semDocumento(linha) }); }
  catch (e) { console.error(`Inter registro ${arquivo}: ${msg(e)}`); }
}
// chama o ponto de ligação dos avisos sem deixar que uma falha dele (e-mail fora do ar) atrapalhe o pagamento
export async function avisa(evento: string, ref: unknown, d: Record<string, unknown> = {}): Promise<void> {
  try { await ligAviso(evento, ref === null || ref === undefined ? '' : String(ref), d); }
  catch (e) { console.error(`Inter aviso ${evento}: ${msg(e)}`); }
}
// resposta de falha das funções que o endereço chama: { ok: false, http: código sugerido, erro: mensagem para o cliente }
export function falha(http: number, mensagem: string, detalhe?: unknown): { ok: false; http: number; erro: string } {
  if (detalhe !== undefined) console.error('Inter: ' + mensagem + ' ' + semDocumento(JSON.stringify(detalhe)));
  return { ok: false, http, erro: mensagem };
}

/* ---------------- banco de dados ----------------
   As funções pix_* do supabase/atualizacao_03.sql, pela API do Supabase, com a chave de serviço (só aqui dentro).
   Cada chamada é uma transação; erro de banco vira exceção. */
function chaveServico(): string {
  const k = env('CREDFLUX_CHAVE_SERVICO') || env('SUPABASE_SERVICE_ROLE_KEY') || env('SUPABASE_SECRET_KEY');
  if (k) return k;
  try {
    const m = JSON.parse(env('SUPABASE_SECRET_KEYS') || '{}');
    return String(m.default || Object.values(m)[0] || '');
  } catch { return ''; }
}
export async function rpc(nome: string, args: Record<string, unknown> = {}): Promise<any> {
  const chave = chaveServico();
  if (!chave) throw new Error('Sem a chave de serviço (SUPABASE_SERVICE_ROLE_KEY) na função pix.');
  const cab: Record<string, string> = { apikey: chave, 'Content-Type': 'application/json' };
  if (chave.startsWith('eyJ')) cab.Authorization = `Bearer ${chave}`;
  const r = await fetch(`${env('SUPABASE_URL')}/rest/v1/rpc/${nome}`, { method: 'POST', headers: cab, body: JSON.stringify(args) });
  const t = await r.text();
  if (!r.ok) throw new Error(`${nome}: ${r.status} ${semDocumento(t).slice(0, 500)}`);
  return t ? JSON.parse(t) : null;
}

/* ---------------- Inter ----------------
   Toda chamada vai com o certificado e a chave da integração (mTLS) e, depois do token, com Authorization: Bearer.
   Devolve [código HTTP, corpo JSON já lido]. Falha de rede ou de certificado: [0, null] e o motivo em erro(). */

// o conteúdo do arquivo como está (com as linhas -----BEGIN e -----END) ou esse mesmo conteúdo em Base64
function pem(v: string): string {
  let s = String(v || '').trim();
  if (!s) return '';
  if (!s.includes('-----BEGIN')) {
    try { s = new TextDecoder().decode(Uint8Array.from(atob(s.replace(/\s+/g, '')), (c) => c.charCodeAt(0))); }
    catch { return ''; }
  }
  s = s.replace(/\\n/g, '\n').replace(/\r\n?/g, '\n').trim() + '\n';
  return s.includes('-----BEGIN') ? s : '';
}
let tls: { cert: string; key: string; cliente: unknown } | null = null;
function clienteTls(): unknown {
  const cert = pem(cfg('certificado')), key = pem(cfg('chave_privada'));
  if (!cert || !key) throw new Error('faltam o certificado e a chave do Inter (segredos INTER_CERTIFICADO e INTER_CHAVE_PRIVADA)');
  if (tls && tls.cert === cert && tls.key === key) return tls.cliente;
  const D = (globalThis as any).Deno;
  if (typeof D?.createHttpClient !== 'function') throw new Error('este servidor não manda certificado (sem Deno.createHttpClient)');
  tls = { cert, key, cliente: D.createHttpClient({ cert, key }) };
  return tls.cliente;
}

export async function inter(metodo: string, caminho: string, corpo: unknown = null, tk: string | null = null, form = false): Promise<[number, any]> {
  erro('');
  const base = String(cfg('base')).replace(/\/+$/, '');
  const h: Record<string, string> = { Accept: 'application/json' };
  if (tk) h.Authorization = `Bearer ${tk}`;
  if (cfg('conta_corrente')) h['x-conta-corrente'] = cfg('conta_corrente');
  const op: Record<string, unknown> = { method: metodo, headers: h, signal: AbortSignal.timeout(25000) };
  if (corpo !== null) {
    if (form) { h['Content-Type'] = 'application/x-www-form-urlencoded'; op.body = new URLSearchParams(corpo as Record<string, string>).toString(); }
    else { h['Content-Type'] = 'application/json'; op.body = JSON.stringify(corpo); }
  }
  try {
    // no simulador (http://) não há certificado; no Inter (https://) ele é obrigatório em toda chamada
    if (/^https:\/\//i.test(base)) op.client = clienteTls();
    const r = await fetch(base + caminho, op as RequestInit);
    const t = await r.text();
    let j: any = null;
    try { j = t ? JSON.parse(t) : null; } catch { j = null; }
    return [r.status, j];
  } catch (e) {
    erro('Falha na conexão com o Inter: ' + msg(e));
    return [0, null];
  }
}

/* Token de acesso (OAuth2 client_credentials), guardado até 1 minuto antes de vencer: na memória desta instância da
   função e na tabela pix_token (vale para as próximas instâncias). rec = true pede também as permissões do Pix
   Automático; o cache é separado, para o Pix avulso não depender delas. O cache só vale para o mesmo endereço e o
   mesmo client_id: trocar de integração não reaproveita token antigo. Devolve o token ou null (motivo em erro()). */
const tokens = new Map<string, { token: string; expira: number; de: string }>();
async function sha1(s: string): Promise<string> {
  const b = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
}
export async function token(rec = false): Promise<string | null> {
  const tipo = rec ? 'rec' : 'cob';
  const de = await sha1(cfg('base') + '|' + cfg('client_id'));
  const m = tokens.get(tipo);
  if (m && m.de === de && m.expira > time() + 60) return m.token;
  try {
    const g = await rpc('pix_token_ler', { p_tipo: tipo, p_de: de, p_valido_ate: agora(time() + 60) });
    if (g?.token) {
      tokens.set(tipo, { token: g.token, expira: Math.floor(Date.parse(g.expira) / 1000), de });
      return g.token;
    }
  } catch (e) { console.error('Inter token guardado: ' + msg(e)); }
  const [cod, j] = await inter('POST', '/oauth/v2/token', {
    client_id: cfg('client_id'), client_secret: cfg('client_secret'), grant_type: 'client_credentials',
    scope: ESCOPO_COB + (rec ? ' ' + ESCOPO_REC : ''),
  }, null, true);
  if (cod !== 200 || !j?.access_token) {
    if (cod) erro(`O Inter recusou o acesso (HTTP ${cod}): confira client_id, client_secret, certificado, chave e as permissões da integração.`);
    return null;
  }
  const expira = time() + (j.expires_in !== undefined && j.expires_in !== null ? Math.trunc(Number(j.expires_in)) || 0 : 3600);
  tokens.set(tipo, { token: j.access_token, expira, de });
  try { await rpc('pix_token_gravar', { p_tipo: tipo, p_token: j.access_token, p_expira: agora(expira), p_de: de }); }
  catch (e) { console.error('Inter token: ' + msg(e)); }
  return j.access_token;
}
// apaga o token guardado (memória e tabela): o próximo pedido vai mesmo ao Inter
export async function apagarToken(rec = false): Promise<void> {
  tokens.delete(rec ? 'rec' : 'cob');
  await rpc('pix_token_apagar', { p_tipo: rec ? 'rec' : 'cob' });
}
// só a memória desta instância (os testes imitam assim uma instância nova da função)
export function esquecerTokensDaMemoria(): void { tokens.clear(); }
