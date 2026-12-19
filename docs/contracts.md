# Contratos entre serviços (pendentes para gateway e agent-worker)

Levantados pelo Ponte e pelo Lince ao entregar `apps/api`. Quem construir `apps/gateway`
e `apps/agent-worker` deve seguir estes pontos.

## Painel (frontend): REST e tempo real
- Tipos REST: `apps/api/openapi.json` (OpenAPI 3.1, só `/v1` e `/health`), gerado por
  `pnpm --filter @crm/api openapi:export` sem Postgres/Redis. Um teste falha se o arquivo commitado
  estiver desatualizado. Erros sempre no formato `ErrorResponse` (`{ error: { code, message, details?, requestId } }`).
- Auth: `POST /v1/auth/login` `{ email, password }` → `{ accessToken, tokenType: "Bearer", user }`.
  JWT HS256 com `sub` (usuário), `tid` (tenant), `role` (`admin|manager|agent`) e `exp`
  (`JWT_EXPIRES_IN`, padrão 12 h). Não há refresh token: ao receber 401 (ou `session.expired`
  no socket), fazer login de novo. Enviar `Authorization: Bearer <token>`. Papel e status do
  usuário são relidos do banco a cada requisição: desativar ou trocar o papel vale na hora.
  Login tem limite de tentativas (429 com `RATE_LIMITED`).
- Socket.IO: path `/socket.io`, `io(API_URL, { auth: { token } })` (com ou sem prefixo `Bearer `).
  Handshake inválido → `connect_error` com `message` `UNAUTHORIZED` (ou `UNAVAILABLE` se o banco
  falhar). O servidor coloca o socket nas salas `tenant:<tenantId>` e `user:<userId>`; o cliente
  não entra em salas. O socket é derrubado quando o token expira (antes recebe `session.expired`)
  e quando o usuário é desativado ou muda de papel; reconectar com um token novo.

| Evento | Sala | Payload (schema do OpenAPI) | Quando |
| --- | --- | --- | --- |
| `contact.updated` | tenant | `Contact` | lead novo/atualizado, edição no painel |
| `opportunity.updated` | tenant | `Opportunity` | criação, troca de etapa, dono, score, aceite de handoff |
| `qualification.updated` | tenant | `Qualification` | IA ou painel grava um campo |
| `conversation.updated` | tenant | `Conversation` | nova mensagem recebida, resposta da IA (turno), takeover/devolução/encerramento, handoff |
| `message.created` | tenant | `Message` | mensagem recebida, resposta da IA, mensagem do atendente |
| `message.updated` | tenant | `Message` | status de entrega (`sent`, `delivered`, `read`, `failed`, `blocked`) |
| `handoff.created` | tenant | `Handoff` | IA pede um humano |
| `handoff.accepted` | tenant | `Handoff` | atendente aceita |
| `instance.updated` | tenant | `{ id, status, label?, phone?, qr? }` (`status` = `DISCONNECTED`, `PAIRING`, `CONNECTED`, `PAUSED` ou `BLOCKED_OR_LOGGED_OUT`) | número conectado/pausado/caído; `qr` durante o pareamento |
| `session.expired` | só o socket | `{}` | token expirou; o socket cai logo em seguida |

O gateway publica `instance.updated` via `POST /internal/realtime`; payload fora desse formato é recusado (400).
Datas chegam como string ISO 8601 (mesmo formato do REST). Os payloads passam pelo mesmo schema
do REST antes de sair, então colunas internas (ex.: `messages.raw`) nunca chegam ao navegador.
Eventos são avisos: depois de reconectar, recarregue as listas pelo REST (não há replay).

### Inbox
- `GET /v1/conversations` devolve `ConversationListItem`: a conversa + `contact { id, name, phoneE164, optedOut }`
  + `lastMessage` (ou `null`), ordenada pela atividade mais recente (entrada ou saída). `q` busca por nome
  ou dígitos do telefone. A lista não grava `access_logs`; abrir a conversa ou as mensagens grava `view`.

