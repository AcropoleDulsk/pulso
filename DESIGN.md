Abaixo está o **`Design.md`** estruturado especificamente para agentes de código (como **Antigravity** e modelos como **Neon**) aplicarem no repositório `pulso`, tomando como referência visual a densidade, limpeza e naturalidade da interface anexada.

Salve este arquivo na raiz do projeto (`Design.md`) e instrua o agente a lê-lo antes de qualquer refatoração de UI.

```markdown
# DESIGN.md — Sistema de Chat Pulso (Diretriz Anti-Slop)

Este documento define a arquitetura visual, os tokens de design e as regras estritas de interface para o projeto **Pulso**. Todo código de frontend gerado ou refatorado por agentes (Antigravity, Neon, etc.) deve obedecer a estas especificações sem desvios.

---

## 1. Filosofia "Unslop" (O que NÃO fazer)

Interfaces geradas por IA tendem a cair em clichês visuais genéricos ("AI Slop"). **É estritamente proibido:**
- **Gradientes genéricos:** Nada de gradientes roxos, índigo, ciano ou fundos "SaaS moderno".
- **Glassmorphism excessivo:** Não use `backdrop-blur` em bolhas de mensagem, barras laterais ou cabeçalhos comuns. Prefira superfícies sólidas e nítidas.
- **Excesso de arredondamento e espaçamento:** Evite `rounded-3xl`, paddings gigantes (`p-6`, `p-8`) em elementos de chat e cartões flutuantes sem função. Chat exige **alta densidade informacional**.
- **Sombras pesadas ou neon:** Nunca use `shadow-xl`, `shadow-2xl` ou brilhos coloridos (`glow`). Use apenas sombras sutis de 1px para separação de planos.
- **Tipografia decorativa:** Não importe fontes exibicionistas. A interface deve parecer um aplicativo nativo rápido e utilitário.

---

## 2. Identidade Visual e Referência

O Pulso segue uma estética **Utilitária, Orgânica e de Alta Densidade**, inspirada em mensageiros nativos consolidados:
- **Canvas de conversa:** Fundo neutro quente (`#EFEAE2`) com textura sutil de baixíssimo contraste (opcional, opacidade máx. `0.06`), evitando o cansaço visual do branco puro (`#FFFFFF`) ou preto absoluto (`#000000`).
- **Hierarquia por cor e alinhamento:** Mensagens recebidas à esquerda em branco puro; mensagens enviadas à direita em verde menta suave.
- **Foco no conteúdo:** A interface recua para que texto, mídia, citações e reações sejam os únicos protagonistas.

---

## 3. Tokens de Cor (CSS Variables)

Implemente estas variáveis no CSS global (`globals.css` / `index.css`) e mapeie-as no Tailwind se aplicável.

```css
:root {
  /* Superfícies */
  --bg-app-shell: #FFFFFF;
  --bg-chat-canvas: #EFEAE2;
  --bg-header: #FFFFFF;
  --bg-composer-bar: #FFFFFF;
  --bg-input: #FFFFFF;

  /* Bolhas de Mensagem */
  --bubble-incoming: #FFFFFF;
  --bubble-outgoing: #D9FDD3;
  --bubble-shadow: 0 1px 0.5px rgba(11, 20, 26, 0.13);

  /* Citações (Replies) */
  --quote-bg-incoming: rgba(0, 0, 0, 0.04);
  --quote-bg-outgoing: rgba(0, 0, 0, 0.05);

  /* Tipografia */
  --text-primary: #111B21;
  --text-secondary: #667781;
  --text-meta: #667781; /* Horários e subtítulos */

  /* Bordas e Divisores */
  --border-subtle: rgba(11, 20, 26, 0.08);

  /* Status e Acentos */
  --accent-read: #53BDEB;      /* Duplo check lido */
  --accent-delivered: #667781; /* Check entregue */
  --accent-primary: #00A884;   /* Ações primárias / foco */

  /* Paleta determinística para nomes de remetentes em grupo */
  --sender-1: #027EB5;
  --sender-2: #D85B2A;
  --sender-3: #8E44AD;
  --sender-4: #1F8A70;
  --sender-5: #C0392B;
}

.dark {
  --bg-app-shell: #111B21;
  --bg-chat-canvas: #0B141A;
  --bg-header: #202C33;
  --bg-composer-bar: #202C33;
  --bg-input: #2A3942;

  --bubble-incoming: #202C33;
  --bubble-outgoing: #005C4B;
  --bubble-shadow: 0 1px 0.5px rgba(0, 0, 0, 0.25);

  --quote-bg-incoming: rgba(0, 0, 0, 0.2);
  --quote-bg-outgoing: rgba(0, 0, 0, 0.2);

  --text-primary: #E9EDEF;
  --text-secondary: #8696A0;
  --text-meta: rgba(233, 237, 239, 0.6);

  --border-subtle: rgba(134, 150, 160, 0.15);
}

```

