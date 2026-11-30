// DRE (Demonstração do Resultado do Exercício) da igreja.
//
// Receitas = arrecadações ativas, agrupadas pelo tipo (Dízimo, Oferta, ...).
// Despesas = contas a pagar ativas, agrupadas pela categoria.
// Regime de CAIXA: receita pela data da arrecadação e despesa pela data do PAGAMENTO
//   (só despesas pagas) — é o que de fato entrou e saiu.
// Regime de COMPETÊNCIA: despesa pelo VENCIMENTO, pagas e em aberto (não canceladas).

const mesDe = (iso) => Number(String(iso || '').slice(5, 7))
const anoDe = (iso) => String(iso || '').slice(0, 4)
const arred = (v) => Math.round(v * 100) / 100

export function montarDre({ arrecadacoes = [], despesas = [], ano, meses = [], regime = 'caixa' }) {
  const mesesNum = [...new Set(meses.map(Number))].filter((m) => m >= 1 && m <= 12).sort((a, b) => a - b)
  const anoTxt = String(ano)
  const vazio = () => Object.fromEntries(mesesNum.map((m) => [m, 0]))

  const receitas = {}
  for (const a of arrecadacoes) {
    if (a.ativo === false || !a.data || anoDe(a.data) !== anoTxt) continue
    const m = mesDe(a.data)
    if (!mesesNum.includes(m)) continue
    const conta = String(a.tipo || 'Outros').trim() || 'Outros'
    receitas[conta] = receitas[conta] || vazio()
    receitas[conta][m] += Number(a.valor || 0)
  }

  const custos = {}
  for (const d of despesas) {
    if (d.ativo === false || d.status === 'Cancelada') continue
    const data = regime === 'caixa' ? (d.status === 'Paga' ? d.dataPagamento || d.vencimento : '') : d.vencimento
    if (!data || anoDe(data) !== anoTxt) continue
    const m = mesDe(data)
    if (!mesesNum.includes(m)) continue
    const conta = String(d.categoria || 'Outros').trim() || 'Outros'
    custos[conta] = custos[conta] || vazio()
    custos[conta][m] += Number(d.valor || 0)
  }

  const linhas = (grupo) =>
    Object.entries(grupo)
      .map(([nome, porMes]) => {
        const valores = Object.fromEntries(mesesNum.map((m) => [m, arred(porMes[m])]))
        return { nome, porMes: valores, total: arred(mesesNum.reduce((t, m) => t + porMes[m], 0)) }
      })
      .sort((a, b) => b.total - a.total || a.nome.localeCompare(b.nome, 'pt-BR'))

  const somar = (lista) => {
    const porMes = Object.fromEntries(mesesNum.map((m) => [m, arred(lista.reduce((t, l) => t + l.porMes[m], 0))]))
    return { porMes, total: arred(lista.reduce((t, l) => t + l.total, 0)) }
  }

  const linhasReceita = linhas(receitas)
  const linhasDespesa = linhas(custos)
  const totalReceita = somar(linhasReceita)
  const totalDespesa = somar(linhasDespesa)
  const resultado = {
    porMes: Object.fromEntries(mesesNum.map((m) => [m, arred(totalReceita.porMes[m] - totalDespesa.porMes[m])])),
    total: arred(totalReceita.total - totalDespesa.total),
  }
  const margem = totalReceita.total ? arred((resultado.total / totalReceita.total) * 100) : 0

  return { meses: mesesNum, linhasReceita, linhasDespesa, totalReceita, totalDespesa, resultado, margem }
}
