# Segurança do PULSO

> **Status de validação:** *Aprovada nos testes automatizados, pendente de auditoria externa*.
> Consulte também o [Modelo de Ameaças](./THREAT_MODEL.md), o [Glossário Canônico](../GLOSSARY.md) e o [Guia do Modo Tor](./tor-mode.md).

O **PULSO** implementa comunicação efêmera 1:1 sem cadastro, sem armazenamento persistente e sem fallback silencioso para modos desprotegidos. Apenas os dois **Participantes** legitimamente autenticados de uma **Sala** (**Anfitrião** e **Convidado**) têm acesso às **Mensagens Efêmeras** e à mídia da **Chamada de Vídeo**.

---

## 1. E2EE de Mensagens Efêmeras (`P256-MLKEM1024` + `SHA-384`)

- **Acordo de chaves híbrido pós-quântico e tradicional (PQ/T):** Toda **Sala** executa `ECDH P-256` (`Web Crypto API` nativa com `extractable: false`) combinado com `ML-KEM-1024` (NIST FIPS 203, Categoria 5, via `@noble/post-quantum/ml-kem.js` em TypeScript puro, sem WebAssembly, ~7 KB comprimidos após *tree-shaking* e compatível com `CSP` estrita e com o nível *Safer* do Tor Browser).
- **Combinador e KDF:** O segredo híbrido segue o padrão NIST SP 800-227 / CFRG sobre `SHA-384`, `HKDF-SHA384` e `HMAC-SHA384` (128 bits de resistência pós-quântica a colisão), derivando chaves simétricas `AES-256-GCM` com `extractable: false` e separação estrita por direção (`host-to-guest` e `guest-to-host`) e por domínio (`text` vs. `signal`).
- **Ausência intencional de `ML-DSA` intra-Sala:** A autenticação mútua entre **Anfitrião** e **Convidado** dentro de uma **Sala** efêmera é garantida de forma simétrica pós-quântica pelo **Segredo do Convite** (`#k` de 256 bits) + `HMAC-SHA384` + verificação obrigatória do **Código SAS**, preservando repúdio plausível (*deniability*) e compatibilidade WebRTC. Assinaturas `ML-DSA-87` ficam reservadas para evolução futura de assinatura de binários e releases.
- **Proteção contra downgrade:** `WS_PROTOCOL_VERSION = 2` e `suite = 'P256-MLKEM1024'` são obrigatórios; campos legados como `hasSecret` foram eliminados.

---

## 2. E2EE de Mídia na Chamada de Vídeo (`RTCRtpScriptTransform`)

- **Pipeline único em Dedicated Web Worker:** Áudio, vídeo e compartilhamento de tela no **Modo Normal** são cifrados e decifrados na aplicação exclusivamente via API W3C `RTCRtpScriptTransform` executada em Dedicated Web Worker (`src/media/mediaE2eeWorkerCore.ts`), sem uso da API legada `createEncodedStreams()` nem de `encodedInsertableStreams: true`.
- **Bloqueio *fail-closed*:** Antes de abrir a pré-visualização ou instanciar `RTCPeerConnection`, o navegador valida `isSecureContext`, `crypto.subtle`, `Worker`, `RTCRtpScriptTransform`, `'transform' in RTCRtpSender.prototype`, `'transform' in RTCRtpReceiver.prototype` e ACK de prontidão do Worker (`ping`/`ready`). Qualquer falha bloqueia a **Chamada de Vídeo** (`media_e2ee_unsupported`), sem degradação silenciosa para DTLS-SRTP puro. No **Modo Tor**, áudio e vídeo permanecem bloqueados no navegador e no servidor (`tor_video_blocked`).
- **Quatro contextos independentes:** A partir de `mediaRootKey[epoch]` (derivada na sessão PQ/T verificada), `HKDF-SHA384` gera por `(callId, keyGeneration)` quatro chaves `AES-256-GCM` (`extractable: false`) entregues ao Worker via *structured clone* (`host-audio`, `host-video`, `guest-audio`, `guest-video`) acompanhadas de `mediaSalt` de 12 bytes.
- **Framing compacto e codecs suportados:** Cada quadro recebe trailer estilo RFC 9605 (`version/flags` + `keyGeneration` `uint8` + contador `uint48 BE` + tag `AES-GCM` de 16 bytes = 24 bytes de sobrecarga), preservando apenas os bytes estruturais mínimos exigidos pelo *packetizer* RTP no início do quadro e autenticando-os no `AAD` (junto de `roomCode`, `callId`, direção, tipo de mídia, codec e trailer): `VP8` (10B key / 3B delta), `VP9` (0B), `Opus` (1B TOC), `AV1` (cabeçalho/tamanho OBU estrutural, excluindo `OBU_TEMPORAL_DELIMITER`/`OBU_PADDING` removidos pelo *packetizer* RTP) e `H.264` (Annex B preservando *start codes*, cabeçalho NALU e 2 bytes de cabeçalho de *slice*, com canonicalização de *start codes* no `AAD` e prevenção de emulação `0x000001` no texto cifrado).
- **Continuidade e rotação:** `sender.replaceTrack(...)` (troca de câmera/microfone e compartilhamento de tela) preserva o mesmo `RTCRtpScriptTransform` e o mesmo contador monotônico contínuo, disparando `transformer.generateKeyFrame()`. Em rotação de chaves (`keyGeneration + 1`), o destinatário mantém janela de sobreposição curta para quadros em trânsito antes de descartar e zerar a geração anterior.
- **Selos honestos na interface:** A interface distingue **Mensagens Efêmeras E2EE (PQ/T) · Autenticado ponta a ponta**, **Vídeo E2EE ativa + DTLS-SRTP** (exibido somente após Worker ativo e certificado DTLS validado) e bloqueio explícito quando a proteção de mídia está indisponível.

