import { useState } from 'react'
import { montarDre } from '../services/dre'
import './Dre.css'

const NOMES_MESES = ['', 'Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez']
const moeda = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
const pct = (v, base) => (base ? `${((v / base) * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 })}%` : '—')

// DRE da igreja: receitas por tipo, despesas por categoria e o resultado, mês a mês.
export default function Dre({ arrecadacoes, contasPagar, ano, meses, filtros }) {
  const [regime, setRegime] = useState('caixa')
  const dre = montarDre({ arrecadacoes, despesas: contasPagar, ano, meses, regime })
  const varios = dre.meses.length > 1
  const baseReceita = dre.totalReceita.total

  function imprimir() {
    document.body.classList.add('imprimindo-dre')
    const limpar = () => {
      document.body.classList.remove('imprimindo-dre')
      window.removeEventListener('afterprint', limpar)
    }
    window.addEventListener('afterprint', limpar)
    window.print()
  }

  function exportarCsv() {
    const cab = ['Conta', ...dre.meses.map((m) => NOMES_MESES[m]), 'Total', '% da receita']
    const num = (v) => Number(v || 0).toFixed(2).replace('.', ',')
    const linha = (nome, l) => [nome, ...dre.meses.map((m) => num(l.porMes[m])), num(l.total), pct(l.total, baseReceita)]
    const linhas = [
      cab,
      ['RECEITAS'],
      ...dre.linhasReceita.map((l) => linha(`  ${l.nome}`, l)),
      linha('(=) Total de receitas', dre.totalReceita),
      ['DESPESAS'],
      ...dre.linhasDespesa.map((l) => linha(`  ${l.nome}`, l)),
      linha('(=) Total de despesas', dre.totalDespesa),
      linha(dre.resultado.total >= 0 ? '(=) Superávit do período' : '(=) Déficit do período', dre.resultado),
    ]
    const csv = '﻿' + linhas.map((l) => l.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(';')).join('\n')
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `dre-${ano}-${dre.meses.map((m) => NOMES_MESES[m]).join('-') || 'periodo'}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  const celulas = (l, classe = '') => (
    <>
      {varios && dre.meses.map((m) => (
        <td key={m} className={`dre-num ${classe} ${l.porMes[m] < 0 ? 'neg' : ''}`}>{moeda(l.porMes[m])}</td>
      ))}
      <td className={`dre-num dre-total ${classe} ${l.total < 0 ? 'neg' : ''}`}>{moeda(l.total)}</td>
      <td className="dre-num dre-pct">{pct(l.total, baseReceita)}</td>
    </>
  )

  return (
    <section className="finance-table-module dre">
      <div className="finance-table-toolbar">
        <div>
          <span className="admin-section-label">DRE</span>
          <h2>Demonstração do resultado</h2>
          <p>Receitas, despesas e o resultado da igreja no período escolhido, atualizados com os lançamentos do site.</p>
        </div>
        <div className="finance-export-actions">
          <button type="button" className="finance-primary-action" onClick={imprimir}>Imprimir / PDF</button>
          <button type="button" className="finance-primary-action" onClick={exportarCsv}>📊 Exportar Excel</button>
        </div>
      </div>

      {filtros}

      <div className="dre-regime">
        <span>Regime:</span>
        <button type="button" className={regime === 'caixa' ? 'on' : ''} onClick={() => setRegime('caixa')}>
          Caixa <small>(o que entrou e saiu)</small>
        </button>
        <button type="button" className={regime === 'competencia' ? 'on' : ''} onClick={() => setRegime('competencia')}>
          Competência <small>(despesas pelo vencimento, inclui em aberto)</small>
        </button>
      </div>

      <div className="dre-cards">
        <article className="in"><span>Receitas</span><strong>{moeda(dre.totalReceita.total)}</strong></article>
        <article className="out"><span>Despesas</span><strong>{moeda(dre.totalDespesa.total)}</strong></article>
        <article className={dre.resultado.total >= 0 ? 'ok' : 'neg'}>
          <span>{dre.resultado.total >= 0 ? 'Superávit' : 'Déficit'}</span>
          <strong>{moeda(dre.resultado.total)}</strong>
        </article>
        <article><span>Margem</span><strong>{baseReceita ? `${dre.margem.toLocaleString('pt-BR')}%` : '—'}</strong></article>
      </div>

      {dre.meses.length === 0 ? (
        <p className="dre-vazio">Escolha pelo menos um mês no filtro.</p>
      ) : (
        <div className="finance-table-scroll">
          <table className="dre-table">
            <thead>
              <tr>
                <th>Conta</th>
                {varios && dre.meses.map((m) => <th key={m} className="dre-num">{NOMES_MESES[m]}</th>)}
                <th className="dre-num">Total</th>
                <th className="dre-num">% receita</th>
              </tr>
            </thead>
            <tbody>
              <tr className="dre-secao"><td colSpan={dre.meses.length + 3}>Receitas</td></tr>
              {dre.linhasReceita.length === 0 && (
                <tr><td className="dre-conta dre-sem">Nenhuma arrecadação no período</td>{celulas({ porMes: {}, total: 0 })}</tr>
              )}
              {dre.linhasReceita.map((l) => (
                <tr key={`r-${l.nome}`} className="dre-linha-receita"><td className="dre-conta">{l.nome}</td>{celulas(l)}</tr>
              ))}
              <tr className="dre-subtotal in"><td>(=) Total de receitas</td>{celulas(dre.totalReceita)}</tr>

              <tr className="dre-secao"><td colSpan={dre.meses.length + 3}>Despesas</td></tr>
              {dre.linhasDespesa.length === 0 && (
                <tr><td className="dre-conta dre-sem">Nenhuma despesa no período</td>{celulas({ porMes: {}, total: 0 })}</tr>
              )}
              {dre.linhasDespesa.map((l) => (
                <tr key={`d-${l.nome}`}><td className="dre-conta">{l.nome}</td>{celulas(l)}</tr>
              ))}
              <tr className="dre-subtotal out"><td>(=) Total de despesas</td>{celulas(dre.totalDespesa)}</tr>

              <tr className={`dre-resultado ${dre.resultado.total >= 0 ? 'ok' : 'neg'}`}>
                <td>(=) {dre.resultado.total >= 0 ? 'Superávit' : 'Déficit'} do período</td>
                {celulas(dre.resultado)}
              </tr>
            </tbody>
          </table>
        </div>
      )}

      <p className="dre-nota">
        {regime === 'caixa'
          ? 'Regime de caixa: arrecadações pela data e despesas pagas pela data do pagamento. Lançamentos cancelados não entram.'
          : 'Regime de competência: arrecadações pela data e despesas pelo vencimento, pagas ou em aberto. Lançamentos cancelados não entram.'}
      </p>
    </section>
  )
}
