# Separação: CRM × Gateway WhatsApp

Decisão do dono do produto (2026-12-19): o gateway WhatsApp sai do repositório do CRM.

| | CRM (repo IABIO) | Gateway (repo api-wpp (github.com/Asafe-Escobar/api-wpp)) |
|---|---|---|
| Conteúdo | api, agent-core, agent-worker, db, shared | gateway + whatsapp-provider (Baileys) |
| Banco | Postgres do CRM | Postgres **próprio** |
| Redis | do CRM | **próprio** |
| Hospedagem | qualquer servidor | VPS com IP fixo brasileiro (seção 3.4) |

## O que cada lado possui
- **Gateway** (dono único): instâncias/números, sessões cifradas, eventos e métricas do Number Guard, fila de saída, rampa, horário permitido, digitação/atrasos, lista de bloqueio (opt-out) por número. Aplica **todas** as regras de envio da seção 3; o CRM não consegue furá-las.
- **CRM**: contatos, conversas, mensagens, oportunidades, agente de IA, follow-ups (decide *quando* tentar; o gateway decide *se e como* envia).
- O CRM guarda só `instance_id` como referência externa (sem FK) e um cache de status para a tela.

## Contrato (HTTP, token por serviço, só rede privada ou TLS)

### CRM → Gateway
- `POST /v1/messages` — `{ instanceId?, tenantId, toPhone, text | media, kind: reply|followup|human, crmMessageId, contact: { optedOut, consentContact, hasReplied } }` → `202 { jobId }` ou `409` com o motivo (opt-out, fora do horário, rampa cheia, instância pausada). Sem `instanceId`, o gateway escolhe o número pelo limite de 60%.
- `GET /v1/instances`, `GET /v1/instances/:id` (status, rampa, contadores 24 h, sinais).
- `POST /v1/instances`, `POST /v1/instances/:id/pair` (admin), `/pause`, `/resume`.
- `GET /v1/instances/:id/health-events?since=`.
- `POST /v1/contacts/opt-out` — `{ tenantId, phone }` (bloqueio imediato e permanente).

### Gateway → CRM (webhooks assinados com HMAC-SHA256 no corpo, com retentativa e idempotência por `eventId`)
- `message.received` (InboundMessage da seção 5.1) → `POST /internal/gateway/events`.
- `message.status` (enviado, entregue, lido, falhou) com `crmMessageId`.
- `instance.updated` (status, rampa, QR/pareamento só para a tela admin).
- `guard.event` (ação do Number Guard).
- `contact.opted_out` (opt-out detectado na entrada).

## Contratos compartilhados
Pacote pequeno de tipos e schemas Zod do contrato acima, versionado (`@iabio/gateway-contract`), copiado/publicado nos dois repos. As regras da seção 3 (`rules/`) passam a morar no gateway; o CRM não precisa delas.

## Mudanças
- **Gateway (Forja)**: novo repo local `~/iabio-whatsapp` a partir de `feat/gateway`; schema próprio (instâncias, sessões, eventos, opt-out, idempotência de webhooks); API e webhooks acima; testes com provider mock.
- **CRM (Ponte + Forja)**: branch `refactor/gateway-split`; migration que remove `whatsapp_sessions` e `instance_health_events` e troca `whatsapp_instances` por cache leve; cliente HTTP do gateway; `/internal/gateway/events` com HMAC; tela Números lê do gateway; envio passa a ser `POST /v1/messages` do gateway (não mais fila Redis compartilhada).
- **Sinapse**: nada muda no agente (continua enviando pela API do CRM).
- PR #3 (gateway dentro do IABIO) será fechado.