### Telas (design em crm-whatsapp-web/docs/design)
- Inbox: `GET /v1/conversations?view=waiting|mine` (item com `source` e `waitingHuman`), `GET /v1/conversations/counts`.
- Pipeline: `GET /v1/opportunities` traz `contact`, `owner`, `attribution { source, campaign, adHeadline }`, `summary`;
  filtro `campaign`. `GET /v1/opportunities/stats`: leads hoje, qualificados pela IA e %, mediana da 1ª resposta,
  aguardando atendente e desde quando.
- Agente: critérios com peso no perfil (`PUT /v1/brain/profile`); score mínimo em `PUT /v1/settings/ai { handoffThreshold }`;
  "Testar com 10%": `GET/PUT/DELETE /v1/brain/profile/canary` (ativar a versão encerra o teste).
- Números: `GET /v1/instances` (rampa via `getRampLimits`, `healthStatus`, novas conversas hoje/teto, % sem resposta
  e opt-out 24 h, totais e tabela da rampa), `GET /v1/instances/events`, `POST /v1/instances/{id}/pause|resume` (admin).

### Cérebro do agente (admin e gestor)
- Perfil e persona: `GET/PUT /v1/brain/profile` (cada `PUT` cria a versão n+1 ativa),
  `GET /v1/brain/profile/versions`, `POST /v1/brain/profile/versions/{version}/activate` (voltar versão).
- Aprendizado: `GET/PUT /v1/brain/learning` (`mode`: `manual` ou `auto`).
- Entradas: `GET /v1/brain/entries?type&status&source&q`, `POST .../{id}/approve`, `.../reject`, `.../retire`
  e `.../answer` (só lacuna: vira fato aprovado + documento de conhecimento; lacuna nunca é "aprovada").
  Fato e lacuna só com humano (o banco também recusa).
- Versões: cada aprovação/aposentadoria gera a versão n+1. A primeira entra ativa; as seguintes em
  `canary` (percentual `promptRolloutPercent`, padrão 10%). `GET /v1/brain/versions`,
  `POST /v1/brain/versions/{version}/promote` e `.../discard`.
- Descartar um canary aposenta (`retired_reason = 'canary discarded'`) as entradas de playbook que só ele trazia
  (fatos aprovados no meio tempo ficam).
  Aposentar uma entrada tira do playbook da versão ativa na hora.
- Decisão: só o playbook passa pelo canary. Fatos (aprovados por humano) e exemplos entram na busca
  assim que aprovados (`status = approved`), sem versão.
- Memória do lead na ficha: `GET /v1/contacts/{id}/memories` (qualquer atendente);
  `PUT/DELETE /v1/contacts/{id}/memories/{key}` (gestor; o extrator nunca sobrescreve o que um humano escreveu).

### Formulário do cérebro, IA e conectores
- Formulário (admin/gestor): `GET /v1/onboarding/form?segment`, `GET /v1/onboarding` (rascunho, último envio,
  progresso, `missing`), `PUT /v1/onboarding/draft`, `POST /v1/onboarding/submit` (400 com `details` do que falta),
  `GET /v1/onboarding/submissions[/{version}]`. Envio publica `onboarding.submitted` (fila `onboarding`, outbox).
- IA: `GET/PUT /v1/settings/ai` (`PUT` só admin). Ligar sem formulário enviado → 409. Com a IA desligada a API
  não publica `message.received` e `POST /internal/conversations/{id}/replies` responde 409.
- Conectores (só admin, tudo em `access_logs`): `GET /v1/integrations`, `PUT/DELETE /v1/integrations/{provider}`,
  `POST .../{provider}/test`. Segredo entra e nunca sai: a resposta traz `secrets[{ key, set, last4, updatedAt }]`.
