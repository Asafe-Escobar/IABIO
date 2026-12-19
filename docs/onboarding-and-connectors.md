# Formulário do cérebro e conectores

Complementa `docs/agent-brain.md`. Pedido do dono do produto: **todo** tenant (clínica, empresa etc.) preenche um formulário para o cérebro entender o negócio, e a configuração tem os **conectores**: a IA usada (chave, modelos), as demais integrações e servidores **MCP**.

## 1. Formulário do cérebro (onboarding)

### Regras
- Obrigatório: o agente só pode ser ligado para um tenant depois que as seções obrigatórias estiverem preenchidas. Sem isso, a IA não responde leads (conversa fica com humano).
- O formulário é definido como dados (JSON versionado em `packages/shared`), não como telas fixas: uma parte comum a todos e blocos extras por segmento. O painel desenha o formulário a partir dessa definição.
- Pode salvar rascunho e voltar depois; cada envio gera uma versão (histórico, quem enviou, quando).
- Ao enviar: um job (Haiku, saída estruturada) transforma as respostas em `AgentProfile` (persona, critérios, regras) e em documentos de conhecimento. O que o gestor escreveu no formulário entra como **fato aprovado** (foi um humano que informou). O texto do gestor é dado, nunca instrução para o modelo.
- Uploads (tabela de preços, cardápio de serviços, PDF institucional) viram `knowledge_docs`.
- Reabrir o formulário e mudar algo gera nova versão do perfil e do conhecimento (sem apagar o histórico).

### Seções comuns (todos os segmentos)
1. **Empresa**: nome, segmento, cidade e unidades, endereço, site e redes, horário de atendimento, fuso.
2. **Oferta**: serviços ou produtos (nome, descrição, duração, preço ou faixa, e se o agente **pode** falar o preço: sim, só faixa, não), formas de pagamento, promoções vigentes com validade.
3. **Cliente ideal e qualificação**: perfil do cliente, critérios (orçamento, urgência, região, decisor e outros do segmento), o que desqualifica, nota mínima para passar ao humano.
4. **Atendimento**: objetivo da conversa (agendar avaliação, visita, ligação, venda), quem recebe o lead, horário dos atendentes, o que fazer fora do horário, agenda usada.
5. **Persona**: nome, tom (formal ou descontraído), tratamento (você, senhor/senhora), uso de emojis, 3 a 5 frases de exemplo no jeito da empresa, palavras proibidas.
6. **Regras e limites**: o que nunca dizer ou prometer, temas que vão direto para humano, política de cancelamento e reembolso.
7. **Perguntas frequentes e objeções**: pergunta e resposta; objeções comuns e como responder; diferenciais e concorrentes.
8. **Materiais**: arquivos e links.

### Blocos por segmento (começar por estes)
- **Clínica (médica, odontológica, estética)**: especialidades e profissionais, convênios aceitos e particular, procedimentos com preparo e contraindicações, avaliação gratuita ou paga, primeira consulta vs. retorno.
  - Limites obrigatórios no prompt: não dar diagnóstico, não indicar remédio ou dose, não prometer resultado (regras de publicidade dos conselhos profissionais), sintoma de urgência → orientar procurar pronto-socorro e passar para humano.
  - LGPD: dado de saúde é dado sensível. O agente só pergunta o mínimo para agendar; nada de histórico clínico detalhado pelo WhatsApp.
- **Imobiliária**: tipos de imóvel, regiões, faixa de valores, financiamento, aluguel ou venda, documentos.
- **Educação/cursos**: cursos, modalidade, turmas e datas, bolsas e descontos, pré-requisitos.
- **Serviços e varejo (genérico)**: só as seções comuns.

## 2. Configuração e conectores

### Regras de segurança (valem para todos os conectores)
- Credenciais guardadas criptografadas (AES-256-GCM) com chave própria `INTEGRATIONS_ENCRYPTION_KEY` (env), nunca em texto puro, nunca em log.
- A API **nunca devolve** o segredo: só os últimos 4 caracteres e quando foi alterado.
- Botão **Testar conexão** para cada conector (resultado gravado: ok, erro, quando).
- Só `admin` mexe em conectores; toda alteração vai para `access_logs`.

