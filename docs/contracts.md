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
| `conversation.updated` | tenant | `Conversation` | nova mensagem recebida, takeover/devolução/encerramento, handoff |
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

## Entrega de eventos (vale para todos os consumidores)
- Eventos de mudança de estado (`opportunity.stage_changed`, `handoff.created`, `outbound.text` do
  painel, `knowledge.doc_changed`) saem da `outbox_events`: gravados na mesma transação da mudança e
  publicados no BullMQ por um relay. Entrega **pelo menos uma vez**: todo job tem `jobId` determinístico,
  mas o consumidor deve ser idempotente.
- Com o Redis fora, a mudança é gravada e o evento sai depois (o relay tenta a cada
  `OUTBOX_RELAY_INTERVAL_MS`). Mensagem humana fica `queued` até sair.
- Aceitar um handoff que leva a oportunidade para `WITH_HUMAN` também gera `opportunity.stage_changed`.

## Gateway
- Consumir jobs `outbound.text` na fila `outbound-<instanceId>` (payload `OutboundText` + `messageId`).
  A API nunca envia mensagem direto; só enfileira aqui.
- Mensagens recebidas: chamar `POST /internal/inbound-messages` (token `INTERNAL_API_TOKEN`).
  Reentrega do mesmo `messageId` (wa_message_id) é segura: a API devolve a mensagem já gravada
  (`created: false`), mesmo que a conversa tenha sido encerrada.
- Mandar `adContext` só quando a mensagem trouxer referral de anúncio: numa oportunidade aberta
  ele vira um `lead_touch` (mensagem orgânica não registra nada).
- Ler o código de rastreio do `wa.me` (Google landing) na primeira mensagem e ligar à `tracking_codes`.
  Hoje ninguém lê esse código.
- Antes de enviar: checar etapa terminal (`LOST`/`DISQUALIFIED`) e opt-out. A API não fecha a conversa
  nem cancela follow-ups ao mudar para etapa terminal.
- `/internal` pode ter allowlist de rede (`INTERNAL_ALLOWED_CIDRS`), checada contra o IP do socket
  (nunca X-Forwarded-For): liste o endereço do proxy/sidecar se houver um na frente.

## Agent-worker / workers
- `POST /internal/messages` com `author: "ai"` responde **409** se a conversa não estiver com a IA
  (houve handoff/takeover): parar o turno e não enviar.
- Worker de conversões deduplica por `(opportunity, event, platform)`.
- Fila `knowledge` (job `knowledge.doc_changed`) precisa entrar em `QUEUES` de `@crm/shared`
  (hoje a constante fica em `apps/api/src/services/knowledge.ts`).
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
