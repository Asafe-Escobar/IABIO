# Checklist de revisão do backend

Escopo: `packages/db`, `packages/shared`, `apps/api`. Base: `AGENTS.md` (vence em conflito) e `TEAM.md`.
Revisor: Lince. Cada item reprovado vira apontamento `arquivo:linha` + correção sugerida ao autor
(Forja → db/shared, Ponte → api). Testes adicionais do revisor ficam em `*.review.test.ts` no pacote revisado.

Legenda: **[B]** bloqueante (não aprova sem corrigir) · **[M]** importante · **[m]** menor.

---

## 0. Gate automático (rodar em toda revisão)

- [ ] **[B]** `pnpm -r typecheck` passa sem erros.
- [ ] **[B]** `pnpm -r test` passa (unitários; integração pode ser pulada se Postgres/Redis indisponíveis, mas isso deve ser explícito no skip e reportado).
- [ ] **[B]** Nenhum `.env`, sessão, chave ou dump commitado (`git log -p` / `git show --stat` dos commits revisados).
- [ ] **[M]** Commits pequenos, conventional commits em inglês, só com arquivos da pasta do autor.

## 1. TypeScript strict e qualidade de tipos

- [ ] **[B]** Cada pacote estende `tsconfig.base.json` sem relaxar `strict` / `noUncheckedIndexedAccess`.
- [ ] **[M]** Sem `any` explícito; `unknown` + validação (Zod) na fronteira. `as` só com justificativa; sem `@ts-ignore` / `@ts-expect-error` sem comentário.
- [ ] **[M]** Sem non-null assertion (`!`) para esconder `undefined` de índices de array/record.
- [ ] **[M]** Tipos de domínio vêm de `packages/shared` (ou inferidos do schema Drizzle), não duplicados na API.
- [ ] **[m]** Enums do spec batem exatamente: `InstanceStatus` (`DISCONNECTED|PAIRING|CONNECTED|PAUSED|BLOCKED_OR_LOGGED_OUT`), `stage` (`NEW, AI_ENGAGED, QUALIFIED, WITH_HUMAN, PROPOSAL_OR_SCHEDULED, WON, LOST, DISQUALIFIED, NURTURE`), `role` (`admin|manager|agent`), `owner_type` (`ai|human`), `conversations.status` (`ai|human|closed`), `messages.author` (`lead|ai|human`).

## 2. Schema e banco (`packages/db`)

- [ ] **[B]** Toda tabela tem `id uuid`, `tenant_id uuid NOT NULL` (FK para `tenants`, exceto a própria `tenants`), `created_at`, `updated_at` (§8).
- [ ] **[B]** `contacts.phone_e164` único **por tenant**: `UNIQUE (tenant_id, phone_e164)` — não único global.
- [ ] **[M]** Todas as tabelas da §8 existem com os campos principais (inclui `whatsapp_sessions.encrypted_creds/encrypted_keys`, `instance_health_events`, `attributions`, `agent_runs`, `conversion_events`, `knowledge_chunks.embedding vector`).
- [ ] **[M]** Índices compostos começando por `tenant_id` nas consultas quentes (contacts por telefone, conversations por contato, messages por conversa, opportunities por stage).
- [ ] **[M]** FKs entre filhos e pais coerentes com o tenant (ex.: não dá para ligar `opportunity` do tenant A a `contact` do tenant B — FK composta `(tenant_id, id)` ou checagem na camada de repositório + teste).
- [ ] **[M]** `LOST` / `DISQUALIFIED` exigem `lost_reason` (CHECK constraint ou validação central testada).
- [ ] **[M]** `opted_out` default `false`, `consent_contact` default `false`; `opted_out_at` preenchido quando vira `true`.
- [ ] **[M]** Migrations geradas e versionadas (não só `push`); extensão `vector` criada em migration.
- [ ] **[M]** Seed cria 1 tenant e é idempotente; sem dados pessoais reais.
- [ ] **[m]** `updated_at` atualizado automaticamente (trigger ou `$onUpdate`).

## 3. Isolamento multi-tenant (crítico)

- [ ] **[B]** **Nenhuma query** (select/update/delete/insert) sem `tenant_id` — procurar por `db.select`, `db.update`, `db.delete`, `.where(` e `sql\`` e conferir cada um.
- [ ] **[B]** `tenant_id` vem do contexto autenticado (JWT / token interno), **nunca** do body/query/params do cliente.
- [ ] **[B]** Buscar recurso por `id` sempre com `AND tenant_id = ?`; recurso de outro tenant retorna 404 (não 403, para não vazar existência).
- [ ] **[B]** Updates/deletes por id filtram tenant (senão tenant A altera dado de B).
- [ ] **[M]** Preferir helper/repositório que exige `tenantId` como parâmetro obrigatório (tipo, não convenção).
- [ ] **[M]** Webhooks (sem JWT) resolvem o tenant de forma determinística (por rota/ID de página/form mapeado), não por campo livre do payload.
- [ ] **[M]** Teste de revisão: dois tenants, mesmo telefone → dois contatos distintos; leitura cruzada retorna vazio/404.

## 4. Webhooks e assinaturas (`apps/api`, §6)