---

## 3. Negociação de Chaves e Autorização *Server-Blind*

- **Ingresso em 2 passos sem exposição de `#k`:**
  1. O **Anfitrião** gera o **Segredo do Convite** (`#k`, 32 bytes CSPRNG em `base64url` canônico) e deriva `joinAuthKey = HKDF-SHA256(secretKeyBytes, "pulso-join-auth-salt-v2|" + roomCode, "pulso-join-auth-v2|" + roomCode, 32)`. O servidor recebe apenas `joinAuthKey` em `create_room`, gera `roomSessionId` (128 bits) e nunca conhece `#k`.
  2. O **Convidado** envia `join_init { version: 2, roomCode }`, recebe um desafio efêmero `join_challenge` com `challengeNonce` (256 bits em `WeakMap` válido por `15_000 ms`) e responde com `join_room` contendo `joinProof = HMAC-SHA256(joinAuthKey, "pulso-join-proof-v2|" + roomCode + "|" + roomSessionId + "|" + challengeNonce)`.
- **Acordo E2EE em 1 RTT assimétrico:** O **Anfitrião** envia chave pública `ECDH P-256` e chave de encapsulamento `ML-KEM-1024` (`ek`, 1.568 B); o **Convidado** valida JWK P-256 (NIST SP 800-56A Rev. 3: verificação de ponto na curva em `BigInt`, ausência de `d`, anti-reflexão, rejeição de segredo nulo) e `ek`, encapsula `(ct, mlkemSs)` (`ct`, 1.568 B) e devolve em `key_exchange`.
- **Vinculação ao transcript e *Key Confirmation*:** Todos os parâmetros da sessão (`roomCode`, `roomSessionId`, IDs dos **Participantes**, chaves públicas `ECDH`, `ek` e `ct`) entram em `transcript_v2` via `SHA-384`. Ambos trocam e verificam `key_confirm` (`HMAC-SHA384`) antes de exibir o **Código SAS**. `completeKeyExchange` bloqueia re-invocação na mesma instância.
- **Re-key híbrido autenticado na reconexão (30s):** Em quedas transitórias dentro da janela de graça de 30s (`reconnect_room` com os mesmos `roomSessionId` e `peerParticipantId`), o **Anfitrião** inicia `rekey_exchange` para `epoch + 1` com novos pares `ECDH P-256` + `ML-KEM-1024`, `rekeyNonce` (16B) e `authTag` (`HMAC-SHA384` sob `rekeyAuthKey[epoch]`), concluindo nova confirmação bilateral antes de comutar chaves e zerar contadores sem reabrir o modal do **Código SAS**. Se `peerParticipantId` divergir ou o estado em RAM tiver sido perdido, o re-key é recusado.

---

## 4. Autenticação e Controle de Acesso

