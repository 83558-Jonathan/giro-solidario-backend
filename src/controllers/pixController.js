const { abacateV2 } = require('../config/abacate')
const Transacao = require('../models/Transacao')
const Rodada = require('../models/Rodada')
const User = require('../models/User')
const ChatMessage = require('../models/ChatMessage')
const axios = require('axios')
const crypto = require('crypto')

const pushService = require('../services/pushService')
const activityService = require('../services/activityService')
const notificationService = require('../services/notificationService')
const badgeService = require('../services/badgeService')
const comissaoService = require('../services/comissaoService')

let io = null
let rodadaServiceInstance = null

function initializeIo (socketIo) {
  io = socketIo
}

function setRodadaService (service) {
  rodadaServiceInstance = service
}

const { VALOR_VERMELHO, TAXA_PIX } = require('../config/constantes')

const pagamentosProcessados = new Map()

// ===========================================
// FUNÇÕES DO FACEBOOK CAPI (CORREÇÃO DO PIXEL)
// ===========================================
function hashData (data) {
  if (!data) return null
  return crypto
    .createHash('sha256')
    .update(data.toString().trim().toLowerCase())
    .digest('hex')
}

async function enviarPurchaseFacebook (transacao, usuario) {
  try {
    const pixelId = process.env.FB_PIXEL_ID
    const token = process.env.FB_ACCESS_TOKEN
    if (!pixelId || !token) {
      console.warn('[CAPI] Faltam FB_PIXEL_ID ou FB_ACCESS_TOKEN no .env')
      return
    }

    const payload = {
      data: [
        {
          event_name: 'Purchase',
          event_time: Math.floor(Date.now() / 1000),
          action_source: 'website',
          event_id: `purchase_${transacao._id}`,
          user_data: {
            em: [hashData(usuario.email)],
            ct: [hashData(usuario.cpf)],
            external_id: [hashData(usuario._id.toString())]
          },
          custom_data: {
            currency: 'BRL',
            value: transacao.valorPago || 25.0
          },
          event_source_url:
            process.env.FRONTEND_URL || 'https://giropremiados.com.br'
        }
      ]
    }

    await axios.post(
      `https://graph.facebook.com/v19.0/${pixelId}/events?access_token=${token}`,
      payload
    )
    console.log(
      `[CAPI] ✅ Purchase enviado ao Facebook para transacao ${transacao._id}`
    )
  } catch (err) {
    console.error(
      '[CAPI] ❌ Erro ao enviar Purchase:',
      err.response?.data || err.message
    )
  }
}

// ===========================================
// FUNÇÕES PIX V2
// ===========================================
function montarPayloadPixV2 (transacao) {
  const valorCentavos = Math.round(VALOR_VERMELHO * 100)
  return {
    method: 'PIX',
    data: {
      amount: valorCentavos,
      description: `Giro Premiado - ${transacao.pagador?.nome || 'Usuario'}`,
      expiresIn: 3600,
      externalId: transacao._id.toString()
    }
  }
}

async function consultarStatusTransparenteV2 (cobrancaId) {
  const response = await abacateV2.get('/v2/transparents/check', {
    params: { id: cobrancaId }
  })
  return response.data?.data
}

