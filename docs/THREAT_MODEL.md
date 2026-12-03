# Modelo de Ameaças do PULSO

> Documento complementar a [Segurança do PULSO](./SECURITY.md) e ao [Glossário Canônico](../GLOSSARY.md).

---

## 1. Ativos Protegidos

| Ativo | Propriedade de Segurança | Onde Reside |
| :--- | :--- | :--- |
| Conteúdo das **Mensagens Efêmeras** | Confidencialidade (incluindo pós-quântica HNDL), integridade, autenticidade e efemeridade | Apenas RAM dos dois navegadores |
| Fluxos de áudio, vídeo e tela da **Chamada de Vídeo** | Confidencialidade, integridade, anti-replay e isolamento por direção/mídia | RAM do navegador e Dedicated Web Worker |
| **Segredo do Convite** (`#k`, 256 bits) e chaves derivadas | Confidencialidade (nunca enviado ao servidor), uso vinculado ao transcript | URL fragmento (removido imediatamente) e RAM isolada |
| Sinalização WebRTC (`offer`, `answer`, `ice`, `dtlsFingerprints`) | Confidencialidade e integridade contra adulteração de certificados DTLS | Envelopes `AES-256-GCM` sobre WebSocket |
| Credencial efêmera `sessionToken` (256 bits) | Unicidade de uso e autenticidade de reconexão na janela de 30s | RAM do servidor e RAM do navegador |
| Anonimato de rede e ausência de rastros | Zero armazenamento em disco/storage/cookies; zero PII em saída operacional | RAM volátil e circuito Tor (no **Modo Tor**) |

---

## 2. Agentes Maliciosos Considerados

1. **Adversário de rede passivo (HNDL — *Harvest Now, Decrypt Later*):** Captura todo o tráfego TLS/WebSocket/SRTP hoje visando decifração futura com computador quântico.
2. **Adversário ativo na rede (MITM):** Intercepta ou injeta quadros WebSocket, SDP WebRTC ou certificados DTLS em trânsito.
3. **Operador ou servidor relay/TURN malicioso ou comprometido:** Controla a **Instância** Fastify, tenta ingressar como terceiro **Participante**, forjar remetentes, reenviar envelopes antigos, suprimir `#k` (*downgrade*) ou inspecionar fluxos de mídia em servidor TURN.
4. **Intruso externo (força bruta / enumeração):** Tenta adivinhar o **Código da Sala** de 8 caracteres (~39,2 bits) ou sondar colisões em `create_room` / `join_room`.
5. **Página web maliciosa de origem cruzada (CSWSH):** Tenta abrir conexão `/ws` a partir de outra aba usando a origem cruzada do navegador.
6. **Dispositivo, sistema operacional ou extensão de navegador comprometidos:** *(Fora do limite de garantia criptográfica — tratado em Riscos Residuais).*

---

## 3. Superfícies de Ataque e Controles Implementados