- MCP (só admin): `GET/POST /v1/mcp-servers`, `PATCH/DELETE /v1/mcp-servers/{id}`, `POST .../{id}/test`,
  `POST .../{id}/discover`, `PATCH .../{id}/tools/{toolId}` (`enabled`, `mode` read|action). Ferramentas nascem
  desligadas em `action`; descrição/schema alterados desligam de novo; trocar a URL desliga todas. Teste e
  descoberta resolvem o DNS e recusam IP não público, sem seguir redirect.

## Entrega de eventos (vale para todos os consumidores)
- Eventos de mudança de estado (`opportunity.stage_changed`, `handoff.created`, `outbound.text` do
  painel, `knowledge.doc_changed`) saem da `outbox_events`: gravados na mesma transação da mudança e
  publicados no BullMQ por um relay. Entrega **pelo menos uma vez**: todo job tem `jobId` determinístico,
  mas o consumidor deve ser idempotente.
- Com o Redis fora, a mudança é gravada e o evento sai depois (o relay tenta a cada
  `OUTBOX_RELAY_INTERVAL_MS`). Mensagem humana fica `queued` até sair.
- Aceitar um handoff que leva a oportunidade para `WITH_HUMAN` também gera `opportunity.stage_changed`.

## Gateway (serviço separado, docs/gateway-split.md)
Contrato: `@iabio/gateway-contract` 1.0.0, copiado em `apps/api/src/gateway/contract/` (iabio-whatsapp 1a66fcb).
- CRM → gateway (Bearer `GATEWAY_API_TOKEN`, `GATEWAY_URL`): envios saem pelo outbox (fila `gateway.send`) e o relay faz
  `POST /v1/messages`; 5xx/rede = retentativa com backoff. 409 temporário (outside_hours, ramp_full,
  instance_paused, instance_unavailable): mensagem segue `queued` e o outbox tenta de novo em `retryAt` (ou 5 min),
  via `payload.notBefore`; 409 final: `blocked` + `message.updated`. Motivo em `raw.gatewayRejection {reason, retryAt?}`. Opt-out decidido no CRM vai por `POST /v1/contacts/opt-out` (fila `gateway.opt-out`).
  A tela Números lê `GET /v1/instances` e `/health-events` (cache de 15 s, cópia antiga se o gateway cair).
- Gateway → CRM: `POST /internal/gateway/events`, header `x-gateway-signature: t=<unix>,v1=<hmac>` com
  `GATEWAY_WEBHOOK_SECRET` (tolerância 300 s), allowlist `INTERNAL_ALLOWED_CIDRS`, idempotente por `eventId`
  (`gateway_webhook_events`). Tipos: message.received, message.status, instance.updated, guard.event, contact.opted_out.
- Removidas: `/internal/inbound-messages` e `PATCH /internal/messages/:id/delivery`.

## Agent-worker / workers
- Gatilho: a API publica `message.received` (fila `inbound-messages`, via outbox, jobId `msg__<tenantId>__<waId>`)
  para mensagem nova de conversa com a IA e lead sem opt-out; `message.raw` vai `null`.