// ===========================================
// PROCESSAR PAGAMENTO (COM CAPI)
// ===========================================
async function processarPagamentoComControle (transacaoId, source = 'webhook') {
  if (pagamentosProcessados.has(transacaoId)) {
    return {
      success: false,
      message: 'Pagamento ja processado',
      jaProcessado: true
    }
  }

  pagamentosProcessados.set(transacaoId, Date.now())

  try {
    const transacao = await Transacao.findById(transacaoId)
    if (!transacao) {
      pagamentosProcessados.delete(transacaoId)
      return { success: false, message: 'Transacao nao encontrada' }
    }

    if (
      transacao.status === 'cancelada_expirada' ||
      transacao.status === 'cancelado'
    ) {
      pagamentosProcessados.delete(transacaoId)
      return { success: false, message: 'Transacao expirada' }
    }

    if (transacao.status === 'confirmado') {
      pagamentosProcessados.delete(transacaoId)
      return {
        success: true,
        message: 'Transacao ja confirmada',
        jaProcessado: true
      }
    }

    transacao.status = 'confirmado'
    transacao.dataConfirmacao = new Date()
    await transacao.save()

    const rodada = await Rodada.findById(transacao.rodada)
    if (!rodada) {
      pagamentosProcessados.delete(transacaoId)
      return { success: false, message: 'Rodada nao encontrada' }
    }

    const participante = rodada.participantes.find(
      p => p.usuario.toString() === transacao.pagador.toString()
    )
    if (!participante || participante.depositoConfirmado === true) {
      pagamentosProcessados.delete(transacaoId)
      return {
        success: true,
        message: 'Participante ja pago',
        jaProcessado: true
      }
    }

    participante.depositoConfirmado = true
    participante.dataDeposito = new Date()

    const usuarioPagador = await User.findById(transacao.pagador)
    const nomePagador = usuarioPagador ? usuarioPagador.nome : 'Alguem'

    if (usuarioPagador) {
      enviarPurchaseFacebook(transacao, usuarioPagador).catch(console.error)
    }

    const indicadorId =
      usuarioPagador?.indicadoPor || participante.indicadoPor || null

    if (indicadorId) {
      const resultadoComissao = await comissaoService.processarComissao({
        indicadorId,
        indicadoId: transacao.pagador,
        transacaoId: transacao._id,
        rodadaId: rodada._id,
        participanteJaRecebeu: participante.comissaoPaga === true,
        source
      })
      if (resultadoComissao.success && resultadoComissao.tipo === 'unica') {
        participante.comissaoPaga = true
      }
    }

    const vermelhos = rodada.participantes.filter(p => p.cor === 'vermelho')
    const pagos = vermelhos.filter(v => v.depositoConfirmado === true)
    const faltam = vermelhos.length - pagos.length

    if (io) {
      io.to(`rodada-${rodada._id}`).emit('pagamento-confirmado', {
        transacaoId: transacao._id,
        participanteId: transacao.pagador,
        faltam,
        totalVermelhos: vermelhos.length,
        pagos: pagos.length
      })
    }

    if (io) {
      const mensagemPagamento = new ChatMessage({
        rodadaId: rodada._id,
        mensagem: `${nomePagador} realizou o pagamento! Faltam ${faltam} pagamento(s) para a rodada avancar.`,
        tipo: 'sistema',
        acao: 'pagamento_confirmado',
        createdAt: new Date()
      })
      await mensagemPagamento.save()
      io.to(`rodada-${rodada._id}`).emit('mensagem', {
        _id: mensagemPagamento._id,
        mensagem: mensagemPagamento.mensagem,
        tipo: 'sistema',
        acao: 'pagamento_confirmado',
        createdAt: mensagemPagamento.createdAt
      })
    }

    rodada.totalDepositosConfirmados = pagos.length
    await rodada.save()

    if (usuarioPagador && usuarioPagador.aguardandoVermelho) {
      usuarioPagador.aguardandoVermelho = false
      usuarioPagador.posicaoFila = null
      usuarioPagador.dataEntradaFila = null
      usuarioPagador.rodadaBloqueada = null
      await usuarioPagador.save()
    }

    if (usuarioPagador) {
      const tempoDesdeEntrada = participante.dataEntrada
        ? Date.now() - new Date(participante.dataEntrada).getTime()
        : null
      badgeService
        .verificarAposPagamento(usuarioPagador._id, tempoDesdeEntrada)
        .catch(err => console.error('[badge]', err.message))
      activityService
        .pagamento(
          usuarioPagador._id,
          usuarioPagador.nome,
          rodada._id,
          VALOR_VERMELHO
        )
        .catch(err => console.error('[activity]', err.message))
    }

    const outrosVermelhos = vermelhos.filter(
      v =>
        !v.depositoConfirmado &&
        v.usuario.toString() !== transacao.pagador.toString()
    )
    if (outrosVermelhos.length && faltam > 0 && faltam <= 3) {
      const payload = pushService.templates.pagamentoConfirmado(
        nomePagador.split(' ')[0],
        faltam,
        vermelhos.length
      )
      const ids = outrosVermelhos.map(v => v.usuario)
      pushService
        .enviarParaUsuarios(ids, payload)
        .catch(err => console.error('[push]', err.message))
      for (const ov of outrosVermelhos) {
        notificationService
          .pagamentoConfirmado(ov.usuario, nomePagador.split(' ')[0])
          .catch(() => {})
      }
    }

    if (pagos.length === vermelhos.length && vermelhos.length === 8) {
      const todosIds = rodada.participantes.map(p => p.usuario)
      pushService
        .enviarParaUsuarios(todosIds, pushService.templates.rodadaVaiAvancar())
        .catch(() => {})

      if (!rodada.todosDepositaram) {
        rodada.todosDepositaram = true
        rodada.dataTodosDepositaram = new Date()
        await rodada.save()
      }

      try {
        if (rodadaServiceInstance) {
          await rodadaServiceInstance.avancarRodada(rodada._id)
        }
        if (io) {
          io.to(`rodada-${rodada._id}`).emit('rodada-atualizada', {
            rodadaId: rodada._id,
            status: 'concluida'
          })
        }
      } catch (err) {
        console.error(`[${source}] Erro ao avancar rodada:`, err)
      }
    }

    setTimeout(() => pagamentosProcessados.delete(transacaoId), 10 * 60 * 1000)
    return {
      success: true,
      message: 'Pagamento processado',
      progresso: `${pagos.length}/${vermelhos.length}`
    }
  } catch (error) {
    console.error(
      `[${source}] Erro ao processar pagamento ${transacaoId}:`,
      error
    )
    pagamentosProcessados.delete(transacaoId)
    throw error
  }
}

