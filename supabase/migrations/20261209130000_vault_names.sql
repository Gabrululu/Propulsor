-- Vault names chosen by the user. Until now they lived only in the onboarding
-- draft, which is cleared on completion, so the app fell back to defaults.
ALTER TABLE public.users_profile
  ADD COLUMN IF NOT EXISTS vault_names text[];

ALTER TABLE public.users_profile
  ADD CONSTRAINT vault_names_shape CHECK (
    vault_names IS NULL OR (
      cardinality(vault_names) = 3
      AND char_length(btrim(vault_names[1])) BETWEEN 1 AND 40
      AND char_length(btrim(vault_names[2])) BETWEEN 1 AND 40
      AND char_length(btrim(vault_names[3])) BETWEEN 1 AND 40
    )
  );

-- Same function as in 20261107090000_recover_onboarding, now also keeping the
-- names from the draft (ignored when they do not fit the constraint).
CREATE OR REPLACE FUNCTION public.complete_onboarding(p_user_id uuid, p_hash text)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  draft jsonb;
  completed boolean;
  completed_hash text;
  names text[];
BEGIN
  IF auth.uid() IS NULL OR auth.uid() IS DISTINCT FROM p_user_id THEN RAISE EXCEPTION 'Authentication required'; END IF;
  IF p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'Invalid transaction hash'; END IF;
  SELECT onboarding_draft, onboarding_complete, split_contract_tx INTO draft, completed, completed_hash
    FROM public.users_profile WHERE id = auth.uid() FOR UPDATE;
  IF completed AND completed_hash = p_hash THEN RETURN; END IF;
  IF draft IS NULL OR draft->'transaction'->>'hash' IS DISTINCT FROM p_hash THEN
    RAISE EXCEPTION 'ONBOARDING_CONFLICT';
  END IF;
  IF jsonb_typeof(draft->'vaultNames') = 'array' THEN
    SELECT array_agg(left(btrim(value), 40) ORDER BY ord) INTO names
      FROM jsonb_array_elements_text(draft->'vaultNames') WITH ORDINALITY AS t(value, ord);
    IF cardinality(names) IS DISTINCT FROM 3
       OR EXISTS (SELECT 1 FROM unnest(names) n WHERE n = '') THEN
      names := NULL;
    END IF;
  END IF;
  UPDATE public.users_profile SET
    name = draft->>'name',
    profile_type = (draft->>'profileType')::public.profile_type,
    stellar_public_key = draft->>'publicKey',
    split_contract_tx = p_hash,
    vault_names = COALESCE(names, vault_names),
    onboarding_complete = true,
    onboarding_draft = NULL
  WHERE id = auth.uid();
END;
$$;
REVOKE ALL ON FUNCTION public.complete_onboarding(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.complete_onboarding(uuid, text) TO authenticated;
