/* Banco Inter · Pix avulso (cobrança imediata com QR Code) e a confirmação do pagamento.
   Porte do inter/pix.php do pacote "pacote-inter-api". O que o endereço (index.ts) chama:
     pixCriar({...})          cria a cobrança no Inter e devolve o Pix copia e cola (que vira o QR Code na tela)
     pixStatus(txid, ref)     a tela pergunta a cada 3 s se pagou; paga, o ponto de ligação do pagamento roda uma vez só
     pixConferePendentes()    a conferência de 5 em 5 minutos confere as cobranças ainda sem confirmação (tela fechada)
   Cada cobrança fica na tabela pix_cobrancas e numa linha do registro cobrancas.csv (tabela pix_registro). */
import { agora, avisa, cfg, corta, erro, falha, inter, limpaTxid, msg, novoTxid, registra, rpc, time, token } from './inter.ts';
import { documentoValido, pixAutoAtivo, recConferir, recCriar, recEstado } from './pix-automatico.ts';

// INTER_VALOR_TESTE maior que zero: toda cobrança sai com esse valor simbólico (teste com Pix de verdade)
export const emTeste = () => Number(cfg('valor_teste')) > 0;
const r2 = (v: number) => Math.round((v + Number.EPSILON) * 100) / 100;
export const valorCobrado = (valor: unknown) => Math.max(0.01, r2(emTeste() ? Number(cfg('valor_teste')) : Number(valor)));
const reais = (v: unknown) => Number(v).toFixed(2);   // number_format($v, 2, '.', '')

/* Cria a cobrança. p:
     valor       obrigatório, em reais. Decidido no servidor (preço do painel × meses): o navegador nunca escolhe o valor
     referencia  quem está sendo cobrado (o id da conta), até 64 caracteres. Volta no ponto de ligação do pagamento.
                 Com ela vale o limite de cobranças por hora (INTER_MAX_POR_HORA)
     descricao   texto que o pagador vê no app do banco, até 140 caracteres
     dados       livre, até 255 caracteres (texto ou objeto, gravado como JSON): os meses comprados
     automatico  true: o QR Code paga agora e autoriza o Pix Automático. Exige referencia, documento e nome
     documento   CPF ou CNPJ de quem paga (só no automático). Vai para o Inter e não é gravado
     nome        nome de quem paga (só no automático)
   Devolve { ok: true, txid, valor, copiaECola, expiracao (segundos), teste, automatico, proximo (data do primeiro
   débito automático, ou null) } ou { ok: false, http: código sugerido, erro: mensagem }. */
