/* Banco Inter · Pix Automático (Jornada 3: um QR Code que paga o primeiro período e autoriza os débitos seguintes).
   Porte do inter/pix-automatico.php do pacote "pacote-inter-api".
   Só funciona com os segredos INTER_PIX_AUTOMATICO=1 e INTER_RECEBEDOR_CONTA (mais INTER_RECEBEDOR_AGENCIA e
   INTER_RECEBEDOR_TIPO, se não forem 0001 e CORRENTE); sem isso a função segue só com o Pix avulso.
   Ciclo: data_inicial é o primeiro débito; cada cobrança sai 5 dias antes do vencimento (o Banco Central aceita de 2
   a 10) e vale até o vencimento seguinte. Débito que falha: até 3 novas tentativas em datas diferentes, até 7 dias
   depois do vencimento; esgotadas, a autorização é cancelada e a conta volta ao Pix avulso.
   O CPF ou CNPJ de quem paga passa por aqui só para criar a recorrência no Inter: não é gravado.
   recRodada() roda na conferência de 5 em 5 minutos. Nomes dos campos: developers.inter.co/references/pix-automatico. */
import { avisa, agora, brasilia, cfg, corta, deBrasilia, hoje, inter, msg, novoTxid, registra, rpc, semDocumento, soLetrasNumeros, time, token } from './inter.ts';
import { confirmaPago, horarioPago } from './pix.ts';
import { ligCarencia, ligPodeCobrar, ligPrimeiroVencimento } from './ligacao.ts';

export const REC_DIAS_ANTES = 5, REC_DIAS_MIN = 2, REC_CARENCIA = 7, REC_NOVAS = 3;
// status da última tentativa de débito que contam como falha. Na especificação do Banco Central a tentativa pode estar
// SOLICITADA, AGENDADA, PAGA, CANCELADA, REJEITADA ou EXPIRADA; os três últimos nomes da lista são precaução do Xtruct
export const REC_TENT_FALHOU = ['EXPIRADA', 'REJEITADA', 'CANCELADA', 'FALHA', 'FALHOU', 'NAO_LIQUIDADA'];
// cobrança recorrente ainda em andamento (COBR_ABERTA do PHP): a função pix_aberta do atualizacao_03.sql

export function pixAutoAtivo(): boolean {
  const r = cfg('pix_recebedor');
  return Boolean(cfg('pix_automatico')) && !!r && !!r.conta;
}

