# Deploy de produção

Uma VPS no Brasil roda tudo em Docker (`infra/docker-compose.yml`). O Postgres do CRM é o Supabase.
Nenhum segredo vai para o repositório: os `.env` de produção existem só na VPS.

```
Internet ──443──> Caddy ──> web (Next.js, IABIO-FRONT)
                        └─> api (Fastify)  ── Supabase (Postgres + pgvector, sa-east-1)
                              │   ▲
                       redis ─┤   │ /internal (rede Docker, nunca exposto)
                              ▼   │
                         agent-worker     gateway (api-wpp, Baileys) ── Postgres próprio
```

## 1. VPS

- **Região Brasil** (São Paulo), perto do Supabase `sa-east-1`. Também ajuda na LGPD (dados no país) e
  evita que o WhatsApp veja o número logando de fora.
- **IP fixo (IPv4 dedicado)**: o número do WhatsApp sempre conecta do mesmo IP (troca de IP é sinal de
  risco, SPEC 3.4), o IP pode entrar na allowlist do Supabase (Network Restrictions) e o DNS não muda.
- Mínimo: 4 vCPU, 8 GB de RAM, 80 GB de SSD, Ubuntu 24.04 LTS.
- Acesso: só SSH por chave (`PasswordAuthentication no`), usuário sem root com sudo,
  `unattended-upgrades` ligado.
- Firewall (ufw): liberar apenas 22, 80 e 443 (`ufw default deny incoming`). Redis, api, gateway e
  web não publicam portas: só o Caddy fica exposto.
- Docker Engine + plugin compose (repositório oficial da Docker).

## 2. DNS e HTTPS

- Registros `A` de `APP_DOMAIN` (front) e `API_DOMAIN` (API) apontando para o IP fixo.
- O **Caddy** (`infra/Caddyfile`) emite e renova os certificados Let's Encrypt sozinho (portas 80/443
  abertas e DNS propagado antes do primeiro `up`). HTTP redireciona para HTTPS, e HTTP/3 fica ligado.
- O Caddy devolve 404 para `/internal/*`, que só a rede Docker usa (gateway e worker). Além disso, a
  API só aceita `/internal` vindo da rede `internal` do compose (`INTERNAL_ALLOWED_CIDRS=172.30.10.0/24`),
  com token/HMAC. O Caddy e o web ficam só na rede `edge`. Webhooks
  públicos (Meta, Google) ficam em `/webhooks/*`.
- O gateway não tem domínio público. A Cloud API da Meta (`WHATSAPP_PROVIDER=cloud`) é só para teste:
  se precisar dela, exponha `/webhook` por um subdomínio próprio e temporário.

## 3. Supabase

- Projeto do CRM em `sa-east-1`, plano com **PITR** (Point-in-Time Recovery).
- `DATABASE_URL`: conexão direta ou pooler em **modo session** (porta 5432), com `sslmode=require`.
  O modo transaction (6543) quebra transações longas e as migrations.
- O papel do `DATABASE_URL` precisa ser o **dono das tabelas** (o que roda as migrations) ou ter
  `BYPASSRLS`. Todas as tabelas do `public` têm RLS sem policies (a REST API com a chave pública não lê
  nada). Com outro papel, as queries da app voltam vazias, sem erro.
- Extensão `vector` habilitada (a migration 0000 cria se faltar).
- Network Restrictions: só o IP fixo da VPS (e o IP de quem administra, se necessário).
- Banco do gateway: um projeto Supabase separado (ou um Postgres gerenciado à parte). Nunca no mesmo
  banco do CRM (`docs/gateway-split.md`).

## 4. Primeiro deploy

```sh
# na VPS, como usuário de deploy
git clone https://github.com/Asafe-Escobar/IABIO.git iabio
git clone https://github.com/Asafe-Escobar/IABIO-FRONT.git iabio-front
git clone https://github.com/Asafe-Escobar/api-wpp.git api-wpp

# imagens do front e do gateway (repos próprios)
docker build -t iabio-web:latest \
  --build-arg NEXT_PUBLIC_API_URL=https://api.example.com.br \
  --build-arg NEXT_PUBLIC_SOCKET_URL=https://api.example.com.br iabio-front
docker build -t iabio-gateway:latest -f api-wpp/apps/gateway/Dockerfile api-wpp

cd iabio
cp .env.production.example .env.production     # preencher: domínios, DATABASE_URL, segredos
cp ../api-wpp/.env.production.example infra/gateway.env   # preencher (mesmos tokens do CRM)
chmod 600 .env.production infra/gateway.env

docker compose --env-file .env.production -f infra/docker-compose.yml up -d --build
docker compose --env-file .env.production -f infra/docker-compose.yml ps   # tudo healthy
```

Para gerar segredos, use `openssl rand -base64 48` (tokens) e `openssl rand -base64 32` (chaves AES).
`GATEWAY_API_TOKEN` e `GATEWAY_WEBHOOK_SECRET` do CRM precisam ser iguais a `GATEWAY_API_TOKEN` e
`WEBHOOK_SECRET` do `infra/gateway.env`.