- **Obrigatoriedade do Segredo do Convite:** Nenhuma **Sala** aceita ingresso apenas com os 8 caracteres públicos do **Código da Sala**. A tela inicial aceita somente o convite completo (`?room=XXXX-XXXX#k=...` ou `XXXX-XXXX.<segredo>`), rejeitando códigos isolados com `invalid_invite`.
- **Capacidade estrita 1:1:** O servidor impede o ingresso de um terceiro **Participante** (`room_full`) mesmo que este conheça `#k`. Colisões em `create_room` retornam `transport_error` genérico sem oráculo de existência de **Salas**.
- **Credencial de reconexão descartável (`sessionToken`):** Cada `sessionToken` possui 256 bits CSPRNG e uso estritamente único. Em `reconnect_room` válido (comparação `timingSafeEqual`), o servidor rotaciona atomicamente `member.sessionToken` antes de responder `reconnected` e desvincula a sessão anterior de `memberships` antes de encerrá-la, impedindo reuso e derrubada por corrida concorrente. Saída explícita ou purga da **Sala** invalidam imediatamente todas as credenciais e zeram `joinAuthKey`.
- **Isolamento multi-Sala:** Cada **Sala** possui chaves próprias, `roomSessionId` único e escopo isolado de retransmissão no `RoomStore`, que reconstrói `roomCode`, `senderId` e `senderRole` no servidor (sem `senderName` nos envelopes cifrados).

---

## 5. Código SAS (*Short Authentication String*)

- **Derivação:** `sasBits` (48 bits derivados de `HKDF-SHA384` sobre o segredo híbrido + `#k` + `salt` do transcript) gera um código visual de 12 dígitos hexadecimais (`XXXX-XXXX-XXXX`).
- **Hard Gate obrigatório:** A máquina de estados da sessão segue `waiting_peer` → `handshaking` → `awaiting_sas` → `verified` | `mitm_blocked`. Antes de `verified` (que exige confirmação bilateral autenticada via `sas_confirm` com `HMAC-SHA384` sob `sasAuthKey`), o compositor de **Mensagens Efêmeras** e o botão de **Chamada de Vídeo** permanecem bloqueados, não existe fila pré-confirmação e qualquer envelope recebido é descartado.
- **Fechar não confirma:** Fechar o modal pelo botão de fechar ou tecla `Esc` mantém a **Sala** bloqueada com aviso persistente e atalho para reabrir o modal.
- **Divergência / ataque intermediário:** Ao acionar **"Códigos diferentes (Possível ataque)"**, `sas_reject` autenticado é enviado ao outro **Participante**, ambos executam `e2eeSession.destroy()`, purgam todas as **Mensagens Efêmeras** e exibem a tela `mitm_blocked`.

---

## 6. Proteção Anti-Replay

- **Desafio de ingresso:** `challengeNonce` (256 bits) vinculado ao `WeakMap` da conexão expira em 15s e é consumido/removido atomicamente na primeira tentativa de `join_room` (sucesso ou falha).
- **Reconexão:** `sessionToken` é invalidado atomicamente na primeira validação bem-sucedida de `reconnect_room`.
- **Mensagens Efêmeras e sinalização WebRTC:** Contadores monotônicos de sequência (`seq`) independentes por direção e domínio (`text` e `call_signal`), autenticados no `AAD` do `AES-256-GCM`. Quadros duplicados ou fora de ordem (`seq <= lastSeenIncomingSeq`) são descartados antes da aplicação.
- **Quadros de mídia WebRTC:** Janela deslizante anti-replay UDP de 128 quadros por `(mediaKind, keyGeneration)` no Worker. Duplicatas e quadros anteriores à janela são descartados antes do `decrypt`, e a janela só avança após verificação bem-sucedida da tag `AES-GCM` (impedindo envenenamento por quadros forjados).

---

## 7. Gestão de Nonces / IVs

- **Camada de texto e sinalização (`AES-256-GCM`, IV de 96 bits):** IV composto por prefixo de direção/época e contador monotônico de envio (`outgoingSeq`), com teto rígido de `2^31 - 1` (2.147.483.647) operações por chave/época. Atingir o teto aciona rotação automática para `epoch + 1` ou encerramento *fail-closed* (`E2eeCounterExhaustedError`), garantindo impossibilidade de colisão de nonce.
- **Camada de mídia (`AES-256-GCM`, IV de 96 bits):** Construção `iv = mediaSalt XOR ctrBytes12` (12 bytes), em que `mediaSalt` é derivado exclusivamente para cada `(callId, keyGeneration, direção, mediaKind)` e `ctrBytes12` contém o contador monotônico `uint48 BE` (teto `2^48 - 1`). Trocas de trilha via `replaceTrack` mantêm o contador contínuo sem reinicialização; rotações incrementam `keyGeneration` e substituem `mediaSalt`.