// ===========================================
// CRIAR COBRANCA PIX (V2)
// ===========================================
const criarCobrancaPix = async (req, res) => {
  try {
    const { transacaoId } = req.body
    if (!transacaoId)
      return res
        .status(400)
        .json({ success: false, error: 'transacaoId e obrigatorio' })

    const transacao = await Transacao.findById(transacaoId)
      .populate('pagador', 'nome email cpf')
      .populate('rodada', 'nome')
    if (!transacao)
      return res
        .status(404)
        .json({ success: false, error: 'Transacao nao encontrada' })
    if (transacao.status === 'confirmado')
      return res
        .status(400)
        .json({ success: false, error: 'Esta transacao ja foi paga' })
    if (transacao.status === 'cancelada_expirada')
      return res
        .status(400)
        .json({ success: false, error: 'Transacao expirada.' })

    const payload = montarPayloadPixV2(transacao)
    const response = await abacateV2.post('/v2/transparents/create', payload)
    const {
      id: cobrancaId,
      brCode,
      brCodeBase64,
      expiresAt
    } = response.data.data

    transacao.cobrancaId = cobrancaId
    transacao.valorPago = VALOR_VERMELHO
    transacao.metadata = {
      ...(transacao.metadata || {}),
      cobrancaCriadaEm: new Date().toISOString(),
      expiraEm: expiresAt,
      tipo: 'pix_transparent_v2',
      renovacoes: 0,
      valorOriginal: VALOR_VERMELHO,
      qrCode: brCode,
      qrCodeImage: brCodeBase64
    }
    await transacao.save()

    try {
      const emailController = require('./emailController')
      const usuario = await User.findById(transacao.pagador)
      if (
        usuario &&
        usuario.email &&
        typeof emailController.enviarEmailQrCodePix === 'function'
      ) {
        await emailController.enviarEmailQrCodePix(
          usuario,
          transacao,
          brCode,
          brCodeBase64,
          VALOR_VERMELHO,
          transacao.rodada
        )
      }
    } catch (emailError) {
      console.error('Erro ao enviar email com QR Code:', emailError.message)
    }

    res.json({
      success: true,
      qrCode: brCode,
      qrCodeImage: brCodeBase64,
      valor: VALOR_VERMELHO,
      expiraEm: expiresAt,
      transacaoId: transacao._id,
      cobrancaId,
      renovacoes: 0
    })
  } catch (error) {
    const status = error.response?.status
    const apiError = error.response?.data?.error || error.message
    if (status === 401 || /invalid or inactive api key/i.test(apiError)) {
      return res.status(503).json({
        success: false,
        error: 'Servico temporariamente indisponivel.'
      })
    }
    res
      .status(500)
      .json({ success: false, error: apiError || 'Erro ao gerar PIX.' })
  }
}

