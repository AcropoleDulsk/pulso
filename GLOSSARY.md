# PULSO

Comunicação efêmera 1:1 estilo Slack, sem cadastro, protegida por convite com segredo criptográfico, confirmação mútua de código visual, texto e áudio/vídeo cifrados de ponta a ponta, e suporte opcional à rede Tor.

## Language

**Sala**:
Espaço temporário e privado de comunicação 1:1 (máximo dois **Participantes**), identificado exclusivamente por um **Código da Sala**, sem cadastro nem conta permanente.
_Avoid_: Canal, grupo, chat, thread, workspace

**Código da Sala**:
Identificador alfanumérico curto e legível (ex.: `X9K2-P7M4`) que localiza publicamente uma **Sala** ativa, mas que só permite o ingresso quando acompanhado do respectivo **Segredo do Convite**.
_Avoid_: Token, senha, chave de acesso, ID da sala

**Segredo do Convite**:
Segredo criptográfico efêmero gerado pelo **Anfitrião** na criação da **Sala** e compartilhado apenas com o **Convidado**, indispensável para comprovar autorização de ingresso e derivar a proteção ponta a ponta da **Sala**.
_Avoid_: Senha da sala, chave pública, código de acesso, token de convite

**Participante**:
Uma das duas pessoas presentes em uma **Sala**, sem obrigação de cadastro e opcionalmente identificada por um nome de exibição temporário.
_Avoid_: Usuário, conta, membro, cliente

**Anfitrião**:
O **Participante** que cria a **Sala** e compartilha o convite contendo o **Código da Sala** e o **Segredo do Convite** (ou o endereço `.onion` correspondente no **Modo Tor**) com o **Convidado**.
_Avoid_: Criador, dono, admin, host

**Convidado**:
O segundo **Participante** que ingressa em uma **Sala** existente comprovando posse do **Segredo do Convite** compartilhado pelo **Anfitrião**.
_Avoid_: Entrante, receptor, peer

**Modo Normal**:
Modo padrão de operação da **Sala**, acessível pela web comum e com suporte a **Mensagem Efêmera** e **Chamada de Vídeo**.
_Avoid_: Modo padrão, modo web, modo público

**Modo Tor**:
Modo opcional e anônimo de operação da **Sala**, publicado diretamente pelo **Anfitrião** em um endereço `.onion` e restrito a texto (**Mensagem Efêmera**), sem **Chamada de Vídeo**.
_Avoid_: Modo anônimo, modo onion, modo escuro

**Mensagem Efêmera**:
Mensagem trocada dentro de uma **Sala**, cifrada de ponta a ponta entre os **Participantes** e descartada definitivamente quando a **Sala** expira ou é encerrada.
_Avoid_: Mensagem, histórico, post, log

**Código SAS**:
Código curto de verificação exibido aos dois **Participantes** após a negociação criptográfica inicial da **Sala**, cuja confirmação explícita por ambos em um canal independente autentica a sessão antes de liberar **Mensagens Efêmeras** e **Chamada de Vídeo**.
_Avoid_: PIN, senha, código 2FA, impressão digital

**Chamada de Vídeo**:
Sessão opcional de áudio, vídeo e compartilhamento de tela em tempo real dentro de uma **Sala** no **Modo Normal**, cifrada de ponta a ponta na aplicação e iniciada apenas após confirmação do **Código SAS** e pré-visualização local do **Participante**.
_Avoid_: Reunião, videoconferência, call, live

**Contador de Inatividade**:
Relógio regressivo visível na **Sala** que indica o tempo restante sem atividade até a autodestruição da **Sala** e a purga imediata de todas as **Mensagens Efêmeras**.
_Avoid_: TTL, timeout, cronômetro, expiração

**Instância**:
Uma execução isolada do PULSO em execução local ou em servidor, responsável por servir a interface e intermediar uma ou mais **Salas** em RAM.
_Avoid_: Deploy, nó, cluster, ambiente

**Operador**:
Pessoa ou organização que provisiona e mantém uma **Instância** no **Modo Normal** em servidor próprio para uso de outros **Anfitriões** e **Convidados**.
_Avoid_: Admin, provedor, dono do servidor