- Rotas do turno (todas com `tenantId`, token interno):
  - `GET /internal/conversations/{id}/context?tenantId=`: formato validado pelo agent-worker
    (`packages/agent-core/src/ports.ts`, `conversationContextSchema`): `tenant` (fuso, `handoffThreshold`,
    `promptRolloutPercent`, `profile` ativo e `profileVersion`), `brain` (versão do canary ou ativa, estável por
    conversa, + playbook), `contact` sem telefone/e-mail + memórias, `opportunity` (atribuição resumida,
    qualificações, `missingFields`), `conversation` (`summary`, cursor, `aiTurns`, `unsummarizedCount`),
    até 20 mensagens após o resumo em ordem crescente (com `waMessageId`), `latestInboundMessageId`
    (debounce) e `signals` (`firstMessage`, `daysSinceLastInbound`, `outsideBusinessHours`).
  - `POST /internal/knowledge/search` `{ embedding[1024], limit<=10 }` → `{ items: [{ kind: chunk|fact, id, docId, title, content, similarity }] }`.
  - `POST /internal/brain/examples/search` `{ embedding, limit<=5 }` → `{ items: [{ id, content, outcome, similarity }] }`.
  - `POST /internal/agent-runs` → `{ id }` (status `error` exige `error`; `triggerMessageId` precisa ser desta conversa).
  - `PUT /internal/contacts/{id}/memories` `{ memories: [{ key, value, confidence, sourceMessageId? }] }` → lista atualizada.
  - `PATCH /internal/conversations/{id}/summary` `{ summary, summarizedUntilMessageId }` (mensagem desta conversa).
  - `POST /internal/conversations/{id}/replies` `{ messages[1..3], dedupeKey, agentRunId?, triggerMessageId? }`
    → `{ messageIds, created }`: grava `queued`, enfileira no gateway via outbox, conta 1 turno; mesmo
    `dedupeKey` devolve as mesmas mensagens. 409 sem IA ou com 40 turnos (faça o handoff), 422 opt-out.
- `GET /internal/tenants/{tenantId}/agent-settings`: IA do tenant com credenciais **decifradas** (`no-store`; não logar):
  `aiEnabled`, `anthropic` (chave só se `own`, gasto do mês no fuso do tenant), `voyage`, servidores MCP ligados
  com as ferramentas ligadas.
- `GET /internal/onboarding/submissions/{id}?tenantId=` e `POST .../{id}/apply` (perfil n+1, fatos/playbook
  aprovados por quem enviou, versão do cérebro ativa, aposenta os do envio anterior; idempotente).
- Mineração diária: `GET /internal/learning/tenants` (IA ligada), `GET /internal/learning/conversations?tenantId&day`
  (até 50, anonimizadas, `outcome`, `positiveRate`), `POST /internal/brain/entries/similar`, `POST /internal/brain/entries`
  (proposed; exemplo ligado só ativa na aprovação), `POST /internal/brain/entries/{id}/evidence` (`approve` só
  playbook/example em modo `auto`).
- `POST /internal/messages` com `author: "ai"` responde **409** se a conversa não estiver com a IA
  (houve handoff/takeover): parar o turno e não enviar.
- Worker de conversões deduplica por `(opportunity, event, platform)`.
- Follow-ups: não agendar nem enviar para etapa terminal nem para conversa com humano.

## Captação
- Google Ads: cada tenant tem a própria chave (`google_key`), derivada de `GOOGLE_LEADFORM_KEY`;
  o admin a lê em `GET /v1/integrations/google-lead-form`. Leads de teste (`is_test`) são ignorados.
- Meta: em produção, com `META_APP_SECRET`, é obrigatório `META_PAGE_TENANTS` ou `DEFAULT_TENANT_ID`.

## LGPD
- `access_logs` registra `view` (conversa, mensagens, contato), `takeover`, `send_message` e `delete`
  (contato, documento). Ainda não existe rota de exportação: quando existir, registrar `export`.
- `PII_HASH_PEPPER` (>= 32 caracteres) é obrigatório para subir a API.

## Pendências da revisão final (Lince, não bloqueiam o PR #1)
- Gateway/workers: jobs publicados no Redis carregam telefone e texto; usar `removeOnComplete`/`removeOnFail` com retenção curta (LGPD), porque a exclusão do titular não alcança jobs já publicados.
- Outbox: eventos mortos (20 tentativas) nunca são podados; falta alerta no painel e rotina de limpeza.
- Relay da outbox segura a transação durante o publish (até 5 s por linha). Aceitável no MVP; rever se o volume crescer.
- LGPD: ainda não há rota de exportação de dados do titular (o `access_logs` já aceita a ação `export`, mas nada a usa).