const diasNoMes = (a: number, m: number) => new Date(Date.UTC(a, m, 0)).getUTCDate();   // m de 1 a 12
const dataIso = (a: number, m: number, d: number) => `${String(a).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
// n meses depois de ini ('AAAA-MM-DD'), sempre contando do dia original: 31/01 → 28/02 → 31/03 (regra de ciclo do Pix Automático)
export function somaMeses(ini: string, n: number): string {
  const m0 = +ini.slice(5, 7) - 1 + Math.trunc(n), dia = +ini.slice(8, 10);
  const a = +ini.slice(0, 4) + Math.floor(m0 / 12), m = ((m0 % 12) + 12) % 12 + 1;
  return dataIso(a, m, Math.min(dia, diasNoMes(a, m)));
}
export function somaDias(d: string, n: number): string {
  return new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) + Math.trunc(n) * 86400000).toISOString().slice(0, 10);
}
// mesmo dia do mês seguinte às 23:59:59 (Brasília); se o mês seguinte for mais curto, o último dia dele (31/10 → 30/11)
export function umMesDepois(t: number): number {
  const [d] = brasilia(t);
  let a = +d.slice(0, 4), m = +d.slice(5, 7) + 1;
  const dia = +d.slice(8, 10);
  if (m > 12) { m = 1; a++; }
  return deBrasilia(`${dataIso(a, m, Math.min(dia, diasNoMes(a, m)))} 23:59:59`);
}
function digitoDoc(s: string, pesos: number[]): number {
  let t = 0;
  pesos.forEach((p, i) => { t += Number(s[i]) * p; });
  const r = t % 11;
  return r < 2 ? 0 : 11 - r;
}
// CPF ou CNPJ conferido pelos dígitos: devolve { cpf } ou { cnpj }, ou null
export function documentoValido(s: unknown): Record<string, string> | null {
  const d = String(s ?? '').replace(/\D+/g, '');
  if (/^(\d)\1+$/.test(d)) return null;
  if (d.length === 11) return digitoDoc(d, [10, 9, 8, 7, 6, 5, 4, 3, 2]) === +d[9] && digitoDoc(d, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]) === +d[10] ? { cpf: d } : null;
  if (d.length === 14) return digitoDoc(d, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]) === +d[12] && digitoDoc(d, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]) === +d[13] ? { cnpj: d } : null;
  return null;
}
// número do contrato da recorrência, até 35 letras e números: prefixo + referência + R + número da linha em pix_recorrencias
export function recContrato(ref: string, id: number): string {
  const fim = 'R' + Math.trunc(id);
  return (soLetrasNumeros(cfg('prefixo')).slice(0, 8) + soLetrasNumeros(ref)).slice(0, 35 - fim.length) + fim;
}
// roda um passo da rodada sem deixar que a falha de um item pare os outros
async function semParar(rotulo: string, f: () => Promise<string>): Promise<string> {
  try { return await f(); } catch (e) { console.error(`Inter ${rotulo}: ${semDocumento(msg(e))}`); return 'ERRO'; }
}
const reais = (v: unknown) => Number(v).toFixed(2);

/* ---------------- autorização ---------------- */
// cobrança imediata já criada (txid): prende a ela uma recorrência e devolve o QR composto, ou [null, mensagem]
export async function recCriar(ref: string, txid: string, desc: string, dados: string | null, valor: number, teste: boolean,
  doc: Record<string, string>, nome: string, tk: string): Promise<[{ copiaECola: string; proximo: string } | null, string]> {
  const ini = String(await ligPrimeiroVencimento(ref, dados));   // PONTO DE LIGAÇÃO: data do primeiro débito
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ini) || ini < somaDias(hoje(), REC_DIAS_MIN + 1)) {
    return [null, `Data do primeiro débito inválida: pix_lig_primeiro_vencimento precisa devolver AAAA-MM-DD, pelo menos ${REC_DIAS_MIN + 1} dias à frente.`];
  }
  const [codLoc, loc] = await inter('POST', '/pix/v2/locrec', null, tk);
  if (codLoc < 200 || codLoc >= 300 || !loc?.id) return [null, 'O Inter recusou a autorização (location).'];
  const id = Number(await rpc('pix_rec_inserir', { p_ref: ref, p_txid: txid, p_descricao: desc, p_dados: dados, p_valor: valor, p_teste: teste, p_inicio: ini }));
  const [cod, r] = await inter('POST', '/pix/v2/rec', {
    vinculo: { contrato: recContrato(ref, id), objeto: corta(desc, 35), devedor: { ...doc, nome } },
    calendario: { dataInicial: ini, periodicidade: 'MENSAL' },
    valor: { valorRec: reais(valor) },
    politicaRetentativa: 'PERMITE_3R_7D', loc: Math.trunc(Number(loc.id)), ativacao: { dadosJornada: { txid } },
  }, tk);
  if (cod < 200 || cod >= 300 || !r?.idRec) {
    await rpc('pix_rec_falhou', { p_id: id });
    console.error('Inter: recorrência recusada ' + semDocumento(JSON.stringify({ http: cod, resposta: r })));
    return [null, cod === 400 ? 'O Inter não aceitou os dados da autorização. Confira o CPF ou CNPJ.' : 'O Inter recusou a autorização.'];
  }
  await rpc('pix_rec_criada', { p_id: id, p_id_rec: r.idRec, p_txid: txid });
  const [codQr, g] = await inter('GET', `/pix/v2/rec/${encodeURIComponent(r.idRec)}?txid=${encodeURIComponent(txid)}`, null, tk);
  if (codQr !== 200 || !g?.dadosQR?.pixCopiaECola) return [null, 'O Inter não devolveu o QR Code da autorização.'];
  return [{ copiaECola: String(g.dadosQR.pixCopiaECola), proximo: ini }, ''];
}
// consulta o status no Inter e aplica. Aprovada: as autorizações anteriores da mesma referência são canceladas (troca de plano)
export async function recConferir(r: any, tk: string): Promise<string> {
  const [cod, j] = await inter('GET', `/pix/v2/rec/${encodeURIComponent(r.id_rec)}`, null, tk);
  if (cod !== 200 || !j?.status) return '';
  const st = String(j.status);
  if (st === r.status) return st;
  if (st === 'APROVADA') {
    await rpc('pix_rec_aprovada', { p_id: r.id });
    for (const v of await rpc('pix_rec_outras', { p_ref: r.referencia, p_id: r.id }) || []) await recCancelar(v, 'troca de plano', tk);
    await avisa('auto_aprovado', r.referencia, { recorrencia: { ...r, status: 'APROVADA' } });
  } else if (['CANCELADA', 'REJEITADA', 'EXPIRADA'].includes(st)) {
    await rpc('pix_rec_encerrar', { p_id: r.id, p_status: st, p_motivo: 'informado pelo Inter' });
    if (r.status === 'APROVADA') await avisa('auto_encerrado', r.referencia, { recorrencia: { ...r, status: st }, situacao: st });
  }
  return st;
}
// cancela no Inter (e a cobrança ainda cancelável). Devolve { ok, mantida: vencimento da cobrança que não deu mais para cancelar }
export async function recCancelar(r: any, motivo: string, tkDado: string | null = null): Promise<{ ok: boolean; mantida: string | null }> {
  const tk = tkDado || await token(true);
  if (r.id_rec) {
    if (!tk) return { ok: false, mantida: null };
    const [cod] = await inter('PATCH', `/pix/v2/rec/${encodeURIComponent(r.id_rec)}`, { status: 'CANCELADA' }, tk);
    if (cod < 200 || cod >= 300) {
      // recusou porque já estava encerrada no Inter (o cliente cancelou no app do banco)? Então é só acertar aqui
      const st = cod ? await recConferir(r, tk) : '';
      return { ok: ['CANCELADA', 'REJEITADA', 'EXPIRADA'].includes(st), mantida: null };
    }
  }
  let mantida: string | null = null;
  if (r.id_rec) {
    for (const c of await rpc('pix_cobr_abertas_da_rec', { p_id_rec: r.id_rec }) || []) {
      const [cod] = await inter('PATCH', `/pix/v2/cobr/${c.txid}`, { status: 'CANCELADA' }, tk);
      if (cod >= 200 && cod < 300) await rpc('pix_cob_status', { p_txid: c.txid, p_status: 'CANCELADA', p_so_aberta: false });
      else mantida = c.venc;
    }
  }
  await rpc('pix_rec_encerrar', { p_id: r.id, p_status: 'CANCELADA', p_motivo: corta(motivo, 60) });
  return { ok: true, mantida };
}
// cancela as autorizações de uma referência (a conta pediu, ou foi excluída). mantida: data de um débito já agendado
// que o Inter não deixou mais cancelar (ele ainda vai acontecer)
export async function recCancelarDe(ref: string, motivo: string): Promise<{ ok: boolean; mantida: string | null }> {
  const res = { ok: true, mantida: null as string | null };
  for (const r of await rpc('pix_rec_ativas_de', { p_ref: String(ref) }) || []) {
    const x = await recCancelar(r, motivo);
    if (!x.ok) res.ok = false;
    if (x.mantida) res.mantida = x.mantida;
  }
  return res;
}
// autorização ativa de uma referência, para a tela: valor, próximo débito ('AAAA-MM-DD') e se há débito atrasado em nova tentativa. Ou null
export async function recEstado(ref: string): Promise<{ id_rec: string; valor: number; descricao: string; dados: string | null; proximo: string; atraso: boolean } | null> {
  const e = await rpc('pix_rec_estado', { p_ref: String(ref) });
  return e ? { ...e, valor: Number(e.valor), atraso: e.atraso === true } : null;
}

/* ---------------- cobrança mensal ---------------- */
export async function recEmitir(r: any, tk: string): Promise<string> {
  const dia = hoje(), v = String(r.proximo_venc);
  // PONTO DE LIGAÇÃO: conta excluída (ou outro motivo) não é cobrada, e a autorização é cancelada
  const pode = await ligPodeCobrar(r);
  if (pode !== true) {
    const m = typeof pode === 'string' && pode !== '' ? pode : 'cobrança dispensada';
    await recCancelar(r, m, tk);
    return m;
  }
  if (await recConferir(r, tk) !== 'APROVADA') return 'nao aprovada';
  const prox = somaMeses(String(r.data_inicial), Number(r.ciclo) + 1);
  if (v < somaDias(dia, REC_DIAS_MIN)) {   // a conferência ficou parada e o prazo passou: o Inter recusaria. Pula o ciclo e avisa
    await rpc('pix_rec_avancar', { p_id: r.id, p_proximo: prox });
    await avisa('ciclo_perdido', r.referencia, { recorrencia: r, venc: v });
    return 'ciclo perdido';
  }
  const txid = novoTxid();
  const novo = await rpc('pix_cobr_inserir', {
    p_txid: txid, p_ref: r.referencia, p_descricao: r.descricao, p_dados: r.dados, p_valor: r.valor, p_teste: r.teste,
    p_id_rec: r.id_rec, p_venc: v, p_ciclo_ate: prox,
  });
  if (!novo?.ok) {   // uma cobrança por ciclo: a rodada anterior parou no meio. Emitida, só avança o ciclo; senão, refaz na próxima
    if (novo?.status === 'CRIANDO') await rpc('pix_cobr_apagar_criando', { p_id_rec: r.id_rec, p_venc: v });
    else await rpc('pix_rec_avancar', { p_id: r.id, p_proximo: prox });
    return 'ja existe';
  }
  const rc = cfg('pix_recebedor');
  const receb = { conta: rc.conta, agencia: rc.agencia, tipoConta: rc.tipoConta || 'CORRENTE' };
  const [cod, j] = await inter('PUT', `/pix/v2/cobr/${txid}`, {
    idRec: r.id_rec, infoAdicional: corta(r.descricao, 140), calendario: { dataDeVencimento: v },
    valor: { original: reais(r.valor) }, ajusteDiaUtil: false, recebedor: receb,
  }, tk);
  if (cod < 200 || cod >= 300) {   // tenta de novo na próxima rodada
    await rpc('pix_cob_apagar', { p_txid: txid });
    console.error('Inter: cobrança recorrente recusada ' + semDocumento(JSON.stringify({ http: cod, resposta: j })));
    return `recusada ${cod}`;
  }
  await rpc('pix_cob_status', { p_txid: txid, p_status: corta(j?.status !== undefined && j?.status !== null ? String(j.status) : 'CRIADA', 30), p_so_aberta: false });
  await rpc('pix_rec_avancar', { p_id: r.id, p_proximo: prox });
  await registra('cobrancas.csv', [txid, 'debito automatico', String(r.referencia ?? ''), reais(r.valor).replace('.', ','), r.teste ? 'teste' : ''].join(';'));
  return 'emitida';
}
// primeiro débito que falhou: a assinatura segue até 7 dias depois do vencimento, para as novas tentativas
export async function recCarencia(c: any): Promise<void> {
  if (c.carencia === true) return;
  await rpc('pix_cobr_carencia', { p_txid: c.txid });
  await ligCarencia(c, `${somaDias(String(c.venc), REC_CARENCIA)} 23:59:59`);   // PONTO DE LIGAÇÃO
}
// tentativas esgotadas ou cobrança recusada: cancela a autorização e avisa (a conta volta a pagar por Pix avulso)
export async function recFalhou(c: any, st: string): Promise<void> {
  await rpc('pix_cob_status', { p_txid: c.txid, p_status: corta(st, 30), p_so_aberta: false });
  const r = await rpc('pix_rec_por_id_rec', { p_id_rec: c.id_rec });
  if (r && r.status === 'APROVADA') await recCancelar(r, 'débito não realizado');
  await avisa('debito_falhou', c.referencia, { cobranca: { ...c, status: st }, situacao: st });
}
// consulta um débito mensal no Inter: pago, recusado, ou com tentativa que falhou (aí agenda outra data)
export async function cobrConferir(c: any, tk: string): Promise<string> {
  const [cod, j] = await inter('GET', `/pix/v2/cobr/${c.txid}`, null, tk);
  if (cod !== 200 || !j?.status) return '';
  const st = String(j.status);
  if (st === 'CONCLUIDA') { await confirmaPago(c.txid, horarioPago(j)); return st; }
  if (st === 'REJEITADA' || st === 'EXPIRADA') { await recFalhou(c, st); return st; }
  if (st !== c.status) await rpc('pix_cob_status', { p_txid: c.txid, p_status: corta(st, 30), p_so_aberta: false });
  if (st === 'CANCELADA' || !Array.isArray(j.tentativas) || !j.tentativas.length) return st;
  const ult = j.tentativas[j.tentativas.length - 1];
  if (!REC_TENT_FALHOU.includes(ult?.status !== undefined && ult?.status !== null ? String(ult.status) : '')) return st;
  const r = await rpc('pix_rec_por_id_rec', { p_id_rec: c.id_rec });
  if (!r || r.status !== 'APROVADA') {   // o cliente cancelou
    await rpc('pix_cob_status', { p_txid: c.txid, p_status: 'FALHOU', p_so_aberta: false });
    return 'FALHOU';
  }
  const dia = hoje();
  const base = ult?.dataLiquidacao ? String(ult.dataLiquidacao).slice(0, 10) : String(c.venc);
  const nova = [somaDias(dia, 1), somaDias(base, 2)].sort()[1];                                  // a mais tarde das duas
  const limite = [somaDias(String(c.venc), REC_CARENCIA), somaDias(String(c.ciclo_ate), -1)].sort()[0];   // a mais cedo
  if (Number(c.novas_tent) >= REC_NOVAS || nova > limite) { await recFalhou(c, 'FALHOU'); return 'FALHOU'; }
  if (c.carencia !== true) {
    await recCarencia(c);
    await avisa('debito_nova_tentativa', c.referencia, { cobranca: c, nova, limite, tentativas: REC_NOVAS });
  }
  const [codNova] = await inter('POST', `/pix/v2/cobr/${c.txid}/retentativa/${nova}`, null, tk);
  if (codNova >= 200 && codNova < 300) await rpc('pix_cobr_nova_tentativa', { p_txid: c.txid });
  return `nova tentativa ${codNova}`;
}
// rodada da conferência: autorizações à espera, cobranças em aberto e cobranças do próximo ciclo. Devolve o que mudou, para o registro
export async function recRodada(): Promise<string[]> {
  if (!pixAutoAtivo()) return [];
  const tk = await token(true);
  if (!tk) return ['sem acesso ao Inter'];
  const log: string[] = [];
  for (const r of await rpc('pix_rec_criadas') || []) {
    const st = await semParar(`rec ${r.id_rec}`, async () => {
      let s = await recConferir(r, tk);
      if (s === 'CRIADA' && Date.parse(r.criada_em) / 1000 < time() - 86400) { await recCancelar(r, 'não autorizada', tk); s = 'cancelada por prazo'; }
      return s;
    });
    if (st !== 'CRIADA' && st !== '') log.push(`rec ${r.id_rec};${st}`);
  }
  // autorização ativa: de hora em hora, para perceber logo o cancelamento feito no app do banco do cliente
  for (const r of await rpc('pix_rec_a_conferir', { p_antes: agora(time() - 3600) }) || []) {
    const st = await semParar(`rec ${r.id_rec}`, () => recConferir(r, tk));
    if (st !== '' && st !== 'ERRO') await rpc('pix_rec_conferida', { p_id: r.id });
    if (st !== 'APROVADA' && st !== '') log.push(`rec ${r.id_rec};${st}`);
  }
  for (const c of await rpc('pix_cobr_abertas', { p_desde: somaDias(hoje(), -60) }) || []) {
    const st = await semParar(`cobr ${c.txid}`, () => cobrConferir(c, tk));
    if (st !== c.status && st !== '') log.push(`cobr ${c.txid};${st}`);
  }
  for (const r of await rpc('pix_rec_a_emitir', { p_ate: somaDias(hoje(), REC_DIAS_ANTES) }) || []) {
    log.push(`rec ${r.id_rec};` + await semParar(`rec ${r.id_rec}`, () => recEmitir(r, tk)));
  }
  return log;
}
