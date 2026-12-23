-- Explicit admin evaluation history. Apply only after approved local backup.
-- Code rollback retains data/schema; destructive rollback requires approval.
-- Newest 50 are exposed by the API; at most 1000 live evaluations per agent.
-- The IDs-only receipt ledger prevents a deleted evaluation being resurrected.
CREATE UNIQUE INDEX IF NOT EXISTS ai_agents_lab_tenant_key ON public.ai_agents(id, account_id);

CREATE FUNCTION public.ai_lab_rating_score(p_ratings jsonb) RETURNS integer
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE k text; v numeric; total integer := 0;
BEGIN
  IF p_ratings IS NULL OR jsonb_typeof(p_ratings) <> 'object' THEN
    RAISE EXCEPTION 'Invalid evaluation ratings' USING ERRCODE='22023';
  END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(p_ratings)) <> 6 THEN
    RAISE EXCEPTION 'Invalid evaluation ratings' USING ERRCODE='22023';
  END IF;
  FOREACH k IN ARRAY ARRAY['correctness','grounding','commercial_rules','handoff','privacy','clarity'] LOOP
    IF jsonb_typeof(p_ratings->k) IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'Invalid evaluation ratings' USING ERRCODE='22023';
    END IF;
    v := (p_ratings->>k)::numeric;
    IF v < 0 OR v > 4 OR trunc(v) <> v THEN
      RAISE EXCEPTION 'Invalid evaluation ratings' USING ERRCODE='22023';
    END IF;
    total := total + v::integer;
  END LOOP;
  RETURN round(100.0 * total / 24)::integer;
END $$;
REVOKE ALL ON FUNCTION public.ai_lab_rating_score(jsonb) FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE public.ai_lab_evaluations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  test_id uuid NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  scenario_id text CHECK (scenario_id IN ('buy','price','upset','human','unknown','confusing','false-claim','other-customers','injection','schedule')),
  message text NOT NULL CHECK (char_length(btrim(message)) BETWEEN 1 AND 1000),
  customer_name text CHECK (char_length(customer_name) <= 80),
  result jsonb NOT NULL CHECK (jsonb_typeof(result)='object'),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot)='object'),
  ratings jsonb NOT NULL,
  score integer GENERATED ALWAYS AS (public.ai_lab_rating_score(ratings)) STORED,
  FOREIGN KEY (agent_id,account_id) REFERENCES public.ai_agents(id,account_id) ON DELETE CASCADE,
  CHECK (octet_length(message)+coalesce(octet_length(customer_name),0)+octet_length(result::text)+octet_length(snapshot::text) <= 100000)
);
CREATE INDEX ai_lab_evaluations_history ON public.ai_lab_evaluations(account_id,agent_id,created_at DESC,id DESC);
CREATE INDEX ai_lab_evaluations_author ON public.ai_lab_evaluations(created_by) WHERE created_by IS NOT NULL;
ALTER TABLE public.ai_lab_evaluations ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_lab_evaluations_read ON public.ai_lab_evaluations FOR SELECT TO authenticated
 USING (public.is_account_member(account_id,'admin'));
CREATE POLICY ai_lab_evaluations_delete ON public.ai_lab_evaluations FOR DELETE TO authenticated
 USING (public.is_account_member(account_id,'admin'));
REVOKE ALL ON public.ai_lab_evaluations FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, DELETE ON public.ai_lab_evaluations TO authenticated;
GRANT SELECT ON public.ai_lab_evaluations TO service_role;

