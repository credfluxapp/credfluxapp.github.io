// CredFlux: assinatura paga por Pix do Banco Inter, com confirmação automática.
// Porte do pacote "pacote-inter-api" (PHP, tirado do Xtruct em 30/11/2026). Este arquivo junta o exemplos/api-pix.php
// (o que a tela do aplicativo chama), o conferir-pix.php (a conferência de 5 em 5 minutos) e o exemplos/testar-token.php.
// O resto: inter.ts (núcleo), pix.ts (Pix avulso), pix-automatico.ts (Pix Automático) e ligacao.ts (pontos de ligação).
//
// Publicar em Supabase › Edge Functions com o nome "pix", os cinco arquivos desta pasta e "Verify JWT" desligado: o
// agendamento chama sem login (com a senha do cabeçalho x-pix-cron), e a função confere o login sozinha quando o pedido
// vem do aplicativo. Configuração: os segredos INTER_* (LEIAME, seção 7). Nunca grave o certificado, a chave ou o
// client_secret em arquivo.
//
// Pedidos (POST com JSON):
//   {acao:'ping'}                                     sem login: { ok, teste, pix_auto }
//   {acao:'conferir'}                                 só o agendamento (cabeçalho x-pix-cron): Pix avulsos pendentes e
//                                                     a rodada do Pix Automático
//   {acao:'criar', meses}                             com login: Pix avulso de 1 a 12 meses
//   {acao:'criar', automatico:true, documento, nome}  com login: Pix Automático (um mês agora e a autorização dos seguintes)
//                                                     → { txid, valor, copiaECola, expiracao, teste, automatico, proximo }
//   {acao:'status', txid}                             com login: { status, pago } (só a cobrança da própria conta)
//   {acao:'estado'}                                   com login: { pix_auto, recorrencia } (Pix Automático ativo, ou null)
//   {acao:'cancelar_auto'}                            com login: { ok, mantida } (cancela a autorização do Pix Automático)
//   {acao:'testar_token'}                             só administrador, ou com a senha do agendamento (x-pix-cron):
//                                                     pede um token novo ao Inter, sem criar cobrança
// O valor é sempre decidido aqui (preço do painel × meses); o navegador só escolhe quantos meses.
import { apagarToken, cfg, erro, msg, registra, rpc, semDocumento, token } from './inter.ts';
import { emTeste, pixConferePendentes, pixCriar, pixStatus } from './pix.ts';
import { pixAutoAtivo, recCancelarDe, recEstado, recRodada } from './pix-automatico.ts';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const env = (k: string): string => String((globalThis as any).Deno?.env.get(k) ?? '');

function erroHttp(mensagem: string, status: number) { return Object.assign(new Error(mensagem), { status }); }

async function emailDoLogin(req: Request): Promise<string> {
  const auth = req.headers.get('Authorization') || '';
  if (!/^Bearer\s+eyJ/.test(auth)) throw erroHttp('Entre no CredFlux para pagar a assinatura.', 401);
  const r = await fetch(`${env('SUPABASE_URL')}/auth/v1/user`, { headers: { Authorization: auth, apikey: req.headers.get('apikey') || env('SUPABASE_ANON_KEY') } });
  if (!r.ok) throw erroHttp('Entre no CredFlux para pagar a assinatura.', 401);
  const u = await r.json();
  const email = String(u?.email || '').toLowerCase();
  if (!email) throw erroHttp('Entre no CredFlux para pagar a assinatura.', 401);
  return email;
}

// conferir-pix.php: os Pix avulsos ainda sem confirmação e a rodada do Pix Automático. O que muda vai para o registro
// conferir-pix.log (tabela pix_registro). Com a conferência parada, o Pix avulso ainda é confirmado pela tela aberta,
// mas o Pix Automático para inteiro: nenhum débito é emitido.
export async function conferirPix(): Promise<{ ok: boolean; mudou: number }> {
  let mudou = 0;
  try {
    const r = await pixConferePendentes();
    for (const [txid, st] of Object.entries(r)) {
      if (st === 'ATIVA') continue;
      mudou++;
      await registra('conferir-pix.log', `${txid};${st === '' ? 'sem resposta do Inter' : st}`);
    }
    for (const linha of await recRodada()) { mudou++; await registra('conferir-pix.log', linha); }
    return { ok: true, mudou };
  } catch (e) {
    console.error('conferir-pix: ' + semDocumento(msg(e)));
    await registra('conferir-pix.log', 'ERRO;' + msg(e));
    return { ok: false, mudou };
  }
}