export async function pixCriar(p: Record<string, unknown>): Promise<any> {
  const ref = p.referencia !== undefined && p.referencia !== null ? corta(String(p.referencia).trim(), 64) : '';
  const desc = corta(String(p.descricao ?? '').trim() || String(cfg('marca')), 140);
  const dados = p.dados === undefined || p.dados === null ? null : typeof p.dados === 'object' ? JSON.stringify(p.dados) : String(p.dados);
  if (dados !== null && new TextEncoder().encode(dados).length > 255) return falha(400, "O campo 'dados' passa de 255 caracteres.");
  const auto = Boolean(p.automatico);
  const chave = String(cfg('chave_pix'));
  if (chave === '' || chave.startsWith('COLOQUE')) return falha(500, 'Chave Pix não configurada (segredo INTER_CHAVE_PIX da função pix).');
  if (p.valor === undefined || p.valor === null || !(Number(p.valor) > 0)) return falha(400, 'Valor da cobrança inválido.');
  // no máximo INTER_MAX_POR_HORA cobranças por hora para a mesma referência (cada abertura da tela de pagamento gera uma)
  const max = Math.trunc(Number(cfg('max_por_hora')));
  if (ref !== '' && max > 0) {
    const n = Number(await rpc('pix_cob_contar', { p_ref: ref, p_desde: agora(time() - 3600) }));
    if (n >= max) return falha(429, 'Muitas cobranças geradas na última hora. Use a última que apareceu ou tente mais tarde.');
  }
  const valor = valorCobrado(p.valor), teste = emTeste();
  // Pix Automático: confere antes de criar qualquer coisa no Inter. O CPF ou CNPJ só segue para o Inter; não é gravado
  let doc: Record<string, string> | null = null, nome = '';
  if (auto) {
    if (!pixAutoAtivo()) return falha(400, 'Pix Automático indisponível no momento.');
    if (ref === '') return falha(400, "O Pix Automático precisa da 'referencia' do cliente.");
    doc = documentoValido(p.documento ?? '');
    if (!doc) return falha(400, 'Informe um CPF ou CNPJ válido de quem vai pagar.');
    nome = corta(String(p.nome ?? '').trim(), 200);
    if (nome === '') return falha(400, 'Informe o nome de quem vai pagar.');
    const mesma = await recEstado(ref);
    if (mesma && Math.abs(mesma.valor - valor) < 0.005 && mesma.dados === dados) return falha(400, 'Este plano já está no Pix Automático.');
  }
  const exp = Math.max(60, Math.trunc(Number(cfg('expiracao'))));
  const txid = novoTxid();
  const tk = await token(auto);   // acesso ao Inter antes de registrar (sem acesso, nada fica gravado)
  // acesso recusado: a mensagem diz o que conferir. Falha de rede ou de certificado: o detalhe fica só no registro da função
  if (!tk) {
    const e = erro();
    return e.startsWith('O Inter recusou') ? falha(502, e) : falha(502, 'Falha na conexão com o Inter. Tente de novo em instantes.', e);
  }
  // registra antes de pedir a cobrança: uma cobrança nunca existe no Inter sem existir aqui
  await rpc('pix_cob_inserir', { p_txid: txid, p_ref: ref === '' ? null : ref, p_descricao: desc, p_dados: dados, p_valor: valor, p_teste: teste });
  const [cod, j] = await inter('PUT', `/pix/v2/cob/${txid}`, {
    calendario: { expiracao: exp }, valor: { original: reais(valor) },
    chave, solicitacaoPagador: corta(desc + (teste ? ' TESTE' : ''), 140),
  }, tk);
  if (cod < 200 || cod >= 300 || !j?.pixCopiaECola) {
    await rpc('pix_cob_status', { p_txid: txid, p_status: 'FALHOU', p_so_aberta: false });
    return falha(502, cod ? 'O Inter recusou a cobrança.' : 'Falha na conexão com o Inter. Tente de novo em instantes.', { http: cod, resposta: j, rede: erro() });
  }
  await rpc('pix_cob_status', { p_txid: txid, p_status: 'ATIVA', p_so_aberta: false });
  let copia = String(j.pixCopiaECola), proximo: string | null = null;
  if (auto) {
    const [qr, m] = await recCriar(ref, txid, desc, dados, valor, teste, doc as Record<string, string>, nome, tk);
    if (!qr) return falha(502, m);   // a cobrança simples expira sozinha, sem nunca ter sido mostrada
    copia = qr.copiaECola; proximo = qr.proximo;
  }
  await registra('cobrancas.csv', [txid, auto ? 'automatico' : 'avulso', ref, reais(valor).replace('.', ','), teste ? 'teste' : ''].join(';'));
  return { ok: true, txid, valor, copiaECola: copia, expiracao: exp, teste, automatico: auto, proximo };
}

/* Marca a cobrança como paga e chama o ponto de ligação do pagamento, uma vez só por cobrança, mesmo com dois pedidos
   ao mesmo tempo: a trava da linha, a transação e o ponto de ligação ficam no banco (pix_confirmar, no
   atualizacao_03.sql). Se o ponto de ligação der erro, nada é gravado e a próxima conferência tenta de novo.
   Vale para o Pix avulso e para o débito do Pix Automático. Devolve true se foi agora. */
