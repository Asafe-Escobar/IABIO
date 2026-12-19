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

## Git e GitHub
- Remoto: https://github.com/Asafe-Escobar/IABIO (público). Nunca commitar nem dar push direto na `main`.
- Cada bloco de trabalho fica numa branch própria (`feat/...`, `fix/...`, `chore/...`) e entra na `main` por pull request.
- Branch atual da fase API: `feat/backend-api` (PR em rascunho). Os agentes commitam nela; o orquestrador faz o push e cuida do PR.
- Nunca `git checkout`/`git switch` de branch na pasta compartilhada sem combinar com o orquestrador: os três agentes usam o mesmo checkout.
- Nada de segredos no repositório (o repo é público): só `.env.example` com valores de exemplo.
