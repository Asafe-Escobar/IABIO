# Agente de IA: cérebro, contexto e aprendizado

Desenho da fase `feat/agent-brain` (`packages/agent-core`, `apps/agent-worker`, tabelas novas em `packages/db`).
Complementa a seção 7 do `AGENTS.md`. Em caso de conflito, as regras inegociáveis (seção 3) e as regras de conduta (7.4) vencem.

## 1. O que o dono do produto pediu

1. O agente **aprende** com as conversas e vai se adaptando.
2. Um **cérebro** onde ele já tem as informações do negócio.
3. **Contexto** pronto para ele já saber com quem fala e o que fazer.
4. **Automático** e com conversa **o mais parecida possível com a de uma pessoa**.

## 2. Limites que não mudam

- O agente se apresenta uma vez como assistente virtual da empresa (com nome de persona, ex.: "Sou a Ana, assistente virtual da X") e, se perguntado, nunca nega ser IA (seção 7.4). Todo o resto da conversa é natural, como uma pessoa escreveria no WhatsApp.
- Aprender **não** dá ao agente permissão de inventar: preço, prazo, desconto, condição e política só entram no cérebro com aprovação humana.
- Nada aprendido vira regra de envio: as regras da seção 3 continuam no gateway e nas funções de `@crm/shared/rules`.

## 3. Camadas do cérebro

| Camada | O que guarda | Onde | Quem escreve | Entra no prompt como |
|---|---|---|---|---|
| Perfil do negócio | empresa, oferta, público, diferenciais, horário, persona (nome, tom, exemplos de fala), critérios de qualificação, o que nunca dizer | `tenants.agent_config` (jsonb versionado) | gestor, pelo painel (onboarding) | bloco fixo do system prompt (cacheado) |
| Conhecimento | FAQ, produtos, preços, políticas, objeções | `knowledge_docs` / `knowledge_chunks` (pgvector) + `brain_entries` aprovadas do tipo `fact` | gestor e aprendizado (com aprovação) | ferramenta `search_knowledge` (RAG, top 5) |
| Playbook | como conduzir: abordagens que convertem, respostas a objeções, frases que funcionam, erros a evitar | `brain_entries` aprovadas do tipo `playbook` | aprendizado (aprovação conforme o modo) | bloco do system prompt, depois do perfil (cacheado; muda só quando o playbook muda) |
| Exemplos | trechos de conversas reais que terminaram bem (anonimizados) | `brain_examples` com embedding | aprendizado | 2–3 exemplos mais parecidos com a conversa atual, recuperados por similaridade |
| Memória do lead | fatos sobre a pessoa: nome, como prefere ser chamada, necessidade, objeções já levantadas, combinados | `contact_memories` + `qualifications` | extrator (Haiku) ao fim de cada turno | bloco de contexto do turno |
| Memória da conversa | últimas 20 mensagens + resumo das anteriores | `messages` + `conversations.summary` | resumidor (Haiku) quando passa de 20 | mensagens do turno |

## 4. Contexto montado a cada turno (ordem fixa, por causa do cache de prompt)

1. Ferramentas (lista fixa, ordem fixa).
2. System, bloco A (cache): regras de conduta + perfil do negócio + persona. Muda só quando o gestor edita.
3. System, bloco B (cache): playbook aprovado. Muda só quando entra entrada nova aprovada.
4. Mensagens: resumo antigo, histórico recente da conversa.
5. Mensagem de sistema no meio da conversa (`role: "system"`, depois da última mensagem do lead), com o que muda a cada turno: data/hora no fuso do tenant, etapa do funil, score, campos de qualificação faltantes, memória do lead, atribuição (qual anúncio o lead viu), 2–3 exemplos parecidos, sinais (fora do horário, primeira mensagem, lead voltou depois de X dias).

Nada volátil (hora, ids) entra nos blocos A e B, para não quebrar o cache.

## 5. Loop do turno (manual, sem framework)

- Modelo principal: `claude-sonnet-5-5`, `thinking: { type: "adaptive", display: "summarized" }` (o resumo do raciocínio vai para `agent_runs.thinking`, nunca para o lead), `output_config.effort: "low"` para conversa (medir e ajustar), fallback de recusa do lado do servidor (`betas: ["server-side-fallback-2026-07-01"]`, `fallbacks: "default"`).
- Modelo rápido: `claude-haiku-5-5` para revisor, extrator de memória, resumidor, classificador de opt-out/irritação e mineração de aprendizado.
- Ferramentas com `strict: true` e validação Zod. `tool_choice` só `auto` (o Sonnet 5.5 não aceita forçar ferramenta). Chamadas em paralelo voltam todas numa única mensagem de `tool_result`.
- Histórico só cresce (append-only); blocos de `thinking` devolvidos sem alteração dentro do turno.
- Limites da seção 7.1: 8 chamadas de ferramenta por turno, 40 turnos de IA por conversa (no limite: handoff com resumo).
- Saída final em JSON estruturado (`output_config.format`): `{ messages: string[1..3], handoff?: {...} }`. Cada item é uma bolha de WhatsApp; o gateway aplica digitação e intervalos.
- Revisor (Haiku) aprova ou reprova: promessa fora da política, preço/prazo que não está no conhecimento, tom, dados sensíveis, links na primeira resposta, negar ser IA. Reprovou: nova tentativa com o motivo (máx. 2), senão handoff.
- Envio só por `POST /internal` → fila `outbound-<instanceId>` (nunca Baileys direto).
- Tudo registrado em `agent_runs`: versão do prompt, versão do cérebro, ferramentas, tokens (incluindo cache), custo, latência, veredito do revisor.