// exemplos/testar-token.php: pede um token novo ao Inter (sem o guardado), sem criar cobrança e sem mostrar o token
export async function testarToken(): Promise<{ base: string; resultados: string[] }> {
  const resultados: string[] = [];
  let base = '';
  try {
    base = String(cfg('base'));
    for (const rec of [false, true]) {
      const nome = rec ? 'Pix Automático (cob, rec, cobr e payloadlocationrec)' : 'Pix avulso (cob)';
      if (rec && !pixAutoAtivo()) { resultados.push(`${nome}: desligado, não testado.`); continue; }
      await apagarToken(rec);   // sem cache: o pedido vai mesmo ao Inter
      const tk = await token(rec);
      resultados.push(`${nome}: ${tk ? 'ACEITO' : 'RECUSADO. ' + (erro() || 'Sem resposta.')}`);
    }
  } catch (e) {   // configuração incompleta: o administrador vê o que falta (a mensagem não traz segredo)
    resultados.push(`Configuração: ${msg(e)}`);
  }
  return { base, resultados };
}

export async function tratar(req: Request): Promise<Response> {
  const resposta = (corpo: unknown, status = 200) => new Response(JSON.stringify(corpo), {
    status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return resposta({ erro: 'Use POST.' }, 405);
  let corpo: any = {};
  try { corpo = await req.json(); } catch { corpo = {}; }
  if (!corpo || typeof corpo !== 'object') corpo = {};
  const acao = String(corpo.acao || '');
  try {
    if (acao === 'ping') return resposta({ ok: true, teste: emTeste(), pix_auto: pixAutoAtivo() });
    // A senha do agendamento fica só no banco (tabela pix_cron): com ela, a conferência e o teste de acesso rodam sem login
    const doAgendamento = async () => await rpc('pix_cron_ok', { p_segredo: req.headers.get('x-pix-cron') || '' }) === true;
    if (acao === 'conferir') {
      if (!await doAgendamento()) return resposta({ erro: 'Só o agendamento roda a conferência.' }, 401);
      const r = await conferirPix();
      return resposta(r, r.ok ? 200 : 500);
    }
    if (acao === 'testar_token' && req.headers.get('x-pix-cron') && await doAgendamento()) return resposta(await testarToken());
    const email = await emailDoLogin(req);
    const auto = acao === 'criar' && Boolean(corpo.automatico);
    // Pix Automático: um mês por vez. Pix avulso: de 1 a 12 meses
    const meses = acao === 'criar' && !auto ? Number(corpo.meses ?? 1) : 1;
    if (!Number.isInteger(meses) || meses < 1 || meses > 12) return resposta({ erro: 'Escolha de 1 a 12 meses.' }, 400);
    const quem = await rpc('pix_quem', { p_email: email, p_meses: meses });
    if (acao === 'testar_token') {
      if (!quem?.admin) return resposta({ erro: 'Só o administrador testa o acesso ao Inter.' }, 403);
      return resposta(await testarToken());
    }
    if (!quem?.referencia) return resposta({ erro: 'Entre numa conta do CredFlux para continuar.', login: true }, 401);
    const ref = String(quem.referencia);
    if (acao === 'criar') {
      if (!quem.ligado) return resposta({ erro: 'A cobrança pelo Banco Inter ainda não foi ligada pelo administrador.' }, 400);
      let p: Record<string, unknown> = { referencia: ref, valor: quem.valor, descricao: quem.descricao, dados: quem.dados };
      // Pix Automático: o CPF ou CNPJ de quem paga vem da tela, segue para o Inter e não é gravado
      if (auto) p = { automatico: true, documento: String(corpo.documento ?? ''), nome: String(corpo.nome ?? '').trim() || String(quem.nome ?? ''), ...p };
      const c = await pixCriar(p);
      if (!c.ok) return resposta({ erro: c.erro }, c.http);
      const { ok: _ok, ...cobranca } = c;
      return resposta(cobranca);
    }
    if (acao === 'status') {
      const s = await pixStatus(String(corpo.txid ?? ''), ref);
      if (!s) return resposta({ erro: 'Cobrança não encontrada.' }, 404);
      return resposta({ status: s.status, pago: s.pago });
    }
    if (acao === 'estado') {
      const a = pixAutoAtivo();
      return resposta({ pix_auto: a, recorrencia: a ? await recEstado(ref) : null });
    }
    if (acao === 'cancelar_auto') {
      const x = await recCancelarDe(ref, 'cancelado pelo cliente');
      if (!x.ok) return resposta({ erro: 'O Inter não respondeu. Tente de novo em instantes; se preferir, cancele também no app do seu banco.' }, 502);
      return resposta({ ok: true, mantida: x.mantida });   // mantida: data de um débito já agendado que não deu mais para cancelar
    }
    return resposta({ erro: 'Ação inválida.' }, 400);
  } catch (e: any) {
    if (e?.status) return resposta({ erro: e.message }, e.status);
    // erro inesperado (banco, configuração): vai para o registro da função; o navegador recebe só uma mensagem genérica
    console.error('pix: ' + semDocumento(msg(e)));
    return resposta({ erro: 'Erro interno no servidor. Tente de novo em instantes.' }, 500);
  }
}

(globalThis as any).Deno?.serve(tratar);
