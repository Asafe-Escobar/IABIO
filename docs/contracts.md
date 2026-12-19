# Contratos entre serviços (pendentes para gateway e agent-worker)

Levantados pelo Ponte e pelo Lince ao entregar `apps/api`. Quem construir `apps/gateway`
e `apps/agent-worker` deve seguir estes pontos.

## Gateway
- Consumir jobs `outbound.text` na fila `outbound-<instanceId>` (payload `OutboundText` + `messageId`).
  A API nunca envia mensagem direto; só enfileira aqui.
- Mensagens recebidas: chamar `POST /internal/inbound-messages` (token `INTERNAL_API_TOKEN`).
- Ler o código de rastreio do `wa.me` (Google landing) na primeira mensagem e ligar à `tracking_codes`.
  Hoje ninguém lê esse código.
- Antes de enviar: checar etapa terminal (`LOST`/`DISQUALIFIED`) e opt-out. A API não fecha a conversa
  nem cancela follow-ups ao mudar para etapa terminal.

## Agent-worker / workers
- Worker de conversões deduplica por `(opportunity, event, platform)`.
- Fila `knowledge` (job `knowledge.doc_changed`) precisa entrar em `QUEUES` de `@crm/shared`.
- Follow-ups: não agendar nem enviar para etapa terminal nem para conversa com humano.

## Captação
- Consentimento de formulário (`consent_contact`) só quando o formulário tiver campo explícito de consentimento.

## Schema pronto (Forja), integração na API em andamento (Ponte)
- `outbox_events`: publicar eventos pela outbox (hoje é após o commit; se o Redis falhar, o evento se perde).
- `lead_touches`: registrar 2º lead numa oportunidade aberta.
- `access_logs` (tabela genérica): log de acesso LGPD no banco (hoje só no log pino).