## 6. Conversa parecida com a de uma pessoa (vai no prompt e no revisor)

- Mensagens curtas, 1 a 3 bolhas; nada de listas, negrito, títulos ou textão.
- Espelhar o jeito do lead: formalidade, tamanho das mensagens, emojis (só se o lead usar, e pouco).
- Uma pergunta por vez; reagir ao que a pessoa disse antes de perguntar a próxima coisa.
- Usar o nome e o que já sabe da pessoa (memória); nunca perguntar de novo o que ela já respondeu.
- Variar as frases: o revisor reprova abertura repetida das últimas mensagens.
- Áudio: responder ao conteúdo transcrito como se tivesse ouvido. Imagem: comentar o que vê.
- Sem "Como posso ajudar?" robótico, sem repetir a pergunta do lead, sem pedir desculpas em excesso.
- Ritmo humano já é feito no gateway (digitando, atraso, agrupamento de 8 s).

## 7. Aprendizado (o agente melhora sozinho, com trava)

### Fontes de sinal
- Resultado da oportunidade: `QUALIFIED`, agendado, `WON` (positivo); `LOST`, `DISQUALIFIED`, opt-out, irritação (negativo).
- Atendente humano depois do handoff: o que ele respondeu que a IA não soube.
- Correções: revisor reprovou; atendente editou ou recusou sugestão do copiloto.
- Lacunas: `search_knowledge` sem resultado útil (pergunta que o cérebro não sabe responder).

### Ciclo
1. **Mineração** (job diário, BullMQ, Haiku em lote): lê as conversas encerradas do dia (anonimizadas: sem telefone, nome, e-mail) e propõe `brain_entries`:
   - `fact`: nova pergunta frequente e resposta (tirada do que o atendente humano disse).
   - `playbook`: abordagem ou resposta a objeção que aparece em conversas que converteram e não aparece nas que perderam.
   - `gap`: pergunta sem resposta no cérebro (pede ao gestor que responda).
   - `example`: trecho de conversa bem-sucedida para virar exemplo.
2. **Deduplicação**: por similaridade com o que já existe; se for igual, só soma evidência.
3. **Aprovação**:
   - `fact` e `gap`: sempre aprovação humana no painel (nunca automático).
   - `playbook` e `example`: modo do tenant `agent_config.learning.mode`:
     - `manual` (padrão): tudo passa pelo gestor.
     - `auto`: aprovação automática quando a evidência é forte (ex.: ≥ 5 conversas, taxa de conversão melhor que a média) e o revisor não vê risco; o gestor pode desfazer.
4. **Ativação versionada**: cada aprovação gera nova `brain_version`. Nova versão vai primeiro para 10% das conversas (seção 7.6) e só vira padrão se as métricas não piorarem (resposta do lead, qualificação, opt-out, reprovação do revisor).
5. **Esquecimento**: entrada que piora métricas ou que o gestor desativa sai do cérebro (`status = retired`), com histórico.

### Memória do lead (aprendizado por pessoa)
Ao fim de cada turno o extrator (Haiku, saída estruturada) atualiza `contact_memories` (fatos com confiança e origem) e `qualifications`. Na próxima conversa, mesmo meses depois, o agente já sabe quem é a pessoa.

## 8. Tabelas novas (Forja)

- `agent_profiles`: perfil do negócio e persona, versionado (ou versão dentro de `tenants.agent_config` com histórico).
- `brain_entries`: `type` (`fact`, `playbook`, `gap`, `example`), `content`, `embedding`, `status` (`proposed`, `approved`, `rejected`, `retired`), `source` (`mined`, `manual`), `evidence` jsonb (ids de conversas, contagens, métricas), `approved_by`, `approved_at`, `brain_version`.
- `brain_versions`: versão, entradas incluídas, rollout (%), métricas.
- `brain_examples`: trecho anonimizado, embedding, resultado, vínculo com a entrada.
- `contact_memories`: `contact_id`, `key`, `value`, `confidence`, `source_message_id`.
- `conversations.summary` (+ até qual mensagem resume).
- `agent_runs`: + `brain_version`, `cache_read_tokens`, `cache_write_tokens`.

## 9. Embeddings

A Anthropic não tem API de embeddings. `knowledge_chunks` já usa 1024 dimensões (Voyage `voyage-3`). Interface `Embedder` em `agent-core`, com implementação Voyage e uma falsa (determinística) para testes.

## 10. Testes e avaliação

- Unitários: montagem de contexto (ordem fixa, nada volátil nos blocos cacheados), limites do loop, revisor, extrator, mineração, regras de aprovação (`fact` nunca automático).
- Integração com cliente Anthropic **falso** (respostas gravadas): `message.received` → turno → mensagens enfileiradas. Nenhum teste automatizado chama a API de verdade nem conecta WhatsApp.
- `packages/agent-core/evals/`: conversas de exemplo + LLM-como-juiz (tom humano, precisão, regras). Rodar só manualmente, com chave, porque custa dinheiro.

## 11. Em aberto (dono do produto)

- Nicho, oferta, preços e critérios de qualificação (preenchem o perfil do negócio; sem isso o agente roda com o modelo de exemplo).
- Nome e tom da persona.
- Modo de aprendizado inicial: `manual` (padrão) ou `auto`.