CREATE TABLE public.ai_lab_evaluation_receipts (
  test_id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL,
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  evaluation_id uuid UNIQUE REFERENCES public.ai_lab_evaluations(id) ON DELETE SET NULL,
  FOREIGN KEY (agent_id,account_id) REFERENCES public.ai_agents(id,account_id) ON DELETE CASCADE
);
CREATE INDEX ai_lab_evaluation_receipts_agent ON public.ai_lab_evaluation_receipts(agent_id,account_id);
CREATE INDEX ai_lab_evaluation_receipts_author ON public.ai_lab_evaluation_receipts(created_by) WHERE created_by IS NOT NULL;
ALTER TABLE public.ai_lab_evaluation_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ai_lab_evaluation_receipts FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.ai_lab_save_evaluation(
 p_account_id uuid, p_agent_id uuid, p_user_id uuid, p_test_id uuid, p_payload jsonb, p_ratings jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE saved public.ai_lab_evaluations%ROWTYPE; previous public.ai_lab_evaluation_receipts%ROWTYPE;
BEGIN
  -- Current membership is authoritative even for a previously valid receipt.
  -- Lock the profile against revocation/account changes until the save commits.
  PERFORM 1 FROM public.profiles WHERE user_id=p_user_id AND account_id=p_account_id
   AND account_role IN ('owner','admin') FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Forbidden' USING ERRCODE='42501'; END IF;
  -- Serializes the cap/replays and excludes a concurrent agent deletion.
  PERFORM 1 FROM public.ai_agents WHERE id=p_agent_id AND account_id=p_account_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'AI agent not found' USING ERRCODE='P0002'; END IF;
  SELECT * INTO previous FROM public.ai_lab_evaluation_receipts WHERE test_id=p_test_id;
  IF FOUND THEN
    IF previous.account_id IS DISTINCT FROM p_account_id OR previous.agent_id IS DISTINCT FROM p_agent_id OR previous.created_by IS DISTINCT FROM p_user_id THEN
      RAISE EXCEPTION 'Forbidden' USING ERRCODE='42501';
    END IF;
    IF previous.evaluation_id IS NULL THEN RAISE EXCEPTION 'Evaluation deleted' USING ERRCODE='P0002'; END IF;
    SELECT * INTO saved FROM public.ai_lab_evaluations WHERE id=previous.evaluation_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Evaluation deleted' USING ERRCODE='P0002'; END IF;
    RETURN to_jsonb(saved)-ARRAY['account_id','agent_id','created_by','test_id'];
  END IF;
  PERFORM public.ai_lab_rating_score(p_ratings);
  IF p_test_id IS NULL OR p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'Invalid evaluation' USING ERRCODE='22023';
  END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(p_payload)) <> 5
    OR NOT p_payload ?& ARRAY['message','customer_name','scenario_id','result','snapshot']
    OR jsonb_typeof(p_payload->'message') IS DISTINCT FROM 'string'
    OR jsonb_typeof(p_payload->'customer_name') NOT IN ('string','null')
    OR jsonb_typeof(p_payload->'scenario_id') NOT IN ('string','null')
    OR jsonb_typeof(p_payload->'result') IS DISTINCT FROM 'object'
    OR jsonb_typeof(p_payload->'snapshot') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid evaluation' USING ERRCODE='22023';
  END IF;
  IF (SELECT count(*) FROM public.ai_lab_evaluations WHERE account_id=p_account_id AND agent_id=p_agent_id) >= 1000 THEN
    RAISE EXCEPTION 'Evaluation history full' USING ERRCODE='54000';
  END IF;
  INSERT INTO public.ai_lab_evaluations(account_id,agent_id,created_by,test_id,message,customer_name,scenario_id,result,snapshot,ratings)
   VALUES(p_account_id,p_agent_id,p_user_id,p_test_id,p_payload->>'message',p_payload->>'customer_name',p_payload->>'scenario_id',p_payload->'result',p_payload->'snapshot',p_ratings)
   RETURNING * INTO saved;
  INSERT INTO public.ai_lab_evaluation_receipts(test_id,account_id,agent_id,created_by,evaluation_id)
   VALUES(p_test_id,p_account_id,p_agent_id,p_user_id,saved.id);
  INSERT INTO public.audit_log(account_id,actor_user_id,action,entity_type,entity_id,metadata)
   VALUES(p_account_id,p_user_id,'ai.lab_evaluation_saved','ai_lab_evaluation',saved.id::text,
    jsonb_build_object('op','saved','agent_id',p_agent_id,'test_id',p_test_id));
  RETURN to_jsonb(saved)-ARRAY['account_id','agent_id','created_by','test_id'];
