import { useEffect, useMemo, useRef, useState } from 'react'
import {
  addDoc,
  collection,
  doc,
  getDoc,
  getDocs,
  serverTimestamp,
  updateDoc,
  writeBatch,
} from 'firebase/firestore'
import { db } from '../services/firebase'
import { mostrarAviso } from '../services/avisos'
import { idDoMovimento, lerExtrato } from '../services/extratoBancario'
import { sincronizarBancosAgora } from '../services/bancos'
import { planejarCorrecaoDuplicados } from '../services/duplicadosExtrato'
import './Conciliacao.css'

const moeda = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
const dataBR = (iso) => (iso ? iso.split('-').reverse().join('/') : '-')
const diasEntre = (a, b) => Math.abs((new Date(a) - new Date(b)) / 86400000)
const dataSaida = (d) => d.dataPagamento || d.vencimento || ''
// Código do movimento no banco: FITID do OFX ou id do Open Finance (sincronização)
const codigoDoBanco = (m) => String(m.codigoBanco || (m.origem !== 'pluggy' ? m.fitid : '') || '')

const formatarSaldoSync = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

export default function Conciliacao({
  contasBancarias,
  arrecadacoes,
  contasPagar,
  transferencias = [],
  tiposArrecadacao,
  categoriasContaPagar,
  aoAtualizar,
}) {
  const contasAtivas = contasBancarias.filter((c) => c.ativo !== false)
  const [contaId, setContaId] = useState(contasAtivas[0]?.id || '')
  const [movimentos, setMovimentos] = useState([])
  const [saldos, setSaldos] = useState([])
  const [filtro, setFiltro] = useState('pendentes')
  const [importando, setImportando] = useState(false)
  const [processando, setProcessando] = useState('')
  const [lancando, setLancando] = useState(null)
  // Saídas marcadas para lançar juntas num grupo (ex.: prebenda em várias retiradas)
  const [selecionados, setSelecionados] = useState([])
  // Observação de um movimento do extrato (edição aberta)
  const [editandoObs, setEditandoObs] = useState(null)
  // Janela "É uma transferência" de um movimento
  const [transferindo, setTransferindo] = useState(null)
  const [sincronia, setSincronia] = useState(null)
  const [sincronizando, setSincronizando] = useState(false)

  async function buscar() {
    const [m, s, sync] = await Promise.all([
      getDocs(collection(db, 'extratoBancario')),
      getDocs(collection(db, 'extratoSaldos')),
      getDoc(doc(db, 'configuracoes', 'sincronizacaoBancos')).catch(() => null),
    ])
    let ultima = null
    if (sync?.exists()) {
      const dados = sync.data()
      let resumo
      try { resumo = JSON.parse(dados.resumo || '[]') } catch { resumo = [] }
      ultima = { quando: dados.quando?.toDate?.() || null, resumo }
    }
    return {
      movimentos: m.docs.map((d) => ({ id: d.id, ...d.data() })),
      saldos: s.docs.map((d) => ({ id: d.id, ...d.data() })),
      sincronia: ultima,
    }
  }

  async function recarregar() {
    try {
      const r = await buscar()
      setMovimentos(r.movimentos)
      setSaldos(r.saldos)
      setSincronia(r.sincronia)
    } catch (error) {
      console.error(error)
      mostrarAviso('Não foi possível carregar o extrato.', 'erro')
    }
  }

  useEffect(() => {
    let ativo = true
    buscar()
      .then((r) => {
        if (!ativo) return
        setMovimentos(r.movimentos)
        setSaldos(r.saldos)
        setSincronia(r.sincronia)
      })
      .catch((error) => console.error('Erro ao carregar o extrato.', error))
    return () => {
      ativo = false
    }
  }, [])

  // Lançamentos conciliados antes de existir este campo: copia a descrição do extrato
  const descricoesCompletadas = useRef(false)
  useEffect(() => {
    if (descricoesCompletadas.current || !movimentos.length) return
    const porId = { arrecadacao: Object.fromEntries(arrecadacoes.map((a) => [a.id, a])), despesa: Object.fromEntries(contasPagar.map((d) => [d.id, d])) }
    const faltando = movimentos.filter((m) => {
      if (!m.lancamentoId || !m.descricao) return false
      const lanc = porId[m.lancamentoTipo === 'arrecadacao' ? 'arrecadacao' : 'despesa'][m.lancamentoId]
      return lanc && !lanc.descricaoBanco
    })
    descricoesCompletadas.current = true
    if (!faltando.length) return
    const lote = writeBatch(db)
    faltando.slice(0, 450).forEach((m) => {
      lote.update(doc(db, m.lancamentoTipo === 'arrecadacao' ? 'arrecadacoes' : 'contasPagar', m.lancamentoId), {
        descricaoBanco: String(m.descricao).slice(0, 300),
      })
    })
    lote.commit().then(() => aoAtualizar()).catch((error) => console.error('Erro ao completar a descrição do banco.', error))
  }, [movimentos, arrecadacoes, contasPagar, aoAtualizar])

  const conta = contasBancarias.find((c) => c.id === contaId)
  const daConta = movimentos.filter((m) => m.contaBancariaId === contaId)

  // Lançamentos do site já vinculados a algum movimento do banco
  const vinculados = useMemo(() => new Set(movimentos.filter((m) => m.lancamentoId).map((m) => m.lancamentoId)), [movimentos])

  // Sugere um lançamento do site com o mesmo valor e data próxima (até 3 dias)
  function sugestao(mov) {
    if (mov.valor > 0) {
      return arrecadacoes
        .filter((a) => a.ativo !== false && !vinculados.has(a.id) && Math.abs(Number(a.valor) - mov.valor) < 0.005 &&
          a.data && diasEntre(a.data, mov.data) <= 3)
        .sort((a, b) => diasEntre(a.data, mov.data) - diasEntre(b.data, mov.data))[0]
    }
    // Despesa paga: compara com a data do pagamento E com o vencimento (o pagamento pode
    // ter sido registrado no sistema dias depois de sair do banco)
    const distancia = (d) => Math.min(
      d.dataPagamento ? diasEntre(d.dataPagamento, mov.data) : Infinity,
      d.vencimento ? diasEntre(d.vencimento, mov.data) : Infinity,
    )
    const pagas = contasPagar
      .filter((d) => d.status === 'Paga' && d.ativo !== false && !vinculados.has(d.id) &&
        Math.abs(Number(d.valor) + mov.valor) < 0.005 && distancia(d) <= 3)
      .sort((a, b) => distancia(a) - distancia(b))
    if (pagas.length) return pagas[0]
    // Despesa ainda em aberto (ex.: parcela) com o mesmo valor e vencimento próximo: é ela que foi paga
    return contasPagar
      .filter((d) => d.status !== 'Paga' && d.ativo !== false && !vinculados.has(d.id) &&
        Math.abs(Number(d.valor) + mov.valor) < 0.005 && d.vencimento && diasEntre(d.vencimento, mov.data) <= 7)
      .sort((a, b) => diasEntre(a.vencimento, mov.data) - diasEntre(b.vencimento, mov.data))[0]
  }

  // Transferência já registrada que corresponde a este movimento (saída da origem / entrada no destino)
  function sugestaoTransferencia(mov) {
    const ligadas = new Set(daConta.filter((m) => m.lancamentoTipo === 'transferencia').map((m) => m.lancamentoId))
    return transferencias
      .filter((t) => t.ativo !== false && !ligadas.has(t.id) &&
        Math.abs(Number(t.valor) - Math.abs(mov.valor)) < 0.005 &&
        (mov.valor < 0 ? t.contaOrigemId === contaId : t.contaDestinoId === contaId) &&
        t.data && diasEntre(t.data, mov.data) <= 3)
      .sort((a, b) => diasEntre(a.data, mov.data) - diasEntre(b.data, mov.data))[0] || null
  }

  function abrirTransferencia(mov) {
    const outras = contasAtivas.filter((c) => c.id !== contaId)
    setTransferindo({ mov, outraContaId: outras[0]?.id || '', descricao: mov.descricao })
  }

  // Cria a transferência a partir do movimento e concilia; se a outra conta tiver o
  // movimento correspondente (mesmo valor, sinal oposto, até 3 dias), concilia ele também
  async function salvarTransferenciaDoMovimento() {
    const { mov, outraContaId, descricao } = transferindo
    if (!outraContaId) {
      mostrarAviso('Escolha a outra conta da transferência.', 'erro')
      return
    }
    const outra = contasAtivas.find((c) => c.id === outraContaId)
    const sai = mov.valor < 0
    setProcessando(mov.id)
    try {
      const ref = await addDoc(collection(db, 'transferencias'), {
        data: mov.data,
        valor: Math.abs(mov.valor),
        contaOrigemId: sai ? contaId : outraContaId,
        contaOrigemNome: sai ? conta?.nome || '' : outra?.nome || '',
        contaDestinoId: sai ? outraContaId : contaId,
        contaDestinoNome: sai ? outra?.nome || '' : conta?.nome || '',
        descricao: String(descricao || mov.descricao || '').trim().slice(0, 200),
        observacoes: 'Lançada pela conciliação bancária',
        descricaoBanco: String(mov.descricao || '').slice(0, 300),
        ativo: true,
        criadoEm: serverTimestamp(),
        atualizadoEm: serverTimestamp(),
      })
      const lote = writeBatch(db)
      lote.update(doc(db, 'extratoBancario', mov.id), {
        lancamentoId: ref.id, lancamentoTipo: 'transferencia', ignorado: false, atualizadoEm: serverTimestamp(),
      })
      const par = movimentos
        .filter((m) => m.contaBancariaId === outraContaId && !m.lancamentoId && !m.ignorado &&
          Math.abs(m.valor + mov.valor) < 0.005 && diasEntre(m.data, mov.data) <= 3)
        .sort((a, b) => diasEntre(a.data, mov.data) - diasEntre(b.data, mov.data))[0]
      if (par) {
        lote.update(doc(db, 'extratoBancario', par.id), {
          lancamentoId: ref.id, lancamentoTipo: 'transferencia', ignorado: false, atualizadoEm: serverTimestamp(),
        })
      }
      await lote.commit()
      setTransferindo(null)
      await Promise.all([recarregar(), aoAtualizar()])
      mostrarAviso(
        `Transferência ${sai ? `${conta?.nome} → ${outra?.nome}` : `${outra?.nome} → ${conta?.nome}`} registrada e conciliada` +
          (par ? ` (também na ${outra?.nome}).` : '.'),
        'sucesso',
      )
    } catch (error) {
      console.error(error)
      mostrarAviso('Não foi possível registrar a transferência.', 'erro')
    } finally {
      setProcessando('')
    }
  }

  // Lançamento do site com o mesmo valor, sem conciliação, até 30 dias de distância:
  // provavelmente é o mesmo pagamento registrado com outra data
  function possivelDuplicado(mov) {
    const lista = mov.valor > 0
      ? arrecadacoes.filter((a) => a.ativo !== false && Math.abs(Number(a.valor) - mov.valor) < 0.005)
      : contasPagar.filter((d) => d.status === 'Paga' && d.ativo !== false && Math.abs(Number(d.valor) + mov.valor) < 0.005)
    const dist = (l) => Math.min(
      ...[l.data, l.dataPagamento, l.vencimento].filter(Boolean).map((d) => diasEntre(d, mov.data)),
      Infinity,
    )
    return lista.filter((l) => !vinculados.has(l.id) && dist(l) <= 30).sort((a, b) => dist(a) - dist(b))[0] || null
  }

  // Movimentos que entraram duas vezes (mesmo extrato em arquivos diferentes)
  const planoDuplicados = planejarCorrecaoDuplicados(daConta)
  const [corrigindo, setCorrigindo] = useState(false)

  async function corrigirDuplicados() {
    const p = planoDuplicados
    const total = p.cancelarLancamentos.reduce((t, c) => t + c.valor, 0)
    const ok = confirm(
      `Corrigir os duplicados da conta ${conta?.nome}?

` +
        `• ${p.remover.length} movimento(s) repetido(s) do extrato serão removidos (fica a cópia com o nome de quem pagou/recebeu).
` +
        `• ${p.moverVinculo.length} conciliação(ões) passam para a cópia que fica.
` +
        `• ${p.cancelarLancamentos.length} lançamento(s) em dobro no site serão CANCELADOS (${moeda(total)}). Eles continuam na lista como "Cancelado".`,
    )
    if (!ok) return
    setCorrigindo(true)
    try {
      const porId = Object.fromEntries(daConta.map((m) => [m.id, m]))
      const operacoes = []
      for (const v of p.moverVinculo) {
        const destino = porId[v.para]
        operacoes.push((lote) => lote.update(doc(db, 'extratoBancario', v.para), {
          lancamentoId: v.lancamentoId, lancamentoTipo: v.lancamentoTipo, ignorado: false, atualizadoEm: serverTimestamp(),
        }))
        const colecao = v.lancamentoTipo === 'despesa' ? 'contasPagar' : 'arrecadacoes'
        const lanc = (colecao === 'contasPagar' ? contasPagar : arrecadacoes).find((l) => l.id === v.lancamentoId)
        if (lanc) {
          operacoes.push((lote) => lote.update(doc(db, colecao, v.lancamentoId), {
            extratoMovimentoId: v.para,
            codigoBanco: codigoDoBanco(destino || {}),
            ...(/^(entrada|sa[ií]da)$/i.test(String(lanc.descricao || '').trim()) ? { descricao: v.descricao.slice(0, 200) } : {}),
            atualizadoEm: serverTimestamp(),
          }))
        }
      }
      for (const c of p.cancelarLancamentos) {
        const colecao = c.tipo === 'despesa' ? 'contasPagar' : 'arrecadacoes'
        operacoes.push((lote) => lote.update(doc(db, colecao, c.id), {
          ativo: false,
          canceladoMotivo: 'Duplicado: o mesmo movimento do banco foi importado duas vezes',
          atualizadoEm: serverTimestamp(),
        }))
      }
      for (const id of p.remover) operacoes.push((lote) => lote.delete(doc(db, 'extratoBancario', id)))
      for (let i = 0; i < operacoes.length; i += 400) {
        const lote = writeBatch(db)
        operacoes.slice(i, i + 400).forEach((op) => op(lote))
        await lote.commit()
      }
      await Promise.all([recarregar(), aoAtualizar()])
      mostrarAviso(
        `Pronto: ${p.remover.length} movimento(s) repetido(s) removido(s) e ${p.cancelarLancamentos.length} lançamento(s) em dobro cancelado(s).`,
        'sucesso',
      )
    } catch (error) {
      console.error(error)
      mostrarAviso('Não foi possível corrigir os duplicados.', 'erro')
    } finally {
      setCorrigindo(false)
    }
  }

  const situacao = (m) => (m.lancamentoId ? 'conciliado' : m.ignorado ? 'ignorado' : 'pendente')
  const lista = daConta
    .filter((m) => filtro === 'todos' || (filtro === 'pendentes' ? situacao(m) === 'pendente' : situacao(m) !== 'pendente'))
    .sort((a, b) => b.data.localeCompare(a.data))

  const pendentes = daConta.filter((m) => situacao(m) === 'pendente')
  const entradasPend = pendentes.filter((m) => m.valor > 0).reduce((t, m) => t + m.valor, 0)
  const saidasPend = pendentes.filter((m) => m.valor < 0).reduce((t, m) => t - m.valor, 0)
  const saldoBanco = saldos.find((s) => s.id === contaId)

  // Saldo desta conta no site até a data do saldo informado pelo banco
  const saldoSite = (() => {
    if (!conta) return 0
    const limite = saldoBanco?.data || '9999-12-31'
    return Number(conta.saldoInicial || 0) +
      arrecadacoes.filter((a) => a.ativo !== false && a.contaBancariaId === contaId && (a.data || '') <= limite)
        .reduce((t, a) => t + Number(a.valor || 0), 0) -
      contasPagar.filter((d) => d.status === 'Paga' && d.ativo !== false && d.contaBancariaId === contaId && dataSaida(d) <= limite)
        .reduce((t, d) => t + Number(d.valor || 0), 0) +
      transferencias.filter((t) => t.ativo !== false && (t.data || '') <= limite)
        .reduce((tot, t) => tot + (t.contaDestinoId === contaId ? Number(t.valor || 0) : 0) - (t.contaOrigemId === contaId ? Number(t.valor || 0) : 0), 0)
  })()

  async function importar(event) {
    const arquivo = event.target.files?.[0]
    event.target.value = ''
    if (!arquivo) return
    if (!conta) {
      mostrarAviso('Escolha a conta bancária do extrato antes de enviar.', 'erro')
      return
    }
    setImportando(true)
    try {
      const buffer = await arquivo.arrayBuffer()
      // Muitos bancos exportam em Latin-1; tenta UTF-8 e cai para Latin-1 se vier com caracteres quebrados
      let texto = new TextDecoder('utf-8').decode(buffer)
      if (texto.includes('�')) texto = new TextDecoder('iso-8859-1').decode(buffer)
      const { movimentos: lidos, saldo, saldoData } = lerExtrato(arquivo.name, texto)
      if (!lidos.length) {
        mostrarAviso('Não encontrei movimentações nesse arquivo. Envie o extrato em OFX ou CSV.', 'erro')
        return
      }
      const existentes = new Set(movimentos.map((m) => m.id))
      const repeticoes = {}
      const candidatos = []
      const reconhecidos = new Set()
      for (const mov of lidos) {
        const chave = `${mov.data}|${mov.valor}|${mov.descricao}`
        repeticoes[chave] = (repeticoes[chave] || 0) + 1
        const id = await idDoMovimento(contaId, mov, repeticoes[chave] - 1)
        if (existentes.has(id)) reconhecidos.add(id)
        else candidatos.push({ id, ...mov })
      }
      // Movimentos desta conta que já estão guardados com outro id (sincronização automática,
      // outro formato de arquivo): mesmo dia e mesmo valor contam como o mesmo movimento
      const jaGuardados = {}
      for (const m of movimentos) {
        if (m.contaBancariaId !== contaId || reconhecidos.has(m.id)) continue
        const k = `${m.data}|${Number(m.valor).toFixed(2)}`
        jaGuardados[k] = (jaGuardados[k] || 0) + 1
      }
      const codigosGuardados = new Set(
        movimentos.filter((m) => m.contaBancariaId === contaId).map(codigoDoBanco).filter(Boolean),
      )
      const novos = []
      let duplicados = 0
      for (const mov of candidatos) {
        const k = `${mov.data}|${Number(mov.valor).toFixed(2)}`
        if (mov.fitid && codigosGuardados.has(String(mov.fitid))) {
          duplicados += 1
          if (jaGuardados[k] > 0) jaGuardados[k] -= 1
        } else if (jaGuardados[k] > 0) {
          jaGuardados[k] -= 1
          duplicados += 1
        } else {
          novos.push(mov)
        }
      }
      for (let i = 0; i < novos.length; i += 400) {
        const lote = writeBatch(db)
        novos.slice(i, i + 400).forEach((m) => {
          lote.set(doc(db, 'extratoBancario', m.id), {
            contaBancariaId: contaId,
            contaBancariaNome: conta.nome || '',
            data: m.data,
            descricao: m.descricao.slice(0, 300),
            valor: m.valor,
            fitid: String(m.fitid || '').slice(0, 120),
            codigoBanco: String(m.fitid || '').slice(0, 120),
            arquivo: arquivo.name.slice(0, 120),
            origem: 'arquivo',
            importadoEm: serverTimestamp(),
          })
        })
        await lote.commit()
      }
      if (saldo !== null && saldoData) {
        const lote = writeBatch(db)
        lote.set(doc(db, 'extratoSaldos', contaId), { saldo, data: saldoData, atualizadoEm: serverTimestamp() })
        await lote.commit()
      }
      await recarregar()
      mostrarAviso(
        `${lidos.length} movimentações lidas: ${novos.length} novas` +
          (lidos.length - novos.length ? `, ${lidos.length - novos.length} já estavam no site` : '') +
          (duplicados ? ` (${duplicados} já tinham vindo pela sincronização automática ou por outro arquivo)` : '') + '.',
        'sucesso',
      )
    } catch (error) {
      console.error(error)
      mostrarAviso('Não foi possível importar o extrato.', 'erro')
    } finally {
      setImportando(false)
    }
  }

  async function sincronizar() {
    setSincronizando(true)
    try {
      const r = await sincronizarBancosAgora()
      if (!r.configurado) {
        mostrarAviso(r.mensagem || 'A sincronização automática ainda não foi configurada.', 'erro')
        return
      }
      await recarregar()
      const problemas = (r.resumo || []).filter((x) => x.erro)
      mostrarAviso(problemas.length ? `${r.mensagem} Atenção: ${problemas.map((x) => `${x.banco}: ${x.erro}`).join(' ')}` : r.mensagem, problemas.length ? 'erro' : 'sucesso')
    } catch (error) {
      mostrarAviso(error.message, 'erro')
    } finally {
      setSincronizando(false)
    }
  }

  async function marcar(mov, dados, aviso) {
    setProcessando(mov.id)
    try {
      await updateDoc(doc(db, 'extratoBancario', mov.id), { ...dados, atualizadoEm: serverTimestamp() })
      await recarregar()
      if (aviso) mostrarAviso(aviso, 'sucesso')
    } catch (error) {
      console.error(error)
      mostrarAviso('Não foi possível atualizar o movimento.', 'erro')
    } finally {
      setProcessando('')
    }
  }

  // Salva a observação no movimento e, se ele já estiver conciliado, também no lançamento
  // (em campo próprio: descrição, observações e demais dados continuam como estão)
  async function salvarObservacao() {
    const { mov, texto } = editandoObs
    const observacao = String(texto || '').trim().slice(0, 500)
    setProcessando(mov.id)
    try {
      await updateDoc(doc(db, 'extratoBancario', mov.id), { observacao, atualizadoEm: serverTimestamp() })
      if (mov.lancamentoId) {
        await updateDoc(doc(db, mov.lancamentoTipo === 'arrecadacao' ? 'arrecadacoes' : 'contasPagar', mov.lancamentoId), {
          observacaoExtrato: observacao,
          atualizadoEm: serverTimestamp(),
        }).catch((error) => console.error(error))
      }
      setEditandoObs(null)
      await Promise.all([recarregar(), mov.lancamentoId ? aoAtualizar() : null])
      mostrarAviso(observacao ? 'Observação salva.' : 'Observação removida.', 'sucesso')
    } catch (error) {
      console.error(error)
      mostrarAviso('Não foi possível salvar a observação.', 'erro')
    } finally {
      setProcessando('')
    }
  }

  async function vincular(mov, lanc) {
    if (mov.valor < 0 && lanc.status !== 'Paga') {
      try {
        await updateDoc(doc(db, 'contasPagar', lanc.id), {
          status: 'Paga',
          dataPagamento: mov.data,
          contaBancariaId: contaId,
          contaBancariaNome: conta?.nome || '',
          extratoMovimentoId: mov.id,
          codigoBanco: codigoDoBanco(mov),
          descricaoBanco: String(mov.descricao || '').slice(0, 300),
          ...(mov.observacao ? { observacaoExtrato: mov.observacao } : {}),
          atualizadoEm: serverTimestamp(),
        })
      } catch (error) {
        console.error(error)
        mostrarAviso('Não foi possível marcar a despesa como paga.', 'erro')
        return
      }
      await marcar(mov, { lancamentoId: lanc.id, lancamentoTipo: 'despesa', ignorado: false }, 'Despesa marcada como paga e conciliada.')
      await aoAtualizar()
      return
    }
    const entrada = mov.valor > 0
    await updateDoc(doc(db, entrada ? 'arrecadacoes' : 'contasPagar', lanc.id), {
      extratoMovimentoId: mov.id,
      codigoBanco: codigoDoBanco(mov),
      descricaoBanco: String(mov.descricao || '').slice(0, 300),
          ...(mov.observacao ? { observacaoExtrato: mov.observacao } : {}),
      atualizadoEm: serverTimestamp(),
    }).catch((error) => console.error(error))
    await marcar(mov, { lancamentoId: lanc.id, lancamentoTipo: entrada ? 'arrecadacao' : 'despesa', ignorado: false }, 'Movimento conciliado.')
    // Atualiza as listas de Arrecadações/Contas a pagar (descrição do banco e observação)
    await aoAtualizar()
  }
  const desfazer = (mov) => marcar(mov, { lancamentoId: '', lancamentoTipo: '', ignorado: false })
  const ignorar = (mov) => marcar(mov, { ignorado: true }, 'Movimento ignorado.')

  function abrirLancamento(mov) {
    if (mov.lancamentoId || lancamentoDoMovimento(mov) || sugestao(mov)) {
      mostrarAviso('Este movimento já tem lançamento no site. Use "✓ É este" para conciliar.', 'erro')
      return
    }
    setLancando({
      mov,
      movs: [mov],
      grupo: '',
      descricao: mov.descricao,
      tipo: mov.valor > 0 ? 'Oferta' : '',
      categoria: mov.valor < 0 ? (categoriasContaPagar.includes('Outros') ? 'Outros' : categoriasContaPagar[0]) : '',
      formaPagamento: /pix/i.test(mov.descricao) ? 'Pix' : /boleto/i.test(mov.descricao) ? 'Boleto' : 'Transferência',
      fornecedor: '',
    })
  }

  const gruposDespesas = [...new Set(contasPagar.map((c) => c.grupo).filter(Boolean))].sort()

  // Primeira despesa lançada no grupo: dela vêm categoria, fornecedor e forma
  function primeiraDoGrupo(nome) {
    const alvo = String(nome || '').trim().toLowerCase()
    if (!alvo) return null
    return contasPagar
      .filter((c) => c.ativo !== false && String(c.grupo || '').trim().toLowerCase() === alvo)
      .sort((a, b) => (a.dataPagamento || a.vencimento || '').localeCompare(b.dataPagamento || b.vencimento || ''))[0] || null
  }

  function escolherGrupo(nome) {
    const primeira = primeiraDoGrupo(nome)
    setLancando((atual) => ({
      ...atual,
      grupo: nome,
      ...(primeira
        ? {
          categoria: primeira.categoria || atual.categoria,
          fornecedor: primeira.fornecedor || atual.fornecedor,
          formaPagamento: primeira.formaPagamento || atual.formaPagamento,
        }
        : {}),
    }))
  }

  function alternarSelecao(mov) {
    setSelecionados((atual) => (atual.includes(mov.id) ? atual.filter((id) => id !== mov.id) : [...atual, mov.id]))
  }

  function abrirLancamentoEmGrupo() {
    const movs = daConta.filter((m) => selecionados.includes(m.id) && m.valor < 0 && !m.lancamentoId)
    if (movs.length < 2) {
      mostrarAviso('Marque pelo menos duas saídas para lançar em grupo.', 'erro')
      return
    }
    const jaLancado = movs.find((m) => lancamentoDoMovimento(m) || sugestao(m))
    if (jaLancado) {
      mostrarAviso(`A saída "${jaLancado.descricao}" já tem lançamento no site. Desmarque-a.`, 'erro')
      return
    }
    movs.sort((a, b) => a.data.localeCompare(b.data))
    setLancando({
      mov: movs[0],
      movs,
      grupo: '',
      descricao: '',
      tipo: '',
      categoria: categoriasContaPagar.includes('Outros') ? 'Outros' : categoriasContaPagar[0],
      formaPagamento: movs.every((m) => /pix/i.test(m.descricao)) ? 'Pix' : 'Transferência',
      fornecedor: '',
    })
  }

  // Cria a arrecadação ou a despesa a partir do movimento do banco e já concilia
  function lancamentoDoMovimento(mov) {
    const codigo = codigoDoBanco(mov)
    const lista = mov.valor > 0 ? arrecadacoes : contasPagar
    return lista.find((l) => l.ativo !== false &&
      (l.extratoMovimentoId === mov.id || (codigo && l.codigoBanco === codigo)))
  }

  async function lancar() {
    const movs = lancando.movs || [lancando.mov]
    const emGrupo = movs.length > 1
    const grupo = String(lancando.grupo || '').trim().slice(0, 120)
    if (emGrupo && !grupo) {
      mostrarAviso('Dê um nome ao grupo (ex.: Prebenda pastoral - Novembro/2026).', 'erro')
      return
    }
    for (const mov of movs) {
      const ligado = lancamentoDoMovimento(mov)
      if (mov.lancamentoId || ligado) {
        mostrarAviso(`Este movimento do banco já foi lançado: ${ligado?.descricao || mov.descricao}.`, 'erro')
        setLancando(null)
        return
      }
      const existente = sugestao(mov)
      if (existente) {
        mostrarAviso(`Já existe no site: ${existente.descricao}. Use "✓ É este" para conciliar.`, 'erro')
        setLancando(null)
        return
      }
    }
    const parecido = movs.map(possivelDuplicado).find(Boolean)
    if (parecido && !confirm(
      `Já existe no site "${parecido.descricao}" com o mesmo valor (${moeda(parecido.valor)}), ` +
        `registrado em ${dataBR(parecido.dataPagamento || parecido.data || parecido.vencimento)}.\n\n` +
        'Se for o mesmo pagamento, cancele e use "✓ É este". Lançar mesmo assim?',
    )) return
    setProcessando(lancando.mov.id)
    try {
      for (const mov of movs) {
        const base = {
          descricao: (emGrupo ? mov.descricao : lancando.descricao.trim() || mov.descricao).slice(0, 200),
          valor: Math.abs(mov.valor),
          formaPagamento: lancando.formaPagamento,
          contaBancariaId: contaId,
          contaBancariaNome: conta?.nome || '',
          comprovante: '',
          comprovantePublicId: '',
          observacoes: 'Lançado pela conciliação bancária',
          extratoMovimentoId: mov.id,
          codigoBanco: codigoDoBanco(mov),
          descricaoBanco: String(mov.descricao || '').slice(0, 300),
          ...(mov.observacao ? { observacaoExtrato: mov.observacao } : {}),
          ativo: true,
          atualizadoEm: serverTimestamp(),
          criadoEm: serverTimestamp(),
        }
        const ref = mov.valor > 0
          ? await addDoc(collection(db, 'arrecadacoes'), { ...base, data: mov.data, tipo: lancando.tipo, responsavel: '' })
          : await addDoc(collection(db, 'contasPagar'), {
            ...base,
            fornecedor: lancando.fornecedor.trim(),
            categoria: lancando.categoria,
            grupo,
            vencimento: mov.data,
            dataPagamento: mov.data,
            status: 'Paga',
            recorrente: false,
            parcelada: false,
            numeroParcelas: 1,
          })
        await updateDoc(doc(db, 'extratoBancario', mov.id), {
          lancamentoId: ref.id,
          lancamentoTipo: mov.valor > 0 ? 'arrecadacao' : 'despesa',
          ignorado: false,
          atualizadoEm: serverTimestamp(),
        })
      }
      setLancando(null)
      setSelecionados([])
      await Promise.all([recarregar(), aoAtualizar()])
      const total = movs.reduce((t, m) => t + Math.abs(m.valor), 0)
      mostrarAviso(
        emGrupo
          ? `${movs.length} saídas lançadas no grupo "${grupo}" (${moeda(total)}) e conciliadas.`
          : movs[0].valor > 0 ? 'Arrecadação lançada e conciliada.' : 'Despesa lançada e conciliada.',
        'sucesso',
      )
    } catch (error) {
      console.error(error)
      mostrarAviso('Não foi possível lançar.', 'erro')
    } finally {
      setProcessando('')
    }
  }

  if (contasAtivas.length === 0) {
    return (
      <section className="admin-card cc">
        <h2>Conciliação bancária</h2>
        <p>Cadastre primeiro as contas bancárias (Cora, Stone) na aba Contas bancárias.</p>
      </section>
    )
  }

  return (
    <section className="cc">
      <header className="cc-head">
        <div>
          <span className="admin-section-label">Conciliação bancária</span>
          <h2>Extrato do banco × lançamentos do site</h2>
          <p>Envie o extrato baixado no app do banco (OFX ou CSV). Cada movimento é conferido com as arrecadações e despesas.</p>
        </div>
      </header>

      <div className="cc-top">
        <div className="cc-accounts" role="tablist">
          {contasAtivas.map((c) => (
            <button key={c.id} type="button" className={c.id === contaId ? 'on' : ''} onClick={() => setContaId(c.id)}>
              🏦 {c.nome}
            </button>
          ))}
        </div>
        <label className={`cc-upload ${importando ? 'busy' : ''}`}>
          <input type="file" accept=".ofx,.csv,.txt,text/csv,application/x-ofx" onChange={importar} disabled={importando} />
          {importando ? 'Importando...' : `⬆ Enviar extrato da ${conta?.nome || 'conta'}`}
        </label>
      </div>

      <div className="cc-sync">
        <div>
          <strong>🔄 Sincronização automática</strong>
          <small>
            {sincronia?.quando
              ? `Última: ${sincronia.quando.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })} · ` +
                (sincronia.resumo.length
                  ? sincronia.resumo.map((r) => (r.erro ? `${r.banco}: ${r.erro}` : `${r.conta}: ${r.novos} novo(s), ${r.saldoIgnorado ? 'banco mandou saldo zerado (mantido o saldo do último extrato enviado)' : `saldo ${formatarSaldoSync(r.saldo)}`}`)).join(' · ')
                  : 'nenhuma conta conectada')
              : 'Todo dia às 13h30 o site busca os extratos da Cora e da Stone. Ainda não houve sincronização.'}
          </small>
          {sincronia?.resumo?.filter((r) => r.conexao).map((r) => (
            <small key={r.banco} className="cc-sync-conexao">
              Conexão {r.banco} na Pluggy: {r.conexao.status || '—'}
              {r.conexao.atualizadoEm
                ? ` · dados do banco de ${new Date(r.conexao.atualizadoEm).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}`
                : ' · ainda sem dados do banco'}
              {r.conexao.erro ? ` · ${r.conexao.erro}` : ''}
              {r.conexao.proximaAtualizacao
                ? ` · próxima atualização ${new Date(r.conexao.proximaAtualizacao).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' })}`
                : ''}
              {r.conexao.saldoDisponivel !== undefined
                ? ` · disponível ${formatarSaldoSync(r.conexao.saldoDisponivel)}` +
                  (r.conexao.saldoBloqueado ? ` + bloqueado ${formatarSaldoSync(r.conexao.saldoBloqueado)}` : '') +
                  ` · saldo em tempo real: ${r.conexao.tempoReal}`
                : ''}
              {r.conexao.movimentos !== undefined
                ? ` · ${r.conexao.movimentos} movimento(s) recebido(s)` +
                  (r.conexao.pendentes ? `, ${r.conexao.pendentes} pendente(s) (${formatarSaldoSync(r.conexao.valorPendente)})` : '') +
                  (r.conexao.ultimoMovimento ? `, último em ${new Date(r.conexao.ultimoMovimento).toLocaleDateString('pt-BR')}` : '')
                : ''}
              {r.conexao.contas ? ` · contas: ${r.conexao.contas}` : ' · nenhuma conta recebida'}
            </small>
          ))}
        </div>
        <button type="button" onClick={sincronizar} disabled={sincronizando}>
          {sincronizando ? 'Sincronizando...' : 'Sincronizar agora'}
        </button>
      </div>

      {planoDuplicados.remover.length > 0 && (
        <div className="cc-duplicados">
          <div>
            <strong>⚠ Extrato repetido</strong>
            <small>
              {planoDuplicados.remover.length} movimento(s) desta conta entraram duas vezes (mesmo extrato em arquivos diferentes)
              {planoDuplicados.cancelarLancamentos.length
                ? ` e ${planoDuplicados.cancelarLancamentos.length} lançamento(s) foram feitos em dobro no site (${moeda(planoDuplicados.cancelarLancamentos.reduce((t, c) => t + c.valor, 0))}).`
                : '.'}
            </small>
          </div>
          <button type="button" onClick={corrigirDuplicados} disabled={corrigindo}>
            {corrigindo ? 'Corrigindo...' : '🧹 Corrigir duplicados'}
          </button>
        </div>
      )}

      <div className="cc-summary">
        <article>
          <span>Saldo no banco</span>
          <strong>{saldoBanco ? moeda(saldoBanco.saldo) : '—'}</strong>
          <small>{saldoBanco ? `em ${dataBR(saldoBanco.data)}, conforme o extrato` : 'O OFX informa o saldo; o CSV, se tiver coluna de saldo'}</small>
        </article>
        <article>
          <span>Saldo da conta no site</span>
          <strong>{moeda(saldoSite)}</strong>
          <small>{saldoBanco ? `até ${dataBR(saldoBanco.data)}` : 'lançamentos com esta conta'}</small>
        </article>
        <article className={saldoBanco && Math.abs(saldoBanco.saldo - saldoSite) > 0.009 ? 'cc-alert' : 'cc-ok'}>
          <span>Diferença</span>
          <strong>{saldoBanco ? moeda(saldoBanco.saldo - saldoSite) : '—'}</strong>
          <small>{saldoBanco ? (Math.abs(saldoBanco.saldo - saldoSite) > 0.009 ? 'Há movimentos a lançar ou lançamentos sem esta conta' : '✓ Banco e site batem') : ''}</small>
        </article>
        <article>
          <span>Pendentes</span>
          <strong>{pendentes.length}</strong>
          <small>+{moeda(entradasPend)} · −{moeda(saidasPend)}</small>
        </article>
      </div>

      <div className="cc-filter" role="tablist">
        {[['pendentes', 'Pendentes'], ['resolvidos', 'Conciliados / ignorados'], ['todos', 'Todos']].map(([id, nome]) => (
          <button key={id} type="button" className={filtro === id ? 'on' : ''} onClick={() => setFiltro(id)}>{nome}</button>
        ))}
      </div>

      {selecionados.length > 0 && (
        <div className="cc-grupo-barra">
          <span>
            <b>{selecionados.length}</b> saída(s) marcada(s) ·{' '}
            {moeda(daConta.filter((m) => selecionados.includes(m.id)).reduce((t, m) => t + Math.abs(m.valor), 0))}
          </span>
          <button type="button" onClick={abrirLancamentoEmGrupo} disabled={selecionados.length < 2}>
            📁 Lançar em grupo
          </button>
          <button type="button" className="cancel-button" onClick={() => setSelecionados([])}>Limpar</button>
        </div>
      )}

      {lista.length === 0 ? (
        <p className="cc-empty">
          {daConta.length === 0 ? 'Nenhum extrato enviado para esta conta ainda.' : 'Nada por aqui. 🎉'}
        </p>
      ) : (
        <ul className="cc-list">
          {lista.map((m) => {
            const s = situacao(m)
            const sug = s === 'pendente' ? sugestao(m) : null
            const parecido = s === 'pendente' && !sug ? possivelDuplicado(m) : null
            const sugT = s === 'pendente' && !sug ? sugestaoTransferencia(m) : null
            const ocupado = processando === m.id
            return (
              <li key={m.id} className={`cc-item cc-${s}${selecionados.includes(m.id) ? ' cc-selecionado' : ''}`}>
                {s === 'pendente' && !sug && m.valor < 0 ? (
                  <input
                    type="checkbox"
                    className="cc-check"
                    title="Marcar para lançar em grupo"
                    checked={selecionados.includes(m.id)}
                    onChange={() => alternarSelecao(m)}
                  />
                ) : (
                  <span className="cc-check-vazio" />
                )}
                <div className="cc-date"><b>{m.data.slice(8, 10)}</b><small>{m.data.slice(5, 7)}/{m.data.slice(2, 4)}</small></div>
                <div className="cc-desc">
                  <strong>{m.origem === 'pluggy' && <span className="cc-auto" title="Veio pela sincronização automática">⚡</span>}{m.descricao}</strong>
                  {m.observacao && editandoObs?.mov.id !== m.id && <small className="cc-obs">📝 {m.observacao}</small>}
                  {editandoObs?.mov.id === m.id && (
                    <div className="cc-obs-editor">
                      <textarea
                        value={editandoObs.texto}
                        maxLength={500}
                        rows={2}
                        autoFocus
                        placeholder="Ex: retirada referente à prebenda de novembro"
                        onChange={(e) => setEditandoObs({ ...editandoObs, texto: e.target.value })}
                      />
                      <div>
                        <button type="button" onClick={salvarObservacao} disabled={ocupado}>Salvar</button>
                        <button type="button" className="cancel-button" onClick={() => setEditandoObs(null)}>Cancelar</button>
                      </div>
                    </div>
                  )}
                  <small>
                    {s === 'conciliado' && `✓ Conciliado com ${m.lancamentoTipo === 'arrecadacao' ? 'arrecadação' : m.lancamentoTipo === 'transferencia' ? 'transferência entre contas' : 'despesa'} do site`}
                    {s === 'ignorado' && 'Ignorado (não é lançamento da igreja)'}
                    {s === 'pendente' && (sug
                      ? `Já lançado no site: ${sug.descricao} · ${dataBR(sug.data || dataSaida(sug) || sug.vencimento)}` +
                        (m.valor < 0 && sug.status !== 'Paga' ? ' (em aberto — será marcada como paga)' : '')
                      : sugT
                        ? `⇄ Transferência registrada: ${sugT.contaOrigemNome} → ${sugT.contaDestinoNome} · ${dataBR(sugT.data)}`
                        : parecido
                        ? `⚠ Possível duplicado: ${parecido.descricao} · ${moeda(parecido.valor)} em ${dataBR(parecido.dataPagamento || parecido.data || parecido.vencimento)}`
                        : 'Ainda não lançado no site')}
                  </small>
                </div>
                <span className={`cc-value ${m.valor > 0 ? 'in' : 'out'}`}>{m.valor > 0 ? '+' : '−'}{moeda(Math.abs(m.valor))}</span>
                <div className="cc-actions">
                  {s === 'pendente' && sug && (
                    <button type="button" className="cc-btn-ok" disabled={ocupado} onClick={() => vincular(m, sug)}>✓ É este</button>
                  )}
                  {s === 'pendente' && !sug && sugT && (
                    <button
                      type="button"
                      className="cc-btn-ok"
                      disabled={ocupado}
                      onClick={() => marcar(m, { lancamentoId: sugT.id, lancamentoTipo: 'transferencia', ignorado: false }, 'Transferência conciliada.')}
                    >
                      ✓ É esta
                    </button>
                  )}
                  {s === 'pendente' && !sug && !sugT && contasAtivas.length > 1 && (
                    <button type="button" className="cc-btn-ghost" disabled={ocupado} onClick={() => abrirTransferencia(m)} title="Dinheiro entre contas da igreja">
                      ⇄ Transferência
                    </button>
                  )}
                  {s === 'pendente' && !sug && parecido && (
                    <button type="button" className="cc-btn-ok" disabled={ocupado} onClick={() => vincular(m, parecido)}>✓ É este</button>
                  )}
                  {s === 'pendente' && !sug && (
                    <button type="button" className="cc-btn-main" disabled={ocupado} onClick={() => abrirLancamento(m)}>
                      Lançar {m.valor > 0 ? 'entrada' : 'saída'}
                    </button>
                  )}
                  {s === 'pendente' && (
                    <button type="button" className="cc-btn-ghost" disabled={ocupado} onClick={() => ignorar(m)}>Ignorar</button>
                  )}
                  {s !== 'pendente' && (
                    <button type="button" className="cc-btn-ghost" disabled={ocupado} onClick={() => desfazer(m)}>Desfazer</button>
                  )}
                  <button
                    type="button"
                    className="cc-btn-ghost"
                    title={m.observacao ? 'Editar observação' : 'Incluir observação'}
                    disabled={ocupado}
                    onClick={() => setEditandoObs({ mov: m, texto: m.observacao || '' })}
                  >
                    📝
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      )}

      {transferindo && (
        <div className="finance-modal-backdrop">
          <section className="finance-modal-card cc-modal">
            <div className="finance-modal-header">
              <div>
                <span className="admin-section-label">Transferência entre contas</span>
                <h2>{moeda(Math.abs(transferindo.mov.valor))} · {dataBR(transferindo.mov.data)}</h2>
              </div>
              <button type="button" className="finance-modal-close" onClick={() => setTransferindo(null)}>×</button>
            </div>
            <div className="finance-modal-form cc-form">
              <p className="cc-wide cc-note">
                {transferindo.mov.valor < 0
                  ? <>Saiu da <b>{conta?.nome}</b> para:</>
                  : <>Entrou na <b>{conta?.nome}</b> vindo de:</>}
              </p>
              <label className="cc-wide">
                {transferindo.mov.valor < 0 ? 'Conta de destino' : 'Conta de origem'}
                <select value={transferindo.outraContaId} onChange={(e) => setTransferindo({ ...transferindo, outraContaId: e.target.value })}>
                  {contasAtivas.filter((c) => c.id !== contaId).map((c) => <option key={c.id} value={c.id}>{c.nome}</option>)}
                </select>
              </label>
              <label className="cc-wide">
                Descrição
                <input value={transferindo.descricao} maxLength={200} onChange={(e) => setTransferindo({ ...transferindo, descricao: e.target.value })} />
              </label>
              <p className="cc-wide cc-note">
                Não entra como receita nem despesa: só move o saldo entre as contas. Se o mesmo valor aparecer no extrato da outra conta, ele também é conciliado.
              </p>
              <div className="cc-wide cc-form-actions">
                <button type="button" onClick={salvarTransferenciaDoMovimento} disabled={processando === transferindo.mov.id}>
                  {processando === transferindo.mov.id ? 'Salvando...' : '⇄ Registrar transferência'}
                </button>
                <button type="button" className="cancel-button" onClick={() => setTransferindo(null)}>Cancelar</button>
              </div>
            </div>
          </section>
        </div>
      )}

      {lancando && (
        <div className="finance-modal-backdrop">
          <section className="finance-modal-card cc-modal" onClick={(e) => e.stopPropagation()}>
            <div className="finance-modal-header">
              <div>
                <span className="admin-section-label">
                  {lancando.movs?.length > 1 ? `Grupo de ${lancando.movs.length} saídas` : lancando.mov.valor > 0 ? 'Nova arrecadação' : 'Nova despesa paga'}
                </span>
                <h2>
                  {lancando.movs?.length > 1
                    ? `${moeda(lancando.movs.reduce((t, m) => t + Math.abs(m.valor), 0))} · ${dataBR(lancando.movs[0].data)} a ${dataBR(lancando.movs[lancando.movs.length - 1].data)}`
                    : `${moeda(Math.abs(lancando.mov.valor))} · ${dataBR(lancando.mov.data)}`}
                </h2>
              </div>
              <button type="button" className="finance-modal-close" onClick={() => setLancando(null)}>×</button>
            </div>
            <div className="finance-modal-form cc-form">
              {lancando.movs?.length > 1 ? (
                <ul className="cc-wide cc-grupo-itens">
                  {lancando.movs.map((m) => (
                    <li key={m.id}>
                      <span>{dataBR(m.data)}</span>
                      <span>{m.descricao}</span>
                      <b>{moeda(Math.abs(m.valor))}</b>
                    </li>
                  ))}
                </ul>
              ) : (
                <label className="cc-wide">
                  Descrição
                  <input value={lancando.descricao} maxLength={200} onChange={(e) => setLancando({ ...lancando, descricao: e.target.value })} />
                </label>
              )}
              {lancando.mov.valor < 0 && (
                <label className="cc-wide">
                  {lancando.movs?.length > 1 ? 'Nome do grupo' : 'Agrupar em (opcional)'}
                  <input
                    list="cc-grupos-despesas"
                    value={lancando.grupo || ''}
                    maxLength={120}
                    placeholder="Ex: Prebenda pastoral - Novembro/2026"
                    onChange={(e) => escolherGrupo(e.target.value)}
                  />
                  <datalist id="cc-grupos-despesas">
                    {gruposDespesas.map((g) => <option key={g} value={g} />)}
                  </datalist>
                </label>
              )}
              {lancando.mov.valor > 0 ? (
                <label>
                  Tipo
                  <select value={lancando.tipo} onChange={(e) => setLancando({ ...lancando, tipo: e.target.value })}>
                    {tiposArrecadacao.map((t) => <option key={t}>{t}</option>)}
                  </select>
                </label>
              ) : (
                <>
                  <label>
                    Categoria
                    <select value={lancando.categoria} onChange={(e) => setLancando({ ...lancando, categoria: e.target.value })}>
                      {categoriasContaPagar.map((c) => <option key={c}>{c}</option>)}
                    </select>
                  </label>
                  <label>
                    Fornecedor
                    <input value={lancando.fornecedor} maxLength={150} onChange={(e) => setLancando({ ...lancando, fornecedor: e.target.value })} />
                  </label>
                </>
              )}
              <label>
                Forma
                <select value={lancando.formaPagamento} onChange={(e) => setLancando({ ...lancando, formaPagamento: e.target.value })}>
                  {['Pix', 'Transferência', 'Boleto', 'Cartão de débito', 'Dinheiro', 'Outros'].map((f) => <option key={f}>{f}</option>)}
                </select>
              </label>
              <p className="cc-wide cc-note">
                Conta: <b>{conta?.nome}</b>.{' '}
                {lancando.movs?.length > 1
                  ? 'Cada saída vira uma despesa paga com a data, o valor e a descrição do banco, todas no mesmo grupo e já conciliadas.'
                  : 'O lançamento fica marcado como conciliado com este movimento do banco.'}
              </p>
              <div className="cc-wide cc-form-actions">
                <button type="button" onClick={lancar} disabled={processando === lancando.mov.id}>
                  {processando === lancando.mov.id ? 'Lançando...' : 'Lançar no site'}
                </button>
                <button type="button" className="cancel-button" onClick={() => setLancando(null)}>Cancelar</button>
              </div>
            </div>
          </section>
        </div>
      )}
    </section>
  )
}