- [ ] **[B]** Meta `leadgen`: valida `X-Hub-Signature-256` = `sha256=` + HMAC-SHA256(`META_APP_SECRET`, **corpo bruto**). Precisa do raw body (não o JSON re-serializado).
- [ ] **[B]** Comparação em tempo constante (`crypto.timingSafeEqual`) e com checagem de tamanho antes (senão lança exceção).
- [ ] **[B]** Assinatura ausente/malformada/errada → 401/403, sem processar e sem enfileirar.
- [ ] **[B]** Segredo vazio/indefinido → recusa (fail closed), nunca aceita tudo.
- [ ] **[M]** Verificação `GET` do Meta (`hub.mode=subscribe`, `hub.verify_token` == `META_VERIFY_TOKEN`) devolve `hub.challenge` em texto puro; token errado → 403.
- [ ] **[B]** Google lead form: valida a chave (`google_key` do payload vs `GOOGLE_LEADFORM_KEY`) em tempo constante; inválida → 401/403.
- [ ] **[M]** Webhook responde em < 2 s: só valida, persiste o mínimo/enfileira e retorna 200; processamento pesado vai para BullMQ.
- [ ] **[M]** Idempotência: o mesmo `leadgen_id` / `lead_id` entregue duas vezes não cria dois leads (jobId determinístico ou unique).
- [ ] **[M]** Payload validado com Zod; erro de validação não derruba o servidor nem vaza stack.

## 5. Captação, telefone e atribuição (§6)

- [ ] **[B]** Telefone normalizado para E.164 antes de qualquer gravação/deduplicação; testes cobrem formatos BR (`(11) 98765-4321`, `11987654321`, `+55 11 98765-4321`, `5511987654321`, com/sem nono dígito, lixo → erro).
- [ ] **[B]** Deduplicação por `(tenant_id, phone_e164)` — upsert, sem corrida (unique constraint + `ON CONFLICT`).
- [ ] **[B]** **Atribuição imutável**: gravada na criação; nenhuma rota/serviço faz `UPDATE` em `attributions`; segundo lead do mesmo contato não sobrescreve a atribuição original (idealmente trigger/regra no banco que bloqueia UPDATE + teste).
- [ ] **[M]** Campos de atribuição corretos por origem (CTWA: `source_id`, `ctwa_clid`, headline, body; Meta form: `ad_id`, `adset_id`, `campaign_id`, `form_id`; Google: `gclid`, `campaign_id`, `adgroup_id`, keyword) e `raw` com payload original.
- [ ] **[B]** Lead de formulário: `consent_contact` só `true` se o formulário trouxer consentimento explícito; default `false` (§6.4, §3.1.2).
- [ ] **[M]** Contato com `opted_out = true` não volta a `false` por novo lead/webhook.

## 6. Regras de envio (§3) — onde tocarem o backend

- [ ] **[B]** A API **não importa Baileys** nem envia mensagem direto; qualquer envio é enfileirado (evento/rota do gateway).
- [ ] **[M]** Utilitários de regra em `shared` (se existirem: rampa, janela 08–20h no fuso do tenant, follow-up 2×/72h, palavras de opt-out, `clamp(len*40, 1500, 6000)`) têm testes de borda (07:59/08:00/20:00, virada de semana da rampa, 60% do teto, acentos/maiúsculas em "não quero").
- [ ] **[M]** Fuso do tenant usado nas regras de horário (não o fuso do servidor).

## 7. LGPD e segredos (§11)

- [ ] **[B]** Segredos só via env (validada com Zod na inicialização; falha se ausente em produção). Nada hard-coded, nem em testes além de valores fake óbvios.
- [ ] **[B]** Logs não contêm telefone completo, e-mail, texto de mensagem, tokens, assinatura, `Authorization` (usar redact do pino).
- [ ] **[B]** Sessão WhatsApp criptografada AES-256-GCM (IV aleatório de 12 bytes por gravação, auth tag verificada); chave de 32 bytes de `SESSION_ENCRYPTION_KEY`; nunca em disco.
- [ ] **[M]** Respostas de erro não vazam stack, SQL nem detalhes internos (error handler central).
- [ ] **[M]** RBAC nas rotas (`admin`/`manager`/`agent`); rotas internas protegidas por `INTERNAL_API_TOKEN` comparado em tempo constante.
- [ ] **[m]** Base legal (`consent_source`) registrada no contato; ganchos para retenção (12 meses LOST/DISQUALIFIED) e exclusão a pedido.

## 8. Tratamento de erros e robustez (Fastify)

- [ ] **[M]** Todas as rotas com schema/Zod de entrada; 400 com mensagem útil em input inválido.
- [ ] **[M]** `setErrorHandler` central; erros esperados → 4xx; inesperados → 500 genérico + log.
- [ ] **[M]** Nada de `catch {}` silencioso; promessas sem `await` (floating) não existem.
- [ ] **[M]** Auth: JWT verificado (algoritmo fixo, expiração), `JWT_SECRET` obrigatório; sem rota de dados sem auth.
- [ ] **[m]** Graceful shutdown fecha Fastify, pool do Postgres e conexões Redis.
- [ ] **[m]** `app` exportável sem `listen` (para `app.inject` nos testes).

## 9. Testes (§12)

- [ ] **[M]** Unitários: normalização de telefone, assinatura de webhook, regras da §3 presentes no backend.
- [ ] **[M]** Integração (se DB disponível): webhook → contato + oportunidade + atribuição; isolamento entre tenants.
- [ ] **[M]** Nenhum teste conecta número real nem chama API externa (Meta/Google/Anthropic) — tudo mockado.
- [ ] **[m]** Testes de integração fazem skip explícito quando `DATABASE_URL_TEST` não está acessível.

---

## Registro de revisões

| Bloco | Autor | Commit(s) | Veredito | Pendências |
| --- | --- | --- | --- | --- |
| | | | | |