**Migrations no deploy:** o serviço `migrate` (mesma imagem da API) aplica as migrations do Drizzle e
termina. A `api` só sobe depois que ele sai com sucesso (`service_completed_successfully`). Se a
migration falhar, a API antiga continua de pé e o deploy para. O gateway aplica as próprias migrations
quando inicia.

**Super admin (uma vez):** preencha `SUPER_ADMIN_EMAIL` e `SUPER_ADMIN_PASSWORD` no `.env.production`
e rode

```sh
docker compose --env-file .env.production -f infra/docker-compose.yml run --rm migrate \
  node /app/packages/db/dist/scripts/seed.js
```

Depois apague `SUPER_ADMIN_PASSWORD` do arquivo. O primeiro login exige trocar a senha e cadastrar o
TOTP.

**WhatsApp:** pareie cada número manualmente pela tela de números (QR ou código), uma vez. Nunca
copie a sessão de outra máquina.

## 5. Atualizar e voltar versão

```sh
cd iabio && git pull
IMAGE_TAG=$(git rev-parse --short HEAD) docker compose --env-file .env.production \
  -f infra/docker-compose.yml up -d --build
```

Com `IMAGE_TAG` por commit, voltar versão é subir a tag anterior. Só faça isso se as migrations novas
forem compatíveis com o código antigo. A regra é migrations aditivas: coluna nova nullable/default;
remoção só num deploy seguinte. Front e gateway seguem o mesmo esquema nos repos deles.

A CI (`.github/workflows/ci.yml`) roda em todo PR: typecheck, lint, testes (incluindo as regras da
seção 3, com Postgres+pgvector e Redis de serviço), build das imagens e validação do compose.
Só faça deploy de commit com a CI verde.

## 6. Backups e restore

| O quê | Como | Retenção |
|---|---|---|
| Postgres do CRM (Supabase) | **PITR** (WAL contínuo) + backup diário do Supabase | 7 dias de PITR (14+ no plano maior) |
| Cópia fora do Supabase | `pg_dump -Fc` diário (cron na VPS) para um bucket em outra conta/provedor, cifrado (`age`/`gpg`) | 30 dias |
| Postgres do gateway | mesmo esquema (PITR + dump diário). Sessões do WhatsApp já vão cifradas (AES-GCM) | 30 dias |
| Anexos (`api-storage`) | `restic` diário do volume para o mesmo bucket | 30 dias |
| Redis | AOF no volume. Só filas de vida curta: não precisa de backup | — |
| `.env.production`, `infra/gateway.env` | cofre de senhas do dono (não no bucket) | — |

Sem as chaves (`INTEGRATIONS_ENCRYPTION_KEY`, `SESSION_ENCRYPTION_KEY` do gateway, `PII_HASH_PEPPER`),
o backup não serve: guarde-as no cofre, separadas dos dumps.

**Teste de restore (mensal, obrigatório, com registro de data e resultado):**

1. No Supabase, use PITR para restaurar para um **projeto novo** num horário de ontem (nunca sobre a
   produção).
2. Suba uma cópia da stack apontando para ele (outra VPS ou `docker compose -p iabio-restore` com
   portas trocadas e `RUN_WORKERS=false`, **sem gateway**, para não conectar números).
3. Confira: login, contagem de contatos e conversas parecida com a produção daquele horário, e um anexo
   restaurado do `restic` que abre.
4. Restaure também o último `pg_dump` num Postgres local (`pg_restore --no-owner`) para provar a cópia
   externa.
5. Anote quanto tempo levou (é o RTO medido) e apague o projeto de teste.

## 7. RTO e RPO

| Cenário | RPO (dados perdidos) | RTO (tempo até voltar) |
|---|---|---|
| Erro humano / dados corrompidos (Supabase PITR) | ≤ 5 min (até o segundo, com PITR) | ≤ 1 h |
| Supabase indisponível sem perda | 0 | depende do Supabase (só espera) |
| Perda total do projeto Supabase (restore do dump externo) | ≤ 24 h | ≤ 4 h |
| VPS perdida (nova VPS + `up`, bancos intactos) | 0 no banco, ≤ 24 h nos anexos | ≤ 2 h (as sessões do WhatsApp estão no banco do gateway; se o IP mudar, reconecte com cuidado e acompanhe o Number Guard) |
| Redis perdido | jobs na fila (mensagens pendentes são reenviadas pelo CRM/outbox) | minutos |

Revise as metas a cada teste de restore: se o tempo medido passar do RTO, corrija o procedimento.

## 8. Operação

- Logs: `docker compose logs -f api`. O driver json-file tem rotação (20 MB × 5). Os logs não levam
  texto de mensagem nem telefone completo (scrub do logger).
- Saúde: `GET https://API_DOMAIN/health` (com dependências) e `/health/live`. Ligue um monitor externo
  (UptimeRobot, Better Stack) no `/health` e no front.
- Disco: alerta em 80% (volumes de anexos e Redis).
- Rotação de chaves: `INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS` durante a troca (ver `.env.example`).
