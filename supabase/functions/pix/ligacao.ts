/* PONTOS DE LIGAÇÃO com o CredFlux (no pacote, o ligacao.php).
   Os cinco ficam no banco, no fim do supabase/atualizacao_03.sql, porque mexem na assinatura da conta; daqui a função
   só os chama. Para mudar o que acontece quando o dinheiro entra, troque o miolo das funções pix_lig_* lá.
     1. pix_lig_pago                 pagamento confirmado: soma os meses pagos à assinatura e lança o pagamento na
                                     lista da conta. Roda DENTRO da transação que marca a cobrança como paga
                                     (pix_confirmar), por isso não passa por aqui: se der erro, nada é gravado
     2. pix_lig_primeiro_vencimento  data do primeiro débito do Pix Automático
     3. pix_lig_pode_cobrar          antes de cada débito mensal: true, ou o motivo para não cobrar e cancelar
     4. pix_lig_carencia             o débito do mês falhou e haverá novas tentativas: a assinatura segue até a data
     5. pix_lig_aviso                depois de cada fato (pago, autorizado, cancelado, falhou); por padrão, uma linha
                                     no registro eventos.log (tabela pix_registro)
   Em todos, a referência é o id da conta do CredFlux. */
import { rpc } from './inter.ts';

export async function ligPrimeiroVencimento(ref: string, dados: string | null): Promise<string> {
  return String(await rpc('pix_lig_primeiro_vencimento', { p_ref: ref, p_dados: dados }) ?? '');
}
export async function ligPodeCobrar(r: Record<string, unknown>): Promise<true | string> {
  const x = await rpc('pix_lig_pode_cobrar', { p_rec: r });
  return x === true ? true : typeof x === 'string' ? x : '';
}
export async function ligCarencia(c: Record<string, unknown>, ate: string): Promise<void> {
  await rpc('pix_lig_carencia', { p_cob: c, p_ate: ate });
}
export async function ligAviso(evento: string, ref: string, d: Record<string, unknown>): Promise<void> {
  await rpc('pix_lig_aviso', { p_evento: evento, p_ref: ref, p_d: d });
}