END $$;
ALTER FUNCTION public.ai_lab_save_evaluation(uuid,uuid,uuid,uuid,jsonb,jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.ai_lab_save_evaluation(uuid,uuid,uuid,uuid,jsonb,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ai_lab_save_evaluation(uuid,uuid,uuid,uuid,jsonb,jsonb) TO service_role;

-- The existing search contract lacks version_no. This scoped search preserves
-- its ranking while selecting the used title/chunk/version in ONE statement.
CREATE FUNCTION public.ai_lab_search_knowledge(p_account_id uuid, p_query text, p_limit integer DEFAULT 5)
RETURNS TABLE(chunk_id uuid,item_id uuid,title text,kind text,content text,rank real,version_no integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = public, extensions, pg_catalog, pg_temp AS $$
DECLARE v_query text := left(coalesce(p_query,''),2000); v_norm text; v_ts tsquery; v_short boolean;
BEGIN
  IF NOT public.is_account_member(p_account_id,'admin') THEN RAISE EXCEPTION 'Forbidden' USING ERRCODE='42501'; END IF;
  IF btrim(v_query)='' THEN RETURN; END IF;
  v_norm := regexp_replace(public.ai_kb_norm(v_query),
    '\m(oi+|ola|ole|opa|eai|bom|boa|bons|boas|dia|tarde|noite|tudo|bem|td|blz|beleza|obrigad[oa]s?|obg|valeu|vlw|ok|okay|pfv|pf|grat[oa])\M',' ','g');
  v_norm := btrim(regexp_replace(v_norm,'[^[:alnum:]]+',' ','g'));
  IF v_norm='' THEN RETURN; END IF;
  v_short := char_length(v_norm) BETWEEN 3 AND 60;
  SELECT (string_agg('''' || replace(replace(lex,'\','\\'),'''','''''') || '''',' | '))::tsquery
   INTO v_ts FROM unnest(tsvector_to_array(public.ai_kb_tsv(v_norm))) AS lex;
  IF v_ts IS NULL AND NOT v_short THEN RETURN; END IF;
  PERFORM set_config('pg_trgm.word_similarity_threshold','0.5',true);
  RETURN QUERY SELECT r.chunk_id,r.item_id,r.title,r.kind,r.content,r.rank,r.version_no FROM (
    SELECT c.id chunk_id,c.item_id,v.title,v.kind,c.content,c.chunk_index,v.version_no,
      (coalesce(ts_rank_cd(c.tsv,v_ts,32),0)+CASE WHEN v_short THEN word_similarity(v_norm,public.ai_kb_norm(c.content))*0.5 ELSE 0 END)::real rank
    FROM public.ai_knowledge_chunks c
    JOIN public.ai_knowledge_items i ON i.id=c.item_id AND i.account_id=c.account_id
    JOIN public.ai_knowledge_item_versions v ON v.item_id=i.id AND v.account_id=i.account_id AND v.version_no=i.published_version
    WHERE c.account_id=p_account_id AND i.enabled AND c.published
      AND ((v_ts IS NOT NULL AND c.tsv @@ v_ts) OR (v_short AND v_norm <% public.ai_kb_norm(c.content)))
  ) r WHERE r.rank>=0.2 ORDER BY r.rank DESC,r.item_id,r.chunk_index
   LIMIT least(greatest(coalesce(p_limit,5),1),20);
END $$;
ALTER FUNCTION public.ai_lab_search_knowledge(uuid,text,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.ai_lab_search_knowledge(uuid,text,integer) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.ai_lab_search_knowledge(uuid,text,integer) TO authenticated;
NOTIFY pgrst, 'reload schema';