// ===========================================
// VERIFICAR STATUS (V2)
// ===========================================
const verificarStatus = async (req, res) => {
  try {
    const { transacaoId } = req.params
    const transacao = await Transacao.findById(transacaoId)
    if (!transacao)
      return res
        .status(404)
        .json({ success: false, error: 'Transacao nao encontrada' })

    let expirado = false
    if (
      transacao.metadata?.expiraEm &&
      new Date() > new Date(transacao.metadata.expiraEm)
    )
      expirado = true
    if (transacao.status === 'cancelada_expirada') expirado = true

    if (transacao.status === 'confirmado') {
      return res.json({
        success: true,
        status: transacao.status,
        confirmadoEm: transacao.dataConfirmacao,
        cobrancaId: transacao.cobrancaId,
        expirado
      })
    }

    if (transacao.cobrancaId && !expirado) {
      try {
        const pixData = await consultarStatusTransparenteV2(
          transacao.cobrancaId
        )
        const statusApi = pixData?.status?.toUpperCase?.()

        if (statusApi === 'PAID') {
          await processarPagamentoComControle(transacaoId, 'verificarStatus')
        } else if (statusApi === 'EXPIRED' || statusApi === 'CANCELLED') {
          if (transacao.status === 'pendente') {
            transacao.status = 'cancelada_expirada'
            await transacao.save()
          }
        }
      } catch (apiError) {
        console.warn(`[verificarStatus] Erro ao consultar AbacatePay`)
      }
    }

    const transacaoAtualizada = await Transacao.findById(transacaoId)
    const finalExpirado =
      (transacaoAtualizada.metadata?.expiraEm &&
        new Date() > new Date(transacaoAtualizada.metadata.expiraEm)) ||
      transacaoAtualizada.status === 'cancelada_expirada'

    res.json({
      success: true,
      status: transacaoAtualizada.status,
      confirmadoEm: transacaoAtualizada.dataConfirmacao,
      cobrancaId: transacaoAtualizada.cobrancaId,
      expirado: finalExpirado
    })
  } catch (error) {
    res.status(500).json({ success: false, error: 'Erro ao verificar status' })
  }
}

// ===========================================
// RENOVAR COBRANCA (V2)
// ===========================================
const renovarCobrancaPix = async (req, res) => {
  try {
    const { transacaoId } = req.body
    if (!transacaoId)
      return res
        .status(400)
        .json({ success: false, error: 'transacaoId e obrigatorio' })

    const transacao = await Transacao.findById(transacaoId).populate(
      'pagador',
      'nome email cpf'
    )
    if (!transacao)
      return res
        .status(404)
        .json({ success: false, error: 'Transacao nao encontrada' })
    if (transacao.status !== 'pendente')
      return res.status(400).json({ success: false, error: 'Status invalido' })

    const aindaNaRodada = await Rodada.findOne({
      'participantes.usuario': transacao.pagador._id,
      'participantes.transacaoId': transacaoId
    })
    if (!aindaNaRodada)
      return res
        .status(400)
        .json({ success: false, error: 'Voce nao esta mais na rodada.' })

    const payload = montarPayloadPixV2(transacao)
    const response = await abacateV2.post('/v2/transparents/create', payload)
    const {
      id: novaCobrancaId,
      brCode,
      brCodeBase64,
      expiresAt
    } = response.data.data

    const renovacoes = (transacao.metadata?.renovacoes || 0) + 1
    transacao.valorPago = VALOR_VERMELHO
    transacao.cobrancaId = novaCobrancaId
    transacao.metadata = {
      ...(transacao.metadata || {}),
      cobrancaRenovadaEm: new Date().toISOString(),
      expiraEm: expiresAt,
      renovacoes,
      valorCorreto: VALOR_VERMELHO,
      qrCode: brCode,
      qrCodeImage: brCodeBase64
    }
    await transacao.save()

    try {
      const emailController = require('./emailController')
      const usuario = await User.findById(transacao.pagador)
      if (
        usuario &&
        usuario.email &&
        typeof emailController.enviarEmailQrCodePix === 'function'
      ) {
        await emailController.enviarEmailQrCodePix(
          usuario,
          transacao,
          brCode,
          brCodeBase64,
          VALOR_VERMELHO,
          transacao.rodada
        )
      }
    } catch (emailError) {
      console.error(
        '[renovarCobranca] Erro ao enviar email:',
        emailError.message
      )
    }

    res.json({
      success: true,
      qrCode: brCode,
      qrCodeImage: brCodeBase64,
      valor: VALOR_VERMELHO,
      expiraEm: expiresAt,
      transacaoId: transacao._id,
      cobrancaId: novaCobrancaId,
      renovacoes
    })
  } catch (error) {
    const status = error.response?.status
    const apiError = error.response?.data?.error || error.message
    if (status === 401)
      return res
        .status(503)
        .json({ success: false, error: 'Servico indisponivel.' })
    res
      .status(500)
      .json({ success: false, error: apiError || 'Erro ao renovar PIX.' })
  }
}

