# Plano de trabalho — Fase API (apps/api + packages/db + packages/shared)

Decisões provisórias (perguntas em aberto da seção 15 ainda sem resposta):
- Multi-tenant no schema (tenant_id em tudo), mas operação inicial com 1 tenant via seed.
- Critérios de qualificação genéricos e configuráveis em `tenants.agent_config` (orçamento, prazo, necessidade, decisor).
- Sem Google Calendar na Fase 1.
- Dev local sem Docker: Postgres 17 + pgvector e Redis instalados via Homebrew. `infra/docker-compose.yml` existe para produção/CI.
- Node 22 em /opt/homebrew/opt/node@22/bin (keg-only: exporte PATH antes de usar node/pnpm).

Divisão de pastas (cada agente só edita a sua):
- packages/shared, packages/db  → Forja
- apps/api                       → Ponte
- testes adicionais e revisão   → Lince (não reescreve código dos outros; aponta e, se pedido, corrige)