---

## 4. Tipografia e Escala

Use a pilha de fontes nativa do sistema operacional para renderização instantânea e familiaridade:
`font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;`

| Elemento | Tamanho | Peso | Line-Height | Cor |
| --- | --- | --- | --- | --- |
| Título do Header (Grupo/Contato) | `16px` | `500` (Medium) | `1.25` | `--text-primary` |
| Subtítulo do Header (Participantes/Status) | `13px` | `400` (Regular) | `1.2` | `--text-secondary` (truncado com `ellipsis`) |
| Nome do Remetente (dentro da bolha) | `12.8px` | `600` (SemiBold) | `1.3` | Cor determinística (`--sender-*`) |
| Corpo da Mensagem | `14.2px` | `400` (Regular) | `1.35` | `--text-primary` |
| Texto da Citação (Reply) | `13px` | `400` (Regular) | `1.3` | `--text-secondary` |
| Timestamp / Metadados | `11px` | `400` (Regular) | `1` | `--text-meta` |

---

## 5. Especificação dos Componentes

### 5.1. Cabeçalho do Chat (Header)

* **Altura fixa:** `59px` (`px-4`), fundo `--bg-header`, borda inferior `1px solid var(--border-subtle)`.
* **Esquerda:** Avatar circular `40px x 40px` + bloco de texto (Título + Subtítulo em 1 linha com `truncate`).
* **Direita:** Ícones monocromáticos minimalistas (`20px–22px`, stroke `1.75px`, cor `--text-primary` ou `--text-secondary`), espaçamento `gap-4`. Sem fundos coloridos nos botões; apenas hover circular sutil (`rgba(0,0,0,0.05)`).

### 5.2. Bolhas de Mensagem (Message Bubbles)

* **Largura máxima:** `max-w-[65%]` no desktop (`max-w-[82%]` no mobile).
* **Padding interno:** `6px 8px 8px 9px` (compacto).
* **Border-radius:** `8px`. Na **primeira mensagem de um bloco consecutivo**, o canto superior do lado do remetente recebe `0px` (efeito de cauda/ancoragem).
* **Agrupamento (Clustering):**
* Mensagens consecutivas do mesmo autor: `margin-top: 2px` (omite avatar e nome do remetente).
* Troca de autor: `margin-top: 12px` (exibe avatar `28px` à esquerda nas mensagens recebidas em grupo).


* **Timestamp e Status:** Posicionados no canto inferior direito **inline** com a última linha do texto (usando `float: right` ou `flex-wrap` com espaçador invisível) para não desperdiçar uma linha inteira vazia.

### 5.3. Bloco de Resposta (Quoted Reply)

* Renderizado no topo interno da bolha antes do texto principal.
* Fundo: `--quote-bg-incoming` ou `--quote-bg-outgoing`.
* Borda esquerda sólida de `4px` na cor do autor citado.
* `border-radius: 6px`, `padding: 6px 8px`, `margin-bottom: 4px`.
* Limitar o texto citado a no máximo 3 linhas (`line-clamp-3`).

### 5.4. Mídia (Imagens / Figurinhas)

* **Imagens:** Padding reduzido (`3px`) dentro da bolha, `border-radius: 6px`. Legenda (se houver) logo abaixo com o padding padrão.
* **Figurinhas/Stickers:** Sem fundo de bolha (`background: transparent`, `box-shadow: none`), com o timestamp em uma pequena pílula branca/translúcida no canto inferior direito.

### 5.5. Reações (Reactions)

* Pílula flutuante (`rounded-full`, altura `24px`, fundo `--bg-app-shell`, `box-shadow: var(--bubble-shadow)`) ancorada sobrepondo a borda inferior da bolha (`-mb-3`).

### 5.6. Barra de Composição (Composer)

* Altura mínima `62px`, fundo `--bg-composer-bar` (ou transparente sobre o canvas com barra flutuante estilo pílula).
* **Controles:** Botão de anexo (`+`) e seletor de emoji à esquerda; campo de texto expansível (`max-h-[120px]`, `rounded-full` ou `rounded-2xl`) no centro; botão de microfone/enviar à direita.
* **Botão Scroll-to-Bottom:** Círculo `40px x 40px` flutuante no canto inferior direito acima do composer, fundo `--bg-app-shell`, sombra sutil, visível apenas quando o usuário rolar para cima.

