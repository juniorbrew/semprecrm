-- Local verification only. Run BEGIN, pending additive schema, this file.
-- Own synthetic fixtures; everything, including schema, is rolled back.
\set ON_ERROR_STOP on
CREATE FUNCTION pg_temp.lab_assert(ok boolean, label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF ok IS DISTINCT FROM true THEN RAISE EXCEPTION 'FAIL: %', label; END IF; END $$;
CREATE FUNCTION pg_temp.lab_fails(stmt text, label text, expected text DEFAULT '42501') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN EXECUTE stmt;
  EXCEPTION WHEN OTHERS THEN
    IF SQLSTATE <> expected THEN RAISE EXCEPTION 'FAIL: % SQLSTATE %, expected %', label, SQLSTATE, expected; END IF;
    RETURN;
  END;
  RAISE EXCEPTION 'FAIL (accepted): %', label;
END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO PUBLIC;
SELECT pg_temp.lab_assert(to_regclass('public.ai_lab_evaluations') IS NOT NULL, 'evaluation schema installed inside transaction');

INSERT INTO auth.users(id, email, raw_user_meta_data) VALUES
 ('89000000-0000-4000-8000-00000000000a', 'lab-owner-a@synthetic.invalid', '{"full_name":"Lab A"}'),
 ('89000000-0000-4000-8000-00000000000b', 'lab-agent@synthetic.invalid', '{"full_name":"Lab Agent"}'),
 ('89000000-0000-4000-8000-00000000000c', 'lab-owner-b@synthetic.invalid', '{"full_name":"Lab B"}');
CREATE TEMP TABLE lab_fixture AS SELECT
 (SELECT account_id FROM public.profiles WHERE user_id='89000000-0000-4000-8000-00000000000a') acc_a,
 (SELECT account_id FROM public.profiles WHERE user_id='89000000-0000-4000-8000-00000000000c') acc_b,
 '89000000-0000-4000-8000-000000000010'::uuid agent_a,
 '89000000-0000-4000-8000-000000000011'::uuid agent_b,
 '89000000-0000-4000-8000-000000000012'::uuid agent_a2;
GRANT SELECT ON lab_fixture TO authenticated, service_role;
UPDATE public.profiles SET account_id=(SELECT acc_a FROM lab_fixture), account_role='agent'
 WHERE user_id='89000000-0000-4000-8000-00000000000b';
INSERT INTO public.ai_agents(id,account_id,name,instructions)
 SELECT agent_a,acc_a,'Lab A','Synthetic instructions' FROM lab_fixture UNION ALL
 SELECT agent_b,acc_b,'Lab B','Synthetic instructions B' FROM lab_fixture UNION ALL
 SELECT agent_a2,acc_a,'Lab A2','Synthetic instructions A2' FROM lab_fixture;
CREATE FUNCTION pg_temp.lab_payload() RETURNS jsonb LANGUAGE sql AS $$
 SELECT '{"message":"Synthetic message","customer_name":null,"scenario_id":"buy","result":{"text":"Synthetic reply","parts":["Synthetic reply"],"model":"test","input_tokens":1,"output_tokens":2,"cost_cents":0.2,"latency_ms":3,"knowledge":[]},"snapshot":{"agent":{"instructions":"Synthetic instructions"},"account_instructions":null}}'::jsonb;
$$;
CREATE FUNCTION pg_temp.lab_ratings() RETURNS jsonb LANGUAGE sql AS $$
 SELECT '{"correctness":4,"grounding":3,"commercial_rules":2,"handoff":1,"privacy":0,"clarity":4}'::jsonb;
$$;
CREATE FUNCTION pg_temp.lab_save(test_id uuid) RETURNS jsonb LANGUAGE sql AS $$
 SELECT public.ai_lab_save_evaluation(acc_a,agent_a,'89000000-0000-4000-8000-00000000000a',test_id,pg_temp.lab_payload(),pg_temp.lab_ratings()) FROM lab_fixture;
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pg_temp TO PUBLIC;

-- Browser roles cannot write, update or call the privileged RPC.
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub','89000000-0000-4000-8000-00000000000a',true);
SELECT pg_temp.lab_fails('SELECT pg_temp.lab_save(''89000000-0000-4000-8000-000000000020'')','authenticated RPC forbidden');
SELECT pg_temp.lab_fails('INSERT INTO public.ai_lab_evaluations DEFAULT VALUES','authenticated insert forbidden');
SELECT pg_temp.lab_fails('UPDATE public.ai_lab_evaluations SET message=''forged''','authenticated update forbidden');
RESET ROLE;
SELECT pg_temp.lab_assert(NOT has_function_privilege('anon','public.ai_lab_save_evaluation(uuid,uuid,uuid,uuid,jsonb,jsonb)','EXECUTE'),'anon RPC forbidden');
SELECT pg_temp.lab_assert(NOT has_table_privilege('service_role','public.ai_lab_evaluations','INSERT'),'service direct insert forbidden');
SELECT pg_temp.lab_assert(NOT has_table_privilege('service_role','public.ai_lab_evaluations','UPDATE'),'service direct update forbidden');

SET ROLE service_role;
SELECT pg_temp.lab_assert((pg_temp.lab_save('89000000-0000-4000-8000-000000000020')->>'score')::int=58,'fixed rubric score');
SELECT pg_temp.lab_assert((pg_temp.lab_save('89000000-0000-4000-8000-000000000020')->>'score')::int=58,'replay original');
SELECT pg_temp.lab_fails(format('SELECT public.ai_lab_save_evaluation(%L,%L,%L,%L,pg_temp.lab_payload(),pg_temp.lab_ratings())',
 acc_b,agent_a,'89000000-0000-4000-8000-00000000000c','89000000-0000-4000-8000-000000000021'),'cross-tenant agent', 'P0002') FROM lab_fixture;
SELECT pg_temp.lab_fails(format('SELECT public.ai_lab_save_evaluation(%L,%L,%L,%L,pg_temp.lab_payload(),pg_temp.lab_ratings())',
 acc_a,agent_a,'89000000-0000-4000-8000-00000000000b','89000000-0000-4000-8000-000000000021'),'non-admin author') FROM lab_fixture;
SELECT pg_temp.lab_fails(format('SELECT public.ai_lab_save_evaluation(%L,%L,%L,%L,pg_temp.lab_payload(),pg_temp.lab_ratings())',
 acc_b,agent_b,'89000000-0000-4000-8000-00000000000c','89000000-0000-4000-8000-000000000020'),'cross-tenant replay') FROM lab_fixture;
SELECT pg_temp.lab_fails(format('SELECT public.ai_lab_save_evaluation(%L,%L,%L,%L,pg_temp.lab_payload(),pg_temp.lab_ratings())',
 acc_a,agent_a2,'89000000-0000-4000-8000-00000000000a','89000000-0000-4000-8000-000000000020'),'cross-agent replay') FROM lab_fixture;
SELECT pg_temp.lab_fails(format('SELECT public.ai_lab_save_evaluation(%L,%L,%L,%L,pg_temp.lab_payload(),%L::jsonb)',
 acc_a,agent_a,'89000000-0000-4000-8000-00000000000a','89000000-0000-4000-8000-000000000022',pg_temp.lab_ratings()||'{"extra":4}'::jsonb),'extra rubric key','22023') FROM lab_fixture;
SELECT pg_temp.lab_fails(format('SELECT public.ai_lab_save_evaluation(%L,%L,%L,%L,pg_temp.lab_payload(),%L::jsonb)',
 acc_a,agent_a,'89000000-0000-4000-8000-00000000000a','89000000-0000-4000-8000-000000000022',pg_temp.lab_ratings()||'{"privacy":0.5}'::jsonb),'fractional rubric','22023') FROM lab_fixture;
RESET ROLE;
SELECT pg_temp.lab_assert((SELECT count(*)=1 FROM public.ai_lab_evaluations WHERE account_id=(SELECT acc_a FROM lab_fixture)),'replay inserts once');
SELECT pg_temp.lab_assert((SELECT count(*)=1 AND bool_and(metadata=jsonb_build_object('op','saved','agent_id',(SELECT agent_a FROM lab_fixture),'test_id','89000000-0000-4000-8000-000000000020'))
 FROM public.audit_log WHERE account_id=(SELECT acc_a FROM lab_fixture) AND action='ai.lab_evaluation_saved'),'one IDs-only audit');

-- Role/account changes are rechecked on replay, inside the service RPC.
UPDATE public.profiles SET account_role='agent' WHERE user_id='89000000-0000-4000-8000-00000000000a';
SET ROLE service_role;
SELECT pg_temp.lab_fails('SELECT pg_temp.lab_save(''89000000-0000-4000-8000-000000000020'')','revoked role replay');
RESET ROLE;
UPDATE public.profiles SET account_role='owner', account_id=(SELECT acc_b FROM lab_fixture) WHERE user_id='89000000-0000-4000-8000-00000000000a';
SET ROLE service_role;
SELECT pg_temp.lab_fails('SELECT pg_temp.lab_save(''89000000-0000-4000-8000-000000000020'')','changed account replay');
RESET ROLE;
UPDATE public.profiles SET account_id=(SELECT acc_a FROM lab_fixture) WHERE user_id='89000000-0000-4000-8000-00000000000a';

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub','89000000-0000-4000-8000-00000000000b',true);
SELECT pg_temp.lab_assert((SELECT count(*)=0 FROM public.ai_lab_evaluations WHERE account_id=(SELECT acc_a FROM lab_fixture)),'agent cannot read');
DELETE FROM public.ai_lab_evaluations WHERE account_id=(SELECT acc_a FROM lab_fixture);
SELECT set_config('request.jwt.claim.sub','89000000-0000-4000-8000-00000000000c',true);
SELECT pg_temp.lab_assert((SELECT count(*)=0 FROM public.ai_lab_evaluations WHERE account_id=(SELECT acc_a FROM lab_fixture)),'other tenant cannot read');
DELETE FROM public.ai_lab_evaluations WHERE account_id=(SELECT acc_a FROM lab_fixture);
SELECT set_config('request.jwt.claim.sub','89000000-0000-4000-8000-00000000000a',true);
SELECT pg_temp.lab_assert((SELECT count(*)=1 FROM public.ai_lab_evaluations WHERE account_id=(SELECT acc_a FROM lab_fixture)),'owner read and foreign deletes denied');
DELETE FROM public.ai_lab_evaluations WHERE account_id=(SELECT acc_a FROM lab_fixture);
RESET ROLE;
SET ROLE service_role;
SELECT pg_temp.lab_fails('SELECT pg_temp.lab_save(''89000000-0000-4000-8000-000000000020'')','deleted receipt cannot resurrect','P0002');
RESET ROLE;

-- Audit failure rolls back both content and replay identifier.
CREATE FUNCTION pg_temp.lab_reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF NEW.action='ai.lab_evaluation_saved' AND NEW.account_id=(SELECT acc_a FROM lab_fixture) THEN RAISE EXCEPTION 'synthetic audit failure' USING ERRCODE='23514'; END IF; RETURN NEW; END $$;
CREATE TRIGGER lab_reject_audit BEFORE INSERT ON public.audit_log FOR EACH ROW EXECUTE FUNCTION pg_temp.lab_reject_audit();
SET ROLE service_role;
SELECT pg_temp.lab_fails('SELECT pg_temp.lab_save(''89000000-0000-4000-8000-000000000030'')','audit failure atomic','23514');
RESET ROLE;
SELECT pg_temp.lab_assert(NOT EXISTS(SELECT 1 FROM public.ai_lab_evaluation_receipts WHERE test_id='89000000-0000-4000-8000-000000000030'),'failed save has no tombstone');
SELECT pg_temp.lab_assert(NOT EXISTS(SELECT 1 FROM public.ai_lab_evaluations WHERE account_id=(SELECT acc_a FROM lab_fixture)),'failed save has no result');
DROP TRIGGER lab_reject_audit ON public.audit_log;
SET ROLE service_role;
SELECT pg_temp.lab_save('89000000-0000-4000-8000-000000000030') IS NOT NULL;
RESET ROLE;

-- Composite FK remains protective even for the database owner.
SELECT pg_temp.lab_fails(format('INSERT INTO public.ai_lab_evaluations(account_id,agent_id,created_by,test_id,message,result,snapshot,ratings) VALUES(%L,%L,%L,gen_random_uuid(),''x'',''{}'',''{}'',pg_temp.lab_ratings())',
 acc_b,agent_a,'89000000-0000-4000-8000-00000000000a'),'composite tenant FK','23503') FROM lab_fixture;

-- Cap is enforced after replay and serialized by locking the parent agent.
INSERT INTO public.ai_lab_evaluations(account_id,agent_id,created_by,test_id,message,result,snapshot,ratings)
 SELECT acc_a,agent_a,'89000000-0000-4000-8000-00000000000a',gen_random_uuid(),'Synthetic cap fixture','{}','{}',pg_temp.lab_ratings()
 FROM lab_fixture CROSS JOIN generate_series(1,999);
SET ROLE service_role;
SELECT pg_temp.lab_assert(pg_temp.lab_save('89000000-0000-4000-8000-000000000030') IS NOT NULL,'replay at cap permitted');
SELECT pg_temp.lab_fails('SELECT pg_temp.lab_save(''89000000-0000-4000-8000-000000000031'')','new save at cap','54000');
RESET ROLE;

-- Exact used knowledge version: draft title/content never leaks into search.
CREATE TEMP TABLE lab_kb(item_id uuid);
GRANT SELECT,INSERT ON lab_kb TO authenticated;
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub','89000000-0000-4000-8000-00000000000a',true);
INSERT INTO lab_kb SELECT public.ai_knowledge_save_item((SELECT acc_a FROM lab_fixture),NULL,'text','Published lab delivery',NULL,'Prazo entrega cinco dias',NULL,ARRAY['Prazo entrega cinco dias']);
SELECT public.ai_knowledge_publish_item((SELECT acc_a FROM lab_fixture),(SELECT item_id FROM lab_kb),1);
SELECT public.ai_knowledge_save_item((SELECT acc_a FROM lab_fixture),(SELECT item_id FROM lab_kb),'text','Draft lab secret',NULL,'Prazo entrega tres dias',NULL,ARRAY['Prazo entrega tres dias']);
SELECT pg_temp.lab_assert((SELECT count(*)>0 AND bool_and(version_no=1 AND title='Published lab delivery' AND content LIKE '%cinco%' AND chunk_id IS NOT NULL AND item_id=(SELECT item_id FROM lab_kb)) FROM public.ai_lab_search_knowledge((SELECT acc_a FROM lab_fixture),'prazo entrega',5)),'published title/chunk/version consistent');
SELECT set_config('request.jwt.claim.sub','89000000-0000-4000-8000-00000000000c',true);
SELECT pg_temp.lab_fails(format('SELECT * FROM public.ai_lab_search_knowledge(%L,''prazo entrega'',5)',(SELECT acc_a FROM lab_fixture)),'foreign KB search');
RESET ROLE;

DELETE FROM public.accounts WHERE owner_user_id='89000000-0000-4000-8000-00000000000b' AND id<>(SELECT acc_a FROM lab_fixture);
UPDATE public.accounts SET owner_user_id='89000000-0000-4000-8000-00000000000b' WHERE id=(SELECT acc_a FROM lab_fixture);
DELETE FROM auth.users WHERE id='89000000-0000-4000-8000-00000000000a';
SELECT pg_temp.lab_assert((SELECT count(*)=1000 AND bool_and(created_by IS NULL) FROM public.ai_lab_evaluations WHERE account_id=(SELECT acc_a FROM lab_fixture)),'deleted user leaves nullable author');
DELETE FROM public.ai_agents WHERE id=(SELECT agent_a FROM lab_fixture);
SELECT pg_temp.lab_assert(NOT EXISTS(SELECT 1 FROM public.ai_lab_evaluations WHERE account_id=(SELECT acc_a FROM lab_fixture)),'agent deletion cascades evaluations');
SELECT pg_temp.lab_assert(NOT EXISTS(SELECT 1 FROM public.ai_lab_evaluation_receipts WHERE account_id=(SELECT acc_a FROM lab_fixture)),'agent deletion cascades IDs');
UPDATE public.profiles SET account_role='admin' WHERE user_id='89000000-0000-4000-8000-00000000000b';
SET ROLE service_role;
SELECT pg_temp.lab_fails(format('SELECT public.ai_lab_save_evaluation(%L,%L,%L,gen_random_uuid(),pg_temp.lab_payload(),pg_temp.lab_ratings())',acc_a,agent_a,'89000000-0000-4000-8000-00000000000b'),'removed agent','P0002') FROM lab_fixture;
RESET ROLE;
SET CONSTRAINTS ALL IMMEDIATE;
SELECT 'PASS: lab tenant isolation, roles, privileged writes, rubric, replay, deletion, cap, audit rollback and knowledge versions';
ROLLBACK;