| Vetor / Ameaça | Superfície | Mitigação Implementada | Cobertura de Teste |
| :--- | :--- | :--- | :--- |
| **V1:** Ingresso apenas com **Código da Sala** ou oráculo de colisão | Protocolo WS (`create_room`, `join_room`) | Challenge-response *server-blind* (`joinAuthKey` via `HKDF-SHA256` + `challengeNonce` 256b + `joinProof` `HMAC-SHA256` + `timingSafeEqual`); colisão retorna `transport_error` genérico | `SEC-001`, `SEC-002`, `SEC-003` |
| **V2:** *Downgrade* silencioso (`hasSecret: false`, `version: 1`) | Handshake E2EE e schema WS | Remoção total de `hasSecret`; exigência de `WS_PROTOCOL_VERSION = 2` e `suite = 'P256-MLKEM1024'`; falha de `key_confirm` aborta | `SEC-004`, `SEC-014` |
| **V3 / V4:** Ausência de Hard Gate do **Código SAS** e fila pré-confirmação | Máquina de estados E2EE e UI | Estados `waiting_peer`→`handshaking`→`awaiting_sas`→`verified`\|`mitm_blocked`; remoção de fila pré-confirmação; fechar não confirma; `sas_confirm`/`sas_reject` autenticados | `SEC-015`, `SEC-016` |
| **V5:** Reuso/sequestro de `sessionToken` e ausência de *re-key* | Reconexão de 30s (`reconnect_room`) | `sessionToken` 256b estritamente descartável com rotação atômica, desvinculação prévia de sessão antiga e *re-key* PQ/T autenticado em `epoch + 1` | `SEC-010`, `SEC-011`, `SEC-013` |
| **V6:** Corridas de handshake e pontos ECDH inválidos | Troca de chaves P-256 + ML-KEM-1024 | Guarda única de `completeKeyExchange`, validação SP 800-56A Rev. 3 (curva em `BigInt`, sem `d`, anti-reflexão), tamanhos exatos `ek`/`ct` (1.568 B) e vinculação ao `transcript_v2` | `SEC-006`, `SEC-012` |
| **V7:** Payloads malformados, CSWSH, DoS pré-auth e auto-DoS no **Modo Tor** | Servidor HTTP e `/ws` | Validadores sem dependências rejeitam campos extras/protótipo; 64 KB antes de `JSON.parse`; verificação `Origin` anti-CSWSH; cabeçalhos `CSP`/`DENY`/`no-referrer`; limite de tempo 10s e 5 falhas; teto 32 pré-auth em `127.0.0.1` no **Modo Tor** | `SEC-005`, `SEC-009`, testes CSWSH / rate limit / Tor |
| **V8:** Sinalização WebRTC em claro, MITM DTLS e mídia sem E2EE de aplicação | `call_signal`, SDP, DTLS, RTP | `call_signal` cifrado com subchaves dedicadas; política SDP `a=fingerprint:sha-256` sem SDES/`md5`/`sha-1`; verificação ativa `getRemoteCertificates()` + `getStats()`; `RTCRtpScriptTransform` em Web Worker *fail-closed* com `AES-256-GCM`, janela anti-replay 128 quadros, `replaceTrack` contínuo e `destroy()` | `SEC-017`–`SEC-026` |
| **V9:** Exposição persistente de `#k` na URL e buffers não zerados | URL do navegador, estado React e RAM | `clearBrowserRoomUrl()` imediato após leitura de `#k`; `.fill(0)` em buffers temporários; descarte de `#k` no **Convidado** após `Epoch 0`; `worker.terminate()` ao encerrar chamada; zero persistência em storage/cookies | `e2e/security-e2ee.spec.ts`, `assertZeroTrace` |
| Coleta passiva para decifração quântica futura (HNDL) | Tráfego WebSocket e derivação de sessão | Acordo híbrido `ECDH P-256 + ML-KEM-1024` com combinador SP 800-227 sobre `SHA-384` | `src/crypto/security-pentest.test.ts` |

---

## 4. Confiança no Bundle JavaScript Servido pelo Operador

Quando um **Anfitrião** ou **Convidado** acessa uma **Instância** pública mantida por um terceiro (**Operador**) pelo navegador comum, existe uma premissa inerente à arquitetura web: **o navegador confia no código HTML/JS entregue pelo servidor naquela requisição**. Um **Operador** ativamente malicioso que altere os arquivos estáticos servidos poderia entregar um bundle modificado que exfiltrasse chaves antes da cifragem.

**Como mitigar esse vetor na prática:**
1. **Execução local pelo Anfitrião:** Rodar a própria **Instância** localmente (`npm run dev` ou aplicação desktop oficial) para evitar intermediários no fornecimento do frontend.
2. **Verificação criptográfica de releases:** Conferir `SHA256SUMS` e assinatura PGP (`SHA256SUMS.asc`) conforme documentado em [Verificação de Binários e Pontes](./guides/pt-br/verification-offline-bridges.md).
3. **Modo Tor publicado diretamente pelo Anfitrião:** Utilizar `npm run start:tor` ou o aplicativo desktop **PULSO Tor**, no qual o próprio **Anfitrião** serve os ativos estáticos diretamente em `.onion` conforme [Modo Tor](./tor-mode.md).
4. **CSP estrita no servidor:** Impede injeção de scripts externos ou `eval`/WASM arbitrário em tempo de execução.

---

## 5. Riscos Residuais e Itens Fora de Escopo

- **Endpoint comprometido:** *Malware*, acesso físico ao aparelho ou extensões privilegiadas no navegador podem ler o DOM e a RAM após a decifragem.
- **Coletor de lixo JavaScript:** Cópias transitórias em strings ou *buffers* realocados permanecem sujeitas ao ciclo de coleta do motor JS.
- **Análise de tráfego e metadados no Modo Normal:** O **Operador**, redes intermediárias e servidores STUN/TURN observam IPs, horários de atividade e cadência de pacotes; para anonimato de rede e ocultação de IP, utilize o **Modo Tor** (somente **Mensagens Efêmeras**).
- **Captura de tela pelo sistema operacional:** A cortina de privacidade e a marca d'água são medidas dissuasivas na interface e não bloqueiam capturas nativas do sistema operacional ou câmeras externas.
- **Fora de escopo:** **Salas** com mais de dois **Participantes**, cadastros persistentes, armazenamento em disco ou banco de dados, *fallback* de **Chamada de Vídeo** sem `RTCRtpScriptTransform` e suporte a áudio/vídeo sobre Tor.