---

## 6. Checklist de Execução para o Agente (Antigravity / Neon)

Ao aplicar este design no repositório `pulso`:

1. **Auditoria Inicial:** Remova qualquer classe de gradiente (`bg-gradient-*`), `backdrop-blur`, sombras pesadas (`shadow-lg`, `shadow-xl`) e bordas excessivas (`rounded-3xl`) dos componentes de chat.
2. **Injeção de Tokens:** Configure as variáveis CSS da Seção 3 no arquivo de estilos global.
3. **Refatoração de Densidade:** Ajuste margens, paddings e tamanhos de fonte exatamente conforme as Seções 4 e 5.
4. **Verificação de Agrupamento:** Garanta que mensagens seguidas do mesmo usuário colapsem o espaçamento para `2px` e escondam o cabeçalho repetido do remetente.
5. **Preservação de Lógica:** Não altere hooks de estado, WebSockets, rotas ou contratos de API — atue estritamente na camada de apresentação e estrutura DOM dos componentes.

---

## 7. Padrões para Demais Telas (Sidebar, Auth, Configurações e Modais)

As telas fora da área de conversa devem manter a mesma disciplina utilitária: superfícies sólidas, alta densidade, zero gradientes decorativos e hierarquia clara por contraste e espaçamento.

### 7.1. Sidebar e Lista de Conversas
- **Fundo:** `--bg-app-shell` com borda direita `1px solid var(--border-subtle)`.
- **Barra de Busca:** Fundo neutro (`#F0F2F5` no light / `#202C33` no dark), `rounded-lg` (`8px`), altura `36px`, sem borda visível até o foco.
- **Itens da Lista:** Altura compacta (`68px–72px`), avatar `48px`, título `16px` (`font-normal` ou `font-medium`), prévia da mensagem `14px` em `--text-secondary` com `truncate`.
- **Estados:** Hover sutil (`rgba(0,0,0,0.04)` no light / `rgba(255,255,255,0.04)` no dark); item ativo com fundo sólido discreto (`#F0F2F5` no light / `#2A3942` no dark).
- **Badge de não lidas:** Pílula compacta em `--accent-primary` com texto branco `11px` (`font-semibold`).

### 7.2. Formulários, Inputs e Botões
- **Inputs:** Fundo `--bg-input`, borda `1px solid var(--border-subtle)`, `rounded-lg` (`8px`), altura `40px–44px`. No foco, borda `1px solid var(--accent-primary)` sem anéis neon (`ring` exagerado).
- **Botão Primário:** Fundo sólido `--accent-primary`, texto branco, `rounded-lg` (`8px`), `font-medium`, sem sombra ou gradiente. Hover apenas escurece levemente o tom (`brightness-95`).
- **Botão Secundário / Ghost:** Fundo transparente, borda `1px solid var(--border-subtle)` (ou sem borda para ações terciárias), texto `--text-primary`.
- **Ações Destrutivas:** Texto ou fundo vermelho sóbrio (`#EA0038` / `#DC2626`), sem brilho.

### 7.3. Modais, Drawers e Telas de Configuração
- **Overlay (Backdrop):** `rgba(11, 20, 26, 0.55)` sólido — **sem** `backdrop-blur`.
- **Container:** Fundo `--bg-app-shell`, `rounded-xl` (`12px`), sombra discreta (`0 12px 28px rgba(11, 20, 26, 0.18)`), sem bordas grossas.
- **Listas de Configuração:** Itens empilhados com `padding: 12px 16px` e divisores finos `1px solid var(--border-subtle)`, evitando transformar cada opção em um "card" separado com margem gigante.

### 7.4. Telas de Login, Onboarding e Estados Vazios (Empty States)
- **Fundo da Página:** Neutro sólido (`#F0F2F5` no light / `#0B141A` no dark). Proibido usar "blobs" coloridos, malhas de gradiente ou ilustrações 3D genéricas.
- **Card Central (Auth):** Largura máxima `400px`, fundo `--bg-app-shell`, borda `1px solid var(--border-subtle)`, `rounded-xl`, padding equilibrado (`24px–32px`).
- **Empty States & Loading:** Ícone monocromático discreto (`32px–40px`, cor `--text-secondary`), título curto e texto auxiliar de 1 linha. Loadings devem usar skeletons neutros simples ou spinner fino em `--accent-primary`.