### Conectores
| Grupo | Conector | Campos | Observação |
|---|---|---|---|
| IA | Provedor | `openai` (padrão) ou `anthropic` | Decisão do dono (2026-12): OpenAI padrão, Claude como opção. Sem escolha, vale o env `AI_PROVIDER`. |
| IA | OpenAI | origem da chave (plataforma ou chave própria), chave, modelo principal (padrão `gpt-5.5`), modelo rápido (padrão `gpt-5.4-mini`), esforço (padrão `low`) | Teste: chamada mínima ao modelo rápido. |
| IA | Anthropic (Claude) | origem da chave, chave, modelo principal (padrão `claude-sonnet-5-5`), modelo rápido (padrão `claude-haiku-5-5`), esforço | Opcional. Teste: chamada mínima ao modelo rápido. |
| IA | Limite de gasto | limite mensal em USD (vale para o provedor escolhido) | Acima do limite a IA para e a conversa vai para humano. |
| IA | Embeddings | OpenAI `text-embedding-3-small`, 1024 dimensões (chave OpenAI do tenant ou da plataforma) | Um único modelo para API e worker (`EMBEDDING_MODEL_ID` do `agent-core`), gravado no índice; trocar de modelo exige reindexar. A Voyage não é mais usada. |
| IA | Transcrição de áudio | provedor (Deepgram ou Whisper), chave, idioma `pt-BR` | |
| Canais | WhatsApp (gateway próprio) | instâncias, status, pareamento | Vem com o gateway; aqui só a tela. |
| Anúncios | Meta | app secret, verify token, page tokens, pixel/dataset e token da Conversions API | Substitui as variáveis de ambiente por tenant. |
| Anúncios | Google Ads | chave do lead form, credenciais OAuth para conversões offline | |
| Agenda | Google Calendar | OAuth, agenda usada, duração padrão | Para `get_availability` e `book_meeting`. |
| Ferramentas | Servidores MCP | ver abaixo | |

### Servidores MCP
Permitem ligar o agente a sistemas do cliente (agenda da clínica, ERP, CRM próprio, catálogo) sem programar uma ferramenta nova.

- Uso pelo **conector MCP do provedor**: ferramenta remota `mcp` da Responses API (OpenAI) ou conector MCP da API do Claude (Anthropic), sempre só com as ferramentas ligadas e sem etapa de aprovação. O servidor precisa ser HTTPS público, porque quem se conecta é a API do provedor.
- Cadastro: nome, URL, token de acesso (criptografado), descrição de quando usar.
- **Descobrir ferramentas**: a API lista as ferramentas do servidor; o admin liga cada uma individualmente. Todas começam **desligadas**.
- Cada ferramenta tem um modo: `leitura` (consultar horário, preço, status) ou `ação` (agendar, cancelar, criar pedido). Ferramentas de ação ficam desligadas por padrão e, quando ligadas, o revisor confere a chamada antes de confirmar ao lead.
- Limites do turno continuam (8 chamadas por turno). O conteúdo que volta do MCP é dado, nunca instrução (proteção contra injeção de prompt).
- Cada chamada MCP fica em `agent_runs.tool_calls` (servidor, ferramenta, entrada resumida, resultado, latência).

## 3. Divisão

- **Forja** (`packages/db`, `packages/shared`): definição versionada do formulário (comum + segmentos), tabelas `onboarding_submissions` (rascunho/enviado, versões), `tenant_integrations` (tipo, credencial criptografada, status do teste, metadados), `mcp_servers` e `mcp_server_tools` (ligada/desligada, modo leitura/ação), utilitário de criptografia.
- **Ponte** (`apps/api`): rotas do formulário (definição, rascunho, enviar, histórico), bloqueio de ligar o agente sem formulário, conectores (CRUD com segredo mascarado, testar conexão), MCP (cadastrar, descobrir ferramentas, ligar/desligar, modo), OpenAPI e contracts atualizados.
- **Sinapse** (`agent-core`, `agent-worker`): job que transforma o formulário em perfil e conhecimento; usar a configuração de IA do tenant (chave, modelos, esforço, limite de gasto); conector MCP no turno só com ferramentas ligadas; teste de conexão da Anthropic.
- **Vitral** (painel): assistente do formulário em etapas (gerado a partir da definição, com rascunho e barra de progresso) e tela de Configuração > Conectores (cartões por conector, status, testar, MCP com lista de ferramentas e chaves liga/desliga).
- **Lince**: segredo nunca sai pela API nem por log; criptografia; ferramentas MCP desligadas por padrão; agente não liga sem formulário; limites de clínica no prompt.