// ===========================================
// NOVO: ENTRAR NA FILA DE ESPERA (Em vez de deletar)
// ===========================================
const entrarNaFilaEspera = async (req, res) => {
  const { transacaoId } = req.body
  const usuarioId = req.usuario.id

  try {
    const transacao = await Transacao.findById(transacaoId)
    if (!transacao || transacao.status === 'confirmado') {
      return res
        .status(400)
        .json({ success: false, error: 'Transacao invalida ou ja paga' })
    }

    const rodada = await Rodada.findOne({
      'participantes.transacaoId': transacaoId,
      'participantes.usuario': usuarioId,
      'participantes.cor': 'vermelho'
    })

    if (rodada) {
      const updateOp = {
        $pull: {
          participantes: { transacaoId: transacaoId },
          vermelhos: usuarioId,
          azuis: usuarioId,
          pretos: usuarioId
        }
      }
      if (rodada.verde && rodada.verde.toString() === usuarioId.toString()) {
        updateOp.$unset = { verde: '' }
      }
      await Rodada.updateOne({ _id: rodada._id }, updateOp)

      const rodadaAtualizada = await Rodada.findById(rodada._id)
      rodadaAtualizada.totalDepositosConfirmados =
        rodadaAtualizada.participantes.filter(
          p => p.cor === 'vermelho' && p.depositoConfirmado
        ).length
      await rodadaAtualizada.save()
    }

    transacao.status = 'cancelada_expirada'
    await transacao.save()

    const ultimoNaFila = await User.findOne({ aguardandoVermelho: true }).sort({
      posicaoFila: -1
    })
    const novaPosicao = ultimoNaFila ? (ultimoNaFila.posicaoFila || 0) + 1 : 1

    await User.updateOne(
      { _id: usuarioId },
      {
        $set: {
          aguardandoVermelho: true,
          posicaoFila: novaPosicao,
          dataEntradaFila: new Date()
        }
      }
    )

    if (io) {
      io.to(`rodada-${rodada?._id}`).emit('rodada-atualizada', {
        rodadaId: rodada?._id
      })
    }

    res.json({ success: true, message: 'Usuario movido para a fila de espera' })
  } catch (error) {
    console.error('Erro ao enviar para fila de espera:', error)
    res.status(500).json({ success: false, error: error.message })
  }
}

// ===========================================
// CANCELAR EXPIRADO (Fallback antigo)
// ===========================================
const cancelarExpirado = async (req, res) => {
  req.body.transacaoId = req.body.transacaoId || req.params.transacaoId
  return entrarNaFilaEspera(req, res)
}

