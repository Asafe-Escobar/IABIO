# Contratos entre serviços (pendentes para gateway e agent-worker)

Levantados pelo Ponte e pelo Lince ao entregar `apps/api`. Quem construir `apps/gateway`
e `apps/agent-worker` deve seguir estes pontos.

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