---

## 8. Hardening WebSocket e HTTP

- **Validação estrita em runtime (`shared/protocol.ts`):** `parseClientWsMessage` e `parseServerWsMessage` sem dependências externas rejeitam propriedades desconhecidas, poluição de protótipo (`__proto__`, `constructor`, `prototype`), tamanhos inválidos e versões diferentes de `WS_PROTOCOL_VERSION = 2`. O limite bruto de 64 KB (`MAX_WS_PAYLOAD_BYTES`, resposta `payload_too_large` + fechamento `1009`) é verificado **antes** de `JSON.parse`.
- **Proteção anti-CSWSH:** O endpoint `/ws` valida o cabeçalho `Origin` no *handshake* HTTP Upgrade contra o `Host` da requisição ou `publicOrigin` quando um túnel local está ativo, retornando `403 Forbidden` para origens cruzadas.
- **Cabeçalhos HTTP de segurança (`server/app.ts`):**
  - `Content-Security-Policy`: `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; worker-src 'self' blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'self'; object-src 'none'` (sem `'unsafe-eval'` nem `'wasm-unsafe-eval'`).
  - `Referrer-Policy: no-referrer`
  - `X-Content-Type-Options: nosniff`
  - `X-Frame-Options: DENY`
  - `Permissions-Policy: camera=(self), microphone=(self), display-capture=(self)`
- **Limites operacionais e zero-rastro:**
  - Pré-autenticação: limite de tempo de `10_000 ms` para concluir ingresso/criação/reconexão (código `1008`) e encerramento após 5 falhas consecutivas na mesma conexão.
  - Pós-autenticação por socket: janela deslizante (`40 msg/10s` para **Mensagens Efêmeras**/controle, `120 msg/10s` para rajadas `call_signal`/ICE, e *debounce* mínimo de `5s` em `notify_activity`).
  - **Modo Normal vs. Modo Tor:** No **Modo Normal**, `SecurityManager` aplica limite de 12 conexões simultâneas por `originHash` (HMAC-SHA256 rotativo em RAM, mantendo janela da geração anterior durante a rotação horária sem armazenar IPs crus). No **Modo Tor** (`127.0.0.1`), evita-se auto-DoS substituindo o bloqueio por IP por um teto global de 32 conexões pré-autenticadas simultâneas, limites por socket e prova criptográfica.
  - Fastify opera com `logger: false`, `disableRequestLogging: true` e redação de dados sensíveis no `TorController` e no `sidecar`.

---

## 9. WebRTC e DTLS-SRTP

- **Sinalização cifrada de ponta a ponta:** Todos os sinais `call_signal` (`offer`, `answer`, `ice`, `media_state`, `hangup`, `callId`, `dtlsFingerprints`) são serializados e cifrados com `AES-256-GCM` sob `sigHostToGuestKey` / `sigGuestToHostKey` antes de trafegar pelo WebSocket, ocultando SDP, candidatos ICE e *fingerprints* DTLS do **Operador** e da rede.
- **Política SDP RFC 8122 / 8827:** `src/media/sdpDtlsPolicy.ts` exige pelo menos um `a=fingerprint:sha-256` válido cobrindo todas as seções `m=` ativas, proíbe SDES (`a=crypto:`) e algoritmos fracos (`md5`, `sha-1`), e exige equivalência exata entre os fingerprints do SDP e `dtlsFingerprints` autenticados no payload cifrado antes de chamar `setRemoteDescription`.
- **Verificação ativa pós-handshake DTLS:** Quando o transporte DTLS conecta, `BrowserMediaPort` valida ativamente os certificados via `RTCDtlsTransport.getRemoteCertificates()` (calculando o digest `SHA-256` do certificado folha) e `pc.getStats()` (`RTCTransportStats.remoteCertificateId` → `RTCCertificateStats`). Qualquer divergência ou algoritmo diferente de `sha-256` executa `pc.close()`, encerra a chamada e emite `dtls_fingerprint_mismatch`.

---

## 10. Servidores TURN, STUN e Túneis Reversos

