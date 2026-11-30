import test from 'node:test'
import assert from 'node:assert/strict'
import { montarDre } from '../src/services/dre.js'

const arrecadacoes = [
  { tipo: 'Dízimo', valor: 1000, data: '2026-10-05' },
  { tipo: 'Oferta', valor: 200, data: '2026-10-12' },
  { tipo: 'Oferta', valor: 300, data: '2026-11-02' },
  { tipo: 'Oferta', valor: 999, data: '2026-11-03', ativo: false },
  { tipo: 'Dízimo', valor: 50, data: '2025-11-03' },
]
const despesas = [
  { categoria: 'Aluguel', valor: 4500, status: 'Paga', vencimento: '2026-10-10', dataPagamento: '2026-10-10' },
  { categoria: 'Aluguel', valor: 3970, status: 'Paga', vencimento: '2026-11-10', dataPagamento: '2026-11-10' },
  { categoria: 'Aluguel', valor: 530, status: 'Aberta', vencimento: '2026-11-10' },
  { categoria: 'Energia', valor: 100, status: 'Cancelada', vencimento: '2026-11-15' },
  { categoria: 'Energia', valor: 80, status: 'Paga', vencimento: '2026-10-28', dataPagamento: '2026-11-01' },
]

test('regime de caixa: receitas por tipo e despesas pagas pela data do pagamento', () => {
  const r = montarDre({ arrecadacoes, despesas, ano: 2026, meses: ['10', '11'] })
  assert.deepEqual(r.meses, [10, 11])
  assert.equal(r.totalReceita.total, 1500)
  assert.deepEqual(r.linhasReceita.map((l) => [l.nome, l.total]), [['Dízimo', 1000], ['Oferta', 500]])
  assert.equal(r.totalDespesa.porMes[10], 4500)
  assert.equal(r.totalDespesa.porMes[11], 4050) // 3970 + energia paga em 01/11
  assert.equal(r.resultado.total, 1500 - 8550)
})

test('regime de competência: despesas pelo vencimento, incluindo em aberto', () => {
  const r = montarDre({ arrecadacoes, despesas, ano: 2026, meses: ['10', '11'], regime: 'competencia' })
  assert.equal(r.totalDespesa.porMes[10], 4580) // aluguel + energia vencida em outubro
  assert.equal(r.totalDespesa.porMes[11], 4500) // 3970 + 530 em aberto; cancelada fica de fora
})

test('só os meses escolhidos entram', () => {
  const r = montarDre({ arrecadacoes, despesas, ano: 2026, meses: ['11'] })
  assert.equal(r.totalReceita.total, 300)
  assert.equal(r.margem, Math.round(((300 - 4050) / 300) * 10000) / 100)
})