export async function confirmaPago(txid: string, pagoEm: number | null = null): Promise<boolean> {
  const r = await rpc('pix_confirmar', { p_txid: txid, p_pago_em: pagoEm ? agora(pagoEm) : null });
  if (!r?.agora) return false;
  await avisa('pago', r.cobranca?.referencia ?? null, { cobranca: r.cobranca });
  return true;
}

// horário do pagamento informado pelo Inter (pix[0].horario), em segundos, ou null
export function horarioPago(j: any): number | null {
  const h = j?.pix?.[0]?.horario ? Date.parse(String(j.pix[0].horario)) : NaN;
  return Number.isFinite(h) && h > 0 ? Math.floor(h / 1000) : null;
}

// consulta a cobrança avulsa no Inter; paga: confirmaPago. Devolve o status do Inter ('' se não deu para consultar)
export async function pixConfere(txidDeFora: unknown): Promise<string> {
  const txid = limpaTxid(txidDeFora);
  if (txid === '') return '';
  const tk = await token();
  if (!tk) return '';
  const [cod, j] = await inter('GET', `/pix/v2/cob/${txid}`, null, tk);
  if (cod !== 200) return '';
  const st = j?.status !== undefined && j?.status !== null ? String(j.status) : '';
  if (st === 'CONCLUIDA') {
    await confirmaPago(txid, horarioPago(j));
  } else if (st === 'ATIVA') {
    // o Inter não muda o status quando o prazo do Pix acaba; 1 h depois do prazo ela não pode mais ser paga
    await rpc('pix_cob_expirar', { p_txid: txid, p_antes: agora(time() - Math.max(60, Math.trunc(Number(cfg('expiracao')))) - 3600) });
  } else if (st !== '') await rpc('pix_cob_status', { p_txid: txid, p_status: corta(st, 30), p_so_aberta: true });
  return st;
}

/* Para a tela que espera o pagamento. ref: a referência de quem está perguntando (só enxerga a própria cobrança);
   null não confere o dono. Devolve null se a cobrança não existe (ou é de outro), ou
   { status, pago, inter: false quando o Inter não respondeu e o status é o que estava gravado }. */
export async function pixStatus(txidDeFora: unknown, ref: string | null = null): Promise<{ status: string; pago: boolean; inter: boolean } | null> {
  const txid = limpaTxid(txidDeFora);
  const c = txid !== '' ? await rpc('pix_cob', { p_txid: txid }) : null;
  if (!c || (ref !== null && String(c.referencia ?? '') !== String(ref))) return null;
  if (c.pago_em) return { status: 'CONCLUIDA', pago: true, inter: true };
  if (c.tipo !== 'cob') return { status: c.status, pago: false, inter: false };   // débito mensal: quem confere é a rodada
  const st = await pixConfere(txid);
  // primeiro pagamento do Pix Automático: confere já a autorização, sem esperar a rodada
  if (st === 'CONCLUIDA' && c.id_rec && pixAutoAtivo()) {
    const r = await rpc('pix_rec_por_id_rec', { p_id_rec: c.id_rec });
    const tk = r && r.status === 'CRIADA' ? await token(true) : null;
    if (tk) await recConferir(r, tk);
  }
  return { status: st !== '' ? st : c.status, pago: st === 'CONCLUIDA', inter: st !== '' };
}

/* Cobranças avulsas ainda sem confirmação (a tela do Pix foi fechada antes do aviso), criadas nos últimos 7 dias.
   Sem argumento: todas, até 50 por rodada (é o que a conferência chama). Com a referência: as 3 mais novas daquela
   conta. Devolve { txid: status do Inter }. */
export async function pixConferePendentes(ref: string | null = null): Promise<Record<string, string>> {
  const lista: string[] = await rpc('pix_cob_pendentes', { p_ref: ref === null ? null : String(ref), p_desde: agora(time() - 7 * 86400) }) || [];
  const r: Record<string, string> = {};
  for (const txid of lista) {
    try { r[txid] = await pixConfere(txid); }
    catch (e) { console.error(`Inter pixConfere ${txid}: ${msg(e)}`); r[txid] = 'ERRO'; }
  }
  return r;
}
