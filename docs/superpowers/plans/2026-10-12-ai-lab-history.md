# Histórico de avaliações do Laboratório de IA

**Objetivo:** salvar explicitamente um teste e sua avaliação humana, consultar histórico e comparar dois resultados do mesmo agente e empresa.

**Spec:** `docs/verification/knowledge-publication/LAB-NEXT.md`.

**Arquitetura:** preservar o endpoint de teste e a aba existente. Um teste com `prepare_evaluation: true` retorna um comprovante temporário criptografado/autenticado usando o mecanismo AES-GCM existente, sem persistir a resposta. O servidor vincula esse comprovante à empresa, usuário, agente, configuração, resultado e conhecimento usado. O administrador salva explicitamente o comprovante com seis notas humanas; nenhuma chamada adicional de IA acontece. Gravação e auditoria transacionais por RPC exclusiva de service_role; leitura/deleção administrativa com RLS, plano validado nas rotas. Migration 089 aditiva.

**Stack:** Next 16.4.0, React, Supabase/PostgreSQL, Vitest, componentes e criptografia instalados. Nenhuma dependência nova, deploy ou chamada paga nesta implementação.

## Contrato

- `POST /api/ai/agents/:id/test`: campos atuais + opcionais `prepare_evaluation: boolean`, `scenario_id: string` (id conhecido ou vazio). Sem preparação, comportamento atual preservado. Com preparação, acrescenta `evaluation_receipt: string` e `evaluation_expires_at: string`. Opt-in informa que a avaliação salva reterá a mensagem, resposta e instruções e pede uso de dados fictícios; testes não salvos permanecem somente no navegador/comprovante temporário.
- `GET /api/ai/agents/:id/evaluations`: admin + AI, retorna `{evaluations: LabEvaluation[], next_cursor: string|null}`. Página de 20, cursor UUID da avaliação anterior validado na conta/agente; ordenação determinística por criação/id. Pode limitar a 50 resultados se documentado e UI nomear explicitamente o limite em vez de paginação.
- `POST` mesma rota: `{receipt, ratings}`. Ratings: exatamente as seis chaves `correctness`, `grounding`, `commercial_rules`, `handoff`, `privacy`, `clarity`, inteiros 0..4. Pontuação = arredondar(100 × soma / 24). Recibo não pode vir de outro usuário/tenant/agente, ser adulterado, usar formato CBC ou estar expirado. TTL uma hora. A chave de criptografia não é enviada ao cliente. Idempotência por UUID do teste, replay retorna registro original sem mudar notas/custo/auditoria.
- `DELETE /api/ai/agents/:id/evaluations/:evaluationId`: admin + AI, conta/agente/id obrigatórios. Exclusão explícita para limpeza de conteúdo sintético ou sensível. Não apaga o uso de IA já medido.
- `LabEvaluation`: `{id, created_at, scenario_id: string|null, message, customer_name: string|null, result: LabResult, snapshot: {agent: Record<string,unknown>, account_instructions: string|null}, ratings: LabRatings, score: number}`. `LabResult`: campos atuais text/parts/model/input_tokens/output_tokens/cost_cents/latency_ms/knowledge e cada knowledge pode carregar item_id/version_no/chunk_id/content. Só resultados de servidor, nunca aceitar resposta/métricas/snapshot arbitrários no POST de salvar.
- Shared client helpers em `src/lib/ai/lab-evaluations.ts`: exportar `LAB_CRITERIA` array `{key,label}`, `LabRatings`, `LabResult`, `LabEvaluation`, cálculo/validação de notas. Labels: `Correctness`, `Knowledge fidelity`, `Commercial rules`, `Human handoff`, `Security and privacy`, `Clarity`.
- Interface da aba Teste: checkbox `Prepare this test for evaluation`; salva somente após resultado preparado e todas notas escolhidas. Falha/retry mantém o mesmo recibo, sem novo teste. Novo teste, mudança de agente ou teste sem preparação não pode reutilizar recibo anterior. Histórico e comparação são só leitura, seleção de duas avaliações, diferenças de configuração/nota/custo/latência/resposta, layout em uma coluna no celular. Conteúdo como texto React escapado, nunca HTML. Não comparar agentes/empresas diferentes.

## Passos e verificações

- [ ] Backend: testes falhando de recibo, validação, consentimento, autorização, replay e falha; implementar API e shared helpers.
- [ ] Banco: tabela/RLS/FK composto empresa-agente, privilégios, RPC de gravação e auditoria, busca com referência de versão consistente; testes reais de tenant, agente removido, replay e permissões em transações locais com rollback.
- [ ] UI: testes falhando de salvamento/erro/retry/histórico/comparação; implementar aproveitando painel atual e traduzir mensagens.
- [ ] Integração: testes focados, tipos, lint, build, regressão e revisão independente de segurança. Navegador autenticado local com capturas desktop/mobile; não simular provedor como integração real.
- [ ] Documentar evidências, backup, rollback compatível e limitações. PR revisável, sem merge/deploy automático.

## Riscos e limites

Sem avaliação automática, ferramentas reais, detecção garantida de alucinação ou retenção automática. Excluir agente apaga avaliações por cascade; excluir usuário preserva avaliação com autor nulo. Respostas e instruções salvas são dados de teste sensíveis: apenas administradores do tenant leem; audit contém IDs/operação, nunca texto/recibo. Limitar tamanho e quantidade de avaliações; nenhum log de conteúdo ou erros criptográficos detalhados. Backup antes de homologar migration; rollback da aplicação conserva tabela e dados, reversão destrutiva exige autorização.