// ===========================================
// REMOVER VERMELHOS INADIMPLENTES (CRON JOB)
// ===========================================
const removerVermelhosInadimplentes = async () => {
  try {
    const umaHoraAtras = new Date(Date.now() - 59 * 60 * 1000)
    const rodadas = await Rodada.find({ status: 'em_andamento' })
    let removidos = 0

    for (const rodada of rodadas) {
      const inadimplentes = rodada.participantes.filter(
        p =>
          p.cor === 'vermelho' &&
          !p.depositoConfirmado &&
          p.dataEntrada &&
          new Date(p.dataEntrada) <= umaHoraAtras
      )

      if (inadimplentes.length === 0) continue

      // Pega a última posição da fila para colocar os inadimplentes no final
      const ultimoNaFila = await User.findOne({
        aguardandoVermelho: true
      }).sort({ posicaoFila: -1 })
      let proximaPosicao = ultimoNaFila
        ? (ultimoNaFila.posicaoFila || 0) + 1
        : 1

      for (const p of inadimplentes) {
        try {
          // 1. Cancela a transação no banco
          if (p.transacaoId) {
            await Transacao.updateOne(
              { _id: p.transacaoId, status: 'pendente' },
              { $set: { status: 'cancelada_expirada' } }
            )
          }

          // 2. Remove da rodada
          await Rodada.updateOne(
            { _id: rodada._id },
            {
              $pull: {
                participantes: { usuario: p.usuario },
                vermelhos: p.usuario
              }
            }
          )

          // 3. Manda para o FINAL da fila de espera (e bloqueia a rodada atual)
          await User.updateOne(
            { _id: p.usuario },
            {
              $set: {
                aguardandoVermelho: true, // Volta para a fila
                posicaoFila: proximaPosicao, // Final da fila
                dataEntradaFila: new Date(),
                rodadaBloqueada: rodada._id // Impede de voltar pra mesma rodada
              }
            }
          )

          proximaPosicao++ // Incrementa para o próximo inadimplente
          removidos++

          console.log(
            `[CRON] ✅ Usuário ${p.usuario} removido da ${
              rodada.nome
            } e enviado para o final da fila (Posição: ${proximaPosicao - 1}).`
          )
        } catch (err) {
          console.error(
            `[CRON] ❌ Erro ao remover usuário ${p.usuario} da ${rodada.nome}:`,
            err.message
          )
        }
      }

      // 4. Atualiza o contador de pagos da rodada após as remoções
      const rodadaAtualizada = await Rodada.findById(rodada._id)
      if (rodadaAtualizada) {
        const pagosRestantes = rodadaAtualizada.participantes.filter(
          p => p.cor === 'vermelho' && p.depositoConfirmado
        ).length

        await Rodada.updateOne(
          { _id: rodada._id },
          { $set: { totalDepositosConfirmados: pagosRestantes } }
        )
      }
    }

    if (removidos > 0) {
      console.log(
        `✅ [CRON] Total de inadimplentes removidos e enviados para a fila: ${removidos}`
      )
    }
  } catch (err) {
    console.error('[removerVermelhosInadimplentes] Erro Geral:', err.message)
  }
}

// ===========================================
// PROCESSAR TRANSAÇÕES EXPIRADAS (CRON JOB)
// ===========================================
const processarTransacoesExpiradas = async () => {
  try {
    const umaHoraAtras = new Date(Date.now() - 60 * 60 * 1000)
    await Transacao.updateMany(
      { status: 'pendente', createdAt: { $lt: umaHoraAtras } },
      { $set: { status: 'cancelada_expirada' } }
    )
    console.log('[CRON] Transações expiradas atualizadas.')
  } catch (err) {
    console.error('[processarTransacoesExpiradas] Erro:', err.message)
  }
}

// ===========================================
// ENVIAR PIX SAQUE (Usado pelo Admin)
// ===========================================
const enviarPixSaque = async (
  valor,
  chavePix,
  tipoChavePix,
  solicitacaoId,
  nome
) => {
  try {
    const payload = {
      method: 'PIX',
      data: {
        amount: Math.round(valor * 100),
        description: `Saque Giro Premiado - ${nome}`,
        externalId: solicitacaoId.toString(),
        pixKey: chavePix,
        pixKeyType: tipoChavePix.toUpperCase()
      }
    }
    // AbacatePay V2 endpoint para transferência (cashout)
    const response = await abacateV2.post('/v2/transparents/payout', payload)
    return { success: true, transferId: response.data.data.id }
  } catch (error) {
    console.error(
      'Erro no envio do PIX Saque:',
      error.response?.data || error.message
    )
    throw new Error(error.response?.data?.error || 'Erro na API AbacatePay')
  }
}

module.exports = {
  initializeIo,
  setRodadaService,
  processarPagamentoComControle,
  criarCobrancaPix,
  verificarStatus,
  renovarCobrancaPix,
  cancelarExpirado,
  entrarNaFilaEspera,
  removerVermelhosInadimplentes,
  processarTransacoesExpiradas,
  enviarPixSaque
}
