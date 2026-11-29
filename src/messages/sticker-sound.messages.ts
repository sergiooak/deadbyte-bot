const casualPrefix =
  '{|{Po|Poxa|Se liga|Uai} {vei|mano|bro|bicho}{| kk}{||!}\n\n}'

const errorPrefix =
  '{|{Opa|Eita|Putz|Vixe|Vish|Uai}{!|!!} }'

const sentenceEnd =
  '{|.|!| uai| kk}'

export const stickerSoundMessages = {
  // Conta do bot sem o recurso liberado pelo WhatsApp
  soundNotEnabled:
    `${errorPrefix}[som] {O WhatsApp ainda nao liberou|Esse numero do bot ainda nao tem} figurinha com som{| liberada}{| pra mim}. {Mandei|Foi} {muda mesmo|sem som}{| por enquanto}${sentenceEnd}`,

  // !som
  soundUsage:
    `${casualPrefix}[som] {Responde|Responda|Marca} uma figurinha, foto ou video com *!som*{| ai}, ou {manda|grava} um audio respondendo {a ela|a figurinha}{| que eu junto os dois}${sentenceEnd}`,

  soundAskAudio:
    '[som] {Beleza|Fechou|Bora}{!|,} {Agora|Ai} {responde|responda} *esta mensagem* com o audio {que vai na figurinha|da figurinha}{| e deixa o resto comigo}{.|!| kk}',

  soundReplyNotAudio:
    `${casualPrefix}[som] {Isso ai nao e audio|Cade o audio?}. {Responde|Responda} {com|mandando} um audio{| de voz}{| pra eu colocar na figurinha}${sentenceEnd}`,

  soundTargetGone:
    `${errorPrefix}[som] {Nao achei mais|Perdi} a figurinha {original|que voce marcou}. {Manda|Marca} ela de novo{| ai}${sentenceEnd}`,

  soundFailed:
    `${errorPrefix}[som] {Nao consegui|Deu ruim ao|Falhei ao} {juntar o som com a figurinha|colocar o som na figurinha}. {Tenta de novo|Manda de novo}{| com outro audio}${sentenceEnd}`,

  // !mudo
  muteMissing:
    `${casualPrefix}[mudo] {Responde|Marca} uma figurinha com som {pra eu|que eu} {tirar o som|deixar ela muda}${sentenceEnd}`,

  muteNoSound:
    `${casualPrefix}[mudo] {Essa figurinha nem tem som|Ela ja e muda}{| kk}{|, ta suave}${sentenceEnd}`,

  // !voz
  voiceMissing:
    `${casualPrefix}[voz] {Responde|Marca} uma figurinha com som {pra eu|que eu} {te mandar o audio|tirar o audio dela}${sentenceEnd}`,

  voiceNoSound:
    `${casualPrefix}[voz] {Essa figurinha nao tem som|Nao tem audio nenhum nessa figurinha}{| kk}${sentenceEnd}`,

  // !gemidao
  gemidaoMissingMedia:
    `${casualPrefix}[gemidao] {Responde|Marca} uma figurinha, foto ou video com *!gemidao*{| ai}. {Sozinho ele so manda o audio|Sem marcar nada eu so mando o audio}${sentenceEnd}`,

  // Autofix
  autofixExplain:
    '[conserto] {Essa figurinha veio bugada|Essa figurinha ta bugada}{!|.} O {bot ou app|app ou bot} que fez ela {nao fez do jeito certo|fez errado}, e {ela nao funciona|o som nao toca} em alguns celulares. {Toma a versao consertada|Segue ela consertada|Consertei pra voce}{| kk}{|:}',

  // !set som no privado
  privateSoundUpdated(enabled: boolean): string {
    return enabled
      ? '[som] {Fechou|Beleza|Pronto}{!|,} {Video vira figurinha com som|As figurinhas de video vem com som} {pra voce|aqui no privado}{.|!}'
      : '[som] {Fechou|Beleza|Pronto}{!|,} {Video vira figurinha muda|As figurinhas de video vem sem som} {pra voce|aqui no privado}{.|!}'
  },

  privateMetadataUpdated(key: string, value: string | undefined): string {
    const label = key === 'autor' ? 'autor' : 'pacote'
    return value
      ? `[config] {Fechou|Beleza|Pronto}{!|,} {Suas figurinhas|As figurinhas que eu fizer pra voce} {vao sair|saem} com ${label} *${value}*{.|!}`
      : `[config] {Fechou|Beleza|Pronto}{!|,} ${label === 'autor' ? 'O autor' : 'O pacote'} {voltou pro padrao|ta no padrao de novo}{.|!}`
  },

  privateOptions:
    `${casualPrefix}[config] {No privado|Aqui no privado} {da pra configurar|voce configura}: *!set som on/off*, *!set autor Seu Nome*, *!set pacote Nome do Pacote* e *!set reset* {pra voltar tudo ao padrao|pra zerar tudo}${sentenceEnd}`,

  privateReset:
    '[config] {Fechou|Beleza|Pronto}{!|,} {Voltou tudo pro padrao|Zerei suas configuracoes}: som, autor e pacote {de fabrica|padrao}{.|!| kk}',

  soundValueInvalid:
    `${casualPrefix}[som] {Use|Manda} *!set som on* ou *!set som off*{| e pronto}${sentenceEnd}`
}