- **Confidencialidade preservada sobre TURN:** Em NAT simétrico no **Modo Normal**, quando configurado `TURN_URLS` + `TURN_SECRET` (`coturn` com `use-auth-secret` e credenciais HMAC-SHA1 temporárias), o servidor TURN retransmite pacotes SRTP já cifrados pelo Worker da aplicação (`AES-256-GCM`) e pelo DTLS-SRTP. Um servidor TURN comprometido não decifra áudio nem vídeo.
- **Metadados inevitáveis no Modo Normal:** Servidores STUN/TURN e túneis reversos (ex.: Cloudflare Tunnel) observam endereços IP e volume/temporização de pacotes. A interface exibe aviso explícito sempre que um túnel reverso está ativo.
- **Modo Tor:** `iceServers` é omitido, WebRTC é bloqueado no navegador e `call_signal` retorna `tor_video_blocked` no servidor, prevenindo vazamento de IP local via STUN/ICE.

---

## 11. Limitações dos Navegadores, Higiene de RAM e Coletor de Lixo JS

- **Limpeza imediata de URL e memória:** `useRoomSession.ts` executa `clearBrowserRoomUrl()` (`history.replaceState`) imediatamente após extrair `#k=` da URL. Buffers temporários (`mlkemDk`, `mlkemSeed`, `mlkemSs`, `ecdhBytes`, `ssHybrid`, `ikm`, `salt`, buffers de texto plano/cifrado e `mediaSalt`) recebem `.fill(0)` em blocos `finally`. O **Convidado** descarta `secretKeyBytes` e `inviteUrl` logo após concluir a `Epoch 0`; o **Anfitrião** mantém `#k` isolado fora do estado React enquanto o **Convidado** está presente e zera tudo na saída, divergência SAS ou encerramento. Ao encerrar a **Chamada de Vídeo**, `worker.terminate()` destrói o contexto do Worker.
- **Limitação inerente ao JavaScript:** O coletor de lixo (*garbage collector*) dos motores JavaScript (V8, SpiderMonkey, JavaScriptCore) pode reter cópias transitórias de strings ou *heap* realocados antes da coleta; não é possível garantir apagamento físico determinístico da RAM no espaço não privilegiado do navegador.
- **Matriz de compatibilidade:**
  - **Mensagens Efêmeras E2EE (`P256-MLKEM1024` + `SHA-384`):** Chrome, Edge, Firefox, Safari (desktop e mobile) e **Tor Browser 14.x–16.x** (inclusive nível *Safer* sem WebAssembly).
  - **Chamada de Vídeo E2EE (`RTCRtpScriptTransform`):** Chrome/Edge 141+, Firefox 117+ e Safari 15.4+ (desktop e iOS/macOS) no **Modo Normal**; navegadores sem `RTCRtpScriptTransform` são bloqueados em modo *fail-closed*.
  - **Validação em CI vs. dispositivos físicos:** A suíte automatizada valida **Chamada de Vídeo** E2EE real entre instâncias isoladas de Chromium desktop (`--use-fake-device-for-media-stream`); validação em Safari/iOS, Android e Firefox físicos é recomendada como verificação complementar de campo.

---

## 12. Modelo de Ameaças

A análise detalhada de ativos, agentes maliciosos, superfícies de ataque, controles e mapeamento `SEC-001`–`SEC-026` encontra-se em [docs/THREAT_MODEL.md](./THREAT_MODEL.md).

---

## 13. Riscos Residuais, Caráter de Pesquisa e Divulgação Responsável

- **Confiança no código entregue pelo Operador:** Em uso via navegador contra uma **Instância** pública, o navegador executa o JavaScript servido pelo **Operador** (consulte as mitigações em [THREAT_MODEL.md](./THREAT_MODEL.md)).
- **Dispositivo comprometido e captura externa:** O **PULSO** não protege contra *malware*, extensões maliciosas, *keyloggers* ou fotografias/gravações externas da tela.
- **Disciplina na verificação do Código SAS:** A proteção contra ataque intermediário ativo com conhecimento prévio de `#k` depende da conferência real do **Código SAS** pelos dois **Participantes** por via independente.
- **Caráter acadêmico e de pesquisa:** Este projeto foi desenvolvido com fins exclusivamente acadêmicos e de pesquisa em segurança da informação e criptografia aplicada por um bacharel em Ciência da Computação, sendo fornecido **"no estado em que se encontra"**, sem garantias nem responsabilização dos autores ou colaboradores.
- **Divulgação de vulnerabilidades:** Relate suspeitas de falha de segurança de forma privada via [GitHub Security Advisories](https://github.com/gugaucb/pulso/security/advisories).
